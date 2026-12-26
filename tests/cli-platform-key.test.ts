import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Each test spawns `tsx src/cli.ts`, which re-transpiles the CLI per spawn.
vi.setConfig({ testTimeout: 180_000 })

// Fake keys only. Every spawn runs with a temp HOME/USERPROFILE and inherits
// CODEBURN_SECRET_STORE=file from the test setup, so keys land in a 0600 file
// under that temp home, never in the developer's real secret store.
const PERSONAL_KEY = 'sk-admin-test-cli-personal-0001'
const PROJECT_KEY = 'sk-proj-test-cli-project-0002'
const ENV_KEY = 'sk-admin-test-cli-env-0003'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

let home: string

function run(args: string[], opts: { input?: string; env?: Record<string, string> } = {}) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    input: opts.input ?? '',
    env: {
      ...process.env,
      HOME: home, USERPROFILE: home,
      CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn'),
      CODEBURN_WSL: 'off',
      TZ: 'UTC',
      ...opts.env,
    },
  })
  const out = { status: result.status, stdout: result.stdout, stderr: result.stderr }
  for (const secret of [PERSONAL_KEY, PROJECT_KEY, ENV_KEY]) {
    expect(out.stdout).not.toContain(secret)
    expect(out.stderr).not.toContain(secret)
  }
  return out
}

const metadataPath = () => join(home, '.config', 'codeburn', 'openai-platform-keys.json')
const configPath = () => join(home, '.config', 'codeburn', 'config.json')

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-cli-platform-key-'))
})

afterEach(async () => {
  await rm(home, { recursive: true, force: true })
})

describe('codeburn platform-key', () => {
  it('names the missing Platform keys when the scoped quota has no rows', () => {
    const result = run(['quota', '--provider', 'openai-platform'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('No OpenAI Platform keys. Add one with: codeburn platform-key set <label>')
  })

  it('sets keys from stdin, lists them by label/kind/source with env winning, and removes them', () => {
    const set = run(['platform-key', 'set', 'personal'], { input: `${PERSONAL_KEY}\nignored second line\n` })
    expect(set.status, set.stderr).toBe(0)
    // The test setup forces the file backend, which is said to be unencrypted,
    // never passed off as the OS secret store.
    expect(set.stdout.trim()).toBe(`Saved OpenAI Platform key "Personal" (admin key, sha256 ${hash12(PERSONAL_KEY)}), UNENCRYPTED in a 0600 file`)
    expect(set.stderr).toMatch(/^codeburn: warning: no OS secret store is available here, so the key is stored unencrypted/)

    const project = run(['platform-key', 'set', 'My Org'], { input: PROJECT_KEY })
    expect(project.status, project.stderr).toBe(0)
    expect(project.stdout.trim()).toBe(`Saved OpenAI Platform key "My Org" (project key, sha256 ${hash12(PROJECT_KEY)}), UNENCRYPTED in a 0600 file`)
    expect(project.stderr).toMatch(/warning: this is not an Admin key \(sk-admin-…\)/)

    // Metadata only: no key in the file the apps can read.
    const metadata = readFileSync(metadataPath(), 'utf-8')
    expect(metadata).not.toContain('sk-')
    expect(JSON.parse(metadata)).toMatchObject({ version: 1, keys: [{ id: 'personal', storage: 'file' }, { id: 'my-org', storage: 'file' }] })

    const listed = run(['platform-key', 'list', '--format', 'json'], { env: { OPENAI_ADMIN_KEY_BUSINESS: ENV_KEY } })
    expect(listed.status, listed.stderr).toBe(0)
    expect(JSON.parse(listed.stdout)).toEqual({
      keys: [
        { id: 'personal', label: 'Personal', keyHash: hash12(PERSONAL_KEY), kind: 'admin', source: 'store', storage: 'file' },
        { id: 'business', label: 'Business', keyHash: hash12(ENV_KEY), kind: 'admin', source: 'env' },
        { id: 'my-org', label: 'My Org', keyHash: hash12(PROJECT_KEY), kind: 'project', source: 'store', storage: 'file' },
      ],
    })

    // An env key with a stored key's id wins.
    const shadowed = run(['platform-key', 'list', '--format', 'json'], { env: { OPENAI_ADMIN_KEY_PERSONAL: ENV_KEY } })
    expect(JSON.parse(shadowed.stdout).keys[0]).toEqual({ id: 'personal', label: 'Personal', keyHash: hash12(ENV_KEY), kind: 'admin', source: 'env' })

    const text = run(['platform-key', 'list'])
    expect(text.stdout).toMatch(/Personal\s+admin key\s+stored, unencrypted file\s+sha256 [0-9a-f]{12}/)

    const removed = run(['platform-key', 'remove', 'Personal'])
    expect(removed.status).toBe(0)
    expect(removed.stdout.trim()).toBe('Removed OpenAI Platform key "Personal"')
    expect(existsSync(join(home, '.config', 'codeburn', 'openai-platform-keys', 'personal.key'))).toBe(false)
    const again = run(['platform-key', 'remove', 'personal'])
    expect(again.status).toBe(0)
    expect(again.stdout.trim()).toBe('No stored OpenAI Platform key "Personal"')
    expect(JSON.parse(run(['platform-key', 'list', '--format', 'json']).stdout).keys.map((k: { id: string }) => k.id)).toEqual(['my-org'])
  })

  it('lists stored Default 2 alongside both default env keys without a shadow warning', () => {
    const env = { OPENAI_ADMIN_KEY: PERSONAL_KEY, OPENAI_ADMIN_KEY_DEFAULT: ENV_KEY }
    const before = JSON.parse(run(['platform-key', 'list', '--format', 'json'], { env }).stdout).keys
    const id = before[1].id
    expect(id).toMatch(/^default-env-[a-f0-9]{32}$/)
    expect(run(['platform-balance', 'set', id, '100', '--as-of', '2026-01-03'], { env }).status).toBe(0)
    const saved = run(['platform-key', 'set', 'Default 2'], { input: PROJECT_KEY, env })
    expect(saved.status, saved.stderr).toBe(0)
    expect(saved.stderr).not.toContain('used instead of the stored key')
    const listed = run(['platform-key', 'list', '--format', 'json'], { env })
    expect(listed.status, listed.stderr).toBe(0)
    expect(JSON.parse(listed.stdout).keys).toMatchObject([
      { id: 'default', label: 'Default', keyHash: hash12(PERSONAL_KEY), source: 'env' },
      { id, label: 'Default', keyHash: hash12(ENV_KEY), source: 'env' },
      { id: 'default-2', label: 'Default 2', keyHash: hash12(PROJECT_KEY), source: 'store', storage: 'file' },
    ])
    const balances = () => JSON.parse(run(['platform-balance', 'list', '--format', 'json'], { env }).stdout).balances
    expect(balances()).toEqual([{ id, label: 'Default', amountUsd: 100, asOf: '2026-01-03' }])
    // The full id also removes an orphan after the alias is unset.
    expect(run(['platform-balance', 'remove', id]).status).toBe(0)
    expect(balances()).toEqual([])
  })

  it('takes the apps\' label rule: 1 to 32 letters, digits, spaces, "_" or "-"', () => {
    const long = run(['platform-key', 'set', 'A'.repeat(33)], { input: `${PERSONAL_KEY}\n` })
    expect(long.status).toBe(1)
    expect(long.stderr).toBe('codeburn: platform-key set: a label is at most 32 characters (this one has 33).\n')
    const odd = run(['platform-key', 'set', 'Org.2'], { input: `${PERSONAL_KEY}\n` })
    expect(odd.status).toBe(1)
    expect(odd.stderr).toMatch(/a label is 1 to 32 letters, digits, spaces, "_" or "-"/)
    const balance = run(['platform-balance', 'set', 'B'.repeat(40), '5'])
    expect(balance.status).toBe(1)
    expect(balance.stderr).toMatch(/platform-balance set: a label is at most 32 characters \(this one has 40\)/)
    expect(existsSync(metadataPath())).toBe(false)
    expect(existsSync(configPath())).toBe(false)

    const ok = run(['platform-key', 'set', 'Org 2'], { input: `${PERSONAL_KEY}\n` })
    expect(ok.status, ok.stderr).toBe(0)
    expect(JSON.parse(readFileSync(metadataPath(), 'utf-8')).keys.map((k: { id: string }) => k.id)).toEqual(['org-2'])
  })

  it('refuses a value that is not an OpenAI key, or no key at all, and saves nothing', () => {
    const bad = run(['platform-key', 'set', 'personal'], { input: 'not-a-key\n' })
    expect(bad.status).toBe(1)
    expect(bad.stderr).toMatch(/not an OpenAI key/)
    const empty = run(['platform-key', 'set', 'personal'], { input: '' })
    expect(empty.status).toBe(1)
    expect(empty.stderr).toMatch(/no key given/)
    expect(existsSync(metadataPath())).toBe(false)
  })
})

describe('codeburn platform-balance', () => {
  it('keeps duplicate environment labels separate even when the generated id exceeds the label limit', () => {
    const suffix = 'A'.repeat(32)
    const env = { [`OPENAI_ADMIN_KEY_${suffix}`]: PERSONAL_KEY, [`OPENAI_ADMIN_KEY_${suffix}_`]: ENV_KEY }
    const first = suffix.toLowerCase()
    const listed = JSON.parse(run(['platform-key', 'list', '--format', 'json'], { env }).stdout).keys
    const second = listed.find((k: { keyHash: string }) => k.keyHash === hash12(ENV_KEY)).id
    expect(second).not.toBe(first)
    expect(second.length).toBeGreaterThan(32)
    expect(second.length).toBeLessThanOrEqual(64)
    const label = 'A' + 'a'.repeat(31)
    const initial = run(['platform-balance', 'set', label, '10', '--as-of', '2026-01-03'], { env })
    expect(initial.status, initial.stderr).toBe(0)
    const saved = run(['platform-balance', 'set', second, '75', '--as-of', '2026-01-04'], { env })
    expect(saved.status, saved.stderr).toBe(0)
    expect(saved.stdout).toContain(`Saved OpenAI Platform balance "${label}"`)
    const entries = () => JSON.parse(readFileSync(configPath(), 'utf-8')).openaiPlatformBalances
    const original = { amountUsd: 10, asOf: '2026-01-03' }
    expect(entries()).toEqual({ [first]: original, [second]: { amountUsd: 75, asOf: '2026-01-04' } })
    expect(JSON.parse(run(['platform-balance', 'list', '--format', 'json'], { env }).stdout).balances).toEqual(expect.arrayContaining([
      { id: first, label, ...original },
      { id: second, label, amountUsd: 75, asOf: '2026-01-04' },
    ]))
    const removed = run(['platform-balance', 'remove', second], { env })
    expect(removed.stdout.trim()).toBe(`Removed OpenAI Platform balance "${label}"`)
    expect(entries()).toEqual({ [first]: original })
  })

  it('sets and removes the remaining Default alias by label without touching the orphaned default balance', () => {
    const env = { OPENAI_ADMIN_KEY_DEFAULT: ENV_KEY }
    const both = { ...env, OPENAI_ADMIN_KEY: PERSONAL_KEY }
    const balances = () => JSON.parse(run(['platform-balance', 'list', '--format', 'json'], { env }).stdout).balances
    expect(run(['platform-balance', 'set', 'Default', '100'], { env: both }).status).toBe(0)
    expect(run(['platform-balance', 'set', 'Default', '70'], { env }).status).toBe(0)
    expect(balances()).toMatchObject([
      { id: expect.stringMatching(/^default-env-[a-f0-9]{32}$/), amountUsd: 70 },
      { id: 'default', amountUsd: 100 },
    ])
    expect(run(['platform-balance', 'remove', 'Default'], { env }).status).toBe(0)
    expect(balances()).toMatchObject([{ id: 'default', amountUsd: 100 }])
    expect(run(['platform-balance', 'remove', 'default'], { env }).status).toBe(0)
    expect(balances()).toEqual([])
  })

  it('accepts a unique alias label and refuses to choose between noncanonical spellings', () => {
    const env = { OPENAI_ADMIN_KEY_TEAM_: PERSONAL_KEY }
    const [key] = JSON.parse(run(['platform-key', 'list', '--format', 'json'], { env }).stdout).keys
    expect(run(['platform-balance', 'set', 'Team', '10'], { env }).status).toBe(0)
    // A window that listed the canonical key before it disappeared still
    // sends its literal id. It must not update or remove the remaining alias.
    expect(run(['platform-balance', 'remove', 'team'], { env }).stdout).toContain('No OpenAI Platform balance')
    expect(run(['platform-balance', 'set', 'team', '30'], { env }).stderr).toContain('no OpenAI Platform key')
    const both = { ...env, OPENAI_ADMIN_KEY_TEAM__: ENV_KEY }
    for (const action of [['set', 'Team', '20'], ['remove', 'Team']]) {
      const result = run(['platform-balance', ...action], { env: both })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('platform-key list --format json')
    }
    expect(run(['platform-balance', 'remove', 'team'], { env }).stdout).toContain('Removed OpenAI Platform balance')
    const list = JSON.parse(run(['platform-balance', 'list', '--format', 'json'], { env: both }).stdout)
    expect(list.balances).toMatchObject([{ id: key.id, amountUsd: 10 }])
    expect(run(['platform-balance', 'remove', 'Team'], { env }).stdout).toContain('Removed OpenAI Platform balance "Team"')
  })

  it('keeps unconfirmed old numbered balances visible and removable until explicitly set again', () => {
    const env = { OPENAI_ADMIN_KEY: PERSONAL_KEY, OPENAI_ADMIN_KEY_DEFAULT: ENV_KEY, OPENAI_ADMIN_KEY_DEFAULT_2: PROJECT_KEY }
    const entry = { amountUsd: 100, asOf: '2026-01-03' }
    expect(run(['platform-balance', 'set', 'Default 2', '100'], { env }).status).toBe(0)
    writeFileSync(configPath(), JSON.stringify({ openaiPlatformBalances: { 'default-2': entry, 'default-12': entry } }))
    const balances = () => JSON.parse(run(['platform-balance', 'list', '--format', 'json'], { env }).stdout).balances
    expect(balances()).toEqual([
      { id: 'default-2', label: 'Default 2', ...entry, needsConfirmation: true },
      { id: 'default-12', label: 'Default 12', ...entry, needsConfirmation: true },
    ])
    expect(run(['platform-balance', 'list'], { env }).stdout).toContain('Unassigned balance (default-2)')
    expect(run(['platform-balance', 'remove', 'default-12'], { env }).status).toBe(0)
    expect(run(['platform-balance', 'set', 'Default 2', '40', '--as-of', entry.asOf], { env }).status).toBe(0)
    expect(balances()).toEqual([{ id: 'default-2', label: 'Default 2', amountUsd: 40, asOf: entry.asOf }])
  })

  it('sets, lists and removes a balance entry in config.json', () => {
    const set = run(['platform-balance', 'set', 'personal', '25.5', '--as-of', '2026-10-01', '--expires', '2026-12-31'])
    expect(set.status, set.stderr).toBe(0)
    expect(set.stdout.trim()).toBe('Saved OpenAI Platform balance "Personal": $25.50 as of 2026-10-01, expires 2026-12-31')
    // No key labelled Personal yet: said, not refused.
    expect(set.stderr).toMatch(/no OpenAI Platform key is labelled "Personal"/)

    const today = run(['platform-balance', 'set', 'Business', '10'])
    expect(today.status, today.stderr).toBe(0)
    const todayUtc = new Date().toISOString().slice(0, 10)

    expect(JSON.parse(readFileSync(configPath(), 'utf-8')).openaiPlatformBalances).toEqual({
      personal: { amountUsd: 25.5, asOf: '2026-10-01', expiresAt: '2026-12-31' },
      business: { amountUsd: 10, asOf: todayUtc },
    })
    const listed = run(['platform-balance', 'list', '--format', 'json'])
    expect(JSON.parse(listed.stdout)).toEqual({
      balances: [
        { id: 'business', label: 'Business', amountUsd: 10, asOf: todayUtc },
        { id: 'personal', label: 'Personal', amountUsd: 25.5, asOf: '2026-10-01', expiresAt: '2026-12-31' },
      ],
    })

    expect(run(['platform-balance', 'remove', 'personal']).stdout.trim()).toBe('Removed OpenAI Platform balance "Personal"')
    const again = run(['platform-balance', 'remove', 'personal'])
    expect(again.status).toBe(0)
    expect(again.stdout.trim()).toBe('No OpenAI Platform balance "Personal"')
    expect(JSON.parse(run(['platform-balance', 'list', '--format', 'json']).stdout).balances.map((b: { id: string }) => b.id)).toEqual(['business'])
  })

  it.each([
    [['abc'], /amount must be a number/],
    [['0'], /amount must be a number/],
    [['1e3'], /amount must be a number/],
    [['5', '--as-of', '2026-02-30'], /--as-of must be a date/],
    [['5', '--as-of', '2026-10-10', '--expires', '2026-10-01'], /--expires is before --as-of/],
  ])('refuses %j', (rest, message) => {
    const out = run(['platform-balance', 'set', 'personal', ...rest])
    expect(out.status).toBe(1)
    expect(out.stderr).toMatch(message)
    expect(existsSync(configPath())).toBe(false)
  })
})
