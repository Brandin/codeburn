import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Command } from 'commander'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { saveConfig } from '../src/config.js'
import { registerOpenAIPlatformCommands } from '../src/platform-key-cli.js'
import { OPENAI_PLATFORM_ACCESS_DENIED, saveOpenAIPlatformKey, type OpenAIPlatformKey } from '../src/providers/openai-platform-keys.js'
import { clearOpenAIPlatformState, type OpenAIPlatformDailySpend } from '../src/providers/openai-platform.js'
import { QUOTA_PROVIDER_IDS, collectQuota, renderQuotaTable, type QuotaReport } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'
import {
  OPENAI_PLATFORM_BILLING_URL,
  buildPlatformAccountReport,
  collectOpenAIPlatformAccounts,
  localDateString,
  parseSpendLimit,
  sameOrgNote,
  spendLimitStatusNote,
  utcDayOfLocalMidnight,
  type PlatformAccountReport,
} from '../src/quota/openai-platform.js'
import { setHome } from './setup/home.js'
import { keyRing, normalizedPreferred, parseDockPrefs } from '../windows/src/lib/dockPrefs'
import { isValidKeyId } from '../windows/src/lib/platformKeys'
import { ringsOnRail } from '../windows/src/lib/ringHide'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

// Fake keys only; every request is answered by a stub and nothing reaches the
// network. "Now" is mid-day UTC on 2026-10-31 (TZ is UTC in the test setup).
const NOW = new Date('2026-10-31T15:00:00.000Z')
const PERSONAL_KEY = 'sk-admin-test-quota-personal-111'
const PROJECT_KEY = 'sk-proj-test-quota-project-222'

const PERSONAL: OpenAIPlatformKey = { id: 'personal', label: 'Personal', keyHash: 'aaaaaaaaaaaa', kind: 'admin', source: 'env' }
const BUSINESS: OpenAIPlatformKey = { id: 'business', label: 'Business', keyHash: 'bbbbbbbbbbbb', kind: 'admin', source: 'env' }

function spend(days: Record<string, number>): OpenAIPlatformDailySpend {
  return { ok: true, byDay: new Map(Object.entries(days)) }
}

const OCTOBER = { '2026-09-30': 40, '2026-10-01': 5, '2026-10-20': 10, '2026-10-31': 2.5 }

function report(input: Partial<Parameters<typeof buildPlatformAccountReport>[0]>): PlatformAccountReport {
  return buildPlatformAccountReport({ key: PERSONAL, spend: spend(OCTOBER), limit: null, now: NOW, ...input })
}

// GET /v1/organization/spend_limit's example response in openai/openai-openapi:
// threshold_amount is an integer number of CENTS, so this is a $100 limit.
const SPEC_SPEND_LIMIT = { object: 'organization.spend_limit', threshold_amount: 10000, currency: 'USD', interval: 'month', enforcement: { status: 'enforcing' } }

describe('spend_limit parsing', () => {
  it('reads the spec example as a $100 limit: threshold_amount is in cents', () => {
    expect(parseSpendLimit(SPEC_SPEND_LIMIT)).toEqual({ thresholdUsd: 100, enforcing: true })
  })

  it('reads a threshold above zero, in cents, unless it is inactive or not in USD', () => {
    expect(parseSpendLimit({ threshold_amount: 10000, enforcement: { status: 'enforcing' } })).toEqual({ thresholdUsd: 100, enforcing: true })
    expect(parseSpendLimit({ threshold_amount: 5000, enforcement: { status: 'notify_only' } })).toEqual({ thresholdUsd: 50, enforcing: false })
    expect(parseSpendLimit({ threshold_amount: '2550' })).toEqual({ thresholdUsd: 25.5, enforcing: false })
    expect(parseSpendLimit({ threshold_amount: { value: 7500, currency: 'usd' }, enforcement: { status: 'enforcing' } })).toEqual({ thresholdUsd: 75, enforcing: true })
    expect(parseSpendLimit({ threshold_amount: 1, enforcement: { status: 'enforcing' } })).toEqual({ thresholdUsd: 0.01, enforcing: true })
    expect(parseSpendLimit({ threshold_amount: 10000, enforcement: { status: 'inactive' } })).toBeNull()
    expect(parseSpendLimit({ threshold_amount: 0, enforcement: { status: 'enforcing' } })).toBeNull()
    expect(parseSpendLimit({ threshold_amount: 10000, currency: 'EUR', enforcement: { status: 'enforcing' } })).toBeNull()
    expect(parseSpendLimit({ threshold_amount: { value: 10000, currency: 'gbp' } })).toBeNull()
    expect(parseSpendLimit({ enforcement: { status: 'enforcing' } })).toBeNull()
    expect(parseSpendLimit(null)).toBeNull()
  })

  it('$90 spent against the spec example is 90% of $100, not 0.9% of $10000', () => {
    const limit = parseSpendLimit(SPEC_SPEND_LIMIT)
    const r = buildPlatformAccountReport({ key: PERSONAL, spend: spend({ '2026-10-15': 90 }), limit, now: NOW })
    expect(r.limit).toEqual({ thresholdUsd: 100, enforcing: true })
    expect(r.windows).toEqual([{ label: 'Monthly hard limit', usedPct: 90, resetsAt: '2026-11-01T00:00:00.000Z' }])
    expect(r.notes?.[0]).toBe('Month to date: $90.00 of $100.00')
  })

  it('a spend_limit it could not read is said, a 404 is "no hard limit"', () => {
    expect(spendLimitStatusNote(404)).toBeNull()
    expect(spendLimitStatusNote(403)).toMatch(/cannot read the organization's spend limit \(HTTP 403\)/)
    expect(spendLimitStatusNote(429)).toMatch(/Could not read the organization's spend limit \(HTTP 429\)/)
  })
})

describe('OpenAI Platform ring layers', () => {
  it('1. a spend limit: month-to-date Costs spend against it, resetting on the 1st (UTC)', () => {
    const hard = report({ limit: { thresholdUsd: 100, enforcing: true } })
    expect(hard).toMatchObject({
      id: 'personal',
      label: 'Personal',
      available: true,
      connection: 'connected',
      ringKind: 'spend-limit',
      spend: { monthToDateUsd: 17.5, todayUsd: 2.5 },
      limit: { thresholdUsd: 100, enforcing: true },
      billingUrl: OPENAI_PLATFORM_BILLING_URL,
    })
    expect(hard.windows).toEqual([{ label: 'Monthly hard limit', usedPct: 17.5, resetsAt: '2026-11-01T00:00:00.000Z' }])
    expect(hard.notes?.[0]).toBe('Month to date: $17.50 of $100.00')
    expect(hard.credits).toBeUndefined()

    const soft = report({ limit: { thresholdUsd: 50, enforcing: false } })
    expect(soft.windows).toEqual([{ label: 'Monthly spend limit', usedPct: 35, resetsAt: '2026-11-01T00:00:00.000Z' }])
  })

  it('a spend limit wins over a balance entry', () => {
    const r = report({ limit: { thresholdUsd: 100, enforcing: true }, anchor: { amountUsd: 20, asOf: '2026-10-01' } })
    expect(r.ringKind).toBe('spend-limit')
    expect(r.credits).toBeUndefined()
  })

  it('2. a balance entry: spend since its day against it, an estimate', () => {
    const r = report({ anchor: { amountUsd: 100, asOf: '2026-10-20', expiresAt: '2026-12-31' } })
    expect(r.ringKind).toBe('credits-estimate')
    expect(r.windows).toEqual([{ label: 'Credits (est.)', usedPct: 12.5 }])
    expect(r.credits).toEqual({ anchorUsd: 100, asOf: '2026-10-20', spentSinceUsd: 12.5, remainingUsd: 87.5, expiresAt: '2026-12-31' })
    expect(r.notes?.[0]).toBe('≈ $87.50 left of $100.00 (your entry 2026-10-20 minus spend since)')
    expect(r.notes?.join('\n')).toMatch(/2026-10-28.*credit grants.*spent before purchased credits/)
    expect(r.notes?.join('\n')).toContain('UTC')
    expect(r.limit).toBeUndefined()
  })

  it('east of UTC an entry counts from the UTC day holding its local midnight, so spend after it is never missed', () => {
    const tz = process.env.TZ
    process.env.TZ = 'Australia/Brisbane'
    try {
      // 09:00 on Oct 31 in Brisbane is 23:00 on Oct 30 UTC: the default asOf is
      // the local date, a day after the UTC bucket the entry falls in.
      const entered = new Date('2026-10-30T23:00:00.000Z')
      const asOf = localDateString(entered)
      expect(asOf).toBe('2026-10-31')
      expect(utcDayOfLocalMidnight(asOf)).toBe('2026-10-30')
      // $30 spent at 23:30 UTC after a $50 entry lands in the Oct 30 bucket.
      const r = report({ spend: spend({ '2026-10-30': 30 }), anchor: { amountUsd: 50, asOf }, now: new Date('2026-10-31T05:00:00.000Z') })
      expect(r.credits).toMatchObject({ spentSinceUsd: 30, remainingUsd: 20 })
    } finally {
      process.env.TZ = tz
    }
  })

  it('collect starts the Costs walk at that UTC day too', async () => {
    const tz = process.env.TZ
    process.env.TZ = 'Asia/Tokyo'
    try {
      const starts: string[] = []
      await collectOpenAIPlatformAccounts({
        deps: {
          keys: () => [PERSONAL],
          balances: async () => ({ personal: { amountUsd: 30, asOf: '2026-09-15' } }),
          dailySpend: async (_key, startDay) => { starts.push(startDay); return spend({}) },
          spendLimit: async () => null,
          now: () => NOW,
        },
      })
      expect(starts).toEqual(['2026-09-14'])
    } finally {
      process.env.TZ = tz
    }
  })

  it('usage the bill has not reached counts toward the ring and is named in a note', () => {
    const lagging: OpenAIPlatformDailySpend = {
      ok: true,
      byDay: new Map([['2026-10-20', 80], ['2026-10-31', 18]]),
      estimatedByDay: new Map([['2026-10-31', 18]]),
    }
    const limited = report({ spend: lagging, limit: { thresholdUsd: 100, enforcing: true } })
    expect(limited.spend).toEqual({ monthToDateUsd: 98, todayUsd: 18 })
    expect(limited.windows[0]!.usedPct).toBe(98)
    expect(limited.notes).toContain('Includes $18.00 of usage OpenAI has not billed yet, priced at list rates: Costs lag usage by a few hours.')
    const credits = report({ spend: lagging, anchor: { amountUsd: 100, asOf: '2026-10-25' } })
    expect(credits.credits).toMatchObject({ spentSinceUsd: 18, remainingUsd: 82 })
    expect(credits.notes?.some(n => n.startsWith('Includes $18.00 of usage OpenAI has not billed yet'))).toBe(true)
    // A month fully billed says nothing about lag.
    expect(report({}).notes?.some(n => n.includes('not billed yet'))).toBe(false)
  })

  it('a spend limit that could not be read is said under the spend notes', () => {
    const r = report({ limitNote: spendLimitStatusNote(403)! })
    expect(r.windows).toEqual([])
    expect(r.notes).toContain(spendLimitStatusNote(403))
  })

  it('an entry from last month counts last month\'s spend toward it but not toward the month', () => {
    const r = report({ anchor: { amountUsd: 100, asOf: '2026-09-30' } })
    expect(r.credits?.spentSinceUsd).toBe(57.5)
    expect(r.spend?.monthToDateUsd).toBe(17.5)
  })

  it('never goes below zero left or above 100% used, and stays available', () => {
    const r = report({ spend: spend({ '2026-10-25': 150 }), anchor: { amountUsd: 100, asOf: '2026-10-20' } })
    expect(r.credits).toMatchObject({ spentSinceUsd: 150, remainingUsd: 0 })
    expect(r.windows[0]!.usedPct).toBe(100)
    expect(r.available).toBe(true)
    expect(r.connection).toBe('connected')
    expect(r.error).toBeUndefined()
    expect(r.notes?.[0]).toBe('≈ $0.00 left of $100.00 (your entry 2026-10-20 minus spend since)')

    // Refunds can make the sum negative: nothing is "spent" then.
    const refund = report({ spend: spend({ '2026-10-25': -3 }), anchor: { amountUsd: 10, asOf: '2026-10-20' } })
    expect(refund.credits).toMatchObject({ spentSinceUsd: 0, remainingUsd: 10 })
    expect(refund.windows[0]!.usedPct).toBe(0)
  })

  it('an expired entry draws no ring and says it expired; one expiring today still counts', () => {
    const expired = report({ anchor: { amountUsd: 100, asOf: '2026-10-01', expiresAt: '2026-10-30' } })
    expect(expired.windows).toEqual([])
    expect(expired.ringKind).toBeUndefined()
    expect(expired.credits).toBeUndefined()
    expect(expired.notes).toContain('Your balance entry expired 2026-10-30; enter a new one to estimate credits.')

    const today = report({ anchor: { amountUsd: 100, asOf: '2026-10-01', expiresAt: '2026-10-31' } })
    expect(today.ringKind).toBe('credits-estimate')
  })

  it('3. neither: no ring, month-to-date and today as notes', () => {
    const r = report({})
    expect(r.windows).toEqual([])
    expect(r.ringKind).toBeUndefined()
    expect(r.available).toBe(true)
    expect(r.spend).toEqual({ monthToDateUsd: 17.5, todayUsd: 2.5 })
    expect(r.notes?.slice(0, 2)).toEqual(['Month to date: $17.50', 'Today: $2.50'])
    expect(r.notes?.[2]).toMatch(/UTC midnight/)
  })

  it('a refused key is accessDenied with the admin-key hint, not a $0', () => {
    const r = report({
      spend: { ok: false, failure: { kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED, detail: 'Missing scopes: api.usage.read.' } },
      anchor: { amountUsd: 100, asOf: '2026-10-20' },
    })
    expect(r).toEqual({
      id: 'personal',
      label: 'Personal',
      available: false,
      connection: 'accessDenied',
      windows: [],
      spend: null,
      error: 'Needs an organization Admin key (sk-admin-…) with Usage API: Read',
      notes: ['OpenAI said: Missing scopes: api.usage.read.'],
      billingUrl: OPENAI_PLATFORM_BILLING_URL,
    })
  })
})

describe('collectOpenAIPlatformAccounts', () => {
  it('reads every key in order, one Costs walk from the earlier of the month and a live entry', async () => {
    const starts: string[] = []
    const accounts = await collectOpenAIPlatformAccounts({
      deps: {
        keys: () => [PERSONAL, BUSINESS],
        balances: async () => ({ business: { amountUsd: 30, asOf: '2026-09-15' } }),
        dailySpend: async (key, startDay) => { starts.push(`${key.id}:${startDay}`); return spend(OCTOBER) },
        spendLimit: async key => (key.id === 'personal' ? { thresholdUsd: 100, enforcing: true } : null),
        now: () => NOW,
      },
    })
    expect(accounts.map(a => [a.id, a.ringKind])).toEqual([['personal', 'spend-limit'], ['business', 'credits-estimate']])
    expect(starts.sort()).toEqual(['business:2026-09-15', 'personal:2026-10-01'])
  })

  it('no key: no accounts and no fetch', async () => {
    const dailySpend = vi.fn()
    expect(await collectOpenAIPlatformAccounts({ deps: { keys: () => [], dailySpend } })).toEqual([])
    expect(dailySpend).not.toHaveBeenCalled()
  })

  it('a second key of the same org says so', async () => {
    const accounts = await collectOpenAIPlatformAccounts({
      deps: {
        keys: () => [PERSONAL, BUSINESS],
        balances: async () => ({}),
        dailySpend: async () => ({ ...spend(OCTOBER), orgPrint: 'same-org' }),
        spendLimit: async () => null,
        now: () => NOW,
      },
    })
    expect(accounts[0]!.notes?.[0]).not.toBe(sameOrgNote('Personal'))
    expect(accounts[1]!.notes?.[0]).toBe(sameOrgNote('Personal'))
  })

  it('a spend-limit read that throws is "no limit"; a silent account times out alone', async () => {
    const accounts = await collectOpenAIPlatformAccounts({
      timeoutMs: 50,
      deps: {
        keys: () => [PERSONAL, BUSINESS],
        balances: async () => ({}),
        dailySpend: key => (key.id === 'business' ? new Promise(() => {}) : Promise.resolve(spend(OCTOBER))),
        spendLimit: async () => { throw new Error('boom') },
        now: () => NOW,
      },
    })
    expect(accounts[0]).toMatchObject({ id: 'personal', available: true, windows: [] })
    expect(accounts[1]).toMatchObject({ id: 'business', available: false, connection: 'unreachable', error: 'Timed out.', spend: null })
  })
})

describe('OpenAI Platform quota against a stubbed Admin API', () => {
  const originalFetch = globalThis.fetch

  type Route = (url: URL) => Response
  function stub(byKey: Record<string, Route>) {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname !== 'api.openai.com') throw new Error('network disabled in tests')
      const bearer = String((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '').replace(/^Bearer /, '')
      const route = byKey[bearer]
      return route ? route(url) : new Response('{"error":{"message":"invalid key"}}', { status: 401 })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    return fetchMock
  }

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const dayStart = (day: string) => Date.parse(`${day}T00:00:00.000Z`) / 1000
  const costs = (rows: Array<[string, number]>) => json({
    object: 'page',
    data: rows.map(([day, value]) => ({ start_time: dayStart(day), end_time: dayStart(day) + 86_400, results: [{ amount: { value, currency: 'usd' }, line_item: 'gpt-4.1, input' }] })),
    has_more: false,
    next_page: null,
  })
  const MISSING_SCOPES = {
    error: {
      message: `You have insufficient permissions for this operation. Missing scopes: api.usage.read. Check that you have the correct role in your organization (Reader, Writer, Owner) and project (Member, Owner), and if you're using a restricted API key, that it has the necessary scopes. Key ${PROJECT_KEY} for org-AbC123xyz789.`,
      type: 'invalid_request_error',
      param: null,
      code: null,
    },
  }

  function org(spendLimit: (url: URL) => Response): Route {
    return url => {
      if (url.pathname === '/v1/organization/spend_limit') return spendLimit(url)
      if (url.pathname === '/v1/organization/costs') return costs([['2026-10-02', 4], ['2026-10-31', 1]])
      return json({ object: 'page', data: [], has_more: false, next_page: null })
    }
  }

  beforeEach(() => {
    clearOpenAIPlatformState()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    clearOpenAIPlatformState()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([
    ['store', 'Default 2'], ['env', 'Default 2'], ['store', 'alias'], ['env', 'alias'],
  ])('keeps the balance and dock choice on the same key (%s, %s first)', async (source, first) => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-platform-quota-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    setHome(home)
    const numbered = 'sk-admin-test-quota-numbered-333'
    const named = 'sk-admin-test-quota-named-444'
    const rotated = 'sk-admin-test-quota-rotated-555'
    const addNumbered = async () => {
      if (source === 'store') await saveOpenAIPlatformKey('Default 2', numbered)
      else process.env['OPENAI_ADMIN_KEY_DEFAULT_2'] = numbered
    }
    const addPair = () => {
      process.env['OPENAI_ADMIN_KEY'] = PERSONAL_KEY
      process.env['OPENAI_ADMIN_KEY_DEFAULT'] = named
    }
    const noLimit = org(() => json({}, 404))
    const account = (usd: number): Route => url => url.pathname.endsWith('/costs') ? costs([['2026-10-31', usd]]) : noLimit(url)
    stub({ [PERSONAL_KEY]: account(1), [named]: account(22), [numbered]: account(33), [rotated]: account(24) })

    const aliasFirst = first === 'alias'
    if (aliasFirst) addPair()
    else await addNumbered()
    const chosen = (await collectOpenAIPlatformAccounts()).find(a => a.spend?.todayUsd === (aliasFirst ? 22 : 33))!
    expect(isValidKeyId(chosen.id)).toBe(true)
    const preferred = keyRing('openai-platform', chosen.id).id
    const prefs = parseDockPrefs({ preferred, hiddenRings: [{ id: preferred, label: chosen.label, until: null }] })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const program = new Command()
    registerOpenAIPlatformCommands(program)
    await program.parseAsync(['platform-balance', 'set', chosen.id, '100', '--as-of', '2026-10-01'], { from: 'user' })
    const remaining = aliasFirst ? 78 : 67
    expect((await collectOpenAIPlatformAccounts()).find(a => a.id === chosen.id)?.credits?.remainingUsd).toBe(remaining)

    if (aliasFirst) await addNumbered()
    else addPair()
    for (const [value, spend] of [[named, 22], [rotated, 24]] as const) {
      process.env['OPENAI_ADMIN_KEY_DEFAULT'] = value
      const accounts = await collectOpenAIPlatformAccounts()
      expect(accounts.map(a => [a.id, a.spend?.todayUsd, a.credits?.remainingUsd])).toEqual([
        ['default', 1, undefined],
        [expect.stringMatching(/^default-env-[a-f0-9]{32}$/), spend, aliasFirst ? 100 - spend : undefined],
        ['default-2', 33, aliasFirst ? undefined : 67],
      ])
      const ids = accounts.map(a => keyRing('openai-platform', a.id).id)
      const target = ids[aliasFirst ? 1 : 2]
      expect(normalizedPreferred(prefs.preferred, ids)).toBe(target)
      expect([...ringsOnRail(ids, prefs.hiddenRings, NOW.getTime())]).toEqual(ids.filter(id => id !== target))
    }
  })

  it('does not apply an old numbered balance to either possible owner', async ({ onTestFinished }) => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-platform-legacy-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    setHome(home)
    await saveConfig({ openaiPlatformBalances: { 'default-2': { amountUsd: 50, asOf: '2026-10-01' } } })
    process.env['OPENAI_ADMIN_KEY_DEFAULT_2'] = PERSONAL_KEY
    process.env['OPENAI_ADMIN_KEY_DEFAULT'] = PROJECT_KEY
    const noLimit = org(() => json({}, 404))
    stub({ [PERSONAL_KEY]: noLimit, [PROJECT_KEY]: noLimit })
    const accounts = await collectOpenAIPlatformAccounts()
    expect(accounts.map(a => a.credits)).toEqual([undefined, undefined])
    expect(accounts.find(a => a.id === 'default-2')?.notes?.join(' ')).toContain('Re-enter it for the correct account')
  })

  it('maps a 403 "Missing scopes" to accessDenied with the hint, the key and org redacted', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PROJECT_KEY
    stub({ [PROJECT_KEY]: () => json(MISSING_SCOPES, 403) })
    const [account] = await collectOpenAIPlatformAccounts()
    expect(account).toMatchObject({ id: 'personal', connection: 'accessDenied', available: false, error: OPENAI_PLATFORM_ACCESS_DENIED, spend: null })
    expect(account!.notes?.[0]).toMatch(/^OpenAI said: You have insufficient permissions for this operation\. Missing scopes: api\.usage\.read\./)
    // The whole message fits (the old 200-char excerpt cut it short).
    expect(account!.notes?.[0]).toContain('necessary scopes.')
    const text = JSON.stringify(account)
    expect(text).not.toContain(PROJECT_KEY)
    expect(text).not.toContain('AbC123xyz789')
  })

  it.each([
    // 1000 cents: a $10 limit against $5 of month-to-date spend.
    ['enforcing', () => json({ threshold_amount: 1000, enforcement: { status: 'enforcing' } }), 'Monthly hard limit'],
    ['notify only', () => json({ threshold_amount: 1000, enforcement: { status: 'notify_only' } }), 'Monthly spend limit'],
  ])('a %s spend limit is the ring', async (_name, spendLimit, label) => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    stub({ [PERSONAL_KEY]: org(spendLimit) })
    const [account] = await collectOpenAIPlatformAccounts()
    expect(account!.windows).toEqual([{ label, usedPct: 50, resetsAt: '2026-11-01T00:00:00.000Z' }])
    expect(account!.spend).toEqual({ monthToDateUsd: 5, todayUsd: 1 })
  })

  it('the spec example spend_limit body against $5 spent is 5% of $100', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    stub({ [PERSONAL_KEY]: org(() => json(SPEC_SPEND_LIMIT)) })
    const [account] = await collectOpenAIPlatformAccounts()
    expect(account!.limit).toEqual({ thresholdUsd: 100, enforcing: true })
    expect(account!.windows).toEqual([{ label: 'Monthly hard limit', usedPct: 5, resetsAt: '2026-11-01T00:00:00.000Z' }])
    expect(account!.notes?.[0]).toBe('Month to date: $5.00 of $100.00')
  })

  it('a 403 or a 429 on spend_limit is said in a note; a 404 is silent', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    stub({ [PERSONAL_KEY]: org(() => json(MISSING_SCOPES, 403)) })
    const [denied] = await collectOpenAIPlatformAccounts()
    expect(denied!.limitUnread).toBe(true)
    expect(denied!.notes).toContain(spendLimitStatusNote(403))

    clearOpenAIPlatformState()
    stub({ [PERSONAL_KEY]: org(() => json({ error: { message: 'Not found' } }, 404)) })
    const [none] = await collectOpenAIPlatformAccounts()
    expect(none!.limitUnread).toBeUndefined()
    expect(none!.notes?.some(n => n.includes('spend limit'))).toBe(false)
  })

  it('identifies a duplicate bill in quota when only one key can read usage', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    process.env['OPENAI_ADMIN_KEY_BUSINESS'] = PROJECT_KEY
    const read = org(() => json({}, 404))
    stub({
      [PERSONAL_KEY]: read,
      [PROJECT_KEY]: url => url.pathname.endsWith('/completions') ? json(MISSING_SCOPES, 403) : read(url),
    })
    const [personal, business] = await collectOpenAIPlatformAccounts()
    expect(personal!.spend).toEqual({ monthToDateUsd: 5, todayUsd: 1 })
    expect(business!.notes).toContain(sameOrgNote('Personal'))
  })

  it.each(['costs', 'usage'])('identifies one organization in quota when %s fails without hiding a key failure', async failed => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    process.env['OPENAI_ADMIN_KEY_BUSINESS'] = PROJECT_KEY
    const read = org(() => json({}, 404))
    const route = (business: boolean): Route => url => {
      if (failed === 'usage' && url.pathname.endsWith('/completions')) return json(MISSING_SCOPES, 403)
      if (failed === 'costs' && business && url.pathname.endsWith('/costs')) return json(MISSING_SCOPES, 403)
      const res = read(url)
      res.headers.set('OpenAI-Organization', 'org-fixtureone')
      return res
    }
    stub({ [PERSONAL_KEY]: route(false), [PROJECT_KEY]: route(true) })
    const [personal, business] = await collectOpenAIPlatformAccounts()
    expect(personal!.spend).toEqual({ monthToDateUsd: 5, todayUsd: 1 })
    expect(business!.notes).toContain(sameOrgNote('Personal'))
    if (failed === 'costs') {
      expect(business).toMatchObject({ connection: 'accessDenied', available: false, spend: null, error: OPENAI_PLATFORM_ACCESS_DENIED })
    } else {
      expect(business!.spend).toEqual(personal!.spend)
    }
    expect(JSON.stringify([personal, business])).not.toContain('org-fixtureone')
  })

  it.each([
    ['404', () => json({ error: { message: 'Not found' } }, 404)],
    ['403', () => json(MISSING_SCOPES, 403)],
    ['inactive', () => json({ threshold_amount: 1000, enforcement: { status: 'inactive' } })],
    ['zero', () => json({ threshold_amount: 0, enforcement: { status: 'enforcing' } })],
  ])('spend_limit %s is no limit, not a failure', async (_name, spendLimit) => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    stub({ [PERSONAL_KEY]: org(spendLimit) })
    const [account] = await collectOpenAIPlatformAccounts()
    expect(account).toMatchObject({ connection: 'connected', available: true, windows: [], spend: { monthToDateUsd: 5, todayUsd: 1 } })
    expect(account!.error).toBeUndefined()
  })

  it('collectQuota adds the first account as the openai-platform row and every account in platformAccounts', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
    process.env['OPENAI_ADMIN_KEY_BUSINESS'] = PROJECT_KEY
    stub({ [PERSONAL_KEY]: org(() => json({ threshold_amount: 1000, enforcement: { status: 'enforcing' } })), [PROJECT_KEY]: () => json(MISSING_SCOPES, 403) })
    const report = await collectQuota({ readers: [], openaiPlatformAccounts: collectOpenAIPlatformAccounts })
    expect(report.platformAccounts?.map(a => [a.id, a.connection])).toEqual([['personal', 'connected'], ['business', 'accessDenied']])
    expect(report.providers).toEqual([{
      id: 'openai-platform',
      name: 'OpenAI Platform',
      available: true,
      windows: [{ label: 'Monthly hard limit', usedPct: 50, resetsAt: '2026-11-01T00:00:00.000Z' }],
      notes: report.platformAccounts![0]!.notes,
    }])

    const none = await collectQuota({ readers: [], openaiPlatformAccounts: async () => [] })
    expect(none.platformAccounts).toBeUndefined()
    expect(none.providers).toEqual([])
  })
})

describe('quota --provider', () => {
  const connected = (label: string): QuotaProvider => ({
    providerId: 'codex', connection: 'connected', planLabel: null, primary: { label, percent: 0.25 }, details: [], footerLines: [],
  } as unknown as QuotaProvider)

  it('openai-platform reads only the platform accounts: no other reader, Codex home or Claude profile', async () => {
    const read = vi.fn(async () => connected('5-hour'))
    const homes = vi.fn(async () => [])
    const accounts = vi.fn(async () => [report({ limit: { thresholdUsd: 100, enforcing: true } })])
    const quota = await collectQuota({
      provider: 'openai-platform',
      readers: [{ id: 'codex', name: 'Codex', read }],
      codexAccountHomes: homes,
      openaiPlatformAccounts: accounts,
      claudeToday: () => { throw new Error('no Claude parse') },
    })
    expect(read).not.toHaveBeenCalled()
    expect(homes).not.toHaveBeenCalled()
    expect(accounts).toHaveBeenCalledTimes(1)
    // The same shape as the unfiltered payload, with only this provider's rows.
    expect(Object.keys(quota).sort()).toEqual(['platformAccounts', 'providers'])
    expect(quota.providers.map(p => p.id)).toEqual(['openai-platform'])
    expect(quota.platformAccounts?.map(a => a.id)).toEqual(['personal'])
  })

  it('another provider never reads OpenAI Platform; all reads everything', async () => {
    const read = vi.fn(async () => connected('5-hour'))
    const accounts = vi.fn(async () => [])
    const codexOnly = await collectQuota({ provider: 'codex', readers: [{ id: 'codex', name: 'Codex', read }], openaiPlatformAccounts: accounts })
    expect(accounts).not.toHaveBeenCalled()
    expect(codexOnly.providers.map(p => p.id)).toEqual(['codex'])
    await collectQuota({ provider: 'all', readers: [{ id: 'codex', name: 'Codex', read }], openaiPlatformAccounts: accounts })
    expect(accounts).toHaveBeenCalledTimes(1)
    expect(QUOTA_PROVIDER_IDS).toContain('openai-platform')
    expect(QUOTA_PROVIDER_IDS).toContain('claude')
  })
})

describe('quota table', () => {
  it('prints one block per OpenAI Platform account with its ring, error or spend, and the billing link', () => {
    const limited = report({ limit: { thresholdUsd: 100, enforcing: true } })
    const denied = buildPlatformAccountReport({
      key: BUSINESS,
      spend: { ok: false, failure: { kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED } },
      limit: null,
      now: NOW,
    })
    const spendOnly = buildPlatformAccountReport({ key: { id: 'side', label: 'Side' }, spend: spend(OCTOBER), limit: null, now: NOW })
    const quota: QuotaReport = {
      providers: [{ id: 'openai-platform', name: 'OpenAI Platform', available: true, windows: limited.windows, notes: limited.notes }],
      platformAccounts: [limited, denied, spendOnly],
    }
    // Each row from its first cell, without the table's border.
    const lines = renderQuotaTable(quota, { color: false }).split('\n').map(line => line.replace(/^│\s+/, ''))
    const row = (title: string) => lines.find(line => line.startsWith(title)) ?? ''

    expect(row('OpenAI Platform Personal')).toMatch(/Monthly hard limit[\s│]+17\.5%/)
    expect(row('OpenAI Platform Business')).toContain(OPENAI_PLATFORM_ACCESS_DENIED)
    expect(row('OpenAI Platform Side')).toContain('Month to date: $17.50')
    expect(lines.filter(line => line.includes(`Billing: ${OPENAI_PLATFORM_BILLING_URL}`))).toHaveLength(3)
    expect(lines.some(line => /^OpenAI Platform\s/.test(line) && !/^OpenAI Platform (Personal|Business|Side)/.test(line))).toBe(false)
  })

  it('wraps a long note to the table width instead of one very long line', () => {
    const detail = `OpenAI said: ${'You have insufficient permissions for this operation. '.repeat(7).trim()}`
    const credits = report({ anchor: { amountUsd: 100, asOf: '2026-10-20' } })
    const denied: PlatformAccountReport = { ...credits, id: 'business', label: 'Business', available: false, connection: 'accessDenied', windows: [], spend: null, error: OPENAI_PLATFORM_ACCESS_DENIED, notes: [detail] }
    const quota: QuotaReport = {
      providers: [{ id: 'openai-platform', name: 'OpenAI Platform', available: true, windows: credits.windows, notes: credits.notes }],
      platformAccounts: [credits, denied],
    }
    const table = renderQuotaTable(quota, { color: false })
    const lines = table.split('\n')
    const width = lines[0]!.length
    // Every line is the same width (the borders line up), well short of the
    // ~255 columns the long notes made before.
    expect(lines.every(line => line.length === width)).toBe(true)
    expect(width).toBeLessThan(130)
    // Nothing is lost: the wrapped words read back in order.
    const words = (text: string) => text.split(/\s+/).filter(Boolean)
    const body = words(lines.map(line => line.replace(/[│┌┐└┘├┤┬┴┼─]/g, ' ')).join(' ')).join(' ')
    expect(body).toContain(words(detail).join(' '))
    expect(body).toContain(words(credits.notes!.find(n => n.includes('credit grants'))!).join(' '))
    expect(body).toContain(OPENAI_PLATFORM_ACCESS_DENIED)
  })
})
