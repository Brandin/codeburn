import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 180_000 })

const KEY = 'crsr_test_cli_grok_build_key_0001'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

let home: string

function run(args: string[], opts: { input?: string } = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: opts.input ?? '',
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      CODEBURN_WSL: 'off',
      TZ: 'UTC',
    },
  })
  expect(result.stdout).not.toContain(KEY)
  expect(result.stderr).not.toContain(KEY)
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-grok-key-'))
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn grok-key', () => {
  it('names the missing Grok Build keys when the scoped quota has no rows', () => {
    const result = run(['quota', '--provider', 'grok-build'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('No Grok Build keys. Add one with: codeburn grok-key set <label>')
  })

  it('saves a piped key, lists only the hash, and removes it', () => {
    const set = run(['grok-key', 'set', 'P1'], { input: `${KEY}\n` })
    expect(set.status, set.stderr).toBe(0)
    expect(set.stdout.trim()).toBe(`Saved Grok Build key "P1" (sha256 ${hash12(KEY)}), UNENCRYPTED in a 0600 file`)

    const metadata = readFileSync(join(home, '.config', 'codeburn', 'grok-build-keys.json'), 'utf-8')
    expect(metadata).not.toContain(KEY)
    expect(JSON.parse(metadata)).toMatchObject({ version: 1, keys: [{ id: 'p1', label: 'P1', storage: 'file' }] })

    const listed = run(['grok-key', 'list', '--format', 'json'])
    expect(listed.status, listed.stderr).toBe(0)
    expect(JSON.parse(listed.stdout)).toEqual({
      keys: [{ id: 'p1', label: 'P1', keyHash: hash12(KEY), source: 'store', storage: 'file' }],
    })

    const removed = run(['grok-key', 'remove', 'P1'])
    expect(removed.status).toBe(0)
    expect(removed.stdout.trim()).toBe('Removed Grok Build key "P1"')
    expect(existsSync(join(home, '.config', 'codeburn', 'grok-build-keys', 'p1.key'))).toBe(false)
  })
})
