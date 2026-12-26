/**
 * OS secret storage, one named secret per store.
 *
 * Backends: the macOS Keychain (`/usr/bin/security`), libsecret
 * (`secret-tool`) on Linux, Windows DPAPI (CurrentUser, through PowerShell and
 * .NET's ProtectedData) and a 0600 file when no keychain is available.
 * `codeburn sync` keeps its refresh token here (src/sync/credentials.ts) and
 * the OpenAI Platform admin keys live here too
 * (src/providers/openai-platform-keys.ts), each under its own name.
 *
 * A secret never travels in argv: it reaches the child on stdin, and comes
 * back on stdout written straight to the console stream, never as PowerShell
 * pipeline output (which transcription and module logging record).
 *
 * Every child process goes through a SecretRunner, so tests can swap in a fake
 * and never touch a real keychain or spawn PowerShell. Every child is bounded
 * by a timeout, so a stuck unlock prompt or PowerShell start reads as "no
 * secret" instead of hanging the command.
 */

import { execFile, execFileSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { randomBytes } from 'crypto'
import { dirname } from 'path'

import { resolveSystem32Path } from './windows-paths.js'

export type SecretStorageMethod = 'keychain' | 'secret-tool' | 'dpapi' | 'file'

export const SECRET_STORAGE_METHODS: readonly SecretStorageMethod[] = ['keychain', 'secret-tool', 'dpapi', 'file']

export interface SecretStore {
  store(secret: string): void
  retrieve(): string | null
  /** Same as retrieve, without blocking the event loop on the child process. */
  retrieveAsync(): Promise<string | null>
  delete(): void
  method(): SecretStorageMethod
}

/** Where one secret lives in each backend. */
export type SecretStoreSpec = {
  /** Keychain / libsecret service name. */
  service: string
  /** Keychain / libsecret account name. */
  account: string
  /** DPAPI-encrypted blob file (Windows). */
  dpapiPath: string
  /** Plaintext 0600 fallback file. */
  filePath: string
}

export type SecretCommand = {
  command: string
  args: string[]
  /** Written to the child's stdin. */
  input?: string
  /** Added to the child's environment (never to argv). */
  env?: Record<string, string>
  /** Killed and failed after this long (default SECRET_COMMAND_TIMEOUT_MS). */
  timeoutMs?: number
}

/** Runs a command and returns its stdout; throws (with `status` when the
 *  child exited non-zero) on failure. */
export type SecretRunner = {
  run(cmd: SecretCommand): string
  runAsync(cmd: SecretCommand): Promise<string>
}

/** A PowerShell start (DPAPI) or a keyring probe: seconds, even cold. */
export const SECRET_COMMAND_TIMEOUT_MS = 20_000
/** A Keychain or libsecret call may wait on the OS unlock / "Allow" prompt,
 *  as long as quota's own Keychain read does (quota/security.ts). */
export const SECRET_PROMPT_TIMEOUT_MS = 90_000

function childOptions(cmd: SecretCommand) {
  return {
    encoding: 'utf-8' as const,
    // No console window flashes up when a tray app's hidden CLI child reaches DPAPI.
    windowsHide: true,
    timeout: cmd.timeoutMs ?? SECRET_COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL' as const,
    ...(cmd.env ? { env: { ...process.env, ...cmd.env } } : {}),
  }
}

export const defaultSecretRunner: SecretRunner = {
  run(cmd) {
    return execFileSync(cmd.command, cmd.args, {
      ...childOptions(cmd),
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(cmd.input !== undefined ? { input: cmd.input } : {}),
    })
  },
  runAsync(cmd) {
    return new Promise((resolve, reject) => {
      const child = execFile(cmd.command, cmd.args, childOptions(cmd), (err, stdout) => {
        if (err) reject(err)
        else resolve(String(stdout))
      })
      if (cmd.input !== undefined) child.stdin?.end(cmd.input)
      else child.stdin?.end()
    })
  },
}

export type SecretStoreOptions = {
  /** Force a backend instead of picking one for the platform. */
  method?: SecretStorageMethod
  platform?: NodeJS.Platform
  runner?: SecretRunner
}

// --- macOS Keychain ---

// By absolute path, as quota/security.ts does: a PATH entry ahead of
// /usr/bin (a project's node_modules/.bin under npx) never answers for it.
export const SECURITY_TOOL = '/usr/bin/security'

// `security -i` reads its commands from stdin and splits them on whitespace,
// honouring quotes and backslashes. A token without any of those is passed
// through as-is; OpenAI keys, sync tokens, the service names and the key ids
// are all of that shape.
const KEYCHAIN_TOKEN = /^[\x21-\x7e]+$/

function keychainToken(value: string): string {
  if (!KEYCHAIN_TOKEN.test(value) || /["'\\]/.test(value)) {
    throw new Error('This secret has a space, quote or backslash, which the Keychain cannot take over stdin; nothing was saved.')
  }
  return value
}

class KeychainStore implements SecretStore {
  constructor(private spec: SecretStoreSpec, private runner: SecretRunner) {}

  private lookup(): SecretCommand {
    return { command: SECURITY_TOOL, args: ['find-generic-password', '-s', this.spec.service, '-a', this.spec.account, '-w'], timeoutMs: SECRET_PROMPT_TIMEOUT_MS }
  }

  store(secret: string): void {
    // The secret goes over stdin to `security -i`, never into argv, where
    // `ps` and every exec-logging agent would record it. -U replaces an
    // existing entry. Interactive mode answers 0 even when a command fails,
    // so the entry is read back.
    const line = ['add-generic-password', '-U', '-s', keychainToken(this.spec.service), '-a', keychainToken(this.spec.account), '-w', keychainToken(secret)].join(' ')
    this.runner.run({ command: SECURITY_TOOL, args: ['-i'], input: `${line}\n`, timeoutMs: SECRET_PROMPT_TIMEOUT_MS })
    if (this.retrieve() !== secret) throw new Error('The Keychain did not keep the secret it was given.')
  }

  retrieve(): string | null {
    try {
      return this.runner.run(this.lookup()).trim() || null
    } catch {
      return null
    }
  }

  async retrieveAsync(): Promise<string | null> {
    try {
      return (await this.runner.runAsync(this.lookup())).trim() || null
    } catch {
      return null
    }
  }

  delete(): void {
    try {
      this.runner.run({ command: SECURITY_TOOL, args: ['delete-generic-password', '-s', this.spec.service, '-a', this.spec.account], timeoutMs: SECRET_PROMPT_TIMEOUT_MS })
    } catch { /* may not exist */ }
  }

  method(): SecretStorageMethod { return 'keychain' }
}

// --- Linux libsecret ---

class SecretToolStore implements SecretStore {
  constructor(private spec: SecretStoreSpec, private runner: SecretRunner) {}

  private lookup(): SecretCommand {
    return { command: 'secret-tool', args: ['lookup', 'service', this.spec.service, 'account', this.spec.account], timeoutMs: SECRET_PROMPT_TIMEOUT_MS }
  }

  store(secret: string): void {
    // Secret passed via stdin — never appears in argv or shell string
    this.runner.run({
      command: 'secret-tool',
      args: ['store', `--label=${this.spec.service}`, 'service', this.spec.service, 'account', this.spec.account],
      input: secret,
      timeoutMs: SECRET_PROMPT_TIMEOUT_MS,
    })
  }

  retrieve(): string | null {
    try {
      return this.runner.run(this.lookup()).trim() || null
    } catch {
      return null
    }
  }

  async retrieveAsync(): Promise<string | null> {
    try {
      return (await this.runner.runAsync(this.lookup())).trim() || null
    } catch {
      return null
    }
  }

  delete(): void {
    try {
      this.runner.run({ command: 'secret-tool', args: ['clear', 'service', this.spec.service, 'account', this.spec.account], timeoutMs: SECRET_PROMPT_TIMEOUT_MS })
    } catch { /* may not exist */ }
  }

  method(): SecretStorageMethod { return 'secret-tool' }
}

// --- Windows DPAPI ---

// The blob is the hex of ProtectedData.Protect(UTF-16LE secret) for the
// current user, the same bytes ConvertFrom-SecureString writes without -Key,
// so a blob saved by either decrypts with the other and only in this Windows
// account. The plaintext never meets a cmdlet parameter (module logging
// records parameter bindings) or the pipeline's output (transcription records
// it): it comes in as raw stdin bytes and goes out through
// [Console]::Out.Write, base64 per line so any character survives the
// console code page.
const DPAPI_ENCRYPT = [
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::OpenStandardInput(); $ms = New-Object IO.MemoryStream; $in.CopyTo($ms)',
  '$v = [Text.Encoding]::UTF8.GetString($ms.ToArray())',
  "$b = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::Unicode.GetBytes($v), $null, 'CurrentUser')",
  "[Console]::Out.Write([BitConverter]::ToString($b).Replace('-', '').ToLowerInvariant())",
].join('; ')

// Every blob in CODEBURN_SECRET_BLOB_<i> (i < CODEBURN_SECRET_COUNT), one
// output line each: the secret's UTF-8 in base64, or empty when that blob does
// not decrypt here. One PowerShell start for any number of secrets.
const DPAPI_DECRYPT = [
  'Add-Type -AssemblyName System.Security',
  '$n = [int]$env:CODEBURN_SECRET_COUNT',
  'for ($i = 0; $i -lt $n; $i++) { $line = \'\'; try { '
    + "$h = [Environment]::GetEnvironmentVariable('CODEBURN_SECRET_BLOB_' + $i); "
    + '$bytes = New-Object byte[] ($h.Length / 2); '
    + 'for ($j = 0; $j -lt $bytes.Length; $j++) { $bytes[$j] = [Convert]::ToByte($h.Substring($j * 2, 2), 16) }; '
    + "$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser'); "
    + '$line = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Text.Encoding]::Unicode.GetString($plain))) '
    + "} catch { $line = '' }; [Console]::Out.Write($line + [char]10) }",
].join('; ')

const DPAPI_BLOB = /^[0-9a-fA-F]+$/

function powershell(script: string, extra: Pick<SecretCommand, 'env' | 'input'>): SecretCommand {
  const command = resolveSystem32Path('WindowsPowerShell\\v1.0\\powershell.exe')
  return { command, args: ['-NoProfile', '-NonInteractive', '-Command', script], ...extra, timeoutMs: SECRET_COMMAND_TIMEOUT_MS }
}

function decryptCommand(blobs: string[]): SecretCommand {
  const env: Record<string, string> = { CODEBURN_SECRET_COUNT: String(blobs.length) }
  blobs.forEach((blob, i) => { env[`CODEBURN_SECRET_BLOB_${i}`] = blob })
  return powershell(DPAPI_DECRYPT, { env })
}

function decodeDecrypted(stdout: string, count: number): Array<string | null> {
  const lines = stdout.split('\n')
  return Array.from({ length: count }, (_, i) => {
    const line = lines[i]?.trim()
    if (!line) return null
    return Buffer.from(line, 'base64').toString('utf-8').trim() || null
  })
}

/** Write `text` beside `path` and rename it in, so a reader never sees half a
 *  file. 0600 where POSIX modes exist. */
function writeFileAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  try { chmodSync(tmp, 0o600) } catch { /* not POSIX */ }
  renameSync(tmp, path)
}

function readBlob(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    const blob = readFileSync(path, 'utf-8').trim()
    return blob && DPAPI_BLOB.test(blob) ? blob : null
  } catch {
    return null
  }
}

class DpapiStore implements SecretStore {
  constructor(private spec: SecretStoreSpec, private runner: SecretRunner) {}

  store(secret: string): void {
    const encrypted = this.runner.run(powershell(DPAPI_ENCRYPT, { input: secret })).trim()
    if (!DPAPI_BLOB.test(encrypted)) throw new Error('DPAPI did not return an encrypted blob.')
    writeFileAtomic(this.spec.dpapiPath, encrypted)
  }

  retrieve(): string | null {
    const blob = readBlob(this.spec.dpapiPath)
    if (!blob) return null
    try {
      return decodeDecrypted(this.runner.run(decryptCommand([blob])), 1)[0] ?? null
    } catch {
      return null
    }
  }

  async retrieveAsync(): Promise<string | null> {
    return (await decryptDpapiBlobs([readBlob(this.spec.dpapiPath)], this.runner))[0] ?? null
  }

  delete(): void {
    try { unlinkSync(this.spec.dpapiPath) } catch { /* may not exist */ }
  }

  method(): SecretStorageMethod { return 'dpapi' }
}

/** Decrypt DPAPI blobs in ONE PowerShell; null in place of a missing blob or
 *  one that does not decrypt for this user. No blob: no spawn at all. */
async function decryptDpapiBlobs(blobs: Array<string | null>, runner: SecretRunner): Promise<Array<string | null>> {
  const present = blobs.flatMap((blob, i) => (blob ? [{ blob, i }] : []))
  const out: Array<string | null> = blobs.map(() => null)
  if (present.length === 0) return out
  try {
    const values = decodeDecrypted(await runner.runAsync(decryptCommand(present.map(p => p.blob))), present.length)
    present.forEach((p, k) => { out[p.i] = values[k] ?? null })
  } catch { /* every one unread */ }
  return out
}

/** One saved secret: where it lives and the backend it was saved to. */
export type SecretRef = { spec: SecretStoreSpec; method: SecretStorageMethod }

/** Read several saved secrets at once, each from the backend it was saved
 *  to, in order (null where one cannot be read). Every DPAPI secret among
 *  them decrypts in a single PowerShell start, which is most of a decrypt's
 *  cost; the other backends are read concurrently. */
export async function retrieveSecrets(refs: readonly SecretRef[], runner: SecretRunner = defaultSecretRunner): Promise<Array<string | null>> {
  const out: Array<string | null> = refs.map(() => null)
  const dpapi = refs.flatMap((ref, i) => (ref.method === 'dpapi' ? [i] : []))
  const others = refs.flatMap((ref, i) => (ref.method === 'dpapi' ? [] : [i]))
  await Promise.all([
    decryptDpapiBlobs(dpapi.map(i => readBlob(refs[i]!.spec.dpapiPath)), runner).then(values => {
      dpapi.forEach((i, k) => { out[i] = values[k] ?? null })
    }),
    ...others.map(i => openSecretStore(refs[i]!.spec, refs[i]!.method, runner).retrieveAsync()
      .catch(() => null)
      .then(value => { out[i] = value })),
  ])
  return out
}

// --- File Fallback ---

class FileStore implements SecretStore {
  constructor(private spec: SecretStoreSpec) {}

  store(secret: string): void {
    writeFileAtomic(this.spec.filePath, secret)
  }

  retrieve(): string | null {
    if (!existsSync(this.spec.filePath)) return null
    try {
      return readFileSync(this.spec.filePath, 'utf-8').trim() || null
    } catch {
      return null
    }
  }

  async retrieveAsync(): Promise<string | null> {
    return this.retrieve()
  }

  delete(): void {
    try { unlinkSync(this.spec.filePath) } catch { /* may not exist */ }
  }

  method(): SecretStorageMethod { return 'file' }
}

// --- Factory ---

function isCommandAvailable(cmd: string, platform: NodeJS.Platform, runner: SecretRunner): boolean {
  try {
    runner.run({ command: platform === 'win32' ? 'where' : 'which', args: [cmd] })
    return true
  } catch {
    return false
  }
}

function secretToolWorks(runner: SecretRunner): boolean {
  // Also verify the keyring daemon is running
  try {
    runner.run({ command: 'secret-tool', args: ['lookup', 'service', '__codeburn_probe__', 'account', '__probe__'] })
    return true
  } catch (err) {
    // Exit code 1 = not found (keyring works). Other errors = keyring not running.
    return (err as { status?: number }).status === 1
  }
}

/** The store for `spec` in a known backend: how a secret saved earlier is
 *  read back or deleted, whatever the platform default is now. */
export function openSecretStore(spec: SecretStoreSpec, method: SecretStorageMethod, runner: SecretRunner = defaultSecretRunner): SecretStore {
  switch (method) {
    case 'keychain': return new KeychainStore(spec, runner)
    case 'secret-tool': return new SecretToolStore(spec, runner)
    case 'dpapi': return new DpapiStore(spec, runner)
    case 'file': return new FileStore(spec)
  }
}

/** The platform's best backend for `spec`: Keychain on macOS, DPAPI on
 *  Windows, libsecret on Linux when its daemon answers, else the 0600 file. */
export function createSecretStore(spec: SecretStoreSpec, opts: SecretStoreOptions = {}): SecretStore {
  const runner = opts.runner ?? defaultSecretRunner
  if (opts.method) return openSecretStore(spec, opts.method, runner)
  const platform = opts.platform ?? process.platform
  if (platform === 'darwin') return new KeychainStore(spec, runner)
  if (platform === 'win32') return new DpapiStore(spec, runner)
  if (isCommandAvailable('secret-tool', platform, runner) && secretToolWorks(runner)) return new SecretToolStore(spec, runner)
  return new FileStore(spec)
}
