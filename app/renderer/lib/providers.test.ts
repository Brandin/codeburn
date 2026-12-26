import { afterEach, describe, expect, it } from 'vitest'

import { setCurrentLocale } from '../i18n'
import { accountHint, accountLabel, detectedProviders, providerAccountSplit, providerIssues } from './providers'
import type { MenubarPayload, ProviderAccountRow } from './types'

function payload(providerDetails?: MenubarPayload['current']['providerDetails'], providers: Record<string, number> = {}): MenubarPayload['current'] {
  return { providers, providerDetails } as MenubarPayload['current']
}

describe('detectedProviders', () => {
  it('keeps providers that are installed but idle in the period, marked idle and last', () => {
    const entries = detectedProviders(payload([
      { id: 'claude', label: 'Claude', cost: 10, hasUsage: true },
      { id: 'warp', label: 'Warp', cost: 0, hasUsage: false },
      { id: 'codex', label: 'Codex', cost: 0, hasUsage: true },
      { id: 'antigravity', label: 'Antigravity', cost: 0, hasUsage: false },
    ]))
    expect(entries.map(entry => entry.id)).toEqual(['claude', 'codex', 'antigravity', 'warp'])
    expect(entries.map(entry => entry.idle)).toEqual([false, false, true, true])
  })

  it('treats a CLI that omits hasUsage as all-active', () => {
    const entries = detectedProviders(payload([
      { id: 'claude', label: 'Claude', cost: 0 },
      { id: 'codex', label: 'Codex', cost: 5 },
    ]))
    expect(entries.map(entry => entry.id)).toEqual(['codex', 'claude'])
    expect(entries.every(entry => !entry.idle)).toBe(true)
  })

  it('drops a detail entry whose id cannot round-trip as --provider', () => {
    // Same rule as the fallback below: the main process rejects anything that
    // is not a bare lowercase id, so offering it as a filter or an export
    // target is offering a button that is guaranteed to error.
    const entries = detectedProviders(payload([
      { id: 'claude', label: 'Claude', cost: 10, hasUsage: true },
      { id: 'Cursor Agent', label: 'Cursor Agent', cost: 9, hasUsage: true },
      { id: 'kilo-code', label: 'KiloCode', cost: 8, hasUsage: true },
    ]))
    expect(entries.map(entry => entry.id)).toEqual(['claude', 'kilo-code'])
  })

  it('falls back to the providers map, dropping keys that cannot round-trip as --provider', () => {
    const entries = detectedProviders(payload(undefined, { claude: 4, 'grok build': 2, gemini: 0 }))
    expect(entries).toEqual([{ id: 'claude', label: 'Claude', cost: 4, idle: false }])
  })

  it('has nothing to show without a payload', () => {
    expect(detectedProviders(undefined)).toEqual([])
  })

  it('carries the account split only when it names two or more rows', () => {
    const entries = detectedProviders(payload([
      { id: 'codex', label: 'Codex', cost: 9, accounts: [account('personal', 'Personal', 6), account('business', 'Business', 3)] },
      { id: 'openai-platform', label: 'OpenAI Platform', cost: 2, excludedFromTotal: true, accounts: [account('default', 'Default', 2)] },
      { id: 'claude', label: 'Claude', cost: 1 },
    ]))
    expect(entries.map(entry => [entry.id, entry.accounts?.map(row => row.id)])).toEqual([
      ['codex', ['personal', 'business']],
      ['openai-platform', undefined],
      ['claude', undefined],
    ])
    expect(entries[1]).not.toHaveProperty('accounts')
  })
})

function account(id: string, label: string, cost: number): ProviderAccountRow {
  return { id, label, cost, calls: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, sessions: 1 }
}

describe('provider accounts', () => {
  afterEach(() => setCurrentLocale('en'))

  it('splits nothing for a missing, malformed or single-row list', () => {
    expect(providerAccountSplit(undefined)).toBeUndefined()
    expect(providerAccountSplit({})).toBeUndefined()
    expect(providerAccountSplit({ accounts: 'personal' as unknown as ProviderAccountRow[] })).toBeUndefined()
    expect(providerAccountSplit({ accounts: [account('personal', 'Personal', 1)] })).toBeUndefined()
    const rows = [account('personal', 'Personal', 1), account('business', 'Business', 1)]
    expect(providerAccountSplit({ accounts: rows })).toBe(rows)
  })

  it('translates the catch-all buckets and shows a login label as sent', () => {
    setCurrentLocale('fr')
    expect(accountLabel({ id: 'unattributed', label: 'Unattributed' })).toBe('Non attribué')
    expect(accountLabel({ id: 'other', label: 'Other' })).toBe('Autre')
    expect(accountLabel({ id: 'business', label: 'Business' })).toBe('Business')
  })

  it('explains the catch-all buckets only', () => {
    expect(accountHint({ id: 'unattributed' })).toMatch(/before CodeBurn tracked accounts/)
    expect(accountHint({ id: 'other' })).toMatch(/could not match/)
    expect(accountHint({ id: 'personal' })).toBeUndefined()
  })
})

describe('provider issues', () => {
  const issue = { accountId: 'project', label: 'Project', kind: 'accessDenied' as const, message: 'Needs an organization Admin key (sk-admin-…) with Usage API: Read' }

  it('carries the keys a provider could not read, and nothing when there are none', () => {
    const entries = detectedProviders(payload([
      { id: 'openai-platform', label: 'OpenAI Platform', cost: 0, excludedFromTotal: true, issues: [issue] },
      { id: 'claude', label: 'Claude', cost: 1, issues: [] },
    ]))
    expect(entries.find(entry => entry.id === 'openai-platform')?.issues).toEqual([issue])
    expect(entries.find(entry => entry.id === 'claude')).not.toHaveProperty('issues')
  })

  it('drops malformed rows', () => {
    expect(providerIssues(undefined)).toBeUndefined()
    expect(providerIssues({ issues: 'denied' as unknown as never })).toBeUndefined()
    expect(providerIssues({ issues: [{ ...issue, message: '' }, null as unknown as typeof issue] })).toBeUndefined()
    expect(providerIssues({ issues: [issue] })).toEqual([issue])
  })
})
