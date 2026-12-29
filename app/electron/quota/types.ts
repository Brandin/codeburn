export type QuotaWindow = {
  label: string
  /** The label without its figures, set only where the label carries some. */
  name?: string
  percent: number
  resetsAt: string | null
  /** How long the limit counts before it starts again, where the service says. */
  windowSeconds?: number
}

/** One `quota --format json` window as the CLI writes it: `usedPct` is 0-100. */
export type QuotaCommandWindow = { label: string; usedPct: number; resetsAt?: string }

/** One OpenAI Platform admin key's billing state, verbatim from the CLI's
 *  `quota --format json` `platformAccounts` (src/quota). OpenAI has no
 *  prepaid-balance API, so the one ring is the org's monthly spend limit when
 *  it has one, else an estimate from a balance the user entered, else none.
 *  Amounts are USD as OpenAI bills them. */
export type PlatformAccountReport = {
  id: string
  label: string
  available: boolean
  connection: 'connected' | 'accessDenied' | 'unreachable'
  /** 0 or 1 ring: 'Monthly hard limit' | 'Monthly spend limit' | 'Credits (est.)'. */
  windows: QuotaCommandWindow[]
  ringKind?: 'spend-limit' | 'credits-estimate'
  spend: { monthToDateUsd: number; todayUsd: number } | null
  limit?: { thresholdUsd: number; enforcing: boolean }
  limitUnread?: true
  credits?: { anchorUsd: number; asOf: string; spentSinceUsd: number; remainingUsd: number; expiresAt?: string }
  error?: string
  notes?: string[]
  billingUrl: string
}
export const FIVE_HOURS = 5 * 3600
export const WEEK = 7 * 86_400

export type QuotaProvider = {
  provider: 'claude' | 'codex' | 'gemini' | 'copilot' | 'antigravity' | 'kimi' | 'zcode' | 'grokbot' | 'openai-platform'
  /** `keychainUnchecked` is darwin-only and distinct from `disconnected`: no
   *  credential file was found and the keychain has NOT been looked at yet
   *  (a keychain read raises a one-time macOS dialog, so only a user-initiated
   *  forced refresh does one). It means "we do not know", not "logged out". */
  connection: 'connected' | 'disconnected' | 'keychainUnchecked' | 'accessDenied' | 'loading' | 'stale' | 'transientFailure' | 'terminalFailure'
  primary: QuotaWindow | null
  details: QuotaWindow[]
  planLabel: string | null
  footerLines: string[]
  /** Set when the provider is in a 429 backoff window (rate limited by the
   *  upstream quota endpoint), so the UI can say so honestly instead of the
   *  generic "waiting" copy. */
  rateLimited?: boolean
  /** Set when the failure is an authentication expiry the user can fix by
   *  (re)connecting — a 401/403 from the quota endpoint or an expired token —
   *  as opposed to a genuinely terminal state (retired tier, no allowance). The
   *  UI shows the Connect affordance only when this is set. On `disconnected`:
   *  the tool itself said it is signed out, so an earlier reading is not kept. */
  connectable?: boolean
  /** OpenAI Platform only: every configured key, first one first. The row's own
   *  windows and connection summarise that first key. */
  platformAccounts?: PlatformAccountReport[]
  /** When the service gave these numbers, which outlive a reading that fails. */
  readAt?: number
  /** A part of the answer did not arrive, so it is not in the limit history. */
  partial?: true
}

export type ProviderName = QuotaProvider['provider']
