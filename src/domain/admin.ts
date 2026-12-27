import { and, asc, desc, eq, ilike, isNull, or, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { auditLog, sessions, transactions, users } from '../../db/schema/index.ts'
import { errors } from '../errors.ts'
import { newId, parseAmount } from '../money/amount.ts'
import { postTransaction } from '../money/ledger.ts'
import { externalAccount, userWallet } from '../money/accounts.ts'
import { availableBalance, walletsForUser } from '../money/balances.ts'
import type { LedgerEntryInput, Money, RequestContext } from '../types.ts'

/**
 * Admin editing of people's accounts (D1: the platform is the only source
 * of money, and an admin is the only one who may create or remove it).
 *
 * A balance is not a field — it is the sum of an immutable ledger. So «змінити
 * рахунок» is posted as a normal balanced transaction against `external`,
 * exactly like a top-up: the wallet moves by the delta, `external` absorbs the
 * mirror image, and the ledger still sums to zero. An UPDATE on
 * account_balances would leave the entries and the balance disagreeing, and the
 * reconciliation job would (rightly) start screaming.
 *
 * Only the spendable wallet is editable.
 */

export type AdjustMode = 'set' | 'credit' | 'debit'

export interface ParticipantView {
  id: string
  /** null — записаний за іменем, без входу. */
  email: string | null
  displayName: string
  isAdmin: boolean
  wallets: Array<{ currency: string; available: Money; held: Money; total: Money }>
}

/** Everyone on the platform, with every currency they hold — including UAH. */
export async function listParticipants({
  query,
  limit = 50,
}: { query?: string; limit?: number } = {}): Promise<ParticipantView[]> {
  const conditions = [isNull(users.deletedAt)]
  if (query?.trim()) {
    const pattern = `%${query.trim()}%`
    conditions.push(or(ilike(users.displayName, pattern), ilike(users.email, pattern))!)
  }

  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      isAdmin: users.isAdmin,
    })
    .from(users)
    .where(and(...conditions))
    .orderBy(asc(users.displayName), asc(users.id))
    .limit(limit)

  return Promise.all(
    rows.map(async (row) => ({ ...row, wallets: await walletsForUser(row.id) })),
  )
}

/**
 * Записати людину за самим лише іменем.
 *
 * Для обліку «у кого скільки» людині не потрібен акаунт: пошти й пароля немає,
 * увійти нею не можна. Два однакових імені в списку нічим не розрізнялися б,
 * тож друге не приймається — хай буде прізвище чи прізвисько.
 */
export async function createPerson(
  { adminId, displayName }: { adminId: string; displayName: string },
  context: RequestContext = {},
) {
  return db.transaction(async (tx) => {
    // Замок на час транзакції: подвійний дотик не створить двох однакових людей.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('users.create_person'))`)
    const [taken] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(sql`lower(${users.displayName}) = lower(${displayName})`, isNull(users.deletedAt)))
      .limit(1)
    if (taken) {
      throw errors.conflict('NAME_TAKEN', 'Людина з таким іменем уже є', {
        displayName: 'Таке ім’я вже є — додайте прізвище чи уточнення',
      })
    }

    const [person] = await tx
      .insert(users)
      .values({ id: newId('usr'), displayName })
      .returning()
    await tx.insert(auditLog).values({
      id: newId('aud'),
      actorId: adminId,
      action: 'admin.create_person',
      entity: 'user',
      entityId: person!.id,
      data: { displayName },
      ip: context.ip ?? null,
      userAgent: context.userAgent ?? null,
    })
    return person!
  })
}

/**
 * Set, add to, or take from a participant's wallet in one currency.
 *
 * `set` is the honest form of «відредагувати рахунок»: the admin names the
 * balance they want and the server works out the delta, so two admins editing
 * the same wallet cannot silently double an increment they both meant once.
 * Taking money out is bounded by the ledger's non-negativity rule — the wallet
 * cannot be pushed below zero, and held money is out of reach entirely.
 */
export async function adjustBalance(
  {
    adminId,
    userId,
    currency,
    mode,
    amount,
    comment,
    idempotencyKey,
  }: {
    adminId: string
    userId: string
    currency: string
    mode: AdjustMode
    amount: string
    comment: string
    idempotencyKey?: string | null
  },
  context: RequestContext = {},
): Promise<{
  transactionId: string
  replayed: boolean
  before: Money
  after: Money
  delta: Money
}> {
  // `set` may legitimately name zero — emptying an account is an edit like any
  // other. `credit`/`debit` may not: a move of nothing is not a correction.
  const value = parseAmount(amount, { field: 'amount' })
  if (mode !== 'set' && value <= 0n) {
    throw errors.validation('Сума має бути більшою за нуль', { amount: 'мін. 0.01' })
  }

  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1)
  if (!user) throw errors.notFound('Користувача')

  return db.transaction(async (tx) => {
    const target = await userWallet(userId, currency, tx)
    const external = await externalAccount(currency, tx)

    // Read the balance inside the transaction. postTransaction locks both
    // accounts and re-checks, so a concurrent transfer cannot slip between the
    // delta being computed and being applied without being noticed.
    const before = await availableBalance(userId, currency, tx)
    const delta = mode === 'set' ? value - before : mode === 'credit' ? value : -value
    if (delta === 0n) {
      throw errors.validation('Баланс уже такий — змінювати нічого', {
        amount: 'оберіть інше значення',
      })
    }

    const posted = await postTransaction(
      {
        type: 'adjustment',
        idempotencyKey,
        actorId: adminId,
        meta: {
          userId,
          currency,
          mode,
          before: before.toString(),
          after: (before + delta).toString(),
          comment,
        },
        entries: [
          {
            accountId: external.id,
            currency,
            amount: -delta,
            entryType: 'adjustment',
            comment,
          },
          {
            accountId: target.id,
            currency,
            amount: delta,
            entryType: 'adjustment',
            counterpartyId: adminId,
            comment,
          },
        ],
      },
      tx,
    )

    if (!posted.replayed) {
      // Editing someone else's money is exactly the action that must never be
      // untraceable: who, whom, from what to what, and why.
      await tx.insert(auditLog).values({
        id: newId('aud'),
        actorId: adminId,
        action: 'admin.adjust',
        entity: 'transaction',
        entityId: posted.transactionId,
        data: {
          userId,
          currency,
          mode,
          before: before.toString(),
          after: (before + delta).toString(),
          delta: delta.toString(),
          comment,
        },
        ip: context.ip ?? null,
        userAgent: context.userAgent ?? null,
      })
    }

    return {
      transactionId: posted.transactionId,
      replayed: posted.replayed,
      before,
      after: before + delta,
      delta,
    }
  })
}

/**
 * Видалення користувача адміном.
 *
 * М'яке: рядок лишається, бо на ньому висять проводки журналу, а вони
 * незмінні. Ставиться `deleted_at`, і людина зникає зі списків та не може
 * увійти — активні сесії обриваються тут же, інакше вона ще годинами
 * користувалася б додатком з уже виданим токеном.
 *
 * За замовчуванням видалити можна лише того, за ким не лишилося грошей: інакше
 * зникла б людина, а зобов'язання перед нею — ні. `force` знімає це
 * обмеження й дописує залишки:
 *
 *   гаманець → external   гроші виходять із системи, як при виплаті готівкою
 *
 * Списання лишається в журналі проводкою з поясненням, тож «куди ділися ті
 * 12 000» матиме відповідь і через рік. Сума журналу, як завжди, нульова.
 */
export async function deleteParticipant(
  { adminId, userId, force = false }: { adminId: string; userId: string; force?: boolean },
  context: RequestContext = {},
) {
  if (adminId === userId) {
    throw errors.validation('Не можна видалити самого себе', { userId: 'це ви' })
  }

  const [user] = await db
    .select()
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1)
  if (!user) throw errors.notFound('Користувача')

  const wallets = await walletsForUser(userId)
  const funded = wallets.filter((w) => w.available !== 0n)

  if (!force) {
    if (funded.length > 0) {
      throw errors.conflict('USER_HAS_FUNDS', 'На гаманці ще є кошти', {
        userId: funded.map((w) => w.currency).join(', '),
      })
    }
  }

  return db.transaction(async (tx) => {
    const now = new Date()
    const reason = `Списано при видаленні користувача ${user.displayName}`
    const writtenOff: Array<{ currency: string; amount: Money }> = []

    if (force) {
      const entries: LedgerEntryInput[] = []

      for (const wallet of funded) {
        const account = await userWallet(userId, wallet.currency, tx)
        const boundary = await externalAccount(wallet.currency, tx)
        entries.push(
          {
            accountId: account.id,
            currency: wallet.currency,
            amount: -wallet.available,
            entryType: 'adjustment',
            comment: reason,
          },
          {
            accountId: boundary.id,
            currency: wallet.currency,
            amount: wallet.available,
            entryType: 'adjustment',
            comment: reason,
          },
        )
        writtenOff.push({ currency: wallet.currency, amount: wallet.available })
      }

      if (entries.length > 0) {
        await postTransaction(
          { type: 'user_deletion', actorId: adminId, meta: { userId }, entries },
          tx,
        )
      }
    }

    await tx.update(users).set({ deletedAt: now }).where(eq(users.id, userId))
    // Токен живе своїм життям, поки сесія не відкликана.
    await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))

    await tx.insert(auditLog).values({
      id: newId('aud'),
      actorId: adminId,
      action: 'admin.delete_user',
      entity: 'user',
      entityId: userId,
      data: {
        email: user.email,
        displayName: user.displayName,
        force,
        writtenOff: writtenOff.map((row) => ({
          currency: row.currency,
          amount: row.amount.toString(),
        })),
      },
      ip: context.ip ?? null,
      userAgent: context.userAgent ?? null,
    })

    return { ok: true, writtenOff }
  })
}

/** The trail behind one participant's balances: adjustments and top-ups. */
export async function participantAdjustments(userId: string, limit = 20) {
  const rows = await db
    .select({
      id: transactions.id,
      type: transactions.type,
      meta: transactions.meta,
      actorId: transactions.actorId,
      actorName: users.displayName,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .leftJoin(users, eq(users.id, transactions.actorId))
    .where(
      and(
        sql`${transactions.type} IN ('adjustment', 'topup')`,
        sql`${transactions.meta}->>'userId' = ${userId}`,
      ),
    )
    .orderBy(desc(transactions.createdAt))
    .limit(limit)
  return rows
}
