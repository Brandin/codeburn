import { describe, expect, it, vi } from 'vitest'

import type { CodexAccountHome } from '../src/codex-accounts.js'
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

describe('collectQuota codex accounts', () => {
  it('keeps the ~/.codex row and reports the other login without reading it twice', async () => {
    const readAccount = vi.fn(async () => business)
    const report = await collectQuota({
      readers: [{ id: 'codex', name: 'Codex', read: async () => personal }],
      codexAccountHomes: async () => homes,
      codexAccountReader: readAccount,
    })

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

  it('omits codexAccounts when the caller found only one home', async () => {
    const report = await collectQuota({
      readers: [{ id: 'codex', name: 'Codex', read: async () => personal }],
      codexAccountHomes: async () => [],
      codexAccountReader: async () => { throw new Error('no second login to read') },
    })
    expect(report.codexAccounts).toBeUndefined()
    expect(renderQuotaTable(report, { color: false })).toContain('Codex (Plus)')
  })
})
