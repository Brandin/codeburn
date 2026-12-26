import { exec, execFileSync, spawn } from 'child_process'
import { EventEmitter } from 'events'
import { accessSync, realpathSync } from 'fs'
import { Command } from 'commander'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { planFindings } from '../src/act/plans.js'
import { buildAuthUrl } from '../src/sync/auth.js'
import { registerSyncCommands } from '../src/sync/cli.js'
import { runWebDashboard } from '../src/web-dashboard.js'

vi.mock('child_process', () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
  execSync: vi.fn(),
  spawnSync: vi.fn(),
  execFileSync: vi.fn(() => '2.1.130 (Claude Code)\n'),
  spawn: vi.fn(() => Object.assign(new EventEmitter(), { unref: vi.fn() })),
}))
vi.mock('os', async original => ({
  ...await original<typeof import('os')>(),
  userInfo: () => ({ homedir: process.platform === 'win32' ? 'D:\\Users\\Test' : '/home/test' }),
}))
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>()
  return {
    ...actual,
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn((path: string) => path) }),
    statSync: vi.fn(() => ({ isFile: () => true })),
    accessSync: vi.fn(),
    existsSync: (path: string) => path === '/fixture/.mcp.json',
    readFileSync: () => Buffer.from('{"mcpServers":{"test":{"alwaysLoad":true}}}'),
  }
})

// Exercise the actual dashboard startup and sync command without binding a
// socket, reading sessions, contacting an issuer or keeping credentials.
vi.mock('http', async original => ({
  ...await original<typeof import('http')>(),
  createServer: () => ({
    once() {}, on() {},
    listen(_port: number, _host: string, ready: () => void) { ready() },
    address: () => ({ port: 43210 }),
  }),
}))
vi.mock('../src/models.js', async original => ({
  ...await original<typeof import('../src/models.js')>(),
  loadPricing: async () => {},
}))
vi.mock('../src/usage-aggregator.js', () => ({ buildMenubarPayloadForRange: async () => ({}) }))
vi.mock('../src/sharing/store.js', () => ({ getSharingDir: () => '/fixture', loadShareAlways: async () => false }))
vi.mock('../src/sync/discovery.js', () => ({ fetchDiscoveryDoc: async () => ({ issuer: 'https://id.example', client_id: 'test' }) }))
vi.mock('../src/sync/auth.js', () => ({
  fetchOidcConfig: async () => ({}), resolveScopes: () => [], generatePkce: () => ({}),
  startCallbackServer: () => ({ ready: Promise.resolve(19876), promise: Promise.resolve({ port: 19876 }) }),
  buildAuthUrl: vi.fn(), exchangeCode: async () => ({}),
}))
vi.mock('../src/sync/credentials.js', () => ({ createCredentialStore: () => ({ method: () => 'mock' }) }))
vi.mock('../src/sync/config.js', () => ({ writeSyncConfig: vi.fn() }))

const authUrl = 'https://id.example/authorize?client_id=a%2Bb&redirect_uri=http%3A%2F%2F127.0.0.1%3A19876%2Fcallback&scope=a+b&state=x%26y'
const webUrl = 'http://127.0.0.1:43210'
const marker = 'synthetic-only'
const privateKeys = [
  'OPENAI_ADMIN_KEY', 'OPENAI_ADMIN_KEY_TEAM', 'OpenAi_Admin_Key_Alt', 'CURSOR_API_KEY', 'Cursor_Api_Key_Team',
  'ANTHROPIC_API_KEY', 'UNRELATED_SECRET', 'GITHUB_TOKEN', 'NODE_OPTIONS', 'LD_PRELOAD', 'BROWSER',
]
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
const system32 = 'D:\\Windows\\System32'
const openers = [
  ['linux', '/usr/bin/xdg-open'],
  ['darwin', '/usr/bin/open'],
  ['win32', system32 + '\\rundll32.exe'],
] as const

function setPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { ...platform, value })
}

beforeEach(() => {
  setPlatform('linux')
  for (const key of privateKeys) vi.stubEnv(key, marker)
  vi.stubEnv('PATH', '.:/checkout/node_modules/.bin')
  vi.stubEnv('Path', '.;C:\\checkout\\node_modules\\.bin')
  vi.stubEnv('SystemRoot', 'D:\\Windows')
  vi.stubEnv('DISPLAY', ':9')
  vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1')
  vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/123/bus')
  vi.stubEnv('TMPDIR', '/tmp/test')
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  vi.mocked(buildAuthUrl).mockReturnValue(authUrl)
})

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.resetAllMocks()
})

async function dashboard(open = true) {
  vi.useFakeTimers()
  const listeners = process.listeners('SIGINT')
  await runWebDashboard({ period: 'today', provider: 'all', project: [], exclude: [], port: 0, open })
  for (const fn of process.listeners('SIGINT')) if (!listeners.includes(fn)) process.off('SIGINT', fn)
  expect(process.stdout.write).toHaveBeenCalledWith(expect.stringContaining(webUrl))
}

async function setup() {
  const program = new Command()
  registerSyncCommands(program)
  await program.parseAsync(['sync', 'setup', 'https://sync.example'], { from: 'user' })
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining("If the browser doesn't open"))
}

function plan() {
  return planFindings([{
    id: 'mcp-alwaysload-hygiene', title: '', explanation: '', impact: 'medium', tokensSaved: 1,
    fix: { type: 'command', label: '', text: '' },
    apply: { kind: 'defer-alwaysload', servers: [{ server: 'test', paths: ['/fixture/.mcp.json'] }] },
  }])[0]!
}

function checkOptions(options: { env?: NodeJS.ProcessEnv; cwd?: unknown; shell?: unknown } | undefined) {
  const env = options?.env ?? process.env
  expect(Object.keys(env).filter(key => env[key] === marker)).toEqual([])
  expect(options?.shell).toBe(false)
  expect(env).not.toHaveProperty('Path')
  if (process.platform === 'win32') {
    expect(options?.cwd).toBe(system32)
    expect(env).toMatchObject({ PATH: system32, SystemRoot: 'D:\\Windows', NoDefaultCurrentDirectoryInExePath: '1' })
  } else {
    expect(options?.cwd).toBe('/')
    expect(env.PATH).toBe('/usr/bin:/bin')
  }
  expect(privateKeys.filter(key => process.env[key] !== marker)).toEqual([])
  expect(process.env.PATH).toContain('node_modules')
}

function checkOpener(file: string, url: string) {
  expect(exec).not.toHaveBeenCalled()
  expect(execFileSync).not.toHaveBeenCalled()
  expect(spawn).toHaveBeenCalledOnce()
  const [command, args, options] = vi.mocked(spawn).mock.calls[0]!
  expect(command).toBe(file)
  expect(args).toEqual(process.platform === 'win32' ? [system32 + '\\url.dll,FileProtocolHandler', url] : [url])
  checkOptions(options)
  if (process.platform === 'linux') {
    expect(options.env).toMatchObject({ DISPLAY: ':9', WAYLAND_DISPLAY: 'wayland-1', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/123/bus' })
  }
  if (process.platform === 'darwin') expect(options.env?.TMPDIR).toBe('/tmp/test')
}

it.each(openers)('opens the bound loopback URL directly on %s', async (os, file) => {
  setPlatform(os)
  await dashboard()
  checkOpener(file, webUrl)
})

it.each(openers)('passes the complete encoded sync URL as one argument on %s', async (os, file) => {
  setPlatform(os)
  await setup()
  checkOpener(file, authUrl)
})

it('skips lookup for --no-open and for a non-HTTPS sync URL, even on loopback', async () => {
  vi.mocked(buildAuthUrl).mockReturnValue('http://127.0.0.1:19876/authorize')
  await dashboard(false)
  await setup()
  expect(realpathSync.native).not.toHaveBeenCalled()
  expect(exec).not.toHaveBeenCalled()
  expect(execFileSync).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

it('ignores a project SystemRoot and skips a redirected Windows URL handler', async () => {
  setPlatform('win32')
  vi.stubEnv('SystemRoot', 'D:\\checkout')
  vi.mocked(realpathSync.native).mockImplementation(path =>
    String(path).endsWith('url.dll') ? 'D:\\checkout\\url.dll' : String(path))
  await setup()
  expect(vi.mocked(realpathSync.native).mock.calls.map(([path]) => path)).toEqual([
    'C:\\Windows\\System32\\rundll32.exe', 'C:\\Windows\\System32\\url.dll',
  ])
  expect(spawn).not.toHaveBeenCalled()
})

it('tolerates startup errors after finding an installed helper', async () => {
  await dashboard()
  const child = vi.mocked(spawn).mock.results[0]!.value
  child.emit('error', new Error('unavailable'))
  vi.mocked(spawn).mockImplementationOnce(() => { throw new Error('unavailable') })
  await setup()
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining(authUrl))
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('timeout') })
  expect(plan().plan).toBeNull()
})

it.each([
  ['linux', '/home/test/.local/bin/claude', '/home/test/.local/share/claude/versions/2.1.130'],
  ['darwin', '/opt/homebrew/bin/claude', '/opt/homebrew/Caskroom/claude-code/2.1.130/claude'],
  ['win32', 'D:\\Users\\Test\\.local\\bin\\claude.exe', 'D:\\Users\\Test\\.local\\bin\\claude.exe'],
] as const)('uses the installed native Claude with a bounded version probe on %s', (os, link, file) => {
  setPlatform(os)
  vi.stubEnv('HOME', '/checkout')
  vi.stubEnv('USERPROFILE', 'D:\\checkout')
  vi.mocked(realpathSync.native).mockImplementation(path => {
    if (path === link) return file
    throw new Error('missing')
  })
  expect(plan().plan?.kind).toBe('defer-alwaysload')
  for (const [candidate] of vi.mocked(realpathSync.native).mock.calls) expect(candidate).not.toContain('checkout')
  expect(execFileSync).toHaveBeenCalledOnce()
  const [command, args, options] = vi.mocked(execFileSync).mock.calls[0]!
  checkOptions(options)
  expect(command).toBe(file)
  expect(args).toEqual(['--version'])
  expect(options?.timeout).toBe(3000)
  expect(options?.env).not.toHaveProperty('DISPLAY')
})

it.each(['missing', 'redirected', 'not executable'])('keeps printed URLs and manual plans when helpers are %s', async reason => {
  if (reason === 'missing') vi.mocked(realpathSync.native).mockImplementation(() => { throw new Error(reason) })
  if (reason === 'redirected') vi.mocked(realpathSync.native).mockReturnValue('/checkout/node_modules/.bin/claude')
  if (reason === 'not executable') vi.mocked(accessSync).mockImplementation(() => { throw new Error(reason) })
  await dashboard()
  await setup()
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining(authUrl))
  const result = plan()
  expect(result.plan).toBeNull()
  expect(result.notes.join(' ')).toContain('could not determine')
  expect(exec).not.toHaveBeenCalled()
  expect(execFileSync).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})
