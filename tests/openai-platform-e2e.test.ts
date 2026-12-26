import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDateRange } from '../src/cli-date.js'
import { setIncludeOpenAIPlatformInTotals } from '../src/config.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearOpenAIPlatformState } from '../src/providers/openai-platform.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import type { ProjectSummary } from '../src/types.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'

// The real parse pipeline against a stubbed Admin API: two fake admin keys,
// each its own org with one billed day. Nothing here reaches the network (the
// stub throws for any other host) or reads a real key.
vi.setConfig({ testTimeout: 60_000 })

const PERSONAL_KEY = 'sk-admin-fixture-personal-e2e'
const BUSINESS_KEY = 'sk-admin-fixture-business-e2e'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

const DAY = 86_400
function utcMidnightDaysAgo(n: number): number {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - n) / 1000
}

type Org = { day: number; model: string; lines: Array<[string, number]>; input: number; output: number; requests: number }

function orgs(): Record<string, Org> {
  return {
    [PERSONAL_KEY]: {
      day: utcMidnightDaysAgo(2),
      model: 'gpt-4.1-2025-04-14',
      lines: [['gpt-4.1-2025-04-14, input', 3], ['gpt-4.1-2025-04-14, output', 1]],
      input: 100_000, output: 20_000, requests: 5,
    },
    [BUSINESS_KEY]: {
      day: utcMidnightDaysAgo(3),
      model: 'gpt-4o-2024-08-06',
      lines: [['gpt-4o-2024-08-06, input', 6]],
      input: 200_000, output: 10_000, requests: 3,
    },
  }
}

function page(day: number, results: unknown[]) {
  return { object: 'page', data: [{ object: 'bucket', start_time: day, end_time: day + DAY, results }], has_more: false, next_page: null }
}

const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input))
  if (url.hostname !== 'api.openai.com') throw new Error('network disabled in tests')
  const bearer = ((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '').replace(/^Bearer /, '')
  const org = orgs()[bearer]
  if (!org) return new Response('{"error":{"message":"invalid key"}}', { status: 401 })
  const body = url.pathname === '/v1/organization/costs'
    ? page(org.day, org.lines.map(([line_item, value]) => ({ amount: { value, currency: 'usd' }, line_item })))
    : page(org.day, [{ model: org.model, input_tokens: org.input, input_cached_tokens: 0, output_tokens: org.output, num_model_requests: org.requests }])
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
})

function platformCalls(projects: ProjectSummary[]) {
  return projects.flatMap(p => p.sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls)))
    .filter(call => call.provider === 'openai-platform')
}

let home: string
const originalFetch = globalThis.fetch

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-openai-platform-e2e-'))
  await loadPricing()
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

beforeEach(() => {
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  process.env['CLAUDE_CONFIG_DIR'] = join(home, 'no-claude')
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
  process.env['CODEBURN_WSL'] = 'off'
  process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
  process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
  clearSessionCache()
  clearLoadCacheMemo()
  clearOpenAIPlatformState()
  fetchStub.mockClear()
  globalThis.fetch = fetchStub as unknown as typeof fetch
})

afterEach(() => {
  vi.useRealTimers()
  globalThis.fetch = originalFetch
  setIncludeOpenAIPlatformInTotals(false)
  delete process.env['CODEBURN_WSL']
})

describe('openai-platform end to end', () => {
  it('keeps a failed key’s zero-request storage bill through refresh, then accepts its correction', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-28T15:00:00Z'))
    process.env['CODEBURN_CACHE_DIR'] = join(home, 'storage-cache')
    const day = utcMidnightDaysAgo(2)
    const date = new Date(day * 1000).toISOString().slice(0, 10)
    let storage: number | null = 90
    let usage: number | null = 2
    globalThis.fetch = async (input, init) => {
      const business = new Headers(init?.headers).get('authorization') === `Bearer ${BUSINESS_KEY}`
      const costs = new URL(String(input)).pathname.endsWith('/costs')
      if (business ? storage === null : costs && usage === null) return new Response(null, { status: 403 })
      return Response.json(page(day, costs
        ? [{ line_item: business ? 'File storage' : 'gpt-4.1, input', amount: { value: business ? storage : usage, currency: 'usd' } }]
        : business ? [] : [{ model: 'gpt-4.1', input_tokens: 1000, num_model_requests: 1 }]))
    }
    const report = (provider: string, account?: string) =>
      buildMenubarPayloadForRange(getDateRange('week'), { provider, account, optimize: false, timeline: false })
    const refresh = () => {
      clearSessionCache()
      clearLoadCacheMemo()
      clearOpenAIPlatformState()
    }
    setIncludeOpenAIPlatformInTotals(true)
    expect((await report('all')).current).toMatchObject({ cost: 92, calls: 1 })

    storage = null
    refresh()
    for (const provider of ['all', 'openai-platform']) {
      const payload = await report(provider)
      const row = payload.current.providerDetails!.find(p => p.id === 'openai-platform')!
      expect(payload.current.cost, provider).toBe(92)
      expect(row.accounts?.map(a => [a.id, a.cost, a.calls])).toEqual([['personal', 2, 1], ['business', 90, 0]])
      const history = payload.history.daily.find(d => d.date === date)!
      expect(history).toMatchObject({ cost: 92, calls: 1, inputTokens: 1000 })
      for (const rows of [history.topModels, payload.current.topModels, payload.current.topActivities, payload.current.topProjects]) {
        expect(rows.reduce((sum, item) => sum + item.cost, 0)).toBe(92)
      }
    }
    const scoped = await report('openai-platform', 'business')
    expect(scoped.current).toMatchObject({ cost: 90, calls: 0 })
    expect(scoped.current.topModels).toMatchObject([{ cost: 90, calls: 0 }])
    expect(scoped.history.daily.find(d => d.date === date)).toMatchObject({ cost: 90, calls: 0, topModels: [{ cost: 90 }] })
    expect((await report('openai-platform', 'personal')).current.cost).toBe(2)
    const filtered = await buildMenubarPayloadForRange(getDateRange('week'), {
      provider: 'openai-platform', account: 'business', exclude: ['Personal'], optimize: false, timeline: false,
    })
    expect(filtered.current.cost).toBe(90)
    expect(filtered.history.daily.find(d => d.date === date)?.cost).toBe(90)

    // Sealing another day re-derives the recent cache. Keep the failed key,
    // but accept a downward correction from the key that still answers.
    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    usage = 1
    refresh()
    setIncludeOpenAIPlatformInTotals(false)
    const excluded = await report('all')
    expect(excluded.current.cost).toBe(0)
    expect(excluded.history.daily.find(d => d.date === date)?.cost).toBe(0)
    expect(excluded.current.providerDetails!.find(p => p.id === 'openai-platform')).toMatchObject({ cost: 91, excludedFromTotal: true })
    expect((await report('openai-platform', 'business')).current.cost).toBe(90)

    // Business recovers with a corrected bill. Personal still returns its
    // usage, but its costs endpoint now fails and only an estimate is live.
    storage = 60
    usage = null
    refresh()
    const corrected = await report('openai-platform')
    expect(corrected.current).toMatchObject({ cost: 61, calls: 1 })
    expect(corrected.history.daily.find(d => d.date === date)).toMatchObject({ cost: 61, calls: 1 })
  })

  it('keeps today’s UTC bucket when the fetch finishes after the morning report cutoff', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-30T09:00:00Z'))
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    globalThis.fetch = async input => {
      vi.setSystemTime(new Date('2026-10-30T09:00:02Z'))
      const costs = new URL(String(input)).pathname.endsWith('/costs')
      return Response.json(page(utcMidnightDaysAgo(0), costs
        ? [{ line_item: 'gpt-4.1, input', amount: { value: 3, currency: 'usd' } }]
        : [{ model: 'gpt-4.1', input_tokens: 1000, num_model_requests: 2 }]))
    }

    const payload = await buildMenubarPayloadForRange(getDateRange('today'), {
      provider: 'openai-platform', optimize: false, timeline: false,
    })
    expect(payload.current).toMatchObject({ cost: 3, calls: 2 })
    expect(payload.history.daily.find(d => d.date === '2026-10-30')).toMatchObject({ cost: 3, calls: 2 })
  })

  it('parses one project per admin key, each call keyed by its key id', async () => {
    const projects = await parseAllSessions(getDateRange('week').range, 'openai-platform')

    expect(projects.map(p => p.project).sort()).toEqual(['OpenAI Platform (Business)', 'OpenAI Platform (Personal)'])
    const calls = platformCalls(projects)
    expect(calls.map(c => [c.account, c.costUSD]).sort()).toEqual([['business', 6], ['personal', 4]])
    // Billed days: the bill's own dollars, not a local estimate.
    expect(calls.every(c => c.isEstimated !== true)).toBe(true)

    const urls = fetchStub.mock.calls.map(([input]) => new URL(String(input)))
    expect(urls.every(u => u.hostname === 'api.openai.com')).toBe(true)
    const bearers = new Set(fetchStub.mock.calls.map(([, init]) => (init?.headers as Record<string, string>)['Authorization']))
    expect(bearers).toEqual(new Set([`Bearer ${PERSONAL_KEY}`, `Bearer ${BUSINESS_KEY}`]))
    // The key only ever travels in the header, never in a URL or a call.
    expect(urls.some(u => u.href.includes('sk-admin'))).toBe(false)
    expect(JSON.stringify(projects)).not.toContain('sk-admin')
  })

  it('holds the corpus out of an all-provider parse until opted in', async () => {
    const range = getDateRange('week').range
    expect(platformCalls(await parseAllSessions(range, 'all'))).toEqual([])
    expect(platformCalls(await parseAllSessions(range, 'all', { includeAggregateOnly: true }))).toHaveLength(2)

    setIncludeOpenAIPlatformInTotals(true)
    const included = platformCalls(await parseAllSessions(range, 'all'))
    expect(included.reduce((s, c) => s + c.costUSD, 0)).toBeCloseTo(10, 10)
  })

  it('shows the excluded row with Personal and Business sub-rows in the menubar payload', async () => {
    const payload = await buildMenubarPayloadForRange(getDateRange('week'), { provider: 'all', optimize: false, timeline: false })

    expect(payload.current.cost).toBe(0)
    const row = payload.current.providerDetails!.find(p => p.id === 'openai-platform')!
    expect(row.cost).toBeCloseTo(10, 10)
    expect(row.excludedFromTotal).toBe(true)
    expect(row.accounts?.map(a => [a.id, a.label, a.cost, a.calls])).toEqual([
      ['personal', 'Personal', 4, 5],
      ['business', 'Business', 6, 3],
    ])

    const text = JSON.stringify(payload)
    for (const secret of [PERSONAL_KEY, BUSINESS_KEY, hash12(PERSONAL_KEY), hash12(BUSINESS_KEY)]) {
      expect(text).not.toContain(secret)
    }

    setIncludeOpenAIPlatformInTotals(true)
    const included = await buildMenubarPayloadForRange(getDateRange('week'), { provider: 'all', optimize: false, timeline: false })
    expect(included.current.cost).toBeCloseTo(10, 10)
    expect(included.current.providerDetails!.find(p => p.id === 'openai-platform')!.excludedFromTotal).toBeUndefined()
  })
})
