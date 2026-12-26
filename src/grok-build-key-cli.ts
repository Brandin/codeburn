import { createInterface } from 'node:readline'

import type { Command } from 'commander'

import {
  GrokBuildKeyError,
  getGrokBuildKeys,
  grokBuildKeyLabel,
  grokBuildLabelProblem,
  readStoredGrokBuildKeys,
  removeGrokBuildKey,
  saveGrokBuildKey,
} from './providers/grok-build-keys.js'
import type { SecretStorageMethod } from './secret-store.js'

const MAX_KEY_INPUT = 4096

function fail(message: string): void {
  process.stderr.write(`codeburn: ${message}\n`)
  process.exitCode = 1
}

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
      else resolve((text.split(/\r?\n/, 1)[0] ?? '').replace(/^\uFEFF/, '').trim())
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

type MutedReadline = ReturnType<typeof createInterface> & {
  stdoutMuted?: boolean
  _writeToOutput?: (text: string) => void
}

/** One terminal prompt. Echo is replaced with asterisks so a paste is visible
 *  without putting the key on screen. */
function promptHiddenOnce(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: true,
    }) as MutedReadline
    rl.stdoutMuted = true
    rl._writeToOutput = (text: string) => {
      if (!rl.stdoutMuted) {
        process.stderr.write(text)
        return
      }
      if (text.startsWith(question)) {
        process.stderr.write(question)
        return
      }
      if (text === '\r\n' || text === '\n' || text === '\r') {
        process.stderr.write('\n')
        return
      }
      process.stderr.write('*'.repeat(Math.max(text.length, 1)))
    }
    const cancel = () => {
      rl.close()
      process.stdin.pause()
      reject(new Error('cancelled'))
    }
    rl.on('SIGINT', cancel)
    rl.question(question, answer => {
      rl.stdoutMuted = false
      rl.off('SIGINT', cancel)
      rl.close()
      process.stdin.pause()
      resolve(answer.replace(/^\uFEFF/, '').trim())
    })
  })
}

/** Windows PowerShell can deliver the command's own Enter as the first line.
 *  An empty answer is asked again instead of being treated as a missing key. */
async function promptHidden(question: string): Promise<string> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = await promptHiddenOnce(attempt === 0 ? question : 'Paste the Grok Build API key, then press Enter: ')
    if (value) return value
    process.stderr.write('No key received. Paste the key, then press Enter.\n')
  }
  return ''
}

function readKeyInput(): Promise<string> {
  return process.stdin.isTTY
    ? promptHidden('Grok Build API key: ')
    : readFirstLine()
}

const STORAGE_WORDS: Record<SecretStorageMethod, string> = {
  dpapi: 'encrypted with Windows DPAPI',
  keychain: 'in the macOS Keychain',
  'secret-tool': 'in the libsecret keyring',
  file: 'UNENCRYPTED in a 0600 file',
}

export function registerGrokBuildKeyCommands(program: Command): void {
  const keys = program
    .command('grok-key')
    .description('Manage the Grok Build API keys CodeBurn reads each account\'s usage meter with. Stored keys are encrypted with the OS secret store. CURSOR_API_KEY and CURSOR_API_KEY_<LABEL> still win for the same label.')

  keys
    .command('set <label>')
    .description('Save a Grok Build API key under <label> (P1, P2, ...). The key is read from stdin or prompted for without echo.')
    .action(async (label: string) => {
      const problem = grokBuildLabelProblem(label)
      if (problem) { fail(`grok-key set: ${problem}`); return }
      let value: string
      try {
        value = await readKeyInput()
      } catch (err) {
        fail(`grok-key set: ${err instanceof Error ? err.message : 'could not read the key.'}`)
        return
      }
      if (!value) {
        fail('grok-key set: no key given. Pipe it in on stdin, or run this in a terminal to be prompted.')
        return
      }
      if (!value.startsWith('crsr_')) {
        process.stderr.write('codeburn: warning: this does not start with crsr_. Saving it anyway.\n')
      }
      try {
        const saved = await saveGrokBuildKey(label, value, { env: process.env })
        if (saved.shadowedByEnv) {
          process.stderr.write(`codeburn: warning: a CURSOR_API_KEY env var also provides "${saved.label}" and is used instead of the stored key while it is set.\n`)
        }
        console.log(`Saved Grok Build key "${saved.label}" (sha256 ${saved.keyHash}), ${STORAGE_WORDS[saved.storage]}`)
        if (saved.storage === 'file') {
          process.stderr.write('codeburn: warning: no OS secret store is available here, so the key is stored unencrypted in a file only your user can read.\n')
        }
      } catch (err) {
        fail(`grok-key set: ${err instanceof GrokBuildKeyError ? err.message : 'the OS secret store refused the key; nothing was saved.'}`)
      }
    })

  keys
    .command('list')
    .description('List configured Grok Build keys by label and source. Never prints a key.')
    .option('--format <format>', 'Output format: text, json', 'text')
    .action((opts: { format: string }) => {
      if (opts.format !== 'text' && opts.format !== 'json') {
        fail(`grok-key list: unknown format "${opts.format}". Valid values: text, json.`)
        return
      }
      const stored = readStoredGrokBuildKeys()
      const list = getGrokBuildKeys({ env: process.env }).map(key => {
        const storage = key.source === 'store' ? stored.find(row => row.id === key.id)?.storage : undefined
        return { ...key, ...(storage ? { storage } : {}) }
      })
      if (opts.format === 'json') {
        console.log(JSON.stringify({ keys: list }, null, 2))
        return
      }
      if (list.length === 0) {
        console.log('\n  No Grok Build keys. Add one with: codeburn grok-key set <label>\n')
        return
      }
      console.log('')
      for (const key of list) {
        const where = key.source === 'env' ? 'env' : key.storage === 'file' ? 'stored, unencrypted file' : 'stored'
        console.log(`  ${key.label.padEnd(16)} ${where.padEnd(24)} sha256 ${key.keyHash}`)
      }
      console.log('')
    })

  keys
    .command('remove <label>')
    .description('Delete the stored key <label>. Env keys are untouched.')
    .action(async (label: string) => {
      let result: { id: string; removed: boolean }
      try {
        result = await removeGrokBuildKey(label)
      } catch (err) {
        fail(`grok-key remove: ${err instanceof GrokBuildKeyError ? err.message : 'the OS secret store could not delete the key; it is still listed.'}`)
        return
      }
      const display = grokBuildKeyLabel(label) || label
      console.log(result.removed ? `Removed Grok Build key "${display}"` : `No stored Grok Build key "${display}"`)
      if (result.id && getGrokBuildKeys({ env: process.env }).some(key => key.id === result.id && key.source === 'env')) {
        process.stderr.write(`codeburn: note: a CURSOR_API_KEY env var still provides "${display}".\n`)
      }
    })
}
