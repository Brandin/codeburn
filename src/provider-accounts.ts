// Which login or key of a provider each call was billed to. A call carries an
// opaque, provider-scoped `account` key (ParsedApiCall.account) and the daily
// cache keeps each day's split under the same raw keys. This module names a
// key at report time, so a re-login relabels history without touching a
// cache, and builds the per-account rows reports show under a provider. Rows
// carry resolved ids and labels only: a raw key never reaches a payload.
//
// Codex resolves through its account directory (codex-accounts.ts), OpenAI
// Platform through its configured admin keys. Another provider registers its
// own resolver; one that has none gets a label made
// from the key itself, which is only right for keys that are already names
// (an admin-key id like `business`), never for account identifiers.

import { createHash } from 'node:crypto'

import {
  codexAccountDirectoryFingerprint,
  readCodexAccountDirectory,
  resolveCodexAccount,
  type CodexAccountDirectoryEntry,
} from './codex-accounts.js'
import { emptyAccountDaySlice, NO_ACCOUNT_KEY, type AccountDaySlice, type DailyEntry } from './daily-cache.js'
import { getOpenAIPlatformKeys } from './providers/openai-platform-keys.js'

export type ProviderAccount = {
  id: string
  label: string
  plan?: string
  /// The provider's default login (Codex's ~/.codex). Orders rows, never emitted.
  primary?: boolean
}

export type ProviderAccountResolver = {
  resolve: (key: string) => ProviderAccount
  /// Reads whatever `resolve` needs. prepareProviderAccounts awaits it before
  /// a report resolves keys; until then `resolve` answers from what it has.
  load?: () => Promise<void>
  /// Changes whenever `resolve` could answer differently. A digest, so no raw
  /// key survives into it.
  fingerprint?: () => string
}

/// One account's share of a provider row. Costs are USD in payloads (the
/// JSON report converts them like its other costs). `sessions` is a count for
/// the period, not a share: a session that ran on two accounts counts on each.
export type ProviderAccountRow = {
  id: string
  label: string
  plan?: string
  cost: number
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  sessions: number
  estimatedCostUSD?: number
}

export const OTHER_ACCOUNT_ID = 'other'
export const UNATTRIBUTED_ACCOUNT_ID = 'unattributed'
const OTHER: ProviderAccount = { id: OTHER_ACCOUNT_ID, label: 'Other' }
const UNATTRIBUTED: ProviderAccount = { id: UNATTRIBUTED_ACCOUNT_ID, label: 'Unattributed' }

// Longer than any name a person gives a key; anything past it is an
// identifier and must not become a label.
const MAX_NAMED_KEY_LENGTH = 40

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
}

function titleCase(value: string): string {
  return value.replace(/[-_]+/g, ' ').trim().replace(/\b\w/g, letter => letter.toUpperCase())
}

function namedAccount(key: string): ProviderAccount {
  const id = slug(key)
  if (!id || key.length > MAX_NAMED_KEY_LENGTH) return { ...OTHER }
  return { id, label: titleCase(key) }
}

let codexDirectory: CodexAccountDirectoryEntry[] = []

const codexResolver: ProviderAccountResolver = {
  async load() {
    codexDirectory = await readCodexAccountDirectory().catch(() => [])
  },
  resolve(key) {
    const account = resolveCodexAccount(key, codexDirectory)
    return codexDirectory.some(home => home.primary && home.id === account.id) ? { ...account, primary: true } : account
  },
  fingerprint: () => codexAccountDirectoryFingerprint(codexDirectory),
}

// OpenAI Platform keys are admin-key ids named after the env var they came
// from (`default`, `personal`, `business`). A configured key takes its label
// from there; an id whose key has since been removed, or whose label another
// key shares (`default-2`), is named from the id itself.
const openAIPlatformResolver: ProviderAccountResolver = {
  resolve(key) {
    const keys = getOpenAIPlatformKeys()
    const configured = keys.find(k => k.id === key)
    const unique = configured && keys.filter(k => k.label === configured.label).length === 1
    const account = configured && unique ? { id: configured.id, label: configured.label } : namedAccount(key)
    return account.id === 'default' ? { ...account, primary: true } : account
  },
  // The hash too: a key replaced under the same label is another org.
  fingerprint: () => getOpenAIPlatformKeys().map(k => `${k.id}=${k.label}=${k.keyHash}`).join('\n'),
}

const BUILT_IN_RESOLVERS: Readonly<Record<string, ProviderAccountResolver>> = {
  codex: codexResolver,
  'openai-platform': openAIPlatformResolver,
}

const resolvers = new Map<string, ProviderAccountResolver>(Object.entries(BUILT_IN_RESOLVERS))

/// Name `provider`'s account keys with `resolver` (a bare function is a
/// resolver with nothing to load). Replaces any earlier one for the provider.
export function registerProviderAccountResolver(
  provider: string,
  resolver: ProviderAccountResolver | ProviderAccountResolver['resolve'],
): void {
  resolvers.set(provider, typeof resolver === 'function' ? { resolve: resolver } : resolver)
}

/// Back to the built-in resolvers, with nothing loaded. For tests.
export function resetProviderAccountResolvers(): void {
  resolvers.clear()
  for (const [provider, resolver] of Object.entries(BUILT_IN_RESOLVERS)) resolvers.set(provider, resolver)
  codexDirectory = []
}

/// Load every resolver. Cheap to repeat: the Codex directory is memoized per
/// process until an auth.json changes, so a long-lived serve picks up a
/// re-login on its next request.
export async function prepareProviderAccounts(): Promise<void> {
  await Promise.all([...resolvers.values()].map(resolver => resolver.load?.().catch(() => undefined)))
}

/// The account a call's key belongs to. No key is Unattributed for every
/// provider; a key no resolver can place is Other.
export function resolveProviderAccount(provider: string, key: string | undefined): ProviderAccount {
  if (!key) return { ...UNATTRIBUTED }
  const resolver = resolvers.get(provider)
  return resolver ? resolver.resolve(key) : namedAccount(key)
}

/// Moves whenever some account label could change (a re-login, a renamed
/// home, a new resolver), for memos that hold rendered rows.
export async function providerAccountsFingerprint(): Promise<string> {
  await prepareProviderAccounts()
  const parts = [...resolvers.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([provider, resolver]) => [provider, resolver.fingerprint?.() ?? null])
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
}

/// A provider's slice totals over a period and the share each raw account key
/// holds of them. `sessions` on both is the largest day's count, the same
/// lower bound addProviderSlice keeps.
export type ProviderAccountSums = {
  total: AccountDaySlice
  accounts: Record<string, AccountDaySlice>
}

const SUMMED_FIELDS = ['calls', 'cost', 'savingsUSD', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const TOKEN_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
const CENT = 0.005

function addInto(target: AccountDaySlice, add: Partial<AccountDaySlice>): void {
  for (const field of SUMMED_FIELDS) target[field] += add[field] ?? 0
  target.sessions = Math.max(target.sessions, add.sessions ?? 0)
}

/// Fold `days` per provider, keeping only providers where some day split by
/// account. The totals come from the same slices the provider rows are built
/// from, so the rows reconcile to them.
export function sumProviderAccountDays(days: readonly DailyEntry[]): Map<string, ProviderAccountSums> {
  const totals = new Map<string, ProviderAccountSums>()
  const split = new Set<string>()
  for (const day of days) {
    for (const [provider, slice] of Object.entries(day.providers)) {
      let sums = totals.get(provider)
      if (!sums) { sums = { total: emptyAccountDaySlice(), accounts: {} }; totals.set(provider, sums) }
      addInto(sums.total, slice)
      if (!slice.accounts) continue
      split.add(provider)
      for (const [key, share] of Object.entries(slice.accounts)) {
        const acc = Object.hasOwn(sums.accounts, key) ? sums.accounts[key]! : emptyAccountDaySlice()
        addInto(acc, share)
        Object.defineProperty(sums.accounts, key, { value: acc, enumerable: true, writable: true, configurable: true })
      }
    }
  }
  for (const provider of [...totals.keys()]) if (!split.has(provider)) totals.delete(provider)
  return totals
}

/// Live figures the day slices cannot carry, keyed by resolved account id.
/// `sessions` replaces the day-tick bound the way provider rows do
/// (applyProviderSessionCounts): exact when no cache row lacked identities,
/// otherwise never below the bound.
export type ProviderAccountOverlay = {
  sessions?: ReadonlyMap<string, number>
  unknownCache?: boolean
  estimatedCostUSD?: ReadonlyMap<string, number>
}

function rank(account: ProviderAccount): number {
  if (account.primary || account.id === 'personal') return 0
  if (account.id === OTHER_ACCOUNT_ID) return 2
  if (account.id === UNATTRIBUTED_ACCOUNT_ID) return 3
  return 1
}

/// The rows under one provider: keys resolved and merged by account id, and
/// whatever the totals hold that no key explains (days carried from before the
/// split) as Unattributed, so the rows always sum to the provider row.
/// Undefined unless the rows name at least two accounts besides Unattributed:
/// one login beside an unexplained remainder is not a split worth showing.
export function providerAccountRows(
  provider: string,
  sums: ProviderAccountSums,
  overlay: ProviderAccountOverlay = {},
): ProviderAccountRow[] | undefined {
  const merged = new Map<string, { account: ProviderAccount; share: AccountDaySlice }>()
  const add = (account: ProviderAccount, share: AccountDaySlice): void => {
    const entry = merged.get(account.id)
    if (!entry) {
      merged.set(account.id, { account: { ...account }, share: { ...share } })
      return
    }
    addInto(entry.share, share)
    entry.account.plan ??= account.plan
    entry.account.primary ||= account.primary
  }
  for (const [key, share] of Object.entries(sums.accounts)) {
    add(resolveProviderAccount(provider, key === NO_ACCOUNT_KEY ? undefined : key), share)
  }
  const rest = emptyAccountDaySlice()
  for (const field of SUMMED_FIELDS) {
    let explained = 0
    for (const { share } of merged.values()) explained += share[field]
    rest[field] = Math.max(0, sums.total[field] - explained)
  }
  if (rest.calls > 0 || rest.cost >= CENT || TOKEN_FIELDS.some(field => rest[field] >= 1)) add(UNATTRIBUTED, rest)

  if ([...merged.keys()].filter(id => id !== UNATTRIBUTED_ACCOUNT_ID).length < 2) return undefined
  return [...merged.values()]
    .sort((a, b) => rank(a.account) - rank(b.account) || b.share.cost - a.share.cost || a.account.label.localeCompare(b.account.label))
    .map(({ account, share }) => {
      const live = overlay.sessions ? overlay.sessions.get(account.id) ?? 0 : undefined
      const sessions = live === undefined
        ? share.sessions
        : overlay.unknownCache ? Math.max(live, share.sessions) : live
      const estimated = overlay.estimatedCostUSD?.get(account.id)
      return {
        id: account.id,
        label: account.label,
        ...(account.plan ? { plan: account.plan } : {}),
        cost: share.cost,
        calls: share.calls,
        inputTokens: share.inputTokens,
        outputTokens: share.outputTokens,
        cacheReadTokens: share.cacheReadTokens,
        cacheWriteTokens: share.cacheWriteTokens,
        sessions,
        ...(estimated ? { estimatedCostUSD: estimated } : {}),
      }
    })
}
