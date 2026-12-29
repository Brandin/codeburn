import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'

const { invoke, listen } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async (_event: string, _listener: (event: { payload: unknown }) => void) => () => {}),
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen }))

import { patchTrayFile, readTrayFile, sanitizeDockPatch } from '../app/electron/tray-settings'
import { loadDockPrefs, parseDockPrefs, subscribeDockPrefs, writeDockPrefs } from '../windows/src/lib/dockPrefs'
import {
  allowanceLabel, allowanceLeft, allowanceTone, creditLabel, isStale, watchInstabox,
  type InstaboxState, type InstaboxUsage,
} from '../windows/src/lib/instabox'

const usage: InstaboxUsage = {
  workspace: 'Example Lab', creditsUSD: 84.35, creditsExpireAt: null, ratedUntil: null,
  allowanceUSD: 40, creditRemainingUSD: 6, costUSD: 34,
}

describe('Instabox credits in the Windows dock', () => {
  afterEach(() => {
    vi.useRealTimers()
    invoke.mockReset()
    listen.mockClear()
  })

  it('keeps opt-in and workspace through dock patches, desktop changes and a reload', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-instabox-'))
    onTestFinished(() => rmSync(home, { recursive: true, force: true }))
    const existing = { enabled: true, providers: ['codex'], preferred: 'codex:business', manualSelection: true }
    patchTrayFile('dock', existing, home)
    invoke.mockImplementation(async (command, args) => command === 'set_dock_prefs'
      ? patchTrayFile('dock', args.patch, home) : readTrayFile('dock', home))
    expect(await loadDockPrefs()).toMatchObject({ instaboxEnabled: false, instaboxWorkspace: '' })
    expect(parseDockPrefs({ instaboxEnabled: 'true' }).instaboxEnabled).toBe(false)
    await writeDockPrefs({ instaboxEnabled: true })
    await writeDockPrefs({ instaboxWorkspace: 'org_example' })
    patchTrayFile('dock', sanitizeDockPatch({ scale: 0.9 }), home)
    expect(await loadDockPrefs()).toMatchObject({
      ...existing, scale: 0.9, instaboxEnabled: true, instaboxWorkspace: 'org_example',
    })
    await writeDockPrefs({ instaboxEnabled: false })
    expect(await loadDockPrefs()).toMatchObject({ ...existing, instaboxEnabled: false, instaboxWorkspace: 'org_example' })
    expect(invoke.mock.calls.every(([cmd]) => ['dock_prefs', 'set_dock_prefs'].includes(cmd))).toBe(true)
  })

  it.each([{ instaboxEnabled: false }, { instaboxWorkspace: 'org_new' }])(
    'keeps a newer choice %o through delayed auto-selection, reads and broadcasts',
    async change => {
      vi.useFakeTimers()
      const original = { enabled: true, instaboxEnabled: true, instaboxWorkspace: 'org_old' }
      const saved = { ...original }
      let finishRead!: () => void
      let finishWrite!: () => void
      invoke.mockReturnValueOnce(new Promise(resolve => { finishRead = () => resolve(original) }))
        .mockImplementation((command, args) => {
          if (command === 'dock_prefs') return { ...saved }
          Object.assign(saved, args.patch)
          const snapshot = { ...saved }
          return new Promise(resolve => { finishWrite = () => resolve(snapshot) })
        })
      const publish = vi.fn()
      onTestFinished(subscribeDockPrefs(publish))
      const changed = listen.mock.calls[0][1]
      await vi.advanceTimersByTimeAsync(0)
      const providers = ['claude', 'codex']
      const writing = writeDockPrefs({ providers })
      await vi.advanceTimersByTimeAsync(0)
      Object.assign(saved, change)
      await changed({ payload: { ...saved } })
      expect(publish.mock.lastCall?.[0]).toMatchObject({ ...original, ...change, providers })

      finishRead()
      finishWrite()
      await writing
      await changed({ payload: original })
      await vi.advanceTimersByTimeAsync(0)
      for (const [prefs] of publish.mock.calls) expect(prefs).toMatchObject({ ...original, ...change, providers })
    },
  )

  it('keeps a queued opt-out visible in Settings and still accepts unrelated saved changes', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const saved = { instaboxEnabled: true, instaboxWorkspace: 'org_old', preferred: 'claude' }
    invoke.mockImplementation((command, args) => {
      if (command === 'dock_prefs') return { ...saved }
      Object.assign(saved, args.patch)
      if (args.patch.scale) return new Promise<void>(resolve => { finish = resolve })
    })
    const publish = vi.fn()
    onTestFinished(subscribeDockPrefs(publish))
    void writeDockPrefs({ scale: 0.9 })
    await vi.advanceTimersByTimeAsync(0)
    const pending = writeDockPrefs({ instaboxEnabled: false })
    saved.preferred = 'codex:business'
    await listen.mock.calls[0][1]({ payload: null })
    expect(publish.mock.lastCall?.[0]).toMatchObject({ ...saved, instaboxEnabled: false })
    finish()
    await pending
    expect(saved).toMatchObject({ instaboxEnabled: false, instaboxWorkspace: 'org_old', preferred: 'codex:business' })
  })

  it('discards a pre-opt-out read even while the next settings write is waiting for its reply', async () => {
    vi.useFakeTimers()
    let finishRead!: () => void
    let finishWrite!: () => void
    invoke.mockReturnValueOnce(new Promise(resolve => { finishRead = () => resolve({ instaboxEnabled: true }) }))
      .mockImplementation(command => command === 'dock_prefs'
        ? { instaboxEnabled: false }
        : new Promise<void>(resolve => { finishWrite = resolve }))
    const publish = vi.fn()
    onTestFinished(subscribeDockPrefs(publish))
    await vi.advanceTimersByTimeAsync(0)
    void writeDockPrefs({ instaboxEnabled: false })
    await vi.advanceTimersByTimeAsync(0)
    const next = writeDockPrefs({ keepExpanded: true })
    finishWrite()
    await vi.advanceTimersByTimeAsync(0)
    finishRead()
    await vi.advanceTimersByTimeAsync(0)
    finishWrite()
    await next
    expect(publish).toHaveBeenCalled()
    for (const [prefs] of publish.mock.calls) expect(prefs.instaboxEnabled).toBe(false)
  })

  it('keeps the credit balance independent from the allowance and missing figures distinct from zero', () => {
    expect(creditLabel(usage.creditsUSD)).toBe('$84.35')
    expect(creditLabel(undefined, true)).toBe('--')
    expect(creditLabel(0, true)).toBe('$0')
    expect(creditLabel(0.001)).toBe('<$0.01')
    expect(allowanceLeft(usage)).toBe(15)
    expect(allowanceTone(allowanceLeft(usage)!)).toBe('critical')
    expect(allowanceTone(allowanceLeft({ ...usage, creditRemainingUSD: 0 })!)).toBe('danger')
    expect(allowanceLabel(0.05)).toBe('<1%')
    expect(allowanceLeft({ ...usage, allowanceUSD: 0 })).toBeNull()
    expect(allowanceLeft({ ...usage, creditRemainingUSD: undefined })).toBeNull()
  })

  it('refreshes hourly, coalesces manual requests and distinguishes stale data from sign-out', async () => {
    vi.useFakeTimers()
    const snapshots: InstaboxState[] = []
    const last = () => snapshots.at(-1)!
    invoke.mockResolvedValueOnce(usage).mockRejectedValueOnce('timeout').mockRejectedValueOnce('signin')
    const stop = watchInstabox('', state => snapshots.push(state))
    onTestFinished(stop)
    last().refresh()
    await vi.advanceTimersByTimeAsync(3_599_999)
    expect(invoke).toHaveBeenCalledExactlyOnceWith('instabox_usage', { workspace: '' })
    expect(isStale(last(), Date.now())).toBe(false)
    const updated = last().updated
    await vi.advanceTimersByTimeAsync(1)
    expect(last()).toMatchObject({ usage, updated, loading: false })
    expect(isStale(last(), Date.now())).toBe(true)
    await last().refresh()
    expect(last().usage).toBeNull()
    expect(last().error).toContain('instabox login')
    expect(invoke).toHaveBeenCalledTimes(3)
  })

  it('retires old calls and timers on a switch or opt-out and never echoes diagnostics', async () => {
    vi.useFakeTimers()
    let finish!: (value: InstaboxUsage) => void
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockRejectedValueOnce('raw failure for org_example')
    const publish = vi.fn()
    const stop = watchInstabox('org_old', publish)
    stop()
    const retire = watchInstabox('org_new', publish)
    await vi.advanceTimersByTimeAsync(0)
    const current = publish.mock.lastCall![0]
    expect(current).toMatchObject({ selection: 'org_new', usage: null, loading: false })
    expect(current.error).not.toContain('raw failure')
    expect(current.error).not.toContain('org_example')
    finish(usage)
    await vi.advanceTimersByTimeAsync(0)
    expect(publish.mock.lastCall![0]).toBe(current)
    retire()
    current.refresh()
    await vi.advanceTimersByTimeAsync(7_200_000)
    expect(invoke.mock.calls).toEqual([
      ['instabox_usage', { workspace: 'org_old' }], ['instabox_usage', { workspace: 'org_new' }],
    ])
  })
})
