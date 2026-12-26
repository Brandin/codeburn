import { beforeEach, describe, expect, it, vi } from 'vitest'

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { buildWeeks, computeStats } from '../windows/src/components/CalendarInsight'
import { computeHistoryStats } from '../windows/src/lib/history'
import {
  ACCESS_DENIED_MESSAGE,
  ESTIMATE_MAX_PCT,
  capacityLine,
  estimateSource,
  platformWindows,
  ringCaption,
  spendLine,
  summaryLines,
  type PlatformAccount,
} from '../windows/src/lib/openaiPlatform'
import {
  EMPTY_QUOTA,
  quotaWarnings,
  summaryFor,
  summaryForAccount,
  worstSeverity,
  type QuotaState,
} from '../windows/src/lib/quota'
import {
  isValidAmount,
  isValidDay,
  isValidKeyId,
  isValidLabel,
  labelId,
  listPlatformBalances,
  listPlatformKeys,
  localDay,
  removePlatformBalance,
  removePlatformKey,
  savePlatformBalance,
  savePlatformKey,
  suggestedLabel,
  type PlatformKey,
} from '../windows/src/lib/platformKeys'

const BILLING = 'https://platform.openai.com/settings/organization/billing/overview'

function account(over: Partial<PlatformAccount> & { id: string; label: string }): PlatformAccount {
  return {
    available: true,
    connection: 'connected',
    windows: [],
    spend: { monthToDateUsd: 12.4, todayUsd: 1.2 },
    billingUrl: BILLING,
    ...over,
  }
}

const limited = account({
  id: 'personal',
  label: 'Personal',
  windows: [{ label: 'Monthly hard limit', usedPct: 62, resetsAt: '2026-11-01T00:00:00Z' }],
  ringKind: 'spend-limit',
  limit: { thresholdUsd: 20, enforcing: true },
})

const estimated = account({
  id: 'business',
  label: 'Business',
  windows: [{ label: 'Credits (est.)', usedPct: 104 }],
  ringKind: 'credits-estimate',
  credits: { anchorUsd: 50, asOf: '2026-10-01', spentSinceUsd: 52, remainingUsd: -2 },
})

const refused = account({
  id: 'research',
  label: 'Research',
  available: false,
  connection: 'accessDenied',
  spend: null,
  error: ACCESS_DENIED_MESSAGE,
})

function quota(accounts: PlatformAccount[]): QuotaState {
  return {
    ...EMPTY_QUOTA,
    providers: [{ id: 'openai-platform', name: 'OpenAI Platform', available: accounts.some(a => a.available), windows: [] }],
    platformAccounts: accounts,
    fetchedAt: Date.now(),
  }
}

describe('OpenAI Platform billing history', () => {
  it('includes a storage credit in the calendar total without extending the activity streak', () => {
    const now = new Date(2026, 11, 22, 12)
    const noUsage = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    const days = [
      { ...noUsage, date: '2026-12-21', cost: 10 },
      { ...noUsage, date: '2026-12-22', cost: -2 },
    ]
    const calendar = computeStats(buildWeeks(days, 1, now))
    expect(calendar).toMatchObject({ total: 8, activeDays: 1, avgActive: 10, streak: 0 })
    expect(calendar.total).toBe(computeHistoryStats(days, now).weekTotal)
    const credit = account({ id: 'business', label: 'Business', spend: { monthToDateUsd: calendar.total, todayUsd: -2 } })
    expect(spendLine(credit)).toBe('$8.00 this month · -$2.00 today')
  })
})

describe('OpenAI Platform rings', () => {
  it('never draws an estimate as used up', () => {
    expect(platformWindows(estimated)).toEqual([{ label: 'Credits (est.)', usedPct: ESTIMATE_MAX_PCT }])
    expect(platformWindows(limited)[0].usedPct).toBe(62)
    expect(platformWindows(account({ id: 'x', label: 'X' }))).toEqual([])
  })

  it('says what the ring measures, in dollars', () => {
    expect(capacityLine(limited)).toBe('$12.40 of $20.00')
    expect(capacityLine(estimated)).toBe('≈ $0.00 left of $50.00')
    expect(capacityLine(account({ id: 'x', label: 'X' }))).toBeNull()
    expect(spendLine(limited)).toBe('$12.40 this month · $1.20 today')
    expect(estimateSource(estimated)).toBe('Your entry 2026-10-01 minus spend since')
    expect(estimateSource(limited)).toBeNull()
  })

  it('keeps spend visible when the monthly limit alone could not be read', () => {
    const key = account({ id: 'work', label: 'Work' })
    const note = "This key cannot read the organization's spend limit (HTTP 403), so no limit ring is shown."
    const failed = { ...key, limitUnread: true as const }
    const legacy = { ...key, notes: [note] }
    for (const answer of [failed, legacy]) {
      expect(summaryLines(answer)).toEqual(['$12.40 this month · $1.20 today', 'Monthly spend limit unavailable'])
      expect(summaryForAccount(quota([answer]), 'openai-platform', 'work')?.connection).toBe('connected')
    }
    expect(summaryLines(key)).toEqual(['$12.40 this month · $1.20 today'])
  })

  it('captions a ring by its window, without the Monthly every limit shares', () => {
    expect(ringCaption(limited)).toBe('Hard limit')
    expect(ringCaption(estimated)).toBe('Credits (est.)')
    expect(ringCaption(account({ id: 'x', label: 'X' }))).toBeNull()
  })

  it('leads a refused key with the reason and nothing else', () => {
    expect(summaryLines(refused)).toEqual([ACCESS_DENIED_MESSAGE])
    expect(summaryLines(estimated)).toEqual(['≈ $0.00 left of $50.00 (estimate)', '$12.40 this month · $1.20 today'])
  })
})

describe('OpenAI Platform quota summary', () => {
  it('labels each key and keeps an estimate out of the warnings and the tray tint', () => {
    const state = quota([limited, estimated, refused])
    const summary = summaryFor(state, 'openai-platform')!
    expect(summary.windows.map(w => w.label)).toEqual(['Personal · Monthly hard limit', 'Business · Credits (est.)'])
    expect(summary.headline?.usedPct).toBe(ESTIMATE_MAX_PCT)
    expect(summary.worst?.usedPct).toBe(62)
    expect(summary.connection).toBe('connected')
    expect(summary.footerLines).toContain(`Research · ${ACCESS_DENIED_MESSAGE}`)
    expect(quotaWarnings(state)).toEqual([])
    expect(worstSeverity(state)).toBe('warning')
  })

  it('reads a refused key as a reconnect and an unreachable one as a retry', () => {
    const denied = summaryFor(quota([refused]), 'openai-platform')!
    expect(denied.connection).toBe('terminalFailure')
    expect(denied.reason).toBe(ACCESS_DENIED_MESSAGE)
    const away = account({ id: 'personal', label: 'Personal', available: false, connection: 'unreachable', spend: null, error: 'OpenAI did not answer' })
    const retry = summaryFor(quota([away]), 'openai-platform')!
    expect(retry.connection).toBe('transientFailure')
    expect(retry.footerLines).toContain('OpenAI did not answer')
  })

  it('gives an account tab that key alone', () => {
    const state = quota([limited, estimated])
    const one = summaryForAccount(state, 'openai-platform', 'business')!
    expect(one.name).toBe('OpenAI Platform Business')
    expect(one.windows).toEqual([{ label: 'Credits (est.)', usedPct: ESTIMATE_MAX_PCT }])
    expect(summaryForAccount(state, 'openai-platform', 'nobody')).toBeNull()
  })

  it('gives a Codex account tab that login alone', () => {
    const state: QuotaState = {
      ...EMPTY_QUOTA,
      providers: [{ id: 'codex', name: 'Codex', available: true, windows: [] }],
      codexAccounts: [
        { id: 'personal', label: 'Personal', available: true, plan: 'Pro', windows: [{ label: 'Weekly', usedPct: 30 }] },
        { id: 'business', label: 'Business', available: true, plan: 'Business', windows: [{ label: 'Weekly', usedPct: 80 }] },
      ],
      fetchedAt: Date.now(),
    }
    const business = summaryForAccount(state, 'codex', 'business')!
    expect(business.name).toBe('Codex Business')
    expect(business.planLabel).toBe('Business')
    expect(business.headline?.usedPct).toBe(80)
  })

  // One ~/.codex whose rollouts also name an earlier workspace login: the usage split gives
  // tabs codex#personal and codex#other, but with one home the CLI sends no codexAccounts,
  // only the providers[] row, which is the home's current login.
  it('gives the one named Codex login the provider row when there is a single home', () => {
    const state: QuotaState = {
      ...EMPTY_QUOTA,
      providers: [{ id: 'codex', name: 'Codex', available: true, plan: 'Plus', windows: [{ label: 'Weekly', usedPct: 42 }] }],
      fetchedAt: Date.now(),
    }
    const personal = summaryForAccount(state, 'codex', 'personal')!
    expect(personal.headline?.usedPct).toBe(42)
    expect(personal.planLabel).toBe('Plus')
    expect(personal.connection).toBe('connected')
    // A CODEX_HOME outside ~/.codex is named for its folder, and is still the one login.
    expect(summaryForAccount(state, 'codex', 'work')?.headline?.usedPct).toBe(42)
    // Other and Unattributed are not the current login, so they get no limit of its.
    expect(summaryForAccount(state, 'codex', 'other')).toBeNull()
    expect(summaryForAccount(state, 'codex', 'unattributed')).toBeNull()
  })

  it('gives a login the per-login split does not name nothing when there is one', () => {
    const state: QuotaState = {
      ...EMPTY_QUOTA,
      providers: [{ id: 'codex', name: 'Codex', available: true, windows: [{ label: 'Weekly', usedPct: 42 }] }],
      codexAccounts: [
        { id: 'personal', label: 'Personal', available: true, windows: [{ label: 'Weekly', usedPct: 30 }] },
        { id: 'business', label: 'Business', available: true, windows: [{ label: 'Weekly', usedPct: 80 }] },
      ],
      fetchedAt: Date.now(),
    }
    expect(summaryForAccount(state, 'codex', 'research')).toBeNull()
    expect(summaryForAccount(state, 'codex', 'other')).toBeNull()
  })
})

describe('OpenAI Platform key store client', () => {
  beforeEach(() => invoke.mockReset())

  it('checks fields the way Rust will', () => {
    for (const good of ['Personal', 'Org 2', 'team_a', 'x-y']) expect(isValidLabel(good)).toBe(true)
    for (const bad of ['', ' Personal', '-x', 'a.b', 'A'.repeat(33)]) expect(isValidLabel(bad)).toBe(false)
    for (const good of ['25', '18.40', '0.01', ' 10 ']) expect(isValidAmount(good)).toBe(true)
    // The CLI refuses a balance of zero or less, so Save must not offer one.
    for (const bad of ['-5', '1e3', '1,000', '.5', '', '0', '0.00', '000']) expect(isValidAmount(bad)).toBe(false)
    for (const good of ['personal', 'acme-2', 'research-and-development-organization', 'a'.repeat(64)]) expect(isValidKeyId(good)).toBe(true)
    for (const bad of ['', 'Acme', 'org 2', '-x', 'a_b', 'a'.repeat(65)]) expect(isValidKeyId(bad)).toBe(false)
    expect(isValidDay('2026-10-31')).toBe(true)
    expect(isValidDay('2026-13-01')).toBe(false)
    expect(localDay(new Date(2026, 9, 5))).toBe('2026-10-05')
  })

  it('offers the next free label', () => {
    const key = (id: string): PlatformKey => ({ id, label: id, keyHash: '0123456789ab', kind: 'admin', source: 'store' })
    expect(suggestedLabel([])).toBe('Personal')
    expect(suggestedLabel([key('personal')])).toBe('Business')
    expect(suggestedLabel([key('personal'), key('business')])).toBe('')
    expect(labelId(' Org Two ')).toBe('org-two')
  })

  it('hands the key to Rust as its own argument and reads lists back without one', async () => {
    invoke.mockResolvedValueOnce({ message: 'Saved OpenAI Platform key "Personal" (admin key, sha256 0123456789ab)', warning: null })
    const saved = await savePlatformKey('Personal', 'sk-admin-test-0123456789abcdef')
    expect(invoke).toHaveBeenCalledWith('platform_key_set', { label: 'Personal', key: 'sk-admin-test-0123456789abcdef' })
    expect(saved.message).toContain('sha256 0123456789ab')

    invoke.mockResolvedValueOnce({ keys: [{ id: 'personal', label: 'Personal', keyHash: '0123456789ab', kind: 'admin', source: 'store' }] })
    expect(await listPlatformKeys()).toHaveLength(1)
    invoke.mockResolvedValueOnce({ balances: [{ id: 'personal', label: 'Personal', amountUsd: 50, asOf: '2026-10-01' }] })
    expect((await listPlatformBalances())[0].amountUsd).toBe(50)
    invoke.mockResolvedValueOnce(null)
    expect(await listPlatformKeys()).toEqual([])
  })

  it('sends a balance as typed, with blank dates left out', async () => {
    invoke.mockResolvedValueOnce({ message: 'ok', warning: null })
    await savePlatformBalance('business', ' 25.50 ', '2026-10-01', null)
    expect(invoke).toHaveBeenCalledWith('platform_balance_set', { id: 'business', amount: '25.50', asOf: '2026-10-01', expires: null })
  })

  // Two env keys OPENAI_ADMIN_KEY_ACME and OPENAI_ADMIN_KEY_ACME_ are ids acme and acme-2,
  // both labelled Acme; a label sent back would slug to acme and land on the first.
  it('addresses a listed key by its id, never its label', async () => {
    invoke.mockResolvedValue({ message: 'ok', warning: null })
    await savePlatformBalance('acme-2', '25', null, null)
    expect(invoke).toHaveBeenLastCalledWith('platform_balance_set', { id: 'acme-2', amount: '25', asOf: null, expires: null })
    await removePlatformBalance('acme-2')
    expect(invoke).toHaveBeenLastCalledWith('platform_balance_remove', { id: 'acme-2' })
    await removePlatformKey('research-and-development-organization')
    expect(invoke).toHaveBeenLastCalledWith('platform_key_remove', { id: 'research-and-development-organization' })
  })

  it('surfaces the CLI words when Rust refuses', async () => {
    invoke.mockRejectedValueOnce('Keys start with sk-.')
    await expect(savePlatformKey('Personal', 'nope')).rejects.toThrow('Keys start with sk-.')
  })
})
