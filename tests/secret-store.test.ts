import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  SECRET_COMMAND_TIMEOUT_MS,
  SECRET_PROMPT_TIMEOUT_MS,
  createSecretStore,
  defaultSecretRunner,
  openSecretStore,
  retrieveSecrets,
  type SecretCommand,
  type SecretRunner,
  type SecretStoreSpec,
} from '../src/secret-store.js'
import { createCredentialStore } from '../src/sync/credentials.js'
import { setHome } from './setup/home.js'

// Every backend runs through an injected runner: no real Keychain, libsecret
// or PowerShell is touched. The fake "DPAPI" is a reversible encoding (hex, as
// the real blob is), enough to prove the secret travels on the child's stdin
// and lands on disk only as ciphertext.
const SECRET = 'sk-admin-test-secret-store-0001'

type Fake = SecretRunner & { calls: SecretCommand[] }

function exitError(status: number): Error {
  return Object.assign(new Error(`exit ${status}`), { status })
}

function fakeRunner(opts: { secretToolError?: Error } = {}): Fake {
  const keychain = new Map<string, string>()
  const calls: SecretCommand[] = []
  const run = (cmd: SecretCommand): string => {
    calls.push(cmd)
    const [verb, ...rest] = cmd.args
    if (cmd.command.endsWith('\\powershell.exe')) {
      const script = cmd.args[cmd.args.length - 1]!
      if (script.includes('::Protect(')) return Buffer.from(`enc:${cmd.input!}`, 'utf-8').toString('hex')
      // One output line per CODEBURN_SECRET_BLOB_<i>: base64, or empty.
      const count = Number(cmd.env!['CODEBURN_SECRET_COUNT'])
      return Array.from({ length: count }, (_, i) => {
        const plain = Buffer.from(cmd.env![`CODEBURN_SECRET_BLOB_${i}`]!, 'hex').toString('utf-8')
        return plain.startsWith('enc:') ? Buffer.from(plain.slice(4), 'utf-8').toString('base64') : ''
      }).map(line => `${line}\n`).join('')
    }
    if (cmd.command === '/usr/bin/security') {
      // `security -i` takes its command on stdin.
      const words = verb === '-i' ? cmd.input!.trim().split(' ') : cmd.args
      const [op, ...flags] = words
      const id = `${flags[flags.indexOf('-s') + 1]}|${flags[flags.indexOf('-a') + 1]}`
      if (op === 'add-generic-password') { keychain.set(id, flags[flags.indexOf('-w') + 1]!); return '' }
      if (op === 'find-generic-password') { if (!keychain.has(id)) throw exitError(44); return `${keychain.get(id)}\n` }
      if (op === 'delete-generic-password') { if (!keychain.delete(id)) throw exitError(44); return '' }
    }
    if (cmd.command === '/usr/bin/secret-tool') {
      if (opts.secretToolError) throw opts.secretToolError
      const id = `${rest[rest.indexOf('service') + 1]}|${rest[rest.indexOf('account') + 1]}`
      if (verb === 'store') { keychain.set(id, cmd.input!); return '' }
      if (verb === 'lookup') { if (!keychain.has(id)) throw exitError(1); return keychain.get(id)! }
      if (verb === 'clear') { keychain.delete(id); return '' }
    }
    throw new Error(`unexpected command ${cmd.command}`)
  }
  return { calls, run, runAsync: async cmd => run(cmd) }
}

let dir: string
let spec: SecretStoreSpec

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeburn-secret-store-'))
  spec = { service: 'codeburn-test', account: 'personal', dpapiPath: join(dir, 'keys', 'personal.dpapi'), filePath: join(dir, 'keys', 'personal.key') }
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('secret store', () => {
  it('Windows DPAPI: the secret goes in on stdin, lands on disk as ciphertext, and reads back', async () => {
    vi.stubEnv('SystemRoot', 'D:\\Windows\\')
    const runner = fakeRunner()
    const store = createSecretStore(spec, { platform: 'win32', runner })
    expect(store.method()).toBe('dpapi')

    store.store(SECRET)
    const blob = readFileSync(spec.dpapiPath, 'utf-8')
    expect(blob).toMatch(/^[0-9a-f]+$/)
    expect(blob).not.toContain(SECRET)
    expect(store.retrieve()).toBe(SECRET)
    expect(await store.retrieveAsync()).toBe(SECRET)

    expect(runner.calls[0]!.input).toBe(SECRET)
    for (const call of runner.calls) {
      expect(call.command).toBe('D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      expect(call.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
      expect(call.args.join(' ')).not.toContain(SECRET)
      // Never in the environment either, and every child is bounded.
      expect(JSON.stringify(call.env ?? {})).not.toContain(SECRET)
      expect(call.timeoutMs).toBe(SECRET_COMMAND_TIMEOUT_MS)
    }

    store.delete()
    expect(existsSync(spec.dpapiPath)).toBe(false)
    expect(store.retrieve()).toBeNull()
    expect(await store.retrieveAsync()).toBeNull()
    // Deleting twice is fine.
    store.delete()
  })

  it('DPAPI: a blob the current user cannot decrypt reads as no secret', async () => {
    const runner = fakeRunner()
    const store = openSecretStore(spec, 'dpapi', runner)
    store.store(SECRET)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(spec.dpapiPath, 'not-a-dpapi-blob')
    expect(store.retrieve()).toBeNull()
    expect(await store.retrieveAsync()).toBeNull()
  })

  it('DPAPI scripts keep the plaintext out of cmdlet parameters and pipeline output', () => {
    const runner = fakeRunner()
    const store = openSecretStore(spec, 'dpapi', runner)
    store.store(SECRET)
    store.retrieve()
    const [encrypt, decrypt] = runner.calls.map(call => call.args[call.args.length - 1]!)
    // Module logging records cmdlet parameter bindings, transcription the
    // pipeline's output: the secret meets neither.
    expect(encrypt).not.toMatch(/ConvertTo-SecureString|\$env:/)
    expect(encrypt).toContain('[Console]::OpenStandardInput()')
    expect(decrypt).not.toMatch(/ConvertTo-SecureString|PtrToStringAuto/)
    expect(decrypt).toContain('[Console]::Out.Write(')
  })

  it('DPAPI: every blob decrypts in ONE PowerShell, in order, a missing or foreign one as null', async () => {
    vi.stubEnv('SystemRoot', 'Windows')
    const runner = fakeRunner()
    const specs = ['personal', 'business', 'side'].map(account => ({ ...spec, account, dpapiPath: join(dir, 'keys', `${account}.dpapi`), filePath: join(dir, 'keys', `${account}.key`) }))
    specs.forEach((s, i) => openSecretStore(s, 'dpapi', runner).store(`${SECRET}-${i}`))
    const { writeFileSync } = await import('node:fs')
    writeFileSync(specs[2]!.dpapiPath, Buffer.from('foreign-user-blob').toString('hex'))
    const missing = { ...spec, account: 'gone', dpapiPath: join(dir, 'keys', 'gone.dpapi'), filePath: join(dir, 'keys', 'gone.key') }
    const fileSpec = { ...spec, account: 'plain', filePath: join(dir, 'keys', 'plain.key') }
    openSecretStore(fileSpec, 'file').store('sk-file-secret')
    runner.calls.length = 0

    const values = await retrieveSecrets([
      { spec: specs[0]!, method: 'dpapi' },
      { spec: fileSpec, method: 'file' },
      { spec: specs[1]!, method: 'dpapi' },
      { spec: missing, method: 'dpapi' },
      { spec: specs[2]!, method: 'dpapi' },
    ], runner)
    expect(values).toEqual([`${SECRET}-0`, 'sk-file-secret', `${SECRET}-1`, null, null])
    expect(runner.calls.map(c => c.command)).toEqual(['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'])
    expect(runner.calls[0]!.env!['CODEBURN_SECRET_COUNT']).toBe('3')

    // Nothing to decrypt: no PowerShell at all.
    runner.calls.length = 0
    expect(await retrieveSecrets([{ spec: missing, method: 'dpapi' }], runner)).toEqual([null])
    expect(runner.calls).toEqual([])
  })

  it('macOS Keychain: one entry per service and account, replaced on store', async () => {
    const runner = fakeRunner()
    const store = createSecretStore(spec, { platform: 'darwin', runner })
    expect(store.method()).toBe('keychain')
    expect(store.retrieve()).toBeNull()
    store.store(SECRET)
    store.store(`${SECRET}-2`)
    expect(await store.retrieveAsync()).toBe(`${SECRET}-2`)
    const other = createSecretStore({ ...spec, account: 'business' }, { platform: 'darwin', runner })
    expect(other.retrieve()).toBeNull()
    store.delete()
    expect(store.retrieve()).toBeNull()
  })

  it('macOS Keychain: the secret reaches /usr/bin/security on stdin, never in argv', () => {
    const runner = fakeRunner()
    const store = createSecretStore(spec, { platform: 'darwin', runner })
    store.store(SECRET)
    expect(runner.calls.every(call => call.command === '/usr/bin/security')).toBe(true)
    for (const call of runner.calls) expect(call.args.join(' ')).not.toContain(SECRET)
    const add = runner.calls.find(call => call.args[0] === '-i')!
    expect(add.input).toBe(`add-generic-password -U -s codeburn-test -a personal -w ${SECRET}\n`)
    // A secret security's stdin parser would split or unquote is refused.
    expect(() => store.store('sk-with space')).toThrow(/space, quote or backslash/)
    expect(() => store.store('sk-with"quote')).toThrow(/space, quote or backslash/)
    expect(store.retrieve()).toBe(SECRET)
  })

  it('Linux: probes, stores and reopens libsecret entries using only the system executable', async () => {
    const runner = fakeRunner()
    const store = createSecretStore(spec, { platform: 'linux', runner })
    expect(store.method()).toBe('secret-tool')
    store.store(SECRET)
    expect(await store.retrieveAsync()).toBe(SECRET)

    const saved = { spec, method: store.method() }
    const reopened = openSecretStore(spec, saved.method, runner)
    expect(reopened.retrieve()).toBe(SECRET)
    expect(await retrieveSecrets([saved], runner)).toEqual([SECRET])
    reopened.delete()
    expect(await reopened.retrieveAsync()).toBeNull()

    const [probe, ...operations] = runner.calls
    expect(probe).toMatchObject({ command: '/usr/bin/secret-tool', args: ['lookup', 'service', '__codeburn_probe__', 'account', '__probe__'] })
    expect(probe!.timeoutMs ?? SECRET_COMMAND_TIMEOUT_MS).toBe(SECRET_COMMAND_TIMEOUT_MS)
    expect(operations.map(call => call.args[0])).toEqual(['store', 'lookup', 'lookup', 'lookup', 'clear', 'lookup'])
    expect(operations[0]!.input).toBe(SECRET)
    for (const call of operations) {
      expect(call.command).toBe('/usr/bin/secret-tool')
      expect(call.args.join(' ')).not.toContain(SECRET)
      expect(call.timeoutMs).toBe(SECRET_PROMPT_TIMEOUT_MS)
    }
  })

  it.each([
    ['the executable is missing', Object.assign(new Error('missing'), { code: 'ENOENT' })],
    ['the daemon is unavailable', exitError(2)],
  ] as const)('Linux: falls back to the file when %s', (_, secretToolError) => {
    const runner = fakeRunner({ secretToolError })
    expect(createSecretStore(spec, { platform: 'linux', runner }).method()).toBe('file')
    expect(runner.calls.map(call => call.command)).toEqual(['/usr/bin/secret-tool'])
  })

  it('file backend: plaintext under the given path, 0600 where POSIX modes exist', async () => {
    const store = createSecretStore(spec, { method: 'file', runner: fakeRunner() })
    store.store(SECRET)
    expect(readFileSync(spec.filePath, 'utf-8')).toBe(SECRET)
    if (process.platform !== 'win32') expect(statSync(spec.filePath).mode & 0o777).toBe(0o600)
    expect(await store.retrieveAsync()).toBe(SECRET)
    store.delete()
    expect(existsSync(spec.filePath)).toBe(false)
  })
})

describe('default runner', () => {
  // A real child (this Node binary), never a secret tool: proves a stuck
  // command is killed at its timeout instead of hanging the caller.
  const hang = { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60000)'], timeoutMs: 300 }

  it('kills a child that outlives its timeout, sync and async', async () => {
    const started = Date.now()
    await expect(defaultSecretRunner.runAsync(hang)).rejects.toBeTruthy()
    expect(() => defaultSecretRunner.run(hang)).toThrow()
    expect(Date.now() - started).toBeLessThan(20_000)
  })
})

describe('sync credentials on the shared store', () => {
  it('keeps the refresh token where it always lived', () => {
    setHome(dir)
    process.env['CODEBURN_SYNC_TOKEN_STORE'] = 'file'
    try {
      const store = createCredentialStore()
      expect(store.method()).toBe('file')
      store.store('refresh-token-fixture')
      expect(readFileSync(join(dir, '.config', 'codeburn', '.sync-token'), 'utf-8')).toBe('refresh-token-fixture')
      expect(store.retrieve()).toBe('refresh-token-fixture')
      store.delete()
      expect(store.retrieve()).toBeNull()
    } finally {
      delete process.env['CODEBURN_SYNC_TOKEN_STORE']
    }
  })
})
