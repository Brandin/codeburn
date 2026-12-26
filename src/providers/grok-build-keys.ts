import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getConfigDir } from '../config.js'
import {
  createSecretStore,
  defaultSecretRunner,
  openSecretStore,
  retrieveSecrets,
  SECRET_STORAGE_METHODS,
  type SecretRef,
  type SecretRunner,
  type SecretStorageMethod,
  type SecretStore,
  type SecretStoreSpec,
} from '../secret-store.js'
import { withKeyStoreLock, type KeyStoreMutation } from './key-store-lock.js'

// Grok Build user API keys for quota. Same store shape as OpenAI Platform keys:
// ciphertext in the OS secret store, metadata only on disk. Values are decrypted
// only when a quota fetch needs them. Env keys win over a stored key with the
// same id. Nothing exported here except the value readers carries the key.

const ENV_PREFIX = 'CURSOR_API_KEY'
const SECRET_SERVICE = 'codeburn-grok-build'
const METADATA_VERSION = 1
const MAX_ID_LENGTH = 64
export const GROK_BUILD_LABEL_MAX = 32
const LABEL_PATTERN = /^[A-Za-z0-9 _-]{1,32}$/

export type GrokBuildKeySource = 'store' | 'env'

export type GrokBuildKey = {
  id: string
  /** Stable quota identity when the allocated lookup id can move. */
  reportId?: string
  label: string
  keyHash: string
  source: GrokBuildKeySource
}
export type GrokBuildKeyEntry = GrokBuildKey & { value: string }

export type StoredGrokBuildKey = {
  id: string
  label: string
  keyHash: string
  storage: SecretStorageMethod
}

export type GrokBuildKeyStoreOptions = {
  metadataPath?: string
  createStore?: (spec: SecretStoreSpec) => SecretStore
  openStore?: (spec: SecretStoreSpec, method: SecretStorageMethod) => SecretStore
  runner?: SecretRunner
}

function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

export function matchesGrokBuildKey(key: Pick<GrokBuildKey, 'keyHash'>, value: string): boolean {
  return hashKey(value) === key.keyHash
}

function slugify(suffix: string): string {
  return suffix.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

function titleCase(suffix: string): string {
  return suffix
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(word => word[0]!.toUpperCase() + word.slice(1).toLowerCase())
    .join(' ')
}

export function grokBuildKeyId(label: string): string {
  const id = slugify(label)
  return id.length <= MAX_ID_LENGTH ? id : ''
}

export function grokBuildLabelProblem(label: string): string | null {
  const value = label.trim()
  if (value.length > GROK_BUILD_LABEL_MAX) {
    return `a label is at most ${GROK_BUILD_LABEL_MAX} characters (this one has ${value.length}).`
  }
  if (!LABEL_PATTERN.test(value) || !/[A-Za-z0-9]/.test(value)) {
    return 'a label is 1 to 32 letters, digits, spaces, "_" or "-", with at least one letter or digit.'
  }
  return null
}

export function grokBuildKeyLabel(label: string): string {
  return titleCase(label)
}

export function grokBuildKeysMetadataPath(): string {
  return join(getConfigDir(), 'grok-build-keys.json')
}

export function grokBuildSecretSpec(id: string, metadataPath: string = grokBuildKeysMetadataPath()): SecretStoreSpec {
  const dir = join(dirname(metadataPath), 'grok-build-keys')
  return {
    service: SECRET_SERVICE,
    account: id,
    dpapiPath: join(dir, `${id}.dpapi`),
    filePath: join(dir, `${id}.key`),
  }
}

// Only the plain key owns "default". Each other slug belongs to its uppercase,
// single-underscore spelling, even if a different spelling sorts ahead of it.
// The dock saves this id, so disambiguate by literal name even when alone.
function envReportId(name: string, slug: string): string {
  const canonical = slug === 'default' ? ENV_PREFIX : `${ENV_PREFIX}_${slug.toUpperCase().replaceAll('-', '_')}`
  return name === canonical ? slug : `env:${createHash('sha256').update(name).digest('hex').slice(0, 32)}`
}

function envKeyEntries(env: NodeJS.ProcessEnv, stored: StoredGrokBuildKey[]): GrokBuildKeyEntry[] {
  let plain: string | undefined
  const suffixed: Array<{ name: string; id: string; value: string }> = []
  for (const [name, raw] of Object.entries(env)) {
    if (name !== ENV_PREFIX && !name.startsWith(`${ENV_PREFIX}_`)) continue
    const value = raw?.trim()
    if (!value || /\s/.test(value) || value.length < 16) continue
    if (name === ENV_PREFIX) {
      plain = value
      continue
    }
    const id = slugify(name.slice(ENV_PREFIX.length + 1))
    if (id) suffixed.push({ name, id, value })
  }
  suffixed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const seen = new Set<string>()
  const kept: typeof suffixed = []
  for (const row of suffixed) {
    if (seen.has(row.value)) continue
    seen.add(row.value)
    kept.push(row)
  }
  if (plain && !seen.has(plain)) kept.unshift({ name: ENV_PREFIX, id: 'default', value: plain })

  // An explicit env id wins over the same stored id. Generated suffixes must
  // leave every stored id and every retained env name available to its owner.
  const reserved = new Set([...kept, ...stored].map(key => key.id))
  const assigned = new Set<string>()
  return kept.map(row => {
    let id = row.id
    if (assigned.has(id)) {
      let n = 2
      do { id = `${row.id}-${n++}` } while (reserved.has(id) || assigned.has(id))
    }
    assigned.add(id)
    return {
      id, reportId: envReportId(row.name, row.id), label: titleCase(id),
      value: row.value, keyHash: hashKey(row.value), source: 'env',
    }
  })
}

let metadataMemo: { path: string; stamp: string; keys: StoredGrokBuildKey[] } | null = null

function isStoredKey(value: unknown): value is StoredGrokBuildKey {
  if (!value || typeof value !== 'object') return false
  const k = value as Record<string, unknown>
  return typeof k['id'] === 'string' && /^[a-z0-9-]{1,64}$/.test(k['id'])
    && typeof k['label'] === 'string' && k['label'].length > 0
    && typeof k['keyHash'] === 'string' && /^[0-9a-f]{12}$/.test(k['keyHash'])
    && SECRET_STORAGE_METHODS.includes(k['storage'] as SecretStorageMethod)
}

export function readStoredGrokBuildKeys(metadataPath: string = grokBuildKeysMetadataPath()): StoredGrokBuildKey[] {
  let stamp: string
  try {
    const st = statSync(metadataPath)
    stamp = `${st.ino}:${st.size}:${st.mtimeMs}`
  } catch {
    return []
  }
  if (metadataMemo && metadataMemo.path === metadataPath && metadataMemo.stamp === stamp) return metadataMemo.keys
  let keys: StoredGrokBuildKey[] = []
  try {
    const doc = JSON.parse(readFileSync(metadataPath, 'utf-8')) as { version?: unknown; keys?: unknown }
    if (doc?.version === METADATA_VERSION && Array.isArray(doc.keys)) {
      const ids = new Set<string>()
      for (const k of doc.keys) {
        if (!isStoredKey(k) || ids.has(k.id)) continue
        ids.add(k.id)
        keys.push({ id: k.id, label: k.label, keyHash: k.keyHash, storage: k.storage })
      }
    }
  } catch {
    keys = []
  }
  metadataMemo = { path: metadataPath, stamp, keys }
  return keys
}

function writeStoredKeys(metadataPath: string, keys: StoredGrokBuildKey[]): void {
  mkdirSync(dirname(metadataPath), { recursive: true })
  const tmp = `${metadataPath}.${randomBytes(8).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: METADATA_VERSION, keys }, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
  renameSync(tmp, metadataPath)
  metadataMemo = null
}

export class GrokBuildKeyError extends Error {}

function withMetadataLock<T>(metadataPath: string, change: KeyStoreMutation<T>): Promise<T> {
  const busy = new GrokBuildKeyError('Another CodeBurn process is changing the Grok Build keys; try again in a moment.')
  return withKeyStoreLock(metadataPath, busy, assertOwner => {
    metadataMemo = null
    return change(assertOwner)
  })
}

// Only the quota and key commands supply their environment. The session
// reader never depends on quota credentials or invalidates history for them.
type GrokBuildKeyOptions = GrokBuildKeyStoreOptions & { env: NodeJS.ProcessEnv }

function storeOptions(opts: GrokBuildKeyStoreOptions, env?: NodeJS.ProcessEnv) {
  const runner = opts.runner ?? defaultSecretRunner
  return {
    metadataPath: opts.metadataPath ?? grokBuildKeysMetadataPath(),
    createStore: opts.createStore ?? ((spec: SecretStoreSpec) => createSecretStore(spec, {
      runner,
      ...(env?.['CODEBURN_SECRET_STORE'] === 'file' ? { method: 'file' as const } : {}),
    })),
    openStore: opts.openStore ?? ((spec: SecretStoreSpec, method: SecretStorageMethod) => openSecretStore(spec, method, runner)),
    runner,
  }
}

export type SavedGrokBuildKey = StoredGrokBuildKey & { shadowedByEnv?: true }

export async function saveGrokBuildKey(
  label: string,
  value: string,
  opts: GrokBuildKeyOptions,
): Promise<SavedGrokBuildKey> {
  const { metadataPath, createStore, openStore } = storeOptions(opts, opts.env)
  const problem = grokBuildLabelProblem(label)
  if (problem) throw new GrokBuildKeyError(problem[0]!.toUpperCase() + problem.slice(1))
  const id = grokBuildKeyId(label)
  const displayLabel = grokBuildKeyLabel(label)
  if (!id || !displayLabel) throw new GrokBuildKeyError('A key label needs at least one letter or digit.')
  const secret = value.trim()
  if (!secret || /\s/.test(secret) || secret.length < 16) {
    throw new GrokBuildKeyError('That is not a Grok Build API key.')
  }

  const spec = grokBuildSecretSpec(id, metadataPath)
  const store = createStore(spec)
  const { saved, stored } = await withMetadataLock(metadataPath, async assertOwner => {
    const existing = readStoredGrokBuildKeys(metadataPath)
    const previous = existing.find(k => k.id === id)
    const others = existing.filter(k => k.id !== id)
    store.store(secret)
    try {
      const readBack = await store.retrieveAsync().catch(() => null)
      // A displaced writer must neither publish nor delete a successor's key.
      await assertOwner()
      if (readBack !== secret) {
        store.delete()
        // Only a previous key in this backend was overwritten.
        if (previous?.storage === store.method()) writeStoredKeys(metadataPath, others)
        throw new GrokBuildKeyError(`The ${store.method()} secret store did not return the key it was given; nothing was saved.`)
      }
      const row: StoredGrokBuildKey = { id, label: displayLabel, keyHash: hashKey(secret), storage: store.method() }
      const stored = [...others, row]
      writeStoredKeys(metadataPath, stored)
      if (previous && previous.storage !== row.storage) openStore(spec, previous.storage).delete()
      return { saved: row, stored }
    } finally {
      valueMemo.delete(id)
    }
  })
  const shadowed = envKeyEntries(opts.env, stored).some(k => k.id === id)
  return { ...saved, ...(shadowed ? { shadowedByEnv: true as const } : {}) }
}

export async function removeGrokBuildKey(label: string, opts: GrokBuildKeyStoreOptions = {}): Promise<{ id: string; removed: boolean }> {
  const { metadataPath, openStore } = storeOptions(opts)
  const id = grokBuildKeyId(label)
  if (!id) return { id, removed: false }
  return withMetadataLock(metadataPath, async assertOwner => {
    const existing = readStoredGrokBuildKeys(metadataPath)
    const entry = existing.find(k => k.id === id)
    if (!entry) return { id, removed: false }
    const store = openStore(grokBuildSecretSpec(id, metadataPath), entry.storage)
    store.delete()
    valueMemo.delete(id)
    if (await store.retrieveAsync() !== null) {
      throw new GrokBuildKeyError(`The ${entry.storage} secret store still holds the key "${entry.label}" after deleting it, so it stays listed.`)
    }
    await assertOwner()
    writeStoredKeys(metadataPath, existing.filter(k => k.id !== id))
    return { id, removed: true }
  })
}

function keyRank(id: string): number {
  return id === 'p1' ? 0 : id === 'p2' ? 1 : id === 'default' ? 2 : 3
}

function orderKeys(keys: GrokBuildKey[]): GrokBuildKey[] {
  return [...keys].sort((a, b) => keyRank(a.id) - keyRank(b.id) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
}

/** Configured keys without values. Env wins over a stored key with the same id. */
export function getGrokBuildKeys(opts: GrokBuildKeyOptions): GrokBuildKey[] {
  const stored = readStoredGrokBuildKeys(opts.metadataPath ?? grokBuildKeysMetadataPath())
  const env = envKeyEntries(opts.env, stored)
  const byId = new Map<string, GrokBuildKey>()
  for (const key of stored) byId.set(key.id, { id: key.id, label: key.label, keyHash: key.keyHash, source: 'store' })
  for (const key of env) {
    const metadata: GrokBuildKey = { id: key.id, label: key.label, keyHash: key.keyHash, source: 'env' }
    // Keep the quota-only id out of `grok-key list --format json`.
    if (key.reportId !== key.id) Object.defineProperty(metadata, 'reportId', { value: key.reportId })
    byId.set(key.id, metadata)
  }
  return orderKeys([...byId.values()])
}

const valueMemo = new Map<string, string>()

/** Decrypt every configured stored key once, then return id -> value. Env keys are included. */
export async function readGrokBuildKeyValues(
  opts: GrokBuildKeyOptions,
): Promise<Map<string, string>> {
  const { metadataPath, openStore, runner } = storeOptions(opts)
  const stored = readStoredGrokBuildKeys(metadataPath)
  const env = envKeyEntries(opts.env, stored)
  const out = new Map<string, string>()
  for (const key of env) out.set(key.id, key.value)

  // Another process can rotate a stored key without clearing this process's memo.
  const missing: StoredGrokBuildKey[] = []
  for (const key of stored) {
    if (out.has(key.id)) continue
    const cached = valueMemo.get(key.id)
    if (cached && matchesGrokBuildKey(key, cached)) {
      out.set(key.id, cached)
    } else {
      valueMemo.delete(key.id)
      missing.push(key)
    }
  }
  if (missing.length > 0) {
    const refs: SecretRef[] = missing.map(key => ({ spec: grokBuildSecretSpec(key.id, metadataPath), method: key.storage }))
    const values = opts.openStore
      ? await Promise.all(missing.map(key => openStore(grokBuildSecretSpec(key.id, metadataPath), key.storage).retrieveAsync().catch(() => null)))
      : await retrieveSecrets(refs, runner)
    missing.forEach((key, index) => {
      const value = values[index]
      if (!value || !matchesGrokBuildKey(key, value)) return
      valueMemo.set(key.id, value)
      out.set(key.id, value)
    })
  }
  return out
}
