/// The settings window's side of the CLI-owned OpenAI Platform key store and balance entries
/// (`codeburn platform-key` / `platform-balance`, through the Rust commands of the same names).
/// The page never holds a stored key: it learns labels, kinds, sources and a short hash, and a
/// key it sends goes to the CLI's stdin and is forgotten. The checks here mirror the Rust ones,
/// so a field can say what is wrong before anything is spawned; Rust checks again regardless.

import { invoke } from '@tauri-apps/api/core'

export type PlatformKeyKind = 'admin' | 'project' | 'other'

export type PlatformKey = {
  id: string
  label: string
  /// The first 12 hex digits of the key's SHA-256, enough to tell two keys apart.
  keyHash: string
  kind: PlatformKeyKind
  /// `env` is an OPENAI_ADMIN_KEY[_<LABEL>] variable: it wins over a stored key with the same
  /// id and can only be changed where it is set.
  source: 'store' | 'env'
}

export type PlatformBalance = {
  id: string
  label: string
  amountUsd: number
  asOf: string
  expiresAt?: string
  needsConfirmation?: true
}

/// What the CLI printed: its success line, and the warning it adds for a key that is not an
/// `sk-admin-` key.
export type PlatformOutcome = { message: string; warning: string | null }

export const LABEL_SUGGESTIONS = ['Personal', 'Business']

const LABEL = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,31}$/
const AMOUNT = /^\d{1,9}(\.\d{1,6})?$/
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/

export function isValidLabel(label: string): boolean {
  return LABEL.test(label)
}

/// The CLI refuses a balance of zero or less, so Save waits for one above it.
export function isValidAmount(text: string): boolean {
  const amount = text.trim()
  return AMOUNT.test(amount) && /[1-9]/.test(amount)
}

/// A listed key's id (`personal`, `acme-2`), which is what remove and the balance commands
/// address a key by: two env keys can share a label, and a label typed into the CLI can be
/// longer than this window's field allows, but every id is its own slug.
export function isValidKeyId(id: string): boolean {
  return KEY_ID.test(id)
}

export function isValidDay(text: string): boolean {
  return DAY.test(text)
}

/// The CLI's id for a label (slug: lowercase, runs of anything else to one dash), so the page
/// can tell which listed key a label it is about to save would replace.
export function labelId(label: string): string {
  return label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/// The label field's starting value: the first suggestion no key has taken yet.
export function suggestedLabel(keys: PlatformKey[]): string {
  const taken = new Set(keys.map(key => key.id))
  return LABEL_SUGGESTIONS.find(label => !taken.has(labelId(label))) ?? ''
}

/// Today as the reader's calendar has it, which is what the CLI defaults `--as-of` to.
export function localDay(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`
}

export function kindLabel(kind: PlatformKeyKind): string {
  if (kind === 'admin') return 'Admin key'
  if (kind === 'project') return 'Project key'
  return 'Other key'
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function listPlatformKeys(): Promise<PlatformKey[]> {
  const answer = await invoke<{ keys?: PlatformKey[] }>('platform_key_list')
  return Array.isArray(answer?.keys) ? answer.keys : []
}

export async function listPlatformBalances(): Promise<PlatformBalance[]> {
  const answer = await invoke<{ balances?: PlatformBalance[] }>('platform_balance_list')
  return Array.isArray(answer?.balances) ? answer.balances : []
}

/// `key` is handed straight to Rust, which writes it to the CLI's stdin and wipes it. The
/// caller clears its own field as soon as this is called, whatever the answer.
export function savePlatformKey(label: string, key: string): Promise<PlatformOutcome> {
  return invoke<PlatformOutcome>('platform_key_set', { label, key }).catch(err => {
    throw new Error(errorText(err))
  })
}

export function removePlatformKey(id: string): Promise<PlatformOutcome> {
  return invoke<PlatformOutcome>('platform_key_remove', { id }).catch(err => {
    throw new Error(errorText(err))
  })
}

export function savePlatformBalance(
  id: string,
  amount: string,
  asOf: string | null,
  expires: string | null,
): Promise<PlatformOutcome> {
  return invoke<PlatformOutcome>('platform_balance_set', { id, amount: amount.trim(), asOf, expires }).catch(err => {
    throw new Error(errorText(err))
  })
}

export function removePlatformBalance(id: string): Promise<PlatformOutcome> {
  return invoke<PlatformOutcome>('platform_balance_remove', { id }).catch(err => {
    throw new Error(errorText(err))
  })
}
