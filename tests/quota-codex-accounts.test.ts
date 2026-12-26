import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import { discoverCodexAccountHomes, type CodexAccountHome } from '../src/codex-accounts.js'
import { collectQuota, renderQuotaTable } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'

const personal: QuotaProvider = {
  provider: 'codex', connection: 'connected', planLabel: 'Plus', footerLines: [],
  primary: { label: 'Weekly', percent: 0.4, resetsAt: '2026-07-19T12:00:00.000Z' },
  details: [
    { label: '5-hour', percent: 0.2, resetsAt: null },
    { label: 'Weekly', percent: 0.4, resetsAt: '2026-07-19T12:00:00.000Z' },
  ],
}

const business: QuotaProvider = {
  provider: 'codex', connection: 'connected', planLabel: 'Business', footerLines: [],
  primary: { label: 'Monthly usage limit · 30 / 100 credits', percent: 0.3, resetsAt: '2026-08-01T00:00:00.000Z' },
  details: [
    { label: 'Monthly usage limit · 30 / 100 credits', percent: 0.3, resetsAt: '2026-08-01T00:00:00.000Z' },
  ],
}

const homes: CodexAccountHome[] = [
  { id: 'personal', label: 'Personal', path: '/home/ada/.codex', authPath: '/home/ada/.codex/auth.json', primary: true },
  { id: 'business', label: 'Business', path: '/home/ada/.codex_business', authPath: '/home/ada/.codex_business/auth.json', primary: false },
]

function discover(workspaces: Record<string, string>) {
  const homeDir = mkdtempSync(join(tmpdir(), 'codeburn-quota-homes-'))
  onTestFinished(() => rmSync(homeDir, { recursive: true, force: true }))
  for (const [dir, accountId] of Object.entries(workspaces)) {
    mkdirSync(join(homeDir, dir))
    writeFileSync(join(homeDir, dir, 'auth.json'), JSON.stringify({ tokens: { account_id: accountId } }))
  }
  return () => discoverCodexAccountHomes({ homeDir, codexHome: null, configHomes: [] })
}

describe('collectQuota codex accounts', () => {
  it('reads only the pinned homes and reuses the default workspace even when it sorts last', async () => {
    const reads: string[] = []
    const report = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: async () => { reads.push('.codex'); return personal } }],
      codexAccountHomes: discover({ '.codex': 'one', '.codex_personal': 'one', '.codex_business': 'two' }),
      codexAccountReader: async home => {
        reads.push(home.id)
        return home.id === 'personal' ? personal : business
      },
    })

    expect(reads.sort()).toEqual(['business', 'personal'])
    expect(report.codexAccounts).toMatchObject([
      { id: 'business', label: 'Business', path: expect.stringContaining('.codex_business'), plan: 'Business' },
      { id: 'personal', label: 'Personal', path: expect.stringContaining('.codex_personal'), plan: 'Plus' },
    ])
    expect(report.providers).toMatchObject([
      { id: 'codex', name: 'Codex', plan: 'Plus', windows: report.codexAccounts![1]!.windows },
    ])
    expect(JSON.stringify(report)).not.toMatch(/matchesPrimary|accountId|authPath/)
  })

  it('reads a single pinned duplicate once without adding an accounts list', async () => {
    const readDefault = vi.fn(async () => personal)
    const readAccount = vi.fn(async (_home: CodexAccountHome) => business)
    const report = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: readDefault }],
      codexAccountHomes: discover({ '.codex': 'team', '.codex_business': 'team' }),
      codexAccountReader: readAccount,
    })
    expect(readDefault).not.toHaveBeenCalled()
    expect(readAccount.mock.calls.map(([home]) => home.id)).toEqual(['business'])
    expect(report.providers).toMatchObject([{ id: 'codex', plan: 'Business' }])
    expect(report.codexAccounts).toBeUndefined()
  })

  it('keeps a failed default workspace on both rows without retrying or borrowing a healthy login', async () => {
    const readDefault = vi.fn(async () => business)
    const failed: QuotaProvider = {
      provider: 'codex', connection: 'terminalFailure', planLabel: null, primary: null,
      details: [], footerLines: ['Login expired.'], loginExpired: true,
    }
    const report = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: readDefault }],
      codexAccountHomes: discover({ '.codex': 'two', '.codex_personal': 'one', '.codex_business': 'two' }),
      codexAccountReader: async home => home.id === 'business' ? failed : personal,
    })
    expect(readDefault).not.toHaveBeenCalled()
    expect(report.providers).toMatchObject([
      { id: 'codex', available: false, state: 'loginExpired', status: 'loginExpired', error: 'Login expired.' },
    ])
    expect(report.codexAccounts).toMatchObject([
      { id: 'business', available: false, windows: [], error: 'Login expired.' },
      { id: 'personal', available: true, plan: 'Plus' },
    ])
  })

  it('starts the other home while the pinned default is pending and shares its timeout with the provider', async () => {
    const events: string[] = []
    const report = await collectQuota({
      provider: 'codex',
      timeoutMs: 10,
      readers: [{ id: 'codex', name: 'Codex', read: async () => { throw new Error('duplicate read') } }],
      codexAccountHomes: discover({ '.codex': 'two', '.codex_business': 'two', '.codex_personal': 'one' }),
      codexAccountReader: async (home, signal) => {
        events.push(home.id)
        if (home.id === 'personal') return personal
        signal.addEventListener('abort', () => events.push('timeout'))
        return new Promise<QuotaProvider>(() => {})
      },
    })
    expect(events).toEqual(['business', 'personal', 'timeout'])
    expect(report.providers).toMatchObject([{ id: 'codex', state: 'unavailable', error: 'Timed out.' }])
    expect(report.codexAccounts).toMatchObject([
      { id: 'business', available: false, error: 'Timed out.' },
      { id: 'personal', available: true, plan: 'Plus' },
    ])
  })

  it('keeps the default reader when neither pinned workspace is known to match it', async () => {
    const readDefault = vi.fn(async (): Promise<QuotaProvider> => ({
      provider: 'codex', connection: 'disconnected', planLabel: null, primary: null, details: [], footerLines: [],
    }))
    const report = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: readDefault }],
      codexAccountHomes: discover({ '.codex_personal': 'one', '.codex_business': 'two' }),
      codexAccountReader: async home => home.id === 'personal' ? personal : business,
    })
    expect(readDefault).toHaveBeenCalledTimes(1)
    expect(report.providers).toMatchObject([{ id: 'codex', state: 'noLogin' }])
    expect(report.codexAccounts?.map(row => row.plan)).toEqual(['Business', 'Plus'])
  })

  it('keeps the ~/.codex row and reports the other login without reading it twice', async () => {
    const readDefault = vi.fn(async () => personal)
    const readAccount = vi.fn(async (_home: CodexAccountHome) => business)
    const report = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: readDefault }],
      codexAccountHomes: async () => homes,
      codexAccountReader: readAccount,
    })

    expect(readDefault).toHaveBeenCalledTimes(1)
    expect(readAccount).toHaveBeenCalledTimes(1)
    expect(readAccount.mock.calls[0]?.[0]).toMatchObject({ id: 'business' })
    expect(report.providers.map(row => ({ id: row.id, plan: row.plan }))).toEqual([{ id: 'codex', plan: 'Plus' }])
    expect(report.codexAccounts).toEqual([
      {
        id: 'personal', label: 'Personal', path: '/home/ada/.codex', available: true, plan: 'Plus',
        windows: [
          { label: '5-hour', usedPct: 20 },
          { label: 'Weekly', usedPct: 40, resetsAt: '2026-07-19T12:00:00.000Z' },
        ],
      },
      {
        id: 'business', label: 'Business', path: '/home/ada/.codex_business', available: true, plan: 'Business',
        windows: [
          { label: 'Monthly usage limit · 30 / 100 credits', usedPct: 30, resetsAt: '2026-08-01T00:00:00.000Z' },
        ],
      },
    ])

    const table = renderQuotaTable(report, { color: false })
    expect(table).toContain('Codex Personal (Plus)')
    expect(table).toContain('Codex Business (Business)')
    expect(table).not.toContain('Codex (Plus)')
  })

  it('reads the default once and omits codexAccounts when it is the only home', async () => {
    const readDefault = vi.fn(async () => personal)
    const report = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: readDefault }],
      codexAccountHomes: discover({ '.codex': 'one' }),
      codexAccountReader: async () => { throw new Error('no second login to read') },
    })
    expect(readDefault).toHaveBeenCalledTimes(1)
    expect(report.codexAccounts).toBeUndefined()
    expect(renderQuotaTable(report, { color: false })).toContain('Codex (Plus)')
  })
})
