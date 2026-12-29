import { execFileSync } from 'child_process'
import { accessSync, realpathSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, expect, it, vi } from 'vitest'

import type { ProjectSummary } from '../src/types.js'

vi.mock('child_process', async original => ({
  ...await original<typeof import('child_process')>(),
  execFileSync: vi.fn(() => ''),
}))
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>()
  return {
    ...actual,
    realpathSync: Object.assign(vi.fn(actual.realpathSync), { native: vi.fn((path: string) => path) }),
    statSync: vi.fn(() => ({ isFile: () => true })),
    accessSync: vi.fn(),
  }
})
vi.mock('../src/parser.js', () => ({
  parseAllSessions: async () => projects,
  filterProjectsByName: (parsed: unknown[]) => parsed,
  unmatchedRootedPatterns: () => [],
  isInteractiveScanUI: () => false,
  beatProgressIfDue: () => {},
}))

const cwd = join(tmpdir(), 'yield-project')
const projects = [{ project: 'app', projectPath: cwd, sessions: [{
  sessionId: 's', project: 'app', workingDirectory: cwd, firstTimestamp: '2026-01-01T10:00:00Z', turns: [], totalCostUSD: 1,
}] }] as unknown as ProjectSummary[]
const range = { start: new Date('2026-01-01'), end: new Date('2026-01-02') }
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

async function loadYield(os: NodeJS.Platform) {
  vi.resetModules()
  const yieldModule = await import('../src/yield.js')
  Object.defineProperty(process, 'platform', { ...platform, value: os })
  return yieldModule
}

afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

it('keeps parent secrets and search paths out of attribution Git launches', async () => {
  const { computeAttributionRecords } = await loadYield('linux')
  const marker = 'synthetic-only'
  for (const key of [
    'OPENAI_ADMIN_KEY', 'OPENAI_ADMIN_KEY_TEAM', 'CURSOR_API_KEY', 'Cursor_Api_Key_Team',
    'UNRELATED_SECRET', 'LD_PRELOAD', 'GIT_EXEC_PATH', 'GIT_DIR', 'Git_Work_Tree', 'GIT_INDEX_FILE',
    'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
    'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_VALUE_0',
  ]) vi.stubEnv(key, marker)
  vi.stubEnv('PATH', join(cwd, 'node_modules', '.bin'))
  vi.stubEnv('GIT_CONFIG_COUNT', '3')
  vi.stubEnv('GIT_CONFIG_KEY_0', 'http.extraHeader')
  vi.stubEnv('GIT_CONFIG_KEY_1', 'Safe.Directory')
  vi.stubEnv('GIT_CONFIG_VALUE_1', '')
  vi.stubEnv('GIT_CONFIG_KEY_2', 'safe.directory')
  vi.stubEnv('GIT_CONFIG_VALUE_2', cwd)
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'all')
  vi.stubEnv('TMPDIR', cwd)

  computeAttributionRecords(projects, range)
  expect(execFileSync).toHaveBeenCalledOnce()
  const [file, args, options] = vi.mocked(execFileSync).mock.calls[0]!
  const env = options!.env!
  expect(Object.keys(env).filter(key => env[key] === marker)).toEqual([])
  expect(file).toBe('/usr/bin/git')
  expect(env.PATH).toBe('/usr/bin:/bin')
  expect(args).toEqual(['-c', 'log.showSignature=false', '-c', 'protocol.allow=never', '-c', 'core.fsmonitor=false', '-c', 'diff.submodule=short', 'rev-parse', '--is-inside-work-tree', '--git-common-dir'])
  expect(env).toMatchObject({
    HOME: process.env.HOME, TMPDIR: cwd, GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'safe.directory', GIT_CONFIG_VALUE_1: cwd,
    GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  })
})

it.each([
  'D:\\Program Files\\Git\\cmd',
  'D:\\Program Files (x86)\\Git\\bin',
  'D:\\Users\\Test\\AppData\\Local\\Programs\\Git\\cmd',
])('uses the installed Git for Windows in %s with a fixed helper path', async dir => {
  const { computeAttributionRecords } = await loadYield('win32')
  vi.stubEnv('LOCALAPPDATA', 'D:\\Users\\Test\\AppData\\Local')
  vi.stubEnv('SystemRoot', 'D:\\Windows')
  vi.stubEnv('Path', '.;C:\\project\\node_modules\\.bin')
  vi.stubEnv('OpenAi_Admin_Key_Team', 'synthetic-only')
  const file = `${dir}\\git.exe`
  vi.mocked(realpathSync.native).mockImplementation(path => {
    if (path === file) return file
    throw new Error('missing')
  })

  computeAttributionRecords(projects, range)
  computeAttributionRecords(projects, range)
  expect(statSync).toHaveBeenCalledOnce()
  expect(execFileSync).toHaveBeenCalledTimes(2)
  for (const [command, , options] of vi.mocked(execFileSync).mock.calls) {
    expect(command).toBe(file)
    expect(options!.env).toMatchObject({
      PATH: `${dir};D:\\Windows\\System32`, SystemRoot: 'D:\\Windows', NoDefaultCurrentDirectoryInExePath: '1',
    })
    expect(options!.env).not.toHaveProperty('Path')
    expect(Object.values(options!.env!)).not.toContain('synthetic-only')
  }
})

it('ignores project paths in Windows installation variables and rejects redirected executables', async () => {
  const { computeAttributionRecords } = await loadYield('win32')
  const project = 'C:\\project\\node_modules'
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)', 'SystemRoot', 'Path']) vi.stubEnv(key, project)
  vi.stubEnv('LOCALAPPDATA', 'C:\\Users\\..\\AppData\\Local')
  vi.mocked(realpathSync.native).mockReturnValue(`${project}\\git.exe`)
  computeAttributionRecords(projects, range)
  expect(realpathSync.native).toHaveBeenCalled()
  for (const [candidate] of vi.mocked(realpathSync.native).mock.calls) {
    expect(candidate).toMatch(/^C:\\Program Files(?: \(x86\))?\\Git\\(?:bin|cmd)\\git\.exe$/)
  }
  expect(execFileSync).not.toHaveBeenCalled()
})

it('accepts a Homebrew link to the installed Git but rejects one into a project', async () => {
  const { computeAttributionRecords } = await loadYield('darwin')
  const git = '/usr/local/Cellar/git/2.50.0/bin/git'
  vi.mocked(realpathSync.native).mockReturnValueOnce('/project/bin/git').mockReturnValueOnce(git)
  computeAttributionRecords(projects, range)
  expect(vi.mocked(execFileSync).mock.calls[0]![0]).toBe(git)
})

it('leaves yield untracked and never tries PATH when no trusted Git is executable', async () => {
  const { computeAttributionRecords, computeYield } = await loadYield('linux')
  vi.mocked(accessSync).mockImplementation(() => { throw new Error('not executable') })
  expect((await computeYield(range)).details[0]).toMatchObject({ category: 'untracked', commitCount: 0 })
  const checks = vi.mocked(accessSync).mock.calls.length
  expect(checks).toBeGreaterThan(0)
  expect(computeAttributionRecords(projects, range)).toEqual([])
  expect(accessSync).toHaveBeenCalledTimes(checks)
  expect(execFileSync).not.toHaveBeenCalled()
})
