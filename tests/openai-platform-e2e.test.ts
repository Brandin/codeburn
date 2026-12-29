import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDateRange } from '../src/cli-date.js'
import { setIncludeOpenAIPlatformInTotals } from '../src/config.js'
import { loadDailyCache, platformPeriodPrices, saveDailyCache } from '../src/daily-cache.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import { loadPricing, setLocalModelSavings } from '../src/models.js'
import { rangeOfDays } from '../src/overview-block.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearOpenAIPlatformState, getOpenAIPlatformKeys } from '../src/providers/openai-platform.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { summarizeDeviceUsage } from '../src/sharing/host.js'
import { jointChart, jointHistory } from '../src/sharing/joint.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'
import { hasActivity, periodView } from '../src/terminal/data/period.js'
import type { ProjectSummary } from '../src/types.js'
import { buildMenubarPayloadForRange, getDailyCacheConfigHash } from '../src/usage-aggregator.js'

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
  refresh()
  fetchStub.mockClear()
  globalThis.fetch = fetchStub as unknown as typeof fetch
})

afterEach(() => {
  vi.useRealTimers()
  globalThis.fetch = originalFetch
  setLocalModelSavings({})
  setIncludeOpenAIPlatformInTotals(false)
  delete process.env['CODEBURN_WSL']
})

function refresh() {
  clearSessionCache()
  clearLoadCacheMemo()
  clearOpenAIPlatformState()
}

const report = (provider: string, account?: string) =>
  buildMenubarPayloadForRange(getDateRange('week'), { provider, account, optimize: false, timeline: false })

// All refreshes refer to the same closed buckets, even after the clock
// advances far enough to trigger a cache write. A null result means HTTP 403.
function stubHistoricalDay(cache: string, results: (key: string, costs: boolean, ago: number) => unknown[] | null, daysAgo: number | number[] = 2) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-28T15:00:00Z'))
  process.env['CODEBURN_CACHE_DIR'] = join(home, cache)
  const days = (Array.isArray(daysAgo) ? daysAgo : [daysAgo]).map(ago => ({ ago, day: utcMidnightDaysAgo(ago) }))
  globalThis.fetch = async (input, init) => {
    const key = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? ''
    const costs = new URL(String(input)).pathname.endsWith('/costs')
    const data = []
    for (const { ago, day } of days) {
      const rows = results(key, costs, ago)
      if (!rows) return new Response(null, { status: 403 })
      data.push(...page(day, rows).data)
    }
    return Response.json({ object: 'page', data, has_more: false, next_page: null })
  }
  setIncludeOpenAIPlatformInTotals(true)
}

describe('paired Platform invoices', () => {
  const charge = (line_item: string | null, value: number) => ({ line_item, amount: { value } })
  const usage = (model: string, input: number, output = 0, read = 0, write = 0) => ({
    model, num_model_requests: 1, input_tokens: input + read + write, output_tokens: output,
    input_cached_tokens: read, input_cache_write_tokens: write,
  })
  type Bill = { lines: ReturnType<typeof charge>[]; uses?: ReturnType<typeof usage>[] }

  // Give the same invoice different key names, then read the peer's saved day
  // with both endpoints down. Exercise both ends of the sharing boundary.
  async function paired(name: string, here: Bill, there: Bill, extra?: Bill) {
    async function read(peer: boolean, bill: Bill) {
      vi.useRealTimers()
      delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
      delete process.env['OPENAI_ADMIN_KEY_PERSONAL']
      if (!peer || extra) process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
      if (peer) process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
      let online = true
      stubHistoricalDay(name + (peer ? '-peer' : '-local'), (key, costs) => {
        if (!online) return null
        const source = peer && key === PERSONAL_KEY ? extra! : bill
        return costs ? source.lines : source.uses ?? []
      }, 1)
      refresh()
      const readWeek = () => buildMenubarPayloadForRange(getDateRange('week'), { provider: 'all', optimize: false, timeline: false, overview: !peer })
      const fresh = await readWeek()
      if (!peer) return fresh
      online = false
      refresh()
      const restored = await readWeek()
      expect(restored.history.platformCosts).toEqual(fresh.history.platformCosts)
      const shared = sanitizeForSharing(JSON.parse(JSON.stringify(sanitizeForSharing(restored))))
      expect(JSON.stringify(shared)).not.toMatch(/sk-admin|personal|business|orgPrint|platformAliases|platformPrices|, cached input/i)
      return shared
    }
    const local = await read(false, here), remote = await read(true, there)
    const devices = [{ id: 'a', name: 'A', local: true, payload: local }, { id: 'b', name: 'B', local: false, payload: remote }]
    const original = JSON.stringify(remote)
    const summary = summarizeDeviceUsage(devices), history = jointHistory(devices), chart = jointChart(devices, local.overview!)
    expect(JSON.stringify(remote)).toBe(original)
    return { summary, history, chart, remote }
  }

  const lines = [charge('gpt-4.1, input', 5), charge('gpt-4o, input', 2)]
  const fractions = [charge('gpt-4.1, input', 0.1), charge('gpt-4.1, output', 0.2), charge('gpt-4.1, cached input', 0.3)]
  const unknown = (cost: number) => ({ lines: [charge(null, cost)] })
  const inputs = (a: number, b: number) => ({ lines, uses: [usage('gpt-4.1', a), usage('gpt-4o', b)] })
  const cached = (a: number, b: number) => ({ lines, uses: [usage('gpt-4.1', 10, 0, a, b), usage('gpt-4o', 10, 0, b, a)] })
  const versions = (a: number, b: number) => ({
    lines: [charge('gpt-4.1-2025-04-14, input', 5), charge('gpt-4.1-2025-04-15, input', 2)],
    uses: [usage('gpt-4.1-2025-04-14', a), usage('gpt-4.1-2025-04-15', b)],
  })
  it.each([
    { name: 'unnamed charge', here: unknown(7), there: unknown(7), total: 14 },
    { name: 'unnamed credit', here: unknown(-2), there: unknown(-2), total: -4 },
    { name: 'token kinds', here: { lines: [charge('gpt-4.1, input', 7)] }, there: { lines: [charge('gpt-4.1, output', 7)] }, total: 14 },
    { name: 'usage split', here: inputs(10, 20), there: inputs(20, 10), total: 14 },
    { name: 'cache split', here: cached(10, 20), there: cached(20, 10), total: 14 },
    { name: 'model versions with one display name', here: versions(10, 20), there: versions(20, 10), total: 14 },
    { name: 'reordered bill', here: { lines: fractions }, there: { lines: [...fractions].reverse() }, total: 0.6 },
    { name: 'shared credit', here: { lines: [charge('File storage', -0.002)] }, there: { lines: [charge('File storage', -0.002)] }, total: -0.002 },
  ])('reconciles $name after reload', async ({ name, here, there, total }) => {
    const { summary, history, chart } = await paired(name, here, there)
    expect.soft(summary.combined.cost).toBeCloseTo(total, 10)
    expect.soft(history.find(day => day.date === '2026-10-27')!.cost).toBeCloseTo(total, 10)
    expect.soft(chart.total.cost).toBeCloseTo(total, 10)
    expect(chart.daily.find(day => day.date === '2026-10-27')!.cost).toBeCloseTo(total, 10)
  })

  it('keeps an older cost-only cache additive when the token kind was not recorded', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let online = true
    stubHistoricalDay('legacy-token', (_, costs) => online ? costs ? [charge('gpt-4.1, input', 7)] : [] : null, 1)
    const fresh = await report('all')
    const cache = await loadDailyCache()
    const share = cache.days[0]!.providers['openai-platform']!.accounts!.personal!
    for (const price of share.platformPrices!) if (price.source === 'token') delete price.kind
    await saveDailyCache({ ...cache, complete: false })
    online = false
    refresh()
    const older = sanitizeForSharing(await report('all'))
    expect(older.history.platformCosts).toEqual([['2026-10-27', 7, true, null]])
    expect(summarizeDeviceUsage([
      { id: 'a', name: 'A', local: true, payload: fresh }, { id: 'b', name: 'B', local: false, payload: older },
    ]).combined.cost).toBe(14)
  })

  it('removes a shared estimate from the peer row and the chart', async () => {
    const bill = { lines: [], uses: [usage('gpt-4.1', 1_000_000, 1_000_000)] }
    const { summary, chart, remote } = await paired('estimate', bill, bill)
    expect(remote.current).toMatchObject({ cost: 10, estimatedCostUSD: 10 })
    expect(summary.combined.cost).toBe(10)
    expect(summary.perDevice[1]!.cost).toBe(0)
    expect.soft(summary.perDevice[1]!.estimatedCostUSD).toBeUndefined()
    expect.soft(chart.split.rows[1]!.estimated).toBeUndefined()
    expect(chart.estimated?.map(([, amount]) => amount)).toEqual([10])
  })

  it('removes only the uncovered estimate on a shared partial bill', async () => {
    const bill = { lines: [charge('gpt-4.1, input', 7)], uses: [usage('gpt-4.1', 1_000_000), usage('gpt-4o', 400_000)] }
    const extra = { lines: [], uses: [usage('gpt-4.1', 2_000_000)] }
    const { summary, chart, remote } = await paired('partial', bill, bill, extra)
    expect(remote.current).toMatchObject({ cost: 12, estimatedCostUSD: 5 })
    expect(summary.combined.cost).toBe(12)
    expect.soft(summary.perDevice[1]).toMatchObject({ cost: 4, estimatedCostUSD: 4 })
    expect.soft(chart.split.rows[1]).toMatchObject({ cost: 4, estimated: 4 })
    expect(chart.estimated?.map(([, amount]) => amount)).toEqual([5])
  })

  it('places a $10 estimate on its own day beside a credit, with or without a shared bill', async () => {
    let online = true
    const read = async (peer: boolean, from: string) => {
      vi.useRealTimers()
      delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
      stubHistoricalDay(peer ? 'signed-peer' : 'signed-host', (_, costs, ago) => {
        if (!online) return null
        if (ago === 4) return costs ? [charge('gpt-4.1, input', 7)] : [usage('gpt-4.1', 10)]
        if (ago === 3) return costs ? [charge('File storage', -9)] : []
        return costs ? [] : [usage('gpt-4.1', 1_000_000, 1_000_000)]
      }, peer ? [4, 3, 2] : [4])
      refresh()
      return buildMenubarPayloadForRange({ range: rangeOfDays(from, '2026-10-26'), label: 'signed' }, { provider: 'all', overview: true, optimize: false, timeline: false })
    }
    for (const from of ['2026-10-25', '2026-10-24', '2026-08-01']) {
      const host = await read(false, from), peer = await read(true, from)
      const chart = jointChart([
        { id: 'a', name: 'A', local: true, payload: host },
        { id: 'b', name: 'B', local: false, payload: sanitizeForSharing(peer) },
      ], host.overview!)
      expect(chart.total.cost).toBe(from === '2026-10-25' ? 1 : 8)
      expect.soft(chart.estimated).toEqual([[chart.buckets.indexOf('2026-10-26'), 10]])
    }
    online = false
    const restored = await read(true, '2026-10-24')
    expect(restored.current.estimatedCostUSD).toBe(10)
    expect(jointChart([{ id: 'b', name: 'B', local: true, payload: restored }], restored.overview!).estimated).toEqual([[2, 10]])
    expect((await read(true, '2026-08-01')).overview!.months).toContainEqual(['2026-10', 'openai-platform', 8, 10])
  })

  it('shares the stored estimate of a repriced session even without a peer overview', async () => {
    process.env.TZ = 'UTC'
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const base = join(home, 'paired-sessions')
    process.env['CODEWHALE_HOME'] = base
    await mkdir(join(base, 'sessions'), { recursive: true })
    let online = true
    stubHistoricalDay('paired-repricing', (_, costs) => online ? (costs ? [charge('File storage', -2)] : []) : null, 12)
    const date = '2026-10-16'
    const write = (tokens: number) => writeFile(join(base, 'sessions', 'closed.json'), JSON.stringify({
      schema_version: 1, messages: [],
      metadata: { id: 'timed', created_at: date + 'T08:00:00Z', updated_at: date + 'T08:01:00Z', message_count: 0,
        total_tokens: tokens, model: 'gpt-4.1', model_provider: 'openai', workspace: join(home, 'project'), mode: 'agent' },
    }, null, online ? 0 : 2))
    const read = (overview: boolean) => buildMenubarPayloadForRange({ range: rangeOfDays(date, date), label: date }, { provider: 'all', overview, optimize: false })
    await write(1_500_000)
    expect((await read(false)).current.cost).toBe(1)
    online = false
    await write(3_000_000)
    refresh()
    const local = await read(true)
    expect(local.overview!.estimated).toEqual([[8, 3]])
    expect(local.overview!.total.estimated).toBe(3)
    expect(local.overview!.splits.tool.rows.find(row => row.name === 'CodeWhale')?.estimated).toBe(3)
    expect(summarizeDeviceUsage([{ id: 'a', name: 'A', local: true, payload: local }]).perDevice[0]!.estimatedCostUSD).toBe(3)
    const remote = sanitizeForSharing(JSON.parse(JSON.stringify(sanitizeForSharing(await read(false)))))
    const peer = { id: 'b', name: 'B', local: false, payload: remote }
    const chart = jointChart([peer], local.overview!)
    expect(chart.split.cells).toEqual([[8, 0, 3, 0]])
    expect(chart.unplaced?.cost).toBe(-2)
    expect.soft(chart.estimated).toEqual([[8, 3]])
    expect.soft(chart.split.rows[0]!.estimated).toBe(3)
    expect.soft(summarizeDeviceUsage([peer]).perDevice[0]!.estimatedCostUSD).toBe(3)
    expect(remote.current).toMatchObject({ cost: 1, estimatedCostUSD: 6 })
    setIncludeOpenAIPlatformInTotals(false)
    refresh()
    const excluded = sanitizeForSharing(await read(false))
    expect(excluded.history.platformCosts).toBeUndefined()
    expect(summarizeDeviceUsage([{ ...peer, payload: excluded }]).perDevice[0]).toMatchObject({ cost: 3, estimatedCostUSD: 3 })
  })

  it.each([-9, -10, -11])('keeps the positive estimate on signed tool and project rows with a %i USD bill', async credit => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let online = true
    stubHistoricalDay('split-' + credit, (_, costs, ago) => {
      if (!online) return null
      if (ago === 3) return costs ? [charge('File storage', credit)] : []
      return costs ? [] : [usage('gpt-4.1', 1_000_000, 1_000_000)]
    }, [3, 2])
    for (const available of [true, false]) {
      online = available
      refresh()
      const payload = await buildMenubarPayloadForRange({ range: rangeOfDays('2026-10-25', '2026-10-26'), label: 'signed' }, { provider: 'all', overview: true, optimize: false, timeline: false })
      const view = periodView('custom', payload)!
      expect(payload.overview!.estimated).toEqual([[1, 10]])
      expect(view.estimated).toBe(credit !== -10)
      for (const name of ['tool', 'project'] as const) {
        expect.soft(payload.overview!.splits[name].rows[0]).toMatchObject({ cost: 10 + credit, estimated: 10 })
        expect.soft(view.rows[name][0]?.estimated).toBe(credit !== -10)
      }
      expect.soft(payload.overview!.splits.model.rows.find(r => r.cost === 10)?.estimated).toBe(10)
      expect(payload.overview!.splits.model.rows.find(r => r.cost === credit)?.estimated).toBeUndefined()
    }
  })
})

describe('openai-platform end to end', () => {
  it('keeps the timed session apart from daily adjustments when both endpoints go offline', async () => {
    process.env.TZ = 'UTC'
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const config = join(home, 'mixed-claude')
    process.env['CLAUDE_CONFIG_DIR'] = config
    const dir = join(config, 'projects', 'example')
    await mkdir(dir, { recursive: true })
    const bills = [-2, -3, -4, 7]
    let online = true
    stubHistoricalDay('timed-and-daily', (_, costs, ago) => {
      if (!online) return null
      return costs ? [{ line_item: 'File storage', amount: { value: bills[ago - 2] } }] : []
    }, [5, 4, 3, 2])
    const dates = bills.map((_, i) => new Date(utcMidnightDaysAgo(i + 2) * 1000).toISOString().slice(0, 10))
    for (const date of dates) {
      const sessionId = 'mixed-' + date
      const lines = [
        { type: 'user', sessionId, gitBranch: 'main', timestamp: date + 'T08:00:00Z', message: { role: 'user', content: 'Example' } },
        { type: 'assistant', sessionId, gitBranch: 'main', timestamp: date + 'T08:00:01Z', message: { id: 'msg-' + date, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100_000, output_tokens: 180_000 } } },
      ]
      await writeFile(join(dir, sessionId + '.jsonl'), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
    }
    const read = (from: string, to = from) => buildMenubarPayloadForRange({ range: rangeOfDays(from, to), label: 'mixed' }, { provider: 'all', overview: true, optimize: false, timeline: false })
    await read(dates[3]!, dates[0]!)
    for (const mode of ['live', 'cached', 'excluded']) {
      online = mode === 'live'
      setIncludeOpenAIPlatformInTotals(mode !== 'excluded')
      refresh()
      for (const [i, date] of dates.entries()) {
        const bill = mode === 'excluded' ? 0 : bills[i]!
        const { overview } = await read(date)
        expect(overview!.total.cost).toBe(3 + bill)
        expect.soft(overview!.unplaced?.cost ?? 0, mode).toBe(bill)
        for (const split of Object.values(overview!.splits)) {
          expect.soft(split.cells.map(([at, , cost]) => [at, cost]), mode).toEqual([[8, 3]])
        }
        expect.soft(overview!.splits.branch.rows.find(row => row.name === 'main')?.cost, mode).toBe(3)
      }
    }
  })

  it('keeps opposite storage bills visible when the week and period both sum to zero', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    stubHistoricalDay('offsetting-week', (_, costs, ago) => costs ? [{ line_item: 'File storage', amount: { value: ago === 86 ? 2 : -2 } }] : [], [86, 85])
    const read = async (from: string) => {
      const payload = await buildMenubarPayloadForRange({ range: rangeOfDays(from, '2026-10-11'), label: 'weeks' }, { provider: 'all', overview: true, optimize: false, timeline: false })
      return periodView('custom', payload)!
    }
    const view = await read('2026-08-03')
    expect(view).toMatchObject({ calls: 0, cost: 0, unit: 'week' })
    expect.soft(hasActivity(view)).toBe(true)
    expect(hasActivity(await read('2026-08-05'))).toBe(false)
    setIncludeOpenAIPlatformInTotals(false)
    expect(hasActivity(await read('2026-08-03'))).toBe(false)
  })

  it.each([
    { name: 'sub-cent credit', amounts: [-0.002], active: true },
    { name: 'offsetting bill', amounts: [2, -2], active: true },
    { name: 'same-line offsets', amounts: [2, -2], active: true, sameLine: true },
    { name: 'empty correction', amounts: [0], active: false },
  ])('keeps terminal activity accurate for $name', async ({ name, amounts, active, sameLine }) => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const date = '2026-10-26'
    stubHistoricalDay(name, (_, costs) => costs ? amounts.map((value, i) => ({
      line_item: i && !sameLine ? 'Web search' : 'File storage', amount: { value },
    })) : [])
    const period = { range: rangeOfDays(date, date), label: date }
    const opts = { provider: 'all', overview: true, optimize: false, timeline: false } as const
    const status = await buildMenubarPayloadForRange(period, opts)
    const view = periodView('custom', status)!
    expect(view.calls).toBe(0)
    expect.soft(status.overview!.firstDay).toBe(active ? date : null)
    expect.soft(hasActivity(view)).toBe(active)
    expect(view.cost).toBe(amounts.reduce((sum, amount) => sum + amount, 0))
    setIncludeOpenAIPlatformInTotals(false)
    expect(hasActivity(periodView('custom', await buildMenubarPayloadForRange(period, opts))!)).toBe(false)
  })

  it('routes history by stable id when a new key takes the old generated number', async () => {
    delete process.env['OPENAI_ADMIN_KEY_PERSONAL']
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    process.env['OPENAI_ADMIN_KEY'] = PERSONAL_KEY
    process.env['OPENAI_ADMIN_KEY_DEFAULT'] = BUSINESS_KEY
    const numbered = 'sk-admin-fixture-numbered-e2e'
    const byKey = new Map([[PERSONAL_KEY, 11], [BUSINESS_KEY, 22], [numbered, 33]])
    stubHistoricalDay('stable-account', (key, costs) => costs
      ? [{ line_item: 'gpt-4.1, input', amount: { value: byKey.get(key) } }]
      : [{ model: 'gpt-4.1', num_model_requests: 1, input_tokens: 100 }])
    const alias = getOpenAIPlatformKeys().find(k => k.keyHash === hash12(BUSINESS_KEY))!
    expect((await report('openai-platform', alias.id)).current.cost).toBe(22)
    process.env['OPENAI_ADMIN_KEY_DEFAULT_2'] = numbered
    refresh()
    const { current } = await report('openai-platform')
    const accounts = current.providerDetails.find(p => p.id === 'openai-platform')!.accounts!
    expect(accounts.find(a => a.id === alias.id)).toMatchObject({ label: expect.stringMatching(/^Default \(env [a-f0-9]{6}\)$/), cost: 22 })
    for (const [id, cost] of [['default', 11], [alias.id, 22], ['default-2', 33]] as const) {
      const scoped = await report('openai-platform', id)
      expect(scoped.current.cost).toBe(cost)
      expect(scoped.history.daily.reduce((sum, day) => sum + day.cost, 0)).toBe(cost)
    }
  })

  it.each([true, false])('prices two UTC buckets on one local day independently (first billed: %s)', async billed => {
    process.env.TZ = 'America/Los_Angeles'
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-10-29T02:00:00Z'))
    process.env['CODEBURN_CACHE_DIR'] = join(home, `two-buckets-${billed}`)
    setIncludeOpenAIPlatformInTotals(true)
    const first = utcMidnightDaysAgo(1)
    globalThis.fetch = async (input, init) => {
      const costs = new URL(String(input)).pathname.endsWith('/costs')
      if (new Headers(init?.headers).get('authorization') === `Bearer ${BUSINESS_KEY}`) {
        return Response.json(page(first, costs ? [{ line_item: 'File storage', amount: { value: 0 } }] : []))
      }
      if (costs) return Response.json(page(first, billed ? [{ line_item: 'gpt-4.1, input', amount: { value: 3 } }] : []))
      const data = [1, 2].flatMap(n => page(first + (n - 1) * DAY, [
        { model: 'gpt-4.1', num_model_requests: n, input_tokens: n * 1_000_000 },
      ]).data)
      return Response.json({ data, has_more: false })
    }

    const { current, history } = await report('all')
    const totals = { cost: billed ? 7 : 6, estimatedCostUSD: billed ? 4 : 6, calls: 3 }
    expect(history.daily.find(d => d.date === '2026-10-28')).toMatchObject({ cost: totals.cost, calls: 3 })
    expect(current).toMatchObject(totals)
    expect(current.costBasis).toEqual(billed ? { recorded: 3 / 7, estimated: 4 / 7 } : { estimated: 1 })
    expect(current.topModels.find(m => m.name === 'GPT-4.1')).toMatchObject(totals)
    const platform = current.providerDetails.find(p => p.id === 'openai-platform')!
    expect(platform).toMatchObject(totals)
    expect(platform.accounts?.find(a => a.id === 'personal')).toMatchObject(totals)
    expect((await report('openai-platform', 'personal')).current).toMatchObject(totals)

    const days = aggregateProjectsIntoDays(await parseAllSessions(getDateRange('week').range, 'openai-platform'))
    await saveDailyCache({ ...await loadDailyCache(), days })
    const prices = platformPeriodPrices((await loadDailyCache()).days).filter(p => p.account === 'personal')
    expect(prices.filter(p => p.costBasis === 'estimated').map(p => p.costUSD).sort()).toEqual(billed ? [4] : [2, 4])
  })

  it.each(['gpt-4.1', 'gpt-4o'])('recovers Usage when storage replaces a settled %s bill without Usage', async model => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let bill = [{ line_item: `${model}, input`, amount: { value: 3 } }]
    let usage: unknown[] | null = [{ model: 'gpt-4.1', num_model_requests: 20, input_tokens: 1_000_000 }]
    stubHistoricalDay(`settled-${model}`, (_, costs) => costs ? bill : usage)
    const counters = { calls: 20, inputTokens: 1_000_000 }
    expect((await report('all')).current).toMatchObject({ cost: 3, estimatedCostUSD: 0, ...counters })
    bill = [{ line_item: 'File storage', amount: { value: 7 } }]
    refresh()
    const fresh = (await report('all')).current
    expect(fresh).toMatchObject({ cost: 9, estimatedCostUSD: 2, ...counters })

    usage = null
    for (const day of [29, 30]) {
      vi.setSystemTime(new Date(`2026-10-${day}T15:00:00Z`))
      refresh()
      const { current } = await report('all')
      expect(current).toMatchObject({ cost: 9, estimatedCostUSD: 2, ...counters })
      expect(current.costBasis).toEqual(fresh.costBasis)
      expect(current.topModels).toEqual(fresh.topModels)
      expect((await loadDailyCache()).days.find(d => d.date === '2026-10-26')).toMatchObject({ cost: 9, ...counters })
    }
  })

  it('keeps the effective local savings price through a Costs outage', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    setLocalModelSavings({ 'gpt-4.1': 'gpt-4o' })
    let bill: unknown[] | null = [{ line_item: 'gpt-4.1, input', amount: { value: 3 } }]
    stubHistoricalDay('local-savings', (_, costs) => costs ? bill
      : [{ model: 'gpt-4.1', num_model_requests: 20, input_tokens: 1_000_000 }], 1)
    const expected = { cost: 0, estimatedCostUSD: 0, calls: 20 }
    const savings = { totalUSD: 2.5 }
    expect((await report('all')).current).toMatchObject({ ...expected, localModelSavings: savings })
    bill = null
    refresh()
    const { current } = await report('all')
    expect(current).toMatchObject({ ...expected, localModelSavings: savings })
    expect(current.topModels).toMatchObject([{ name: 'GPT-4.1', savingsUSD: 2.5, ...expected }])
    expect(current.costBasis).toBeUndefined()
  })

  it.each([
    { change: 'added', initial: 3, cost: 0 },
    { change: 'removed', initial: 0, cost: 3 },
    { change: 'unchanged on older Usage', initial: 0, cost: 0, legacy: true },
  ])('uses the current savings rule ($change) when only Costs refreshes', async ({ change, initial, cost, legacy }) => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const model = 'gpt-4.1-2025-04-14'
    const local = { [model]: 'gpt-4o' }
    const bill = [{ line_item: 'gpt-4.1, input', amount: { value: 3 } }]
    let costsOnly = false
    stubHistoricalDay(`savings-change-${change}`, (_, costs) => {
      if (costs) return legacy && !costsOnly ? null : bill
      return costsOnly ? null : [{ model, num_model_requests: 20, input_tokens: 1_000_000 }]
    }, 1)
    setLocalModelSavings(change === 'added' ? {} : local)
    expect((await report('all')).current.cost).toBe(initial)
    const cache = await loadDailyCache()
    if (legacy) {
      // Earlier Usage-only caches had a raw id and estimate but no savings flag.
      const share = cache.days[0]!.providers['openai-platform']!.accounts!.personal!
      expect(share.estimateOnly).toBe(true)
      for (const price of share.platformPrices!) delete price.isLocalSavings
      await saveDailyCache({ ...cache, complete: false })
    }

    costsOnly = true
    setLocalModelSavings(change === 'removed' ? {} : local)
    refresh()
    const scoped = await report('openai-platform')
    expect((await loadDailyCache()).savingsConfigHash).toBe(cache.savingsConfigHash)
    const full = await report('all')
    const sealed = await loadDailyCache()
    expect(sealed.savingsConfigHash).toBe(getDailyCacheConfigHash())
    const expected = { cost, calls: 20, inputTokens: 1_000_000 }
    const totals = { ...expected, estimatedCostUSD: 0 }
    for (const { current, history } of [scoped, full]) {
      expect(current).toMatchObject(totals)
      expect(current.costBasis).toEqual(cost ? { recorded: 1 } : undefined)
      expect(current.topModels).toMatchObject([{ name: 'GPT-4.1', ...totals }])
      expect(history.daily.find(d => d.date === '2026-10-27')).toMatchObject(expected)
    }
    expect(sealed.days[0]).toMatchObject(expected)
    const prices = sealed.days[0]!.providers['openai-platform']!.accounts!.personal!.platformPrices!
    expect(prices.find(p => p.source === 'token')).toMatchObject({ cost: 3, model: 'gpt-4.1' })

    // Reading retained history without either endpoint must still describe the saved total.
    setLocalModelSavings(cost ? local : {})
    expect(platformPeriodPrices(sealed.days)).toMatchObject([{ costUSD: cost, costBasis: 'recorded' }])
  })

  it.each([
    { local: 'gpt-4.1-2025-04-14', initial: 0, cost: 3, estimatedCostUSD: 0, savings: 2.5 },
    { local: 'gpt-4.1', initial: 3, cost: 2, estimatedCostUSD: 2, savings: 5 },
  ])('reapplies savings for $local when a cached bill gains an exact Usage match', async ({ local, initial, cost, estimatedCostUSD, savings }) => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    setLocalModelSavings({ [local]: 'gpt-4o' })
    const bill = [{ line_item: 'gpt-4.1, input', amount: { value: 3 } }]
    const usage = [{ model: 'gpt-4.1-2025-04-14', num_model_requests: 20, input_tokens: 1_000_000 }]
    let outage: 'costs' | 'usage' | undefined
    stubHistoricalDay(`savings-rematch-${local}`, (_, costs) => {
      if (costs) return outage === 'costs' ? null : bill
      return outage === 'usage' ? null : usage
    }, 1)
    expect((await report('all')).current.cost).toBe(initial)

    // A Costs-only refresh must still use the cached dated model's rule.
    outage = 'usage'
    refresh()
    expect((await report('all')).current.cost).toBe(initial)

    usage.push({ model: 'gpt-4.1', num_model_requests: 80, input_tokens: 2_000_000 })
    outage = 'costs'
    refresh()
    const partial = (await report('all')).current
    outage = undefined
    refresh()
    const fresh = (await report('all')).current
    expect(fresh).toMatchObject({ cost, estimatedCostUSD, calls: 100, localModelSavings: { totalUSD: savings } })
    expect(partial.cost).toBe(fresh.cost)
    expect(partial.estimatedCostUSD).toBe(fresh.estimatedCostUSD)
    expect(partial.costBasis).toEqual(fresh.costBasis)
    expect(partial.topModels).toEqual(fresh.topModels)
  })

  it('keeps signed model contributions separate for cost basis across settlement', async () => {
    stubHistoricalDay('signed-variants', (key, costs) => {
      if (key === BUSINESS_KEY) return costs ? [] : [{ model: 'gpt-4o', num_model_requests: 1, input_tokens: 400_000 }]
      return costs ? [
        { line_item: 'gpt-4.1, input', amount: { value: 3 } },
        { line_item: 'gpt-4.1-2025-04-14, input', amount: { value: -3 } },
      ] : []
    }, 1)
    for (const day of [28, 29]) {
      vi.setSystemTime(new Date(`2026-10-${day}T15:00:00Z`))
      refresh()
      const { current } = await report('all')
      expect(current).toMatchObject({ cost: 1, estimatedCostUSD: 1, costBasis: { recorded: 0.75, estimated: 0.25 } })
      expect(current.topModels.find(m => m.name === 'GPT-4.1')).toMatchObject({ cost: 0 })
    }
  })

  it.each([
    { name: 'credit', amounts: [-2], cost: -2 },
    { name: 'zero', amounts: [0], cost: 0 },
    { name: 'offset', amounts: [10, -10], cost: 0 },
  ])('applies a storage correction ($name) without creating activity', async ({ name, amounts, cost }) => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const date = '2026-10-26'
    let bill: number[] | null = [10]
    stubHistoricalDay(name, (_, costs) => costs
      ? bill?.map((value, i) => ({ line_item: i ? 'Storage credit' : 'File storage', amount: { value } })) ?? null
      : [])
    expect((await report('all')).current.cost).toBe(10)

    bill = []
    refresh()
    expect((await report('all')).current.cost).toBe(10)
    bill = amounts
    refresh()
    for (const [provider, account] of [['all'], ['openai-platform'], ['openai-platform', 'personal']]) {
      const { current, history, periodTotals } = await buildMenubarPayloadForRange(getDateRange('week'), {
        provider, account, optimize: false,
      })
      expect(current.cost, provider).toBe(cost)
      expect(current).toMatchObject({ calls: 0, sessions: 0, topSessions: [] })
      if (provider === 'all') expect(periodTotals?.week?.cost).toBe(cost)
      expect(current.providerDetails.find(p => p.id === 'openai-platform')).toMatchObject({ cost, calls: 0, sessions: 0, hasUsage: true })
      const day = history.daily.find(d => d.date === date)!
      expect(day).toMatchObject({ cost, calls: 0 })
      expect(day.topModels.map(m => m.cost)).toEqual(amounts)
      const timeline = history.timeline!
      expect(timeline.points.reduce((sum, point) => sum + point.cost, 0)).toBe(day.cost)
      expect(timeline.points.flatMap(point => point.models.map(m => m.cost))).toEqual(amounts)
      expect(timeline.sessionSeries).toEqual([])
      expect(timeline.points.flatMap(point => point.sessions)).toEqual([])
      if (cost < 0) expect(current.topProjects).toMatchObject([{ cost, sessions: 0 }])
    }

    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    refresh()
    await report('all')
    const sealed = (await loadDailyCache()).days.find(d => d.date === date)!
    expect(sealed).toMatchObject({ cost, calls: 0, sessions: 0 })
    expect(sealed.providers['openai-platform']!.accounts!.personal).toMatchObject({ cost, calls: 0, sessions: 0 })
    bill = null
    refresh()
    setIncludeOpenAIPlatformInTotals(false)
    const excluded = await report('all')
    expect(excluded.current.cost).toBe(0)
    expect(excluded.current.providerDetails.find(p => p.id === 'openai-platform')).toMatchObject({ cost, excludedFromTotal: true })
    expect((await report('openai-platform', 'personal')).current.cost).toBe(cost)
  })

  it('keeps Usage and a missing key when Costs alone corrects a bill to zero or a credit', async () => {
    let bill: number | null = 10
    const usage = [{ model: 'gpt-4.1', num_model_requests: 3, input_tokens: 1000 }]
    let usageRows: typeof usage | null = usage
    stubHistoricalDay('credit-with-usage', (key, costs) => {
      if (key === BUSINESS_KEY) {
        if (bill !== 10) return null
        return costs ? [{ line_item: 'File storage', amount: { value: 1 } }] : []
      }
      if (!costs) return usageRows
      return bill === null ? null : [{ line_item: 'gpt-4.1, input', amount: { value: bill } }]
    })
    expect((await report('all')).current.cost).toBe(11)
    const counters = { calls: 3, inputTokens: 1000, sessions: 1 }
    for (const [day, cost] of [[29, 0], [30, -2]]) {
      vi.setSystemTime(new Date(`2026-10-${day}T15:00:00Z`))
      bill = cost
      usageRows = day === 29 ? null : []
      refresh()
      const { current, history } = await report('all')
      expect(current).toMatchObject({ cost: cost + 1, ...counters })
      expect(current.providerDetails.find(p => p.id === 'openai-platform')?.accounts).toMatchObject([
        { id: 'personal', cost, ...counters }, { id: 'business', cost: 1, calls: 0, sessions: 0 },
      ])
      expect(history.daily.find(d => d.date === '2026-10-26')).toMatchObject({ cost: cost + 1, calls: 3 })
      // An estimate for the same usage cannot overwrite the corrected bill.
      bill = null
      usageRows = usage
      refresh()
      expect((await report('openai-platform')).current).toMatchObject({ cost: cost + 1, ...counters })
      expect((await report('openai-platform', 'personal')).current).toMatchObject({ cost, ...counters })
      usageRows = [{ ...usage[0]!, num_model_requests: 4, input_tokens: 1200 }]
      refresh()
      expect((await report('openai-platform', 'personal')).current).toMatchObject({ cost, calls: 4, inputTokens: 1200 })
    }
  })

  it('keeps the sealed bill when Usage grows without Costs, then accepts a corrected bill', async () => {
    const date = '2026-10-26'
    let bill: number | null = 14
    let requests = 100
    stubHistoricalDay('growing-usage', (key, costs) => {
      if (key === BUSINESS_KEY) return costs ? [{ line_item: 'File storage', amount: { value: 5 } }] : []
      if (costs) return bill === null ? null : [
        { line_item: 'gpt-4o, input', amount: { value: bill } },
        { line_item: 'File storage', amount: { value: 2 } },
        { line_item: 'Storage credit', amount: { value: -1 } },
      ]
      return requests === 100
        ? [{ model: 'gpt-4o', num_model_requests: 100, input_tokens: 1000 }]
        : [{ model: 'gpt-4.1', num_model_requests: requests, input_tokens: 1500, input_cached_tokens: 300, output_tokens: 50 }]
    })
    expect((await report('all')).current).toMatchObject({ cost: 20, calls: 100, inputTokens: 1000 })

    bill = null
    requests = 101
    refresh()
    const counters = { calls: 101, inputTokens: 1200, cacheReadTokens: 300, outputTokens: 50 }
    const combined = await report('all')
    expect(combined.current).toMatchObject({ cost: 20, ...counters })
    expect(combined.periodTotals?.week).toMatchObject({ cost: 20, ...counters })
    expect(combined.history.daily.find(d => d.date === date)).toMatchObject({ cost: 20, ...counters })
    expect((await report('openai-platform')).current).toMatchObject({ cost: 20, ...counters })
    expect((await report('openai-platform', 'business')).current).toMatchObject({ cost: 5, calls: 0 })
    const personal = await report('openai-platform', 'personal')
    expect(personal.current).toMatchObject({ cost: 15, ...counters })
    expect(personal.current.topModels).toMatchObject([
      { name: 'GPT-4o', cost: 14, calls: 0, inputTokens: 0 },
      { name: 'File storage', cost: 2, calls: 0 },
      { name: 'GPT-4.1', cost: 0, ...counters },
      { name: 'Storage credit', cost: -1, calls: 0 },
    ])
    expect(personal.current.topProjects).toMatchObject([{ cost: 15, sessions: 1 }])
    expect(personal.current.topActivities).toMatchObject([{ cost: 15, turns: 1 }])

    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    refresh()
    await report('all')
    const sealed = (await loadDailyCache()).days.find(d => d.date === date)!
    expect(sealed).toMatchObject({ cost: 20, ...counters })
    const share = sealed.providers['openai-platform']!.accounts!.personal!
    expect(share).toMatchObject({ cost: 15, ...counters })
    expect(share.estimateOnly).toBeUndefined()
    expect(share.models?.['GPT-4o']).toMatchObject({ cost: 14, calls: 0, inputTokens: 0 })
    expect(Object.values(share.projects!)).toMatchObject([{ cost: 15, calls: 101, sessions: 1 }])

    requests = 30
    refresh()
    expect((await report('openai-platform', 'personal')).current).toMatchObject({ cost: 15, ...counters })
    requests = 101
    bill = 8
    refresh()
    expect((await report('all')).current).toMatchObject({ cost: 14, ...counters })
    expect((await report('openai-platform', 'personal')).current).toMatchObject({ cost: 9, ...counters })
  })

  it.each([
    { charge: 2, other: 0 },
    { charge: 0, other: 5 },
    { charge: -1, other: 5 },
  ])('refreshes estimates alongside a confirmed $charge USD charge through reseals', async ({ charge, other }) => {
    const date = '2026-10-26'
    if (!other) delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let requests = 100
    let corrected = false
    stubHistoricalDay(`mixed-${charge}`, (key, costs) => {
      if (key === BUSINESS_KEY) {
        if (requests > 100) return null
        return costs ? [{ line_item: 'File storage', amount: { value: other } }] : []
      }
      if (costs) {
        if (corrected) return [{ line_item: 'gpt-4.1, input', amount: { value: 7 } }]
        return requests === 100 ? [{ line_item: 'File storage', amount: { value: charge } }] : null
      }
      return requests > 200
        ? [{ model: 'gpt-4o', num_model_requests: requests, input_tokens: 4_000_000 }]
        : [{ model: 'gpt-4.1', num_model_requests: requests, input_tokens: requests === 100 ? 1_000_000 : 10_000_000 }]
    })
    expect((await report('all')).current).toMatchObject({ calls: 100, cost: other + charge + 2 })

    requests = 200
    refresh()
    const cost = charge + 20
    const counters = { calls: 200, inputTokens: 10_000_000 }
    const combined = await report('all')
    expect(combined.current).toMatchObject({ cost: other + cost, ...counters })
    expect(combined.periodTotals?.week).toMatchObject({ cost: other + cost, ...counters })
    expect(combined.history.daily.find(d => d.date === date)).toMatchObject({ cost: other + cost, ...counters })
    const personal = await report('openai-platform', 'personal')
    expect(personal.current).toMatchObject({ cost, ...counters })
    expect(personal.current.topModels).toMatchObject([
      { name: 'GPT-4.1', cost: 20, ...counters }, { name: 'File storage', cost: charge, calls: 0 },
    ])
    expect(personal.current.topProjects).toMatchObject([{ cost, sessions: 1 }])
    expect(personal.current.topActivities).toMatchObject([{ cost, turns: 1 }])

    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    refresh()
    await report('all')
    const sealed = (await loadDailyCache()).days.find(d => d.date === date)!
    expect(sealed).toMatchObject({ cost: other + cost, ...counters })
    expect(sealed.providers['openai-platform']!.accounts!.personal).toMatchObject({ cost, ...counters })
    expect(sealed.models['GPT-4.1']).toMatchObject({ cost: 20, ...counters })
    expect(sealed.models['File storage']).toMatchObject({ cost: other + charge, calls: 0 })

    // The new Usage replaces the old estimate, even when the model changes.
    requests = 201
    refresh()
    setIncludeOpenAIPlatformInTotals(false)
    const excluded = await report('all')
    expect(excluded.current.cost).toBe(0)
    expect(excluded.current.providerDetails.find(p => p.id === 'openai-platform')).toMatchObject({
      cost: other + charge + 10, calls: 201, excludedFromTotal: true,
    })
    const changed = await report('openai-platform', 'personal')
    expect(changed.current.topModels).toMatchObject([
      { name: 'GPT-4o', cost: 10, calls: 201 }, { name: 'File storage', cost: charge, calls: 0 },
    ])
    corrected = true
    refresh()
    expect((await report('openai-platform')).current).toMatchObject({ cost: other + 7, calls: 201 })
  })

  it('adds first usage to a storage-only day only when the cached bill has coverage evidence', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let costsOnly = true
    stubHistoricalDay('first-usage', (_, costs) => {
      if (costs !== costsOnly) return null
      return costs ? [{ line_item: 'File storage', amount: { value: 2 } }]
        : [{ model: 'gpt-4.1', num_model_requests: 100, input_tokens: 1_000_000 }]
    })
    expect((await report('all')).current).toMatchObject({ calls: 0, cost: 2 })
    const cache = await loadDailyCache()
    costsOnly = false
    refresh()
    expect((await report('all')).current).toMatchObject({ calls: 100, cost: 4 })

    // A previous release stored no way to distinguish a settled token bill
    // from a storage-only response. Never guess based on its display name.
    const day = cache.days.find(d => d.date === '2026-10-26')!
    delete day.providers['openai-platform']!.accounts!.personal!.platformPrices
    await saveDailyCache(cache)
    refresh()
    expect((await report('all')).current).toMatchObject({ calls: 100, cost: 2 })
  })

  it('updates estimates separately from a confirmed credit on a model with the same display name', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let outage = false
    stubHistoricalDay('partial-token-bill', (_, costs) => {
      if (costs) return outage ? null : [{ line_item: 'gpt-4.1-2025-04-14, input', amount: { value: -1 } }]
      return [
        { model: 'gpt-4.1-2025-04-14', num_model_requests: 20, input_tokens: 1_000_000 },
        { model: 'gpt-4.1', num_model_requests: 80, input_tokens: outage ? 5_000_000 : 1_000_000 },
      ]
    }, 1)
    expect((await report('all')).current).toMatchObject({ cost: 1, calls: 100 })
    outage = true
    refresh()
    const result = await buildMenubarPayloadForRange(getDateRange('week'), { provider: 'openai-platform', account: 'personal', optimize: false, timeline: false, overview: true })
    expect(result.current).toMatchObject({ cost: 9, calls: 100, inputTokens: 6_000_000 })
    expect(result.current.topModels).toMatchObject([{ name: 'GPT-4.1', cost: 9, calls: 100 }])
    for (const name of ['model', 'project', 'tool'] as const) {
      expect(result.overview!.splits[name].rows[0]).toMatchObject({ cost: 9, estimated: 10 })
    }
  })

  it.each([false, true])('rematches original Costs lines when Usage adds an exact model (two lines: %s)', async twoLines => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const dated = 'gpt-4.1-2025-04-14'
    const bill = [{ line_item: 'gpt-4.1, input', amount: { value: 3 } }]
    if (twoLines) bill.push({ line_item: `${dated}, output`, amount: { value: 4 } })
    const usage = [{ model: dated, num_model_requests: 20, input_tokens: 1_000_000 }]
    let outage = false
    stubHistoricalDay(`rematch-${twoLines}`, (_, costs) => costs ? outage ? null : bill : usage, 1)
    expect((await report('all')).current.cost).toBe(twoLines ? 7 : 3)

    usage.push({ model: 'gpt-4.1', num_model_requests: 80, input_tokens: 10_000_000 })
    refresh()
    const fresh = (await report('all')).current
    expect(fresh).toMatchObject({ cost: twoLines ? 7 : 5, calls: 100, inputTokens: 11_000_000 })
    outage = true
    refresh()
    const partial = (await report('all')).current
    expect(partial.cost).toBe(fresh.cost)
    expect(partial.topModels).toEqual(fresh.topModels)
    expect(partial.estimatedCostUSD).toBe(twoLines ? 0 : 2)
    expect(partial.costBasis).toEqual(fresh.costBasis)
  })

  it('restores the estimate for previously billed Usage when Costs replaces its token line with storage', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let bill = [{ line_item: 'gpt-4.1, input', amount: { value: 3 } }]
    let usage: unknown[] | null = [{ model: 'gpt-4.1', num_model_requests: 20, input_tokens: 1_000_000 }]
    stubHistoricalDay('replaced-token-line', (_, costs) => costs ? bill : usage, 1)
    expect((await report('all')).current.cost).toBe(3)

    bill = [{ line_item: 'File storage', amount: { value: 7 } }]
    refresh()
    const fresh = (await report('all')).current
    expect(fresh).toMatchObject({ cost: 9, calls: 20, inputTokens: 1_000_000 })
    usage = null
    refresh()
    const partial = (await report('all')).current
    expect(partial.cost).toBe(fresh.cost)
    expect(partial.topModels).toEqual(fresh.topModels)
    expect(partial.estimatedCostUSD).toBe(2)
    expect(partial.costBasis).toEqual(fresh.costBasis)
  })

  it('keeps the last Costs and Usage inputs through alternating outages and reseals', async () => {
    const dated = { model: 'gpt-4.1-2025-04-14', num_model_requests: 20, input_tokens: 1_000_000 }
    let usage: typeof dated[] | null = [dated]
    // The undated name on this first bill is a cost-only row. It cannot
    // compete with the dated Usage row when a token charge arrives.
    let bill: { line_item: string; amount: { value: number } }[] | null = [{ line_item: 'gpt-4.1', amount: { value: 5 } }]
    stubHistoricalDay('alternating', (key, costs) => {
      if (key === BUSINESS_KEY) return costs ? [{ line_item: 'File storage', amount: { value: 1 } }] : []
      return costs ? bill : usage
    }, 1)
    expect((await report('all')).current.cost).toBe(8)

    async function reseal(cost: number, estimated: number, calls: number) {
      // Force another hydration without advancing past the settlement cutoff.
      await saveDailyCache({ ...await loadDailyCache(), complete: false })
      refresh()
      const { current } = await report('all')
      expect(current).toMatchObject({ cost: cost + 1, estimatedCostUSD: estimated, calls })
      const provider = current.providerDetails.find(p => p.id === 'openai-platform')!
      expect(provider.estimatedCostUSD ?? 0).toBe(estimated)
      expect(provider.accounts?.find(a => a.id === 'personal')?.estimatedCostUSD ?? 0).toBe(estimated)
      const day = (await loadDailyCache()).days.find(d => d.date === '2026-10-27')!
      expect(day.providers['openai-platform']!.accounts!.personal).toMatchObject({ cost, calls })
    }

    usage = null
    bill = [{ line_item: 'evals | gpt-4.1, input', amount: { value: 3 } }]
    await reseal(3, 0, 20)
    bill = null
    usage = [dated, { model: 'gpt-4.1', num_model_requests: 80, input_tokens: 10_000_000 }]
    await reseal(5, 2, 100)
    usage = null
    bill = [{ line_item: 'File storage', amount: { value: 7 } }]
    await reseal(29, 22, 100)
    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    bill = [{ line_item: 'gpt-4.1, input', amount: { value: 15 } }]
    await reseal(15, 0, 100)
  })

  it('matches a partial token charge to cached dated usage without treating a tool as a token charge', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let costsOnly = false
    stubHistoricalDay('partial-costs-only', (_, costs) => {
      if (costs !== costsOnly) return null
      return costs ? [
        { line_item: 'evals | gpt-4.1, input', amount: { value: 0 } },
        { line_item: 'web search tool calls | gpt-4o', amount: { value: 3 } },
      ] : [
        { model: 'gpt-4.1-2025-04-14', num_model_requests: 20, input_tokens: 1_000_000 },
        { model: 'gpt-4o', num_model_requests: 80, input_tokens: 400_000 },
      ]
    }, 1)
    expect((await report('all')).current).toMatchObject({ cost: 3, calls: 100 })
    costsOnly = true
    refresh()
    const result = await report('openai-platform')
    expect(result.current).toMatchObject({ cost: 4, calls: 100 })
    expect(result.current.topModels).toMatchObject([
      { name: 'web search tool calls | gpt-4o', cost: 3, calls: 0 },
      { name: 'GPT-4o', cost: 1, calls: 80 },
      { name: 'GPT-4.1', cost: 0, calls: 20 },
    ])
  })

  it.each([false, true])('keeps estimates when Costs alone reports storage until the settled token bill arrives (legacy: %s)', async legacy => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    let line: string | null = null
    stubHistoricalDay(`storage-after-usage-${legacy}`, (_, costs) => {
      if (costs) return line ? [{ line_item: line, amount: { value: 2 } }] : null
      return line ? null : [{ model: 'gpt-4.1', num_model_requests: 100, input_tokens: 1_000_000 }]
    })
    const usage = { calls: 100, inputTokens: 1_000_000 }
    expect((await report('all')).current).toMatchObject({ cost: 2, ...usage })
    if (legacy) {
      // Older caches still identify a key with no billed rows at all.
      const cache = await loadDailyCache()
      const day = cache.days.find(d => d.date === '2026-10-26')!
      delete day.providers['openai-platform']!.accounts!.personal!.platformPrices
      await saveDailyCache(cache)
    }
    line = 'File storage'
    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    refresh()
    const mixed = await report('all')
    expect(mixed.current).toMatchObject({ cost: 4, ...usage })
    expect(mixed.current.topActivities).toMatchObject([{ cost: 4, turns: 1 }])
    expect(mixed.current.topProjects).toMatchObject([{ cost: 4, sessions: 1 }])
    expect((await loadDailyCache()).days.find(d => d.date === '2026-10-26')).toMatchObject({ cost: 4, ...usage })
    line = 'gpt-4o, input'
    refresh()
    const settled = await report('openai-platform', 'personal')
    expect(settled.current).toMatchObject({ cost: 2, ...usage })
    expect(settled.current.topModels).toMatchObject([
      { name: 'GPT-4o', cost: 2, calls: 0 }, { name: 'GPT-4.1', cost: 0, ...usage },
    ])
  })

  it('updates a sealed estimate from Costs alone without losing Usage, including on a later reseal', async () => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    const date = '2026-10-26'
    let bill: number | null = null
    let requests: number | null = 100
    stubHistoricalDay('costs-only', (_, costs) => {
      if (costs) return bill === null ? null : [{ line_item: 'gpt-4.1, input', amount: { value: bill } }]
      return requests === null ? null : [{
        model: 'gpt-4.1', num_model_requests: requests, input_tokens: 6_000_000,
        input_cached_tokens: 2_000_000, input_cache_write_tokens: 500_000, output_tokens: 125_000,
      }]
    })
    const counters = { calls: 100, inputTokens: 3_500_000, outputTokens: 125_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 500_000 }
    expect((await report('all')).current).toMatchObject({ cost: 10, ...counters })

    requests = null
    for (const cost of [15, 6]) {
      if (cost === 6) vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
      bill = cost
      refresh()
      for (const [provider, account] of [['all'], ['openai-platform'], ['openai-platform', 'personal']]) {
        const { current, history, periodTotals } = await report(provider, account)
        expect(current).toMatchObject({ cost, ...counters })
        if (provider === 'all') expect(periodTotals?.week).toMatchObject({ cost, ...counters })
        expect(current.topModels).toMatchObject([{ cost, ...counters }])
        expect(current.topActivities).toMatchObject([{ cost, turns: 1 }])
        expect(current.topProjects).toMatchObject([{ cost, sessions: 1 }])
        expect(history.daily.find(d => d.date === date)).toMatchObject({ cost, ...counters, topModels: [{ cost, calls: 100 }] })
      }
    }
    const sealed = (await loadDailyCache()).days.find(d => d.date === date)!
    expect(sealed).toMatchObject({ cost: 6, ...counters })
    const share = sealed.providers['openai-platform']!.accounts!.personal!
    expect(share).toMatchObject({ cost: 6, ...counters })
    expect(share.estimateOnly).toBeUndefined()

    // A real, thinner Usage response is still a partial parse.
    requests = 30
    bill = 1
    refresh()
    expect((await report('all')).current).toMatchObject({ cost: 6, ...counters })
  })

  it.each(['split endpoints', 'missing storage'])('counts recovered aliases once with %s', async scenario => {
    const storage = scenario === 'missing storage'
    const storageKey = 'sk-admin-fixture-storage-e2e'
    if (storage) process.env['OPENAI_ADMIN_KEY_STORAGE'] = storageKey
    let recovered = false
    stubHistoricalDay(scenario, (key, costs) => {
      if (key === storageKey) {
        if (recovered) return null
        return costs ? [{ line_item: 'File storage', amount: { value: 90 } }] : []
      }
      // Without org headers the first read cannot identify the alias. Only
      // the second read proves Personal and Business represent the same org.
      const personal = key === PERSONAL_KEY
      if (!recovered && (storage ? personal : personal === costs)) return null
      return costs
        ? [{ line_item: 'gpt-4.1, input', amount: { value: 2 } }]
        : [{ model: 'gpt-4.1', num_model_requests: 12, input_tokens: 100_000 }]
    })
    const initial = await report('all')
    expect(initial.current.cost).toBeCloseTo(storage ? 92 : 2.2)
    recovered = true
    refresh()
    const cost = storage ? 92 : 2
    for (const provider of ['all', 'openai-platform']) {
      const { current, history } = await report(provider)
      expect(current).toMatchObject({ cost, calls: 12, inputTokens: 100_000 })
      expect(history.daily.find(d => d.date === '2026-10-26')).toMatchObject({ cost, calls: 12 })
      expect(current.topProjects.reduce((sum, p) => sum + p.cost, 0)).toBe(cost)
    }
    expect((await report('openai-platform', 'business')).current.cost).toBe(0)
    expect((await report('openai-platform', 'personal')).current.cost).toBe(2)
    if (storage) expect((await report('openai-platform', 'storage')).current.cost).toBe(90)

    vi.setSystemTime(new Date('2026-10-29T15:00:00Z'))
    refresh()
    await report('all')
    const sealed = (await loadDailyCache()).days.find(d => d.date === '2026-10-26')!
    expect(sealed).toMatchObject({ cost, calls: 12 })
    expect(Object.keys(sealed.providers['openai-platform']!.accounts!).sort()).toEqual(storage ? ['personal', 'storage'] : ['personal'])
  })

  it('keeps the filtered usage breakdown when only one key answers with a new bill', async () => {
    let updated = false
    stubHistoricalDay('filtered-costs', (key, costs) => {
      if (key === BUSINESS_KEY) {
        if (updated) return null
        return costs ? [{ line_item: 'File storage', amount: { value: 90 } }] : []
      }
      if (!costs) return updated ? null : [{ model: 'gpt-4.1', input_tokens: 1000, num_model_requests: 1 }]
      return updated ? [
        { line_item: 'gpt-4.1, input', amount: { value: 4 } },
        { line_item: 'File storage', amount: { value: 1 } },
      ] : [{ line_item: 'gpt-4.1, input', amount: { value: 2 } }]
    })
    expect((await report('all')).current.cost).toBe(92)
    updated = true
    refresh()
    const combined = await report('all')
    expect(combined.current).toMatchObject({ cost: 95, calls: 1, inputTokens: 1000 })
    expect(combined.current.providerDetails.find(p => p.id === 'openai-platform')?.accounts).toMatchObject([
      { id: 'personal', cost: 5, calls: 1, inputTokens: 1000 }, { id: 'business', cost: 90, calls: 0 },
    ])
    const personal = await buildMenubarPayloadForRange(getDateRange('week'), {
      provider: 'openai-platform', account: 'personal', exclude: ['Business'], optimize: false, timeline: false,
    })
    expect(personal.current).toMatchObject({ cost: 5, calls: 1, inputTokens: 1000 })
    expect(personal.current.topModels).toMatchObject([{ cost: 4, calls: 1, inputTokens: 1000 }, { cost: 1, calls: 0 }])
    expect(personal.history.daily.find(d => d.date === '2026-10-26')).toMatchObject({ cost: 5, calls: 1, inputTokens: 1000 })
  })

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
    expect(scoped.current.topProjects).toMatchObject([{ cost: 90 }])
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
