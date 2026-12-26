// OpenAI Platform's quota row, read through the CLI rather than fetched here.
// The admin keys live in the CLI's encrypted store and only the CLI decrypts
// one, at the moment a request needs it, so this process never holds a key:
// `platform-key list` (metadata only) says whether any key exists, and
// `quota --provider openai-platform --format json` carries each key's billing
// state as platformAccounts. That scoped read touches no other provider, so it
// never repeats this process's own reads, never reaches a coding tool's login
// in the keychain and never rotates an OAuth token this process also holds.

import type { PlatformAccountReport, QuotaCommandWindow, QuotaProvider, QuotaWindow } from './types'

export const PLATFORM_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview'

/** The CLI read this fetcher spawns (cli.ts spawnCli), injectable for tests. */
export type CliRead = (args: string[], opts?: { timeoutMs?: number; priority?: 'interactive' | 'background'; signal?: AbortSignal }) => Promise<unknown>

export type PlatformFetchOptions = {
  run: CliRead
  /** Aborting ends the CLI child too (invalidate after a key or balance change). */
  signal: AbortSignal
  /** A forced refresh: the read runs at interactive priority. */
  allowKeychain: boolean
}

export const PLATFORM_QUOTA_ARGS = ['quota', '--provider', 'openai-platform', '--format', 'json']

// The scoped `quota` stays silent until it prints, so the idle timeout is its
// whole runtime. The CLI gives each key up to 30s before it reads as unreachable.
const QUOTA_TIMEOUT_MS = 60_000

/** Key shapes are redacted the way sanitizeError does, but only at real key
 *  length: the CLI's own advice names the "sk-admin-" prefix, which must
 *  survive to be useful. Every OpenAI key is far longer than its prefix. */
export function redactPlatformText(text: string): string {
  return text
    .replace(/\0/g, '')
    .replace(/Bearer\s+[^\s,;"']+/gi, '[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9._-]+/g, '[REDACTED]')
    .slice(0, 240)
}

function unavailable(connection: QuotaProvider['connection'], footerLines: string[] = []): QuotaProvider {
  return { provider: 'openai-platform', connection, primary: null, details: [], planLabel: null, footerLines }
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0

function parseWindow(value: unknown): QuotaCommandWindow | null {
  const raw = value as Record<string, unknown> | null
  if (!raw || !text(raw.label) || !finite(raw.usedPct)) return null
  return { label: raw.label, usedPct: raw.usedPct, ...(text(raw.resetsAt) ? { resetsAt: raw.resetsAt } : {}) }
}

/** The CLI's platformAccounts with every field checked, since the renderer
 *  draws them as they are. A row without an id, label or connection is dropped;
 *  a malformed optional block is dropped on its own. */
export function parsePlatformAccounts(value: unknown): PlatformAccountReport[] {
  if (!Array.isArray(value)) return []
  const rows: PlatformAccountReport[] = []
  for (const entry of value) {
    const raw = entry as Record<string, unknown> | null
    if (!raw || !text(raw.id) || !text(raw.label)) continue
    const connection = raw.connection
    if (connection !== 'connected' && connection !== 'accessDenied' && connection !== 'unreachable') continue
    const windows = Array.isArray(raw.windows) ? raw.windows.map(parseWindow).filter((row): row is QuotaCommandWindow => row !== null).slice(0, 1) : []
    const spend = raw.spend as Record<string, unknown> | null | undefined
    const limit = raw.limit as Record<string, unknown> | undefined
    const credits = raw.credits as Record<string, unknown> | undefined
    const billingUrl = text(raw.billingUrl) && raw.billingUrl.startsWith('https://platform.openai.com/') ? raw.billingUrl : PLATFORM_BILLING_URL
    rows.push({
      id: raw.id,
      label: raw.label,
      available: raw.available === true,
      connection,
      windows,
      ...(raw.ringKind === 'spend-limit' || raw.ringKind === 'credits-estimate' ? { ringKind: raw.ringKind } : {}),
      spend: spend && finite(spend.monthToDateUsd) && finite(spend.todayUsd) ? { monthToDateUsd: spend.monthToDateUsd, todayUsd: spend.todayUsd } : null,
      ...(limit && finite(limit.thresholdUsd) ? { limit: { thresholdUsd: limit.thresholdUsd, enforcing: limit.enforcing === true } } : {}),
      ...(raw.limitUnread === true ? { limitUnread: true } : {}),
      ...(credits && finite(credits.anchorUsd) && text(credits.asOf) && finite(credits.spentSinceUsd) && finite(credits.remainingUsd)
        ? { credits: { anchorUsd: credits.anchorUsd, asOf: credits.asOf, spentSinceUsd: credits.spentSinceUsd, remainingUsd: credits.remainingUsd, ...(text(credits.expiresAt) ? { expiresAt: credits.expiresAt } : {}) } }
        : {}),
      ...(text(raw.error) ? { error: redactPlatformText(raw.error) } : {}),
      ...(Array.isArray(raw.notes) ? { notes: raw.notes.filter(text).map(redactPlatformText) } : {}),
      billingUrl,
    })
  }
  return rows
}

function toWindow(window: QuotaCommandWindow): QuotaWindow {
  return { label: window.label, percent: window.usedPct / 100, resetsAt: window.resetsAt ?? null }
}

/** The row Plans and Settings list: the first key's state, every key attached.
 *  A credits estimate stays on the per-key cards: as the row's own window it
 *  would read like a real limit wherever rows are ranked by how full they are
 *  (the IDE status bar), and a guess must never be the thing that looks spent. */
export function platformQuota(accounts: PlatformAccountReport[]): QuotaProvider {
  const first = accounts[0]!
  const windows = first.ringKind === 'credits-estimate' ? [] : first.windows.map(toWindow)
  return {
    provider: 'openai-platform',
    connection: first.connection === 'connected' ? 'connected' : first.connection === 'accessDenied' ? 'accessDenied' : 'transientFailure',
    primary: windows[0] ?? null,
    details: windows,
    planLabel: accounts.map(account => account.label).join(', '),
    footerLines: first.error ? [first.error] : [],
    platformAccounts: accounts,
  }
}

/**
 * Null when there is no row to show: no key configured, or a CLI that predates
 * the key store. A failed key listing is also null rather than an error card,
 * and Plans keeps the last row it had through a missing one.
 */
export async function fetchOpenAIPlatformQuota(options: PlatformFetchOptions): Promise<{ quota: QuotaProvider } | null> {
  const priority = options.allowKeychain ? 'interactive' : 'background'
  let keys: unknown
  try {
    keys = (await options.run(['platform-key', 'list', '--format', 'json'], { priority, signal: options.signal }) as { keys?: unknown } | null)?.keys
  } catch {
    return null
  }
  if (!Array.isArray(keys) || keys.length === 0) return null
  if (options.signal.aborted) return { quota: unavailable('disconnected') }
  let report: { platformAccounts?: unknown } | null
  try {
    report = await options.run(PLATFORM_QUOTA_ARGS, { timeoutMs: QUOTA_TIMEOUT_MS, priority, signal: options.signal }) as typeof report
  } catch {
    return { quota: unavailable('transientFailure') }
  }
  const accounts = parsePlatformAccounts(report?.platformAccounts)
  return accounts.length === 0 ? null : { quota: platformQuota(accounts) }
}
