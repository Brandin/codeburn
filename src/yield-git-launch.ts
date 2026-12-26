import { accessSync, constants, realpathSync, statSync } from 'fs'
import { win32 } from 'path'

function windowsRoot(): string {
  const root = process.env.SystemRoot
  return root && /^[a-z]:\\Windows$/i.test(root) ? root : 'C:\\Windows'
}

// Neither the repository nor a PATH prepended by npm may select git or its helpers.
function windowsGitPaths(): string[] {
  const drive = windowsRoot().slice(0, 2)
  const roots = new Set([`${drive}\\Program Files`, `${drive}\\Program Files (x86)`])
  for (const key of ['ProgramW6432', 'ProgramFiles', 'ProgramFiles(x86)']) {
    const root = process.env[key]
    if (root && /^[a-z]:\\Program Files(?: \(x86\))?$/i.test(root)) roots.add(root)
  }
  const local = process.env.LOCALAPPDATA
  if (local && /^[a-z]:\\Users\\[^\\/;:]+\\AppData\\Local$/i.test(local) && win32.normalize(local) === local) {
    roots.add(win32.join(local, 'Programs'))
  }
  return [...roots].flatMap(root => ['cmd', 'bin'].map(dir => win32.join(root, 'Git', dir, 'git.exe')))
}

function findGit(): string | null {
  const windows = process.platform === 'win32'
  const candidates = windows ? windowsGitPaths() : process.platform === 'darwin'
    ? ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/opt/local/bin/git', '/usr/local/git/bin/git', '/usr/bin/git']
    : ['/usr/bin/git', '/bin/git', '/usr/local/bin/git']
  for (const candidate of candidates) {
    try {
      // Check the target too. Homebrew links its bin/git into the versioned Cellar.
      const file = realpathSync.native(candidate)
      const trusted = windows
        ? file.toLowerCase() === candidate.toLowerCase()
        : candidates.includes(file) || /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/git\/[^/]+\/bin\/git$/.test(file)
      if (!trusted || !statSync(file).isFile()) continue
      accessSync(file, constants.X_OK)
      return file
    } catch { /* Missing or inaccessible. Try the next installation. */ }
  }
  return null
}

const GIT_ENV = [
  'HOME', 'XDG_CONFIG_HOME', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'LANG', 'LANGUAGE',
  'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_TIME', 'LC_COLLATE', 'LC_NUMERIC',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM',
]
const WINDOWS_ENV = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA']

// Preserve safe.directory in order (including empty resets). Other config entries
// can contain credentials, for example in http.extraHeader.
function copySafeDirectories(env: NodeJS.ProcessEnv): void {
  const count = Number(process.env.GIT_CONFIG_COUNT)
  if (!Number.isSafeInteger(count)) return
  let kept = 0
  for (let i = 0; i < count; i++) {
    const key = process.env[`GIT_CONFIG_KEY_${i}`]
    if (key === undefined) break
    if (key.toLowerCase() !== 'safe.directory') continue
    const value = process.env[`GIT_CONFIG_VALUE_${i}`]
    if (value === undefined) continue
    env[`GIT_CONFIG_KEY_${kept}`] = 'safe.directory'
    env[`GIT_CONFIG_VALUE_${kept}`] = value
    kept++
  }
  if (kept) env.GIT_CONFIG_COUNT = String(kept)
}

let git: string | null | undefined

/** Cache the lookup, including absence. Read home and config afresh for each launch. */
export function gitLaunch(): { file: string; env: NodeJS.ProcessEnv } {
  if (git === undefined) git = findGit()
  if (!git) throw new Error('Git is unavailable')

  // Only copy settings Git needs. GIT_ALLOW_PROTOCOL takes precedence over
  // repository config even on Git versions that ignore GIT_NO_LAZY_FETCH.
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin', GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
  }
  for (const key of GIT_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]
  if (process.platform === 'win32') {
    for (const key of WINDOWS_ENV) if (process.env[key] !== undefined) env[key] = process.env[key]
    env.SystemRoot = windowsRoot()
    env.WINDIR = env.SystemRoot
    env.PATH = `${win32.dirname(git)};${env.SystemRoot}\\System32`
    env.NoDefaultCurrentDirectoryInExePath = '1'
  }
  copySafeDirectories(env)
  return { file: git, env }
}
