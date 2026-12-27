import type { FastifyRequest, preHandlerAsyncHookHandler } from 'fastify'
import type { db } from './db/index.ts'

/**
 * Shared vocabulary for the whole server. Two things earn a name here:
 * amounts (always BigInt in memory, always a string on the wire) and the
 * account model the ledger is built on.
 */

/** Minor units. Never a number — see money/amount.ts. */
export type Money = bigint

/** What a Money looks like once it leaves over HTTP: "100500". */
export type MoneyString = string

export type AccountKind =
  | 'user_wallet'
  | 'user_hold'
  // Архів вкладів у бізнеси, яких у додатку більше немає. Залишок завжди
  // нульовий (кошти перенесено на гаманець міграцією 0006), але проводки
  // лишаються частиною виписки людини. Жив від'ємним, як і будь-який борг.
  | 'member_claim'
  | 'platform_fee'
  | 'platform_fx'
  | 'external'

export type OwnerType = 'user' | 'platform'

export type EntryType =
  | 'transfer_out'
  | 'transfer_in'
  | 'fx'
  | 'fee'
  | 'topup'
  // Людина записала собі власні кошти сама, без адміна. Окремий тип, а не
  // `topup`: у виписці має бути видно, які гроші провів адміністратор, а які
  // власник вписав із голови — інакше зошит не відрізнити від підробки.
  | 'self_topup'
  // Дзеркало `self_topup`: людина забрала власні гроші з реєстру. Теж окремий
  // тип — «зняв сам» і «списав адмін» у виписці не одне й те саме.
  | 'self_withdrawal'
  // Admin correction of a participant's wallet — balanced against `external`,
  // like a top-up, because a balance is a ledger sum and never a field.
  | 'adjustment'

export type FeeKind = 'transfer'

/** One side of a ledger transaction. */
export interface LedgerEntryInput {
  accountId: string
  currency: string
  amount: Money
  entryType?: EntryType | string
  comment?: string | null
  counterpartyId?: string | null
}

export interface PostTransactionInput {
  type: string
  entries: LedgerEntryInput[]
  idempotencyKey?: string | null
  actorId?: string | null
  meta?: Record<string, unknown>
  /** Коли операція сталася, якщо це не «зараз»: запис заднім числом. */
  occurredAt?: Date
}

export interface PostedTransaction {
  transactionId: string
  replayed: boolean
}

/**
 * A drizzle transaction handle, or the root client. Domain functions take this
 * so they compose inside one SQL transaction — that is what keeps a repayment
 * and its splits from ever being half-written.
 */
export type Db = typeof db
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0]
export type DbOrTx = Db | Tx

/** The authenticated user attached to a request by plugins/auth.ts. */
export interface AuthUser {
  id: string
  email: string | null
  displayName: string
  isAdmin: boolean
  sessionId: string
  expiresAt: Date
}

export interface RequestContext {
  ip?: string | null
  userAgent?: string | null
}

export const contextOf = (request: FastifyRequest): RequestContext => ({
  ip: request.ip,
  userAgent: request.headers['user-agent'] ?? null,
})

// Fastify decorators, declared once so every route file sees them.
declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser
  }
  interface FastifyInstance {
    authenticate: preHandlerAsyncHookHandler
    optionalAuth: preHandlerAsyncHookHandler
    guard: (required?: Array<'admin'>) => preHandlerAsyncHookHandler
  }
}
