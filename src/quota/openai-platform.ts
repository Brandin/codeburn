// OpenAI Platform capacity for `codeburn quota`: one report per admin key.
//
// OpenAI exposes no prepaid-credit balance through any API, so the ring is
// layered on what can be known:
//   1. GET /organization/spend_limit with a threshold above zero (the API
//      reports it in cents): month-to-date spend against it ('Monthly hard
//      limit' while OpenAI enforces it, else 'Monthly spend limit'). A 404, a
//      zero threshold or an inactive limit mean "no limit"; a limit that could
//      not be read (403, 429, a network error) is said in a note. Neither ever
//      fails the provider.
//   2. Else a balance the user entered (`codeburn platform-balance set`): spend
//      since that day against it, 'Credits (est.)'. Only ever an estimate, so
//      it never marks the account exhausted by itself.
//   3. Else no ring: month-to-date and today's spend as notes.
// Spend comes from the Costs API through the provider's memoized fetch
// (providers/openai-platform.ts), so it is billed dollars in UTC day buckets,
// plus usage the bill has not reached yet priced at list rates (Costs lag
// usage by hours), named in a note whenever it counts.

import { readConfig } from '../config.js'
import { getOpenAIPlatformKeys, readOpenAIPlatformKeyValue, resolveOpenAIPlatformOrgPrints, type OpenAIPlatformKey, type OpenAIPlatformOrgPrints } from '../providers/openai-platform-keys.js'
import type { OpenAIPlatformDailySpend } from '../providers/openai-platform.js'
import type { QuotaCommandWindow } from './index.js'

export const OPENAI_PLATFORM_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview'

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
  /** Spend was available, but the limit lookup failed. */
  limitUnread?: true
  credits?: { anchorUsd: number; asOf: string; spentSinceUsd: number; remainingUsd: number; expiresAt?: string }
  error?: string
  notes?: string[]
  billingUrl: string
}

/** A balance the user entered for one key id (config.openaiPlatformBalances). */
export type OpenAIPlatformBalanceAnchor = { amountUsd: number; asOf: string; expiresAt?: string; needsConfirmation?: true }

// Older versions assigned any free number starting at 2. Even if the alias
// is now gone, the id alone cannot establish who entered that balance.
export function wasNumberedPlatformId(id: string): boolean {
  return /-(?:[2-9]|[1-9]\d+)$/.test(id)
}

export type OpenAIPlatformSpendLimit = { thresholdUsd: number; enforcing: boolean }

/** A spend_limit read that failed for a reason other than "no limit": the
 *  ring falls through to the next layer and the note says why. */
export type OpenAIPlatformSpendLimitUnread = { unread: string }

export type PlatformQuotaDeps = {
  keys: () => OpenAIPlatformKey[]
  balances: () => Promise<Record<string, OpenAIPlatformBalanceAnchor>>
  dailySpend: (key: OpenAIPlatformKey, startDay: string) => Promise<OpenAIPlatformDailySpend>
  spendLimit: (key: OpenAIPlatformKey) => Promise<OpenAIPlatformSpendLimit | OpenAIPlatformSpendLimitUnread | null>
  now: () => Date
}

const UTC_NOTE = 'OpenAI buckets spend by UTC day: today and the month start at UTC midnight, not local midnight.'
const ESTIMATE_NOTES = [
  'Estimate only: OpenAI has no balance API.',
  'Since 2026-10-28, ChatGPT Pro and Business plans add monthly API credit grants that expire and are spent before purchased credits, so the real balance can differ.',
]

const lagNote = (usd: string) => `Includes ${usd} of usage OpenAI has not billed yet, priced at list rates: Costs lag usage by a few hours.`

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** A real calendar date as YYYY-MM-DD. */
export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false
  const at = new Date(`${value}T00:00:00.000Z`)
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value
}

export function localDateString(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function usd(n: number): string {
  return `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`
}

function pct(used: number, of: number): number {
  return Math.round(Math.min(100, Math.max(0, (used / of) * 100)) * 10) / 10
}

function sumDays(byDay: Map<string, number>, from: string, through: string): number {
  let total = 0
  for (const [day, value] of byDay) if (day >= from && day <= through) total += value
  return Math.round(total * 1e6) / 1e6
}

/** The UTC day that holds local midnight of `asOf` (a local date): the first
 *  Costs bucket that can hold spend made after a balance read that day. East
 *  of UTC it is the day before, so the estimate still errs toward less left. */
export function utcDayOfLocalMidnight(asOf: string): string {
  const [y, m, d] = asOf.split('-').map(Number)
  return new Date(y!, m! - 1, d!).toISOString().slice(0, 10)
}

/** The parsed spend_limit body, or null for "no limit": a missing or zero
 *  threshold, an inactive one, or one in a currency other than USD (spend is
 *  in USD). OpenAI types `threshold_amount` as an integer number of cents
 *  (10000 is $100); a numeric string or `{ value }` is read in cents too. */
export function parseSpendLimit(body: unknown): OpenAIPlatformSpendLimit | null {
  if (!body || typeof body !== 'object') return null
  const doc = body as { threshold_amount?: unknown; currency?: unknown; enforcement?: { status?: unknown } | null }
  const raw = doc.threshold_amount
  const nested = raw && typeof raw === 'object' ? raw as { value?: unknown; currency?: unknown } : undefined
  const cents = typeof raw === 'number' ? raw
    : typeof raw === 'string' && raw.trim() ? Number(raw)
      : typeof nested?.value === 'number' ? nested.value
        : NaN
  const currency = doc.currency ?? nested?.currency
  if (currency !== undefined && currency !== null && (typeof currency !== 'string' || currency.toLowerCase() !== 'usd')) return null
  const status = doc.enforcement?.status
  if (!Number.isFinite(cents) || cents <= 0 || status === 'inactive') return null
  return { thresholdUsd: Math.round(cents) / 100, enforcing: status === 'enforcing' }
}

function anchorExpired(anchor: OpenAIPlatformBalanceAnchor, now: Date): boolean {
  return anchor.expiresAt !== undefined && localDateString(now) > anchor.expiresAt
}

/** One account's report from its spend, limit and balance entry (pure).
 *  `limitNote` says why the spend limit could not be read, when it could not. */
export function buildPlatformAccountReport(input: {
  key: Pick<OpenAIPlatformKey, 'id' | 'label'>
  spend: OpenAIPlatformDailySpend
  limit: OpenAIPlatformSpendLimit | null
  limitNote?: string
  anchor?: OpenAIPlatformBalanceAnchor
  now: Date
}): PlatformAccountReport {
  const { key, spend, limit, limitNote, anchor, now } = input
  const base = { id: key.id, label: key.label, billingUrl: OPENAI_PLATFORM_BILLING_URL }
  if (!spend.ok) {
    return {
      ...base,
      available: false,
      connection: spend.failure.kind,
      windows: [],
      spend: null,
      error: spend.failure.message,
      ...(spend.failure.detail ? { notes: [`OpenAI said: ${spend.failure.detail}`] } : {}),
    }
  }

  const today = now.toISOString().slice(0, 10)
  const monthStart = `${today.slice(0, 7)}-01`
  const monthToDateUsd = sumDays(spend.byDay, monthStart, today)
  const todayUsd = sumDays(spend.byDay, today, today)
  const connected = {
    ...base, available: true, connection: 'connected' as const, spend: { monthToDateUsd, todayUsd },
    ...(!limit && limitNote ? { limitUnread: true as const } : {}),
  }
  const estimated = spend.estimatedByDay ?? new Map<string, number>()
  const lagNotes = (from: string) => {
    const unbilled = sumDays(estimated, from, today)
    return unbilled > 0 ? [lagNote(usd(unbilled))] : []
  }

  if (limit) {
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
    return {
      ...connected,
      windows: [{ label: limit.enforcing ? 'Monthly hard limit' : 'Monthly spend limit', usedPct: pct(monthToDateUsd, limit.thresholdUsd), resetsAt: nextMonth }],
      ringKind: 'spend-limit',
      limit: { thresholdUsd: limit.thresholdUsd, enforcing: limit.enforcing },
      notes: [`Month to date: ${usd(monthToDateUsd)} of ${usd(limit.thresholdUsd)}`, `Today: ${usd(todayUsd)}`, ...lagNotes(monthStart), UTC_NOTE],
    }
  }

  const spendNotes = [`Month to date: ${usd(monthToDateUsd)}`, `Today: ${usd(todayUsd)}`, ...(limitNote ? [limitNote] : [])]
  if (anchor && !anchorExpired(anchor, now)) {
    // The entry's own day counts in full, from the UTC bucket holding its
    // local midnight: what was spent before the entry is subtracted twice
    // rather than risk overstating what is left.
    const from = utcDayOfLocalMidnight(anchor.asOf)
    const spentSinceUsd = Math.max(0, sumDays(spend.byDay, from, today))
    const remainingUsd = Math.max(0, Math.round((anchor.amountUsd - spentSinceUsd) * 100) / 100)
    return {
      ...connected,
      windows: [{ label: 'Credits (est.)', usedPct: pct(spentSinceUsd, anchor.amountUsd) }],
      ringKind: 'credits-estimate',
      credits: {
        anchorUsd: anchor.amountUsd,
        asOf: anchor.asOf,
        spentSinceUsd,
        remainingUsd,
        ...(anchor.expiresAt ? { expiresAt: anchor.expiresAt } : {}),
      },
      notes: [
        `≈ ${usd(remainingUsd)} left of ${usd(anchor.amountUsd)} (your entry ${anchor.asOf} minus spend since)`,
        ...(anchor.expiresAt ? [`Your entry expires ${anchor.expiresAt}.`] : []),
        ...ESTIMATE_NOTES,
        ...spendNotes,
        ...lagNotes(from < monthStart ? from : monthStart),
        UTC_NOTE,
      ],
    }
  }

  return {
    ...connected,
    windows: [],
    notes: [
      ...spendNotes,
      ...(anchor?.expiresAt ? [`Your balance entry expired ${anchor.expiresAt}; enter a new one to estimate credits.`] : []),
      ...lagNotes(monthStart),
      UTC_NOTE,
    ],
  }
}

function validAnchor(value: unknown): value is OpenAIPlatformBalanceAnchor {
  if (!value || typeof value !== 'object') return false
  const a = value as Record<string, unknown>
  return typeof a['amountUsd'] === 'number' && Number.isFinite(a['amountUsd']) && a['amountUsd'] > 0
    && isIsoDate(a['asOf'])
    && (a['expiresAt'] === undefined || isIsoDate(a['expiresAt']))
}

/** The balance entries in config.json, malformed ones dropped. */
export async function readOpenAIPlatformBalances(): Promise<Record<string, OpenAIPlatformBalanceAnchor>> {
  const raw = (await readConfig()).openaiPlatformBalances
  const out: Record<string, OpenAIPlatformBalanceAnchor> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [id, anchor] of Object.entries(raw)) {
    if (!validAnchor(anchor)) continue
    out[id] = {
      amountUsd: anchor.amountUsd, asOf: anchor.asOf,
      ...(anchor.expiresAt ? { expiresAt: anchor.expiresAt } : {}),
      ...(anchor.idVersion !== 2 && wasNumberedPlatformId(id) ? { needsConfirmation: true } : {}),
    }
  }
  return out
}

/** What a spend_limit answer other than 200 means for the ring: a 404 is "no
 *  hard limit" (the spec's word for it), anything else a limit that could not
 *  be read, said in a note so a limit that exists is never silently missing. */
export function spendLimitStatusNote(status: number): string | null {
  if (status === 404) return null
  if (status === 401 || status === 403) return `This key cannot read the organization's spend limit (HTTP ${status}), so no limit ring is shown.`
  return `Could not read the organization's spend limit (HTTP ${status}); no limit ring this time.`
}

async function fetchSpendLimit(key: OpenAIPlatformKey): Promise<OpenAIPlatformSpendLimit | OpenAIPlatformSpendLimitUnread | null> {
  const value = await readOpenAIPlatformKeyValue(key)
  if (!value) return null
  const { openAIPlatformGet } = await import('../providers/openai-platform.js')
  try {
    const res = await openAIPlatformGet('/spend_limit', value)
    if (!res.ok) {
      await res.text().catch(() => '')
      const note = spendLimitStatusNote(res.status)
      return note ? { unread: note } : null
    }
    return parseSpendLimit(await res.json())
  } catch {
    return { unread: "Could not read the organization's spend limit (network error); no limit ring this time." }
  }
}

const defaultDeps: PlatformQuotaDeps = {
  keys: () => getOpenAIPlatformKeys(),
  balances: readOpenAIPlatformBalances,
  dailySpend: async (key, startDay) => (await import('../providers/openai-platform.js')).loadOpenAIPlatformDailySpend(key, startDay),
  spendLimit: fetchSpendLimit,
  now: () => new Date(),
}

type AccountRead = { report: PlatformAccountReport } & OpenAIPlatformOrgPrints

async function readAccount(key: OpenAIPlatformKey, anchor: OpenAIPlatformBalanceAnchor | undefined, now: Date, deps: PlatformQuotaDeps): Promise<AccountRead> {
  const monthStart = `${now.toISOString().slice(0, 7)}-01`
  // One Costs walk covers both the month and a balance entered before it.
  const live = anchor && !anchorExpired(anchor, now) ? utcDayOfLocalMidnight(anchor.asOf) : undefined
  const startDay = live && live < monthStart ? live : monthStart
  const [spend, read] = await Promise.all([
    deps.dailySpend(key, startDay),
    deps.spendLimit(key).catch(() => null),
  ])
  const unread = read && 'unread' in read ? read.unread : undefined
  const limit = read && !('unread' in read) ? read : null
  const report = buildPlatformAccountReport({ key, spend, limit, ...(unread ? { limitNote: unread } : {}), ...(anchor ? { anchor } : {}), now })
  return { report, orgPrint: spend.orgPrint, costPrint: spend.ok ? spend.costPrint : undefined }
}

/** Every configured key's report, personal/default first then by label (the
 *  key set's own order). Empty without a key. Each account answers within
 *  `timeoutMs` or reads as unreachable. */
export async function collectOpenAIPlatformAccounts(opts: { timeoutMs?: number; deps?: Partial<PlatformQuotaDeps> } = {}): Promise<PlatformAccountReport[]> {
  const deps: PlatformQuotaDeps = { ...defaultDeps, ...opts.deps }
  const keys = deps.keys()
  if (keys.length === 0) return []
  const balances = await deps.balances().catch(() => ({} as Record<string, OpenAIPlatformBalanceAnchor>))
  const now = deps.now()
  const timeoutMs = opts.timeoutMs ?? 30_000
  const reads = await Promise.all(keys.map(async key => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<AccountRead>(resolve => {
      timer = setTimeout(() => resolve({ report: {
        id: key.id,
        label: key.label,
        available: false,
        connection: 'unreachable',
        windows: [],
        spend: null,
        error: 'Timed out.',
        billingUrl: OPENAI_PLATFORM_BILLING_URL,
      } }), timeoutMs)
    })
    try {
      const anchor = balances[key.id]
      const read = await Promise.race([readAccount(key, anchor?.needsConfirmation ? undefined : anchor, now, deps), timedOut])
      if (anchor?.needsConfirmation) {
        read.report.notes = [...(read.report.notes ?? []), `The previous balance for "${key.id}" may belong to another key. Re-enter it for the correct account to estimate credits.`]
      }
      return read
    } finally {
      clearTimeout(timer)
    }
  }))
  // Two different admin keys of one org answer the same org-wide pages: the
  // later account says so, as the usage rows count that org once.
  const prints = resolveOpenAIPlatformOrgPrints(reads)
  return reads.map((read, i) => {
    const print = prints[i]
    const firstIndex = print ? prints.indexOf(print) : i
    if (firstIndex === i) return read.report
    const first = reads[firstIndex]!
    return { ...read.report, notes: [sameOrgNote(first.report.label), ...(read.report.notes ?? [])] }
  })
}

/** The note on an account whose key reads the same organization as an
 *  earlier one. */
export function sameOrgNote(label: string): string {
  return `Same organization as ${label}. CodeBurn counts this organization's usage once.`
}
