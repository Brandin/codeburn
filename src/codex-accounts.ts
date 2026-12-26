// Extra Codex logins live in their own CODEX_HOME. The Codex app and `codex login`
// write the default one to ~/.codex, and rewrite it when the desktop account
// switches. A pinned sibling (~/.codex_personal, ~/.codex_business) keeps its own
// auth.json and its own usage limit. Its session history can still live on the
// default home (its sessions/ a link back into ~/.codex), so usage is split by
// the account each rollout names, not by the folder the rollout sits in.
// This module finds the logins for the live quota read, names the account behind
// each usage key (readCodexAccountDirectory / resolveCodexAccount), and lists the
// extra homes the session walk covers (codexSessionHomes).
//
// Keep discovery and labels in step with app/electron/quota/codex-accounts.ts.
// The desktop app cannot import this package. The account directory is CLI-only.

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'

import { getConfigFilePath, readConfig } from './config.js'
import { physicalPathKey } from './launcher-homes.js'

export type CodexAccountHome = {
  exportKey?: string
  id: string
  label: string
  /** Directory that holds this login's auth.json. */
  path: string
  authPath: string
  /** The Codex app home at ~/.codex. */
  primary: boolean
  /** This pinned home replaced ~/.codex during workspace deduplication. */
  matchesPrimary?: true
}

const SIBLING_HOME = /^\.codex[_-].+/

export type DiscoverCodexAccountsOptions = {
  homeDir?: string
  /** `null` ignores CODEX_HOME. Omit only on the real process, which reads the env. */
  codexHome?: string | null
  /** Omit only on the real process, which reads config.json. Tests pass `[]`. */
  configHomes?: string[]
  exists?: (authPath: string) => boolean
  listHome?: (homeDir: string) => string[]
}

function expandHome(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(home, value.slice(2))
  return value
}

function identity(dir: string): string {
  try {
    return resolve(dir).toLowerCase()
  } catch {
    return dir.toLowerCase()
  }
}

function authFileExists(authPath: string): boolean {
  try {
    return existsSync(authPath) && statSync(authPath).isFile()
  } catch {
    return false
  }
}

function listDirectory(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return cleaned || 'account'
}

function titleCase(value: string): string {
  return value.replace(/[-_]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())
}

const PINNED_PERSONAL_DIR = /^\.codex[_-]personal$/i

function isDefaultCodexHome(dir: string, home: string): boolean {
  const base = basename(dir)
  return base === '.codex' || identity(dir) === identity(join(home, '.codex'))
}

function isPinnedPersonalDir(dir: string): boolean {
  return PINNED_PERSONAL_DIR.test(basename(dir))
}

/** `~/.codex` is Personal until `~/.codex_personal` holds a login, and then it is
 *  Desktop: the app rewrites `~/.codex` when the desktop account switches.
 *  `~/.codex_personal` is Personal and `~/.codex_business` is Business. Anything
 *  else uses its suffix. */
export function labelCodexHome(
  dir: string,
  home = homedir(),
  options?: { pinnedPersonal?: boolean },
): { id: string; label: string } {
  if (isDefaultCodexHome(dir, home)) {
    return options?.pinnedPersonal
      ? { id: 'desktop', label: 'Desktop' }
      : { id: 'personal', label: 'Personal' }
  }
  const suffix = basename(dir).match(/^\.codex[_-](.+)$/)?.[1] ?? basename(dir)
  return { id: slug(suffix), label: titleCase(suffix) }
}

async function configuredHomes(): Promise<string[]> {
  const config = await readConfig().catch(() => null)
  const homes = config?.codexHomes
  return Array.isArray(homes) ? homes.filter((entry): entry is string => typeof entry === 'string') : []
}

function candidateHomes(home: string, envHome: string | null | undefined, names: string[], configHomes: string[]): string[] {
  const candidates = [join(home, '.codex')]
  if (envHome && envHome.trim()) candidates.push(resolve(expandHome(envHome.trim(), home)))
  for (const name of names) {
    if (SIBLING_HOME.test(name)) candidates.push(join(home, name))
  }
  for (const extra of configHomes) {
    if (extra.trim()) candidates.push(resolve(expandHome(extra.trim(), home)))
  }
  return candidates
}

function uniqueHomeLabel(dir: string, home: string, usedIds: Set<string>, pinnedPersonal = false): { id: string; label: string } {
  let { id, label } = labelCodexHome(dir, home, { pinnedPersonal })
  if (usedIds.has(id)) {
    let n = 2
    while (usedIds.has(`${id}-${n}`)) n += 1
    id = `${id}-${n}`
    label = `${label} ${n}`
  }
  usedIds.add(id)
  return { id, label }
}

/** Two folders on one ChatGPT workspace are one login. A sibling wins over
 *  `~/.codex`: the desktop app rewrites that file when its account switches,
 *  and the pinned folder is the one that stays put. */
function distinctLogins<T extends { primary: boolean; accountId?: string }>(homes: T[]): T[] {
  const ranked = [...homes].sort((a, b) => Number(a.primary) - Number(b.primary))
  const seen = new Set<string>()
  const kept = new Set<T>()
  for (const home of ranked) {
    if (home.accountId) {
      if (seen.has(home.accountId)) continue
      seen.add(home.accountId)
    }
    kept.add(home)
  }
  return homes.filter(home => kept.has(home))
}

/**
 * Homes to read for quota. A single login only needs an entry when a pinned
 * home replaces the default as the source for the Codex provider row.
 * `~/.codex` is always a candidate. So is `CODEX_HOME` when it points somewhere
 * else, every sibling `~/.codex_*` / `~/.codex-*`, and `codexHomes` in config.json.
 */
export async function discoverCodexAccountHomes(
  options?: DiscoverCodexAccountsOptions,
): Promise<CodexAccountHome[]> {
  const home = options?.homeDir ?? homedir()
  const exists = options?.exists ?? authFileExists
  const listHome = options?.listHome ?? listDirectory
  const configHomes = options?.configHomes ?? (options === undefined ? await configuredHomes() : [])
  const envHome = options === undefined ? process.env['CODEX_HOME'] : options.codexHome

  // The same candidates, physical dedupe and reserved ids as the usage side
  // (readCodexAccountDirectory), so a quota account's id is the id the usage
  // payload gives that login: a folder linked to another is one home (one
  // fetch, one token refresh), and a `.codex_other` home is `other-2` on both.
  const { primaryKey, dirs } = listCandidateHomes(home, envHome, listHome(home), configHomes, '')
  const pinnedPersonal = dirs.some(({ dir }) => isPinnedPersonalDir(dir) && exists(join(dir, 'auth.json')))
  const usedIds = new Set(RESERVED_ACCOUNT_IDS)
  const found: Array<CodexAccountHome & { accountId?: string }> = []
  for (const { dir, key } of dirs) {
    const authPath = join(dir, 'auth.json')
    if (!exists(authPath)) continue
    const { id, label } = uniqueHomeLabel(dir, home, usedIds, pinnedPersonal)
    const raw = await readAuthFile(authPath)
    const accountId = raw ? authIdentity(raw).accountId : undefined
    found.push({ id, label, path: dir, authPath, primary: key === primaryKey, ...(accountId ? { accountId } : {}) })
  }
  const primaryId = found.find(home => home.primary)?.accountId
  const homes: CodexAccountHome[] = distinctLogins(found).map(({ id, label, path, authPath, primary, accountId }) => ({
    id, label, path, authPath, primary,
    ...(!primary && accountId && accountId === primaryId ? { matchesPrimary: true as const } : {}),
    ...(process.env['CODEBURN_MISSION_CONTROL_EXPORT'] === '1' && accountId
      ? { exportKey: createHash('sha256').update('mission-control:codex:v1:' + accountId).digest('hex') } : {}),
  }))

  if (homes.length < 2 && !homes[0]?.matchesPrimary) return []
  homes.sort((a, b) => Number(b.primary) - Number(a.primary) || a.label.localeCompare(b.label))
  return homes
}

/**
 * Homes besides the primary walk whose rollouts count toward usage: each sibling
 * `~/.codex_*` / `~/.codex-*` that holds an auth.json, by name, then `codexHomes`
 * from config.json, which the user named on purpose and so need no login. A home
 * whose sessions/ links into a tree already walked adds nothing; the walk skips
 * trees it has seen.
 */
export async function codexSessionHomes(options?: DiscoverCodexAccountsOptions): Promise<string[]> {
  const home = options?.homeDir ?? homedir()
  const exists = options?.exists ?? authFileExists
  const listHome = options?.listHome ?? listDirectory
  const configHomes = options?.configHomes ?? (options === undefined ? await configuredHomes() : [])
  const siblings = listHome(home)
    .filter(name => SIBLING_HOME.test(name))
    .sort()
    .map(name => join(home, name))
    .filter(dir => exists(join(dir, 'auth.json')))
  const configured = configHomes
    .filter(entry => entry.trim())
    .map(entry => resolve(expandHome(entry.trim(), home)))
  return [...siblings, ...configured]
}

/** One Codex login, as usage reports name it. */
export type CodexAccountDirectoryEntry = {
  id: string
  label: string
  /** Directory that holds this login's auth.json. */
  path: string
  /** `~/.codex`, the Codex app login. */
  primary: boolean
  /** ChatGPT account (workspace) id: auth.json `tokens.account_id`, else the
   *  id_token's `chatgpt_account_id` claim. An identifier, so it is matched
   *  against rollouts locally and never printed or exported. */
  accountId?: string
  /** The id_token's `chatgpt_plan_type` claim, e.g. `plus`, `team`. */
  plan?: string
}

export type ReadCodexAccountDirectoryOptions = {
  homeDir?: string
  /** `null` ignores CODEX_HOME. Omit only on the real process, which reads the env. */
  codexHome?: string | null
  /** Omit only on the real process, which reads config.json. Tests pass `[]`. */
  configHomes?: string[]
  /** An auth.json's text, or null when there is none. Injecting it turns the
   *  per-process memo off. */
  readFile?: (authPath: string) => Promise<string | null>
  listHome?: (homeDir: string) => string[]
}

export type ResolvedCodexAccount = { id: string; label: string; plan?: string }

const OTHER_ACCOUNT: ResolvedCodexAccount = { id: 'other', label: 'Other' }
const UNATTRIBUTED_ACCOUNT: ResolvedCodexAccount = { id: 'unattributed', label: 'Unattributed' }
// A home folder named after a fallback bucket must not merge into it.
const RESERVED_ACCOUNT_IDS = [OTHER_ACCOUNT.id, UNATTRIBUTED_ACCOUNT.id]

const AUTH_READ_CAP = 64 * 1024

async function readAuthFile(authPath: string): Promise<string | null> {
  try {
    const info = await stat(authPath)
    if (!info.isFile()) return null
    // Present but not readable as a login: the home still counts, unnamed.
    if (info.size > AUTH_READ_CAP) return ''
    return await readFile(authPath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : ''
  }
}

function pathStamp(path: string): string | null {
  try {
    const info = statSync(path)
    return `${info.ino}:${info.size}:${info.mtimeMs}`
  } catch {
    return null
  }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

// The id_token's OpenAI auth claims. The payload is only decoded, never
// verified: it names an account for a label and grants nothing.
function idTokenAuthClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== 'string') return undefined
  const payload = token.split('.')[1]
  if (!payload) return undefined
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    const auth = claims && typeof claims === 'object' ? (claims as Record<string, unknown>)['https://api.openai.com/auth'] : undefined
    return auth && typeof auth === 'object' && !Array.isArray(auth) ? auth as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

// Only the two identity facts leave here. The tokens themselves never do.
function authIdentity(raw: string): { accountId?: string; plan?: string } {
  let doc: unknown
  try {
    doc = JSON.parse(raw)
  } catch {
    return {}
  }
  const tokens = doc && typeof doc === 'object' ? (doc as Record<string, unknown>)['tokens'] : undefined
  if (!tokens || typeof tokens !== 'object') return {}
  const { account_id: rawAccountId, id_token: idToken } = tokens as Record<string, unknown>
  const claims = idTokenAuthClaims(idToken)
  const accountId = nonEmptyString(rawAccountId) ?? nonEmptyString(claims?.['chatgpt_account_id'])
  const plan = nonEmptyString(claims?.['chatgpt_plan_type'])
  return { ...(accountId ? { accountId } : {}), ...(plan ? { plan } : {}) }
}

type CandidateHomes = { key: string; primaryKey: string; dirs: Array<{ dir: string; key: string }> }

let directoryMemo: { key: string; homes: CodexAccountDirectoryEntry[] } | null = null
let candidatesMemo: CandidateHomes | null = null

export function clearCodexAccountDirectoryCache(): void {
  directoryMemo = null
  candidatesMemo = null
}

function listCandidateHomes(
  home: string,
  envHome: string | null | undefined,
  names: string[],
  configHomes: string[],
  key: string,
): CandidateHomes {
  const dirs: CandidateHomes['dirs'] = []
  const seen = new Set<string>()
  for (const dir of candidateHomes(home, envHome, names, configHomes)) {
    const physical = physicalPathKey(dir)
    if (seen.has(physical)) continue
    seen.add(physical)
    dirs.push({ dir, key: physical })
  }
  return { key, primaryKey: physicalPathKey(join(home, '.codex')), dirs }
}

/**
 * Every home that holds a Codex auth.json, with the account and plan its login
 * names - one home is enough, unlike discoverCodexAccountHomes. Candidates are
 * the same: `~/.codex`, `CODEX_HOME`, sibling `~/.codex_*` / `~/.codex-*`, and
 * config `codexHomes`, one per physical folder. Memoized per process until an
 * auth.json is replaced or the candidate set moves.
 */
export async function readCodexAccountDirectory(
  options?: ReadCodexAccountDirectoryOptions,
): Promise<CodexAccountDirectoryEntry[]> {
  const home = options?.homeDir ?? homedir()
  const envHome = options === undefined ? process.env['CODEX_HOME'] : options.codexHome
  const read = options?.readFile

  // Listing the candidates reads config.json, lists the home folder and
  // resolves a realpath per folder. That list only moves when the home folder
  // gains or loses an entry, config.json is rewritten or CODEX_HOME changes,
  // so a stat of those two paths reuses it. A warm call, which every served
  // request makes through providerAccountsFingerprint, is then those two stats
  // plus one per auth.json.
  const configHomesKey = options?.configHomes ?? (options === undefined ? pathStamp(getConfigFilePath()) : [])
  const candidatesKey = read || options?.listHome
    ? undefined
    : JSON.stringify([home, envHome ?? null, pathStamp(home), configHomesKey])
  let candidates = candidatesKey !== undefined && candidatesMemo?.key === candidatesKey ? candidatesMemo : null
  if (!candidates) {
    const listHome = options?.listHome ?? listDirectory
    const configHomes = options?.configHomes ?? (options === undefined ? await configuredHomes() : [])
    candidates = listCandidateHomes(home, envHome, listHome(home), configHomes, candidatesKey ?? '')
    if (candidatesKey !== undefined) candidatesMemo = candidates
  }
  const { primaryKey, dirs } = candidates

  const memoKey = read ? undefined : JSON.stringify([home, ...dirs.map(({ dir, key }) => [dir, key, pathStamp(join(dir, 'auth.json'))])])
  if (memoKey !== undefined && directoryMemo?.key === memoKey) return directoryMemo.homes.map(entry => ({ ...entry }))

  const present: Array<{ dir: string; key: string; raw: string }> = []
  for (const { dir, key } of dirs) {
    const raw = await (read ?? readAuthFile)(join(dir, 'auth.json'))
    if (raw === null) continue
    present.push({ dir, key, raw })
  }
  const pinnedPersonal = present.some(row => isPinnedPersonalDir(row.dir))
  const usedIds = new Set(RESERVED_ACCOUNT_IDS)
  const labeled: CodexAccountDirectoryEntry[] = present.map(row => {
    const { id, label } = uniqueHomeLabel(row.dir, home, usedIds, pinnedPersonal)
    return { id, label, path: row.dir, primary: row.key === primaryKey, ...authIdentity(row.raw) }
  })
  const homes = distinctLogins(labeled)
  homes.sort((a, b) => Number(b.primary) - Number(a.primary) || a.label.localeCompare(b.label))
  if (memoKey !== undefined) directoryMemo = { key: memoKey, homes }
  return homes.map(entry => ({ ...entry }))
}

/** Workspace plans (Business, Team, Enterprise, Edu) versus individual ones. */
export function codexPlanFamily(plan: string): 'workspace' | 'personal' {
  return /business|team|enterprise|edu/i.test(plan) ? 'workspace' : 'personal'
}

function accountOf(home: CodexAccountDirectoryEntry): ResolvedCodexAccount {
  return { id: home.id, label: home.label, ...(home.plan ? { plan: home.plan } : {}) }
}

/**
 * The login a call's `account` key belongs to. A creator id matches the home
 * whose login names it. A `plan:<plan_type>` key, from a rollout older than
 * creator ids, matches the one home on that exact plan, else the one home in the
 * plan's family. No match is Other; no key at all is Unattributed.
 */
export function resolveCodexAccount(
  key: string | undefined,
  directory: readonly CodexAccountDirectoryEntry[],
): ResolvedCodexAccount {
  if (!key) return { ...UNATTRIBUTED_ACCOUNT }
  if (key.startsWith('plan:')) {
    const plan = key.slice('plan:'.length)
    if (!plan) return { ...UNATTRIBUTED_ACCOUNT }
    const exact = directory.filter(home => home.plan === plan)
    if (exact.length === 1) return accountOf(exact[0]!)
    const family = codexPlanFamily(plan)
    const sameFamily = directory.filter(home => home.plan !== undefined && codexPlanFamily(home.plan) === family)
    return sameFamily.length === 1 ? accountOf(sameFamily[0]!) : { ...OTHER_ACCOUNT }
  }
  const home = directory.find(entry => entry.accountId === key)
  return home ? accountOf(home) : { ...OTHER_ACCOUNT }
}

/** Changes whenever resolveCodexAccount could answer differently. A digest, so
 *  no account id survives into it. */
export function codexAccountDirectoryFingerprint(directory: readonly CodexAccountDirectoryEntry[]): string {
  const parts = directory.map(home => [home.id, home.label, home.accountId ?? null, home.plan ?? null])
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}
