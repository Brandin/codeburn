import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { accountBadges, issueLines, issuesForSelection, issuesForTab } from '../windows/src/lib/accounts'
import { sameSelection, selectionKey, type Selection } from '../windows/src/lib/cache'
import { USD } from '../windows/src/lib/currency'
import { ringToday, type Glance } from '../windows/src/lib/glance'
import type { MenubarPayload, ProviderAccountRow, ProviderDetail, ProviderIssue } from '../windows/src/lib/payload'
import { EMPTY_QUOTA, type QuotaState } from '../windows/src/lib/quota'
import { planTarget } from '../windows/src/components/PlanInsight'
import { providerLabel, providerTabs, tabAccessibleName, tabFor, tabKey } from '../windows/src/components/AgentTabStrip'

function row(id: string, label: string, cost: number): ProviderAccountRow {
  return {
    id, label, cost, calls: 1, inputTokens: 10, outputTokens: 5,
    cacheReadTokens: 0, cacheWriteTokens: 0, sessions: 1,
  }
}

function payload(details: ProviderDetail[]): MenubarPayload {
  return { current: { cost: 0, providers: {}, providerDetails: details } } as unknown as MenubarPayload
}

const denied: ProviderIssue = {
  accountId: 'business',
  label: 'Business',
  kind: 'accessDenied',
  message: 'Needs an organization Admin key (sk-admin-…) with Usage API: Read',
}

describe('account letter badges', () => {
  it('takes the first letter of each label, uppercased', () => {
    expect(accountBadges([{ id: 'personal', label: 'Personal' }, { id: 'business', label: 'Business' }]))
      .toEqual({ personal: 'P', business: 'B' })
  })

  it('keeps Personal as P and preserves the number for Personal 2', () => {
    expect(accountBadges([
      { id: 'personal', label: 'Personal' },
      { id: 'api', label: 'Api' },
      { id: 'business', label: 'Business' },
      { id: 'personal-2', label: 'Personal 2' },
    ])).toEqual({ personal: 'P', api: 'A', business: 'B', 'personal-2': 'P2' })
  })

  it('gives two accounts that share a first letter their first two', () => {
    expect(accountBadges([
      { id: 'business', label: 'Business' },
      { id: 'berlin', label: 'berlin' },
      { id: 'personal', label: 'Personal' },
    ])).toEqual({ business: 'BU', berlin: 'BE', personal: 'P' })
  })

  it('skips punctuation and falls back to the id when the label has no letters', () => {
    expect(accountBadges([{ id: 'org-2', label: '  #ops' }, { id: 'zeta', label: '' }]))
      .toEqual({ 'org-2': 'O', zeta: 'Z' })
  })
})

describe('issues on tabs', () => {
  it('keeps a key whose read failed on the first account tab when it has no tab of its own', () => {
    const orphan: ProviderIssue = { ...denied, accountId: 'research', label: 'Research' }
    expect(issuesForTab([denied, orphan], 'personal', ['personal', 'business'])).toEqual([orphan])
    expect(issuesForTab([denied, orphan], 'business', ['personal', 'business'])).toEqual([denied])
    expect(issuesForTab([denied, orphan], null, [])).toEqual([denied, orphan])
    expect(issuesForTab(undefined, null, [])).toEqual([])
  })

  it('names every key on a provider tab, and on an account tab every key but its own', () => {
    const orphan: ProviderIssue = { ...denied, accountId: 'side-project', label: 'Side Project' }
    expect(issueLines([denied], null)).toEqual([`Business: ${denied.message}`])
    expect(issueLines([denied], 'business')).toEqual([denied.message])
    // A key that failed outright rides on the first account tab; it must never read as
    // that tab's own healthy key.
    expect(issueLines([orphan], 'personal')).toEqual([`Side Project: ${denied.message}`])
    expect(issueLines([denied, orphan], 'business')).toEqual([denied.message, `Side Project: ${denied.message}`])
  })
})

describe('issues on the hero', () => {
  const orphan: ProviderIssue = { ...denied, accountId: 'side-project', label: 'Side Project' }
  const tabIds = ['personal', 'limited-org']

  // The captured case: two healthy keys with tabs, a third refused outright. An account
  // payload is scoped by `--account`, so the CLI filtered the orphan out and, with nothing
  // left, omitted `issues`; App passes that loaded row's list as [].
  it('shows a healthy key nothing once its own payload has loaded without issues', () => {
    expect(issuesForSelection([], [orphan], 'limited-org', tabIds)).toEqual([])
  })

  it('keeps a key with no tab on the first account tab only, as the strip does', () => {
    expect(issuesForSelection([], [orphan], 'personal', tabIds)).toEqual([orphan])
    expect(issueLines(issuesForSelection([], [orphan], 'personal', tabIds), 'personal'))
      .toEqual([`Side Project: ${denied.message}`])
  })

  it('borrows only the selected key\'s own issues from today while its payload loads', () => {
    const limited: ProviderIssue = { ...denied, accountId: 'limited-org', label: 'Limited Org', kind: 'unreachable', message: 'OpenAI did not answer' }
    expect(issuesForSelection(undefined, [orphan, limited], 'limited-org', tabIds)).toEqual([limited])
    expect(issuesForSelection(undefined, [orphan, limited], 'personal', tabIds)).toEqual([orphan])
    // Another key that has a tab but failed this run stays on its own tab.
    const personalDown: ProviderIssue = { ...limited, accountId: 'personal', label: 'Personal' }
    expect(issuesForSelection(undefined, [personalDown], 'limited-org', tabIds)).toEqual([])
  })

  it('trusts a loaded provider payload over today\'s row, and today\'s while it loads', () => {
    expect(issuesForSelection([], [orphan], null, [])).toEqual([])
    expect(issuesForSelection([denied], [orphan], null, [])).toEqual([denied])
    expect(issuesForSelection(undefined, [orphan], null, [])).toEqual([orphan])
    expect(issuesForSelection(undefined, undefined, 'personal', tabIds)).toEqual([])
  })
})

describe('tab names for assistive tech', () => {
  it('reads an account tab by its label and cost, and a refused key as needing attention', () => {
    const tabs = providerTabs(payload([
      { id: 'codex', label: 'Codex', cost: 4, accounts: [row('personal', 'Personal', 3), row('business', 'Business', 1)] },
      { id: 'claude', label: 'Claude', cost: 2 },
      { id: 'openai-platform', label: 'OpenAI Platform', cost: 0, excludedFromTotal: true, issues: [denied] },
    ]))
    expect(tabAccessibleName(tabFor(tabs, 'codex', 'personal')!, USD)).toBe('Codex · Personal, $3.00')
    expect(tabAccessibleName(tabFor(tabs, 'openai-platform', null)!, USD)).toBe('OpenAI Platform, needs attention')
    // A plain tab's face is its label and cost already.
    expect(tabAccessibleName(tabFor(tabs, 'claude', null)!, USD)).toBeUndefined()
  })
})

describe('Dock ring today', () => {
  const day = (cost: number) => ({ cost, calls: 1, sessions: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const allProviders = day(42)

  it('never draws every provider\'s total on a login\'s ring when today has no split', () => {
    const glance: Glance = { liveSessions: null, today: allProviders, providerAccounts: null }
    expect(ringToday(glance, { providerId: 'codex', accountId: 'personal' })).toBeNull()
    expect(ringToday(glance, { providerId: 'codex', accountId: 'business' })).toBeNull()
    // A ring for the provider as a whole still shows the glance's day, as it always has.
    expect(ringToday(glance, { providerId: 'codex' })).toEqual(allProviders)
  })

  it('draws each login its own share once today splits', () => {
    const glance: Glance = {
      liveSessions: null,
      today: allProviders,
      providerAccounts: { codex: [row('personal', 'Personal', 3), row('business', 'Business', 9)] },
    }
    expect(ringToday(glance, { providerId: 'codex', accountId: 'business' })?.cost).toBe(9)
    expect(ringToday(glance, { providerId: 'codex', accountId: 'personal' })?.cost).toBe(3)
  })

  it('draws a Claude profile its own day when it has one', () => {
    const glance: Glance = { liveSessions: null, today: allProviders }
    expect(ringToday(glance, { providerId: 'claude', profileToday: day(5) })?.cost).toBe(5)
    expect(ringToday(glance, { providerId: 'claude', profileToday: undefined })).toEqual(allProviders)
  })
})

describe('provider tabs', () => {
  const details: ProviderDetail[] = [
    { id: 'claude', label: 'Claude', cost: 4 },
    // The rows sum to the row in real payloads; here they do not, so the test can tell
    // which of the two the All chip was summed from.
    { id: 'codex', label: 'Codex', cost: 5, accounts: [row('personal', 'Personal', 3), row('business', 'Business', 1)] },
    { id: 'openai-platform', label: 'OpenAI Platform', cost: 0, excludedFromTotal: true, issues: [denied] },
  ]

  it('replaces a split provider with one badged tab per account, in the CLI order', () => {
    const tabs = providerTabs(payload(details))
    expect(tabs.map(tabKey)).toEqual(['all', 'codex#personal', 'codex#business', 'claude', 'openai-platform'])
    const personal = tabFor(tabs, 'codex', 'personal')!
    expect(personal).toMatchObject({ label: 'Codex · Personal', accountLabel: 'Personal', providerLabel: 'Codex', badge: 'P', cost: 3 })
    expect(tabFor(tabs, 'codex', 'business')?.badge).toBe('B')
    expect(tabFor(tabs, 'codex', null)).toBeNull()
  })

  it('keeps the All chip on the headline rows, never the account tabs', () => {
    const all = providerTabs(payload(details))[0]
    expect(all.cost).toBe(9)
  })

  it('gives a key that could not be read a tab that carries why', () => {
    const tab = tabFor(providerTabs(payload(details)), 'openai-platform', null)!
    expect(tab.issues).toEqual([denied])
    expect(tab.cost).toBe(0)
  })

  it('leaves a provider with one account as one plain tab', () => {
    const tabs = providerTabs(payload([{ id: 'codex', label: 'Codex', cost: 2, accounts: [row('personal', 'Personal', 2)] }]))
    expect(tabs.map(tabKey)).toEqual(['all', 'codex'])
  })

  it('labels a selection by its account tab, or by the provider once the split is gone', () => {
    const tabs = providerTabs(payload(details))
    expect(providerLabel(tabs, 'codex', 'business')).toBe('Codex · Business')
    expect(providerLabel(tabs, 'codex', null)).toBe('Codex')
    expect(providerLabel(tabs, 'claude')).toBe('Claude')
  })
})

describe('Plan selection', () => {
  it('shows only the selected login and keeps an unknown login separate from the provider plan', () => {
    const quota: QuotaState = {
      ...EMPTY_QUOTA,
      providers: [{ id: 'codex', name: 'Codex', available: true, windows: [] }],
      codexAccounts: [
        { id: 'personal', label: 'Personal', available: true, windows: [{ label: 'Weekly', usedPct: 10 }] },
        { id: 'business', label: 'Business', available: true, windows: [{ label: 'Weekly', usedPct: 90 }] },
      ],
    }
    expect(planTarget(quota, 'codex', 'personal')).toMatchObject([{ windows: [{ usedPct: 10 }] }])
    expect(planTarget(quota, 'codex', 'other')).toBeNull()
  })

  it('keeps the app and CLI plans together on the Grok Build tab', () => {
    const quota: QuotaState = {
      ...EMPTY_QUOTA,
      providers: [
        { id: 'cursor', name: 'App', available: true, windows: [{ label: 'Monthly', usedPct: 20 }] },
        { id: 'grok', name: 'CLI', available: true, windows: [{ label: 'Monthly', usedPct: 90 }] },
      ],
    }
    expect(planTarget(quota, 'grok')).toMatchObject([{ id: 'cursor' }, { id: 'grok' }])
  })
})

describe('payload cache keys', () => {
  const base: Selection = { period: 'today', provider: 'codex', days: [], scope: 'local', claudeConfigSourceId: null, account: null }

  it('tells one account of a provider from the provider as a whole', () => {
    const business = { ...base, account: 'business' }
    expect(selectionKey(base)).not.toBe(selectionKey(business))
    expect(sameSelection(business, { ...base, account: 'personal' })).toBe(false)
    expect(sameSelection(business, { ...business })).toBe(true)
  })
})
