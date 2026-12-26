import { describe, expect, it } from 'vitest'

import { collectQuota, renderQuotaTable } from '../src/quota/index.js'
import { decodeGrokBuildUsage, grokBuildUsedPct } from '../src/quota/grok-build.js'
import { grokBuildKeyId, grokBuildLabelProblem } from '../src/providers/grok-build-keys.js'
const NOW = Date.parse('2026-12-24T12:00:00.000Z')

describe('Grok Build key labels', () => {
  it('accepts P1 and P2 and rejects an empty label', () => {
    expect(grokBuildLabelProblem('P1')).toBeNull()
    expect(grokBuildKeyId('P1')).toBe('p1')
    expect(grokBuildKeyId('P2')).toBe('p2')
    expect(grokBuildLabelProblem('')).not.toBeNull()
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

  it('reads a weekly window from the billing cycle end', () => {
    const decoded = decodeGrokBuildUsage({
      billingCycleEnd: NOW + 7 * 86_400_000,
      planUsage: { limit: 1000, remaining: 890, totalPercentUsed: 11 },
    }, NOW)
    expect(decoded?.window).toEqual({
      label: 'Weekly',
      usedPct: 11,
      resetsAt: new Date(NOW + 7 * 86_400_000).toISOString(),
    })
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

  it('carries one Grok Build account per key and prints each in the table', async () => {
    const report = await collectQuota({
      provider: 'grok-build',
      readers: [{ id: 'grok', name: 'Grok Build CLI', read: async () => { throw new Error('unexpected CLI read') } }],
      grokBuildAccounts: async () => [
        { id: 'p1', label: 'P1', available: true, windows: [{ label: 'Weekly', usedPct: 22 }] },
        { id: 'p2', label: 'P2', available: true, windows: [{ label: 'Weekly', usedPct: 11 }] },
      ],
    })
    expect(report.providers).toEqual([])
    expect(report.grokBuildAccounts).toHaveLength(2)
    const keysOnly = renderQuotaTable(report)
    expect(keysOnly).toContain('Grok P1')
    expect(keysOnly).toContain('Grok P2')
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
