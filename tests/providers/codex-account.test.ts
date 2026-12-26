// Each Codex call carries the login it was billed to, so reports can split a
// personal and a business login whose rollouts share one ~/.codex/sessions.
// The rollout's session_meta names its creator; older rollouts only say which
// plan each token_count ran under, which is the fallback key.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { appendFile, mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'
import zlib from 'zlib'

import { createCodexProvider, parseCodexFileFull } from '../../src/providers/codex.js'
import { clearCodexMemCaches, codexCacheFileName, withCodexCacheDirectory } from '../../src/codex-cache.js'
import { LARGE_STREAM_LINE_BYTES } from '../../src/fs-utils.js'
import { callAccountKey, MAX_CALL_ACCOUNT_LENGTH, type ParsedProviderCall } from '../../src/providers/types.js'

const CREATOR = 'acct-test-creator-0001'

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), 'codex-account-'))
  clearCodexMemCaches()
})

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

function meta(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'session_meta',
    timestamp: '2026-10-01T10:00:00Z',
    payload: { session_id: 'sess-acct', cwd: '/Users/test/proj', originator: 'codex-cli', model: 'gpt-5.5', ...extra },
  })
}

function started(at: string): string {
  return JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'task_started' } })
}

function userMessage(text: string, at: string): string {
  return JSON.stringify({ type: 'response_item', timestamp: at, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
}

function rateLimits(plan: string | undefined): Record<string, unknown> {
  return { limit_id: 'codex', primary: { used_percent: 4, window_minutes: 300 }, credits: null, ...(plan ? { plan_type: plan } : {}) }
}

function tokenCount(at: string, total: number, opts: { plan?: string; rateLimits?: unknown; extra?: Record<string, unknown> } = {}): string {
  const last = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0, total_tokens: 120 }
  return JSON.stringify({
    type: 'event_msg',
    timestamp: at,
    payload: {
      type: 'token_count',
      info: { last_token_usage: last, total_token_usage: { ...last, total_tokens: total } },
      ...(opts.extra ?? {}),
      rate_limits: opts.rateLimits !== undefined ? opts.rateLimits : rateLimits(opts.plan),
    },
  })
}

function usageRecord(at: string, responseId: string): string {
  return JSON.stringify({
    type: 'token_usage_record',
    timestamp: at,
    payload: { response_id: responseId, usage: { input_tokens: 80, output_tokens: 10 } },
  })
}

async function writeRollout(dir: string, name: string, lines: string[]): Promise<string> {
  const dayDir = join(dir, 'sessions', '2026', '10', '01')
  await mkdir(dayDir, { recursive: true })
  const path = join(dayDir, name)
  await writeFile(path, lines.join('\n') + '\n')
  return path
}

async function parseAll(dir = tmpDir): Promise<ParsedProviderCall[]> {
  return withCodexCacheDirectory(join(tmpDir, 'cache'), async () => {
    const provider = createCodexProvider(dir)
    const seenKeys = new Set<string>()
    const calls: ParsedProviderCall[] = []
    for (const source of await provider.discoverSessions()) {
      for await (const call of provider.createSessionParser(source, seenKeys).parse()) calls.push(call)
    }
    return calls
  })
}

describe('codex account attribution', () => {
  it('stamps measured and estimated calls with the rollout creator', async () => {
    await writeRollout(tmpDir, 'rollout-creator.jsonl', [
      meta({ creator_account_id: CREATOR, creator_user_id: 'user-test-0001' }),
      started('2026-10-01T10:00:01Z'),
      userMessage('first', '2026-10-01T10:00:02Z'),
      // The creator wins over the plan the rate limits report.
      tokenCount('2026-10-01T10:00:03Z', 120, { plan: 'promax' }),
      started('2026-10-01T10:01:00Z'),
      userMessage('estimated turn', '2026-10-01T10:01:01Z'),
      // Since 0.9.29 a rate-limit ping estimates a call only after the assistant responds.
      JSON.stringify({
        type: 'response_item', timestamp: '2026-10-01T10:01:01.500Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Here is the result.' }] },
      }),
      JSON.stringify({ type: 'event_msg', timestamp: '2026-10-01T10:01:02Z', payload: { type: 'token_count', info: null } }),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(2)
    expect(calls[1]!.costIsEstimated).toBe(true)
    expect(calls[1]!.outputTokens).toBeGreaterThan(0)
    expect(calls.map(call => call.account)).toEqual([CREATOR, CREATOR])
  })

  it('stamps usage-record calls with the creator', async () => {
    await writeRollout(tmpDir, 'rollout-record.jsonl', [
      meta({ creator_account_id: CREATOR }),
      started('2026-10-01T10:00:01Z'),
      usageRecord('2026-10-01T10:00:02Z', 'resp-1'),
      tokenCount('2026-10-01T10:00:03Z', 90, { plan: 'promax' }),
    ])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.account).toBe(CREATOR)
  })

  it('reads the creator at payload depth 1 from an oversized session_meta', async () => {
    // A same-name key nested in base_instructions comes first in the line; the
    // compact decoder must not take it.
    const line = meta({
      base_instructions: { text: 'x'.repeat(LARGE_STREAM_LINE_BYTES + 8 * 1024), creator_account_id: 'acct-decoy' },
      creator_account_id: CREATOR,
    })
    expect(Buffer.byteLength(line)).toBeGreaterThan(LARGE_STREAM_LINE_BYTES)
    expect(line.indexOf('acct-decoy')).toBeLessThan(line.indexOf(CREATOR))
    await writeRollout(tmpDir, 'rollout-oversized.jsonl', [line, tokenCount('2026-10-01T10:00:03Z', 120)])
    const calls = await parseAll()
    expect(calls.map(call => call.account)).toEqual([CREATOR])
  })

  it('ignores a creator id that is not a usable key', async () => {
    await writeRollout(tmpDir, 'rollout-bad-creator.jsonl', [
      meta({ creator_account_id: 42 }),
      tokenCount('2026-10-01T10:00:03Z', 120, { plan: 'plus' }),
    ])
    await writeRollout(tmpDir, 'rollout-long-creator.jsonl', [
      meta({ session_id: 'sess-long', creator_account_id: 'a'.repeat(MAX_CALL_ACCOUNT_LENGTH + 1) }),
      tokenCount('2026-10-01T10:00:04Z', 130),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.account).sort()).toEqual([undefined, 'plan:plus'].sort())
  })

  it('falls back to the plan a legacy token_count reports', async () => {
    await writeRollout(tmpDir, 'rollout-plan.jsonl', [
      meta(),
      tokenCount('2026-10-01T10:00:03Z', 120, { plan: 'plus' }),
      // A token_count without a plan keeps the last one.
      tokenCount('2026-10-01T10:00:04Z', 240, { rateLimits: null }),
      tokenCount('2026-10-01T10:00:05Z', 360, { plan: 'team' }),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.account)).toEqual(['plan:plus', 'plan:plus', 'plan:team'])
  })

  it('gives a usage record decoded before its plan-carrying twin the plan of its task', async () => {
    await writeRollout(tmpDir, 'rollout-record-plan.jsonl', [
      meta(),
      started('2026-10-01T10:00:01Z'),
      usageRecord('2026-10-01T10:00:02Z', 'resp-1'),
      tokenCount('2026-10-01T10:00:03Z', 90, { plan: 'self_serve_business_prolite' }),
      started('2026-10-01T10:01:00Z'),
      usageRecord('2026-10-01T10:01:02Z', 'resp-2'),
      tokenCount('2026-10-01T10:01:03Z', 180, { plan: 'self_serve_business_prolite' }),
    ])
    const calls = await parseAll()
    expect(calls.map(call => call.account)).toEqual(['plan:self_serve_business_prolite', 'plan:self_serve_business_prolite'])
  })

  const switchingPlans = [
    meta(),
    started('2026-10-01T10:00:01Z'),
    usageRecord('2026-10-01T10:00:02Z', 'resp-1'),
    tokenCount('2026-10-01T10:00:03Z', 90, { plan: 'plus' }),
    started('2026-10-01T10:01:00Z'),
    usageRecord('2026-10-01T10:01:02Z', 'resp-2'),
    tokenCount('2026-10-01T10:01:03Z', 180, { plan: 'team' }),
  ]

  it('uses the plan of each response across a task change and an append', async () => {
    const path = await writeRollout(tmpDir, 'rollout-switch.jsonl', switchingPlans.slice(0, -1))
    // Until the twin arrives, the interrupted response inherits the last known plan.
    expect((await parseAll()).map(call => call.account)).toEqual(['plan:plus', 'plan:plus'])

    await appendFile(path, [
      switchingPlans.at(-1)!,
      usageRecord('2026-10-01T10:01:04Z', 'resp-3'),
      tokenCount('2026-10-01T10:01:05Z', 270, { plan: 'plus' }),
    ].join('\n') + '\n')
    const resumed = await parseAll()
    expect(resumed.map(call => call.account)).toEqual(['plan:plus', 'plan:team', 'plan:plus'])
    clearCodexMemCaches()
    expect(await parseAll()).toEqual(resumed)
  })

  it('re-reads an unchanged rollout when a v28 result assigns both tasks to Plus', async () => {
    const path = await writeRollout(tmpDir, 'rollout-v28.jsonl', switchingPlans)
    const { calls, write } = await parseCodexFileFull({ path, project: 'proj', provider: 'codex' }, new Set())
    // Keep an exact fingerprint match so the old results would bypass the parser.
    calls[1]!.account = 'plan:plus'
    const cache = join(tmpDir, 'cache')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, codexCacheFileName(28)), JSON.stringify({
      version: 28,
      files: { [path]: { ...write!.fingerprint, project: 'proj', calls } },
    }))

    expect((await parseAll()).map(call => call.account)).toEqual(['plan:plus', 'plan:team'])
  })

  it('leaves a call with neither creator nor plan unattributed', async () => {
    await writeRollout(tmpDir, 'rollout-none.jsonl', [meta(), tokenCount('2026-10-01T10:00:03Z', 120, { rateLimits: null })])
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toHaveProperty('account')
  })

  it('reads the plan from an oversized token_count, and never past a null rate_limits', async () => {
    const padding = { padding: 'x'.repeat(LARGE_STREAM_LINE_BYTES + 1024) }
    const withPlan = tokenCount('2026-10-01T10:00:03Z', 120, { plan: 'plus', extra: padding })
    // rate_limits is null and a later field quotes a plan_type: not this login's.
    const nullLimits = JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-10-01T10:00:04Z',
      payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 }, total_token_usage: { input_tokens: 5, output_tokens: 5, total_tokens: 130 } },
        ...padding,
        rate_limits: null,
        trailer: { plan_type: 'decoy' },
      },
    })
    expect(Buffer.byteLength(withPlan)).toBeGreaterThan(LARGE_STREAM_LINE_BYTES)
    expect(Buffer.byteLength(nullLimits)).toBeGreaterThan(LARGE_STREAM_LINE_BYTES)
    await writeRollout(tmpDir, 'rollout-compact-plan.jsonl', [meta(), withPlan, nullLimits])
    const calls = await parseAll()
    expect(calls.map(call => call.account)).toEqual(['plan:plus', 'plan:plus'])
  })

  it('serves the account back from the codex results cache', async () => {
    await writeRollout(tmpDir, 'rollout-cached.jsonl', [meta({ creator_account_id: CREATOR }), tokenCount('2026-10-01T10:00:03Z', 120)])
    const cold = await parseAll()
    const warm = await parseAll()
    expect(warm).toEqual(cold)
    expect(warm[0]!.account).toBe(CREATOR)
  })
})

describe('callAccountKey', () => {
  it('accepts a non-empty string up to the cache limit', () => {
    expect(callAccountKey(CREATOR)).toBe(CREATOR)
    expect(callAccountKey('a'.repeat(MAX_CALL_ACCOUNT_LENGTH))).toHaveLength(MAX_CALL_ACCOUNT_LENGTH)
    expect(callAccountKey('a'.repeat(MAX_CALL_ACCOUNT_LENGTH + 1))).toBeUndefined()
    expect(callAccountKey('')).toBeUndefined()
    expect(callAccountKey(7)).toBeUndefined()
    expect(callAccountKey(null)).toBeUndefined()
  })
})

describe.skipIf(typeof (zlib as { zstdCompressSync?: unknown }).zstdCompressSync !== 'function')('codex account attribution - .jsonl.zst', () => {
  it('reads the creator from a compressed rollout with an oversized session_meta', async () => {
    const lines = [
      meta({ base_instructions: { text: 'x'.repeat(100_000) }, creator_account_id: CREATOR }),
      tokenCount('2026-10-01T10:00:03Z', 120, { plan: 'promax' }),
    ]
    const plain = await writeRollout(tmpDir, 'rollout-2026-10-01T10-00-00-zst.jsonl', lines)
    await writeFile(plain + '.zst', (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
    await rm(plain)
    const calls = await parseAll()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.account).toBe(CREATOR)
  })

  it('falls back to the plan in a compressed rollout without a creator', async () => {
    const lines = [meta(), started('2026-10-01T10:00:01Z'), usageRecord('2026-10-01T10:00:02Z', 'resp-z'), tokenCount('2026-10-01T10:00:03Z', 90, { plan: 'team' })]
    const plain = await writeRollout(tmpDir, 'rollout-2026-10-01T10-00-00-zplan.jsonl', lines)
    await writeFile(plain + '.zst', (zlib as unknown as { zstdCompressSync(b: Buffer): Buffer }).zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
    await rm(plain)
    const calls = await parseAll()
    expect(calls.map(call => call.account)).toEqual(['plan:team'])
  })
})
