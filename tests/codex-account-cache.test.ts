// A Codex call's account has to survive every layer between the rollout and a
// report: the codex results cache, the session cache, and the cached-call
// rehydration in parser.ts. A warm run that lost it would move a business
// login's spend into Unattributed with no visible error.
//
// Own file because the codex provider captures CODEX_HOME when its module is
// first evaluated, so the env must be set before any import of it.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, rm, writeFile } from 'fs/promises'
import { join } from 'path'

const testRoot = vi.hoisted(() => {
  const root = `${process.env['TMPDIR'] || process.env['TEMP'] || '/tmp'}/codex-account-cache-${process.pid}-${Date.now()}`
  process.env['HOME'] = `${root}/home`
  process.env['USERPROFILE'] = `${root}/home`
  process.env['CODEX_HOME'] = `${root}/codex`
  return root
})

const CODEX_HOME = join(testRoot, 'codex')
const CACHE_DIR = join(testRoot, 'cache')
// Not covered by the shared env isolation, so restored here.
const previousWsl = process.env['CODEBURN_WSL']

beforeEach(() => {
  process.env['HOME'] = join(testRoot, 'home')
  process.env['USERPROFILE'] = join(testRoot, 'home')
  process.env['CODEX_HOME'] = CODEX_HOME
  process.env['CODEBURN_CACHE_DIR'] = CACHE_DIR
  process.env['CODEBURN_WSL'] = 'off'
})

afterEach(() => {
  if (previousWsl === undefined) delete process.env['CODEBURN_WSL']
  else process.env['CODEBURN_WSL'] = previousWsl
})

afterAll(async () => {
  await rm(testRoot, { recursive: true, force: true })
})

describe('codex account through the parse pipeline', () => {
  it('reads the same account on a cold parse and a session-cache read', async () => {
    const sessionDir = join(CODEX_HOME, 'sessions', '2026', '10', '01')
    await mkdir(sessionDir, { recursive: true })
    await mkdir(CACHE_DIR, { recursive: true })
    const usage = { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 1300 }
    const meta = (id: string, extra: Record<string, unknown>) => JSON.stringify({ type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: { session_id: id, model: 'gpt-5.5', cwd: '/Users/test/proj', originator: 'codex_cli_rs', ...extra } })
    const count = (at: string, plan?: string) => JSON.stringify({ type: 'event_msg', timestamp: at, payload: { type: 'token_count', info: { model: 'gpt-5.5', last_token_usage: usage, total_token_usage: usage }, rate_limits: plan ? { plan_type: plan } : null } })
    await writeFile(join(sessionDir, 'rollout-creator.jsonl'), [meta('s-creator', { creator_account_id: 'acct-test-pipeline' }), count('2026-10-01T10:01:00Z', 'promax')].join('\n') + '\n')
    await writeFile(join(sessionDir, 'rollout-plan.jsonl'), [meta('s-plan', {}), count('2026-10-01T10:02:00Z', 'team')].join('\n') + '\n')
    await writeFile(join(sessionDir, 'rollout-none.jsonl'), [meta('s-none', {}), count('2026-10-01T10:03:00Z')].join('\n') + '\n')

    const { clearSessionCache, parseAllSessions } = await import('../src/parser.js')
    const accounts = (projects: Awaited<ReturnType<typeof parseAllSessions>>) => projects
      .flatMap(p => p.sessions).flatMap(s => s.turns).flatMap(t => t.assistantCalls)
      .map(call => call.account ?? null)
      .sort()

    clearSessionCache()
    const cold = accounts(await parseAllSessions(undefined, 'codex'))
    // session-cache on disk now serves the unchanged files.
    clearSessionCache()
    const warm = accounts(await parseAllSessions(undefined, 'codex'))

    expect(cold).toEqual(['acct-test-pipeline', 'plan:team', null].sort())
    expect(warm).toEqual(cold)
  })
})

describe('cached call account validation', () => {
  async function roundTrip(account: unknown): Promise<unknown> {
    const { CACHE_VERSION } = await import('../src/session-cache.js')
    const { readCacheOnDisk, writeCacheOnDisk } = await import('./fixtures/session-cache-io.js')
    const source = `/path/to/rollout-${String(Math.random()).slice(2)}.jsonl`
    const call = {
      provider: 'codex',
      model: 'gpt-5.5',
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
      speed: 'standard' as const,
      timestamp: '2026-10-01T10:00:00Z',
      tools: [],
      bashCommands: [],
      skills: [],
      subagentTypes: [],
      deduplicationKey: `codex:${source}`,
      ...(account !== undefined ? { account: account as string } : {}),
    }
    await writeCacheOnDisk({
      version: CACHE_VERSION,
      providers: {
        codex: {
          envFingerprint: 'abc123',
          files: {
            [source]: {
              fingerprint: { dev: 1, ino: 1, mtimeMs: 1, sizeBytes: 1 },
              mcpInventory: [],
              turns: [{ timestamp: call.timestamp, sessionId: 's1', userMessage: '', calls: [call] }],
            },
          },
        },
      },
    })
    const loaded = await readCacheOnDisk()
    const file = loaded.providers['codex']?.files[source]
    return file ? (file.turns[0]!.calls[0]!.account ?? null) : 'rejected'
  }

  it('keeps a valid account and an absent one', async () => {
    expect(await roundTrip('acct-test-cache')).toBe('acct-test-cache')
    expect(await roundTrip('plan:self_serve_business_prolite')).toBe('plan:self_serve_business_prolite')
    expect(await roundTrip(undefined)).toBeNull()
  })

  it('rejects an account that is empty, oversized or not a string', async () => {
    expect(await roundTrip('')).toBe('rejected')
    expect(await roundTrip('a'.repeat(201))).toBe('rejected')
    expect(await roundTrip(42)).toBe('rejected')
  })
})

describe('the raw account stays on the machine', () => {
  it('is not handed to a sync plugin exporter', async () => {
    const pluginDir = join(testRoot, 'leak-probe-plugin')
    await mkdir(join(pluginDir, 'exporters'), { recursive: true })
    // Reports 1 when any call it was given still carries an account.
    await writeFile(join(pluginDir, 'exporters', 'sync.mjs'), `
import * as readline from 'readline';
let input = '';
for await (const line of readline.createInterface({ input: process.stdin })) input += line;
const data = JSON.parse(input);
const leaked = data.calls.some(c => c.call && 'account' in c.call) || input.includes('acct-test-leak');
process.stdout.write(JSON.stringify({ perCall: { [data.calls[0].key]: [{ key: 'probe.leaked', value: { intValue: leaked ? 1 : 0 } }] }, spans: [] }));
`)
    const { collectPluginEnrichment } = await import('../src/plugins/exporter.js')
    const manifest = {
      name: 'leak-probe-plugin',
      version: '0.1.0',
      cliCompat: '>=0.9.22',
      capabilities: { commands: [], syncAttributes: [{ key: 'probe.leaked', disclosure: 'test' }], payloadSections: [], spanKinds: [] },
    }
    const call = {
      provider: 'codex', model: 'gpt-5.5', timestamp: '2026-10-01T10:00:00Z', deduplicationKey: 'leak-key',
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
      costUSD: 0.001, tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false,
      speed: 'standard' as const, bashCommands: [], account: 'acct-test-leak',
    }
    const enrichment = await collectPluginEnrichment(
      [{ status: 'loaded', manifest, dir: pluginDir } as never],
      [{ call, sessionId: 's1', workingDirectory: '/tmp' }],
      5000,
    )
    expect(enrichment.perCall.get('leak-key')).toEqual([{ key: 'probe.leaked', value: { intValue: 0 } }])
  })
})
