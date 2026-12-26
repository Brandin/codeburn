import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Each test spawns `tsx src/cli.ts`, which re-transpiles the CLI per spawn.
vi.setConfig({ testTimeout: 180_000 })

// Two Codex logins that both worked in /work/app on one day, and one of them
// in /work/biz the same day. A --project app slice of that cached day has to
// drop the day's account split (it has no per-project breakdown); the account
// scopes must still sum to the project's total, Unattributed included.
// Fixture ids only: every value here is made up.
const PERSONAL = 'acct-fixture-personal-0101'
const BUSINESS = 'acct-fixture-business-0202'

let home: string

function idToken(plan: string): string {
  const payload = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })).toString('base64url')
  return `e30.${payload}.sig`
}

async function login(dir: string, accountId: string, plan: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: accountId, id_token: idToken(plan) } }))
}

const AT = (() => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() - 3)
  d.setUTCHours(10, 0, 0, 0)
  return d
})()

async function rollout(id: string, offsetMin: number, opts: { creator: string; plan: string; input: number; cwd: string }): Promise<void> {
  const at = new Date(AT.getTime() + offsetMin * 60_000)
  const iso = (offsetSec: number) => new Date(at.getTime() + offsetSec * 1000).toISOString()
  const day = at.toISOString().slice(0, 10).split('-')
  const dir = join(home, '.codex', 'sessions', day[0]!, day[1]!, day[2]!)
  await mkdir(dir, { recursive: true })
  const usage = { input_tokens: opts.input, cached_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0, total_tokens: opts.input + 10_000 }
  const lines = [
    { type: 'session_meta', timestamp: iso(0), payload: { session_id: id, cwd: opts.cwd, originator: 'codex-cli', model: 'gpt-5.5', creator_account_id: opts.creator } },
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

type Payload = { current: { cost: number; calls: number } }

function payload(args: string[]): Payload {
  const result = runCli(['status', '--format', 'menubar-json', '--period', '30days', '--no-optimize', ...args])
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout) as Payload
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-status-account-project-'))
  await login(join(home, '.codex'), PERSONAL, 'plus')
  await login(join(home, '.codex_business'), BUSINESS, 'team')
  await rollout('sess-app-personal', 0, { creator: PERSONAL, plan: 'plus', input: 2_000_000, cwd: '/work/app' })
  await rollout('sess-app-business', 20, { creator: BUSINESS, plan: 'team', input: 1_000_000, cwd: '/work/app' })
  await rollout('sess-biz-business', 40, { creator: BUSINESS, plan: 'team', input: 500_000, cwd: '/work/biz' })
  // The all-provider run hydrates the daily cache the scoped runs slice.
  payload([])
}, 180_000)

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn status --project with --account', () => {
  it('never counts a call the live parse names a login for as Unattributed too', () => {
    const app = payload(['--provider', 'codex', '--project', 'app'])
    expect(app.current.calls).toBe(2)
    const scoped = Object.fromEntries(['personal', 'business', 'unattributed'].map(account =>
      [account, payload(['--provider', 'codex', '--project', 'app', '--account', account]).current]))
    expect(scoped['unattributed']).toMatchObject({ cost: 0, calls: 0 })
    expect(scoped['personal']!.calls + scoped['business']!.calls).toBe(2)
    expect(scoped['personal']!.cost + scoped['business']!.cost + scoped['unattributed']!.cost).toBeCloseTo(app.current.cost, 6)
  })
})
