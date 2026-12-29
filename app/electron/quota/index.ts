import os from 'node:os'
import path from 'node:path'

import { fetchAntigravityQuota } from './antigravity'
import { claudeConfigDir, currentClaudeCredentialKey, fetchClaudeQuota, forgetClaudeLogin, holdsClaudeLogin } from './claude'
import { discoverCodexAccountHomes, mergeCodexAccounts, readCodexAccount, type CodexAccountHome } from './codex-accounts'
import { accountMarker } from './account'
import { fetchCodexQuota } from './codex'
import { fetchCopilotQuota } from './copilot'
import { fetchGeminiQuota } from './gemini'
import { fetchGrokbotQuota, grokbotInstalled } from './grokbot'
import { fetchKimiQuota } from './kimi'
import { fetchOpenAIPlatformQuota } from './openai-platform'
import type { FreshQuota } from './limit-history'
import { atomicWriteSecureFile, forgetKeychainRefusals, readSecureFile, sanitizeError } from './security'
import type { ProviderName, QuotaProvider } from './types'
import { fetchZcodeQuota } from './zcode'
import { spawnCli } from '../cli'

export type { PlatformAccountReport, QuotaProvider, QuotaWindow } from './types'
export { sanitizeError } from './security'

type Blocked = Partial<Record<ProviderName, string>> & { claudeCredential?: string }
/** `partial`: good enough to show, but not to keep, because part of the answer did not arrive. */
type FetchResult = { quota: QuotaProvider; retryAfterSeconds?: number; credentialKey?: string; account?: string; accountName?: string; partial?: boolean }
/** `keepLogin`: only where a history is kept, which goes on when nobody is there to open the Keychain. */
type FetcherOptions = { signal: AbortSignal; allowKeychain: boolean; background: boolean; keepLogin: boolean }
type LocalProvider = Exclude<ProviderName, 'openai-platform'>
type QuotaDeps = {
  claude: (options: FetcherOptions) => Promise<FetchResult>
  codex: (options: FetcherOptions) => Promise<FetchResult>
  /** Empty unless the production service passes the real scan. Tests stay off the machine's logins. */
  codexAccountHomes: () => Promise<CodexAccountHome[]>
  readCodexAccount: (authPath: string, signal: AbortSignal, background: boolean) => Promise<FetchResult>
  gemini: (options: FetcherOptions) => Promise<FetchResult>
  copilot: (options: FetcherOptions) => Promise<FetchResult>
  antigravity: (options: FetcherOptions) => Promise<FetchResult>
  kimi: (options: FetcherOptions) => Promise<FetchResult>
  zcode: (options: FetcherOptions) => Promise<FetchResult>
  grokbot: (options: FetcherOptions) => Promise<FetchResult>
  grokbotInstalled: () => boolean
  /** Null means no row (no key configured). The default answers null, like the
   *  Codex homes scan's, so a test never spawns the CLI; the production service
   *  passes the CLI read. */
  openaiPlatform: (options: FetcherOptions) => Promise<FetchResult | null>
  /** How long the answer waits on the platform read once every local card is
   *  in. A slower read lands in the cache when it finishes. */
  platformGraceMs: number
  claudeCredentialKey: () => Promise<string | null>
  statePath: string
  readFile: typeof readSecureFile
  writeFile: typeof atomicWriteSecureFile
  now: () => number
  refreshMs: number
  antigravityWaitMs: number
}

const PROVIDERS: ProviderName[] = ['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'grokbot', 'openai-platform']
const LOCAL_PROVIDERS = PROVIDERS.filter((provider): provider is LocalProvider => provider !== 'openai-platform')
const LATE = Symbol('late')
/** One finished platform read: its row (null: no key) and the generation it
 *  was read under. */
type PlatformRead = { row: QuotaProvider | null; generation: number }

const defaultDeps: QuotaDeps = {
  claude: options => fetchClaudeQuota({ ...options, configDir: claudeConfigDir() }),
  codex: fetchCodexQuota,
  codexAccountHomes: async () => [],
  readCodexAccount,
  gemini: fetchGeminiQuota,
  copilot: fetchCopilotQuota,
  // Antigravity is read from localhost or through `codeburn quota`, neither of which
  // opens the keychain, so it ignores the abort/keychain options. The command starts
  // agy and its answer is not kept, so the app does not run it when nobody is looking.
  antigravity: ({ background }) => fetchAntigravityQuota(background ? { hasAgy: () => false } : {}),
  kimi: fetchKimiQuota,
  zcode: fetchZcodeQuota,
  grokbot: fetchGrokbotQuota,
  grokbotInstalled,
  openaiPlatform: async () => null,
  platformGraceMs: 3_000,
  claudeCredentialKey: () => currentClaudeCredentialKey(claudeConfigDir()),
  statePath: path.join(os.homedir(), '.codeburn', 'quota-backoff.json'),
  readFile: readSecureFile,
  writeFile: atomicWriteSecureFile,
  now: Date.now,
  // Politeness floor: quota stays gentle regardless of the app refresh cadence.
  // A user-initiated force refresh still bypasses this (invalidate()).
  refreshMs: 5 * 60_000,
  // `codeburn quota` answers in about a second, but can take 13 when agy hangs, or wait for a free slot.
  antigravityWaitMs: 3_000,
}

function unavailable(provider: ProviderName, connection: QuotaProvider['connection']): QuotaProvider {
  return { provider, connection, primary: null, details: [], planLabel: null, footerLines: [] }
}

/** The promise's value if it settles within `ms`, else LATE. */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([promise, new Promise<typeof LATE>(resolve => { timer = setTimeout(() => resolve(LATE), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The Codex live gauge needs read-write access to the Codex CLI's own
 * `~/.codex/auth.json`, because refreshing the OAuth grant rotates the token
 * and writes it back. A store-distributed snap should not hold write access to
 * another vendor's credential file, so the snap's personal-files declaration
 * requests neither that file nor a Codex root, and the gauge is disabled here
 * to match. Codex usage and cost analytics are unaffected: those come from the
 * session rollouts under `~/.codex/sessions`, which the snap does read.
 */
function codexQuotaSupported(): boolean {
  return !process.env['SNAP']
}

export class QuotaService {
  private readonly deps: QuotaDeps
  /** Told of every answer that came straight from a service. Unset wherever no history is kept. */
  onFresh: ((fresh: FreshQuota[]) => void) | null = null
  private cache: { at: number; value: QuotaProvider[]; disabledKey: string } | null = null
  private flight: Promise<QuotaProvider[]> | null = null
  /** Whether `flight` was allowed to read the keychain, so a later call can tell
   *  whether that run can answer it. */
  private flightAllowKeychain = false
  /** The disabled-provider set `flight` was started for; a different set never joins it. */
  private flightDisabledKey = ''
  private generations: Record<ProviderName, number> = Object.fromEntries(PROVIDERS.map(p => [p, 0])) as Record<ProviderName, number>
  private controllers: Partial<Record<ProviderName, AbortController>> = {}
  private blockedQueue: Promise<void> = Promise.resolve()

  constructor(deps: Partial<QuotaDeps> = {}) { this.deps = { ...defaultDeps, ...deps } }

  invalidate(provider?: ProviderName): void {
    const providers: ProviderName[] = provider ? [provider] : PROVIDERS
    for (const p of providers) {
      this.generations[p] += 1
      this.controllers[p]?.abort()
      this.controllers[p] = undefined
    }
    this.cache = null
  }

  async getQuota(options: { force?: boolean; allowKeychain?: boolean; disabled?: string[]; background?: boolean } = {}): Promise<QuotaProvider[]> {
    const allowKeychain = Boolean(options.allowKeychain)
    const background = Boolean(options.background)
    // IPC names are untrusted strings; only known providers may be skipped.
    const disabled = new Set((options.disabled ?? []).filter((p): p is ProviderName => PROVIDERS.includes(p as ProviderName)))
    // A provider switched back on is not in a cache built without it, and the
    // switch is no keychain consent, so a changed set re-reads unforced.
    const disabledKey = [...disabled].sort().join(',')
    const cached = !options.force && this.cache && this.cache.disabledKey === disabledKey && Math.abs(this.deps.now() - this.cache.at) < this.deps.refreshMs ? this.cache.value : null
    // A page's answer has no reading of a login held for the app's own reads, and an open page always has one ready.
    const page = cached ?? (this.flight && !this.flightAllowKeychain && this.flightDisabledKey === disabledKey ? this.flight : null)
    if (background && !disabled.has('claude') && holdsClaudeLogin() && page) {
      await this.fetchAll(false, new Set(PROVIDERS.filter(p => p !== 'claude')), true)
      return page
    }
    if (cached) return cached
    // Join an in-flight run only when it can already answer this call. A
    // keychain-allowed call may not join a keychain-less poll, and must not
    // invalidate its way past one either: invalidate() aborts that poll, every
    // provider in it then fails its generation check and resolves
    // `disconnected`, so the click would repaint every card as logged out
    // without the keychain it asked for ever being read. A second forced click
    // on top of a forced run does join it — same answer, and no second macOS
    // keychain prompt.
    if (this.flight && this.flightDisabledKey === disabledKey && (!allowKeychain || this.flightAllowKeychain)) return this.flight
    // The app reading by itself. It never opens the keychain or renews a login, so it never
    // answers a page: one that joined it, or found its failure in the cache, would lose the numbers it shows.
    if (background) return this.fetchAll(false, disabled, true)
    if (options.force) this.invalidate()
    // A keychain-allowed run is the user acting again, so an earlier refusal may ask once more.
    if (allowKeychain) forgetKeychainRefusals()
    let flight: Promise<QuotaProvider[]>
    flight = this.fetchAll(allowKeychain, disabled, false)
      // Superseded: this run was aborted by the one that replaced it, so its
      // rows are abort artefacts rather than an answer. Hand the caller the
      // replacement instead of a card that falsely reads "not connected".
      .then(value => (this.flight !== flight && this.flight && this.flightDisabledKey === disabledKey) ? this.flight : value)
      .finally(() => { if (this.flight === flight) this.flight = null })
    this.flight = flight
    this.flightAllowKeychain = allowKeychain
    this.flightDisabledKey = disabledKey
    return flight
  }

  private async readBlocked(): Promise<Blocked> {
    try {
      const raw = await this.deps.readFile(this.deps.statePath, 16 * 1024)
      return raw ? JSON.parse(raw) as Blocked : {}
    } catch (error) {
      console.warn(`Quota backoff state unavailable: ${sanitizeError(error)}`)
      return {}
    }
  }

  /** Changes what is saved now, not what this run read at its start: another run may have added a pause since. */
  private changeBlocked(change: (blocked: Blocked) => void): Promise<void> {
    return this.blockedQueue = this.blockedQueue.then(async () => {
      const blocked = await this.readBlocked()
      change(blocked)
      try { await this.deps.writeFile(this.deps.statePath, `${JSON.stringify(blocked, null, 2)}\n`) }
      catch (error) { console.warn(`Quota backoff state not saved: ${sanitizeError(error)}`) }
    })
  }

  private async fetchAll(allowKeychain: boolean, disabled: Set<ProviderName>, background: boolean): Promise<QuotaProvider[]> {
    if (disabled.has('claude')) forgetClaudeLogin()
    const startingGenerations = { ...this.generations }
    const localCurrent = () => LOCAL_PROVIDERS.every(p => startingGenerations[p] === this.generations[p])
    let published = false
    const onFresh = this.onFresh
    const fresh: FreshQuota[] = []
    const deliver = (batch: FreshQuota[]) => {
      if (onFresh && this.onFresh === onFresh && localCurrent()) onFresh(batch)
    }
    const remember = (result: FetchResult, home?: CodexAccountHome) => {
      if (!onFresh || result.partial || result.retryAfterSeconds !== undefined || result.quota.connection !== 'connected') return
      const account = result.account ?? (home ? accountMarker(home.authPath) : undefined)
      const reading = { quota: result.quota, account, accountName: result.accountName, at: this.deps.now() }
      // Antigravity can finish after the other readings have already been handed to history.
      if (published) deliver([reading])
      else fresh.push(reading)
    }
    const prior = this.cache?.value ?? []
    const blocked = await this.readBlocked()
    // A keychain-allowed run is the user retrying, and a block taken under a
    // since-replaced login is about a request that can no longer be reproduced.
    if (blocked.claude) {
      const current = allowKeychain ? null : await this.deps.claudeCredentialKey()
      if (allowKeychain || (current !== null && current !== blocked.claudeCredential)) {
        delete blocked.claude
        await this.changeBlocked(saved => { delete saved.claude; delete saved.claudeCredential })
      }
    }
    const retainOnFailure = (provider: ProviderName, next: QuotaProvider): QuotaProvider => {
      const previous = prior.find(item => item.provider === provider)
      // A keychain-less poll reporting `keychainUnchecked` is saying "I did not
      // look", which is never news: it must not overwrite what a forced check
      // established — neither a live connection nor the keychain-denied
      // guidance, which would otherwise be replaced by "Check now" one poll
      // after the user denied it, nor an expired login's reconnect prompt.
      if (!allowKeychain && next.connection === 'keychainUnchecked'
        && (previous?.connection === 'connected' || previous?.connection === 'accessDenied'
          || previous?.connection === 'terminalFailure')) return previous
      if (previous?.connection !== 'connected') return next
      // Keychain-only credentials are invisible to a background (keychain-less)
      // poll; keep showing the live connection rather than flapping to
      // disconnected. A forced refresh re-reads the keychain and reveals truth.
      // An explicit sign-out from agy supersedes a cached connection.
      if (!allowKeychain && !next.connectable && (next.connection === 'disconnected' || next.connection === 'accessDenied')) return previous
      if (next.connection === 'transientFailure') return { ...previous, connection: 'transientFailure', rateLimited: next.rateLimited }
      return next
    }
    const run = async (provider: LocalProvider): Promise<QuotaProvider> => {
      const until = blocked[provider] ? Date.parse(blocked[provider]!) : NaN
      if (Number.isFinite(until) && until > this.deps.now()) {
        const held = { ...unavailable(provider, 'transientFailure'), rateLimited: true }
        // One Codex login's 429 must not hide the other login's limit. The
        // blocked token is not fetched again; the other homes still are.
        if (provider !== 'codex' || !codexQuotaSupported()) return retainOnFailure(provider, held)
        const controller = new AbortController()
        this.controllers[provider] = controller
        try {
          const homes = await this.deps.codexAccountHomes().catch(() => [])
          const quota = await this.withCodexAccounts(held, homes, controller.signal, background, remember)
          if (controller.signal.aborted) return unavailable(provider, 'disconnected')
          return retainOnFailure(provider, quota)
        } finally {
          if (this.controllers[provider] === controller) this.controllers[provider] = undefined
        }
      }
      const generation = this.generations[provider]
      const controller = new AbortController()
      this.controllers[provider] = controller
      const homes = provider === 'codex' && codexQuotaSupported() ? await this.deps.codexAccountHomes().catch(() => []) : []
      if (controller.signal.aborted) return unavailable(provider, 'disconnected')
      // On macOS the menubar login can differ from ~/.codex. For a labeled
      // card read each home directly, including ~/.codex if it survived deduplication.
      const primary = homes.find(home => home.primary)
      const result: FetchResult = homes.length < 2
        ? await this.deps[provider]({ signal: controller.signal, allowKeychain, background, keepLogin: this.onFresh !== null })
        : primary
          ? await this.deps.readCodexAccount(primary.authPath, controller.signal, background)
          : { quota: unavailable('codex', 'transientFailure') }
      if (generation !== this.generations[provider] || controller.signal.aborted) return unavailable(provider, 'disconnected')
      let quota = result.quota
      if (result.retryAfterSeconds !== undefined) {
        const pausedUntil = new Date(this.deps.now() + result.retryAfterSeconds * 1000).toISOString()
        await this.changeBlocked(saved => {
          saved[provider] = pausedUntil
          if (provider === 'claude') saved.claudeCredential = result.credentialKey
        })
        quota = { ...quota, rateLimited: true }
      } else if (blocked[provider]) {
        await this.changeBlocked(saved => { if (saved[provider] === blocked[provider]) delete saved[provider] })
      }
      if (homes.length >= 2) {
        quota = await this.withCodexAccounts(quota, homes, controller.signal, background, remember)
        if (generation !== this.generations[provider] || controller.signal.aborted) return unavailable(provider, 'disconnected')
      }
      if (this.controllers[provider] === controller) this.controllers[provider] = undefined
      if (quota.connection !== 'connected' || quota.rateLimited) return retainOnFailure(provider, quota)
      const at = this.deps.now()
      if (result.partial) return { ...quota, readAt: at, partial: true }
      // Only the provider's raw windows belong in history. Merged Codex labels
      // include the user's folder names and mix different logins.
      if (result.quota.connection === 'connected') remember(result, primary)
      return { ...quota, readAt: at }
    }
    // Not retainOnFailure: a key OpenAI refuses is news on any poll, never a
    // keychain the poll skipped. Fresh per-key rows always win; only a read
    // that brought none back (the CLI failed) keeps what the last good read showed.
    const previousPlatform = prior.find(item => item.provider === 'openai-platform')
    const retainPlatform = (next: QuotaProvider): QuotaProvider => {
      if (next.platformAccounts || !previousPlatform?.platformAccounts) return next
      return next.connection === 'transientFailure' ? { ...previousPlatform, connection: 'transientFailure' } : next
    }
    // No backoff entry: this process never calls OpenAI, the CLI does. Null
    // when the run was replaced, or invalidated after it had already answered.
    const runPlatform = async (): Promise<PlatformRead | null> => {
      const provider = 'openai-platform'
      for (;;) {
        const generation = this.generations[provider]
        const controller = new AbortController()
        this.controllers[provider] = controller
        let row: QuotaProvider | null
        try {
          const result = await this.deps.openaiPlatform({ signal: controller.signal, allowKeychain, background, keepLogin: false })
          row = result ? retainPlatform(result.quota) : null
        } catch {
          row = retainPlatform(unavailable(provider, 'transientFailure'))
        } finally {
          if (this.controllers[provider] === controller) this.controllers[provider] = undefined
        }
        if (generation === this.generations[provider] && !controller.signal.aborted) return { row, generation }
        // Invalidated mid-read: a key or balance changed. Read again while this
        // run has not answered, so a caller that joined it gets the new key set
        // instead of the aborted read. A full invalidate replaced the whole run.
        if (published || !localCurrent()) return null
      }
    }
    // The other cards do not wait for a slow agy. Its row is the last one, or unknown, until the answer
    // is put in the cache for the next poll.
    const late: Promise<QuotaProvider>[] = []
    const runAntigravity = async (): Promise<QuotaProvider> => {
      const answer = run('antigravity')
      let timer: NodeJS.Timeout | undefined
      const waited = new Promise<null>(resolve => { timer = setTimeout(resolve, this.deps.antigravityWaitMs, null) })
      const row = await Promise.race([answer, waited]).finally(() => clearTimeout(timer))
      if (row) return row
      late.push(answer)
      const previous = prior.find(item => item.provider === 'antigravity' && item.connection === 'connected')
      return { ...(previous ?? unavailable('antigravity', 'transientFailure')), connection: 'transientFailure' }
    }
    // Grok Bot is an optional desktop app rather than a signed-in account: with
    // the app absent there is no row to show, only someone else's Cursor
    // allowance under a Grok Bot label.
    const pollable = PROVIDERS.filter(provider => provider !== 'grokbot' || this.deps.grokbotInstalled())
      .filter(provider => !disabled.has(provider))
    // The platform read is the CLI's, scoped to OpenAI Platform, so it shares
    // nothing with the local reads and starts with them.
    const platform = !background && pollable.includes('openai-platform') ? runPlatform() : null
    const local = await Promise.all(pollable.filter(provider => provider !== 'openai-platform').map(provider => {
      if (provider === 'codex' && !codexQuotaSupported()) return unavailable('codex', 'disconnected')
      return provider === 'antigravity' ? runAntigravity() : run(provider)
    }))
    // Every local card is in. A slow OpenAI must not hold them back: past the
    // grace the answer goes out with the last platform row, and the read
    // lands in the cache when it finishes, for the next poll to pick up.
    const platformRead = platform ? await settleWithin(platform, this.deps.platformGraceMs) : null
    published = true
    const platformRow = platformRead === LATE ? previousPlatform ?? null : platformRead?.row ?? null
    const value = platformRow ? [...local, platformRow] : local
    const platformCurrent = platformRead === null || platformRead === LATE
      || platformRead.generation === this.generations['openai-platform']
    if (fresh.length > 0) {
      // The order of network replies must not decide the numbering in history.
      fresh.sort((a, b) => pollable.indexOf(a.quota.provider) - pollable.indexOf(b.quota.provider)
        || (a.account ?? '').localeCompare(b.account ?? ''))
      deliver(fresh)
    }
    if (!background && localCurrent() && platformCurrent) {
      const disabledKey = [...disabled].sort().join(',')
      const entry = { at: this.deps.now(), value, disabledKey }
      this.cache = entry
      // Both reads can finish after publication. Replace only the rows of this
      // run, preserving any other late answer and the caller's original array.
      for (const answer of late) {
        void answer.then(row => {
          if (this.cache === entry) entry.value = entry.value.map(item => item.provider === row.provider ? row : item)
        }, () => {})
      }
      if (platformRead === LATE) {
        void platform!.then(read => {
          if (!read || this.cache !== entry || read.generation !== this.generations['openai-platform']) return
          const current = entry.value.filter(item => item.provider !== 'openai-platform')
          entry.value = read.row ? [...current, read.row] : current
        })
      }
    }
    return value
  }

  /** Labels each extra Codex login's windows onto the one Codex card. */
  private async withCodexAccounts(primary: QuotaProvider, homes: CodexAccountHome[], signal: AbortSignal,
    background: boolean, remember: (result: FetchResult, home: CodexAccountHome) => void): Promise<QuotaProvider> {
    if (homes.length < 2 || signal.aborted) return primary
    const extras = new Map<string, QuotaProvider>()
    await Promise.all(homes.filter(home => !home.primary).map(async home => {
      try {
        const result = await this.deps.readCodexAccount(home.authPath, signal, background)
        if (!signal.aborted) remember(result, home)
        extras.set(home.authPath, result.quota)
      } catch {
        extras.set(home.authPath, unavailable('codex', 'transientFailure'))
      }
    }))
    if (signal.aborted) return primary
    return mergeCodexAccounts(primary, homes, extras)
  }
}

export const quotaService = new QuotaService({
  codexAccountHomes: () => discoverCodexAccountHomes(),
  openaiPlatform: options => fetchOpenAIPlatformQuota({ ...options, run: spawnCli }),
})
// Keychain reads can raise a one-time macOS permission dialog, so only attempt
// them on a user-initiated forced refresh (the Connect / Refresh affordance).
// Background polls skip the keychain and lean on retainOnFailure to hold a
// live connection steady between forced refreshes.
export const getQuota = (options: { force?: boolean; disabled?: string[]; background?: boolean } = {}): Promise<QuotaProvider[]> =>
  quotaService.getQuota({ force: options.force, allowKeychain: Boolean(options.force), disabled: options.disabled, background: options.background })
