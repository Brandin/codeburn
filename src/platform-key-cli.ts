/**
 * `codeburn platform-key` and `codeburn platform-balance`: the OpenAI Platform
 * admin keys and the credit balances entered for them.
 *
 * Keys are encrypted in the OS secret store with only their metadata on disk
 * (src/providers/openai-platform-keys.ts); the Windows tray and the desktop app
 * spawn these commands and hand the key over on stdin, never in argv. Balances
 * live in config.json (`openaiPlatformBalances`) and feed the 'Credits (est.)'
 * ring in `codeburn quota` (src/quota/openai-platform.ts).
 */

import type { Command } from 'commander'

import { readConfig, saveConfig } from './config.js'
import {
  OpenAIPlatformKeyError,
  getOpenAIPlatformKeys,
  openAIPlatformKeyId,
  openAIPlatformKeyLabel,
  openAIPlatformLabelProblem,
  readStoredOpenAIPlatformKeys,
  removeOpenAIPlatformKey,
  saveOpenAIPlatformKey,
} from './providers/openai-platform-keys.js'
import type { SecretStorageMethod } from './secret-store.js'
import { isIsoDate, localDateString, readOpenAIPlatformBalances, wasNumberedPlatformId } from './quota/openai-platform.js'

const ADMIN_KEYS_URL = 'https://platform.openai.com/settings/organization/admin-keys'
// Far longer than any OpenAI key; a stdin that never ends is cut off here.
const MAX_KEY_INPUT = 4096

function fail(message: string): void {
  process.stderr.write(`codeburn: ${message}\n`)
  process.exitCode = 1
}

function checkFormat(format: string, command: string): boolean {
  if (format === 'text' || format === 'json') return true
  fail(`${command}: unknown format "${format}". Valid values: text, json.`)
  return false
}

/** The first line of a piped stdin, trimmed. Stops reading at the first
 *  newline, so a caller that never closes stdin still gets an answer. */
function readFirstLine(): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    let text = ''
    const finish = (err?: Error) => {
      stdin.off('data', onData)
      stdin.off('end', onEnd)
      stdin.off('error', onError)
      stdin.pause()
      if (err) reject(err)
      else resolve((text.split(/\r?\n/, 1)[0] ?? '').replace(/^﻿/, '').trim())
    }
    const onData = (chunk: Buffer | string) => {
      text += String(chunk)
      if (text.includes('\n') || text.length > MAX_KEY_INPUT) finish()
    }
    const onEnd = () => finish()
    const onError = (err: Error) => finish(err)
    stdin.setEncoding('utf8')
    stdin.on('data', onData)
    stdin.on('end', onEnd)
    stdin.on('error', onError)
    stdin.resume()
  })
}

/** Prompt on stderr and read a line from the terminal without echoing it. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin
    const wasRaw = stdin.isRaw
    let value = ''
    process.stderr.write(question)
    const finish = (err?: Error) => {
      stdin.off('data', onData)
      stdin.setRawMode(wasRaw)
      stdin.pause()
      process.stderr.write('\n')
      if (err) reject(err)
      else resolve(value.trim())
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') return finish()
        if (ch === '\u0003') return finish(new Error('cancelled.'))
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1)
        else if (ch >= ' ' && value.length < MAX_KEY_INPUT) value += ch
      }
    }
    stdin.setRawMode(true)
    stdin.setEncoding('utf8')
    stdin.on('data', onData)
    stdin.resume()
  })
}

function readKeyInput(): Promise<string> {
  return process.stdin.isTTY
    ? promptHidden('OpenAI Platform admin key (sk-admin-…), input hidden: ')
    : readFirstLine()
}

function money(n: number): string {
  return `$${n.toFixed(2)}`
}

/** Where a stored key's secret lives, in words: the file backend is said to
 *  be unencrypted, never passed off as the OS secret store. */
const STORAGE_WORDS: Record<SecretStorageMethod, string> = {
  dpapi: 'encrypted with Windows DPAPI',
  keychain: 'in the macOS Keychain',
  'secret-tool': 'in the libsecret keyring',
  file: 'UNENCRYPTED in a 0600 file',
}

const FILE_STORAGE_WARNING = 'codeburn: warning: no OS secret store is available here, so the key is stored unencrypted in a file only your user can read. Any backup, dotfile sync or program running as you can read it; prefer an OPENAI_ADMIN_KEY_<LABEL> env var from a secrets manager.\n'

/** The label check `set` commands share; false (after failing) when it fails. */
function checkLabel(label: string, command: string): boolean {
  const problem = openAIPlatformLabelProblem(label)
  if (!problem) return true
  fail(`${command}: ${problem}`)
  return false
}

// A settings window can send an id after the key has disappeared. Never
// reinterpret it as a different key's label. For a human label, prefer its
// canonical key and never choose between multiple aliases by order.
function balanceTarget(label: string, keys: ReturnType<typeof getOpenAIPlatformKeys>): string | undefined {
  const id = openAIPlatformKeyId(label)
  if (!id || label === id || keys.some(key => key.id === id)) return id
  const matches = keys.filter(key => openAIPlatformKeyId(key.label) === id)
  if (matches.length <= 1) return matches[0]?.id ?? id
  fail('Several OpenAI Platform keys share that label. Use the id from codeburn platform-key list --format json.')
  return undefined
}

export function registerOpenAIPlatformCommands(program: Command): void {
  const keys = program
    .command('platform-key')
    .description('Manage the OpenAI Platform admin keys CodeBurn reads org usage with. Stored keys are encrypted with the OS secret store (DPAPI on Windows, the Keychain on macOS, libsecret on Linux; without one, an unencrypted 0600 file, which set and list say); OPENAI_ADMIN_KEY and OPENAI_ADMIN_KEY_<LABEL> env vars still work and win over a stored key with the same label.')

  keys
    .command('set <label>')
    .description('Save a key under <label> (Personal, Business, ...: 1 to 32 letters, digits, spaces, "_" or "-"). The key is read from stdin (first line), or prompted for without echo in a terminal. Needs an organization Admin key (sk-admin-…) with Usage API: Read.')
    .action(async (label: string) => {
      if (!checkLabel(label, 'platform-key set')) return
      let value: string
      try {
        value = await readKeyInput()
      } catch (err) {
        fail(`platform-key set: ${err instanceof Error ? err.message : 'could not read the key.'}`)
        return
      }
      if (!value) {
        fail('platform-key set: no key given. Pipe it in on stdin, or run this in a terminal to be prompted.')
        return
      }
      if (!value.startsWith('sk-')) {
        fail('platform-key set: that is not an OpenAI key; every OpenAI key starts with "sk-". Nothing was saved.')
        return
      }
      if (!value.startsWith('sk-admin-')) {
        process.stderr.write(`codeburn: warning: this is not an Admin key (sk-admin-…). OpenAI's Usage and Costs API refuses project and user keys; create an Admin key with Usage API: Read at ${ADMIN_KEYS_URL}\n`)
      }
      try {
        const saved = await saveOpenAIPlatformKey(label, value)
        if (saved.shadowedByEnv) {
          process.stderr.write(`codeburn: warning: an OPENAI_ADMIN_KEY env var also provides "${saved.label}" and is used instead of the stored key while it is set.\n`)
        }
        console.log(`Saved OpenAI Platform key "${saved.label}" (${saved.kind} key, sha256 ${saved.keyHash}), ${STORAGE_WORDS[saved.storage]}`)
        if (saved.storage === 'file') process.stderr.write(FILE_STORAGE_WARNING)
      } catch (err) {
        // A store's own error can echo its command line, which for the macOS
        // Keychain holds the key: only our own messages are printed.
        fail(`platform-key set: ${err instanceof OpenAIPlatformKeyError ? err.message : 'the OS secret store refused the key; nothing was saved.'}`)
      }
    })

  keys
    .command('list')
    .description('List configured keys by label, kind and source (store or env), with a short sha256 and, for a stored key, where its secret is kept. Never prints a key.')
    .option('--format <format>', 'Output format: text, json', 'text')
    .action((opts: { format: string }) => {
      if (!checkFormat(opts.format, 'platform-key list')) return
      const stored = readStoredOpenAIPlatformKeys()
      const list = getOpenAIPlatformKeys().map(({ id, label, keyHash, kind, source }) => {
        const storage = source === 'store' ? stored.find(k => k.id === id && k.keyHash === keyHash)?.storage : undefined
        return { id, label, keyHash, kind, source, ...(storage ? { storage } : {}) }
      })
      if (opts.format === 'json') {
        console.log(JSON.stringify({ keys: list }, null, 2))
        return
      }
      if (list.length === 0) {
        console.log('\n  No OpenAI Platform keys. Add one with: codeburn platform-key set <label>\n')
        return
      }
      console.log('')
      for (const k of list) {
        const where = k.source === 'env' ? 'env' : k.storage === 'file' ? 'stored, unencrypted file' : 'stored'
        console.log(`  ${k.label.padEnd(16)} ${`${k.kind} key`.padEnd(12)} ${where.padEnd(7)} sha256 ${k.keyHash}`)
      }
      console.log('')
    })

  keys
    .command('remove <label>')
    .description('Delete the stored key <label> (its secret and metadata). Env keys are untouched.')
    .action(async (label: string) => {
      let result: { id: string; removed: boolean }
      try {
        result = await removeOpenAIPlatformKey(label)
      } catch (err) {
        fail(`platform-key remove: ${err instanceof OpenAIPlatformKeyError ? err.message : 'the OS secret store could not delete the key; it is still listed.'}`)
        return
      }
      const { id, removed } = result
      const display = openAIPlatformKeyLabel(label) || label
      console.log(removed ? `Removed OpenAI Platform key "${display}"` : `No stored OpenAI Platform key "${display}"`)
      if (id && getOpenAIPlatformKeys().some(k => k.id === id && k.source === 'env')) {
        process.stderr.write(`codeburn: note: an OPENAI_ADMIN_KEY env var still provides "${display}".\n`)
      }
    })

  const balances = program
    .command('platform-balance')
    .description('Enter the credit balance an OpenAI Platform org shows on its billing page. OpenAI has no balance API, so `codeburn quota` estimates what is left as this amount minus the Costs API spend since that day.')

  balances
    .command('set <label> <amountUsd>')
    .description('Record <amountUsd> as the balance of the key <label> on --as-of (default today).')
    .option('--as-of <date>', 'Day the balance was read, YYYY-MM-DD (default: today, local date)')
    .option('--expires <date>', 'Day the credit expires, YYYY-MM-DD')
    .action(async (label: string, amountUsd: string, opts: { asOf?: string; expires?: string }) => {
      // Desktop sends the id from platform-key list. A generated environment
      // id can exceed the label limit, and its display label may be shared.
      const configured = getOpenAIPlatformKeys()
      const exact = configured.find(k => k.id === label)
      if (!exact && !checkLabel(label, 'platform-balance set')) return
      const id = exact?.id ?? balanceTarget(label, configured)
      if (!id) return
      // Plain decimals only (25, 25.50, .5): no sign, exponent or currency symbol.
      const amount = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(amountUsd.trim()) ? Number(amountUsd.trim()) : NaN
      if (!Number.isFinite(amount) || amount <= 0) {
        fail(`platform-balance set: the amount must be a number of US dollars above 0 (got: ${amountUsd}).`)
        return
      }
      const asOf = opts.asOf ?? localDateString(new Date())
      if (!isIsoDate(asOf)) {
        fail(`platform-balance set: --as-of must be a date as YYYY-MM-DD (got: ${asOf}).`)
        return
      }
      if (opts.expires !== undefined && !isIsoDate(opts.expires)) {
        fail(`platform-balance set: --expires must be a date as YYYY-MM-DD (got: ${opts.expires}).`)
        return
      }
      if (opts.expires !== undefined && opts.expires < asOf) {
        fail('platform-balance set: --expires is before --as-of.')
        return
      }
      const config = await readConfig()
      config.openaiPlatformBalances = {
        ...(config.openaiPlatformBalances ?? {}),
        [id]: {
          amountUsd: amount, asOf, ...(opts.expires ? { expiresAt: opts.expires } : {}),
          ...(wasNumberedPlatformId(id) ? { idVersion: 2 } : {}),
        },
      }
      await saveConfig(config)
      const key = exact ?? configured.find(k => k.id === id)
      const display = key?.label ?? openAIPlatformKeyLabel(label)
      console.log(`Saved OpenAI Platform balance "${display}": ${money(amount)} as of ${asOf}${opts.expires ? `, expires ${opts.expires}` : ''}`)
      if (!key) process.stderr.write(`codeburn: note: no OpenAI Platform key is labelled "${display}" yet; add one with codeburn platform-key set ${display}\n`)
    })

  balances
    .command('remove <label>')
    .description('Forget the balance entered for <label>.')
    .action(async (label: string) => {
      const config = await readConfig()
      const entries = { ...(config.openaiPlatformBalances ?? {}) }
      // A balance can outlive its key. Prefer its exact id even in that case.
      const configured = getOpenAIPlatformKeys()
      const saved = Object.hasOwn(entries, label) ? label : openAIPlatformKeyId(label)
      const id = Object.hasOwn(entries, saved) ? saved : balanceTarget(label, configured)
      if (id === undefined) return
      const display = configured.find(k => k.id === id)?.label ?? (openAIPlatformKeyLabel(label) || label)
      if (!id || !Object.hasOwn(entries, id)) {
        console.log(`No OpenAI Platform balance "${display}"`)
        return
      }
      delete entries[id]
      if (Object.keys(entries).length > 0) config.openaiPlatformBalances = entries
      else delete config.openaiPlatformBalances
      await saveConfig(config)
      console.log(`Removed OpenAI Platform balance "${display}"`)
    })

  balances
    .command('list')
    .description('List the balances entered, by key label.')
    .option('--format <format>', 'Output format: text, json', 'text')
    .action(async (opts: { format: string }) => {
      if (!checkFormat(opts.format, 'platform-balance list')) return
      const entries = await readOpenAIPlatformBalances()
      const order = getOpenAIPlatformKeys()
      const rank = (id: string) => {
        const at = order.findIndex(k => k.id === id)
        return at < 0 ? order.length : at
      }
      const list = Object.entries(entries)
        .sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, entry]) => ({
          id,
          label: order.find(k => k.id === id)?.label ?? openAIPlatformKeyLabel(id),
          amountUsd: entry.amountUsd,
          asOf: entry.asOf,
          ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
          ...(entry.needsConfirmation ? { needsConfirmation: true } : {}),
        }))
      if (opts.format === 'json') {
        console.log(JSON.stringify({ balances: list }, null, 2))
        return
      }
      if (list.length === 0) {
        console.log('\n  No OpenAI Platform balances. Add one with: codeburn platform-balance set <label> <amountUsd>\n')
        return
      }
      console.log('')
      for (const b of list) {
        console.log(`  ${b.label.padEnd(16)} ${money(b.amountUsd).padStart(10)}  as of ${b.asOf}${b.expiresAt ? `, expires ${b.expiresAt}` : ''}`)
        if (b.needsConfirmation) console.log(`    Unassigned balance (${b.id}). Re-enter it for the correct key to estimate credits.`)
      }
      console.log('')
    })
}
