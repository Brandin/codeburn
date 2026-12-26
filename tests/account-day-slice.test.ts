import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { emptyAccountDaySlice, NO_ACCOUNT_KEY, type AccountDaySlice, type DailyEntry, type ProviderDaySlice } from '../src/daily-cache.js'
import { registerProviderAccountResolver, resetProviderAccountResolvers } from '../src/provider-accounts.js'
import { providerAccountMatcher, sliceDayToAccount } from '../src/usage-aggregator.js'

// Fixture keys only. A registered resolver stands in for the Codex directory,
// so nothing here reads a real ~/.codex.
const PERSONAL = 'acct-fixture-personal-0001'
const BUSINESS = 'acct-fixture-business-0002'

function share(cost: number, calls: number, extra: Partial<AccountDaySlice> = {}): AccountDaySlice {
  return { ...emptyAccountDaySlice(), cost, calls, sessions: 1, inputTokens: calls * 100, outputTokens: calls * 10, cacheReadTokens: calls * 50, ...extra }
}

function slice(cost: number, calls: number, accounts?: Record<string, AccountDaySlice>): ProviderDaySlice {
  return {
    calls, cost, savingsUSD: 0, sessions: accounts ? Object.keys(accounts).length : 1,
    inputTokens: calls * 100, outputTokens: calls * 10, cacheReadTokens: calls * 50, cacheWriteTokens: 0,
    editTurns: calls, oneShotTurns: 0,
    models: { 'gpt-5.5': { calls, cost, savingsUSD: 0, inputTokens: calls * 100, outputTokens: calls * 10, cacheReadTokens: calls * 50, cacheWriteTokens: 0 } },
    categories: { coding: { turns: calls, cost, savingsUSD: 0, editTurns: calls, oneShotTurns: 0 } },
    projects: { app: { cost, calls, savingsUSD: 0, sessions: 1, path: '/work/app' } },
    ...(accounts ? { accounts } : {}),
  }
}

function day(date: string, providers: Record<string, ProviderDaySlice>, carried = false): DailyEntry {
  const all = Object.values(providers)
  const sum = (field: 'cost' | 'calls' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens') => all.reduce((s, p) => s + (p[field] ?? 0), 0)
  return {
    date, cost: sum('cost'), savingsUSD: 0, calls: sum('calls'), sessions: all.length,
    inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cacheReadTokens: sum('cacheReadTokens'), cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers,
    projects: { app: { cost: sum('cost'), calls: sum('calls'), savingsUSD: 0, sessions: 1, path: '/work/app' } },
    ...(carried ? { carried: true as const } : {}),
  }
}

beforeEach(() => {
  registerProviderAccountResolver('codex', key => key === PERSONAL
    ? { id: 'personal', label: 'Personal', primary: true }
    : key === BUSINESS || key === 'plan:team'
      ? { id: 'business', label: 'Business' }
      : { id: 'other', label: 'Other' })
})

afterEach(() => resetProviderAccountResolvers())

describe('sliceDayToAccount', () => {
  const mixed = () => day('2026-10-20', {
    codex: slice(9, 6, { [PERSONAL]: share(5, 3), [BUSINESS]: share(3, 2), 'plan:team': share(1, 1) }),
    claude: slice(40, 4),
  })

  it('scopes every Grok Build reader, including days with only a Cursor transcript', () => {
    const cursor = { cursor: slice(3, 2), 'cursor-agent': slice(2, 1) }
    for (const providers of [cursor, { ...cursor, grok: slice(4, 3) }]) {
      const cached = day('2026-10-20', providers)
      const scoped = (wanted: string) => sliceDayToAccount(cached, 'grok', providerAccountMatcher('grok', wanted))
      expect(scoped('nobody').calls).toBe(0)
      expect(scoped('unattributed').calls).toBe(cached.calls)
    }
  })

  it('keeps only the matching account share of one provider, every raw key that resolves to it', () => {
    const out = sliceDayToAccount(mixed(), 'codex', providerAccountMatcher('codex', 'business'))
    expect(Object.keys(out.providers)).toEqual(['codex'])
    expect([out.cost, out.calls, out.inputTokens, out.outputTokens, out.cacheReadTokens, out.sessions]).toEqual([4, 3, 300, 30, 150, 2])
    expect(out.providers['codex']).toMatchObject({ cost: 4, calls: 3 })
    // No per-account split of these exists, so a mixed slice drops them.
    expect(out.models).toEqual({})
    expect(out.categories).toEqual({})
    expect(out.projects).toBeUndefined()
    expect(out.providers['codex']!.models).toBeUndefined()
  })

  it('matches an id or a label, case-insensitively, like --account elsewhere', () => {
    expect(sliceDayToAccount(mixed(), 'codex', providerAccountMatcher('codex', 'Personal')).cost).toBe(5)
    expect(sliceDayToAccount(mixed(), 'codex', providerAccountMatcher('codex', ' PERSONAL ')).cost).toBe(5)
  })

  it('keeps models, categories and projects when the whole slice is the account', () => {
    const whole = day('2026-10-21', { codex: slice(5, 3, { [PERSONAL]: share(5, 3) }) })
    const out = sliceDayToAccount(whole, 'codex', providerAccountMatcher('codex', 'personal'))
    expect(out.cost).toBe(5)
    expect(Object.keys(out.models)).toEqual(['gpt-5.5'])
    expect(Object.keys(out.categories)).toEqual(['coding'])
    expect(Object.keys(out.projects ?? {})).toEqual(['app'])
  })

  it('reports what the split does not explain as Unattributed, and a slice with no split wholly so', () => {
    // Carried from before the split: 2 of 5 calls named no account.
    const partial = day('2026-10-22', { codex: slice(10, 5, { [PERSONAL]: share(6, 3) }) }, true)
    const unattributed = sliceDayToAccount(partial, 'codex', providerAccountMatcher('codex', 'unattributed'))
    expect([unattributed.cost, unattributed.calls, unattributed.inputTokens]).toEqual([4, 2, 200])
    expect(unattributed.carried).toBe(true)
    expect(sliceDayToAccount(partial, 'codex', providerAccountMatcher('codex', 'personal')).cost).toBe(6)

    const legacy = day('2026-10-23', { codex: slice(7, 2) })
    expect(sliceDayToAccount(legacy, 'codex', providerAccountMatcher('codex', 'personal')).cost).toBe(0)
    const all = sliceDayToAccount(legacy, 'codex', providerAccountMatcher('codex', 'unattributed'))
    expect([all.cost, all.calls]).toEqual([7, 2])
    expect(Object.keys(all.models)).toEqual(['gpt-5.5'])
  })

  it('folds calls filed under the no-account key into Unattributed', () => {
    const keyed = day('2026-10-24', { codex: slice(8, 4, { [PERSONAL]: share(5, 3), [NO_ACCOUNT_KEY]: share(3, 1) }) })
    const out = sliceDayToAccount(keyed, 'codex', providerAccountMatcher('codex', 'unattributed'))
    expect([out.cost, out.calls]).toEqual([3, 1])
  })

  it('leaves a zero day, date kept, for an account or provider nothing matches', () => {
    for (const out of [
      sliceDayToAccount(mixed(), 'codex', providerAccountMatcher('codex', 'nobody')),
      sliceDayToAccount(mixed(), 'cursor', providerAccountMatcher('cursor', 'unattributed')),
    ]) {
      expect(out.date).toBe('2026-10-20')
      expect([out.cost, out.calls, out.sessions, out.inputTokens]).toEqual([0, 0, 0, 0])
      expect(out.providers).toEqual({})
    }
  })

  // A cached slice without a split (a pre-split day, or a --project slice that
  // had to drop it) weighed against the same date's live parse, which names
  // the accounts: the three scopes must sum to the provider, never more.
  const scopes = (cached: DailyEntry, live: ProviderDaySlice) => Object.fromEntries(['personal', 'business', 'unattributed'].map(wanted =>
    [wanted, sliceDayToAccount(cached, 'codex', providerAccountMatcher('codex', wanted), live).cost]))

  it('a date the live parse explains takes its split: nothing it names is Unattributed', () => {
    const cached = day('2026-10-26', { codex: slice(30.9, 2) })
    const live = slice(30.9, 2, { [PERSONAL]: share(20.45, 1), [BUSINESS]: share(10.45, 1) })
    const out = scopes(cached, live)
    expect(out).toEqual({ personal: 20.45, business: 10.45, unattributed: 0 })
  })

  it('a richer cached date keeps only its true remainder Unattributed', () => {
    // Three calls cached before the split; two still on disk, both named.
    const cached = day('2026-10-27', { codex: slice(36.35, 3) })
    const live = slice(30.9, 2, { [PERSONAL]: share(20.45, 1), [BUSINESS]: share(10.45, 1) })
    const unattributed = sliceDayToAccount(cached, 'codex', providerAccountMatcher('codex', 'unattributed'), live)
    expect(unattributed.cost).toBeCloseTo(5.45, 10)
    expect(unattributed.calls).toBe(1)
    // Each named scope reads its live share (the cache names none of it), so
    // all three together are the provider's 36.35.
    expect(sliceDayToAccount(cached, 'codex', providerAccountMatcher('codex', 'personal'), live).cost).toBe(0)
    expect(20.45 + 10.45 + unattributed.cost).toBeCloseTo(36.35, 10)
    // Without the live slice the whole cached day was Unattributed.
    expect(sliceDayToAccount(cached, 'codex', providerAccountMatcher('codex', 'unattributed')).cost).toBe(36.35)
  })

  it('changes nothing when applied twice', () => {
    for (const wanted of ['business', 'personal', 'unattributed']) {
      const matches = providerAccountMatcher('codex', wanted)
      const partial = day('2026-10-25', { codex: slice(12, 7, { [PERSONAL]: share(5, 3), [BUSINESS]: share(3, 2) }) })
      const once = sliceDayToAccount(partial, 'codex', matches)
      expect(sliceDayToAccount(once, 'codex', matches)).toEqual(once)
    }
  })
})
