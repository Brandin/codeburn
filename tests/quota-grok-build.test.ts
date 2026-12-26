import { describe, expect, it } from 'vitest'

import { collectQuota, renderQuotaTable } from '../src/quota/index.js'
import { decodeGrokBuildUsage, grokBuildUsedPct } from '../src/quota/grok-build.js'
import {
  getGrokBuildKeys,
  grokBuildKeyId,
  grokBuildLabelProblem,
  readGrokBuildKeyValues,
} from '../src/providers/grok-build-keys.js'
import { projectQuotaWindow } from '../windows/src/lib/plan'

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

  it('deduplicates values before assigning ids and skips an occupied -2 suffix', async () => {
    const numbered = 'crsr_test_grok_build_numbered'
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
    expect(getGrokBuildKeys({ env })).toMatchObject([
      { id: 'team-a', label: 'Team A' },
      { id: 'team-a-2', label: 'Team A 2' },
      { id: 'team-a-3', label: 'Team A 3' },
    ])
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
