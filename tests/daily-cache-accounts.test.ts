import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import {
  DAILY_CACHE_VERSION,
  NO_ACCOUNT_KEY,
  currentTzKey,
  dailyCachePath,
  emptyAccountDaySlice,
  ensureCacheHydrated,
  loadDailyCache,
  mergeDayEntries,
  saveDailyCache,
  toDateString,
  type AccountDaySlice,
  type DailyEntry,
  type ProviderDaySlice,
} from '../src/daily-cache.js'
import { excludeProviderFromDay, overlayProviderDaySlices } from '../src/usage-aggregator.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

const PERSONAL = 'acct-fixture-personal-0001'
const BUSINESS = 'acct-fixture-business-0002'
const cacheRoot = join(tmpdir(), `codeburn-daily-accounts-${process.pid}-${Date.now()}`)

function call(timestamp: string, costUSD: number, provider: string, account?: string, extra: Partial<ParsedApiCall> = {}): ParsedApiCall {
  return {
    provider,
    model: 'gpt-5.5',
    usage: {
      inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 5, cacheReadInputTokens: 50,
      cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
    },
    costUSD,
    tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false,
    speed: 'standard', timestamp, bashCommands: [],
    deduplicationKey: `dk-${timestamp}-${costUSD}-${account ?? 'none'}`,
    ...(account ? { account } : {}),
    ...extra,
  }
}

function session(id: string, calls: ParsedApiCall[], project = 'p'): SessionSummary {
  return {
    sessionId: id, project, firstTimestamp: calls[0]!.timestamp, lastTimestamp: calls.at(-1)!.timestamp,
    totalCostUSD: calls.reduce((s, c) => s + c.costUSD, 0), totalSavingsUSD: 0,
    totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
    apiCalls: calls.length,
    turns: calls.map(c => ({ userMessage: 'go', timestamp: c.timestamp, sessionId: id, category: 'coding' as const, retries: 0, hasEdits: false, assistantCalls: [c] })),
    modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
    categoryBreakdown: {} as never, skillBreakdown: {}, subagentBreakdown: {},
  }
}

function project(sessions: SessionSummary[], name = 'p'): ProjectSummary {
  return {
    project: name, projectPath: `/work/${name}`, sessions,
    totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0),
    totalSavingsUSD: 0, totalProxiedCostUSD: 0,
    totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0),
  }
}

function share(cost: number, calls: number): AccountDaySlice {
  return { ...emptyAccountDaySlice(), cost, calls, inputTokens: calls * 100 }
}

function slice(cost: number, calls: number, accounts?: Record<string, AccountDaySlice>): ProviderDaySlice {
  return {
    calls, cost, savingsUSD: 0, sessions: 1, inputTokens: calls * 100, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {},
    ...(accounts ? { accounts } : {}),
  }
}

function dayOf(date: string, providers: Record<string, ProviderDaySlice>): DailyEntry {
  const slices = Object.values(providers)
  return {
    date,
    cost: slices.reduce((s, x) => s + x.cost, 0),
    savingsUSD: 0,
    calls: slices.reduce((s, x) => s + x.calls, 0),
    sessions: slices.length,
    inputTokens: slices.reduce((s, x) => s + (x.inputTokens ?? 0), 0),
    outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0,
    models: {}, categories: {}, providers,
  }
}

function daysAgo(n: number): string {
  const d = new Date()
  return toDateString(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n))
}

beforeEach(async () => {
  process.env['CODEBURN_CACHE_DIR'] = cacheRoot
  await rm(cacheRoot, { recursive: true, force: true })
  await mkdir(cacheRoot, { recursive: true })
})

afterEach(async () => {
  await rm(cacheRoot, { recursive: true, force: true })
})

describe('aggregateProjectsIntoDays account split', () => {
  it('splits a slice by each call\'s account, with unkeyed calls under the sentinel', () => {
    const at = (h: number) => `2026-10-01T${String(h).padStart(2, '0')}:00:00.000Z`
    const days = aggregateProjectsIntoDays([project([
      session('codex-personal', [call(at(1), 1, 'codex', PERSONAL), call(at(2), 2, 'codex', PERSONAL)]),
      // A session whose first call names no account ticks under the first that does.
      session('codex-business', [call(at(3), 0.5, 'codex'), call(at(4), 4, 'codex', BUSINESS)]),
      session('claude', [call(at(5), 9, 'claude')]),
    ])])
    expect(days).toHaveLength(1)
    const codex = days[0]!.providers['codex']!
    expect(Object.keys(codex.accounts ?? {}).sort()).toEqual([NO_ACCOUNT_KEY, BUSINESS, PERSONAL].sort())
    expect(codex.accounts![PERSONAL]).toEqual({
      calls: 2, cost: 3, savingsUSD: 0, sessions: 1,
      inputTokens: 200, outputTokens: 40, cacheReadTokens: 100, cacheWriteTokens: 10,
    })
    expect(codex.accounts![BUSINESS]).toMatchObject({ calls: 1, cost: 4, sessions: 1 })
    expect(codex.accounts![NO_ACCOUNT_KEY]).toMatchObject({ calls: 1, cost: 0.5, sessions: 0 })
    const parts = Object.values(codex.accounts!)
    for (const field of ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'sessions'] as const) {
      expect(parts.reduce((s, a) => s + a[field], 0)).toBe(codex[field])
    }
    // A provider whose calls name no account grows no split.
    expect(days[0]!.providers['claude']!.accounts).toBeUndefined()
  })

  it('weights supplementary calls like the slice does', () => {
    const days = aggregateProjectsIntoDays([project([
      session('s', [
        call('2026-10-01T01:00:00.000Z', 1, 'codex', PERSONAL),
        call('2026-10-01T02:00:00.000Z', 2, 'codex', PERSONAL, { supplementaryAccounting: true }),
      ]),
    ])])
    const codex = days[0]!.providers['codex']!
    expect(codex.calls).toBe(1)
    expect(codex.accounts![PERSONAL]).toMatchObject({ calls: 1, cost: 3 })
  })
})

describe('daily cache account sanitize', () => {
  it('round-trips the split and drops junk a foreign cache holds', async () => {
    const date = daysAgo(3)
    const cache = {
      version: DAILY_CACHE_VERSION,
      savingsConfigHash: '',
      tzKey: currentTzKey(),
      lastComputedDate: daysAgo(1),
      complete: true,
      watermarkTrusted: true,
      days: [dayOf(date, {
        codex: {
          ...slice(6, 3),
          accounts: {
            [PERSONAL]: share(4, 2),
            [NO_ACCOUNT_KEY]: share(1, 1),
            [BUSINESS]: { cost: 'x', calls: 1, junk: true } as unknown as AccountDaySlice,
            ['a'.repeat(201)]: share(1, 0),
            broken: 7 as unknown as AccountDaySlice,
          },
        },
      })],
    }
    await writeFile(dailyCachePath(), JSON.stringify(cache))

    const loaded = await loadDailyCache()
    const accounts = loaded.days[0]!.providers['codex']!.accounts!
    expect(Object.keys(accounts).sort()).toEqual([NO_ACCOUNT_KEY, BUSINESS, PERSONAL].sort())
    expect(accounts[PERSONAL]).toEqual({ ...emptyAccountDaySlice(), cost: 4, calls: 2, inputTokens: 200 })
    expect(accounts[BUSINESS]).toEqual({ ...emptyAccountDaySlice(), calls: 1 })

    await saveDailyCache(loaded)
    const reloaded = await loadDailyCache()
    expect(reloaded.days[0]!.providers['codex']!.accounts).toEqual(accounts)
    expect(JSON.parse(await readFile(dailyCachePath(), 'utf8')).days[0].providers.codex.accounts[PERSONAL].cost).toBe(4)
  })

  it('keeps a slice without a split without one', async () => {
    const cache = {
      version: DAILY_CACHE_VERSION, savingsConfigHash: '', tzKey: currentTzKey(), lastComputedDate: daysAgo(1),
      complete: true, watermarkTrusted: true, days: [dayOf(daysAgo(3), { codex: slice(6, 3), claude: { ...slice(1, 1), accounts: {} } })],
    }
    await writeFile(dailyCachePath(), JSON.stringify(cache))
    const loaded = await loadDailyCache()
    expect('accounts' in loaded.days[0]!.providers['codex']!).toBe(false)
    expect('accounts' in loaded.days[0]!.providers['claude']!).toBe(false)
  })
})

describe('day merges carry the split with its slice', () => {
  const split = { [PERSONAL]: share(3, 2), [BUSINESS]: share(2, 1) }

  it('takes the fresh split where the fresh slice explains at least as many calls', () => {
    const date = daysAgo(20)
    const merged = mergeDayEntries([dayOf(date, { codex: slice(5, 3, split) })], [dayOf(date, { codex: slice(5, 3) })], false, undefined, true)
    expect(merged[0]!.providers['codex']!.accounts).toEqual(split)
  })

  it('keeps a settled baseline whole, without a split, when the fresh slice lost calls', () => {
    const date = daysAgo(20)
    const merged = mergeDayEntries([dayOf(date, { codex: slice(2, 1, { [PERSONAL]: share(2, 1) }) })], [dayOf(date, { codex: slice(9, 6) })], false, undefined, true)
    expect(merged[0]!.providers['codex']).toMatchObject({ cost: 9, calls: 6 })
    expect(merged[0]!.providers['codex']!.accounts).toBeUndefined()
    expect(merged[0]!.cost).toBe(9)
  })

  it('subtracts the re-bucketed share of a carried split and adds a residual into the fresh one', () => {
    const carriedOnly = daysAgo(30)
    const shared = daysAgo(31)
    const subtract = new Map([
      [carriedOnly, new Map([['codex', slice(3, 2, { [PERSONAL]: share(3, 2) })]])],
      [shared, new Map([['codex', slice(1, 1, { [BUSINESS]: share(1, 1) })]])],
    ])
    const merged = mergeDayEntries(
      [dayOf(shared, { codex: slice(1, 1, { [BUSINESS]: share(1, 1) }) })],
      [dayOf(carriedOnly, { codex: slice(5, 3, split) }), dayOf(shared, { codex: slice(4, 3, { [PERSONAL]: share(3, 2), [BUSINESS]: share(1, 1) }) })],
      true,
      subtract,
    )
    const byDate = new Map(merged.map(d => [d.date, d]))
    expect(byDate.get(carriedOnly)!.providers['codex']!.accounts).toEqual({ [BUSINESS]: share(2, 1) })
    // Residual (3 personal) plus the fresh 1 business.
    expect(byDate.get(shared)!.providers['codex']).toMatchObject({ cost: 4, calls: 3 })
    expect(byDate.get(shared)!.providers['codex']!.accounts).toEqual({ [BUSINESS]: share(1, 1), [PERSONAL]: share(3, 2) })
  })

  it('caps a split that outgrows its residual to the residual', () => {
    const date = daysAgo(30)
    // The subtraction's slice removes 3 calls but its split names none of them.
    const subtract = new Map([[date, new Map([['codex', slice(3, 3)]])]])
    const merged = mergeDayEntries([], [dayOf(date, { codex: slice(5, 4, { [PERSONAL]: share(4, 3), [BUSINESS]: share(1, 1) }) })], true, subtract)
    const codex = merged[0]!.providers['codex']!
    expect(codex).toMatchObject({ cost: 2, calls: 1 })
    const accounts = Object.values(codex.accounts!)
    expect(accounts.reduce((s, a) => s + a.calls, 0)).toBe(1)
    expect(accounts.reduce((s, a) => s + a.cost, 0)).toBeCloseTo(2)
  })

  it('survives provider projection, exclusion and overlay', () => {
    const date = daysAgo(20)
    const day = dayOf(date, { codex: slice(5, 3, split), 'vercel-gateway': slice(2, 1, { business: share(2, 1) }) })
    expect(excludeProviderFromDay(day, 'vercel-gateway').providers['vercel-gateway']!.accounts).toEqual({ business: share(2, 1) })
    const overlaid = overlayProviderDaySlices([day], [dayOf(date, { codex: slice(5, 3, split) })], 'codex')
    expect(overlaid[0]!.providers['codex']!.accounts).toEqual(split)
  })
})

describe('daily cache version for the account split', () => {
  // v115 can already have an account split, but the wrong login owned the calls.
  it.each([76, 77, 103, 114, 115, 116, 120])('re-derives a v%i day to pick up the split and carries days without sources', async previous => {
    const settled = daysAgo(10)
    const gone = daysAgo(12)
    const stale = previous === 115 ? { [PERSONAL]: share(5, 3) } : undefined
    await writeFile(join(cacheRoot, `daily-cache.v${previous}.json`), JSON.stringify({
      version: previous,
      savingsConfigHash: 'cfg',
      tzKey: currentTzKey(),
      lastComputedDate: daysAgo(1),
      days: [dayOf(settled, { codex: slice(5, 3, stale) }), dayOf(gone, { codex: slice(7, 4) })],
      complete: true,
      watermarkTrusted: true,
    }))

    const hydrated = await ensureCacheHydrated(async () => [], () => [dayOf(settled, { codex: slice(5, 3, split()) })], 'cfg', () => true)

    expect(hydrated.version).toBe(DAILY_CACHE_VERSION)
    expect(hydrated.pendingRederive).toBeUndefined()
    const byDate = new Map(hydrated.days.map(d => [d.date, d]))
    expect(byDate.get(settled)!.providers['codex']!.accounts).toEqual(split())
    // Sources gone: the day carries forward whole and reports its split as unattributed.
    expect(byDate.get(gone)!.providers['codex']).toMatchObject({ cost: 7, calls: 4 })
    expect(byDate.get(gone)!.providers['codex']!.accounts).toBeUndefined()

    function split(): Record<string, AccountDaySlice> {
      return { [PERSONAL]: share(3, 2), [BUSINESS]: share(2, 1) }
    }
  })

  it('never adopts a no-zstd v78 file as its own finalized base', async () => {
    await writeFile(join(cacheRoot, 'daily-cache.v78.json'), JSON.stringify({
      version: 78, savingsConfigHash: 'cfg', tzKey: currentTzKey(), lastComputedDate: daysAgo(1),
      days: [dayOf(daysAgo(10), { codex: slice(5, 3) })], complete: true, watermarkTrusted: true,
    }))
    const loaded = await loadDailyCache()
    expect(loaded.version).toBe(DAILY_CACHE_VERSION)
    expect(loaded.complete).toBe(false)
    expect(loaded.days[0]!.carried).toBe(true)
  })

  it.each([80, 116])('keeps both account shares when only the local v%i cache still has the day', async previous => {
    const accounts = { [PERSONAL]: share(3, 2), [BUSINESS]: share(2, 1) }
    const date = daysAgo(12)
    await writeFile(join(cacheRoot, `daily-cache.v${previous}.json`), JSON.stringify({
      version: previous, savingsConfigHash: 'cfg', tzKey: currentTzKey(), lastComputedDate: daysAgo(1),
      days: [dayOf(date, { codex: slice(5, 3, accounts) })], complete: true, watermarkTrusted: true,
    }))
    const hydrated = await ensureCacheHydrated(async () => [], () => [], 'cfg', () => true)
    expect(hydrated.version).toBe(DAILY_CACHE_VERSION)
    expect(hydrated.days.find(day => day.date === date)?.providers.codex).toMatchObject({ cost: 5, calls: 3, accounts })
  })
})
