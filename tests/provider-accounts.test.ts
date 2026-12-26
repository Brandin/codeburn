import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { clearCodexAccountDirectoryCache } from '../src/codex-accounts.js'
import { emptyAccountDaySlice, NO_ACCOUNT_KEY, type AccountDaySlice, type DailyEntry, type ProviderDaySlice } from '../src/daily-cache.js'
import {
  prepareProviderAccounts,
  providerAccountRows,
  providerAccountsFingerprint,
  registerProviderAccountResolver,
  resetProviderAccountResolvers,
  resolveProviderAccount,
  sumProviderAccountDays,
  type ProviderAccountSums,
} from '../src/provider-accounts.js'

// Fixture ids only: every value here is made up.
const PERSONAL_ID = 'acct-fixture-personal-0001'
const BUSINESS_ID = 'acct-fixture-business-0002'

let home: string

function idToken(plan: string): string {
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })).toString('base64url')
  return `e30.${payload}.sig`
}

async function login(dir: string, accountId: string, plan: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: accountId, id_token: idToken(plan) } }))
}

function share(cost: number, calls: number, extra: Partial<AccountDaySlice> = {}): AccountDaySlice {
  return { ...emptyAccountDaySlice(), cost, calls, inputTokens: calls * 10, outputTokens: calls, ...extra }
}

function sums(total: AccountDaySlice, accounts: Record<string, AccountDaySlice>): ProviderAccountSums {
  return { total, accounts }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-provider-accounts-'))
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  clearCodexAccountDirectoryCache()
  resetProviderAccountResolvers()
})

afterEach(async () => {
  resetProviderAccountResolvers()
  clearCodexAccountDirectoryCache()
  await rm(home, { recursive: true, force: true })
})

describe('resolveProviderAccount', () => {
  it('names Codex keys from each login home, by creator id and by plan', async () => {
    await login(join(home, '.codex'), PERSONAL_ID, 'plus')
    await login(join(home, '.codex_business'), BUSINESS_ID, 'team')
    await prepareProviderAccounts()

    expect(resolveProviderAccount('codex', PERSONAL_ID)).toEqual({ id: 'personal', label: 'Personal', plan: 'plus', primary: true })
    expect(resolveProviderAccount('codex', BUSINESS_ID)).toEqual({ id: 'business', label: 'Business', plan: 'team' })
    // A rollout older than creator ids names only its plan; the family finds the home.
    expect(resolveProviderAccount('codex', 'plan:self_serve_business_prolite')).toMatchObject({ id: 'business' })
    expect(resolveProviderAccount('codex', 'plan:promax')).toMatchObject({ id: 'personal' })
    expect(resolveProviderAccount('codex', 'acct-fixture-unknown')).toEqual({ id: 'other', label: 'Other' })
    expect(resolveProviderAccount('codex', undefined)).toEqual({ id: 'unattributed', label: 'Unattributed' })
  })

  it('answers Other for every Codex id until the directory is loaded', () => {
    expect(resolveProviderAccount('codex', PERSONAL_ID)).toEqual({ id: 'other', label: 'Other' })
  })

  it('names keys of a provider without a resolver from the key itself', () => {
    expect(resolveProviderAccount('openai-platform', 'business')).toEqual({ id: 'business', label: 'Business' })
    expect(resolveProviderAccount('openai-platform', 'client_acme')).toEqual({ id: 'client-acme', label: 'Client Acme' })
    expect(resolveProviderAccount('openai-platform', '')).toEqual({ id: 'unattributed', label: 'Unattributed' })
    // Too long to be a name someone gave a key: never turned into a label.
    expect(resolveProviderAccount('openai-platform', 'k'.repeat(41))).toEqual({ id: 'other', label: 'Other' })
  })

  it('uses a registered resolver, function or object, until the registry is reset', async () => {
    registerProviderAccountResolver('openai-platform', key => ({ id: key, label: `Org ${key}` }))
    expect(resolveProviderAccount('openai-platform', 'default')).toEqual({ id: 'default', label: 'Org default' })

    let loads = 0
    registerProviderAccountResolver('openai-platform', {
      load: async () => { loads += 1 },
      resolve: key => ({ id: 'org', label: key.toUpperCase() }),
      fingerprint: () => 'v1',
    })
    await prepareProviderAccounts()
    expect(loads).toBe(1)
    expect(resolveProviderAccount('openai-platform', 'personal')).toEqual({ id: 'org', label: 'PERSONAL' })

    resetProviderAccountResolvers()
    expect(resolveProviderAccount('openai-platform', 'personal')).toEqual({ id: 'personal', label: 'Personal' })
  })
})

describe('providerAccountsFingerprint', () => {
  it('moves on a re-login and never contains an account id', async () => {
    await login(join(home, '.codex'), PERSONAL_ID, 'plus')
    const before = await providerAccountsFingerprint()
    expect(before).toMatch(/^[0-9a-f]{16}$/)
    expect(await providerAccountsFingerprint()).toBe(before)

    await login(join(home, '.codex_business'), BUSINESS_ID, 'team')
    clearCodexAccountDirectoryCache()
    const after = await providerAccountsFingerprint()
    expect(after).not.toBe(before)
    expect(after).not.toContain(PERSONAL_ID)
    expect(after).not.toContain(BUSINESS_ID)
  })
})

describe('providerAccountRows', () => {
  beforeEach(async () => {
    await login(join(home, '.codex'), PERSONAL_ID, 'plus')
    await login(join(home, '.codex_business'), BUSINESS_ID, 'team')
    await prepareProviderAccounts()
  })

  it('merges keys by resolved account and orders the default login first', () => {
    const rows = providerAccountRows('codex', sums(share(10, 6, { sessions: 2 }), {
      [BUSINESS_ID]: share(6, 3, { sessions: 1 }),
      'plan:team': share(1, 1, { sessions: 1 }),
      [PERSONAL_ID]: share(3, 2, { sessions: 1 }),
    }))
    expect(rows?.map(r => [r.id, r.label, r.cost, r.calls])).toEqual([
      ['personal', 'Personal', 3, 2],
      ['business', 'Business', 7, 4],
    ])
    expect(rows?.[0]).toMatchObject({ plan: 'plus', inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, sessions: 1 })
    // Raw keys are resolved away; only ids and labels leave.
    const json = JSON.stringify(rows)
    expect(json).not.toContain(PERSONAL_ID)
    expect(json).not.toContain(BUSINESS_ID)
    expect(json).not.toContain('plan:team')
  })

  it('reconciles to the provider total with an unattributed remainder, last', () => {
    // 4 of the 12 dollars come from days carried from before the split, and
    // one call named an account no login has (Other).
    const rows = providerAccountRows('codex', sums(share(12, 9), {
      [PERSONAL_ID]: share(5, 4),
      'acct-fixture-gone': share(1, 1),
      [BUSINESS_ID]: share(2, 1),
      [NO_ACCOUNT_KEY]: share(0.5, 1),
    }))
    expect(rows?.map(r => r.id)).toEqual(['personal', 'business', 'other', 'unattributed'])
    const unattributed = rows!.at(-1)!
    expect(unattributed.cost).toBeCloseTo(4)
    expect(unattributed.calls).toBe(3)
    expect(rows!.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(12)
    expect(rows!.reduce((s, r) => s + r.calls, 0)).toBe(9)
    expect(rows!.reduce((s, r) => s + r.inputTokens, 0)).toBe(90)
  })

  it('orders non-default accounts by cost', () => {
    registerProviderAccountResolver('openai-platform', key => ({ id: key, label: key }))
    const rows = providerAccountRows('openai-platform', sums(share(9, 3), {
      small: share(1, 1),
      big: share(8, 2),
    }))
    expect(rows?.map(r => r.id)).toEqual(['big', 'small'])
  })

  it('emits nothing unless two accounts besides Unattributed are named', () => {
    expect(providerAccountRows('codex', sums(share(5, 4), { [PERSONAL_ID]: share(5, 4) }))).toBeUndefined()
    // One login beside a carried remainder is not a split.
    expect(providerAccountRows('codex', sums(share(9, 6), { [PERSONAL_ID]: share(5, 4) }))).toBeUndefined()
    // Two keys of one login are one account.
    expect(providerAccountRows('codex', sums(share(5, 4), { [PERSONAL_ID]: share(4, 3), 'plan:plus': share(1, 1) }))).toBeUndefined()
    expect(providerAccountRows('codex', sums(share(5, 4), { [PERSONAL_ID]: share(4, 3), 'acct-fixture-gone': share(1, 1) }))).toHaveLength(2)
  })

  it('leaves a sub-cent rounding remainder alone', () => {
    const rows = providerAccountRows('codex', sums(share(0.3 + 1e-9, 2), { [PERSONAL_ID]: share(0.1, 1), [BUSINESS_ID]: share(0.2, 1) }))
    expect(rows?.map(r => r.id)).toEqual(['personal', 'business'])
  })

  it('takes live sessions and estimated cost from the overlay', () => {
    const accounts = { [PERSONAL_ID]: share(5, 4, { sessions: 3 }), [BUSINESS_ID]: share(2, 1, { sessions: 1 }) }
    const exact = providerAccountRows('codex', sums(share(7, 5), accounts), {
      sessions: new Map([['personal', 5]]),
      unknownCache: false,
      estimatedCostUSD: new Map([['business', 0.5]]),
    })
    expect(exact?.map(r => [r.id, r.sessions, r.estimatedCostUSD])).toEqual([['personal', 5, undefined], ['business', 0, 0.5]])
    const bounded = providerAccountRows('codex', sums(share(7, 5), accounts), { sessions: new Map([['personal', 2]]), unknownCache: true })
    expect(bounded?.map(r => [r.id, r.sessions])).toEqual([['personal', 3], ['business', 1]])
  })
})

describe('sumProviderAccountDays', () => {
  function slice(cost: number, accounts?: Record<string, AccountDaySlice>): ProviderDaySlice {
    return { calls: 1, cost, savingsUSD: 0, sessions: 1, inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, ...(accounts ? { accounts } : {}) }
  }
  function day(date: string, providers: Record<string, ProviderDaySlice>): DailyEntry {
    return {
      date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers,
    }
  }

  it('sums slices and their splits, and skips providers that never split', () => {
    const totals = sumProviderAccountDays([
      day('2026-10-01', { codex: slice(3), claude: slice(9) }),
      day('2026-10-02', { codex: slice(2, { [PERSONAL_ID]: share(2, 1, { sessions: 1 }) }) }),
      day('2026-10-03', { codex: slice(4, { [PERSONAL_ID]: share(1, 1, { sessions: 2 }), [BUSINESS_ID]: share(3, 1) }) }),
    ])
    expect([...totals.keys()]).toEqual(['codex'])
    const codex = totals.get('codex')!
    expect(codex.total).toMatchObject({ cost: 9, calls: 3, inputTokens: 30, sessions: 1 })
    expect(codex.accounts[PERSONAL_ID]).toMatchObject({ cost: 3, calls: 2, sessions: 2 })
    expect(codex.accounts[BUSINESS_ID]).toMatchObject({ cost: 3, calls: 1 })
  })
})
