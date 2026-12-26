import { createHash } from 'node:crypto'

import { calculateCost, getShortModelName, pricingModelAt } from '../models.js'
import type { DateRange } from '../types.js'
import { callAccountKey, type Provider, type SessionSource, type SessionParser, type ParsedProviderCall } from './types.js'
import { fetchWithTimeout } from '../fetch-utils.js'
import { sanitizeError } from '../quota/security.js'
import {
  OPENAI_PLATFORM_ACCESS_DENIED,
  OPENAI_PLATFORM_FETCH_TTL_MS,
  clearOpenAIPlatformIssues,
  clearOpenAIPlatformKeyMemo,
  getOpenAIPlatformKeys,
  openAIPlatformSourcePath,
  readOpenAIPlatformKeyValue,
  recordOpenAIPlatformIssue,
  resolveOpenAIPlatformOrgPrints,
  type OpenAIPlatformIssue,
  type OpenAIPlatformKey,
  type OpenAIPlatformKeyEntry,
  type OpenAIPlatformOrgPrints,
} from './openai-platform-keys.js'

export { getOpenAIPlatformKeys, openAIPlatformEnvFingerprint, openAIPlatformIssues, openAIPlatformSourcePath, type OpenAIPlatformIssue, type OpenAIPlatformKey } from './openai-platform-keys.js'

// OpenAI Platform organization usage, read through the Admin API: daily
// aggregates per model from /usage/completions (tokens, requests) joined to
// /costs (billed dollars per line item). Like the Vercel AI Gateway report it
// carries no request ids, so nothing in a row can be matched against local
// tools that call the API with a key from the same org (API-key Codex,
// OpenCode, Cline...). Platform spend is shown as its own row and kept out of
// headline totals by default. ChatGPT-login Codex is billed to the ChatGPT
// plan, not the Platform org, and never appears here.
//
// Keys come from OPENAI_ADMIN_KEY / OPENAI_ADMIN_KEY_<SUFFIX> and from the
// encrypted store `codeburn platform-key set` writes (openai-platform-keys.ts),
// one source per distinct key. OPENAI_API_KEY is never read, and a raw key
// never leaves the fetch: sources and calls carry the key id and a short
// sha256 of it, stderr and the payload's issues only the key's label. A
// stored key is decrypted when a fetch has to run, not when it is discovered
// or when the run's memoized answer already covers the range.
//
// Every key's fetch for a range starts together, on the first source parse
// that needs it. Two different admin keys of ONE org answer the same
// org-wide pages; the later key then counts nothing, so the org is not
// counted twice.
const API_BASE = 'https://api.openai.com/v1/organization'
const COSTS_URL = `${API_BASE}/costs`
const USAGE_URL = `${API_BASE}/usage/completions`

// Bucket ceilings per page at bucket_width=1d: costs 1..180, usage max 31.
const COSTS_PAGE_LIMIT = 180
const USAGE_PAGE_LIMIT = 31
const PAGE_TIMEOUT_MS = 15_000
const MAX_PAGES = 40
// Pages walk forward from start_time, so running out of pages would drop the
// NEWEST days. A lifetime range is clamped instead, to what the 31-bucket
// usage walk can cover within MAX_PAGES.
const MAX_WINDOW_DAYS = MAX_PAGES * USAGE_PAGE_LIMIT
const MAX_RETRY_AFTER_MS = 10_000
const DEFAULT_RETRY_AFTER_MS = 1_000
// One CLI run parses several ranges (daily-cache gap, period, today); a
// long-running serve must still see new usage, so the memo expires.
const MEMO_TTL_MS = OPENAI_PLATFORM_FETCH_TTL_MS
const DAY_SECONDS = 86_400
// An OpenAI error message can run to a few sentences ("Missing scopes:
// api.usage.read. Check that you have the correct role..."): keep all of it.
const ERROR_DETAIL_MAX = 400

type KeyEntry = OpenAIPlatformKeyEntry

export type OpenAIPlatformBucket<R> = { start_time?: number; end_time?: number; results?: R[] }
export type OpenAIPlatformPage<R> = {
  data?: OpenAIPlatformBucket<R>[]
  has_more?: boolean
  next_page?: string | null
}

export type OpenAIPlatformCostResult = {
  amount?: { value?: number; currency?: string } | null
  line_item?: string | null
}

export type OpenAIPlatformUsageResult = {
  model?: string | null
  input_tokens?: number
  input_cached_tokens?: number
  input_uncached_tokens?: number
  input_cache_write_tokens?: number
  output_tokens?: number
  num_model_requests?: number
}

export type OpenAIPlatformRow = {
  day: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  requestCount: number
  costUSD: number
  // 'billed': costUSD is the day's bill for this model (0 when the day's
  // token bill landed without a line for it). 'estimated': the bill has not
  // reached this day, so the usage tokens were priced locally.
  costSource: 'billed' | 'estimated'
  /** Costs answered for this day, but Usage supplied no rows for it. */
  costsOnly?: true
}


/** Why a key's fetch produced nothing, in words an app can show as-is. */
export type OpenAIPlatformFetchFailure = Pick<OpenAIPlatformIssue, 'kind' | 'message'> & {
  /** OpenAI's own error message, sanitized. Absent for network failures. */
  detail?: string
}

const UNREADABLE_KEY: OpenAIPlatformFetchFailure = {
  kind: 'accessDenied',
  message: 'The stored OpenAI Platform key could not be read on this machine. Enter it again.',
}

const KEY_CHANGED: OpenAIPlatformFetchFailure = {
  kind: 'unreachable',
  message: 'The OpenAI Platform key changed while it was being read.',
}

async function keyEntry(key: OpenAIPlatformKey): Promise<KeyEntry | null> {
  const value = await readOpenAIPlatformKeyValue(key)
  if (value) return { ...key, value }
  if (key.source === 'store') {
    recordOpenAIPlatformIssue(key, UNREADABLE_KEY)
    warnOnce(key, 'unreadable-key', 'stored key could not be read; enter it again with codeburn platform-key set.')
  }
  return null
}

// ── Fetch ──────────────────────────────────────────────────────────────

type Window = { startTime: number; endTime: number; rangeEnd: number }

function utcMidnightSeconds(d: Date, addDays = 0): number {
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + addDays) / 1000
}

function fetchWindow(dateRange: DateRange, nowMs: number): Window | null {
  const rangeStart = utcMidnightSeconds(dateRange.start)
  const rangeEnd = utcMidnightSeconds(dateRange.end, 1)
  const endTime = Math.min(Math.floor(nowMs / 1000), rangeEnd)
  const earliest = (Math.ceil(endTime / DAY_SECONDS) - MAX_WINDOW_DAYS) * DAY_SECONDS
  const startTime = Math.max(rangeStart, earliest)
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) return null
  return { startTime, endTime, rangeEnd }
}

/** Milliseconds to wait before retrying a 429, from its Retry-After header
 * (seconds or an HTTP date), capped at 10s. */
export function retryAfterMs(header: string | null, nowMs: number = Date.now()): number {
  if (header) {
    const seconds = Number(header)
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - nowMs
    if (Number.isFinite(ms)) return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms))
  }
  return DEFAULT_RETRY_AFTER_MS
}

type Failure =
  | { kind: 'http'; status: number; detail: string }
  | { kind: 'network'; detail: string }
  | { kind: 'invalid' }

type Walk<R> =
  | { pages: OpenAIPlatformPage<R>[]; truncated: boolean; failure?: undefined }
  | { pages?: undefined; failure: Failure }

async function getWithRetry(url: string, key: string): Promise<Response> {
  const init: RequestInit = {
    method: 'GET',
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
  }
  const res = await fetchWithTimeout(url, init, PAGE_TIMEOUT_MS)
  if (res.status !== 429) return res
  await res.text().catch(() => '')
  const waitMs = retryAfterMs(res.headers.get('retry-after'))
  await new Promise(resolve => setTimeout(resolve, waitMs))
  return fetchWithTimeout(url, init, PAGE_TIMEOUT_MS)
}

// An error body can name the org, project, user or key it refused; those are
// account identifiers and stay off stderr like the key itself.
function errorDetail(error: unknown): string {
  return sanitizeError(error, ERROR_DETAIL_MAX + 200)
    .replace(/\b(?:org|user)-[A-Za-z0-9]{6,}/g, '[REDACTED]')
    .replace(/\b(?:proj|key|user|org)_[A-Za-z0-9]{6,}/g, '[REDACTED]')
    .replace(/[\x00-\x1F\x7F-\x9F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ERROR_DETAIL_MAX)
}

// OpenAI answers an error as {"error":{"message":...}}, or (the 403
// PermissionErrorResponse) {"error":"..."}; the message alone is what a person
// needs. Anything else is kept whole (then sanitized).
export function errorBodyText(body: string): string {
  try {
    const error = (JSON.parse(body) as { error?: unknown } | null)?.error
    const message = typeof error === 'string' ? error
      : error && typeof error === 'object' ? (error as { message?: unknown }).message
        : undefined
    if (typeof message === 'string' && message.trim()) return message
  } catch { /* not JSON */ }
  return body
}

async function walkPages<R>(url: string, query: Array<[string, string]>, key: string, orgHashes: Set<string>): Promise<Walk<R>> {
  const pages: OpenAIPlatformPage<R>[] = []
  let cursor: string | null = null
  try {
    for (let n = 0; n < MAX_PAGES; n++) {
      const params = new URLSearchParams(query)
      if (cursor) params.set('page', cursor)
      const res = await getWithRetry(`${url}?${params}`, key)
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        return { failure: { kind: 'http', status: res.status, detail: errorDetail(errorBodyText(body)) } }
      }
      let page: OpenAIPlatformPage<R>
      try {
        page = (await res.json()) as OpenAIPlatformPage<R>
      } catch {
        return { failure: { kind: 'invalid' } }
      }
      if (!page || typeof page !== 'object') return { failure: { kind: 'invalid' } }
      // Only a successful page can identify a key. Keep its evidence even
      // if a later page fails, without retaining the organization name.
      const org = res.headers.get('openai-organization')
      if (org) orgHashes.add(createHash('sha256').update(org).digest('hex'))
      pages.push(page)
      // The docs page on next_page alone; has_more is not consulted.
      cursor = typeof page.next_page === 'string' && page.next_page ? page.next_page : null
      if (!cursor) return { pages, truncated: false }
    }
    return { pages, truncated: true }
  } catch (err) {
    return { failure: { kind: 'network', detail: errorDetail(err) } }
  }
}

const warned = new Set<string>()

function warnOnce(key: Pick<KeyEntry, 'keyHash' | 'label'>, signature: string, message: string): void {
  const id = `${key.keyHash}|${signature}`
  if (warned.has(id)) return
  warned.add(id)
  process.stderr.write(`codeburn: OpenAI Platform (${key.label}) ${message}\n`)
}

function failureSignature(failure: Failure): string {
  return failure.kind === 'http' ? `http-${failure.status}` : failure.kind
}

function isAuthFailure(failure: Failure | undefined): boolean {
  return failure?.kind === 'http' && (failure.status === 401 || failure.status === 403)
}

function reportFailure(key: KeyEntry, what: string, failure: Failure): void {
  const signature = `${what}|${failureSignature(failure)}`
  if (failure.kind === 'network') {
    warnOnce(key, signature, `unreachable (${failure.detail}).`)
  } else if (failure.kind === 'invalid') {
    warnOnce(key, signature, `${what} returned an unreadable response.`)
  } else {
    const hint = isAuthFailure(failure) ? ` ${OPENAI_PLATFORM_ACCESS_DENIED}.` : ''
    warnOnce(key, signature, `${what} request failed (HTTP ${failure.status}).${hint}${failure.detail ? ` ${failure.detail}` : ''}`)
  }
}

/** A failed walk in the words an app shows: a key OpenAI refused is
 *  accessDenied (the admin-key hint), anything else unreachable. */
function describeFailure(what: string, failure: Failure): OpenAIPlatformFetchFailure {
  if (isAuthFailure(failure)) {
    return { kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED, ...(failure.kind === 'http' && failure.detail ? { detail: failure.detail } : {}) }
  }
  if (failure.kind === 'network') {
    return { kind: 'unreachable', message: `OpenAI Platform unreachable${failure.detail ? ` (${failure.detail})` : ''}.` }
  }
  if (failure.kind === 'invalid') return { kind: 'unreachable', message: `OpenAI Platform ${what} returned an unreadable response.` }
  return {
    kind: 'unreachable',
    message: `OpenAI Platform ${what} request failed (HTTP ${failure.status}).`,
    ...(failure.detail ? { detail: failure.detail } : {}),
  }
}

type FetchedPages = OpenAIPlatformOrgPrints & {
  orgHashes?: ReadonlySet<string>
  // null: the endpoint failed and contributes no rows.
  costPages: OpenAIPlatformPage<OpenAIPlatformCostResult>[] | null
  usagePages: OpenAIPlatformPage<OpenAIPlatformUsageResult>[] | null
  costFailure?: OpenAIPlatformFetchFailure
  /** Both endpoints failed to reach OpenAI at all (network, timeout). */
  unreachable?: true
}

// Compare all dated results, including duplicates and nested fields. Page
// boundaries, bucket end times, result order and JSON key order can all move.
function resultPrint(pages: OpenAIPlatformPage<unknown>[]): string | undefined {
  const rows = Array.from(bucketResults(pages), row => JSON.stringify(row, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
      : value))
  if (!rows.length) return undefined
  return createHash('sha256').update(rows.sort().join('\n')).digest('hex')
}

function orgPrints(costPages: FetchedPages['costPages'], usagePages: FetchedPages['usagePages'], orgHashes?: ReadonlySet<string>): OpenAIPlatformOrgPrints {
  // An explicit identity survives either endpoint failing. Conflicting
  // headers rule out matching this key, even by identical page contents.
  if (orgHashes?.size) {
    if (orgHashes.size > 1 || (!costPages && !usagePages)) return {}
    const [hash] = orgHashes
    return { orgPrint: `org:${hash}` }
  }
  if (!costPages) return {}
  const costs = resultPrint(costPages)
  const usage = usagePages && resultPrint(usagePages)
  const prints: OpenAIPlatformOrgPrints = {}
  if (usagePages && (costs || usage)) {
    prints.orgPrint = createHash('sha256').update(JSON.stringify([costs, usage])).digest('hex')
  }
  // An empty or zero bill cannot stand in for a missing usage response.
  for (const { result } of bucketResults(costPages)) {
    const amount = result.amount
    if (amount?.value && Number.isFinite(amount.value) && (amount.currency ?? 'usd').toLowerCase() === 'usd') {
      prints.costPrint = costs
      break
    }
  }
  return prints
}

async function fetchPages(key: KeyEntry, window: Window): Promise<FetchedPages> {
  const base: Array<[string, string]> = [
    ['start_time', String(window.startTime)],
    ['end_time', String(window.endTime)],
    ['bucket_width', '1d'],
  ]
  const orgHashes = new Set<string>()
  const [costs, usage] = await Promise.all([
    walkPages<OpenAIPlatformCostResult>(COSTS_URL, [...base, ['group_by', 'line_item'], ['limit', String(COSTS_PAGE_LIMIT)]], key.value, orgHashes),
    walkPages<OpenAIPlatformUsageResult>(USAGE_URL, [...base, ['group_by', 'model'], ['limit', String(USAGE_PAGE_LIMIT)]], key.value, orgHashes),
  ])

  // A bad key or a dead network fails both endpoints the same way: say so once.
  const same = costs.failure && usage.failure && failureSignature(costs.failure) === failureSignature(usage.failure)
  if (same) {
    reportFailure(key, 'usage and costs', costs.failure!)
  } else {
    if (costs.failure) reportFailure(key, 'costs', costs.failure)
    if (usage.failure) reportFailure(key, 'usage', usage.failure)
  }
  for (const [what, walk] of [['costs', costs], ['usage', usage]] as const) {
    if (walk.pages && walk.truncated) {
      warnOnce(key, `${what}|truncated`, `${what} stopped after ${MAX_PAGES} pages; later days are missing.`)
    }
  }

  // The payload's providerDetails row names this key while the failure stands;
  // a refusal on either endpoint outranks any other failure.
  const issue = isAuthFailure(costs.failure) ? describeFailure('costs', costs.failure!)
    : isAuthFailure(usage.failure) ? describeFailure('usage', usage.failure!)
      : costs.failure ? describeFailure(same ? 'usage and costs' : 'costs', costs.failure)
        : usage.failure ? describeFailure('usage', usage.failure)
          : null
  recordOpenAIPlatformIssue(key, issue ? { kind: issue.kind, message: issue.message } : null)

  return {
    orgHashes,
    costPages: costs.pages ?? null,
    usagePages: usage.pages ?? null,
    ...(costs.failure ? { costFailure: describeFailure('costs', costs.failure) } : {}),
    ...(costs.failure?.kind === 'network' && usage.failure?.kind === 'network' ? { unreachable: true as const } : {}),
    ...orgPrints(costs.pages ?? null, usage.pages ?? null, orgHashes),
  }
}

type MemoEntry = { at: number; pages: Promise<FetchedPages>; keyHash: string; startTime: number; rangeEnd: number }
const memo = new Map<string, MemoEntry>()
// A key whose last walk could not reach OpenAI at all. Later ranges in the same
// process answer with that failure at once: a black-holed network otherwise
// costs a full page timeout per key per range, and parser keepalives keep the
// apps' silence watchdogs from cutting the run short.
const unreachableKeys = new Map<string, { at: number; pages: FetchedPages }>()

/** `fetched` narrowed to the buckets that start inside [startTime, rangeEnd):
 *  a contained range answered from a wider fetch already held. */
function narrowPages(fetched: FetchedPages, startTime: number, rangeEnd: number): FetchedPages {
  const narrow = <R>(pages: OpenAIPlatformPage<R>[] | null) => pages?.map(page => ({
    ...page,
    data: (Array.isArray(page.data) ? page.data : []).filter(bucket =>
      typeof bucket?.start_time === 'number' && bucket.start_time >= startTime && bucket.start_time < rangeEnd),
  })) ?? null
  const costPages = narrow(fetched.costPages)
  const usagePages = narrow(fetched.usagePages)
  return {
    orgHashes: fetched.orgHashes,
    costPages,
    usagePages,
    ...(fetched.costFailure ? { costFailure: fetched.costFailure } : {}),
    ...(fetched.unreachable ? { unreachable: true as const } : {}),
    ...orgPrints(costPages, usagePages, fetched.orgHashes),
  }
}

/** The memoized pages of one key for one range: the same range, or a wider
 *  one fetched within the memo's lifetime, narrowed to it. The key is
 *  decrypted only here, when no answer for the range stands yet. */
function loadPages(key: OpenAIPlatformKey, dateRange: DateRange): Promise<FetchedPages> | null {
  const now = Date.now()
  const window = fetchWindow(dateRange, now)
  if (!window) return null
  // Keyed by the requested range, not the clamp to now, which moves every call.
  const memoKey = `${key.keyHash}|${utcMidnightSeconds(dateRange.start)}|${window.rangeEnd}`
  const hit = memo.get(memoKey)
  if (hit && now - hit.at < MEMO_TTL_MS) return hit.pages
  for (const [k, entry] of memo) if (now - entry.at >= MEMO_TTL_MS) memo.delete(k)
  for (const entry of memo.values()) {
    if (entry.keyHash !== key.keyHash || entry.startTime > window.startTime || entry.rangeEnd < window.rangeEnd) continue
    return entry.pages.then(fetched => narrowPages(fetched, window.startTime, window.rangeEnd))
  }
  const down = unreachableKeys.get(key.keyHash)
  if (down && now - down.at < MEMO_TTL_MS) return Promise.resolve(down.pages)
  const pages = (async (): Promise<FetchedPages> => {
    const entry = await keyEntry(key)
    if (!entry) return { costPages: null, usagePages: null, costFailure: key.source === 'store' ? UNREADABLE_KEY : KEY_CHANGED }
    const fetched = await fetchPages(entry, window)
    if (fetched.unreachable) unreachableKeys.set(key.keyHash, { at: Date.now(), pages: fetched })
    return fetched
  })()
  memo.set(memoKey, { at: now, pages, keyHash: key.keyHash, startTime: window.startTime, rangeEnd: window.rangeEnd })
  return pages
}

// Start every key together and keep the first key's attribution.
async function pagesForSource(source: SessionSource, dateRange: DateRange) {
  const keys = getOpenAIPlatformKeys()
  const index = keys.findIndex(k => openAIPlatformSourcePath(k) === source.path)
  const key = keys[index]
  if (!key) return null // Removed or swapped since discovery.
  const reads = await Promise.all(keys.map(k => loadPages(k, dateRange)))
  const pages = reads[index]
  if (!pages) return null
  const prints = resolveOpenAIPlatformOrgPrints(reads)
  const print = prints[index]
  if (!print) return { key, pages }
  const first = keys[prints.indexOf(print)]!
  if (first !== key) {
    warnOnce(key, `same-org|${first.keyHash}`, `answers with the same organization's usage as ${first.label}: counted once, under ${first.label}.`)
    return null
  }
  // Prefer one populated read. When only complementary endpoints have
  // results, join them before pricing so a bill replaces its estimate.
  const matches = reads.filter((read, i): read is FetchedPages => read !== null && prints[i] === print)
  if (matches.length === 1) return { key, pages }
  // Only this fetch can tell the daily cache which missing keys were
  // deliberately folded into this one. Carry local ids, never org prints.
  const aliases = keys.filter((k, i) => k !== key && prints[i] === print && callAccountKey(k.id)).map(k => k.id)
  const hasResults = (pages: OpenAIPlatformPage<unknown>[] | null) => pages && !bucketResults(pages).next().done
  const complete = matches.find(read => hasResults(read.costPages) && hasResults(read.usagePages))
  if (complete) return { key, pages: complete, aliases }
  const costPages = matches.find(read => hasResults(read.costPages))?.costPages ?? pages.costPages
  const usagePages = matches.find(read => hasResults(read.usagePages))?.usagePages ?? pages.usagePages
  return { key, pages: { costPages, usagePages }, aliases }
}

/** Drop memoized fetches, decrypted keys, issues and warn-once state (tests). */
export function clearOpenAIPlatformState(): void {
  memo.clear()
  unreachableKeys.clear()
  warned.clear()
  clearOpenAIPlatformKeyMemo()
  clearOpenAIPlatformIssues()
}

/** USD per UTC day, from `startDay` (YYYY-MM-DD, a UTC day) to now: the bill,
 *  plus usage the bill has not reached yet priced at list rates, which
 *  `estimatedByDay` holds again on its own. */
export type OpenAIPlatformDailySpend =
  | ({ ok: true; byDay: Map<string, number>; estimatedByDay?: Map<string, number> } & OpenAIPlatformOrgPrints)
  | { ok: false; failure: OpenAIPlatformFetchFailure; orgPrint?: string }

/** One key's spend per UTC day, through the same memoized fetch and the same
 *  rows the provider's parse yields (`codeburn quota`): billed USD lines, and
 *  usage on days the bill has not reached priced locally. */
export async function loadOpenAIPlatformDailySpend(key: OpenAIPlatformKey, startDay: string): Promise<OpenAIPlatformDailySpend> {
  const pending = loadPages(key, { start: new Date(`${startDay}T00:00:00.000Z`), end: new Date() })
  if (!pending) return { ok: true, byDay: new Map() }
  const { costPages, usagePages, costFailure, orgPrint, costPrint } = await pending
  if (!costPages) return { ok: false, orgPrint, failure: costFailure ?? { kind: 'unreachable', message: 'OpenAI Platform costs request failed.' } }
  const byDay = new Map<string, number>()
  const estimatedByDay = new Map<string, number>()
  for (const row of buildOpenAIPlatformRows(costPages, usagePages)) {
    byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.costUSD)
    if (row.costSource === 'estimated' && row.costUSD > 0) estimatedByDay.set(row.day, (estimatedByDay.get(row.day) ?? 0) + row.costUSD)
  }
  return { ok: true, byDay, ...(estimatedByDay.size > 0 ? { estimatedByDay } : {}), orgPrint, costPrint }
}

/** GET an organization Admin API path (`/spend_limit`) with a key, for the
 *  quota reader's one-off endpoints. One 429 retry; network errors reject. */
export function openAIPlatformGet(path: string, value: string): Promise<Response> {
  return getWithRetry(`${API_BASE}${path}`, value)
}

// ── Rows ───────────────────────────────────────────────────────────────

type UsageTotals = {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  requestCount: number
}

function count(n: unknown): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0
}

function formatUtcDay(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 10)
}

function* bucketResults<R>(pages: OpenAIPlatformPage<R>[]): Generator<{ day: string; result: R }> {
  for (const page of pages) {
    for (const bucket of Array.isArray(page.data) ? page.data : []) {
      if (typeof bucket?.start_time !== 'number' || !Number.isFinite(bucket.start_time)) continue
      const day = formatUtcDay(bucket.start_time)
      for (const result of Array.isArray(bucket.results) ? bucket.results : []) {
        if (result && typeof result === 'object') yield { day, result }
      }
    }
  }
}

function normalizedModelId(model: string): string {
  return model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '')
}

// The usage model a cost line's model text names, if that day has one. Line
// items name models as usage does (`gpt-4o-2024-08-06, input`), but may lead
// with a product (`evals | gpt-4o-mini-2024-07-18, input`) or drop the date.
function matchUsageModel(name: string, dayUsage: Map<string, UsageTotals> | undefined): string | undefined {
  if (!dayUsage) return undefined
  const candidates = [name]
  const bar = name.lastIndexOf(' | ')
  if (bar >= 0) candidates.push(name.slice(bar + 3).trim())
  for (const candidate of candidates) {
    if (dayUsage.has(candidate)) return candidate
    const wanted = normalizedModelId(candidate)
    const matches = [...dayUsage.keys()].filter(model => normalizedModelId(model) === wanted)
    if (matches.length === 1) return matches[0]
  }
  return undefined
}

// `<model>, <token kind>` is a token line item; one without the comma
// (`web search tool calls | gpt-4o`, `assistants api | file search`) is a
// tool or storage charge and keeps its whole text as its row's model. An
// ungrouped (null) line could hold anything, tokens included.
function costLineModel(
  lineItem: string | null | undefined,
  dayUsage: Map<string, UsageTotals> | undefined,
): { model: string; tokenLine: boolean } {
  const text = typeof lineItem === 'string' ? lineItem.trim() : ''
  if (!text) return { model: 'unknown', tokenLine: true }
  const comma = text.indexOf(', ')
  if (comma < 0) return { model: text, tokenLine: false }
  const name = text.slice(0, comma).trim() || text
  return { model: matchUsageModel(name, dayUsage) ?? name, tokenLine: true }
}

function estimateCost(model: string, day: string, usage: UsageTotals): number {
  // Platform rows are daily aggregates, so no long-context tier (that needs
  // one request's prompt size) and no batch/priority split (usage is grouped
  // by model only): everything prices at the standard rate.
  return calculateCost(
    pricingModelAt(model, `${day}T12:00:00.000Z`),
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheCreationInputTokens,
    usage.cacheReadInputTokens,
    0,
    'standard',
    0,
    'openai-platform',
  )
}

// A UTC day whose bucket closed this long ago has its whole bill: by then a
// usage model the bill names no line for is priced by the bill ($0), never
// estimated beside a line that names it differently. On a younger day (today,
// yesterday, a day still in a Costs backlog) a model without a line is usage
// the bill has not reached yet, so it is estimated.
const BILL_SETTLED_MS = 24 * 3600 * 1000

function billSettled(day: string, nowMs: number): boolean {
  return Date.parse(`${day}T00:00:00.000Z`) + DAY_SECONDS * 1000 + BILL_SETTLED_MS <= nowMs
}

/** Join usage and cost pages into one row per (UTC day, model). A null page
 * set is an endpoint that failed: usage without costs prices locally (marked
 * estimated), costs without usage are rows with no tokens. */
export function buildOpenAIPlatformRows(
  costPages: OpenAIPlatformPage<OpenAIPlatformCostResult>[] | null,
  usagePages: OpenAIPlatformPage<OpenAIPlatformUsageResult>[] | null,
  opts: { onSkippedCurrency?: (currency: string) => void; now?: number } = {},
): OpenAIPlatformRow[] {
  const nowMs = opts.now ?? Date.now()
  const usageByDay = new Map<string, Map<string, UsageTotals>>()
  for (const { day, result } of bucketResults(usagePages ?? [])) {
    const model = typeof result.model === 'string' && result.model.trim() ? result.model.trim() : 'unknown'
    const cached = count(result.input_cached_tokens)
    const cacheWrite = count(result.input_cache_write_tokens)
    // input_tokens includes cached and cache-write tokens; inputTokens here
    // is the uncached remainder, as codex.ts normalizes it.
    const uncached = typeof result.input_uncached_tokens === 'number'
      ? count(result.input_uncached_tokens)
      : Math.max(0, count(result.input_tokens) - cached - cacheWrite)
    let dayUsage = usageByDay.get(day)
    if (!dayUsage) usageByDay.set(day, dayUsage = new Map())
    const totals = dayUsage.get(model) ?? {
      inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, requestCount: 0,
    }
    totals.inputTokens += uncached
    totals.cacheReadInputTokens += cached
    totals.cacheCreationInputTokens += cacheWrite
    // Reasoning is inside output_tokens; there is no separate count.
    totals.outputTokens += count(result.output_tokens)
    totals.requestCount += count(result.num_model_requests)
    dayUsage.set(model, totals)
  }

  const costByDay = new Map<string, Map<string, number>>()
  // Days whose token bill has landed. Costs lag usage by hours, so a day
  // without one prices its usage locally; a settled day with one is priced by
  // the bill alone, so a model whose line names it differently is never
  // billed twice (once billed, once estimated). A day still settling has only
  // part of its bill, so its unbilled models are estimated (billSettled).
  const billedDays = new Set<string>()
  const skippedCurrencies = new Set<string>()
  for (const { day, result } of bucketResults(costPages ?? [])) {
    const value = result.amount?.value
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    const currency = (result.amount?.currency ?? 'usd').toLowerCase()
    if (currency !== 'usd') {
      if (!skippedCurrencies.has(currency)) {
        skippedCurrencies.add(currency)
        opts.onSkippedCurrency?.(currency)
      }
      continue
    }
    const { model, tokenLine } = costLineModel(result.line_item, usageByDay.get(day))
    if (tokenLine) billedDays.add(day)
    let dayCosts = costByDay.get(day)
    if (!dayCosts) costByDay.set(day, dayCosts = new Map())
    dayCosts.set(model, (dayCosts.get(model) ?? 0) + value)
  }

  const rows: OpenAIPlatformRow[] = []
  const days = [...new Set([...usageByDay.keys(), ...costByDay.keys()])].sort()
  for (const day of days) {
    const dayUsage = usageByDay.get(day)
    const dayCosts = costByDay.get(day)
    const models = [...new Set([...(dayUsage?.keys() ?? []), ...(dayCosts?.keys() ?? [])])].sort()
    for (const model of models) {
      const usage = dayUsage?.get(model)
      const billed = dayCosts?.get(model)
      const costSource = billed !== undefined || (billedDays.has(day) && billSettled(day, nowMs)) ? 'billed' : 'estimated'
      const costUSD = billed ?? (costSource === 'estimated' && usage ? estimateCost(model, day, usage) : 0)
      const tokens = usage
        ? usage.inputTokens + usage.outputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens
        : 0
      // A zero line or offsetting charges can reverse a previously sealed
      // bill. Only an empty Usage row without a Costs line is disposable.
      if (billed === undefined && tokens === 0 && !usage?.requestCount) continue
      rows.push({
        day,
        model,
        inputTokens: usage?.inputTokens ?? 0,
        outputTokens: usage?.outputTokens ?? 0,
        cacheReadInputTokens: usage?.cacheReadInputTokens ?? 0,
        cacheCreationInputTokens: usage?.cacheCreationInputTokens ?? 0,
        requestCount: usage?.requestCount ?? 0,
        costUSD,
        costSource,
        ...(!dayUsage ? { costsOnly: true as const } : {}),
      })
    }
  }
  return rows
}

// ── Provider ───────────────────────────────────────────────────────────

/** Where a row sits in time: noon UTC of its bucket day, the local day it
 *  overlaps most. Today's bucket is still filling, and pinned to noon it would
 *  lie in the future until 12:00 UTC, where a "today" range (which ends now)
 *  drops it; it sits at now instead. */
export function openAIPlatformRowTimestamp(day: string, nowMs: number = Date.now()): string {
  const start = Date.parse(`${day}T00:00:00.000Z`)
  const noon = start + DAY_SECONDS * 500
  return new Date(Math.max(start, Math.min(noon, nowMs))).toISOString()
}

function createParser(
  source: SessionSource,
  seenKeys: Set<string>,
  dateRange?: DateRange,
): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      if (!dateRange) return
      // Today's cutoff predates the fetch. Never clamp a closed local day:
      // west of UTC its end can fall inside the next UTC bucket.
      const now = new Date()
      const rowTime = dateRange.end.toDateString() === now.toDateString()
        ? Math.min(dateRange.end.getTime(), now.getTime()) : now.getTime()
      const read = await pagesForSource(source, dateRange)
      if (!read) return
      const { key, pages: { costPages, usagePages } } = read
      const nowMs = Date.now()
      const rows = buildOpenAIPlatformRows(costPages, usagePages, {
        now: nowMs,
        onSkippedCurrency: currency => warnOnce(
          key,
          `currency|${currency}`,
          `skipped costs billed in ${currency.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8)} (only USD is supported).`,
        ),
      })
      const account = callAccountKey(key.id)

      for (const row of rows) {
        const deduplicationKey = `openai-platform:${key.keyHash}:${row.day}:${row.model}`
        if (seenKeys.has(deduplicationKey)) continue
        seenKeys.add(deduplicationKey)

        // One row is a whole UTC day of one model's requests; only request
        // counters read requestCount (behavioralCallWeight). A row with no
        // request (a tool or storage charge, a cost line no usage model
        // matches) is spend, not a request: weightless like supplementary
        // accounting, its cost and tokens kept.
        yield {
          provider: 'openai-platform',
          model: row.model,
          ...(account ? { account } : {}),
          ...(read.aliases?.length ? { platformAliases: read.aliases } : {}),
          ...(row.costsOnly ? { platformCostsOnly: true } : {}),
          ...(row.requestCount > 1 ? { requestCount: row.requestCount } : {}),
          ...(row.requestCount === 0 ? { supplementaryAccounting: true } : {}),
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cacheCreationInputTokens: row.cacheCreationInputTokens,
          cacheReadInputTokens: row.cacheReadInputTokens,
          cachedInputTokens: 0,
          reasoningTokens: 0,
          webSearchRequests: 0,
          costUSD: row.costUSD,
          ...(row.costSource === 'billed' ? { costFromBilling: true } : { costIsEstimated: true }),
          billing: 'metered',
          tools: [],
          bashCommands: [],
          timestamp: openAIPlatformRowTimestamp(row.day, rowTime),
          speed: 'standard',
          deduplicationKey,
          userMessage: '',
          sessionId: `${key.id}:${row.day}:${row.model}`,
          project: source.project,
        }
      }
    },
  }
}

export const openaiPlatform: Provider = {
  name: 'openai-platform',
  displayName: 'OpenAI Platform',
  network: true,

  modelDisplayName(model: string): string {
    return getShortModelName(model)
  },

  toolDisplayName(rawTool: string): string {
    return rawTool
  },

  async discoverSessions(): Promise<SessionSource[]> {
    const keys = getOpenAIPlatformKeys()
    return keys.map(key => ({
      path: openAIPlatformSourcePath(key),
      project: keys.length > 1 ? `OpenAI Platform (${key.label})` : 'OpenAI Platform',
      provider: 'openai-platform',
    }))
  },

  createSessionParser(
    source: SessionSource,
    seenKeys: Set<string>,
    dateRange?: DateRange,
  ): SessionParser {
    return createParser(source, seenKeys, dateRange)
  },
}
