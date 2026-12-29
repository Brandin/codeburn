import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Each test spawns `tsx src/cli.ts`, which re-transpiles the CLI per spawn.
vi.setConfig({ testTimeout: 180_000 })

// Two Codex logins sharing ~/.codex/sessions, each working in its own project
// on its own model, plus one old rollout that names only the business plan.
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

const dateOf = (at: Date) => at.toISOString().slice(0, 10)

async function rollout(id: string, at: Date, opts: { creator?: string; plan: string; input: number; cwd: string; model: string }): Promise<void> {
  const iso = (offsetSec: number) => new Date(at.getTime() + offsetSec * 1000).toISOString()
  const day = dateOf(at).split('-')
  const dir = join(home, '.codex', 'sessions', day[0]!, day[1]!, day[2]!)
  await mkdir(dir, { recursive: true })
  const usage = { input_tokens: opts.input, cached_input_tokens: 0, output_tokens: 10_000, reasoning_output_tokens: 0, total_tokens: opts.input + 10_000 }
  const lines = [
    { type: 'session_meta', timestamp: iso(0), payload: { session_id: id, cwd: opts.cwd, originator: 'codex-cli', model: opts.model, ...(opts.creator ? { creator_account_id: opts.creator } : {}) } },
    { type: 'event_msg', timestamp: iso(1), payload: { type: 'task_started' } },
    { type: 'response_item', timestamp: iso(2), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] } },
    {
      type: 'event_msg', timestamp: iso(3),
      payload: { type: 'token_count', info: { last_token_usage: usage, total_token_usage: usage }, rate_limits: { limit_id: 'codex', plan_type: opts.plan } },
    },
  ]
  await writeFile(join(dir, `rollout-${id}.jsonl`), lines.map(line => JSON.stringify(line)).join('\n') + '\n')
}

function cliEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home, USERPROFILE: home,
    CLAUDE_CONFIG_DIR: join(home, 'no-claude'),
    CODEBURN_CACHE_DIR: join(home, 'cache'),
    CODEBURN_WSL: 'off',
    TZ: 'UTC',
  }
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: process.cwd(), encoding: 'utf-8', env: cliEnv() })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

type DailyRow = { date: string; cost: number; calls: number }
type Payload = {
  overview?: { before: { cost: number; calls: number; inputTokens: number } }
  current: {
    cost: number
    calls: number
    sessions: number
    inputTokens: number
    topModels: Array<{ name: string; cost: number }>
    topProjects: Array<{ name: string; cost: number }>
    topSessions: Array<{ sessionId?: string; cost: number }>
    providerDetails: Array<{ id: string; cost: number; calls: number; accounts?: Array<{ id: string; cost: number; calls: number; inputTokens: number; sessions: number }> }>
  }
  history: { daily: DailyRow[] }
}

const STATUS = ['status', '--format', 'menubar-json', '--period', '30days', '--no-optimize']

function payload(args: string[]): Payload {
  const result = runCli([...STATUS, ...args])
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).not.toContain(PERSONAL)
  expect(result.stdout).not.toContain(BUSINESS)
  return JSON.parse(result.stdout) as Payload
}

const sessionName = (row: { sessionId?: string }) => row.sessionId?.replace(/^.*?(sess-[a-z]+).*$/, '$1')
const historyCost = (p: Payload, date: string) => p.history.daily.filter(d => d.date === date).reduce((s, d) => s + d.cost, 0)

const AT = { personal: daysAgoNoon(3), business: daysAgoNoon(4), legacy: daysAgoNoon(5) }
let unscoped: Payload

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-status-account-'))
  await login(join(home, '.codex'), PERSONAL, 'plus')
  await login(join(home, '.codex_business'), BUSINESS, 'team')
  await rollout('sess-personal', AT.personal, { creator: PERSONAL, plan: 'plus', input: 2_000_000, cwd: '/work/app', model: 'gpt-5.3-codex' })
  await rollout('sess-business', AT.business, { creator: BUSINESS, plan: 'team', input: 1_000_000, cwd: '/work/biz', model: 'gpt-5.5' })
  await rollout('sess-legacy', AT.legacy, { plan: 'self_serve_business_prolite', input: 500_000, cwd: '/work/biz', model: 'gpt-5.5' })
  // The all-provider run hydrates the daily cache, so the scoped runs below
  // read their history through the cached days' account split.
  unscoped = payload([])
}, 180_000)

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn status --account', () => {
  it('scopes headline, history, models, projects and sessions to one login', () => {
    const rows = unscoped.current.providerDetails.find(p => p.id === 'codex')!.accounts!
    const businessRow = rows.find(r => r.id === 'business')!

    const business = payload(['--provider', 'codex', '--account', 'business'])
    expect(business.current.cost).toBeCloseTo(businessRow.cost, 6)
    expect([business.current.calls, business.current.inputTokens, business.current.sessions]).toEqual([2, 1_500_000, 2])
    expect(business.current.topProjects.map(p => p.name)).toEqual(['biz'])
    expect(business.current.topSessions.map(sessionName).sort()).toEqual(['sess-business', 'sess-legacy'])
    expect(business.current.topModels).toHaveLength(1)
    expect(historyCost(business, dateOf(AT.personal))).toBe(0)
    expect(historyCost(business, dateOf(AT.business))).toBeGreaterThan(0)
    expect(historyCost(business, dateOf(AT.legacy))).toBeGreaterThan(0)
    expect(business.history.daily.reduce((s, d) => s + d.cost, 0)).toBeCloseTo(business.current.cost, 6)
    // The scoped row is the account itself, so it carries no split of its own.
    expect(business.current.providerDetails).toHaveLength(1)
    expect(business.current.providerDetails[0]).toMatchObject({ id: 'codex', calls: 2 })
    expect(business.current.providerDetails[0]!.accounts).toBeUndefined()

    const personal = payload(['--provider', 'codex', '--account', 'personal'])
    expect([personal.current.calls, personal.current.inputTokens, personal.current.sessions]).toEqual([1, 2_000_000, 1])
    expect(personal.current.topProjects.map(p => p.name)).toEqual(['app'])
    expect(personal.current.topSessions.map(sessionName)).toEqual(['sess-personal'])
    expect(personal.current.topModels).toHaveLength(1)
    expect(personal.current.topModels[0]!.name).not.toBe(business.current.topModels[0]!.name)
    expect(historyCost(personal, dateOf(AT.business))).toBe(0)
    expect(personal.current.cost + business.current.cost).toBeCloseTo(unscoped.current.providerDetails.find(p => p.id === 'codex')!.cost, 6)

    // Run again after the other account: each answer has its own snapshot.
    const again = payload(['--provider', 'codex', '--account', 'business'])
    expect(again.current).toEqual(business.current)
  })

  it('keeps the previous period on the selected account when both logins were active', () => {
    const personal = payload(['--provider', 'codex', '--account', 'personal', '--overview',
      '--from', dateOf(daysAgoNoon(2)), '--to', dateOf(daysAgoNoon(1))])
    // The preceding two days contain one personal and one business session.
    expect(personal.overview!.before.cost).toBeCloseTo(historyCost(unscoped, dateOf(AT.personal)), 6)
    expect(personal.overview!.before).toMatchObject({ calls: 1, inputTokens: 2_000_000 })
  })

  it('answers an id that names no account with an empty payload', () => {
    const empty = payload(['--provider', 'codex', '--account', 'nobody'])
    expect([empty.current.cost, empty.current.calls, empty.current.sessions]).toEqual([0, 0, 0])
    expect(empty.current.topProjects).toEqual([])
    expect(empty.current.topModels).toEqual([])
    expect(empty.current.topSessions).toEqual([])
    expect(empty.history.daily.every(d => d.cost === 0)).toBe(true)
    expect(empty.current.providerDetails[0]!.accounts).toBeUndefined()
  })

  it('refuses --account without a specific provider', () => {
    for (const args of [['--account', 'business'], ['--provider', 'all', '--account', 'business']]) {
      const result = runCli([...STATUS, ...args])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('--account needs a specific --provider')
    }
    const blank = runCli([...STATUS, '--provider', 'codex', '--account', ' '])
    expect(blank.status).toBe(1)
    expect(blank.stderr).toContain('--account needs an account id or label')
  })

  it('is served in-process, one memo entry per account', async () => {
    const oneShot = payload(['--provider', 'codex', '--account', 'business'])
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], { cwd: process.cwd(), stdio: ['pipe', 'pipe', 'ignore'], env: cliEnv() })
    const exited = new Promise<void>(resolve => child.on('exit', () => resolve()))
    const lines = createInterface({ input: child.stdout })
    const waiters = new Map<number, (value: Record<string, unknown>) => void>()
    lines.on('line', line => {
      const message = JSON.parse(line) as Record<string, unknown>
      if (message['ok'] !== undefined) { waiters.get(message['id'] as number)?.(message); waiters.delete(message['id'] as number) }
    })
    let nextId = 0
    const request = (args: string[]) => new Promise<Record<string, unknown>>(resolve => {
      const id = ++nextId
      waiters.set(id, resolve)
      child.stdin.write(JSON.stringify({ id, args }) + '\n')
    })
    try {
      const business = await request([...STATUS, '--provider', 'codex', '--account', 'business'])
      expect(business['refused']).toBeUndefined()
      expect(business['ok']).toBe(true)
      const served = JSON.parse(business['output'] as string) as Payload
      expect(served.current.cost).toBeCloseTo(oneShot.current.cost, 6)
      expect(served.current.calls).toBe(2)

      const personal = await request([...STATUS, '--provider', 'codex', '--account=personal'])
      expect(personal['ok']).toBe(true)
      expect((JSON.parse(personal['output'] as string) as Payload).current.calls).toBe(1)

      // Not a routing refusal: the command itself rejects the combination.
      expect(await request([...STATUS, '--account', 'business'])).toMatchObject({ ok: false, error: 'exit 1' })
    } finally {
      lines.close()
      child.kill()
      await exited
    }
  })
})
