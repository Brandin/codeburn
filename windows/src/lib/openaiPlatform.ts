/// OpenAI Platform, as `codeburn quota --format json` reports it per admin key
/// (`platformAccounts`, PlatformAccountReport in the CLI). OpenAI has no prepaid-balance API,
/// so the ring is layered: a monthly spend limit when the org has one, else the reader's own
/// balance entry minus spend since (an estimate), else no ring and the spend as plain figures.
/// Pure presentation, so every rule can be checked against literals.

import { USD, formatCurrency } from './currency'
import type { QuotaWindow } from './quota'

export const OPENAI_PLATFORM_ID = 'openai-platform'
export const OPENAI_PLATFORM_NAME = 'OpenAI Platform'
export const BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview'
export const ADMIN_KEYS_URL = 'https://platform.openai.com/settings/organization/admin-keys'
/// The CLI's own wording for a key OpenAI refused (a project key, or an admin key without the
/// Usage API read scope). Used only when an answer carries no text of its own.
export const ACCESS_DENIED_MESSAGE = 'Needs an organization Admin key (sk-admin-…) with Usage API: Read'
/// An estimate is never drawn as used up: the reader's entry can be stale or miss a grant, so
/// only OpenAI's own billing page can say the credits are gone.
export const ESTIMATE_MAX_PCT = 99

export type PlatformAccount = {
  id: string
  label: string
  available: boolean
  connection: 'connected' | 'accessDenied' | 'unreachable'
  /// Zero or one ring: 'Monthly hard limit', 'Monthly spend limit' or 'Credits (est.)'.
  windows: QuotaWindow[]
  ringKind?: 'spend-limit' | 'credits-estimate'
  spend: { monthToDateUsd: number; todayUsd: number } | null
  limit?: { thresholdUsd: number; enforcing: boolean }
  limitUnread?: true
  credits?: { anchorUsd: number; asOf: string; spentSinceUsd: number; remainingUsd: number; expiresAt?: string }
  error?: string
  notes?: string[]
  billingUrl: string
}

export function isEstimate(account: PlatformAccount): boolean {
  return account.ringKind === 'credits-estimate'
}

/// The account's ring, if it has one, with an estimate held short of 100%.
export function platformWindows(account: PlatformAccount): QuotaWindow[] {
  const ring = account.windows[0]
  if (!ring) return []
  return [isEstimate(account) ? { ...ring, usedPct: Math.min(ring.usedPct, ESTIMATE_MAX_PCT) } : ring]
}

/// The caption under a ring: the window's own label, without the "Monthly" every limit
/// shares, so it fits under a ring at the smallest dock size.
export function ringCaption(account: PlatformAccount): string | null {
  const label = account.windows[0]?.label
  return label ? label.replace(/^Monthly\s+/i, '').replace(/^./, c => c.toUpperCase()) : null
}

const money = (n: number) => formatCurrency(n, USD)

/// "$12.40 this month · $1.20 today", or null before a key has answered.
export function spendLine(account: PlatformAccount): string | null {
  if (!account.spend) return null
  return `${money(account.spend.monthToDateUsd)} this month · ${money(account.spend.todayUsd)} today`
}

/// What the ring measures, in dollars: what is left of the reader's entry, or the month's
/// spend against the limit. Null on a key with no ring.
export function capacityLine(account: PlatformAccount): string | null {
  if (account.ringKind === 'credits-estimate' && account.credits) {
    return `≈ ${money(Math.max(0, account.credits.remainingUsd))} left of ${money(account.credits.anchorUsd)}`
  }
  if (account.ringKind === 'spend-limit' && account.limit) {
    return `${money(account.spend?.monthToDateUsd ?? 0)} of ${money(account.limit.thresholdUsd)}`
  }
  return null
}

/// Where an estimate comes from, said every time it is shown.
export function estimateSource(account: PlatformAccount): string | null {
  if (!isEstimate(account) || !account.credits) return null
  const expiry = account.credits.expiresAt ? ` · expires ${account.credits.expiresAt}` : ''
  return `Your entry ${account.credits.asOf} minus spend since${expiry}`
}

export function connectionLabel(account: PlatformAccount): string {
  if (account.connection === 'accessDenied') return 'Access denied'
  if (account.connection === 'unreachable') return 'Unreachable'
  return 'Connected'
}

/// The reason a key gives no figures, or null for a connected one.
export function accountProblem(account: PlatformAccount): string | null {
  if (account.connection === 'accessDenied') return account.error ?? ACCESS_DENIED_MESSAGE
  if (account.connection === 'unreachable') return account.error ?? 'OpenAI could not be reached.'
  return account.available ? null : account.error ?? null
}

/// Older CLIs report a partial read in the notes alone. A 404 means no limit
/// and carries no failure note.
export function limitWarning(account: PlatformAccount): string | null {
  if (account.limit) return null
  const unread = account.limitUnread || account.notes?.some(note =>
    /^(?:This key cannot|Could not) read the organization's spend limit\b/i.test(note),
  )
  return unread ? 'Monthly spend limit unavailable' : null
}

/// Every line a hover card or settings row has room for, in reading order.
export function summaryLines(account: PlatformAccount): string[] {
  const problem = accountProblem(account)
  if (problem) return [problem]
  const capacity = capacityLine(account)
  const warning = limitWarning(account)
  return [
    ...(capacity ? [isEstimate(account) ? `${capacity} (estimate)` : capacity] : []),
    ...(spendLine(account) ? [spendLine(account)!] : []),
    ...(warning ? [warning] : []),
  ]
}
