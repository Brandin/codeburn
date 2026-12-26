import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { discoverCodexAccountHomes } from '../src/codex-accounts.js'
import { collectQuota } from '../src/quota/index.js'
import type { QuotaProvider } from '../src/quota/types.js'
import { accountBadges } from '../windows/src/lib/accounts'
import { dockPublisher, dockSnapshot } from '../windows/src/lib/missionControl'

const now = Date.parse('2026-12-14T10:00:00Z')
const at = (seconds: number) => new Date(now + seconds * 1000).toISOString()
const quota: QuotaProvider = {
  provider: 'codex', connection: 'connected', planLabel: 'private plan', footerLines: [],
  primary: { label: 'Weekly', percent: 0.4, resetsAt: at(6000) },
  details: [
    { label: '5-hour', percent: 0.25, resetsAt: at(3600) },
    { label: 'Weekly', percent: 0.4, resetsAt: at(6000) },
  ],
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'codeburn-dock-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  for (const [dir, id] of [['.codex', 'first'], ['.codex_personal_2', 'second'], ['.codex_business', 'team']]) {
    mkdirSync(join(root, dir))
    writeFileSync(join(root, dir, 'auth.json'), JSON.stringify({ tokens: { account_id: 'workspace-' + id } }))
  }
  return () => discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
}

describe('local Mission Control export', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

  it('dates each normal read once and projects only opt-in accounts and dock state', async () => {
    const discover = fixture()
    expect((await discover()).every(home => home.exportKey === undefined)).toBe(true)
    vi.stubEnv('CODEBURN_MISSION_CONTROL_EXPORT', '1')
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(now)
    const primary = vi.fn(async () => quota)
    const secondary = vi.fn(async () => {
      vi.setSystemTime(now + 2000)
      return quota
    })
    const result = await collectQuota({
      provider: 'codex',
      readers: [{ id: 'codex', name: 'Codex', read: primary }],
      codexAccountHomes: discover, codexAccountReader: secondary,
    })
    expect(primary).toHaveBeenCalledTimes(1)
    expect(secondary).toHaveBeenCalledTimes(2)
    const accounts = result.codexAccounts!
    const view = {
      accounts, badges: accountBadges(accounts), rail: ['codex', 'codex:business'],
      pinnedId: 'codex:business', failed: false, cadenceSeconds: 120,
    }
    const report = dockSnapshot(view, now + 3000)!
    expect(report.accounts.map(a => [a.slot, a.visible, a.pinned, a.checked])).toEqual([
      ['P', true, false, at(0)], ['B', true, true, at(2)], ['P2', false, false, at(2)],
    ])
    expect(new Set(report.accounts.map(a => a.id)).size).toBe(3)
    expect(report.accounts[0]).toMatchObject({
      result: 'ok', short: 75, week: 60, shortReset: at(3600), weekReset: at(6000),
    })
    expect(JSON.stringify(report)).not.toMatch(/workspace-|private plan|\.codex|personal|business|auth\.json/)
    expect(dockSnapshot({ ...view, rail: [] }, now + 500000)?.accounts[0].checked).toBe(at(0))
    expect(dockSnapshot({ ...view, failed: true }, now + 3000)?.accounts[0]).toMatchObject({
      result: 'failed', short: null, week: null, shortReset: null, weekReset: null,
    })
    expect(dockSnapshot({ ...view, accounts: [...accounts, accounts[0]] })).toBeNull()
    expect(dockSnapshot({ ...view, cadenceSeconds: 0 })).toBeNull()
  })

  it('keeps all three confirmed dock badges when unrelated profiles share their initials', () => {
    const accounts = [
      { id: 'partner', label: 'Partner' },
      { id: 'personal', label: 'Personal', exportKey: 'a'.repeat(64) },
      { id: 'berlin', label: 'Berlin' },
      { id: 'personal-2', label: 'Personal 2', exportKey: 'b'.repeat(64) },
      { id: 'business', label: 'Business', exportKey: 'c'.repeat(64) },
      { id: 'partner-2', label: 'Partner 2' },
    ].map(row => ({ ...row, available: true, windows: [], checkedAt: at(0) }))
    const badges = accountBadges(accounts)
    const view = {
      accounts, badges, rail: ['codex', 'codex:business'], pinnedId: 'codex:business',
      failed: false, cadenceSeconds: 120,
    }
    expect(dockSnapshot(view, now)?.accounts.map(a => [a.slot, a.visible, a.pinned])).toEqual([
      ['P', true, false], ['P2', false, false], ['B', true, true],
    ])
    expect(badges).toEqual({
      partner: 'PA', personal: 'P', berlin: 'BE', 'personal-2': 'P2', business: 'B', 'partner-2': 'PA2',
    })
    // A second confirmed workspace with the same initial still requires disambiguation.
    const extra = { ...accounts[0], exportKey: 'd'.repeat(64) }
    const ambiguous = [extra, ...accounts.slice(1)]
    const changed = dockSnapshot({ ...view, accounts: ambiguous, badges: accountBadges(ambiguous) }, now)
    expect(changed?.accounts.map(a => a.slot)).toEqual(['P2', 'B'])
  })

  it('keeps writes ordered through a failed publication without replaying a refresh', async () => {
    const order: string[] = []
    const publish = dockPublisher(async summary => {
      const state = summary.accounts[0].visible ? 'visible' : 'hidden'
      order.push(state)
      await Promise.resolve()
      if (state === 'visible') {
        order.push('failed')
        throw new Error('unavailable')
      }
    })
    const view = {
      accounts: [{ id: 'personal', exportKey: 'a'.repeat(64), available: true, windows: [] }],
      badges: { personal: 'P' }, rail: ['codex'], pinnedId: null, failed: false, cadenceSeconds: 120,
    }
    await Promise.all([publish(view), publish({ ...view, rail: [] })])
    expect(order).toEqual(['visible', 'failed', 'hidden'])
  })
})
