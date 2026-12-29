import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MenubarPayload } from '../src/menubar-json.js'
import { jointHistory } from '../src/sharing/joint.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'

// Each test spawns `tsx src/cli.ts`, which re-transpiles the CLI per spawn.
vi.setConfig({ testTimeout: 180_000 })

// Fake admin keys for two orgs. The spawned CLI loads a fetch stub first that
// answers only api.openai.com, from the pages below, and throws for any other
// host, so no run reaches the network.
const PERSONAL_KEY = 'sk-admin-fixture-personal-cli'
const BUSINESS_KEY = 'sk-admin-fixture-business-cli'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)
const SNAPSHOT_FILE_RE = /^status-snapshot\.[0-9a-f]+\.json$/

const DAY = 86_400
function utcMidnightDaysAgo(n: number): number {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - n) / 1000
}

function page(day: number, results: unknown[]) {
  return { object: 'page', data: [{ object: 'bucket', start_time: day, end_time: day + DAY, results }], has_more: false, next_page: null }
}

function orgPages(day: number, model: string, lines: Array<[string, number]>, input: number, output: number, requests: number) {
  return {
    costs: page(day, lines.map(([line_item, value]) => ({ amount: { value, currency: 'usd' }, line_item }))),
    usage: page(day, [{ model, input_tokens: input, input_cached_tokens: 0, output_tokens: output, num_model_requests: requests }]),
  }
}

const FETCH_STUB = `
const orgs = JSON.parse(process.env.CODEBURN_TEST_OPENAI_ORGS ?? '{}')
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
  if (url.hostname !== 'api.openai.com') throw new Error('network disabled in tests')
  const headers = init?.headers ?? {}
  const org = orgs[String(headers.Authorization ?? '').replace(/^Bearer /, '')]
  if (!org) return new Response('{"error":{"message":"invalid key"}}', { status: 401 })
  const body = url.pathname === '/v1/organization/costs' ? org.costs : org.usage
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}
`

let root: string
let stubUrl: string

function runCli(home: string, args: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', stubUrl, 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      CODEBURN_WSL: 'off',
      TZ: 'UTC',
      CODEBURN_TEST_OPENAI_ORGS: JSON.stringify({
        [PERSONAL_KEY]: orgPages(utcMidnightDaysAgo(2), 'gpt-4.1-2025-04-14', [['gpt-4.1-2025-04-14, input', 3], ['gpt-4.1-2025-04-14, output', 1]], 100_000, 20_000, 5),
        [BUSINESS_KEY]: orgPages(utcMidnightDaysAgo(3), 'gpt-4o-2024-08-06', [['gpt-4o-2024-08-06, input', 6]], 200_000, 10_000, 3),
      }),
      ...extraEnv,
    },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function ok(home: string, args: string[], extraEnv?: Record<string, string>): { stdout: string; stderr: string } {
  const result = runCli(home, args, extraEnv)
  expect(result.status, result.stderr).toBe(0)
  return result
}

const WITH_KEYS = { OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY, OPENAI_ADMIN_KEY_BUSINESS: BUSINESS_KEY }

async function claudeSession(home: string): Promise<void> {
  const dir = join(home, '.claude', 'projects', 'myapp')
  await mkdir(dir, { recursive: true })
  const at = new Date(Date.now() - 2 * 3600_000)
  const iso = (offsetMs: number) => new Date(at.getTime() + offsetMs).toISOString()
  const lines = [
    { type: 'user', sessionId: 's1', timestamp: iso(0), message: { role: 'user', content: 'do the thing' } },
    {
      type: 'assistant', sessionId: 's1', timestamp: iso(60_000),
      message: { id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 500, output_tokens: 50 } },
    },
  ]
  await writeFile(join(dir, 'session.jsonl'), lines.map(line => JSON.stringify(line)).join('\n'))
}

async function readConfigFile(home: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(home, '.config', 'codeburn', 'config.json'), 'utf-8')) as Record<string, unknown>
}

type ReportJson = {
  overview: {
    cost: number
    excludedGatewayCost?: number
    excludedProviders?: Array<{ id: string; cost: number; calls: number; tokens: number; excludedFromTotal: boolean }>
  }
  providerAccounts?: Record<string, Array<{ id: string; label: string; cost: number; calls: number }>>
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'codeburn-cli-platform-'))
  const stubPath = join(root, 'fetch-stub.mjs')
  await writeFile(stubPath, FETCH_STUB)
  stubUrl = pathToFileURL(stubPath).href
})

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('codeburn platform-totals', () => {
  it('toggles includeOpenAIPlatformInTotals on and off, independent of gateway-totals', async () => {
    const home = join(root, 'toggle')
    await mkdir(home, { recursive: true })

    expect(ok(home, ['platform-totals']).stdout).toContain('OpenAI Platform spend is EXCLUDED from headline totals (default).')
    expect(JSON.parse(ok(home, ['platform-totals', '--format', 'json']).stdout)).toEqual({ includeOpenAIPlatformInTotals: false })

    const on = ok(home, ['platform-totals', 'on']).stdout
    expect(on).toContain('OpenAI Platform spend is INCLUDED in headline totals.')
    expect(on).toContain('Exclude it with: codeburn platform-totals off')
    expect((await readConfigFile(home))['includeOpenAIPlatformInTotals']).toBe(true)
    expect(ok(home, ['gateway-totals']).stdout).toContain('EXCLUDED from headline totals (default)')

    ok(home, ['platform-totals', 'off'])
    expect('includeOpenAIPlatformInTotals' in (await readConfigFile(home))).toBe(false)

    const bad = runCli(home, ['platform-totals', 'maybe'])
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('Usage: codeburn platform-totals [include|exclude|on|off] (got: maybe)')
  })

  it('invalidates the status snapshot when the opt-in flips', async () => {
    const home = join(root, 'snapshot')
    await claudeSession(home)
    const cacheDir = join(home, '.cache', 'codeburn')
    const snapshots = () => existsSync(cacheDir) ? readdirSync(cacheDir).filter(f => SNAPSHOT_FILE_RE.test(f)) : []
    const args = ['status', '--format', 'menubar-json', '--period', 'today', '--provider', 'all', '--no-optimize']

    ok(home, args)
    ok(home, args)
    expect(snapshots()).toHaveLength(1)
    ok(home, ['platform-totals', 'on'])
    ok(home, args)
    expect(snapshots()).toHaveLength(2)
  })
})

describe('codeburn with two OpenAI admin keys', () => {
  let home: string

  beforeAll(async () => {
    home = join(root, 'keys')
    await claudeSession(home)
  })

  it('lists the org spend beside the headline, split by key, without any key material', async () => {
    const { stdout } = ok(home, ['report', '--format', 'json', '--period', 'week'], WITH_KEYS)
    for (const secret of [PERSONAL_KEY, BUSINESS_KEY, hash12(PERSONAL_KEY), hash12(BUSINESS_KEY)]) {
      expect(stdout).not.toContain(secret)
    }
    const report = JSON.parse(stdout) as ReportJson
    expect(report.overview.cost).toBeGreaterThan(0)
    expect(report.overview.cost).toBeLessThan(1)
    expect(report.overview.excludedGatewayCost).toBeUndefined()
    expect(report.overview.excludedProviders).toEqual([
      { id: 'openai-platform', cost: 10, calls: 8, tokens: 330_000, excludedFromTotal: true },
    ])
    expect(report.providerAccounts?.['openai-platform']?.map(r => [r.id, r.label, r.cost, r.calls])).toEqual([
      ['personal', 'Personal', 4, 5],
      ['business', 'Business', 6, 3],
    ])
  })

  it('says what a standalone report left out, once, on stderr', () => {
    const { stdout, stderr } = ok(home, ['models', '--period', 'week'], WITH_KEYS)
    expect(stderr).toContain('codeburn: excludes $10.00 of OpenAI Platform org usage')
    expect(stderr.split('OpenAI Platform org usage').length - 1).toBe(1)
    expect(stderr).toContain('codeburn platform-totals on')
    expect(stderr).not.toContain('gateway-totals')
    expect(stdout).not.toContain('OpenAI Platform org usage')
    expect(stderr).not.toContain(PERSONAL_KEY)
  })

  it('counts the org spend once opted in, and in full under --provider', () => {
    const scoped = JSON.parse(ok(home, ['report', '--format', 'json', '--period', 'week', '--provider', 'openai-platform'], WITH_KEYS).stdout) as ReportJson
    expect(scoped.overview.cost).toBeCloseTo(10, 6)
    expect(scoped.overview.excludedProviders).toBeUndefined()

    const before = JSON.parse(ok(home, ['report', '--format', 'json', '--period', 'week'], WITH_KEYS).stdout) as ReportJson
    ok(home, ['platform-totals', 'on'])
    const after = JSON.parse(ok(home, ['report', '--format', 'json', '--period', 'week'], WITH_KEYS).stdout) as ReportJson
    expect(after.overview.cost).toBeCloseTo(before.overview.cost + 10, 6)
    expect(after.overview.excludedProviders).toBeUndefined()
    ok(home, ['platform-totals', 'off'])
  })

  it('pairs a shared bill fetched under different keys without dropping a separate same-day credit', () => {
    const day = utcMidnightDaysAgo(2)
    const shared = orgPages(day, 'gpt-4.1', [['gpt-4.1, input', 7]], 100_000, 20_000, 5)
    const credit = { costs: page(day, [{ line_item: 'File storage', amount: { value: -2 } }]), usage: page(day, []) }
    const status = (name: string, keys: Record<string, string>, orgs: object): MenubarPayload => {
      const profile = join(root, name)
      ok(profile, ['platform-totals', 'on'])
      return JSON.parse(ok(profile, ['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize'],
        { ...keys, CODEBURN_TEST_OPENAI_ORGS: JSON.stringify(orgs) }).stdout)
    }
    const local = status('local', { OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY }, { [PERSONAL_KEY]: shared })
    const remote = sanitizeForSharing(status('remote', WITH_KEYS, { [BUSINESS_KEY]: shared, [PERSONAL_KEY]: credit }))
    expect([local.current.cost, remote.current.cost]).toEqual([7, 5])
    const days = jointHistory([{ id: 'a', name: 'A', local: true, payload: local }, { id: 'b', name: 'B', local: false, payload: remote }])
    expect(days.find(d => d.date === new Date(day * 1000).toISOString().slice(0, 10))?.cost).toBe(5)
    expect(JSON.stringify(remote)).not.toMatch(/sk-admin|personal|business|orgPrint|platformAliases/i)
  })

  it('doctor names the keys by label and prints no value', () => {
    const { stdout } = ok(home, ['doctor', '--provider', 'openai-platform', '--json'], WITH_KEYS)
    for (const secret of [PERSONAL_KEY, BUSINESS_KEY, hash12(PERSONAL_KEY), hash12(BUSINESS_KEY)]) {
      expect(stdout).not.toContain(secret)
    }
    const report = JSON.parse(stdout) as { providers: Array<{ provider: string; verdict: string; envOverrides: Array<{ name: string; value: string }> }> }
    const row = report.providers.find(p => p.provider === 'openai-platform')!
    expect(row.verdict).toBe('NETWORK (2 admin keys configured: Personal, Business; parse skipped offline)')
    expect(row.envOverrides).toEqual([
      { name: 'OPENAI_ADMIN_KEY_BUSINESS', value: '<set>' },
      { name: 'OPENAI_ADMIN_KEY_PERSONAL', value: '<set>' },
    ])
  })
})

describe('codeburn with an OpenAI admin key added after history was sealed', () => {
  type MenubarJson = { current: { providers: Record<string, number> } }

  it('reports a historical credit on its own row and as a signed provider total', async () => {
    const home = join(root, 'credits')
    await mkdir(home, { recursive: true })
    const day = utcMidnightDaysAgo(2)
    const bill = (value: number) => ({
      OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY,
      CODEBURN_TEST_OPENAI_ORGS: JSON.stringify({
        [PERSONAL_KEY]: { costs: page(day, [{ line_item: 'File storage', amount: { value } }]), usage: page(day, []) },
      }),
    })
    const args = ['report', '--format', 'json', '--period', 'week']
    expect(JSON.parse(ok(home, args, bill(10)).stdout).overview.excludedProviders[0].cost).toBe(10)
    const env = bill(-2)
    const date = new Date(day * 1000).toISOString().slice(0, 10)
    // A cold profile has no previous positive balance that could supply a first day.
    const status = JSON.parse(ok(join(root, 'credit-only'), ['status', '--format', 'menubar-json', '--provider', 'openai-platform',
      '--from', date, '--to', date, '--overview', '--no-optimize'], env).stdout)
    expect(status.overview).toMatchObject({ firstDay: date, total: { cost: -2, calls: 0 }, unplaced: { cost: -2 } })
    const json = JSON.parse(ok(home, args, env).stdout)
    expect(json.overview).toMatchObject({
      cost: 0, calls: 0, sessions: 0,
      excludedProviders: [{ id: 'openai-platform', cost: -2, calls: 0, tokens: 0, excludedFromTotal: true }],
    })
    const text = ok(home, ['overview', '--period', 'week', '--no-color'], env).stdout
    expect(text).toContain('openai-platform (not in total)')
    expect(text).toContain('platform-totals on')
    const scoped = ok(home, ['overview', '--period', 'week', '--provider', 'openai-platform', '--no-color'], env).stdout
    expect(scoped).toMatch(/openai-platform\s+│\s+\$-2\.00/)
    expect(scoped).toMatch(/OpenAI Platform\s+│\s+\$-2\.00\s+│\s+0\s+│/)
    const units = ok(home, ['sessions', '--period', 'week', '--provider', 'openai-platform', '--by-work-unit', '--format', 'json'], env)
    expect(JSON.parse(units.stdout)).toEqual({ sessions: [], workUnits: [] })
  })

  it('keeps the credited requests and their contributions separate from a storage charge', async () => {
    const home = join(root, 'credited-requests')
    await mkdir(home, { recursive: true })
    const org = orgPages(utcMidnightDaysAgo(2), 'gpt-4.1', [['gpt-4.1, input', -2], ['File storage', 1]], 100, 20, 3)
    const env = {
      OPENAI_ADMIN_KEY_PERSONAL: PERSONAL_KEY,
      CODEBURN_TEST_OPENAI_ORGS: JSON.stringify({ [PERSONAL_KEY]: org }),
    }
    const args = ['sessions', '--period', 'week', '--provider', 'openai-platform', '--format', 'json']
    const { sessions, workUnits } = JSON.parse(ok(home, [...args, '--by-work-unit'], env).stdout)
    expect(sessions).toMatchObject([{ cost: -2, calls: 3 }])
    expect.soft(workUnits).toMatchObject([{ rootSessionId: sessions[0].sessionId, childSessionIds: [] }])
    const drill = JSON.parse(ok(home, [...args, '--contributions'], env).stdout)
    expect(drill).toMatchObject([{ contributions: { segments: [{ cost: -2, calls: 3 }] } }])
  })

  it('shows the re-fetched past days in all-provider views, not only today', async () => {
    const home = join(root, 'late-key')
    await claudeSession(home)
    // The first runs seal the history without any key: no Platform slice.
    ok(home, ['status', '--format', 'json'])
    ok(home, ['report', '--format', 'json', '--period', 'week'])

    // The key arrives; the Admin API answers the sealed days again.
    const report = JSON.parse(ok(home, ['report', '--format', 'json', '--period', 'week'], WITH_KEYS).stdout) as ReportJson
    expect(report.overview.excludedProviders).toEqual([
      { id: 'openai-platform', cost: 10, calls: 8, tokens: 330_000, excludedFromTotal: true },
    ])
    const menubar = JSON.parse(ok(home, ['status', '--format', 'menubar-json', '--period', 'week', '--provider', 'all', '--no-optimize'], WITH_KEYS).stdout) as MenubarJson
    expect(menubar.current.providers['openai platform']).toBeCloseTo(10, 6)
  })
})
