import { createHash, randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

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

// Admin-key discovery for the OpenAI Platform provider (openai-platform.ts),
// kept apart from its fetch code so the session-cache fingerprint, doctor and
// the account labels can read the configured key set without loading it.
//
// Keys come from two places:
//   - the environment: OPENAI_ADMIN_KEY and any OPENAI_ADMIN_KEY_<SUFFIX>;
//   - the key store `codeburn platform-key set` writes: each key encrypted in
//     the OS secret store (DPAPI on Windows, the Keychain on macOS, libsecret
//     on Linux, else a 0600 file), plus a metadata file
//     (~/.config/codeburn/openai-platform-keys.json) holding only each key's
//     id, label, kind and a short sha256.
// An env key wins over a stored one with the same id. Everything exported here
// but the value readers carries the key id, label and short hash, never the
// key itself, and a stored key is only decrypted when a fetch needs it. The
// first decrypt in a process reads every configured stored key at once (one
// PowerShell for all DPAPI keys), and each value then stands for the process.
const ENV_PREFIX = 'OPENAI_ADMIN_KEY'
const SOURCE_PREFIX = 'openai-platform'
const SECRET_SERVICE = 'codeburn-openai-platform'
const METADATA_VERSION = 1
const MAX_ID_LENGTH = 64

/** A label as `platform-key set` and `platform-balance set` take it, the same
 *  rule the tray and the desktop app hold their settings panes to. */
export const OPENAI_PLATFORM_LABEL_MAX = 32
const LABEL_PATTERN = /^[A-Za-z0-9 _-]{1,32}$/

/** What apps and the quota table say for a key OpenAI refuses (401/403). */
export const OPENAI_PLATFORM_ACCESS_DENIED = 'Needs an organization Admin key (sk-admin-…) with Usage API: Read'

/** How long one fetch's answer (and its failure) stands for a key. The
 *  provider memoizes its fetches for this long; an issue lives as long. */
export const OPENAI_PLATFORM_FETCH_TTL_MS = 120_000

export type OpenAIPlatformKeyKind = 'admin' | 'project' | 'other'
export type OpenAIPlatformKeySource = 'store' | 'env'

export type OpenAIPlatformKey = {
  id: string
  label: string
  keyHash: string
  kind: OpenAIPlatformKeyKind
  source: OpenAIPlatformKeySource
}
/** A key with its value: only the provider's fetch may hold one. */
export type OpenAIPlatformKeyEntry = OpenAIPlatformKey & { value: string }

/** One metadata-file row. `storage` is the backend holding the ciphertext. */
export type StoredOpenAIPlatformKey = {
  id: string
  label: string
  keyHash: string
  kind: OpenAIPlatformKeyKind
  storage: SecretStorageMethod
}

export type OpenAIPlatformKeyStoreOptions = {
  /** Metadata file; the secrets' file backends sit beside it. */
  metadataPath?: string
  /** A new key's store, in the platform's default backend. */
  createStore?: (spec: SecretStoreSpec) => SecretStore
  /** A saved key's store, in the backend it was saved to. */
  openStore?: (spec: SecretStoreSpec, method: SecretStorageMethod) => SecretStore
  /** Runs the backends' child processes (tests: a fake that counts spawns). */
  runner?: SecretRunner
}

function hashKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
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

/** The id a label is stored under (`My Org` -> `my-org`), '' when it has no
 *  letter or digit or is too long to be one. */
export function openAIPlatformKeyId(label: string): string {
  const id = slugify(label)
  return id.length <= MAX_ID_LENGTH ? id : ''
}

/** Why `label` cannot name a key or a balance, or null when it can: 1 to 32
 *  letters, digits, spaces, "_" or "-", at least one a letter or digit. */
export function openAIPlatformLabelProblem(label: string): string | null {
  const value = label.trim()
  if (value.length > OPENAI_PLATFORM_LABEL_MAX) {
    return `a label is at most ${OPENAI_PLATFORM_LABEL_MAX} characters (this one has ${value.length}).`
  }
  if (!LABEL_PATTERN.test(value) || !/[A-Za-z0-9]/.test(value)) {
    return 'a label is 1 to 32 letters, digits, spaces, "_" or "-", with at least one letter or digit.'
  }
  return null
}

/** The label a key is shown under (`my_org` -> `My Org`). */
export function openAIPlatformKeyLabel(label: string): string {
  return titleCase(label)
}

export function openAIPlatformKeyKind(value: string): OpenAIPlatformKeyKind {
  if (value.startsWith('sk-admin-')) return 'admin'
  if (value.startsWith('sk-proj-')) return 'project'
  return 'other'
}

// ── Environment ────────────────────────────────────────────────────────

function envKeyEntries(env: NodeJS.ProcessEnv): OpenAIPlatformKeyEntry[] {
  let plain: string | undefined
  const suffixed: Array<{ name: string; suffix: string; value: string }> = []
  for (const [name, raw] of Object.entries(env)) {
    if (name !== ENV_PREFIX && !name.startsWith(`${ENV_PREFIX}_`)) continue
    const value = raw?.trim()
    // Every OpenAI key starts `sk-`. Anything else (a *_FILE path, a stray
    // value) is never sent to the API as a bearer token.
    if (!value || !value.startsWith('sk-')) continue
    if (name === ENV_PREFIX) {
      plain = value
      continue
    }
    const suffix = name.slice(ENV_PREFIX.length + 1)
    if (slugify(suffix)) suffixed.push({ name, suffix, value })
  }
  suffixed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  // The same key under two names is one org: the suffixed name labels it.
  const seenValues = new Set<string>()
  const kept: Array<{ id: string; label: string; value: string }> = []
  for (const s of suffixed) {
    if (seenValues.has(s.value)) continue
    seenValues.add(s.value)
    kept.push({ id: slugify(s.suffix), label: titleCase(s.suffix), value: s.value })
  }
  if (plain && !seenValues.has(plain)) kept.unshift({ id: 'default', label: 'Default', value: plain })

  const ids = new Set<string>()
  return kept.map(k => {
    let id = k.id
    for (let n = 2; ids.has(id); n++) id = `${k.id}-${n}`
    ids.add(id)
    return { id, label: k.label, keyHash: hashKey(k.value), kind: openAIPlatformKeyKind(k.value), source: 'env', value: k.value }
  })
}

// ── Stored keys ────────────────────────────────────────────────────────

export function openAIPlatformKeysMetadataPath(): string {
  return join(homedir(), '.config', 'codeburn', 'openai-platform-keys.json')
}

/** Where one stored key's secret lives in each backend. */
export function openAIPlatformSecretSpec(id: string, metadataPath: string = openAIPlatformKeysMetadataPath()): SecretStoreSpec {
  const dir = join(dirname(metadataPath), 'openai-platform-keys')
  return { service: SECRET_SERVICE, account: id, dpapiPath: join(dir, `${id}.dpapi`), filePath: join(dir, `${id}.key`) }
}

// Tests swap in a fake runner for every default store (useOpenAIPlatformSecretRunner).
let runnerOverride: SecretRunner | null = null

/** Route the default stores' child processes through `runner` (null: the real
 *  one). For tests that count PowerShell spawns without spawning any. */
export function useOpenAIPlatformSecretRunner(runner: SecretRunner | null): void {
  runnerOverride = runner
}

function defaultCreateStore(spec: SecretStoreSpec, runner: SecretRunner): SecretStore {
  // Test/CI escape hatch, like sync's CODEBURN_SYNC_TOKEN_STORE: the 0600 file
  // under $HOME, so a test never reaches a real keychain or DPAPI.
  return createSecretStore(spec, { runner, ...(process.env['CODEBURN_SECRET_STORE'] === 'file' ? { method: 'file' as const } : {}) })
}

function storeOptions(opts: OpenAIPlatformKeyStoreOptions) {
  const runner = opts.runner ?? runnerOverride ?? defaultSecretRunner
  const openStore = opts.openStore ?? ((spec: SecretStoreSpec, method: SecretStorageMethod) => openSecretStore(spec, method, runner))
  return {
    metadataPath: opts.metadataPath ?? openAIPlatformKeysMetadataPath(),
    createStore: opts.createStore ?? ((spec: SecretStoreSpec) => defaultCreateStore(spec, runner)),
    openStore,
    // Several saved keys at once: one PowerShell for every DPAPI key. A custom
    // openStore (tests) is read one store at a time.
    readMany: (refs: SecretRef[]): Promise<Array<string | null>> => opts.openStore
      ? Promise.all(refs.map(ref => openStore(ref.spec, ref.method).retrieveAsync().catch(() => null)))
      : retrieveSecrets(refs, runner),
  }
}

function isStoredKey(value: unknown): value is StoredOpenAIPlatformKey {
  if (!value || typeof value !== 'object') return false
  const k = value as Record<string, unknown>
  return typeof k['id'] === 'string' && /^[a-z0-9-]{1,64}$/.test(k['id'])
    && typeof k['label'] === 'string' && k['label'].length > 0
    && typeof k['keyHash'] === 'string' && /^[0-9a-f]{12}$/.test(k['keyHash'])
    && (k['kind'] === 'admin' || k['kind'] === 'project' || k['kind'] === 'other')
    && SECRET_STORAGE_METHODS.includes(k['storage'] as SecretStorageMethod)
}

// The fingerprint and account labels read this on every call, so a parse
// result is kept until the file itself changes.
let metadataMemo: { path: string; stamp: string; keys: StoredOpenAIPlatformKey[] } | null = null

/** The metadata file's keys (never a value). Unreadable or malformed: none. */
export function readStoredOpenAIPlatformKeys(metadataPath: string = openAIPlatformKeysMetadataPath()): StoredOpenAIPlatformKey[] {
  let stamp: string
  try {
    const st = statSync(metadataPath)
    stamp = `${st.ino}:${st.size}:${st.mtimeMs}`
  } catch {
    return []
  }
  if (metadataMemo && metadataMemo.path === metadataPath && metadataMemo.stamp === stamp) return metadataMemo.keys
  let keys: StoredOpenAIPlatformKey[] = []
  try {
    const doc = JSON.parse(readFileSync(metadataPath, 'utf-8')) as { version?: unknown; keys?: unknown }
    if (doc?.version === METADATA_VERSION && Array.isArray(doc.keys)) {
      const ids = new Set<string>()
      for (const k of doc.keys) {
        if (!isStoredKey(k) || ids.has(k.id)) continue
        ids.add(k.id)
        keys.push({ id: k.id, label: k.label, keyHash: k.keyHash, kind: k.kind, storage: k.storage })
      }
    }
  } catch {
    keys = []
  }
  metadataMemo = { path: metadataPath, stamp, keys }
  return keys
}

function writeStoredKeys(metadataPath: string, keys: StoredOpenAIPlatformKey[]): void {
  mkdirSync(dirname(metadataPath), { recursive: true })
  const tmp = `${metadataPath}.${randomBytes(8).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: METADATA_VERSION, keys }, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 })
  renameSync(tmp, metadataPath)
  metadataMemo = null
}

export class OpenAIPlatformKeyError extends Error {}

const LOCK_WAIT_MS = 10_000
const LOCK_STALE_MS = 30_000
const LOCK_POLL_MS = 50

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Run one read-modify-write of the metadata file under an exclusive lock
 *  file beside it, so two processes saving or removing keys at once (the tray
 *  and the desktop app, two terminals) never write back a stale list. The
 *  caller re-reads the metadata inside `fn`. A lock left by a dead process
 *  is taken over once it is LOCK_STALE_MS old. */
function withMetadataLock<T>(metadataPath: string, fn: () => T): T {
  mkdirSync(dirname(metadataPath), { recursive: true })
  const lockPath = `${metadataPath}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  let fd: number | null = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) { unlinkSync(lockPath); continue }
      } catch { continue }
      if (Date.now() > deadline) throw new OpenAIPlatformKeyError('Another CodeBurn process is changing the OpenAI Platform keys; try again in a moment.')
      sleepSync(LOCK_POLL_MS)
    }
  }
  try {
    metadataMemo = null
    return fn()
  } finally {
    closeSync(fd)
    try { unlinkSync(lockPath) } catch { /* already gone */ }
  }
}

export type SavedOpenAIPlatformKey = StoredOpenAIPlatformKey & {
  /** An OPENAI_ADMIN_KEY* env var provides this id and wins over the stored key. */
  shadowedByEnv?: true
}

/** Encrypt `value` into the OS store under `label` and record its metadata.
 *  The value is read back before the metadata names it, so a key the store
 *  cannot return is never listed as saved. */
export async function saveOpenAIPlatformKey(
  label: string,
  value: string,
  opts: OpenAIPlatformKeyStoreOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<SavedOpenAIPlatformKey> {
  const { metadataPath, createStore, openStore } = storeOptions(opts)
  const problem = openAIPlatformLabelProblem(label)
  if (problem) throw new OpenAIPlatformKeyError(problem[0]!.toUpperCase() + problem.slice(1))
  const id = openAIPlatformKeyId(label)
  const displayLabel = openAIPlatformKeyLabel(label)
  if (!id || !displayLabel) throw new OpenAIPlatformKeyError('A key label needs at least one letter or digit.')
  const secret = value.trim()
  if (!secret.startsWith('sk-')) throw new OpenAIPlatformKeyError('That is not an OpenAI key: every OpenAI key starts with "sk-".')

  // The slow part (a DPAPI encrypt and the read-back) runs outside the lock;
  // the metadata is re-read under it, so a key another process saved or
  // removed meanwhile is neither lost nor brought back.
  const spec = openAIPlatformSecretSpec(id, metadataPath)
  const store = createStore(spec)
  store.store(secret)
  if ((await store.retrieveAsync()) !== secret) {
    store.delete()
    // The write replaced any earlier key in this backend, so its row goes too.
    withMetadataLock(metadataPath, () => {
      const existing = readStoredOpenAIPlatformKeys(metadataPath)
      if (existing.find(k => k.id === id)?.storage === store.method()) writeStoredKeys(metadataPath, existing.filter(k => k.id !== id))
    })
    forgetKeyValues(id)
    throw new OpenAIPlatformKeyError(`The ${store.method()} secret store did not return the key it was given; nothing was saved.`)
  }

  const saved: StoredOpenAIPlatformKey = { id, label: displayLabel, keyHash: hashKey(secret), kind: openAIPlatformKeyKind(secret), storage: store.method() }
  withMetadataLock(metadataPath, () => {
    const existing = readStoredOpenAIPlatformKeys(metadataPath)
    const previous = existing.find(k => k.id === id)
    if (previous && previous.storage !== store.method()) openStore(spec, previous.storage).delete()
    writeStoredKeys(metadataPath, [...existing.filter(k => k.id !== id), saved])
  })
  forgetKeyValues(id)
  const shadowed = envKeyEntries(opts.env ?? process.env).some(k => k.id === id)
  return { ...saved, ...(shadowed ? { shadowedByEnv: true as const } : {}) }
}

/** Delete the stored key `label` names, secret and metadata. Absent: false.
 *  A secret the store still returns after its delete keeps its metadata row
 *  (so it can still be found and removed) and throws: a key is never reported
 *  removed while it is still on the machine. */
export function removeOpenAIPlatformKey(label: string, opts: OpenAIPlatformKeyStoreOptions = {}): { id: string; removed: boolean } {
  const { metadataPath, openStore } = storeOptions(opts)
  const id = openAIPlatformKeyId(label)
  if (!id) return { id, removed: false }
  return withMetadataLock(metadataPath, () => {
    const existing = readStoredOpenAIPlatformKeys(metadataPath)
    const entry = existing.find(k => k.id === id)
    if (!entry) return { id, removed: false }
    const store = openStore(openAIPlatformSecretSpec(id, metadataPath), entry.storage)
    store.delete()
    forgetKeyValues(id)
    if (store.retrieve() !== null) {
      throw new OpenAIPlatformKeyError(`The ${entry.storage} secret store still holds the key "${entry.label}" after deleting it, so it stays listed. Try again, or delete it from the OS secret store by hand.`)
    }
    writeStoredKeys(metadataPath, existing.filter(k => k.id !== id))
    return { id, removed: true }
  })
}

// ── Merged key set ─────────────────────────────────────────────────────

// Personal (or the plain OPENAI_ADMIN_KEY) first, then by label: the order the
// quota rows, `platform-key list` and the sources come in.
function keyRank(id: string): number {
  return id === 'personal' ? 0 : id === 'default' ? 1 : 2
}

function orderKeys(keys: OpenAIPlatformKey[]): OpenAIPlatformKey[] {
  return [...keys].sort((a, b) => {
    const rank = keyRank(a.id) - keyRank(b.id)
    if (rank !== 0) return rank
    const la = a.label.toLowerCase()
    const lb = b.label.toLowerCase()
    if (la !== lb) return la < lb ? -1 : 1
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/** Configured keys, without their values: env keys, then stored keys whose
 *  id and value no env key already covers. */
export function getOpenAIPlatformKeys(
  env: NodeJS.ProcessEnv = process.env,
  opts: Pick<OpenAIPlatformKeyStoreOptions, 'metadataPath'> = {},
): OpenAIPlatformKey[] {
  const fromEnv: OpenAIPlatformKey[] = envKeyEntries(env).map(({ id, label, keyHash, kind, source }) => ({ id, label, keyHash, kind, source }))
  const ids = new Set(fromEnv.map(k => k.id))
  const hashes = new Set(fromEnv.map(k => k.keyHash))
  const fromStore: OpenAIPlatformKey[] = []
  for (const k of readStoredOpenAIPlatformKeys(opts.metadataPath)) {
    // The same key stored twice, or also set in env, is one org: one source.
    if (ids.has(k.id) || hashes.has(k.keyHash)) continue
    ids.add(k.id)
    hashes.add(k.keyHash)
    fromStore.push({ id: k.id, label: k.label, keyHash: k.keyHash, kind: k.kind, source: 'store' })
  }
  return orderKeys([...fromEnv, ...fromStore])
}

// Decrypting spawns PowerShell (DPAPI) or the keychain tool, so a key read
// once stands for the process. Keyed by id and hash: a key replaced under the
// same id is read afresh.
const valueMemo = new Map<string, Promise<string | null>>()

function forgetKeyValues(id: string): void {
  for (const memoKey of valueMemo.keys()) if (memoKey.startsWith(`${id}|`)) valueMemo.delete(memoKey)
}

/** Drop decrypted key values (tests, and after a key changes). */
export function clearOpenAIPlatformKeyMemo(): void {
  valueMemo.clear()
  metadataMemo = null
}

/** The value of a configured key, for the bearer header only. Null when the
 *  key changed since it was listed, or the store cannot return it. */
export async function readOpenAIPlatformKeyValue(
  key: Pick<OpenAIPlatformKey, 'id' | 'keyHash' | 'source'>,
  opts: OpenAIPlatformKeyStoreOptions & { env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  if (key.source === 'env') {
    return envKeyEntries(opts.env ?? process.env).find(k => k.id === key.id && k.keyHash === key.keyHash)?.value ?? null
  }
  const { metadataPath, readMany } = storeOptions(opts)
  const memoKey = `${key.id}|${key.keyHash}`
  const hit = valueMemo.get(memoKey)
  if (hit) return hit
  const stored = readStoredOpenAIPlatformKeys(metadataPath)
  const entry = stored.find(k => k.id === key.id && k.keyHash === key.keyHash)
  if (!entry) return null
  // The first decrypt reads every configured stored key this process has not
  // read yet, in one go: a run that fetches with N keys pays one PowerShell
  // start (DPAPI), not N in a row.
  const configured = new Set(getOpenAIPlatformKeys(opts.env ?? process.env, { metadataPath })
    .filter(k => k.source === 'store')
    .map(k => `${k.id}|${k.keyHash}`))
  const batch = [entry, ...stored.filter(k => k !== entry && configured.has(`${k.id}|${k.keyHash}`) && !valueMemo.has(`${k.id}|${k.keyHash}`))]
  const values = readMany(batch.map(k => ({ spec: openAIPlatformSecretSpec(k.id, metadataPath), method: k.storage }))).catch(() => batch.map(() => null))
  batch.forEach((k, i) => {
    const kMemo = `${k.id}|${k.keyHash}`
    const pending = values.then(read => {
      const value = read[i] ?? null
      return value && hashKey(value) === k.keyHash ? value : null
    })
    valueMemo.set(kMemo, pending)
    // A key that could not be read is tried again on the next call.
    void pending.then(value => { if (value === null && valueMemo.get(kMemo) === pending) valueMemo.delete(kMemo) })
  })
  return valueMemo.get(memoKey)!
}

/** Identity of the configured key set for the session-cache env fingerprint:
 * a hash over each key's id and keyHash (env and stored alike), '' when no key
 * is set. */
export function openAIPlatformEnvFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const keys = getOpenAIPlatformKeys(env)
  if (keys.length === 0) return ''
  const material = keys.map(k => `${k.id}=${k.keyHash}`).sort().join('\n')
  return createHash('sha256').update(material).digest('hex').slice(0, 16)
}

// No ':' or '#': fingerprintFile retries a missing path's prefix before either
// as an on-disk database, and a relative prefix would stat the cwd.
export function openAIPlatformSourcePath(key: Pick<OpenAIPlatformKey, 'id' | 'keyHash'>): string {
  return `${SOURCE_PREFIX}/${key.id}/${key.keyHash}`
}

export type OpenAIPlatformOrgPrints = {
  /** Both endpoints answered and at least one had data. */
  orgPrint?: string
  /** A nonempty bill, including every dated line item. */
  costPrint?: string
}

/** When usage failed, an identical bill can identify a single complete
 *  response. Never let a partial response join conflicting organizations. */
export function resolveOpenAIPlatformOrgPrints(reads: readonly (OpenAIPlatformOrgPrints | null)[]): (string | undefined)[] {
  const byBill = new Map<string, string | null>()
  for (const read of reads) {
    if (!read?.costPrint || !read.orgPrint) continue
    const known = byBill.get(read.costPrint)
    byBill.set(read.costPrint, known === undefined || known === read.orgPrint ? read.orgPrint : null)
  }
  return reads.map(read => {
    if (!read?.costPrint || read.orgPrint) return read?.orgPrint
    return byBill.get(read.costPrint) ?? undefined
  })
}

// ── Fetch issues ───────────────────────────────────────────────────────

/** A key whose usage fetch failed, for the providerDetails row. The message
 *  is human text only: no key material, no raw response body. */
export type OpenAIPlatformIssue = {
  accountId: string
  label: string
  kind: 'accessDenied' | 'unreachable'
  message: string
}

const issues = new Map<string, { at: number; id: string; kind: OpenAIPlatformIssue['kind']; message: string }>()

/** Record the outcome of a key's fetch: an issue, or null once it worked. */
export function recordOpenAIPlatformIssue(
  key: Pick<OpenAIPlatformKey, 'id' | 'keyHash'>,
  issue: Pick<OpenAIPlatformIssue, 'kind' | 'message'> | null,
  now: number = Date.now(),
): void {
  if (issue) issues.set(key.keyHash, { at: now, id: key.id, kind: issue.kind, message: issue.message })
  else issues.delete(key.keyHash)
}

/** Issues from fetches still standing (within the fetch memo's lifetime), for
 *  keys still configured, in key order. `accountId` narrows to one key. */
export function openAIPlatformIssues(opts: { accountId?: string; now?: number } = {}): OpenAIPlatformIssue[] {
  if (issues.size === 0) return []
  const now = opts.now ?? Date.now()
  const out: OpenAIPlatformIssue[] = []
  for (const key of getOpenAIPlatformKeys()) {
    if (opts.accountId !== undefined && key.id !== opts.accountId) continue
    const entry = issues.get(key.keyHash)
    if (!entry || entry.id !== key.id || now - entry.at >= OPENAI_PLATFORM_FETCH_TTL_MS) continue
    out.push({ accountId: key.id, label: key.label, kind: entry.kind, message: entry.message })
  }
  return out
}

export function clearOpenAIPlatformIssues(): void {
  issues.clear()
}
