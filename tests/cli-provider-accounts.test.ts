import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Each test spawns `tsx src/cli.ts`, which re-transpiles the CLI per spawn.
vi.setConfig({ testTimeout: 120_000 })

// Two Codex logins whose rollouts share ~/.codex/sessions, the way a business
// home linked back into the personal one leaves them: the rollout's creator
// names the login, and the oldest rollout names only its plan.
// Fixture ids only: every value here is made up.
const PERSONAL = 'acct-fixture-personal-0001'
const BUSINESS = 'acct-fixture-business-0002'

let home: string

function idToken(plan: string): string {
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })).toString('base64url')
  return `e30.${payload}.sig`
}

async function login(dir: string, accountId: string, plan: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: accountId, id_token: idToken(plan) } }))
}

function daysAgoNoon(n: number): Date {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - n)
  d.setUTCHours(12, 0, 0, 0)
  return d
}

async function rollout(id: string, at: Date, opts: { creator?: string; plan: string; input: number }): Promise<void> {
  const iso = (offsetSec: number) => new Date(at.getTime() + offsetSec * 1000).toISOString()
  const day = at.toISOString().slice(0, 10).split('-')
  const dir = join(home, '.codex', 'sessions', day[0]!, day[1]!, day[2]!)
  await mkdir(dir, { recursive: true })
  const usage = { input_tokens: opts.input, cached_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0, total_tokens: opts.input + 10_000 }
  const lines = [
    { type: 'session_meta', timestamp: iso(0), payload: { session_id: id, cwd: '/work/app', originator: 'codex-cli', model: 'gpt-5.3-codex', ...(opts.creator ? { creator_account_id: opts.creator } : {}) } },
    { type: 'event_msg', timestamp: iso(1), payload: { type: 'task_started' } },
    { type: 'response_item', timestamp: iso(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
    {
      type: 'event_msg', timestamp: iso(3),
      payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage }, rate_limits: { limit_id: 'codex', plan_type: opts.plan } },
    },
  ]
  await writeFile(join(dir, `rollout-${id}.jsonl`), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, 'no-claude'),
      CODEBURN_CACHE_DIR: join(home, 'cache'),
      CODEBURN_WSL: 'off',
      TZ: 'UTC',
    },
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function ok(args: string[]): string {
  const result = runCli(args)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

type AccountRow = { id: string; label: string; plan?: string; cost: number; calls: number; inputTokens: number; sessions: number }

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-accounts-'))
  await login(join(home, '.codex'), PERSONAL, 'plus')
  await login(join(home, '.codex_business'), BUSINESS, 'team')
  await rollout('sess-personal', daysAgoNoon(2), { creator: PERSONAL, plan: 'plus', input: 2_000_000 })
  await rollout('sess-business', daysAgoNoon(3), { creator: BUSINESS, plan: 'team', input: 1_000_000 })
  await rollout('sess-legacy', daysAgoNoon(4), { plan: 'self_serve_business_prolite', input: 500_000 })
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn account split end to end', () => {
  it('reports each login under Codex in the JSON report, without an account id', () => {
    const stdout = ok(['report', '--format', 'json', '--period', 'week'])
    expect(stdout).not.toContain(PERSONAL)
    expect(stdout).not.toContain(BUSINESS)
    const report = JSON.parse(stdout) as { overview: { cost: number; calls: number }; providerAccounts?: Record<string, AccountRow[]> }
    const rows = report.providerAccounts?.['codex']
    expect(rows?.map(r => [r.id, r.label, r.plan, r.calls, r.inputTokens, r.sessions])).toEqual([
      ['personal', 'Personal', 'plus', 1, 2_000_000, 1],
      ['business', 'Business', 'team', 2, 1_500_000, 2],
    ])
    expect(rows![0]!.cost).toBeGreaterThan(rows![1]!.cost)
    expect(rows!.reduce((s, r) => s + r.cost, 0)).toBeCloseTo(report.overview.cost, 6)
  })

  it('puts the rows under the Codex provider row of the menubar payload', () => {
    const stdout = ok(['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize'])
    expect(stdout).not.toContain(PERSONAL)
    const payload = JSON.parse(stdout) as { current: { providerDetails: Array<{ id: string; cost: number; calls: number; accounts?: AccountRow[] }> } }
    const codex = payload.current.providerDetails.find(p => p.id === 'codex')!
    expect(codex.accounts?.map(a => a.id)).toEqual(['personal', 'business'])
    expect(codex.accounts!.reduce((s, a) => s + a.cost, 0)).toBeCloseTo(codex.cost, 6)
    expect(codex.accounts!.reduce((s, a) => s + a.calls, 0)).toBe(codex.calls)

    // A provider-scoped tab carries the same split.
    const scoped = JSON.parse(ok(['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize', '--provider', 'codex'])) as typeof payload
    expect(scoped.current.providerDetails[0]!.accounts?.map(a => [a.id, a.calls])).toEqual([['personal', 1], ['business', 2]])
  })

  it('filters export and sessions by --account and labels each record', async () => {
    const out = join(home, 'export.json')
    ok(['export', '-f', 'json', '-o', out, '--account', 'business'])
    const raw = await readFile(out, 'utf-8')
    expect(raw).not.toContain(BUSINESS)
    const records = (JSON.parse(raw) as { records: Array<{ provider: string; account?: string; sessionId: string }> }).records
    expect(records.map(r => [r.sessionId.replace(/^.*?(sess-[a-z]+).*$/, '$1'), r.account]).sort()).toEqual([
      ['sess-business', 'Business'], ['sess-legacy', 'Business'],
    ])

    const sessions = JSON.parse(ok(['sessions', '--period', 'week', '--format', 'json', '--no-pager', '--account', 'Personal'])) as Array<{ sessionId: string }>
    expect(sessions.map(s => s.sessionId.replace(/^.*?(sess-[a-z]+).*$/, '$1'))).toEqual(['sess-personal'])

    const empty = runCli(['models', '--period', 'week', '--format', 'json', '--account', ' '])
    expect(empty.status).toBe(1)
    expect(empty.stderr).toContain('--account needs an account id or label')
  })
})
