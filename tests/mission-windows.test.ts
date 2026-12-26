import { mkdtempSync, realpathSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi, onTestFinished } from 'vitest'
import { collectQuota } from '../src/quota/index.js'
import { decodeCodexUsage } from '../src/quota/codex.js'
import { dockSnapshot } from '../windows/src/lib/missionControl'

afterEach(() => vi.unstubAllEnvs())
const windowsTest = it.runIf(process.platform === 'win32')

function setup() {
  // Windows runners can abbreviate TEMP with an 8.3 alias. The exporter requires a canonical app data path.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'codeburn-local-coverage-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'Envesko', 'Mission Control', 'exports')
  mkdirSync(path, { recursive: true })
  vi.stubEnv('LOCALAPPDATA', root)
  vi.stubEnv('CODEBURN_MISSION_CONTROL_EXPORT', '1')
  const homes = ['personal', 'personal-2', 'business'].map((id, i) => ({
    id,
    label: 'not-shared',
    path: 'private-local-path',
    authPath: 'unused',
    primary: i === 0,
    exportKey: String(i).repeat(64),
  }))
  const base = join(path, 'codeburn.json')
  const file = join(path, 'codeburn-windows.json')
  const data = {
    schema: 1,
    source: 'CodeBurn',
    cadenceSeconds: 120,
    exportedAt: new Date().toISOString(),
    accounts: homes.map((h, i) => ({ slot: ['P', 'P2', 'B'][i], id: h.exportKey, visible: true })),
  }
  const save = () => writeFileSync(base, JSON.stringify(data))
  save()
  const read = () => JSON.parse(readFileSync(file, 'utf8'))
  return { homes, file, data, save, read }
}
const week = { limit_window_seconds: 604800, used_percent: 15.9, reset_at: 2000000000 }
const short = { ...week, limit_window_seconds: 18000 }
async function run(homes: ReturnType<typeof setup>['homes'], rows: unknown[][]) {
  const fixture = (i: number) =>
    decodeCodexUsage({
      rate_limit: { primary_window: rows[i][0], secondary_window: rows[i][1] },
      plan_type: 'never published',
      additional_rate_limits: [{ limit_name: 'private-extra', rate_limit: { primary_window: short } }],
    })
  const primary = vi.fn(async () => fixture(0))
  const second = vi.fn(async (home: { id: string }) => fixture(homes.findIndex((h) => h.id === home.id)))
  const r = await collectQuota({
    provider: 'codex', claudeProfileDetail: 'none',
    readers: [{ id: 'codex', name: 'Codex', read: primary }],
    codexAccountHomes: async () => homes,
    codexAccountReader: second,
  })
  expect(primary).toHaveBeenCalledTimes(1)
  expect(second).toHaveBeenCalledTimes(2)
  return r.codexAccounts!
}

windowsTest('keeps exact normal CLI clocks on every slot without changing the CLI payload or doing a second read', async () => {
  const { homes, read, file } = setup()
  const rows = await run(homes, [
    [week, null],
    [short, week],
    [week, undefined],
  ])
  expect(JSON.stringify(rows)).not.toMatch(/"secondary":|"omitted"|"absent"/)
  const dock = dockSnapshot({
    accounts: rows, badges: { personal: 'P', 'personal-2': 'P2', business: 'B' },
    rail: ['codex', 'codex:personal-2', 'codex:business'], pinnedId: null, failed: false, cadenceSeconds: 120,
  })!
  expect(dock.accounts.map(a => a.short)).toEqual([null, 84.1, null])
  expect(existsSync(file)).toBe(true)
  const sample = read()
  expect(sample.accounts).toEqual(
    rows.map(({ exportKey, checkedAt }, i) => ({
      id: exportKey,
      slot: ['P', 'P2', 'B'][i],
      checked: checkedAt,
      primary: i === 1 ? '5-hour' : 'weekly',
      secondary: ['absent', 'weekly', 'omitted'][i],
    })),
  )
  expect(JSON.stringify(sample)).not.toMatch(/not-shared|private|used_percent|15\.9|never published|2000000000/)
})
windowsTest('reports malformed inputs without calling another interval or named limit a five-hour window', async () => {
  const { homes, read, file } = setup()
  await run(homes, [
    [{ ...short, used_percent: '0' }, week],
    [{ ...short, limit_window_seconds: undefined }, week],
    [{ ...short, limit_window_seconds: 18100 }, null],
  ])
  expect(read().accounts.map((r: any) => r.primary)).toEqual(['invalid-usage', 'invalid-duration', 'other'])
})
windowsTest('respects user opt-out, existing scope, hidden accounts, expiry and unrelated files', async () => {
  const { homes, file, data, save, read } = setup()
  vi.stubEnv('CODEBURN_MISSION_CONTROL_EXPORT', '0')
  await run(homes, [
    [short, week],
    [week, null],
    [week, null],
  ])
  expect(existsSync(file)).toBe(false)
  vi.stubEnv('CODEBURN_MISSION_CONTROL_EXPORT', '1')
  data.accounts[0].visible = false
  data.accounts[2].id = 'a'.repeat(64)
  save()
  await run(homes, [
    [short, week],
    [week, null],
    [week, null],
  ])
  expect(read().accounts.map((r: any) => r.slot)).toEqual(['P2'])
  const old = read()
  data.exportedAt = new Date(Date.now() - 900000).toISOString()
  save()
  await run(homes, [
    [short, week],
    [short, week],
    [week, null],
  ])
  expect(read()).toEqual(old)
  data.exportedAt = new Date().toISOString()
  save()
  writeFileSync(file, 'unrelated')
  await run(homes, [[short, week], [week, null], [week, null]])
  expect(readFileSync(file, 'utf8')).toBe('unrelated')
})
