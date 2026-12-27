import { eq, sql } from 'drizzle-orm'
import { db } from '../db/index.ts'
import { accounts, ledgerEntries } from '../../db/schema/index.ts'
import { userAccountScope } from '../money/accounts.ts'
import { walletsForUser } from '../money/balances.ts'
import { valuationTable } from '../money/valuation.ts'
import type { Money } from '../types.ts'

interface HistoryPoint {
  date: string
  totalBase: Money
  currencies: Record<string, Money>
}

/** YYYY-MM-DD в UTC — ключ, за яким групується день. */
export const dayKey = (date: Date | string = new Date()): string =>
  new Date(date).toISOString().slice(0, 10)

const addDays = (key: string, days: number): string => {
  const d = new Date(`${key}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return dayKey(d)
}

/**
 * Графік портфеля, виведений із журналу проводок.
 *
 * Не зі знімків: знімок з'являється лише в той день, коли працював джоб, тож
 * вимкнений на ніч сервер лишав би в історії дірку, а рік тому знімків немає
 * взагалі. Журнал натомість пам'ятає кожен рух від першого дня, тому графік
 * будується заднім числом і точно — це та сама сума проводок, що й будь-який
 * баланс у цьому додатку.
 *
 * Оцінка в базовій валюті робиться за поточним курсом на всю історію: так
 * крива показує рух власне грошей, а не коливання курсу під ними.
 */
export async function balanceHistory({
  userId,
  from,
  to,
  currency,
}: {
  userId: string
  from?: string
  to?: string
  currency?: string
}): Promise<HistoryPoint[]> {
  const { toBase } = await valuationTable()

  const rows = await db
    .select({
      day: sql<string>`to_char(date_trunc('day', ${ledgerEntries.createdAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`,
      currency: ledgerEntries.currency,
      kind: accounts.kind,
      delta: sql<string>`SUM(${ledgerEntries.amount})`,
    })
    .from(ledgerEntries)
    .innerJoin(accounts, eq(accounts.id, ledgerEntries.accountId))
    .where(userAccountScope(userId))
    .groupBy(sql`1`, ledgerEntries.currency, accounts.kind)
    .orderBy(sql`1`)

  if (rows.length === 0) return []

  const series = rows
    .filter((row) => !currency || row.currency === currency)
    .map((row) => ({
      day: row.day,
      currency: row.currency,
      // Архів вкладів жив у журналі від'ємним; для людини це були її гроші.
      delta: row.kind === 'member_claim' ? -BigInt(row.delta) : BigInt(row.delta),
    }))
  if (series.length === 0) return []

  const byDay = new Map<string, typeof series>()
  for (const row of series) {
    const bucket = byDay.get(row.day) ?? []
    bucket.push(row)
    byDay.set(row.day, bucket)
  }

  const first = series[0]!.day
  const last = dayKey(to ?? new Date())
  const start = from ? dayKey(from) : first
  const points: HistoryPoint[] = []

  // Наростаючий підсумок від першого руху: залишок дня — це сума всього, що
  // сталося включно з ним, тож дні без проводок просто повторюють попередній.
  const running = new Map<string, Money>() // валюта → залишок
  for (let day = first < start ? first : start; day <= last; day = addDays(day, 1)) {
    for (const row of byDay.get(day) ?? []) {
      running.set(row.currency, (running.get(row.currency) ?? 0n) + row.delta)
    }
    if (day < start) continue

    const point: HistoryPoint = { date: day, totalBase: 0n, currencies: {} }
    for (const [code, amount] of running) {
      point.totalBase += toBase(amount, code)
      point.currencies[code] = amount
    }
    points.push(point)
  }

  return points
}

/**
 * Скільки в людини всього — і скільки в кожній валюті.
 *
 * `in` — валюта, у якій показати підсумок; гроші при цьому не рухаються,
 * перерахунок робиться на льоту за середнім курсом.
 */
export async function summary(userId: string, { in: target }: { in?: string | null } = {}) {
  const { toBase, base } = await valuationTable(target)
  const wallets = await walletsForUser(userId)

  return {
    baseCurrency: base,
    netWorth: wallets.reduce((sum, w) => sum + toBase(w.total, w.currency), 0n),
    // Людина тримає гроші в тих валютах, у яких тримає, і «скільки в мене
    // доларів» — питання, на яке сума в гривні не відповідає.
    byCurrency: wallets
      .filter((w) => w.total !== 0n)
      .map((w) => ({ currency: w.currency, total: w.total }))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
  }
}

/**
 * CSV export of the transaction history (§7).
 *
 * Той самий перелік рухів, що й на екрані, тож і межа та сама. Інакше файл суперечив би тій виписці,
 * з якої його завантажили.
 */
export async function exportCsv(userId: string): Promise<string> {
  const rows = await db
    .select({
      createdAt: ledgerEntries.createdAt,
      type: ledgerEntries.entryType,
      currency: ledgerEntries.currency,
      amount: ledgerEntries.amount,
      comment: ledgerEntries.comment,
      accountKind: accounts.kind,
    })
    .from(ledgerEntries)
    .innerJoin(accounts, eq(accounts.id, ledgerEntries.accountId))
    .where(userAccountScope(userId))
    .orderBy(ledgerEntries.createdAt)

  const escape = (value: unknown) => `"${String(value ?? '').replace(/"/g, '""')}"`
  const lines = ['date,type,currency,amount,comment']
  for (const row of rows) {
    lines.push(
      [
        row.createdAt.toISOString(),
        row.type,
        row.currency,
        // Знак — як у виписці: архів вкладів перевертається.
        (row.accountKind === 'member_claim' ? -row.amount : row.amount).toString(),
        escape(row.comment),
      ].join(','),
    )
  }
  return lines.join('\n')
}
