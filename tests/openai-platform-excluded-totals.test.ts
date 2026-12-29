import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { buildDurablePeriod, buildMenubarPayloadForRange, costByTool, excludeAggregateOnlyFromDays, excludedProviderTotals, providerAccountsForPeriod } from '../src/usage-aggregator.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { setIncludeGatewayInTotals, setIncludeOpenAIPlatformInTotals } from '../src/config.js'
import { summarizeDeviceUsage, type DeviceUsage } from '../src/sharing/host.js'
import { jointChart, jointHistory } from '../src/sharing/joint.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'
import type { DailyCache } from '../src/daily-cache.js'
import { renderOverview } from '../src/overview.js'
import { excludedProviderNotes } from '../src/format.js'
import { resetProviderAccountResolvers, resolveProviderAccount } from '../src/provider-accounts.js'
import { getOpenAIPlatformKeys } from '../src/providers/openai-platform-keys.js'
import {
  AGGREGATE_ONLY_PROVIDERS,
  aggregateOnlyCostByProvider,
  excludeAggregateOnlyProjects,
  excludedAggregateOnlyProviders,
  excludesAggregateOnlyProviders,
} from '../src/parser.js'
import type { ProjectSummary } from '../src/types.js'

// OpenAI Platform reports one aggregate row per org, day and model: spend that
// local tools calling the API with a key from the same org already recorded.
// Same contract as the Vercel AI Gateway (tests/vercel-gateway-excluded-totals
// .test.ts): shown on its own row, kept off the headline until opted in. The
// two opt-ins are independent, so every combination must leave the headline
// equal to the panels beside it.
const PLATFORM_COST = 7.5
const GATEWAY_COST = 12.34
const LOCAL_COST = 1.5
const PLATFORM_MODEL = 'gpt-4.1'
const GATEWAY_MODEL = 'openai/gpt-4o'
const LOCAL_MODEL = 'gpt-4o'

const ts = new Date().toISOString()
const emptyCat = { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 }

type CallOpts = { requestCount?: number; account?: string; timestamp?: string; chargeModel?: string }

function modelFor(provider: string): string {
  if (provider === 'openai-platform') return PLATFORM_MODEL
  if (provider === 'vercel-gateway') return GATEWAY_MODEL
  return LOCAL_MODEL
}

function makeCall(provider: string, costUSD: number, key: string, opts: CallOpts = {}) {
  return {
    provider,
    model: modelFor(provider),
    usage: {
      inputTokens: 1000,
      outputTokens: 500,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: 0,
    },
    costUSD,
    tools: [],
    mcpTools: [],
    skills: [],
    subagentTypes: [],
    hasAgentSpawn: false,
    hasPlanMode: false,
    speed: 'standard' as const,
    timestamp: opts.timestamp ?? ts,
    bashCommands: [],
    deduplicationKey: key,
    ...(opts.requestCount != null ? { requestCount: opts.requestCount } : {}),
    ...(opts.account ? { account: opts.account } : {}),
    ...(opts.chargeModel ? { platformCharges: [{ source: 'token', model: opts.chargeModel, cost: costUSD }] } : {}),
  }
}

function makeProject(provider: string, project: string, costUSD: number, key: string, opts: CallOpts = {}): ProjectSummary {
  const calls = opts.requestCount ?? 1
  return {
    project,
    projectPath: project,
    sessions: [{
      sessionId: `${key}-sess`,
      project,
      firstTimestamp: opts.timestamp ?? ts,
      lastTimestamp: opts.timestamp ?? ts,
      totalCostUSD: costUSD,
      totalSavingsUSD: 0,
      totalInputTokens: 1000,
      totalOutputTokens: 500,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
      apiCalls: calls,
      turns: [{
        userMessage: '',
        timestamp: opts.timestamp ?? ts,
        sessionId: `${key}-sess`,
        category: 'coding',
        retries: 0,
        hasEdits: false,
        assistantCalls: [makeCall(provider, costUSD, key, opts)],
      }],
      modelBreakdown: {
        [modelFor(provider)]: {
          calls,
          costUSD,
          savingsUSD: 0,
          estimatedCostUSD: 0,
          tokens: { inputTokens: 1000, outputTokens: 500, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
        },
      },
      toolBreakdown: {},
      mcpBreakdown: {},
      bashBreakdown: {},
      subagentBreakdown: {},
      categoryBreakdown: { coding: { ...emptyCat, turns: 1, costUSD } },
      skillBreakdown: {},
    }],
    totalCostUSD: costUSD,
    totalSavingsUSD: 0,
    totalApiCalls: calls,
  } as unknown as ProjectSummary
}

const platformProject = (): ProjectSummary => makeProject('openai-platform', 'OpenAI Platform', PLATFORM_COST, 'openai-platform:abc:day:gpt-4.1', { requestCount: 4, account: 'default' })
const gatewayProject = (): ProjectSummary => makeProject('vercel-gateway', 'Vercel AI Gateway', GATEWAY_COST, 'vercel-gateway:day:model', { requestCount: 3 })
const localProject = (): ProjectSummary => makeProject('claude', 'local-repo', LOCAL_COST, 'claude-1')
// Two admin keys: one synthetic project per key, the way discovery names them.
const PERSONAL_PLATFORM_COST = 3
const BUSINESS_PLATFORM_COST = 4.5
const platformKeyProjects = (): ProjectSummary[] => [
  makeProject('openai-platform', 'OpenAI Platform (Personal)', PERSONAL_PLATFORM_COST, 'openai-platform:p:day:gpt-4.1', { requestCount: 2, account: 'personal' }),
  makeProject('openai-platform', 'OpenAI Platform (Business)', BUSINESS_PLATFORM_COST, 'openai-platform:b:day:gpt-4.1', { requestCount: 2, account: 'business' }),
]

let corpus: ProjectSummary[] = []
let cachedDays: DailyCache['days'] = []

const parseAllSessions = vi.hoisted(() => vi.fn())
const shared = vi.hoisted(() => ({ excludeAggregateOnlyProjects: (p: unknown[]) => p }))

vi.mock('../src/parser.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/parser.js')>()
  shared.excludeAggregateOnlyProjects = mod.excludeAggregateOnlyProjects as typeof shared.excludeAggregateOnlyProjects
  return {
    ...mod,
    parseAllSessions,
    isSessionHydrationComplete: vi.fn(() => true),
    sessionHydrationSnapshot: vi.fn(() => ({ complete: true, deferredForFirstPaint: false, indexedFiles: 0, pendingFiles: 0 })),
  }
})

vi.mock('../src/daily-cache.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/daily-cache.js')>()
  const cache = (): DailyCache => ({ ...mod.emptyCache(), days: cachedDays, complete: true })
  return {
    ...mod,
    ensureCacheHydrated: vi.fn(async () => cache()),
    loadDailyCache: vi.fn(async () => cache()),
  }
})

function sessionProvider(project: ProjectSummary): string {
  return project.sessions[0]!.turns[0]!.assistantCalls[0]!.provider
}

// Honours `includeAggregateOnly` through the REAL shared filter, so a write
// path that forgot the opt-out shows up as a provider row that dropped to zero.
parseAllSessions.mockImplementation(async (_range: unknown, provider?: string, opts?: { includeAggregateOnly?: boolean }) => {
  const scoped = provider && provider !== 'all' ? corpus.filter(p => sessionProvider(p) === provider) : corpus
  return opts?.includeAggregateOnly === true
    ? scoped
    : (shared.excludeAggregateOnlyProjects as unknown as typeof excludeAggregateOnlyProjects)(scoped, provider)
})

const opts = { provider: 'all', optimize: false, timeline: false } as const

function yesterdayKey(): string {
  const d = new Date(Date.now() - 24 * 60 * 60 * 1000)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function overviewText(durable: Awaited<ReturnType<typeof buildDurablePeriod>>): Promise<string> {
  return renderOverview(durable.liveProjects, {
    label: 'Today',
    color: false,
    durable: {
      cost: durable.data.cost,
      savingsUSD: durable.data.savingsUSD,
      calls: durable.data.calls,
      sessions: durable.data.sessions,
      inputTokens: durable.data.inputTokens,
      outputTokens: durable.data.outputTokens,
      cacheReadTokens: durable.data.cacheReadTokens,
      cacheWriteTokens: durable.data.cacheWriteTokens,
      days: durable.days,
      carriedCostUSD: durable.carriedCostUSD,
      excludedGateway: durable.excludedGateway,
      excludedProviders: durable.excludedProviders,
    },
  })
}

function byToolSection(text: string): string {
  const start = text.indexOf('By tool')
  const end = text.indexOf('Top models', start)
  return text.slice(start, end < 0 ? undefined : end)
}

beforeAll(async () => {
  await loadPricing()
})

afterEach(() => {
  vi.useRealTimers()
  setIncludeGatewayInTotals(false)
  setIncludeOpenAIPlatformInTotals(false)
  resetProviderAccountResolvers()
  corpus = []
  cachedDays = []
})

describe('openai-platform: org usage is shown but not totalled', () => {
  it('is one of the aggregate-only providers, with its own opt-in', () => {
    expect([...AGGREGATE_ONLY_PROVIDERS]).toEqual(['vercel-gateway', 'openai-platform'])
    expect(excludedAggregateOnlyProviders('all')).toEqual(['vercel-gateway', 'openai-platform'])
    setIncludeOpenAIPlatformInTotals(true)
    expect(excludedAggregateOnlyProviders('all')).toEqual(['vercel-gateway'])
    expect(excludedAggregateOnlyProviders(undefined)).toEqual(['vercel-gateway'])
    // A provider-scoped read never holds anything out.
    setIncludeOpenAIPlatformInTotals(false)
    expect(excludedAggregateOnlyProviders('openai-platform')).toEqual([])
    expect(excludesAggregateOnlyProviders('openai-platform')).toBe(false)
    expect(excludesAggregateOnlyProviders('codex')).toBe(false)
  })

  it('keeps platform-only spend off the headline and on its own row', async () => {
    corpus = [platformProject()]
    const payload = await buildMenubarPayloadForRange(getDateRange('today'), opts)

    expect(payload.current.cost).toBe(0)
    const row = payload.current.providerDetails!.find(p => p.id === 'openai-platform')!
    expect(row.label).toBe('OpenAI Platform')
    expect(row.cost).toBeCloseTo(PLATFORM_COST, 10)
    expect(row.calls).toBe(4)
    expect(row.excludedFromTotal).toBe(true)
    expect(payload.current.providers['openai platform']).toBeCloseTo(PLATFORM_COST, 10)
    expect(payload.current.topModels).toEqual([])
    expect(payload.current.topActivities).toEqual([])
    expect(payload.history.daily.reduce((s, d) => s + d.cost, 0)).toBe(0)

    const durable = await buildDurablePeriod(getDateRange('today'), opts)
    expect(durable.data.cost).toBe(0)
    expect(durable.excludedGateway.costUSD).toBe(0)
    expect(durable.excludedProviders).toEqual([
      { provider: 'openai-platform', costUSD: PLATFORM_COST, calls: 4, tokens: 1500 },
    ])
  })

  it('counts it exactly once with the opt-in on', async () => {
    corpus = [platformProject(), localProject()]
    setIncludeOpenAIPlatformInTotals(true)
    const payload = await buildMenubarPayloadForRange(getDateRange('today'), opts)

    expect(payload.current.cost).toBeCloseTo(LOCAL_COST + PLATFORM_COST, 8)
    const row = payload.current.providerDetails!.find(p => p.id === 'openai-platform')!
    expect(row.cost).toBeCloseTo(PLATFORM_COST, 10)
    expect(row.excludedFromTotal).toBeUndefined()
    expect(payload.current.topProjects.map(p => p.name)).toContain('OpenAI Platform')

    const durable = await buildDurablePeriod(getDateRange('today'), opts)
    expect(durable.excludedProviders).toEqual([])
  })

  it('counts an included Platform invoice once across the paired headline, forecast days and hourly chart', async () => {
    setIncludeOpenAIPlatformInTotals(true)
    const invoice = makeProject('openai-platform', 'Private invoice project', 7, 'private-bill', { account: 'private-login' })
    const period = getDateRange('today')
    corpus = [makeProject('claude', 'first', 2, 'a'), invoice]
    const local = await buildMenubarPayloadForRange(period, { ...opts, overview: true })
    corpus = [makeProject('codex', 'second', 3, 'b'), invoice]
    const remote = sanitizeForSharing(await buildMenubarPayloadForRange(period, { ...opts, timeline: true }))
    const devices: DeviceUsage[] = [
      { id: 'peer', name: 'Laptop', local: false, payload: remote },
      { id: 'local', name: 'Here', local: true, payload: local },
    ]
    const summary = summarizeDeviceUsage(devices)
    expect.soft(summary.combined.cost).toBe(12)
    expect.soft(summary.perDevice.map(row => row.cost)).toEqual([3, 9])
    expect.soft(jointHistory(devices)).toMatchObject([{ cost: 12 }])
    const chart = jointChart(devices, local.overview!)
    expect.soft(chart.total.cost).toBe(12)
    expect.soft(chart.daily).toMatchObject([{ cost: 12 }])
    expect(chart.split.cells.reduce((sum, cell) => sum + cell[2], 0)).toBe(5)
    expect(chart.unplaced?.cost).toBe(7)
    expect([local.current.cost, remote.current.cost]).toEqual([9, 10])
    expect(JSON.stringify(remote)).not.toMatch(/Private invoice project|private-login|private-bill/)
  })

  it('keeps distinct same-day bills and credits when only one invoice overlaps across differently named keys', async () => {
    setIncludeOpenAIPlatformInTotals(true)
    const period = getDateRange('today')
    const bill = (account: string, cost: number, chargeModel: string) =>
      makeProject('openai-platform', 'Private ' + account, cost, 'key-' + account, { account, chargeModel })
    corpus = [bill('here-key', 7, 'gpt-4.1'), bill('second-key', 7, 'gpt-4o')]
    const local = await buildMenubarPayloadForRange(period, { ...opts, overview: true })
    corpus = [bill('other-key', 7, 'gpt-4.1'), bill('credit-key', -2, 'credit'), bill('third-key', 7, 'gpt-5')]
    const peer = sanitizeForSharing(await buildMenubarPayloadForRange(period, { ...opts, timeline: true }))
    const devices: DeviceUsage[] = [
      { id: 'local', name: 'Here', local: true, payload: local },
      { id: 'peer', name: 'Laptop', local: false, payload: peer },
    ]
    expect([local.current.cost, peer.current.cost]).toEqual([14, 12])
    expect.soft(summarizeDeviceUsage(devices).combined.cost).toBe(19)
    expect.soft(jointHistory(devices)).toMatchObject([{ cost: 19 }])
    expect.soft(jointChart(devices, local.overview!)).toMatchObject({ total: { cost: 19 }, unplaced: { cost: 19 } })
    expect(JSON.stringify(peer)).not.toMatch(/Private |other-key|credit-key|third-key|key-other/)
  })

  it('leaves --provider openai-platform reporting the full amount', async () => {
    corpus = [platformProject(), localProject()]
    const payload = await buildMenubarPayloadForRange(getDateRange('today'), { ...opts, provider: 'openai-platform' })
    expect(payload.current.cost).toBeCloseTo(PLATFORM_COST, 10)
    expect(payload.current.calls).toBe(4)
    expect(payload.current.providerDetails![0]!.excludedFromTotal).toBeUndefined()

    const durable = await buildDurablePeriod(getDateRange('today'), { ...opts, provider: 'openai-platform' })
    expect(durable.data.cost).toBeCloseTo(PLATFORM_COST, 10)
    expect(durable.excludedProviders).toEqual([])
  })

  it('applies retroactively to sealed days with no re-fetch', async () => {
    const fetchSpy = vi.fn(() => { throw new Error('no network in this test') })
    const originalFetch = globalThis.fetch
    globalThis.fetch = fetchSpy as unknown as typeof fetch
    try {
      const key = yesterdayKey()
      cachedDays = aggregateProjectsIntoDays([platformProject(), localProject()]).map(d => ({ ...d, date: key }))
      corpus = []

      const excluded = await buildDurablePeriod(getDateRange('week'), opts)
      expect(excluded.data.cost).toBeCloseTo(LOCAL_COST, 8)
      expect(excluded.excludedProviders.map(e => [e.provider, e.costUSD])).toEqual([['openai-platform', PLATFORM_COST]])

      setIncludeOpenAIPlatformInTotals(true)
      const included = await buildDurablePeriod(getDateRange('week'), opts)
      expect(included.data.cost).toBeCloseTo(LOCAL_COST + PLATFORM_COST, 8)
      expect(included.excludedProviders).toEqual([])
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('updates sealed history with the same backfill and corrected bill as the monthly headline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-30T15:00:00Z'))
    const bill = (day: number, cost: number, requestCount = 4) => makeProject(
      'openai-platform', 'OpenAI Platform', cost, `bill-${day}`,
      { timestamp: `2026-10-${day}T12:00:00Z`, requestCount, account: 'default' },
    )
    cachedDays = [
      ...aggregateProjectsIntoDays([localProject(), gatewayProject()], () => '2026-10-21'),
      ...aggregateProjectsIntoDays([bill(22, 1), bill(23, 7, 8)]),
    ]
    // Missing date, new slice on an existing date, corrected estimate, then
    // a partial fetch that cannot replace the richer cached bill.
    corpus = [bill(20, 2), bill(21, 3), bill(22, 5), bill(23, 4)]
    const month = getDateRange('month')
    const excluded = await buildMenubarPayloadForRange(month, opts)
    expect(excluded.current.cost).toBeCloseTo(LOCAL_COST)
    expect(excluded.history.daily.reduce((sum, day) => sum + day.cost, 0)).toBeCloseTo(LOCAL_COST)

    setIncludeOpenAIPlatformInTotals(true)
    const included = await buildMenubarPayloadForRange(month, opts)
    expect(included.current.cost).toBeCloseTo(LOCAL_COST + 17)
    expect(included.history.daily.filter(d => d.cost > 0).map(d => [d.date, d.cost, d.calls])).toEqual([
      ['2026-10-20', 2, 4],
      ['2026-10-21', LOCAL_COST + 3, 5],
      ['2026-10-22', 5, 4],
      ['2026-10-23', 7, 8],
    ])
  })

  it('keeps older account splits when more requests on one key mask a loss on another', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-30T15:00:00Z'))
    const bill = (account: string, cost: number, requestCount: number) => makeProject(
      'openai-platform', account, cost, account, { account, requestCount, timestamp: '2026-10-20T12:00:00Z' },
    )
    cachedDays = aggregateProjectsIntoDays([bill('personal', 2, 1), bill('business', 8, 4)])
    // Older caches have the per-key totals, but no per-key breakdowns.
    for (const share of Object.values(cachedDays[0]!.providers['openai-platform']!.accounts!)) {
      delete share.models
      delete share.projects
      delete share.categories
    }
    corpus = [bill('personal', 4, 6), bill('business', 1, 1)]
    setIncludeOpenAIPlatformInTotals(true)
    for (const provider of ['all', 'openai-platform']) {
      const payload = await buildMenubarPayloadForRange(getDateRange('month'), { ...opts, provider })
      expect(payload.current).toMatchObject({ cost: 12, calls: 10 })
      const history = payload.history.daily.find(d => d.date === '2026-10-20')!
      expect(history).toMatchObject({ cost: 12, calls: 10 })
      expect(history.topModels.reduce((total, model) => total + model.cost, 0)).toBe(12)
    }
  })

  it('does not add the cached bill again when the same org is now reported under another key', async () => {
    const previous = makeProject('openai-platform', 'OpenAI Platform (Personal)', 5, 'previous', { account: 'personal', timestamp: `${yesterdayKey()}T12:00:00Z` })
    const current = makeProject('openai-platform', 'OpenAI Platform (Business)', 5, 'current', { account: 'business', timestamp: `${yesterdayKey()}T12:00:00Z` })
    cachedDays = aggregateProjectsIntoDays([previous])
    corpus = [current]
    const payload = await buildMenubarPayloadForRange(getDateRange('week'), { ...opts, provider: 'openai-platform' })
    expect(payload.current).toMatchObject({ cost: 5, calls: 1 })
    expect(payload.history.daily.find(d => d.date === yesterdayKey())).toMatchObject({ cost: 5, calls: 1 })
  })

  it('labels its overview row and footnote, and keeps By tool shares at 100%', async () => {
    corpus = [platformProject(), localProject()]
    const text = await overviewText(await buildDurablePeriod(getDateRange('today'), opts))
    const byTool = byToolSection(text)

    expect([...byTool.matchAll(/(\d+)%/g)].map(m => Number(m[1])).reduce((a, b) => a + b, 0)).toBe(100)
    expect(byTool).toContain('openai-platform (not in total)')
    expect(byTool).toContain(PLATFORM_COST.toFixed(2))
    expect(byTool).not.toContain('vercel-gateway')
    expect(text).toContain('of OpenAI Platform org usage')
    expect(text).toContain('codeburn platform-totals on')
    expect(text).not.toContain('gateway-totals')
  })

  it('drops it from every standalone report through the shared corpus filter', async () => {
    const both = [platformProject(), localProject()]
    const filtered = excludeAggregateOnlyProjects(both, 'all')
    expect(filtered.reduce((s, p) => s + p.totalCostUSD, 0)).toBeCloseTo(LOCAL_COST, 8)
    expect([...aggregateOnlyCostByProvider(both)]).toEqual([['openai-platform', PLATFORM_COST]])

    // The gateway's opt-in alone leaves the platform held out.
    setIncludeGatewayInTotals(true)
    expect(excludeAggregateOnlyProjects(both, 'all').reduce((s, p) => s + p.totalCostUSD, 0)).toBeCloseTo(LOCAL_COST, 8)
    // Its own opt-in returns the SAME array, so no report can diverge.
    setIncludeOpenAIPlatformInTotals(true)
    expect(excludeAggregateOnlyProjects(both, 'all')).toBe(both)
    setIncludeOpenAIPlatformInTotals(false)
    expect(excludeAggregateOnlyProjects(both, 'openai-platform')).toBe(both)
  })

  it('splits its row by admin key, labelled from the key ids, even while held out', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = 'sk-admin-fixture-personal'
    process.env['OPENAI_ADMIN_KEY_BUSINESS'] = 'sk-admin-fixture-business'
    corpus = [...platformKeyProjects(), localProject()]
    const payload = await buildMenubarPayloadForRange(getDateRange('today'), opts)

    const row = payload.current.providerDetails!.find(p => p.id === 'openai-platform')!
    expect(row.excludedFromTotal).toBe(true)
    expect(row.accounts?.map(a => [a.id, a.label, a.calls])).toEqual([
      ['personal', 'Personal', 2],
      ['business', 'Business', 2],
    ])
    expect(row.accounts!.reduce((s, a) => s + a.cost, 0)).toBeCloseTo(row.cost, 10)
    expect(payload.current.cost).toBeCloseTo(LOCAL_COST, 8)
    expect(JSON.stringify(payload)).not.toContain('sk-admin')

    const durable = await buildDurablePeriod(getDateRange('today'), opts)
    const accounts = providerAccountsForPeriod(durable.days, durable.liveProjects, durable.sessionCountCacheDays)
    expect(accounts?.['openai-platform']?.map(a => a.label)).toEqual(['Personal', 'Business'])
    const text = await overviewText(durable)
    expect(byToolSection(text)).toMatch(/openai-platform \(not in total\)[\s\S]*Personal[\s\S]*Business/)
  })

  it('names keys from the configured env, the plain key first and duplicate labels apart', () => {
    process.env['OPENAI_ADMIN_KEY'] = 'sk-admin-fixture-plain'
    process.env['OPENAI_ADMIN_KEY_DEFAULT'] = 'sk-admin-fixture-other'
    process.env['OPENAI_ADMIN_KEY_MY_ORG'] = 'sk-admin-fixture-org'
    expect(resolveProviderAccount('openai-platform', 'default')).toEqual({ id: 'default', label: 'Default', primary: true })
    const alias = getOpenAIPlatformKeys().find(k => k.label === 'Default' && k.id !== 'default')!
    const account = resolveProviderAccount('openai-platform', alias.id)
    expect(account).toEqual({ id: alias.id, label: expect.stringMatching(/^Default \(env [a-f0-9]{6}\)$/) })
    delete process.env['OPENAI_ADMIN_KEY_DEFAULT']
    expect(resolveProviderAccount('openai-platform', alias.id)).toEqual(account)
    // Historical numbers stay separate from the alias.
    expect(resolveProviderAccount('openai-platform', 'default-2')).toEqual({ id: 'default-2', label: 'Default 2' })
    expect(resolveProviderAccount('openai-platform', 'my-org')).toEqual({ id: 'my-org', label: 'My Org' })
    // A key removed since its days were sealed keeps a name from its id.
    expect(resolveProviderAccount('openai-platform', 'retired')).toEqual({ id: 'retired', label: 'Retired' })
    expect(resolveProviderAccount('openai-platform', undefined)).toEqual({ id: 'unattributed', label: 'Unattributed' })
  })
})

// [includeGatewayInTotals, includeOpenAIPlatformInTotals]
const COMBOS = [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
] as const

describe('vercel-gateway + openai-platform: every opt-in combination reconciles', () => {
  it('retains a net Platform credit when removing the gateway from the same day', async () => {
    const credit = makeProject('openai-platform', 'OpenAI Platform', -2, 'credit', { account: 'default' })
    cachedDays = aggregateProjectsIntoDays([gatewayProject(), credit, localProject()], yesterdayKey)
    for (const include of [true, false]) {
      setIncludeOpenAIPlatformInTotals(include)
      const { current, history } = await buildMenubarPayloadForRange(getDateRange('week'), opts)
      const expected = LOCAL_COST - (include ? 2 : 0)
      expect(current.cost).toBeCloseTo(expected)
      expect(history.daily[0]?.cost).toBeCloseTo(expected)
      for (const rows of [current.topModels, current.topActivities, current.topProjects]) {
        expect(rows.reduce((sum, row) => sum + row.cost, 0)).toBeCloseTo(expected)
      }
    }
  })

  it('keeps a Platform credit when restoring a richer local slice on the same day', async () => {
    const timestamp = `${yesterdayKey()}T12:00:00Z`
    const local = (requestCount: number) => makeProject('claude', 'local-repo', LOCAL_COST, 'local', { timestamp, requestCount })
    cachedDays = aggregateProjectsIntoDays([local(2)])
    corpus = [local(1), makeProject('openai-platform', 'OpenAI Platform', -2, 'credit', { timestamp, account: 'default' })]
    setIncludeOpenAIPlatformInTotals(true)
    const { current, history } = await buildMenubarPayloadForRange(getDateRange('week'), opts)
    expect(current).toMatchObject({ cost: LOCAL_COST - 2, calls: 3 })
    expect(current.topActivities).toMatchObject([{ cost: LOCAL_COST - 2 }])
    expect(history.daily[0]?.cost).toBe(LOCAL_COST - 2)
  })

  for (const [gateway, platform] of COMBOS) {
    const name = `gateway ${gateway ? 'on' : 'off'}, platform ${platform ? 'on' : 'off'}`
    const expected = LOCAL_COST + (gateway ? GATEWAY_COST : 0) + (platform ? PLATFORM_COST : 0)
    const excluded = [...(gateway ? [] : ['vercel-gateway']), ...(platform ? [] : ['openai-platform'])]

    it(`${name}: the headline equals its own panels`, async () => {
      corpus = [gatewayProject(), platformProject(), localProject()]
      setIncludeGatewayInTotals(gateway)
      setIncludeOpenAIPlatformInTotals(platform)

      const payload = await buildMenubarPayloadForRange(getDateRange('today'), opts)
      expect(payload.current.cost).toBeCloseTo(expected, 8)
      const details = payload.current.providerDetails!
      expect(details.filter(p => !p.excludedFromTotal).reduce((s, p) => s + p.cost, 0)).toBeCloseTo(payload.current.cost, 8)
      expect(details.filter(p => p.excludedFromTotal).map(p => p.id).sort()).toEqual([...excluded].sort())
      // Every row keeps its full amount either way.
      expect(details.find(p => p.id === 'vercel-gateway')!.cost).toBeCloseTo(GATEWAY_COST, 10)
      expect(details.find(p => p.id === 'openai-platform')!.cost).toBeCloseTo(PLATFORM_COST, 10)
      expect(payload.current.topModels.reduce((s, m) => s + m.cost, 0)).toBeCloseTo(expected, 8)
      expect(payload.current.topActivities.reduce((s, a) => s + a.cost, 0)).toBeCloseTo(expected, 8)
      expect(payload.current.topProjects.reduce((s, p) => s + p.cost, 0)).toBeCloseTo(expected, 8)
      expect(payload.history.daily.reduce((s, d) => s + d.cost, 0)).toBeCloseTo(expected, 8)
      expect(sanitizeForSharing(payload).history.platformCosts).toEqual(platform
        ? [[payload.history.daily[0]!.date, PLATFORM_COST, true, expect.stringMatching(/^[a-f0-9]{64}$/)]] : undefined)

      const durable = await buildDurablePeriod(getDateRange('today'), opts)
      expect(durable.data.cost).toBeCloseTo(expected, 8)
      expect(durable.data.models.reduce((s, m) => s + m.cost, 0)).toBeCloseTo(expected, 8)
      expect(durable.liveProjects.reduce((s, p) => s + p.totalCostUSD, 0)).toBeCloseTo(expected, 8)
      expect(durable.excludedProviders.map(e => e.provider)).toEqual(excluded)
      expect(durable.excludedGateway.costUSD).toBeCloseTo(gateway ? 0 : GATEWAY_COST, 10)
      expect(durable.data.cost + durable.excludedProviders.reduce((s, e) => s + e.costUSD, 0))
        .toBeCloseTo(LOCAL_COST + GATEWAY_COST + PLATFORM_COST, 8)

      const text = await overviewText(durable)
      const byTool = byToolSection(text)
      expect([...byTool.matchAll(/(\d+)%/g)].map(m => Number(m[1])).reduce((a, b) => a + b, 0)).toBe(100)
      expect(byTool.includes('vercel-gateway (not in total)')).toBe(!gateway)
      expect(byTool.includes('openai-platform (not in total)')).toBe(!platform)
      expect(text.includes('gateway-totals include')).toBe(!gateway)
      expect(text.includes('platform-totals on')).toBe(!platform)
      expect(excludedProviderNotes(durable.excludedProviders)).toHaveLength(excluded.length)

      const corpusTotal = excludeAggregateOnlyProjects(corpus, 'all').reduce((s, p) => s + p.totalCostUSD, 0)
      expect(corpusTotal).toBeCloseTo(expected, 8)
    })

    it(`${name}: the terminal chart and month report use the same billing choices`, async () => {
      cachedDays = aggregateProjectsIntoDays([gatewayProject(), platformProject(), localProject()], yesterdayKey)
      setIncludeGatewayInTotals(gateway)
      setIncludeOpenAIPlatformInTotals(platform)
      const period = getDateRange('week')
      const { overview } = await buildMenubarPayloadForRange(period, { ...opts, overview: true })
      const rows = overview!.splits.tool.rows
      expect(rows.reduce((sum, row) => sum + row.cost, 0)).toBeCloseTo(expected)
      for (const id of excluded) expect(rows.some(row => (row.key ?? row.name) === id)).toBe(false)
      const totals = costByTool(await buildDurablePeriod(period, opts))
      expect(Object.keys(totals).filter(id => totals[id]!.excludedFromTotal).sort()).toEqual([...excluded].sort())
      const end = new Date(), start = new Date(end)
      start.setDate(start.getDate() - 90)
      const long = await buildMenubarPayloadForRange({ range: { start, end }, label: '91 days' }, { ...opts, overview: true })
      const months = long.overview!.months!
      expect(months.reduce((sum, [, , cost]) => sum + cost, 0)).toBeCloseTo(expected)
      for (const id of excluded) expect(months.some(([, tool]) => tool === id)).toBe(false)
    })

    it(`${name}: sealed days re-include with no re-fetch`, async () => {
      const fetchSpy = vi.fn(() => { throw new Error('no network in this test') })
      const originalFetch = globalThis.fetch
      globalThis.fetch = fetchSpy as unknown as typeof fetch
      try {
        const key = yesterdayKey()
        cachedDays = aggregateProjectsIntoDays([gatewayProject(), platformProject(), localProject()]).map(d => ({ ...d, date: key }))
        corpus = []
        setIncludeGatewayInTotals(gateway)
        setIncludeOpenAIPlatformInTotals(platform)

        const durable = await buildDurablePeriod(getDateRange('week'), opts)
        expect(durable.data.cost).toBeCloseTo(expected, 8)
        expect(durable.excludedProviders.map(e => e.provider)).toEqual(excluded)
        expect(fetchSpy).not.toHaveBeenCalled()
      } finally {
        globalThis.fetch = originalFetch
      }
    })
  }

  it('subtracts both slices from a day and keeps both for their rows', () => {
    const [day] = aggregateProjectsIntoDays([gatewayProject(), platformProject(), localProject()])
    const [left] = excludeAggregateOnlyFromDays([day!], 'all')
    expect(left!.cost).toBeCloseTo(LOCAL_COST, 8)
    expect(left!.calls).toBe(1)
    expect(left!.providers['vercel-gateway']!.cost).toBeCloseTo(GATEWAY_COST, 10)
    expect(left!.providers['openai-platform']!.cost).toBeCloseTo(PLATFORM_COST, 10)
    // Day models are keyed by display name; the platform's model drops out.
    expect(Object.keys(left!.models)).toEqual(['GPT-4o'])
    expect(Object.keys(day!.models).sort()).toEqual(['GPT-4.1', 'GPT-4o'])

    // A scoped read subtracts nothing and returns the same array.
    const days = [day!]
    expect(excludeAggregateOnlyFromDays(days, 'openai-platform')).toBe(days)
    expect(excludedProviderTotals(days, 'openai-platform')).toEqual([])
    // A provider with no slice in the period has no entry at all.
    expect(excludedProviderTotals(aggregateProjectsIntoDays([localProject()]), 'all')).toEqual([])
  })
})
