// A second Codex login can keep its rollouts in a tree of its own, or (the
// common case) link its sessions/ back into ~/.codex. The production walk adds
// the first and must add nothing for the second: no source, and no directory
// under the linked home is even listed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { symlinkSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const readdirCalls: string[] = []
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>()
  return {
    ...actual,
    readdir: ((path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
      readdirCalls.push(String(path))
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (actual.readdir as any)(path, ...rest)
    }) as typeof actual.readdir,
  }
})

import { clearCodexMemCaches } from '../src/codex-cache.js'
import { createCodexProvider } from '../src/providers/codex.js'
import { setHome } from './setup/home.js'

let root: string
// Not covered by the shared env isolation, so restored here.
const previousWsl = process.env['CODEBURN_WSL']

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-account-homes-'))
  setHome(root)
  delete process.env['CODEX_HOME']
  process.env['CODEBURN_WSL'] = 'off'
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  readdirCalls.length = 0
  clearCodexMemCaches()
})

afterEach(async () => {
  if (previousWsl === undefined) delete process.env['CODEBURN_WSL']
  else process.env['CODEBURN_WSL'] = previousWsl
  await rm(root, { recursive: true, force: true })
})

const linkDir = (target: string, link: string) => symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')
const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

async function rollout(home: string, name: string, where: 'dated' | 'archived' = 'dated'): Promise<string> {
  const dir = where === 'dated' ? join(home, 'sessions', '2026', '10', '01') : join(home, 'archived_sessions')
  await mkdir(dir, { recursive: true })
  const path = join(dir, name)
  await writeFile(path, JSON.stringify({ type: 'session_meta', timestamp: '2026-10-01T10:00:00Z', payload: { session_id: name, cwd: '/Users/test/proj' } }) + '\n')
  return path
}

async function login(home: string): Promise<void> {
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'auth.json'), '{}\n')
}

async function discovered(): Promise<string[]> {
  return (await createCodexProvider().discoverSessions()).map(source => source.path)
}

async function probed(): Promise<string[]> {
  return (await createCodexProvider().probeRoots!()).map(probe => probe.path)
}

describe('codex walk over extra login homes', () => {
  it('adds nothing, and lists nothing, for a login whose trees link into ~/.codex', async () => {
    const primary = join(root, '.codex')
    const business = join(root, '.codex_business')
    const dated = await rollout(primary, 'rollout-2026-10-01T10-00-00-a.jsonl')
    const archived = await rollout(primary, 'rollout-2026-10-01T10-00-00-b.jsonl', 'archived')
    await login(business)
    linkDir(join(primary, 'sessions'), join(business, 'sessions'))
    linkDir(join(primary, 'archived_sessions'), join(business, 'archived_sessions'))

    expect(await discovered()).toEqual([dated, archived])
    expect(await probed()).toEqual([join(primary, 'sessions'), join(primary, 'archived_sessions')])
    expect(readdirCalls.filter(path => fold(path).startsWith(fold(business)))).toEqual([])
  })

  it('walks a login with its own trees after ~/.codex, leaving rollouts ~/.codex already has', async () => {
    const primary = join(root, '.codex')
    const business = join(root, '.codex_business')
    const shared = await rollout(primary, 'rollout-2026-10-01T10-00-00-shared.jsonl')
    const compressed = await rollout(primary, 'rollout-2026-10-01T10-00-00-pair.jsonl')
    await login(business)
    await rollout(business, 'rollout-2026-10-01T10-00-00-shared.jsonl')
    // Same session in the other form: ~/.codex keeps it, and it is never read.
    await mkdir(join(business, 'sessions', '2026', '10', '01'), { recursive: true })
    await writeFile(join(business, 'sessions', '2026', '10', '01', 'rollout-2026-10-01T10-00-00-pair.jsonl.zst'), 'not zstd')
    const own = await rollout(business, 'rollout-2026-10-01T11-00-00-own.jsonl')

    expect(await discovered()).toEqual([compressed, shared, own])
    // The business home has no archived_sessions/, so only its sessions/ is probed.
    expect(await probed()).toEqual([join(primary, 'sessions'), join(primary, 'archived_sessions'), join(business, 'sessions')])
  })

  it('walks two linked extra homes once', async () => {
    const alpha = join(root, '.codex-alpha')
    const beta = join(root, '.codex-beta')
    await login(alpha)
    await login(beta)
    const own = await rollout(alpha, 'rollout-2026-10-01T10-00-00-alpha.jsonl')
    linkDir(join(alpha, 'sessions'), join(beta, 'sessions'))

    expect(await discovered()).toEqual([own])
    expect(await probed()).toEqual([join(root, '.codex', 'sessions'), join(root, '.codex', 'archived_sessions'), join(alpha, 'sessions')])
  })

  it('skips a sibling with no login, and walks a configured home without one', async () => {
    await rollout(join(root, '.codex-backup'), 'rollout-2026-10-01T10-00-00-backup.jsonl')
    const work = join(root, 'work-codex')
    const own = await rollout(work, 'rollout-2026-10-01T10-00-00-work.jsonl')
    await mkdir(join(root, '.config', 'codeburn'), { recursive: true })
    await writeFile(join(root, '.config', 'codeburn', 'config.json'), JSON.stringify({ codexHomes: ['~/work-codex'] }))

    expect(await discovered()).toEqual([own])
  })

  it('never walks the real siblings from an explicit-dir factory', async () => {
    const primary = join(root, '.codex')
    const own = await rollout(primary, 'rollout-2026-10-01T10-00-00-a.jsonl')
    const business = join(root, '.codex_business')
    await login(business)
    await rollout(business, 'rollout-2026-10-01T10-00-00-business.jsonl')

    const provider = createCodexProvider(primary)
    expect((await provider.discoverSessions()).map(source => source.path)).toEqual([own])
    expect((await provider.probeRoots!()).map(probe => probe.path)).toEqual([join(primary, 'sessions'), join(primary, 'archived_sessions')])
  })

  it('still does not re-add ~/.codex when CODEX_HOME points elsewhere', async () => {
    await rollout(join(root, '.codex'), 'rollout-2026-10-01T10-00-00-default.jsonl')
    const alt = join(root, 'alt-codex')
    const altRollout = await rollout(alt, 'rollout-2026-10-01T10-00-00-alt.jsonl')
    const business = join(root, '.codex_business')
    await login(business)
    const businessRollout = await rollout(business, 'rollout-2026-10-01T10-00-00-business.jsonl')
    process.env['CODEX_HOME'] = alt

    expect(await discovered()).toEqual([altRollout, businessRollout])
  })
})
