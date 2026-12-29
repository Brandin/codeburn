// Extra Codex logins. Keep in step with src/codex-accounts.ts. This package
// cannot import the CLI sources (electron tsconfig rootDir is electron/).

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { fetchCodexQuota } from './codex'
import type { QuotaProvider, QuotaWindow } from './types'

export type CodexAccountHome = {
  id: string
  label: string
  path: string
  authPath: string
  primary: boolean
}

const SIBLING_HOME = /^\.codex[_-].+/

export type DiscoverCodexAccountsOptions = {
  homeDir?: string
  codexHome?: string | null
  configHomes?: string[]
  exists?: (authPath: string) => boolean
  listHome?: (homeDir: string) => string[]
}

function expandHome(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

// The physical folder, as src/launcher-homes.ts physicalPathKey: a home linked to
// another is one login, and case folds only where the file system does.
function identity(dir: string): string {
  let real: string
  try {
    real = realpathSync(dir)
  } catch {
    real = path.resolve(dir)
  }
  return process.platform === 'win32' ? real.toLowerCase() : real
}

// Ids the usage side gives rollouts that match no home, so no folder may take one.
const RESERVED_ACCOUNT_IDS = ['other', 'unattributed']

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
  return cleaned || 'account'
}

function titleCase(value: string): string {
  return value.replace(/[-_]+/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())
}

const PINNED_PERSONAL_DIR = /^\.codex[_-]personal$/i

function isPinnedPersonalDir(dir: string): boolean {
  return PINNED_PERSONAL_DIR.test(path.basename(dir))
}

export function labelCodexHome(
  dir: string,
  home = os.homedir(),
  options?: { pinnedPersonal?: boolean },
): { id: string; label: string } {
  const base = path.basename(dir)
  if (base === '.codex' || identity(dir) === identity(path.join(home, '.codex'))) {
    return options?.pinnedPersonal
      ? { id: 'desktop', label: 'Desktop' }
      : { id: 'personal', label: 'Personal' }
  }
  const suffix = base.match(/^\.codex[_-](.+)$/)?.[1] ?? base
  return { id: slug(suffix), label: titleCase(suffix) }
}

function claimAccountId(token: unknown): string | undefined {
  if (typeof token !== 'string') return undefined
  const payload = token.split('.')[1]
  if (!payload) return undefined
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>
    const auth = claims['https://api.openai.com/auth']
    if (!auth || typeof auth !== 'object' || Array.isArray(auth)) return undefined
    const id = (auth as Record<string, unknown>).chatgpt_account_id
    return typeof id === 'string' && id ? id : undefined
  } catch {
    return undefined
  }
}

function accountIdOf(raw: string): string | undefined {
  let doc: unknown
  try { doc = JSON.parse(raw) } catch { return undefined }
  const tokens = doc && typeof doc === 'object' ? (doc as Record<string, unknown>).tokens : undefined
  if (!tokens || typeof tokens !== 'object') return undefined
  const row = tokens as Record<string, unknown>
  const accountId = row.account_id
  return (typeof accountId === 'string' && accountId ? accountId : undefined) ?? claimAccountId(row.id_token)
}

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

async function configuredHomes(): Promise<string[]> {
  try {
    const raw = await readFile(path.join(os.homedir(), '.config', 'codeburn', 'config.json'), 'utf8')
    const parsed = JSON.parse(raw) as { codexHomes?: unknown }
    return Array.isArray(parsed.codexHomes)
      ? parsed.codexHomes.filter((entry): entry is string => typeof entry === 'string')
      : []
  } catch {
    return []
  }
}

export async function discoverCodexAccountHomes(
  options?: DiscoverCodexAccountsOptions,
): Promise<CodexAccountHome[]> {
  const home = options?.homeDir ?? os.homedir()
  const exists = options?.exists ?? ((authPath: string) => {
    try { return existsSync(authPath) && statSync(authPath).isFile() } catch { return false }
  })
  const listHome = options?.listHome ?? ((dir: string) => {
    try { return readdirSync(dir) } catch { return [] }
  })
  const configHomes = options?.configHomes ?? (options === undefined ? await configuredHomes() : [])
  const envHome = options === undefined ? process.env['CODEX_HOME'] : options.codexHome

  const candidates = [path.join(home, '.codex')]
  if (envHome && envHome.trim()) candidates.push(path.resolve(expandHome(envHome.trim(), home)))
  for (const name of listHome(home)) {
    if (SIBLING_HOME.test(name)) candidates.push(path.join(home, name))
  }
  for (const extra of configHomes) {
    if (extra.trim()) candidates.push(path.resolve(expandHome(extra.trim(), home)))
  }

  const seen = new Set<string>()
  const uniqueDirs: string[] = []
  for (const dir of candidates) {
    const key = identity(dir)
    if (seen.has(key)) continue
    seen.add(key)
    uniqueDirs.push(dir)
  }
  const authed = uniqueDirs.filter(dir => exists(path.join(dir, 'auth.json')))
  const pinnedPersonal = authed.some(dir => isPinnedPersonalDir(dir))
  const usedIds = new Set<string>(RESERVED_ACCOUNT_IDS)
  const found: Array<CodexAccountHome & { accountId?: string }> = []
  for (const dir of authed) {
    const authPath = path.join(dir, 'auth.json')
    let { id, label } = labelCodexHome(dir, home, { pinnedPersonal })
    if (usedIds.has(id)) {
      let n = 2
      while (usedIds.has(`${id}-${n}`)) n += 1
      id = `${id}-${n}`
      label = `${label} ${n}`
    }
    usedIds.add(id)
    let accountId: string | undefined
    try { accountId = accountIdOf(await readFile(authPath, 'utf8')) } catch { accountId = undefined }
    found.push({
      id,
      label,
      path: dir,
      authPath,
      primary: identity(dir) === identity(path.join(home, '.codex')),
      ...(accountId ? { accountId } : {}),
    })
  }
  const homes: CodexAccountHome[] = distinctLogins(found).map(({ id, label, path: homePath, authPath, primary }) => (
    { id, label, path: homePath, authPath, primary }
  ))

  if (homes.length < 2) return []
  homes.sort((a, b) => Number(b.primary) - Number(a.primary) || a.label.localeCompare(b.label))
  return homes
}

function windowsOf(quota: QuotaProvider): QuotaWindow[] {
  return quota.details.length > 0 ? quota.details : quota.primary ? [quota.primary] : []
}

/** One Codex card, with each login's windows labeled. A login that failed stays
 *  in the footer so the card still shows the accounts that answered. */
export function mergeCodexAccounts(
  primary: QuotaProvider,
  homes: CodexAccountHome[],
  extras: ReadonlyMap<string, QuotaProvider>,
): QuotaProvider {
  if (homes.length < 2) return primary
  const details: QuotaWindow[] = []
  const footers: string[] = []
  const plans: string[] = []
  let fullest: QuotaWindow | null = null
  let anyConnected = false
  for (const home of homes) {
    const quota = home.primary ? primary : extras.get(home.authPath)
    if (!quota) continue
    if (quota.connection !== 'connected') {
      if (quota.rateLimited) footers.push(`${home.label}: rate limited, retrying`)
      else if (quota.footerLines[0]) footers.push(`${home.label}: ${quota.footerLines[0]}`)
      else footers.push(`${home.label}: not connected`)
      continue
    }
    anyConnected = true
    if (quota.planLabel) plans.push(`${home.label} ${quota.planLabel}`)
    for (const row of windowsOf(quota)) {
      const labeled = { ...row, label: `${home.label} · ${row.label}` }
      details.push(labeled)
      if (!fullest || labeled.percent > fullest.percent) fullest = labeled
    }
    for (const line of quota.footerLines) footers.push(`${home.label} · ${line}`)
  }
  if (!anyConnected) return primary
  return {
    ...primary,
    connection: 'connected',
    rateLimited: false,
    connectable: false,
    planLabel: plans.length > 0 ? plans.join(', ') : primary.planLabel,
    details,
    primary: fullest,
    footerLines: footers,
  }
}

export function readCodexAccount(authPath: string, signal: AbortSignal, background = false): ReturnType<typeof fetchCodexQuota> {
  return fetchCodexQuota({
    signal,
    background,
    allowKeychain: false,
    authPath,
    openaiAuthPath: `${authPath}.unused-app-support`,
  })
}
