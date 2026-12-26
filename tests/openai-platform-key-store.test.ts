import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { GrokBuildKeyError, readStoredGrokBuildKeys, removeGrokBuildKey, saveGrokBuildKey } from '../src/providers/grok-build-keys.js'
import {
  OPENAI_PLATFORM_ACCESS_DENIED,
  OPENAI_PLATFORM_FETCH_TTL_MS,
  OpenAIPlatformKeyError,
  clearOpenAIPlatformIssues,
  clearOpenAIPlatformKeyMemo,
  getOpenAIPlatformKeys,
  openAIPlatformEnvFingerprint,
  openAIPlatformIssues,
  openAIPlatformKeysMetadataPath,
  openAIPlatformLabelProblem,
  readOpenAIPlatformKeyValue,
  readStoredOpenAIPlatformKeys,
  recordOpenAIPlatformIssue,
  removeOpenAIPlatformKey,
  saveOpenAIPlatformKey,
  type OpenAIPlatformKeyStoreOptions,
} from '../src/providers/openai-platform-keys.js'
import { openaiPlatform } from '../src/providers/openai-platform.js'
import { openSecretStore, type SecretCommand, type SecretRunner, type SecretStorageMethod, type SecretStore, type SecretStoreSpec } from '../src/secret-store.js'
import { computeEnvFingerprint } from '../src/session-cache.js'
import { setHome } from './setup/home.js'

// Fake keys only. Stores are in-memory fakes or the file backend under a temp
// dir: no real Keychain, DPAPI or ~/.config is read or written.
const PERSONAL = 'sk-admin-test-store-personal-111'
const BUSINESS = 'sk-admin-test-store-business-222'
const PROJECT = 'sk-proj-test-store-project-333'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

type MemoryVault = {
  secrets: Map<string, string>
  reads: number
  opts: Required<Pick<OpenAIPlatformKeyStoreOptions, 'createStore' | 'openStore'>>
}

/** One map of secrets per backend name, reads counted. */
function memoryVault(method: SecretStorageMethod = 'dpapi'): MemoryVault {
  const vault: MemoryVault = { secrets: new Map(), reads: 0, opts: undefined as never }
  const make = (spec: SecretStoreSpec, m: SecretStorageMethod): SecretStore => {
    const id = `${m}|${spec.service}|${spec.account}`
    return {
      store: secret => { vault.secrets.set(id, secret) },
      retrieve: () => { vault.reads++; return vault.secrets.get(id) ?? null },
      retrieveAsync: async () => { vault.reads++; return vault.secrets.get(id) ?? null },
      delete: () => { vault.secrets.delete(id) },
      method: () => m,
    }
  }
  vault.opts = { createStore: spec => make(spec, method), openStore: make }
  return vault
}

let dir: string
let metadataPath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeburn-key-store-'))
  metadataPath = join(dir, 'openai-platform-keys.json')
  clearOpenAIPlatformKeyMemo()
  clearOpenAIPlatformIssues()
})

afterEach(() => {
  clearOpenAIPlatformKeyMemo()
  clearOpenAIPlatformIssues()
  rmSync(dir, { recursive: true, force: true })
})

describe.each([
  { provider: 'OpenAI Platform', save: saveOpenAIPlatformKey, remove: removeOpenAIPlatformKey, read: readStoredOpenAIPlatformKeys, error: OpenAIPlatformKeyError },
  { provider: 'Grok Build', save: saveGrokBuildKey, remove: removeGrokBuildKey, read: readStoredGrokBuildKeys, error: GrokBuildKeyError },
])('$provider key mutations', ({ save, remove, read, error }) => {
  it('keeps the second secret and its metadata when the first verification yields', async () => {
    const vault = memoryVault()
    const opts = { metadataPath, ...vault.opts, env: {} }
    const first = save('My Org', PERSONAL, {
      ...opts,
      createStore: spec => {
        const store = vault.opts.createStore(spec)
        // Without serialization the second save commits before this one
        // checks its result and deletes what it believes is a bad write.
        return { ...store, retrieveAsync: async () => { await Promise.resolve(); return store.retrieve() } }
      },
    })
    const results = await Promise.allSettled([first, save('my_org', BUSINESS, opts)])
    expect([...vault.secrets.values()]).toEqual([BUSINESS])
    expect(read(metadataPath)).toMatchObject([{ id: 'my-org', keyHash: hash12(BUSINESS) }])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled'])
    expect(existsSync(`${metadataPath}.lock`)).toBe(false)
  })

  it('does not republish a removed row when an overlapping replacement finishes', async () => {
    const vault = memoryVault()
    const opts = { metadataPath, ...vault.opts, env: {} }
    await save('Personal', PERSONAL, opts)
    const [, removed] = await Promise.all([save('Personal', BUSINESS, opts), remove('Personal', opts)])
    expect(removed).toEqual({ id: 'personal', removed: true })
    expect(vault.secrets.size).toBe(0)
    expect(read(metadataPath)).toEqual([])
  })

  it('leaves a successor’s lock, key and metadata alone if ownership changes during verification', async () => {
    const vault = memoryVault()
    const opts = { metadataPath, ...vault.opts, env: {} }
    const original = await save('Personal', BUSINESS, opts)
    const successor = JSON.stringify({ pid: process.pid, token: 'successor', at: Date.now() })
    const replaced = save('Personal', PERSONAL, {
      ...opts,
      createStore: spec => {
        const store = vault.opts.createStore(spec)
        return {
          ...store,
          retrieveAsync: async () => {
            // Simulate takeover by a CLI restoring the original value.
            writeFileSync(`${metadataPath}.lock`, successor)
            store.store(BUSINESS)
            return store.retrieve()
          },
        }
      },
    })
    await expect(replaced).rejects.toThrow(/Another CodeBurn process/)
    expect(readFileSync(`${metadataPath}.lock`, 'utf-8')).toBe(successor)
    expect([...vault.secrets.values()]).toEqual([BUSINESS])
    expect(read(metadataPath)).toEqual([original])
  })

  it('cleans up a rejected read-back without exposing the secret or losing another account', async () => {
    const vault = memoryVault()
    const opts = { metadataPath, ...vault.opts, env: {} }
    await save('Business', BUSINESS, opts)
    await save('Personal', PERSONAL, opts)
    const failed = save('Personal', PROJECT, {
      ...opts,
      createStore: spec => ({ ...vault.opts.createStore(spec), retrieveAsync: async () => { throw new Error(PROJECT) } }),
    })
    await expect(failed).rejects.toBeInstanceOf(error)
    await expect(failed).rejects.toThrow(/^The dpapi secret store did not return the key it was given; nothing was saved\.$/)
    expect([...vault.secrets.values()]).toEqual([BUSINESS])
    expect(read(metadataPath)).toMatchObject([{ id: 'business', keyHash: hash12(BUSINESS) }])
    expect(existsSync(`${metadataPath}.lock`)).toBe(false)
    await save('Personal', PERSONAL, opts)
    expect(read(metadataPath)).toHaveLength(2)
  })
})

describe('openai-platform key store', () => {
  it('saves the secret in the store and only its id, label, kind and hash in the metadata file', async () => {
    const vault = memoryVault('dpapi')
    const saved = await saveOpenAIPlatformKey('personal', PERSONAL, { metadataPath, ...vault.opts, env: {} })

    expect(saved).toEqual({ id: 'personal', label: 'Personal', keyHash: hash12(PERSONAL), kind: 'admin', storage: 'dpapi' })
    const raw = readFileSync(metadataPath, 'utf-8')
    expect(raw).not.toContain('sk-')
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      keys: [{ id: 'personal', label: 'Personal', keyHash: hash12(PERSONAL), kind: 'admin', storage: 'dpapi' }],
    })
    expect([...vault.secrets.values()]).toEqual([PERSONAL])
  })

  it('slugs the label into the id and title-cases it, and tells key kinds apart', async () => {
    const vault = memoryVault()
    const saved = await saveOpenAIPlatformKey('my_org', `  ${PROJECT}\n`, { metadataPath, ...vault.opts, env: {} })
    expect(saved).toMatchObject({ id: 'my-org', label: 'My Org', kind: 'project', keyHash: hash12(PROJECT) })
    const other = await saveOpenAIPlatformKey('Side Gig', 'sk-test-other-444', { metadataPath, ...vault.opts, env: {} })
    expect(other.kind).toBe('other')
  })

  it('refuses a value that is not an OpenAI key, or a label with nothing to slug, and saves nothing', async () => {
    const vault = memoryVault()
    await expect(saveOpenAIPlatformKey('personal', 'not-a-key', { metadataPath, ...vault.opts })).rejects.toBeInstanceOf(OpenAIPlatformKeyError)
    await expect(saveOpenAIPlatformKey('--', PERSONAL, { metadataPath, ...vault.opts })).rejects.toBeInstanceOf(OpenAIPlatformKeyError)
    expect(existsSync(metadataPath)).toBe(false)
    expect(vault.secrets.size).toBe(0)
  })

  it('takes labels of 1 to 32 letters, digits, spaces, "_" or "-", the apps\' rule, and refuses a longer one clearly', async () => {
    for (const ok of ['Personal', 'Org 2', 'my_org', 'side-gig', 'A'.repeat(32)]) expect(openAIPlatformLabelProblem(ok)).toBeNull()
    expect(openAIPlatformLabelProblem('A'.repeat(33))).toBe('a label is at most 32 characters (this one has 33).')
    for (const bad of ['', '   ', '--', 'Org/2', 'Org.2', 'Ünïcode']) expect(openAIPlatformLabelProblem(bad)).toMatch(/1 to 32 letters, digits, spaces/)
    const vault = memoryVault()
    await expect(saveOpenAIPlatformKey('A'.repeat(33), PERSONAL, { metadataPath, ...vault.opts })).rejects.toThrow('A label is at most 32 characters (this one has 33).')
    await expect(saveOpenAIPlatformKey('Org.2', PERSONAL, { metadataPath, ...vault.opts })).rejects.toBeInstanceOf(OpenAIPlatformKeyError)
    expect(vault.secrets.size).toBe(0)
    // The id stays a slug.
    expect((await saveOpenAIPlatformKey('Org 2', PERSONAL, { metadataPath, ...vault.opts, env: {} })).id).toBe('org-2')
  })

  it('keeps both accounts when different labels are saved concurrently', async () => {
    const vault = memoryVault()
    // Each read-back waits, so both saves are in flight together, the way two
    // processes (tray and desktop app) or two quick clicks are.
    const slow = (spec: SecretStoreSpec): SecretStore => {
      const store = vault.opts.createStore(spec)
      return { ...store, retrieveAsync: () => new Promise(resolve => setTimeout(() => resolve(store.retrieve()), 20)) }
    }
    await Promise.all([
      saveOpenAIPlatformKey('Personal', PERSONAL, { metadataPath, createStore: slow, openStore: vault.opts.openStore, env: {} }),
      saveOpenAIPlatformKey('Business', BUSINESS, { metadataPath, createStore: slow, openStore: vault.opts.openStore, env: {} }),
    ])
    expect(readStoredOpenAIPlatformKeys(metadataPath).map(k => k.id).sort()).toEqual(['business', 'personal'])
    expect(existsSync(`${metadataPath}.lock`)).toBe(false)
  })

  it('a remove whose secret the store still returns keeps the row and says so', async () => {
    const vault = memoryVault()
    await saveOpenAIPlatformKey('Personal', PERSONAL, { metadataPath, ...vault.opts, env: {} })
    const stuck = (spec: SecretStoreSpec, m: SecretStorageMethod): SecretStore => ({ ...vault.opts.openStore(spec, m), delete: () => {} })
    await expect(removeOpenAIPlatformKey('Personal', { metadataPath, createStore: vault.opts.createStore, openStore: stuck })).rejects.toThrow(/still holds the key "Personal"/)
    expect(readStoredOpenAIPlatformKeys(metadataPath).map(k => k.id)).toEqual(['personal'])
    expect(await removeOpenAIPlatformKey('Personal', { metadataPath, ...vault.opts })).toEqual({ id: 'personal', removed: true })
  })

  it('reads every configured DPAPI key in ONE PowerShell on the first read, then from memory', async () => {
    let decrypts = 0
    const run = (cmd: SecretCommand): string => {
      const script = cmd.args[cmd.args.length - 1]!
      if (script.includes('::Protect(')) return Buffer.from(cmd.input!, 'utf-8').toString('hex')
      decrypts++
      return Array.from({ length: Number(cmd.env!['CODEBURN_SECRET_COUNT']) }, (_, i) =>
        `${Buffer.from(Buffer.from(cmd.env![`CODEBURN_SECRET_BLOB_${i}`]!, 'hex').toString('utf-8')).toString('base64')}\n`).join('')
    }
    const runner: SecretRunner = { run, runAsync: async cmd => run(cmd) }
    const opts = { metadataPath, runner, createStore: (spec: SecretStoreSpec) => openSecretStore(spec, 'dpapi', runner), env: {} }
    const values = [PERSONAL, BUSINESS, PROJECT, 'sk-admin-test-store-side-444']
    for (const [i, value] of values.entries()) await saveOpenAIPlatformKey(`Key ${i}`, value, opts)
    clearOpenAIPlatformKeyMemo()
    decrypts = 0

    const keys = getOpenAIPlatformKeys({}, { metadataPath })
    expect(keys).toHaveLength(4)
    // Sequential reads, the way source parses run: still one spawn.
    for (const key of keys) expect(values).toContain(await readOpenAIPlatformKeyValue(key, opts))
    expect(decrypts).toBe(1)
    await Promise.all(keys.map(key => readOpenAIPlatformKeyValue(key, opts)))
    expect(decrypts).toBe(1)
  })

  it('a store that cannot return the key gets nothing recorded', async () => {
    const broken: SecretStore = { store: () => {}, retrieve: () => null, retrieveAsync: async () => null, delete: () => {}, method: () => 'dpapi' }
    await expect(saveOpenAIPlatformKey('personal', PERSONAL, { metadataPath, createStore: () => broken })).rejects.toThrow(/did not return the key/)
    expect(readStoredOpenAIPlatformKeys(metadataPath)).toEqual([])
  })

  it('lists stored keys without decrypting any, merged under env keys that win for the same id', async () => {
    const vault = memoryVault()
    await saveOpenAIPlatformKey('Personal', PERSONAL, { metadataPath, ...vault.opts })
    await saveOpenAIPlatformKey('Business', BUSINESS, { metadataPath, ...vault.opts })
    vault.reads = 0

    const envPersonal = 'sk-admin-test-env-personal-999'
    const keys = getOpenAIPlatformKeys({ OPENAI_ADMIN_KEY_PERSONAL: envPersonal, OPENAI_ADMIN_KEY: 'sk-admin-test-env-default-888' }, { metadataPath })
    expect(keys).toEqual([
      { id: 'personal', label: 'Personal', keyHash: hash12(envPersonal), kind: 'admin', source: 'env' },
      { id: 'default', label: 'Default', keyHash: hash12('sk-admin-test-env-default-888'), kind: 'admin', source: 'env' },
      { id: 'business', label: 'Business', keyHash: hash12(BUSINESS), kind: 'admin', source: 'store' },
    ])
    expect(vault.reads).toBe(0)
  })

  it('one org once: a stored key also set in env under another name is the env key', async () => {
    const vault = memoryVault()
    await saveOpenAIPlatformKey('Work', BUSINESS, { metadataPath, ...vault.opts })
    const keys = getOpenAIPlatformKeys({ OPENAI_ADMIN_KEY_BUSINESS: BUSINESS }, { metadataPath })
    expect(keys.map(k => [k.id, k.source])).toEqual([['business', 'env']])
  })

  it('reports an env key that shadows the label being saved', async () => {
    const vault = memoryVault()
    const saved = await saveOpenAIPlatformKey('personal', PERSONAL, { metadataPath, ...vault.opts, env: { OPENAI_ADMIN_KEY_PERSONAL: BUSINESS } })
    expect(saved.shadowedByEnv).toBe(true)
  })

  it('keeps a noncanonical name separate from stored, canonical and explicitly numbered ids', async () => {
    const env = { OPENAI_ADMIN_KEY_TEAM: PERSONAL, OPENAI_ADMIN_KEY_TEAM_: BUSINESS, OPENAI_ADMIN_KEY_TEAM_3: PROJECT }
    const opts = { metadataPath, ...memoryVault().opts, env }
    const [alias] = getOpenAIPlatformKeys({ OPENAI_ADMIN_KEY_TEAM_: BUSINESS }, opts)
    expect(alias!.id).toMatch(/^team-env-[a-f0-9]{32}$/)
    const stored = 'sk-admin-test-store-team-444'
    const saved = await saveOpenAIPlatformKey('Team 2', stored, opts)
    expect.soft(saved.shadowedByEnv).toBeUndefined()
    const keys = getOpenAIPlatformKeys(env, opts)
    expect.soft(keys.map(k => [k.id, k.label, k.source])).toEqual([
      ['team', 'Team', 'env'],
      [alias!.id, 'Team', 'env'],
      ['team-2', 'Team 2', 'store'],
      ['team-3', 'Team 3', 'env'],
    ])
    expect(await Promise.all(keys.map(k => readOpenAIPlatformKeyValue(k, opts)))).toEqual([PERSONAL, BUSINESS, stored, PROJECT])

    const override = { ...opts, env: { ...env, OPENAI_ADMIN_KEY_TEAM_2: 'sk-admin-test-explicit-555' } }
    expect(await readOpenAIPlatformKeyValue(alias!, override)).toBe(BUSINESS)
    expect(await readOpenAIPlatformKeyValue(keys[2]!, override)).toBeNull()
    expect((await saveOpenAIPlatformKey('Team 2', stored, override)).shadowedByEnv).toBe(true)
    const explicit = getOpenAIPlatformKeys(override.env, override).find(k => k.id === 'team-2')!
    expect(explicit.source).toBe('env')
    expect(await readOpenAIPlatformKeyValue(explicit, override)).toBe(override.env.OPENAI_ADMIN_KEY_TEAM_2)
  })

  it('deduplicates values and keeps the original alias when the explicit value changes', async () => {
    const env = { OPENAI_ADMIN_KEY: PERSONAL, OPENAI_ADMIN_KEY_DEFAULT: BUSINESS, OPENAI_ADMIN_KEY_DEFAULT_2: BUSINESS }
    const before = getOpenAIPlatformKeys(env, { metadataPath })
    const alias = before[1]!
    expect(before.map(k => k.id)).toEqual(['default', expect.stringMatching(/^default-env-[a-f0-9]{32}$/)])
    const opts = { metadataPath, env: { ...env, OPENAI_ADMIN_KEY_DEFAULT_2: PROJECT } }
    expect(await readOpenAIPlatformKeyValue(alias, opts)).toBe(BUSINESS)
    const keys = getOpenAIPlatformKeys(opts.env, opts)
    expect(keys.map(k => k.id)).toEqual(['default', alias.id, 'default-2'])
    expect(await Promise.all(keys.map(k => readOpenAIPlatformKeyValue(k, opts)))).toEqual([PERSONAL, BUSINESS, PROJECT])
    const rotated = { metadataPath, env: { OPENAI_ADMIN_KEY_DEFAULT: PROJECT } }
    expect(await readOpenAIPlatformKeyValue(alias, rotated)).toBeNull()
    const [current] = getOpenAIPlatformKeys(rotated.env, rotated)
    expect(current!.id).toBe(alias.id)
    expect(await readOpenAIPlatformKeyValue(current!, rotated)).toBe(PROJECT)
  })

  it('decrypts a stored key only when asked, once per process, and checks it against its hash', async () => {
    const vault = memoryVault()
    await saveOpenAIPlatformKey('personal', PERSONAL, { metadataPath, ...vault.opts })
    vault.reads = 0
    const [key] = getOpenAIPlatformKeys({}, { metadataPath })
    expect(key!.source).toBe('store')

    expect(await readOpenAIPlatformKeyValue(key!, { metadataPath, ...vault.opts })).toBe(PERSONAL)
    expect(await readOpenAIPlatformKeyValue(key!, { metadataPath, ...vault.opts })).toBe(PERSONAL)
    expect(vault.reads).toBe(1)

    // A secret swapped behind the metadata is not this key.
    clearOpenAIPlatformKeyMemo()
    vault.secrets.set([...vault.secrets.keys()][0]!, BUSINESS)
    expect(await readOpenAIPlatformKeyValue(key!, { metadataPath, ...vault.opts })).toBeNull()
  })

  it('reads an env key from env, and none once it changed', async () => {
    const env = { OPENAI_ADMIN_KEY_PERSONAL: PERSONAL }
    const [key] = getOpenAIPlatformKeys(env, { metadataPath })
    expect(await readOpenAIPlatformKeyValue(key!, { env })).toBe(PERSONAL)
    expect(await readOpenAIPlatformKeyValue(key!, { env: { OPENAI_ADMIN_KEY_PERSONAL: BUSINESS } })).toBeNull()
  })

  it('replacing a key in another backend deletes the old secret', async () => {
    const vault = memoryVault('file')
    await saveOpenAIPlatformKey('personal', PERSONAL, { metadataPath, ...vault.opts })
    // The platform default moved (CODEBURN_SECRET_STORE unset, say): the next
    // save lands in DPAPI and the file copy must not linger.
    await saveOpenAIPlatformKey('personal', BUSINESS, {
      metadataPath,
      createStore: spec => vault.opts.openStore(spec, 'dpapi'),
      openStore: vault.opts.openStore,
    })
    expect([...vault.secrets.entries()]).toEqual([['dpapi|codeburn-openai-platform|personal', BUSINESS]])
    expect(readStoredOpenAIPlatformKeys(metadataPath)).toEqual([
      { id: 'personal', label: 'Personal', keyHash: hash12(BUSINESS), kind: 'admin', storage: 'dpapi' },
    ])
  })

  it('removes a key, secret and metadata, and says so only once', async () => {
    const vault = memoryVault()
    await saveOpenAIPlatformKey('personal', PERSONAL, { metadataPath, ...vault.opts })
    await saveOpenAIPlatformKey('business', BUSINESS, { metadataPath, ...vault.opts })
    expect(await removeOpenAIPlatformKey('Personal', { metadataPath, ...vault.opts })).toEqual({ id: 'personal', removed: true })
    expect(await removeOpenAIPlatformKey('personal', { metadataPath, ...vault.opts })).toEqual({ id: 'personal', removed: false })
    expect([...vault.secrets.values()]).toEqual([BUSINESS])
    expect(readStoredOpenAIPlatformKeys(metadataPath).map(k => k.id)).toEqual(['business'])
  })

  it('ignores a malformed or foreign metadata file', () => {
    writeFileSync(metadataPath, '{ not json')
    expect(readStoredOpenAIPlatformKeys(metadataPath)).toEqual([])
    writeFileSync(metadataPath, JSON.stringify({ version: 2, keys: [{ id: 'x', label: 'X', keyHash: 'abcdefabcdef', kind: 'admin', storage: 'file' }] }))
    expect(readStoredOpenAIPlatformKeys(metadataPath)).toEqual([])
    writeFileSync(metadataPath, JSON.stringify({ version: 1, keys: [{ id: '../evil', label: 'E', keyHash: 'abcdefabcdef', kind: 'admin', storage: 'file' }, { id: 'ok', label: 'Ok', keyHash: 'abcdefabcdef', kind: 'admin', storage: 'file' }] }))
    expect(readStoredOpenAIPlatformKeys(metadataPath).map(k => k.id)).toEqual(['ok'])
  })
})

describe('openai-platform fingerprint with stored keys', () => {
  it('discovers and fingerprints Default 2 even when both default env keys are set', async () => {
    setHome(dir)
    Object.assign(process.env, { OPENAI_ADMIN_KEY: PERSONAL, OPENAI_ADMIN_KEY_DEFAULT: BUSINESS })
    const before = openAIPlatformEnvFingerprint()
    const previous = getOpenAIPlatformKeys()[1]!
    const saved = await saveOpenAIPlatformKey('Default 2', PROJECT)
    expect.soft(saved.shadowedByEnv).toBeUndefined()
    expect.soft(openAIPlatformEnvFingerprint()).not.toBe(before)
    expect(await readOpenAIPlatformKeyValue(previous)).toBe(BUSINESS)
    expect(previous.id).toMatch(/^default-env-[a-f0-9]{32}$/)
    const sources = await openaiPlatform.discoverSessions()
    expect(sources.map(s => s.path)).toEqual([
      `openai-platform/default/${hash12(PERSONAL)}`,
      `openai-platform/${previous.id}/${hash12(BUSINESS)}`,
      `openai-platform/default-2/${hash12(PROJECT)}`,
    ])
  })

  it('moves the session-cache fingerprint when a stored key is added, replaced or removed', async () => {
    setHome(dir)
    const opts = { metadataPath: openAIPlatformKeysMetadataPath() }
    expect(opts.metadataPath.startsWith(dir)).toBe(true)
    const fp = () => computeEnvFingerprint('openai-platform')
    const none = fp()
    expect(openAIPlatformEnvFingerprint()).toBe('')

    await saveOpenAIPlatformKey('personal', PERSONAL, opts)
    const one = fp()
    expect(one).not.toBe(none)

    await saveOpenAIPlatformKey('personal', BUSINESS, opts)
    const replaced = fp()
    expect(replaced).not.toBe(one)

    await removeOpenAIPlatformKey('personal', opts)
    expect(fp()).toBe(none)
    // The file backend from the test setup (CODEBURN_SECRET_STORE=file), under the temp home.
    expect(existsSync(join(dir, '.config', 'codeburn', 'openai-platform-keys', 'personal.key'))).toBe(false)
  })
})

describe('openai-platform issues', () => {
  it('names configured keys whose last fetch failed, while that fetch stands', () => {
    const env = { OPENAI_ADMIN_KEY_PERSONAL: PERSONAL, OPENAI_ADMIN_KEY_BUSINESS: BUSINESS }
    Object.assign(process.env, env)
    const [personal, business] = getOpenAIPlatformKeys()
    const now = 1_800_000_000_000
    recordOpenAIPlatformIssue(business!, { kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED }, now)
    recordOpenAIPlatformIssue(personal!, { kind: 'unreachable', message: 'OpenAI Platform unreachable (fetch failed).' }, now)

    expect(openAIPlatformIssues({ now })).toEqual([
      { accountId: 'personal', label: 'Personal', kind: 'unreachable', message: 'OpenAI Platform unreachable (fetch failed).' },
      { accountId: 'business', label: 'Business', kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED },
    ])
    expect(openAIPlatformIssues({ now, accountId: 'business' }).map(i => i.accountId)).toEqual(['business'])
    expect(openAIPlatformIssues({ now: now + OPENAI_PLATFORM_FETCH_TTL_MS })).toEqual([])

    // A later fetch that worked clears it; a key no longer configured is never named.
    recordOpenAIPlatformIssue(personal!, null, now)
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    expect(openAIPlatformIssues({ now })).toEqual([])
  })
})
