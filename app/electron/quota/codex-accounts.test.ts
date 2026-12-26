import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { discoverCodexAccountHomes, mergeCodexAccounts, type CodexAccountHome } from './codex-accounts'
import type { QuotaProvider } from './types'

function quota(partial: Partial<QuotaProvider>): QuotaProvider {
  return {
    provider: 'codex', connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [],
    ...partial,
  }
}

describe('desktop Codex account homes', () => {
  it('finds ~/.codex and ~/.codex_business', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-electron-codex-'))
    for (const name of ['.codex', '.codex_business']) {
      mkdirSync(path.join(root, name))
      writeFileSync(path.join(root, name, 'auth.json'), '{}\n')
    }
    const homes = await discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
    expect(homes.map(home => [home.id, home.primary])).toEqual([['personal', true], ['business', false]])
  })

  it('keeps ~/.codex_personal when the app login is the business workspace', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-electron-codex-'))
    const auth = (accountId: string) => JSON.stringify({ tokens: { account_id: accountId } })
    for (const [name, accountId] of [['.codex', 'acct-business'], ['.codex_personal', 'acct-personal'], ['.codex_business', 'acct-business']] as const) {
      mkdirSync(path.join(root, name))
      writeFileSync(path.join(root, name, 'auth.json'), auth(accountId))
    }
    const homes = await discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
    expect(homes.map(home => [home.id, home.label, home.primary])).toEqual([
      ['business', 'Business', false],
      ['personal', 'Personal', false],
    ])
  })

  it('prefixes each login on the single Codex card and keeps a failed login in the footer', () => {
    const homes: CodexAccountHome[] = [
      { id: 'personal', label: 'Personal', path: '/h/.codex', authPath: '/h/.codex/auth.json', primary: true },
      { id: 'business', label: 'Business', path: '/h/.codex_business', authPath: '/h/.codex_business/auth.json', primary: false },
    ]
    const primary = quota({
      planLabel: 'Plus',
      primary: { label: 'Weekly', percent: 0.4, resetsAt: null },
      details: [{ label: 'Weekly', percent: 0.4, resetsAt: null }],
    })
    const business = quota({
      connection: 'terminalFailure',
      footerLines: ['Codex rejected the stored credential.'],
    })
    const merged = mergeCodexAccounts(primary, homes, new Map([[homes[1]!.authPath, business]]))
    expect(merged.connection).toBe('connected')
    expect(merged.planLabel).toBe('Personal Plus')
    expect(merged.details.map(row => row.label)).toEqual(['Personal · Weekly'])
    expect(merged.footerLines).toEqual(['Business: Codex rejected the stored credential.'])
  })
})
