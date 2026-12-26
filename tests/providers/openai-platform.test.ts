import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { behavioralCallWeight } from '../../src/behavioral-weight.js'
import { calculateCost } from '../../src/models.js'
import {
  buildOpenAIPlatformRows,
  clearOpenAIPlatformState,
  errorBodyText,
  getOpenAIPlatformKeys,
  openAIPlatformEnvFingerprint,
  openAIPlatformIssues,
  openAIPlatformRowTimestamp,
  openAIPlatformSourcePath,
  openaiPlatform,
  retryAfterMs,
  type OpenAIPlatformCostResult,
  type OpenAIPlatformPage,
  type OpenAIPlatformUsageResult,
} from '../../src/providers/openai-platform.js'
import { saveOpenAIPlatformKey, useOpenAIPlatformSecretRunner } from '../../src/providers/openai-platform-keys.js'
import type { ParsedProviderCall, SessionSource } from '../../src/providers/types.js'
import { openSecretStore, type SecretCommand, type SecretRunner } from '../../src/secret-store.js'
import { setHome } from '../setup/home.js'

type CostPage = OpenAIPlatformPage<OpenAIPlatformCostResult>
type UsagePage = OpenAIPlatformPage<OpenAIPlatformUsageResult>

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../fixtures/openai-platform/${name}`, import.meta.url), 'utf-8')) as T
}

const COSTS: CostPage[] = [fixture('costs-page-1.json'), fixture('costs-page-2.json')]
const USAGE: UsagePage[] = [fixture('usage-page-1.json'), fixture('usage-page-2.json')]

// Fake values: the suite never sees a real admin key (env is isolated below).
const DEFAULT_KEY = 'sk-admin-test-default-000'
const PERSONAL_KEY = 'sk-admin-test-personal-111'
const BUSINESS_KEY = 'sk-admin-test-business-222'

// The fixture days are 2026-10-27..30 UTC; "now" is mid-day on the last one.
const RANGE = { start: new Date('2026-10-27T00:00:00.000Z'), end: new Date('2026-10-30T23:59:59.999Z') }
const NOW = new Date('2026-10-30T15:00:00.000Z')
const DAY = 86_400
const OCT_27 = 1793059200
const NOW_SECONDS = NOW.getTime() / 1000

function hash12(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

type Handler = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>

function serve(handler: Handler) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(new URL(String(input)), init))
  globalThis.fetch = fetchMock as unknown as typeof fetch
  return fetchMock
}

function fixtureHandler(url: URL): Response {
  const page = url.searchParams.get('page')
  if (url.pathname === '/v1/organization/costs') return json(page === 'page_costs_2' ? COSTS[1] : COSTS[0])
  if (url.pathname === '/v1/organization/usage/completions') return json(page === 'page_usage_2' ? USAGE[1] : USAGE[0])
  return json({ error: { message: 'unexpected path' } }, 404)
}

/** The fixture pages with every billed amount scaled: another org's data. */
function otherOrgHandler(url: URL): Response {
  const res = fixtureHandler(url)
  if (!url.pathname.endsWith('/costs')) return res
  const page = url.searchParams.get('page') === 'page_costs_2' ? COSTS[1]! : COSTS[0]!
  const scaled = structuredClone(page)
  for (const bucket of scaled.data ?? []) for (const r of bucket.results ?? []) if (r.amount && typeof r.amount.value === 'number') r.amount.value *= 3
  return json(scaled)
}

function requestedUrls(fetchMock: ReturnType<typeof serve>): URL[] {
  return fetchMock.mock.calls.map(([input]) => new URL(String(input)))
}

function bearerOf(init: RequestInit | undefined): string | undefined {
  return (init?.headers as Record<string, string> | undefined)?.['Authorization']
}

async function collect(
  source: SessionSource,
  seen = new Set<string>(),
  range: { start: Date; end: Date } | null = RANGE,
): Promise<ParsedProviderCall[]> {
  const calls: ParsedProviderCall[] = []
  for await (const call of openaiPlatform.createSessionParser(source, seen, range ?? undefined).parse()) calls.push(call)
  return calls
}

async function onlySource(): Promise<SessionSource> {
  const sources = await openaiPlatform.discoverSessions()
  expect(sources).toHaveLength(1)
  return sources[0]!
}

const isKeyVar = (name: string) => name === 'OPENAI_ADMIN_KEY' || name.startsWith('OPENAI_ADMIN_KEY_')

describe('openai-platform provider', () => {
  const originalFetch = globalThis.fetch
  const savedEnv = new Map<string, string | undefined>()
  let stderr: MockInstance<typeof process.stderr.write>

  const stderrLines = () => stderr.mock.calls.map(([chunk]) => String(chunk))

  beforeEach(() => {
    savedEnv.clear()
    for (const name of Object.keys(process.env)) {
      if (!isKeyVar(name)) continue
      savedEnv.set(name, process.env[name])
      delete process.env[name]
    }
    clearOpenAIPlatformState()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    globalThis.fetch = vi.fn(async () => { throw new Error('network disabled in tests') }) as unknown as typeof fetch
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const name of Object.keys(process.env)) if (isKeyVar(name)) delete process.env[name]
    for (const [name, value] of savedEnv) if (value !== undefined) process.env[name] = value
    clearOpenAIPlatformState()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('keys', () => {
    it('reads OPENAI_ADMIN_KEY and OPENAI_ADMIN_KEY_<SUFFIX>, trimmed, and never exposes a value', () => {
      const keys = getOpenAIPlatformKeys({
        OPENAI_ADMIN_KEY: `  ${DEFAULT_KEY}\n`,
        OPENAI_ADMIN_KEY_BUSINESS: BUSINESS_KEY,
        OPENAI_ADMIN_KEY_MY_ORG: 'sk-admin-test-my-org-333',
        OPENAI_ADMIN_KEY_EMPTY: '   ',
        // Not an OpenAI key: never sent as a bearer token.
        OPENAI_ADMIN_KEY_FILE: '/run/secrets/openai-admin',
      })

      expect(keys).toEqual([
        { id: 'default', label: 'Default', keyHash: hash12(DEFAULT_KEY), kind: 'admin', source: 'env' },
        { id: 'business', label: 'Business', keyHash: hash12(BUSINESS_KEY), kind: 'admin', source: 'env' },
        { id: 'my-org', label: 'My Org', keyHash: hash12('sk-admin-test-my-org-333'), kind: 'admin', source: 'env' },
      ])
      expect(JSON.stringify(keys)).not.toContain('sk-')
    })

    it('never reads OPENAI_API_KEY', () => {
      expect(getOpenAIPlatformKeys({ OPENAI_API_KEY: 'sk-proj-test-444' })).toEqual([])
    })

    it('keeps one key set under two names once, labelled by the suffixed name', () => {
      const keys = getOpenAIPlatformKeys({
        OPENAI_ADMIN_KEY: BUSINESS_KEY,
        OPENAI_ADMIN_KEY_BUSINESS: BUSINESS_KEY,
        OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY,
      })
      // Personal leads, then by label.
      expect(keys.map(k => [k.id, k.label])).toEqual([['personal', 'Personal'], ['business', 'Business']])
    })

    it('reserves default for the plain key and identifies the alias by its literal variable name alone', () => {
      const keys = getOpenAIPlatformKeys({ OPENAI_ADMIN_KEY: DEFAULT_KEY, OPENAI_ADMIN_KEY_DEFAULT: BUSINESS_KEY })
      const id = 'default-env-' + createHash('sha256').update('OPENAI_ADMIN_KEY_DEFAULT').digest('hex').slice(0, 32)
      expect(keys.map(k => [k.id, k.label, k.keyHash])).toEqual([
        ['default', 'Default', hash12(DEFAULT_KEY)],
        [id, 'Default', hash12(BUSINESS_KEY)],
      ])
      expect(getOpenAIPlatformKeys({ OPENAI_ADMIN_KEY_DEFAULT: PERSONAL_KEY })[0]!.id).toBe(id)
      // Even a literal slug spelling the public id cannot take that slot.
      const literal = 'OPENAI_ADMIN_KEY_' + id.toUpperCase().replaceAll('-', '_')
      const both = getOpenAIPlatformKeys({ [literal]: DEFAULT_KEY, OPENAI_ADMIN_KEY_DEFAULT: PERSONAL_KEY })
      expect(new Set(both.map(k => k.id)).size).toBe(2)
      expect(both.find(k => k.id === id)?.keyHash).toBe(hash12(PERSONAL_KEY))
    })

    it('keeps each spelling stable alone, together and in reverse order, within the app id limit', () => {
      const entries = [
        ['OPENAI_ADMIN_KEY_TEAM-A', DEFAULT_KEY], ['OPENAI_ADMIN_KEY_TEAM__A', BUSINESS_KEY],
        ['OPENAI_ADMIN_KEY_TEAM_A', PERSONAL_KEY], ['OPENAI_ADMIN_KEY_Team_A', 'sk-test-mixed'],
        ['OPENAI_ADMIN_KEY_' + 'A'.repeat(220), 'sk-test-long'],
      ]
      const alone = entries.map(([name, value]) => getOpenAIPlatformKeys({ [name!]: value })[0]!)
      expect(alone[2]!.id).toBe('team-a')
      expect(new Set(alone.map(k => k.id)).size).toBe(entries.length)
      for (const { id } of alone) {
        expect(id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        expect(id.length).toBeLessThanOrEqual(64)
      }
      const all = getOpenAIPlatformKeys(Object.fromEntries(entries))
      expect(all).toEqual(expect.arrayContaining(alone))
      expect(getOpenAIPlatformKeys(Object.fromEntries(entries.reverse()))).toEqual(all)
    })

    it('fingerprints the key set without the keys: stable across order, moved by a swap', () => {
      expect(openAIPlatformEnvFingerprint({})).toBe('')
      const a = openAIPlatformEnvFingerprint({ OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY, OPENAI_ADMIN_KEY_BUSINESS: BUSINESS_KEY })
      const b = openAIPlatformEnvFingerprint({ OPENAI_ADMIN_KEY_BUSINESS: BUSINESS_KEY, OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY })
      const swapped = openAIPlatformEnvFingerprint({ OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY, OPENAI_ADMIN_KEY_BUSINESS: DEFAULT_KEY })
      expect(a).toMatch(/^[0-9a-f]{16}$/)
      expect(a).toBe(b)
      expect(swapped).not.toBe(a)
    })
  })

  describe('discovery', () => {
    it('discovers nothing and fetches nothing without a key', async () => {
      const fetchMock = serve(fixtureHandler)
      expect(await openaiPlatform.discoverSessions()).toEqual([])

      const forged = { path: openAIPlatformSourcePath({ id: 'default', keyHash: hash12(DEFAULT_KEY) }), project: 'OpenAI Platform', provider: 'openai-platform' }
      expect(await collect(forged)).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('one key: one source whose synthetic path holds the key id and hash, never a colon or hash sign', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const source = await onlySource()
      expect(source).toEqual({
        path: `openai-platform/default/${hash12(DEFAULT_KEY)}`,
        project: 'OpenAI Platform',
        provider: 'openai-platform',
      })
      expect(source.path).not.toMatch(/[:#]/)
      expect(source.path).not.toContain(DEFAULT_KEY)
    })

    it('several keys: one source each, projects named by label', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      const sources = await openaiPlatform.discoverSessions()
      expect(sources.map(s => [s.project, s.path])).toEqual([
        ['OpenAI Platform (Personal)', `openai-platform/personal/${hash12(PERSONAL_KEY)}`],
        ['OpenAI Platform (Business)', `openai-platform/business/${hash12(BUSINESS_KEY)}`],
      ])
    })

    it('a source whose key was swapped since discovery fetches nothing', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const source = await onlySource()
      process.env['OPENAI_ADMIN_KEY'] = BUSINESS_KEY
      const fetchMock = serve(fixtureHandler)

      expect(await collect(source)).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('buildOpenAIPlatformRows', () => {
    const find = (rows: ReturnType<typeof buildOpenAIPlatformRows>, day: string, model: string) =>
      rows.find(r => r.day === day && r.model === model)

    it('joins usage tokens to billed cost per UTC day and model', () => {
      const skipped: string[] = []
      const rows = buildOpenAIPlatformRows(COSTS, USAGE, { onSkippedCurrency: c => skipped.push(c) })

      expect(rows.map(r => `${r.day} ${r.model} ${r.costSource}`)).toEqual([
        '2026-10-27 gpt-4o-mini-2024-07-18 billed',
        '2026-10-27 gpt-5.6-2026-08-01 billed',
        '2026-10-27 web search tool calls | gpt-5.6 billed',
        '2026-10-28 gpt-4.1-2025-04-14 billed',
        '2026-10-28 gpt-5.6-2026-08-01 billed',
        '2026-10-29 gpt-5.6-2026-08-01 estimated',
        '2026-10-29 vector store storage billed',
        '2026-10-30 gpt-5.6-2026-08-01 estimated',
      ])

      // input_tokens holds cached and cache-write tokens; inputTokens is the
      // uncached remainder (input_uncached_tokens when published).
      const main = find(rows, '2026-10-27', 'gpt-5.6-2026-08-01')!
      expect(main).toMatchObject({
        inputTokens: 55000, cacheReadInputTokens: 40000, cacheCreationInputTokens: 5000,
        outputTokens: 20000, requestCount: 12,
      })
      expect(main.costUSD).toBeCloseTo(3.3, 10)

      // `evals | <model>, input` bills the model's usage; the remainder is
      // derived when input_uncached_tokens is absent.
      const evals = find(rows, '2026-10-27', 'gpt-4o-mini-2024-07-18')!
      expect(evals).toMatchObject({ inputTokens: 1000, outputTokens: 200, requestCount: 1 })
      expect(evals.costUSD).toBeCloseTo(0.05, 10)

      // Tool and storage charges are their own rows with no tokens.
      expect(find(rows, '2026-10-27', 'web search tool calls | gpt-5.6')).toMatchObject({
        inputTokens: 0, outputTokens: 0, requestCount: 0, costUSD: 0.25,
      })
      expect(find(rows, '2026-10-29', 'vector store storage')).toMatchObject({ inputTokens: 0, costUSD: 0.02 })

      // The EUR line is skipped, once.
      expect(find(rows, '2026-10-28', 'gpt-5.6-2026-08-01')!.costUSD).toBeCloseTo(1.2, 10)
      expect(skipped).toEqual(['eur'])

      // The day's token bill landed without a gpt-4.1 line: its tokens show,
      // priced by the bill ($0), not estimated on top of it.
      expect(find(rows, '2026-10-28', 'gpt-4.1-2025-04-14')).toMatchObject({
        inputTokens: 4000, cacheReadInputTokens: 1000, outputTokens: 300, costUSD: 0, costSource: 'billed',
      })
    })

    it('a day still settling estimates a usage model its partial bill has no line for; a settled day does not', () => {
      const day = '2026-10-30'
      const start = Date.parse(`${day}T00:00:00.000Z`) / 1000
      const usage: UsagePage = {
        data: [{
          start_time: start,
          results: [
            { model: 'gpt-4.1-2025-04-14', input_tokens: 200_000, output_tokens: 0, num_model_requests: 10 },
            { model: 'gpt-5.6-2026-08-01', input_tokens: 2_000_000, output_tokens: 100_000, num_model_requests: 80 },
          ],
        }],
      }
      const costs: CostPage = { data: [{ start_time: start, results: [{ amount: { value: 0.4, currency: 'usd' }, line_item: 'gpt-4.1-2025-04-14, input' }] }] }

      // Today: one line has landed, the gpt-5.6 line has not yet.
      const partial = buildOpenAIPlatformRows([costs], [usage], { now: Date.parse(`${day}T15:00:00.000Z`) })
      const unbilled = partial.find(r => r.model === 'gpt-5.6-2026-08-01')!
      expect(unbilled.costSource).toBe('estimated')
      expect(unbilled.costUSD).toBe(calculateCost('gpt-5.6-2026-08-01', 2_000_000, 100_000, 0, 0, 0, 'standard', 0, 'openai-platform'))
      expect(unbilled.costUSD).toBeGreaterThan(0)
      expect(partial.find(r => r.model === 'gpt-4.1-2025-04-14')).toMatchObject({ costSource: 'billed', costUSD: 0.4 })

      // Two days on, the bill is whole: a model it names no line for is $0, billed.
      const settled = buildOpenAIPlatformRows([costs], [usage], { now: Date.parse('2026-11-01T15:00:00.000Z') })
      expect(settled.find(r => r.model === 'gpt-5.6-2026-08-01')).toMatchObject({ costSource: 'billed', costUSD: 0 })
    })

    it('prices usage locally on days the token bill has not reached (lag, partial today)', () => {
      const rows = buildOpenAIPlatformRows(COSTS, USAGE)
      // Oct 29 has only a storage charge; Oct 30 is today with no costs yet.
      const lagging = find(rows, '2026-10-29', 'gpt-5.6-2026-08-01')!
      expect(lagging.costUSD).toBe(calculateCost('gpt-5.6-2026-08-01', 9000, 3000, 1000, 2000, 0, 'standard', 0, 'openai-platform'))
      expect(lagging.costUSD).toBeGreaterThan(0)
      const today = find(rows, '2026-10-30', 'gpt-5.6-2026-08-01')!
      expect(today).toMatchObject({ inputTokens: 4000, outputTokens: 800, costSource: 'estimated' })
      expect(today.costUSD).toBe(calculateCost('gpt-5.6-2026-08-01', 4000, 800, 0, 0, 0, 'standard', 0, 'openai-platform'))
    })

    it('costs endpoint failed: every usage row is estimated', () => {
      const rows = buildOpenAIPlatformRows(null, USAGE)
      expect(rows).toHaveLength(6)
      expect(rows.every(r => r.costSource === 'estimated')).toBe(true)
      expect(find(rows, '2026-10-27', 'gpt-5.6-2026-08-01')!.costUSD).toBe(
        calculateCost('gpt-5.6-2026-08-01', 55000, 20000, 5000, 40000, 0, 'standard', 0, 'openai-platform'),
      )
    })

    it('usage endpoint failed: billed rows with no tokens', () => {
      const rows = buildOpenAIPlatformRows(COSTS, null)
      expect(rows.map(r => `${r.day} ${r.model}`)).toEqual([
        '2026-10-27 evals | gpt-4o-mini-2024-07-18',
        '2026-10-27 gpt-5.6-2026-08-01',
        '2026-10-27 web search tool calls | gpt-5.6',
        '2026-10-28 gpt-5.6-2026-08-01',
        '2026-10-29 vector store storage',
      ])
      expect(rows.every(r => r.costSource === 'billed' && r.inputTokens === 0 && r.outputTokens === 0)).toBe(true)
    })

    it('distinguishes explicit zero and offsetting USD lines from missing billing data', () => {
      const empty: CostPage & UsagePage = { data: [{ start_time: OCT_27, end_time: OCT_27 + DAY, results: [] }], has_more: false, next_page: null }
      const zero: CostPage = {
        data: [{ start_time: OCT_27, results: [
          { amount: { value: 0, currency: 'usd' }, line_item: 'gpt-4o, input' },
          { amount: { value: 10 }, line_item: 'Storage' },
          { amount: { value: -10 }, line_item: 'Storage' },
          { amount: null, line_item: 'Missing' },
          { amount: { value: 0, currency: 'eur' }, line_item: 'Unsupported' },
        ] }],
      }
      expect(buildOpenAIPlatformRows([empty], [empty])).toEqual([])
      expect(buildOpenAIPlatformRows([zero], null)).toMatchObject([
        { model: 'Storage', costSource: 'billed', costUSD: 0, requestCount: 0 },
        { model: 'gpt-4o', costSource: 'billed', costUSD: 0, requestCount: 0 },
      ])
      expect(buildOpenAIPlatformRows(null, null)).toEqual([])
    })

    it('joins a dateless line item to the one dated usage model, never to an ambiguous pair', () => {
      const usage: UsagePage = {
        data: [{
          start_time: OCT_27,
          results: [
            { model: 'gpt-4.1-2025-04-14', input_tokens: 100, output_tokens: 10, num_model_requests: 1 },
            { model: 'gpt-4o', input_tokens: 200, output_tokens: 20, num_model_requests: 2 },
            { model: 'gpt-4o-2024-08-06', input_tokens: 300, output_tokens: 30, num_model_requests: 3 },
          ],
        }],
      }
      const costs: CostPage = {
        data: [{
          start_time: OCT_27,
          results: [
            { amount: { value: 0.4, currency: 'usd' }, line_item: 'gpt-4.1, input' },
            { amount: { value: 0.9, currency: 'USD' }, line_item: 'gpt-4o-2024-11-20, output' },
          ],
        }],
      }
      const rows = buildOpenAIPlatformRows([costs], [usage])
      expect(rows.map(r => [r.model, r.inputTokens, r.costUSD])).toEqual([
        ['gpt-4.1-2025-04-14', 100, 0.4],
        ['gpt-4o', 200, 0],
        ['gpt-4o-2024-08-06', 300, 0],
        ['gpt-4o-2024-11-20', 0, 0.9],
      ])
    })
  })

  describe('fetch and parse', () => {
    it('pages both endpoints through next_page with the documented query', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      const calls = await collect(await onlySource())

      expect(calls).toHaveLength(8)
      const urls = requestedUrls(fetchMock)
      expect(urls.map(u => `${u.pathname} ${u.searchParams.get('page')}`).sort()).toEqual([
        '/v1/organization/costs null',
        '/v1/organization/costs page_costs_2',
        '/v1/organization/usage/completions null',
        '/v1/organization/usage/completions page_usage_2',
      ])
      for (const url of urls) {
        expect(url.origin).toBe('https://api.openai.com')
        expect(url.searchParams.get('start_time')).toBe(String(OCT_27))
        // Today is partial: the range ends at now, not tomorrow's midnight.
        expect(url.searchParams.get('end_time')).toBe(String(NOW_SECONDS))
        expect(url.searchParams.get('bucket_width')).toBe('1d')
        const costs = url.pathname.endsWith('/costs')
        expect(url.searchParams.getAll('group_by')).toEqual([costs ? 'line_item' : 'model'])
        expect(url.searchParams.get('limit')).toBe(costs ? '180' : '31')
      }
      for (const [, init] of fetchMock.mock.calls) expect(bearerOf(init)).toBe(`Bearer ${DEFAULT_KEY}`)
    })

    it('emits one call per day and model in the vercel-gateway shape', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(fixtureHandler)
      const calls = await collect(await onlySource())
      const keyHash = hash12(DEFAULT_KEY)

      const billed = calls.find(c => c.timestamp.startsWith('2026-10-27') && c.model === 'gpt-5.6-2026-08-01')!
      expect(billed).toMatchObject({
        provider: 'openai-platform',
        account: 'default',
        requestCount: 12,
        inputTokens: 55000,
        outputTokens: 20000,
        cacheCreationInputTokens: 5000,
        cacheReadInputTokens: 40000,
        cachedInputTokens: 0,
        reasoningTokens: 0,
        webSearchRequests: 0,
        costFromBilling: true,
        billing: 'metered',
        tools: [],
        bashCommands: [],
        timestamp: '2026-10-27T12:00:00.000Z',
        speed: 'standard',
        deduplicationKey: `openai-platform:${keyHash}:2026-10-27:gpt-5.6-2026-08-01`,
        userMessage: '',
        sessionId: 'default:2026-10-27:gpt-5.6-2026-08-01',
        project: 'OpenAI Platform',
      })
      expect(billed.costIsEstimated).toBeUndefined()

      // A single request rides without requestCount, like every other provider.
      const single = calls.find(c => c.model === 'gpt-4o-mini-2024-07-18')!
      expect(single.requestCount).toBeUndefined()

      const estimated = calls.find(c => c.timestamp === '2026-10-30T12:00:00.000Z')!
      expect(estimated.costIsEstimated).toBe(true)
      expect(estimated.costFromBilling).toBeUndefined()

      // Each call is pinned to the noon of its UTC bucket day.
      expect(new Set(calls.map(c => c.timestamp))).toEqual(new Set([
        '2026-10-27T12:00:00.000Z', '2026-10-28T12:00:00.000Z', '2026-10-29T12:00:00.000Z', '2026-10-30T12:00:00.000Z',
      ]))
      expect(stderrLines()).toEqual(['codeburn: OpenAI Platform (Default) skipped costs billed in EUR (only USD is supported).\n'])
    })

    it('asks from the UTC midnight of the range start to the UTC midnight after its end', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      // 23:30 on Oct 27 at UTC-4 is already Oct 28 in UTC.
      await collect(await onlySource(), new Set(), {
        start: new Date('2026-10-27T23:30:00-04:00'),
        end: new Date('2026-10-28T10:00:00.000Z'),
      })
      const url = requestedUrls(fetchMock)[0]!
      expect(url.searchParams.get('start_time')).toBe(String(OCT_27 + DAY))
      expect(url.searchParams.get('end_time')).toBe(String(OCT_27 + 2 * DAY))
    })

    it('clamps a lifetime range to the newest days the usage page walk can cover', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      await collect(await onlySource(), new Set(), { start: new Date(1970, 0, 1), end: NOW })
      const url = requestedUrls(fetchMock)[0]!
      const startTime = Number(url.searchParams.get('start_time'))
      expect(startTime % DAY).toBe(0)
      expect(Math.ceil((NOW_SECONDS - startTime) / DAY)).toBe(40 * 31)
    })

    it('does not fetch a range that starts after now', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      const calls = await collect(await onlySource(), new Set(), {
        start: new Date('2026-11-02T00:00:00.000Z'),
        end: new Date('2026-11-03T00:00:00.000Z'),
      })
      expect(calls).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('reuses one fetch for repeated parses of the same range in a run', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      const source = await onlySource()

      const first = await collect(source)
      const second = await collect(source)
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(second).toEqual(first)

      clearOpenAIPlatformState()
      await collect(source)
      expect(fetchMock).toHaveBeenCalledTimes(8)
    })

    it('401: one stderr line with the admin-key hint, never the key', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(() => json({
        error: { message: `Incorrect API key provided: ${DEFAULT_KEY}. Use Bearer ${DEFAULT_KEY} for org-AbC123xyz789 key_Q1w2E3r4T5y6.` },
      }, 401))
      const calls = await collect(await onlySource())

      expect(calls).toEqual([])
      const lines = stderrLines()
      expect(lines).toHaveLength(1)
      expect(lines[0]).toMatch(/^codeburn: OpenAI Platform \(Default\) usage and costs request failed \(HTTP 401\)\. Needs an organization Admin key \(sk-admin-…\) with Usage API: Read\. Incorrect API key provided: \[REDACTED\]/)
      expect(lines[0]).not.toContain(DEFAULT_KEY)
      expect(lines[0]).not.toContain('test-default')
      expect(lines[0]).not.toContain('AbC123xyz789')
      expect(lines[0]).not.toContain('Q1w2E3r4T5y6')
      expect(lines[0]!.endsWith('\n')).toBe(true)
      expect(lines[0]!.slice(0, -1)).not.toContain('\n')
    })

    it('warns once per run even when several ranges fail the same way', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(() => json({ error: { message: 'forbidden' } }, 403))
      const source = await onlySource()
      await collect(source)
      await collect(source, new Set(), { start: new Date('2026-10-30T00:00:00.000Z'), end: NOW })
      expect(stderrLines()).toHaveLength(1)
    })

    it('retries a 429 once after Retry-After', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      let throttled = false
      const fetchMock = serve(url => {
        if (url.pathname.endsWith('/costs') && !url.searchParams.get('page') && !throttled) {
          throttled = true
          return json({ error: { message: 'rate limited' } }, 429, { 'retry-after': '0' })
        }
        return fixtureHandler(url)
      })
      const calls = await collect(await onlySource())

      expect(fetchMock).toHaveBeenCalledTimes(5)
      expect(calls.filter(c => c.costFromBilling)).toHaveLength(6)
      expect(stderrLines().filter(l => l.includes('HTTP'))).toEqual([])
    })

    it('a second 429 fails the endpoint; usage still lands, estimated', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(url => url.pathname.endsWith('/costs')
        ? json({ error: { message: 'rate limited' } }, 429, { 'retry-after': '0' })
        : fixtureHandler(url))
      const calls = await collect(await onlySource())

      expect(calls).toHaveLength(6)
      expect(calls.every(c => c.costIsEstimated === true && c.costFromBilling === undefined)).toBe(true)
      expect(stderrLines()).toEqual([
        // OpenAI's error message alone, not its JSON envelope.
        'codeburn: OpenAI Platform (Default) costs request failed (HTTP 429). rate limited\n',
      ])
    })

    it('a network error writes one unreachable line and yields nothing', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(() => { throw new TypeError('fetch failed') })
      const calls = await collect(await onlySource())

      expect(calls).toEqual([])
      expect(stderrLines()).toEqual(['codeburn: OpenAI Platform (Default) unreachable (fetch failed).\n'])
    })

    it('stops after 40 pages and says so once per endpoint', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(() => json({ object: 'page', data: [], has_more: true, next_page: 'again' }))
      await collect(await onlySource())

      expect(fetchMock).toHaveBeenCalledTimes(80)
      expect(stderrLines().sort()).toEqual([
        'codeburn: OpenAI Platform (Default) costs stopped after 40 pages; later days are missing.\n',
        'codeburn: OpenAI Platform (Default) usage stopped after 40 pages; later days are missing.\n',
      ])
    })

    it('several keys: per-source bearer, accounts and dedup keys that never collide', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      // Two orgs: Business's bill differs from Personal's.
      const fetchMock = serve((url, init) => (bearerOf(init) === `Bearer ${BUSINESS_KEY}` ? otherOrgHandler(url) : fixtureHandler(url)))
      const sources = await openaiPlatform.discoverSessions()
      const seen = new Set<string>()
      const personal = await collect(sources[0]!, seen)
      const business = await collect(sources[1]!, seen)

      expect(business).toHaveLength(8)
      expect(personal).toHaveLength(8)
      expect(new Set(business.map(c => c.account))).toEqual(new Set(['business']))
      expect(new Set(personal.map(c => c.account))).toEqual(new Set(['personal']))
      expect(new Set(business.map(c => c.project))).toEqual(new Set(['OpenAI Platform (Business)']))
      const keys = [...business, ...personal].map(c => c.deduplicationKey)
      expect(new Set(keys).size).toBe(16)
      expect(business[0]!.sessionId.startsWith('business:')).toBe(true)

      const bearers = fetchMock.mock.calls.map(([, init]) => bearerOf(init))
      expect(bearers.filter(b => b === `Bearer ${BUSINESS_KEY}`)).toHaveLength(4)
      expect(bearers.filter(b => b === `Bearer ${PERSONAL_KEY}`)).toHaveLength(4)
    })

    it('yields nothing without a date range', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      expect(await collect(await onlySource(), new Set(), null)).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('two different admin keys of ONE org: the org counts once, under the first key, and says so', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      // Org-wide pages answer the same whichever of the org's keys asks.
      serve(fixtureHandler)
      const sources = await openaiPlatform.discoverSessions()
      const seen = new Set<string>()
      const personal = await collect(sources[0]!, seen)
      const business = await collect(sources[1]!, seen)
      expect(personal).toHaveLength(8)
      expect(business).toEqual([])
      expect(stderrLines().filter(l => l.includes('same organization'))).toEqual([
        'codeburn: OpenAI Platform (Business) answers with the same organization\'s usage as Personal: counted once, under Personal.\n',
      ])
    })

    it('recognizes the same bill and usage across result, bucket, property and page order', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve((url, init) => {
        if (bearerOf(init) !== `Bearer ${BUSINESS_KEY}`) return fixtureHandler(url)
        const pages = url.pathname.endsWith('/costs') ? COSTS : USAGE
        const data = pages.flatMap(p => p.data!).reverse().map(bucket => ({
          start_time: bucket.start_time,
          results: bucket.results!.map(result => Object.fromEntries(Object.entries(result).reverse())).reverse(),
        }))
        return json({ data })
      })
      const [personal, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toHaveLength(8)
      expect(await collect(business!)).toEqual([])
      // Reusing a wider fetch must compare only the requested buckets.
      const inner = { start: new Date('2026-10-28T00:00:00Z'), end: NOW }
      expect(await collect(business!, new Set(), inner)).toEqual([])
    })

    it.each(['personal', 'business'])('counts a matching bill once with all usage when %s cannot read usage', async failed => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      const denied = failed === 'personal' ? PERSONAL_KEY : BUSINESS_KEY
      serve((url, init) => bearerOf(init) === `Bearer ${denied}` && url.pathname.endsWith('/completions')
        ? json({ error: 'Missing scopes' }, 403)
        : fixtureHandler(url))
      const [personal, business] = await openaiPlatform.discoverSessions()
      const calls = await collect(personal!)
      expect(calls).toHaveLength(8)
      expect(calls.find(c => c.requestCount === 12)).toMatchObject({ account: 'personal', inputTokens: 55000, costUSD: 3.3 })
      expect(await collect(business!)).toEqual([])
      expect(openAIPlatformIssues().map(i => i.accountId)).toEqual([failed])
    })

    it.each([
      { personal: 'costs', business: 'none', issues: ['personal'] },
      { personal: 'none', business: 'costs', issues: ['business'] },
      { personal: 'usage', business: 'none', issues: ['personal'] },
      { personal: 'usage', business: 'costs', issues: ['personal', 'business'] },
      { personal: 'usage', business: 'usage', issues: ['personal', 'business'] },
      { personal: 'costs', business: 'costs', issues: ['personal', 'business'] },
    ])('counts one organization once with failed endpoints Personal=$personal Business=$business', async ({ personal, business, issues }) => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      const fetchMock = serve((url, init) => {
        const failed = bearerOf(init) === `Bearer ${PERSONAL_KEY}` ? personal : business
        const endpoint = url.pathname.endsWith('/costs') ? 'costs' : 'usage'
        if (endpoint === failed) return json({ error: 'Missing scopes' }, 403)
        const result = endpoint === 'costs'
          ? { line_item: 'gpt-4.1, input', amount: { value: 2 } }
          : { model: 'gpt-4.1', num_model_requests: 12, input_tokens: 100_000 }
        return json({ data: [{ start_time: OCT_27, results: [result] }] }, 200, { 'OpenAI-Organization': 'org-fixtureone' })
      })
      const [first, second] = await openaiPlatform.discoverSessions()
      const calls = [...await collect(first!), ...await collect(second!)]
      const requests = personal === 'usage' && business === 'usage' ? 0 : 12
      const estimated = personal === 'costs' && business === 'costs'
      const cost = estimated ? calculateCost('gpt-4.1', 100_000, 0, 0, 0, 0, 'standard', 0, 'openai-platform') : 2
      expect(calls.map(c => [c.account, behavioralCallWeight(c), c.costUSD])).toEqual([['personal', requests, cost]])
      expect(calls[0]).toMatchObject(estimated ? { costIsEstimated: true } : { costFromBilling: true })
      expect(openAIPlatformIssues().map(i => i.accountId)).toEqual(issues)
      expect(stderrLines().join('')).not.toContain('org-fixtureone')
      const day = { start: RANGE.start, end: RANGE.start }
      expect(await collect(first!, new Set(), day)).toEqual(calls)
      expect(await collect(second!, new Set(), day)).toEqual([])
      expect(fetchMock).toHaveBeenCalledTimes(4)
    })

    it('keeps the complete read when a matching key fails after its first identified page', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve((url, init) => {
        const personal = bearerOf(init) === `Bearer ${PERSONAL_KEY}`
        if (personal && url.searchParams.get('page') === 'page_costs_2') return json({}, 503)
        if (personal && url.pathname.endsWith('/completions')) return json({ data: USAGE[0]!.data })
        const res = fixtureHandler(url)
        res.headers.set('OpenAI-Organization', 'org-fixtureone')
        return res
      })
      const [personal, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toHaveLength(8)
      expect(await collect(business!)).toEqual([])
      expect(openAIPlatformIssues()).toMatchObject([{ accountId: 'personal', kind: 'unreachable' }])
    })

    it('keeps the bill when the first key returns empty cost buckets for the same organization', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve((url, init) => {
        const empty = bearerOf(init) === `Bearer ${PERSONAL_KEY}` && url.pathname.endsWith('/costs')
        const res = empty ? json({ data: [{ start_time: OCT_27, results: [] }] }) : fixtureHandler(url)
        res.headers.set('OpenAI-Organization', 'org-fixtureone')
        return res
      })
      const [personal, business] = await openaiPlatform.discoverSessions()
      const calls = await collect(personal!)
      expect(calls).toHaveLength(8)
      expect(calls.find(c => c.requestCount === 12)).toMatchObject({ account: 'personal', costUSD: 3.3, costFromBilling: true })
      expect(await collect(business!)).toEqual([])
    })

    it('does not identify two partial bills by identical lines or organization headers on errors', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve(url => url.pathname.endsWith('/completions')
        ? json({}, 503, { 'OpenAI-Organization': 'org-error' })
        : fixtureHandler(url))
      const [personal, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toHaveLength(5)
      expect(await collect(business!)).toHaveLength(5)
    })

    it('keeps a key with conflicting organization headers separate from a matching bill', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve((url, init) => {
        const different = bearerOf(init) === `Bearer ${BUSINESS_KEY}` && url.pathname.endsWith('/completions')
        const res = fixtureHandler(url)
        res.headers.set('OpenAI-Organization', different ? 'org-fixturetwo' : 'org-fixtureone')
        return res
      })
      const [personal, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toHaveLength(8)
      expect(await collect(business!)).toHaveLength(8)
    })

    it('keeps matching bills separate when usage differs and cannot identify a third key', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve((url, init) => {
        if (!url.pathname.endsWith('/completions') || bearerOf(init) === `Bearer ${PERSONAL_KEY}`) return fixtureHandler(url)
        if (bearerOf(init) === `Bearer ${DEFAULT_KEY}`) return json({}, 503)
        const page = structuredClone(USAGE[url.searchParams.has('page') ? 1 : 0]!)
        page.data![0]!.results![0]!.num_model_requests = 42
        return json(page)
      })
      const [personal, partial, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toHaveLength(8)
      expect(await collect(partial!)).toHaveLength(5)
      expect(await collect(business!)).toHaveLength(8)
    })

    it('does not merge equal dollar totals on different line items when usage fails', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve((url, init) => {
        const business = bearerOf(init) === `Bearer ${BUSINESS_KEY}`
        if (url.pathname.endsWith('/completions')) return business ? json({}, 503) : json({ data: [] })
        const line_item = business ? 'storage' : 'search'
        return json({ data: [{ start_time: OCT_27, results: [{ line_item, amount: { value: 1 } }] }] })
      })
      const [personal, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toMatchObject([{ costUSD: 1, model: 'search' }])
      expect(await collect(business!)).toMatchObject([{ costUSD: 1, model: 'storage' }])
    })

    it('respects distinct organization headers even when a bill matches and usage fails', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      serve((url, init) => {
        const business = bearerOf(init) === `Bearer ${BUSINESS_KEY}`
        if (url.pathname.endsWith('/completions')) return business ? json({}, 503) : fixtureHandler(url)
        const res = fixtureHandler(url)
        res.headers.set('OpenAI-Organization', business ? 'org-fixturebusiness' : 'org-fixturepersonal')
        return res
      })
      const [personal, business] = await openaiPlatform.discoverSessions()
      expect(await collect(personal!)).toHaveLength(8)
      expect(await collect(business!)).toHaveLength(5)
      expect(stderrLines().join('')).not.toContain('org-fixture')
    })

    it('starts every key\'s fetch on the first source parse, not one key after another', async () => {
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      const fetchMock = serve((url, init) => (bearerOf(init) === `Bearer ${BUSINESS_KEY}` ? otherOrgHandler(url) : fixtureHandler(url)))
      const sources = await openaiPlatform.discoverSessions()
      await collect(sources[0]!)
      const bearers = new Set(fetchMock.mock.calls.map(([, init]) => bearerOf(init)))
      expect(bearers).toEqual(new Set([`Bearer ${PERSONAL_KEY}`, `Bearer ${BUSINESS_KEY}`]))
      // The second source reads what was already fetched.
      const before = fetchMock.mock.calls.length
      expect(await collect(sources[1]!)).toHaveLength(8)
      expect(fetchMock.mock.calls.length).toBe(before)
    })

    it('answers a range inside one already fetched from that fetch, narrowed to it', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(fixtureHandler)
      const source = await onlySource()
      await collect(source)
      const walked = fetchMock.mock.calls.length
      const inner = await collect(source, new Set(), { start: new Date('2026-10-28T00:00:00.000Z'), end: new Date('2026-10-29T23:59:59.999Z') })
      expect(fetchMock.mock.calls.length).toBe(walked)
      expect(new Set(inner.map(c => c.timestamp.slice(0, 10)))).toEqual(new Set(['2026-10-28', '2026-10-29']))
      // A range reaching outside it is fetched.
      await collect(source, new Set(), { start: new Date('2026-10-20T00:00:00.000Z'), end: NOW })
      expect(fetchMock.mock.calls.length).toBeGreaterThan(walked)
    })

    it('a key that could not reach OpenAI is not walked again for another range in the run', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      const fetchMock = serve(() => { throw new TypeError('fetch failed') })
      const source = await onlySource()
      await collect(source)
      const walked = fetchMock.mock.calls.length
      expect(walked).toBe(2)
      // A range the first one does not cover, so only the circuit can answer it.
      expect(await collect(source, new Set(), { start: new Date('2026-10-20T00:00:00.000Z'), end: NOW })).toEqual([])
      expect(fetchMock.mock.calls.length).toBe(walked)
      // A fresh run tries again.
      clearOpenAIPlatformState()
      await collect(source)
      expect(fetchMock.mock.calls.length).toBe(walked * 2)
    })

    it('a 403 whose error is a plain string names the message, not the JSON', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(() => json({ error: 'Missing scopes: api.usage.read' }, 403))
      await collect(await onlySource())
      const [line] = stderrLines()
      expect(line).toContain('Missing scopes: api.usage.read')
      expect(line).not.toContain('{"error"')
      expect(errorBodyText('{"error":{"message":"rate limited"}}')).toBe('rate limited')
      expect(errorBodyText('not json')).toBe('not json')
    })

    it('a tool or storage charge is spend, not a request', async () => {
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(fixtureHandler)
      const calls = await collect(await onlySource())
      const tool = calls.find(c => c.model === 'web search tool calls | gpt-5.6')!
      expect(tool.costUSD).toBeCloseTo(0.25, 10)
      expect(tool.supplementaryAccounting).toBe(true)
      expect(behavioralCallWeight(tool)).toBe(0)
      const storage = calls.find(c => c.model === 'vector store storage')!
      expect(behavioralCallWeight(storage)).toBe(0)
      // Model rows still count their requests.
      const main = calls.find(c => c.timestamp.startsWith('2026-10-27') && c.model === 'gpt-5.6-2026-08-01')!
      expect(behavioralCallWeight(main)).toBe(12)
      expect(main.supplementaryAccounting).toBeUndefined()
    })

    it('before 12:00 UTC today\'s partial bucket sits at now, inside a range that ends now', async () => {
      const early = new Date('2026-10-30T09:00:00.000Z')
      vi.setSystemTime(early)
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(fixtureHandler)
      const today = { start: new Date('2026-10-30T00:00:00.000Z'), end: early }
      const calls = await collect(await onlySource(), new Set(), today)
      const partial = calls.find(c => c.timestamp.startsWith('2026-10-30'))!
      expect(partial.timestamp).toBe('2026-10-30T09:00:00.000Z')
      expect(Date.parse(partial.timestamp)).toBeLessThanOrEqual(today.end.getTime())
      // A closed day keeps its noon.
      expect(calls.find(c => c.timestamp.startsWith('2026-10-29'))!.timestamp).toBe('2026-10-29T12:00:00.000Z')
      expect(openAIPlatformRowTimestamp('2026-10-30', Date.parse('2026-10-30T20:00:00.000Z'))).toBe('2026-10-30T12:00:00.000Z')
    })

    it('does not move today’s UTC bucket into a closed local day west of UTC', async () => {
      process.env.TZ = 'America/Los_Angeles'
      vi.setSystemTime(new Date('2026-10-30T09:00:00Z'))
      process.env['OPENAI_ADMIN_KEY'] = DEFAULT_KEY
      serve(fixtureHandler)
      const yesterday = { start: new Date(2026, 9, 29), end: new Date(2026, 9, 30, 0, 0, 0, -1) }
      const calls = await collect(await onlySource(), new Set(), yesterday)
      const partial = calls.find(c => c.timestamp.startsWith('2026-10-30'))!
      expect(Date.parse(partial.timestamp)).toBeGreaterThan(yesterday.end.getTime())
    })
  })

  describe('stored keys', () => {
    let home: string
    let decrypts: number

    // A fake DPAPI (hex of the plaintext) that counts PowerShell decrypts.
    function fakeDpapi(): SecretRunner {
      const run = (cmd: SecretCommand): string => {
        if (cmd.command !== 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe') throw new Error(`unexpected ${cmd.command}`)
        const script = cmd.args[cmd.args.length - 1]!
        if (script.includes('::Protect(')) return Buffer.from(cmd.input!, 'utf-8').toString('hex')
        decrypts++
        const count = Number(cmd.env!['CODEBURN_SECRET_COUNT'])
        return Array.from({ length: count }, (_, i) => `${Buffer.from(Buffer.from(cmd.env![`CODEBURN_SECRET_BLOB_${i}`]!, 'hex').toString('utf-8')).toString('base64')}\n`).join('')
      }
      return { run, runAsync: async cmd => run(cmd) }
    }

    beforeEach(async () => {
      home = mkdtempSync(join(tmpdir(), 'codeburn-platform-stored-'))
      setHome(home)
      decrypts = 0
      vi.stubEnv('SystemRoot', 'D:\\Windows')
      const runner = fakeDpapi()
      useOpenAIPlatformSecretRunner(runner)
      for (const [label, value] of [['Personal', PERSONAL_KEY], ['Business', BUSINESS_KEY], ['Side', DEFAULT_KEY]] as const) {
        await saveOpenAIPlatformKey(label, value, { createStore: spec => openSecretStore(spec, 'dpapi', runner), env: {} })
      }
      clearOpenAIPlatformState()
      decrypts = 0
    })

    afterEach(() => {
      vi.unstubAllEnvs()
      useOpenAIPlatformSecretRunner(null)
      rmSync(home, { recursive: true, force: true })
    })

    it('decrypts N stored DPAPI keys in one PowerShell, and not at all when no fetch has to run', async () => {
      const fetchMock = serve((url, init) => {
        const bearer = bearerOf(init)
        return bearer === `Bearer ${PERSONAL_KEY}` ? fixtureHandler(url) : otherOrgHandler(url)
      })
      const sources = await openaiPlatform.discoverSessions()
      expect(sources).toHaveLength(3)
      // Listing the keys and discovering their sources decrypts nothing.
      expect(decrypts).toBe(0)

      // No range, or a range in the future: no fetch, so no decrypt.
      await collect(sources[0]!, new Set(), null)
      await collect(sources[0]!, new Set(), { start: new Date('2026-11-02T00:00:00.000Z'), end: new Date('2026-11-03T00:00:00.000Z') })
      expect(decrypts).toBe(0)

      for (const source of sources) await collect(source)
      expect(decrypts).toBe(1)
      const bearers = new Set(fetchMock.mock.calls.map(([, init]) => bearerOf(init)))
      expect(bearers.size).toBe(3)

      // The run's memoized answer covers the range again: nothing decrypted.
      for (const source of sources) await collect(source)
      expect(decrypts).toBe(1)
    })
  })

  it('reads Retry-After as seconds or a date, capped at 10s', () => {
    const now = Date.parse('2026-10-30T15:00:00.000Z')
    expect(retryAfterMs('0', now)).toBe(0)
    expect(retryAfterMs('2', now)).toBe(2000)
    expect(retryAfterMs('60', now)).toBe(10_000)
    expect(retryAfterMs('Fri, 30 Oct 2026 15:00:03 GMT', now)).toBe(3000)
    expect(retryAfterMs(null, now)).toBe(1000)
    expect(retryAfterMs('soon', now)).toBe(1000)
  })
})
