import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { collectQuota, renderQuotaTable } from '../src/quota/index.js'
import { collectGrokBuildAccounts, decodeGrokBuildUsage, grokBuildUsedPct, type GrokBuildQuotaDeps } from '../src/quota/grok-build.js'
import {
  getGrokBuildKeys,
  grokBuildKeyId,
  grokBuildLabelProblem,
  readGrokBuildKeyValues,
  saveGrokBuildKey,
} from '../src/providers/grok-build-keys.js'
import type { SecretStore } from '../src/secret-store.js'
import { accountBadges } from '../windows/src/lib/accounts'
import { keyRing, normalizedPreferred, parseDockPrefs } from '../windows/src/lib/dockPrefs'
import { projectQuotaWindow } from '../windows/src/lib/plan'
import { ringsOnRail } from '../windows/src/lib/ringHide'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

const NOW = Date.parse('2026-12-24T12:00:00.000Z')
const DAY = 86_400_000

describe('Grok Build key labels', () => {
  it('accepts P1 and P2 and rejects an empty label', () => {
    expect(grokBuildLabelProblem('P1')).toBeNull()
    expect(grokBuildKeyId('P1')).toBe('p1')
    expect(grokBuildKeyId('P2')).toBe('p2')
    expect(grokBuildLabelProblem('')).not.toBeNull()
  })
})

describe('Grok Build environment keys', () => {
  const first = 'crsr_test_grok_build_first'
  const second = 'crsr_test_grok_build_second'
  const numbered = 'crsr_test_grok_build_numbered'
  const priority = 'crsr_test_grok_build_priority'

  const quotaFetch: typeof fetch = async (url, init) => {
    // Distinct readings let us follow each key independently of its label or id.
    const token = new Headers(init?.headers).get('Authorization')?.slice('Bearer '.length)
    if (String(url).endsWith('/exchange_user_api_key')) {
      const index = [first, second, numbered, priority].findIndex(key => key === token)
      return Response.json({ accessToken: String(index + 1) })
    }
    return Response.json({ planUsage: { totalPercentUsed: Number(token) } })
  }

  function reports(env: NodeJS.ProcessEnv, overrides: Partial<GrokBuildQuotaDeps> = {}) {
    return collectGrokBuildAccounts({ deps: {
      keys: () => getGrokBuildKeys({ env }),
      values: () => readGrokBuildKeyValues({ env }),
      fetch: quotaFetch,
      ...overrides,
    } })
  }

  it.each(['DEFAULT', 'DEFAULT_2'])('keeps the dock choice on %s through additions, reordering and removals', async saved => {
    const plain = { CURSOR_API_KEY: first }
    const duplicate = { CURSOR_API_KEY_DEFAULT: second }
    const explicit = { CURSOR_API_KEY_DEFAULT_2: numbered }
    const original = saved === 'DEFAULT' ? duplicate : explicit
    const [, chosen] = await reports({ ...plain, ...original })
    const preferred = keyRing('grok', chosen.id).id
    const prefs = parseDockPrefs({ preferred, hiddenRings: [{ id: preferred, label: chosen.label, until: null }] })
    const all = await reports({ ...plain, ...duplicate, ...explicit })
    expect(all).toMatchObject([
      { id: 'default', label: 'Default', windows: [{ usedPct: 1 }] },
      { id: 'default-2', label: 'Default 2', windows: [{ usedPct: 3 }] },
      { label: 'Default 3', windows: [{ usedPct: 2 }] },
    ])
    const ids = all.map(row => keyRing('grok', row.id).id)
    const target = saved === 'DEFAULT' ? ids[2] : ids[1]
    expect.soft([...ringsOnRail(ids, prefs.hiddenRings, NOW)]).toEqual(ids.filter(id => id !== target))
    expect.soft(normalizedPreferred(prefs.preferred, ids)).toBe(target)
    expect(await reports({ ...explicit, ...duplicate, ...plain })).toEqual(all)
    expect((await reports({ ...original, ...plain }))[1]).toEqual(chosen)
    const other = saved === 'DEFAULT' ? explicit : duplicate
    const [, remaining] = await reports({ ...plain, ...other })
    expect(remaining.id).not.toBe(chosen.id)
    expect(all[2].id).toMatch(/^env:[a-f0-9]+$/)
  })

  it('keeps noncanonical spellings distinct even before a canonical slug is present', async () => {
    const early = { 'CURSOR_API_KEY_TEAM-A': second }
    const late = { CURSOR_API_KEY_TEAM__A: numbered }
    const [a] = await reports(early)
    const [b] = await reports(late)
    expect(a.id).not.toBe(b.id)
    expect(await reports({ ...late, CURSOR_API_KEY_TEAM_A: first, ...early })).toMatchObject([
      { id: a.id, label: 'Team A', windows: [{ usedPct: 2 }] },
      { id: 'team-a', label: 'Team A 2', windows: [{ usedPct: 1 }] },
      { id: b.id, label: 'Team A 3', windows: [{ usedPct: 3 }] },
    ])
  })

  it('keeps the same report id across key rotation, read errors and refused requests', async () => {
    const env = { CURSOR_API_KEY_DEFAULT: second }
    const [single] = await reports(env)
    const [, rotated] = await reports({ CURSOR_API_KEY: first, CURSOR_API_KEY_DEFAULT: numbered })
    expect(rotated.id).toBe(single.id)
    const unread = await reports(env, { values: async () => new Map() })
    const refused = await reports(env, { fetch: async () => new Response(null, { status: 401 }) })
    const offline = await reports(env, { fetch: async () => { throw new Error('offline') } })
    expect(unread).toMatchObject([{ id: single.id, available: false, error: expect.stringContaining('could not be read') }])
    expect(refused).toMatchObject([{ id: single.id, available: false, error: expect.stringContaining('refused') }])
    expect(offline).toMatchObject([{ id: single.id, available: false, error: 'offline' }])
    const json = JSON.stringify([single, unread, refused, offline])
    expect(json).not.toContain(second)
    expect(json).not.toContain(getGrokBuildKeys({ env })[0].keyHash)
  })

  it('gives the plain key and a distinct DEFAULT key separate ids and labels', async () => {
    const env = { CURSOR_API_KEY_DEFAULT: second, CURSOR_API_KEY: first }
    expect(getGrokBuildKeys({ env })).toMatchObject([
      { id: 'default', label: 'Default' },
      { id: 'default-2', label: 'Default 2' },
    ])
    expect(await readGrokBuildKeyValues({ env })).toEqual(new Map([
      ['default', first],
      ['default-2', second],
    ]))
  })

  it('keeps the explicit DEFAULT_2 account on its ring when DEFAULT is added', async () => {
    const original = { CURSOR_API_KEY: first, CURSOR_API_KEY_DEFAULT_2: numbered }
    const before = getGrokBuildKeys({ env: original })
    const env = { ...original, CURSOR_API_KEY_DEFAULT: second }
    const keys = getGrokBuildKeys({ env })
    expect.soft(keys).toEqual([...before, expect.objectContaining({ id: 'default-3', label: 'Default 3' })])
    expect.soft(accountBadges(keys)).toEqual({ default: 'D', 'default-2': 'D2', 'default-3': 'D3' })
    expect(await readGrokBuildKeyValues({ env })).toEqual(new Map([
      ['default', first],
      ['default-2', numbered],
      ['default-3', second],
    ]))
  })

  function mockKeyStore(env: NodeJS.ProcessEnv) {
    const dir = mkdtempSync(join(tmpdir(), 'codeburn-grok-keys-'))
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
    let value: string | null = null
    const retrieveAsync = vi.fn(async () => value)
    const store: SecretStore = {
      store: secret => { value = secret },
      retrieve: () => value,
      retrieveAsync,
      delete: () => { value = null },
      method: () => 'keychain',
    }
    const opts = { env, metadataPath: join(dir, 'keys.json'), createStore: () => store, openStore: () => store }
    return { opts, store, retrieveAsync }
  }

  it('keeps a newly stored Default 2 off the discovered DEFAULT ring and recovers on refresh', async () => {
    const env = { CURSOR_API_KEY: first, CURSOR_API_KEY_DEFAULT: second, CURSOR_API_KEY_P2: priority }
    const { opts, retrieveAsync } = mockKeyStore(env)
    const keys = () => getGrokBuildKeys(opts)
    const duplicate = keys().find(key => key.id === 'default-2')!
    const fetch = vi.fn(quotaFetch)
    const raced = await reports(env, {
      keys,
      fetch,
      values: async () => {
        await saveGrokBuildKey('Default 2', numbered, opts)
        return readGrokBuildKeyValues(opts)
      },
    })
    const unaffected = [
      { id: 'p2', windows: [{ usedPct: 4 }] },
      { id: 'default', windows: [{ usedPct: 1 }] },
    ]
    expect(raced).toMatchObject([
      ...unaffected,
      { id: duplicate.reportId, label: 'Default 2', available: false, windows: [] },
    ])
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/exchange_user_api_key'))).toHaveLength(2)
    expect(JSON.stringify(raced)).not.toContain(numbered)
    expect(JSON.stringify(raced)).not.toContain(duplicate.keyHash)
    expect(await reports(env, { keys, values: () => readGrokBuildKeyValues(opts) })).toMatchObject([
      ...unaffected,
      { id: 'default-2', label: 'Default 2', windows: [{ usedPct: 3 }] },
      { id: duplicate.reportId, label: 'Default 3', windows: [{ usedPct: 2 }] },
    ])
    expect(retrieveAsync).toHaveBeenCalledTimes(2) // Save verification and one stored lookup.
  })

  it('refreshes a memoized value when another process rotates the same stored id', async () => {
    const { opts, store } = mockKeyStore({})
    const replacement = `${opts.metadataPath}.next`
    await saveGrokBuildKey('P1', second, { ...opts, metadataPath: replacement })
    await saveGrokBuildKey('P1', first, opts)
    const read = () => reports(opts.env, { keys: () => getGrokBuildKeys(opts), values: () => readGrokBuildKeyValues(opts) })
    expect(await read()).toMatchObject([{ id: 'p1', windows: [{ usedPct: 1 }] }])

    // Publish without invoking this process's save-time cache eviction.
    store.store(second)
    renameSync(replacement, opts.metadataPath)
    expect(await read()).toMatchObject([{ id: 'p1', windows: [{ usedPct: 2 }] }])
  })

  it('retries a store read that disagrees with the published metadata', async () => {
    const { opts, retrieveAsync } = mockKeyStore({})
    await saveGrokBuildKey('P2', second, opts)
    retrieveAsync.mockResolvedValueOnce(numbered)
    expect(await readGrokBuildKeyValues(opts)).toEqual(new Map())
    expect(await readGrokBuildKeyValues(opts)).toEqual(new Map([['p2', second]]))
  })

  it('only shadows a stored Default 2 when the environment explicitly names it', async () => {
    const env = { CURSOR_API_KEY: first, CURSOR_API_KEY_DEFAULT: second }
    const { opts, retrieveAsync } = mockKeyStore(env)
    const saved = await saveGrokBuildKey('Default 2', numbered, opts)
    expect.soft(saved.shadowedByEnv).toBeUndefined()
    const keys = getGrokBuildKeys(opts)
    expect.soft(keys).toMatchObject([
      { id: 'default', label: 'Default', source: 'env' },
      { id: 'default-2', label: 'Default 2', source: 'store' },
      { id: 'default-3', label: 'Default 3', source: 'env' },
    ])
    expect.soft(accountBadges(keys)).toEqual({ default: 'D', 'default-2': 'D2', 'default-3': 'D3' })
    expect(retrieveAsync).toHaveBeenCalledTimes(1) // Save verification only.
    expect.soft(await readGrokBuildKeyValues(opts)).toEqual(new Map([
      ['default', first],
      ['default-2', numbered],
      ['default-3', second],
    ]))
    expect(retrieveAsync).toHaveBeenCalledTimes(2)

    const override = 'crsr_test_grok_build_override'
    const explicit = { ...opts, env: { ...env, CURSOR_API_KEY_DEFAULT_2: override } }
    expect((await saveGrokBuildKey('Default 2', numbered, explicit)).shadowedByEnv).toBe(true)
    expect(getGrokBuildKeys(explicit)[1]).toMatchObject({ id: 'default-2', source: 'env' })
    expect((await readGrokBuildKeyValues(explicit)).get('default-2')).toBe(override)
    expect(retrieveAsync).toHaveBeenCalledTimes(3) // No lookup for the shadowed key.
  })

  it('does not reserve a numbered alias discarded as an exact duplicate', async () => {
    const env = { CURSOR_API_KEY: first, CURSOR_API_KEY_DEFAULT: second, CURSOR_API_KEY_DEFAULT_2: second }
    expect(await readGrokBuildKeyValues({ env })).toEqual(new Map([['default', first], ['default-2', second]]))
  })

  it('deduplicates values before assigning ids and skips an occupied -2 suffix', async () => {
    const env = {
      CURSOR_API_KEY_TEAM__A: second,
      CURSOR_API_KEY_TEAM_A_2: numbered,
      CURSOR_API_KEY_TEAM_A: first,
      CURSOR_API_KEY: first,
    }
    const values = await readGrokBuildKeyValues({ env })
    expect(values).toEqual(new Map([
      ['team-a', first],
      ['team-a-2', numbered],
      ['team-a-3', second],
    ]))
    const keys = getGrokBuildKeys({ env })
    expect(keys).toMatchObject([
      { id: 'team-a', label: 'Team A' },
      { id: 'team-a-2', label: 'Team A 2' },
      { id: 'team-a-3', label: 'Team A 3' },
    ])
    expect(accountBadges(keys)).toEqual({ 'team-a': 'T', 'team-a-2': 'T2', 'team-a-3': 'T3' })
  })
})

describe('Grok Build usage decode', () => {
  it('prefers spend against the limit over totalPercentUsed', () => {
    expect(grokBuildUsedPct({
      limit: 40000,
      remaining: 11154,
      totalSpend: 28846,
      totalPercentUsed: 11.5,
    })).toBeCloseTo(72.115, 2)
  })

  it.each([
    { planUsage: { autoPercentUsed: 0.5 }, expected: 0.5 },
    { planUsage: { apiPercentUsed: 1 }, expected: 1 },
    { planUsage: { totalPercentUsed: '0.5' }, expected: 0.5 },
    { planUsage: { autoPercentUsed: 0.5, apiPercentUsed: 2, totalPercentUsed: 80 }, expected: 2 },
    { planUsage: { autoPercentUsed: -1, totalPercentUsed: 105 }, expected: 100 },
    { planUsage: { limit: 200, totalSpend: 1, apiPercentUsed: 80 }, expected: 0.5 },
  ])('decodes $planUsage as $expected% used', ({ planUsage, expected }) => {
    expect(decodeGrokBuildUsage({ planUsage })?.window.usedPct).toBe(expected)
  })

  it('reads a weekly window from both billing cycle boundaries', () => {
    const decoded = decodeGrokBuildUsage({
      billingCycleStart: NOW,
      billingCycleEnd: NOW + 7 * DAY,
      planUsage: { limit: 1000, remaining: 890, totalPercentUsed: 11 },
    })
    expect(decoded?.window).toEqual({
      label: 'Weekly',
      usedPct: 11,
      resetsAt: new Date(NOW + 7 * DAY).toISOString(),
    })
  })

  it('keeps the monthly Windows projection with seven days left in a 30-day cycle', () => {
    const end = NOW + 7 * DAY
    const { window } = decodeGrokBuildUsage({
      billingCycleStart: String((end - 30 * DAY) / 1000),
      billingCycleEnd: String(end / 1000),
      planUsage: { limit: 100, remaining: 54 },
    })!
    expect(window).toEqual({ label: 'Monthly', usedPct: 46, resetsAt: new Date(end).toISOString() })
    const projection = projectQuotaWindow(window.label, window.usedPct, window.resetsAt, new Date(NOW))
    expect(projection?.percent).toBeCloseTo(60)
  })

  it.each([
    { start: undefined, daysLeft: 7 },
    { start: 'invalid', daysLeft: 30 },
    { start: NOW + 8 * DAY, daysLeft: 7 },
    { start: NOW - 7 * DAY, daysLeft: 7 },
  ])('keeps usage and reset without guessing a period from $daysLeft days left (start $start)', ({ start, daysLeft }) => {
    const end = NOW + daysLeft * DAY
    const { window } = decodeGrokBuildUsage({
      billingCycleStart: start,
      billingCycleEnd: end,
      planUsage: { limit: 100, remaining: 78 },
    })!
    expect(window).toEqual({ label: 'Usage', usedPct: 22, resetsAt: new Date(end).toISOString() })
    expect(projectQuotaWindow(window.label, window.usedPct, window.resetsAt, new Date(NOW))).toBeNull()
  })

  it('accepts ISO billing dates for a short calendar month', () => {
    const decoded = decodeGrokBuildUsage({
      billingCycleStart: '2027-02-01T00:00:00Z',
      billingCycleEnd: '2027-03-01T00:00:00Z',
      planUsage: { totalPercentUsed: 15 },
    })
    expect(decoded?.window).toEqual({ label: 'Monthly', usedPct: 15, resetsAt: '2027-03-01T00:00:00.000Z' })
  })

  it('keeps the reading without a projection or reset when the end is invalid', () => {
    const decoded = decodeGrokBuildUsage({
      billingCycleStart: NOW, billingCycleEnd: 'invalid',
      planUsage: { totalPercentUsed: 15 },
    })
    expect(decoded?.window).toEqual({ label: 'Usage', usedPct: 15 })
  })
})

describe('quota payload', () => {
  it.each([
    { available: true, windows: [{ label: 'Weekly', usedPct: 22 }], error: undefined },
    { available: false, windows: [], error: 'Grok Build refused this API key.' },
  ])('shows the CLI limit alongside a Grok key with available=$available', async key => {
    const report = await collectQuota({
      provider: 'grok',
      readers: [{
        id: 'grok', name: 'Grok Build CLI',
        read: async () => ({
          provider: 'grok', connection: 'connected', planLabel: 'SuperGrok',
          primary: { label: 'Monthly', percent: 0.37, resetsAt: null },
          details: [], footerLines: [],
        }),
      }],
      grokBuildAccounts: async () => [{ id: 'p1', label: 'P1', ...key }],
    })
    const table = renderQuotaTable(report)
    expect(table).toMatch(/Grok Build CLI \(SuperGrok\).*Monthly.*37%/)
    expect(table).toContain('Grok P1')
    expect(table).toContain(key.error ?? '22%')
  })

  it.each([
    { start: NOW, label: 'Weekly' },
    { start: NOW - 24 * DAY, label: 'Monthly' },
  ])('prints a separate row per key for Weekly and $label limits', async ({ start, label }) => {
    const weekly = decodeGrokBuildUsage({
      billingCycleStart: NOW - 6 * DAY, billingCycleEnd: NOW + DAY,
      planUsage: { totalPercentUsed: 22 },
    })!
    const second = decodeGrokBuildUsage({
      billingCycleStart: start, billingCycleEnd: NOW + 7 * DAY,
      planUsage: { totalPercentUsed: 11 },
    })!
    const report = await collectQuota({
      provider: 'grok-build',
      readers: [{ id: 'grok', name: 'Grok Build CLI', read: async () => { throw new Error('unexpected CLI read') } }],
      grokBuildAccounts: async () => [
        { id: 'p1', label: 'P1', available: true, windows: [weekly.window] },
        { id: 'p2', label: 'P2', available: true, windows: [second.window] },
      ],
    })
    expect(report.providers).toEqual([])
    expect(report.grokBuildAccounts).toHaveLength(2)
    const keysOnly = renderQuotaTable(report)
    expect(keysOnly).toMatch(/Grok P1.*Weekly.*22%/)
    expect(keysOnly).toMatch(new RegExp(`Grok P2.*${label}.*11%`))
    expect(keysOnly).not.toContain('Grok Build CLI')
    expect(keysOnly).not.toContain('Not connected')
    const table = renderQuotaTable({
      providers: [{ id: 'grok', name: 'Grok', available: true, windows: [] }],
      grokBuildAccounts: report.grokBuildAccounts,
    })
    expect(table).toContain('Grok P1')
    expect(table).toContain('Grok P2')
    expect(table).toContain('22%')
    expect(table).toContain('11%')
  })
})
