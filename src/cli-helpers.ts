import { execFileSync, spawn } from 'child_process'
import { accessSync, constants, realpathSync, statSync } from 'fs'
import { userInfo } from 'os'
import { posix, win32 } from 'path'

const CLAUDE_VERSION_PROBE_TIMEOUT_MS = 3000

// Neither npm's PATH nor the checkout may choose a helper or its descendants.
// Copy only the session settings needed by the selected operation.
function launchOptions(helper: 'browser' | 'claude') {
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
  const keep = ['LANG', 'LC_ALL', 'LC_CTYPE']
  let cwd = '/'
  if (process.platform === 'win32') {
    const root = process.env.SystemRoot
    env.SystemRoot = root && /^[a-z]:\\Windows$/i.test(root) ? root : 'C:\\Windows'
    env.WINDIR = env.SystemRoot
    cwd = win32.join(env.SystemRoot, 'System32')
    env.PATH = cwd
    env.NoDefaultCurrentDirectoryInExePath = '1'
    keep.push('APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP')
  } else {
    keep.push('TMPDIR')
    if (helper === 'browser') {
      keep.push('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS',
        'XDG_RUNTIME_DIR', 'XDG_CURRENT_DESKTOP', 'XDG_SESSION_TYPE', 'DESKTOP_SESSION')
    }
  }
  for (const key of keep) if (process.env[key] !== undefined) env[key] = process.env[key]

  // Use the OS account, since HOME and USERPROFILE can point into a project.
  try {
    const home = userInfo().homedir
    if (process.platform === 'win32') {
      if (/^[a-z]:\\/i.test(home)) env.USERPROFILE = home
    } else if (posix.isAbsolute(home)) env.HOME = home
  } catch { /* System installations can still work without an account entry. */ }
  return { env, cwd, shell: false as const, windowsHide: true }
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function installedFile(candidates: string[], allowedTarget?: (file: string) => boolean): string | null {
  for (const candidate of candidates) {
    try {
      const file = realpathSync.native(candidate)
      if (!samePath(file, candidate) && !allowedTarget?.(file)) continue
      if (!statSync(file).isFile()) continue
      accessSync(file, constants.X_OK)
      return file
    } catch { /* Missing or inaccessible. Try the next installation. */ }
  }
  return null
}

/** Both callers print the URL first, so opening the browser is best effort. */
export function openBrowser(url: string): void {
  try {
    const options = launchOptions('browser')
    const windows = process.platform === 'win32'
    const file = installedFile(windows ? [win32.join(options.cwd, 'rundll32.exe')]
      : process.platform === 'darwin' ? ['/usr/bin/open'] : ['/usr/bin/xdg-open', '/bin/xdg-open'])
    if (!file) return
    // Keep the entire query in one argument. cmd.exe would split it at '&'.
    const args = [url]
    if (windows) {
      const dll = installedFile([win32.join(options.cwd, 'url.dll')])
      if (!dll) return
      args.unshift(`${dll},FileProtocolHandler`)
    }
    const child = spawn(file, args, { ...options, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
  } catch { /* The printed URL remains usable. */ }
}

function installedClaude(env: NodeJS.ProcessEnv): string | null {
  const windows = process.platform === 'win32'
  const path = windows ? win32 : posix
  const home = windows ? env.USERPROFILE : env.HOME
  const candidates: string[] = []
  if (home) candidates.push(path.join(home, '.local', 'bin', windows ? 'claude.exe' : 'claude'))
  if (process.platform === 'darwin') candidates.push('/opt/homebrew/bin/claude')
  if (!windows) candidates.push('/usr/local/bin/claude', '/usr/bin/claude')

  // The native installer and Homebrew link to versioned binaries. Accept
  // only those layouts, never a project link or an npm wrapper.
  return installedFile(candidates, file => {
    if (home && samePath(path.dirname(file), path.join(home, '.local', 'share', 'claude', 'versions'))) {
      const version = windows ? /^\d+\.\d+\.\d+\.exe$/i : /^\d+\.\d+\.\d+$/
      return version.test(path.basename(file))
    }
    return process.platform === 'darwin'
      && /^\/(?:opt\/homebrew|usr\/local)\/Caskroom\/claude-code\/\d+\.\d+\.\d+\/claude(?:-darwin-(?:arm64|x64))?$/.test(file)
  })
}

/** An unknown version leaves version-gated plans manual. */
export function probeClaudeVersion(): string | null {
  try {
    const options = launchOptions('claude')
    const file = installedClaude(options.env)
    if (!file) return null
    return execFileSync(file, ['--version'], {
      ...options,
      encoding: 'utf-8',
      timeout: CLAUDE_VERSION_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}
