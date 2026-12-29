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
  allowanceLabel, creditLabel, instaboxDisplay, isStale, watchInstabox,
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

  it('switches the same monthly reading between used by default and remaining, independent of balance and cost', () => {
    const report = { ...usage, creditsUSD: 0, allowanceUSD: 100, creditRemainingUSD: 68, costUSD: 47.61 }
    expect(instaboxDisplay(report, parseDockPrefs({}).percentMode)).toMatchObject({
      figure: '$32', caption: '32% used', ring: { percent: 32, tone: 'normal' },
      direction: 'used', monthly: '$32.00 of $100.00', balance: '$0.00',
    })
    expect(instaboxDisplay(report, parseDockPrefs({ percentMode: 'remaining' }).percentMode)).toMatchObject({
      figure: '$68', caption: '68% left', ring: { percent: 68, tone: 'normal' },
      direction: 'left', monthly: '$68.00 of $100.00', balance: '$0.00',
    })
  })

  it('fills as allowance is consumed and warns on the amount left in either mode', () => {
    expect(creditLabel(usage.creditsUSD)).toBe('$84.35')
    for (const [left, used, percent, tone] of [
      [52, '$0', 0, 'normal'], [40, '$0', 0, 'normal'], [10.01, '$30', 74.975, 'normal'],
      [10, '$30', 75, 'critical'], [6, '$34', 85, 'critical'], [4, '$36', 90, 'danger'], [0, '$40', 100, 'danger'],
    ] as const) {
      const report = { ...usage, creditRemainingUSD: left }
      const consumed = instaboxDisplay(report, 'used')
      const remaining = instaboxDisplay(report, 'remaining')
      expect(consumed.figure).toBe(used)
      expect(consumed.ring?.percent).toBeCloseTo(percent)
      expect(remaining.ring?.percent).toBeCloseTo(100 - percent)
      expect(consumed.ring?.tone).toBe(tone)
      expect(remaining.ring?.tone).toBe(tone)
    }
    expect(instaboxDisplay({ ...usage, creditRemainingUSD: 52 }, 'remaining').monthly).toBe('$40.00 of $40.00')
  })

  it.each([
    { allowanceUSD: undefined }, { allowanceUSD: 0 }, { allowanceUSD: -1 }, { allowanceUSD: Infinity },
    { creditRemainingUSD: undefined }, { creditRemainingUSD: NaN }, { creditRemainingUSD: -1 },
  ])('labels a separate credit balance without inventing allowance for %o', missing => {
    const report = { ...usage, ...missing }
    for (const mode of ['used', 'remaining'] as const) {
      expect(instaboxDisplay(report, mode)).toMatchObject({ figure: '$84', caption: 'Credits', ring: null })
      expect(instaboxDisplay({ ...report, creditsUSD: undefined }, mode)).toMatchObject({
        figure: '--', caption: '', ring: null,
      })
    }
  })

  it('preserves each reported allowance amount in the hover card without inventing a percentage', () => {
    const partial = { ...usage, allowanceUSD: undefined }
    for (const mode of ['used', 'remaining'] as const) {
      expect(instaboxDisplay(partial, mode)).toMatchObject({
        direction: 'left', monthly: '$6.00', ring: null,
      })
      expect(instaboxDisplay({ ...partial, creditRemainingUSD: 0 }, mode)).toMatchObject({
        direction: 'left', monthly: '$0.00', ring: null,
      })
      const totalOnly = { ...usage, creditRemainingUSD: undefined }
      expect(instaboxDisplay(totalOnly, mode)).toMatchObject({
        monthly: '-- of $40.00', ring: null,
      })
      expect(instaboxDisplay({ ...totalOnly, allowanceUSD: 0 }, mode)).toMatchObject({
        monthly: '-- of $0.00', ring: null,
      })
      expect(instaboxDisplay({ ...usage, allowanceUSD: 0, creditRemainingUSD: 0 }, mode)).toMatchObject({
        direction: 'left', monthly: '$0.00 of $0.00', ring: null,
      })
    }
  })

  it('keeps missing readings distinct from zero and preserves small amounts without subtraction noise', () => {
    expect(creditLabel(undefined, true)).toBe('--')
    expect(creditLabel(0, true)).toBe('$0')
    expect(creditLabel(0.001)).toBe('<$0.01')
    expect(allowanceLabel(0.05)).toBe('<1%')
    expect(instaboxDisplay(null, 'used')).toMatchObject({ figure: '--', caption: '', ring: null })
    expect(instaboxDisplay({ ...usage, allowanceUSD: 0.1 + 0.2, creditRemainingUSD: 0.3 }, 'used')).toMatchObject({
      figure: '$0', caption: '0% used', monthly: '$0.00 of $0.30',
    })
    expect(instaboxDisplay({ ...usage, allowanceUSD: 29, creditRemainingUSD: 0.29 }, 'remaining').caption).toBe('1% left')
    expect(instaboxDisplay({ ...usage, allowanceUSD: 2.8, creditRemainingUSD: 0.28 }, 'used').ring?.tone).toBe('danger')
    const report = { ...usage, allowanceUSD: 100, creditsUSD: undefined }
    expect(instaboxDisplay({ ...report, creditRemainingUSD: 99.9 }, 'used')).toMatchObject({
      figure: '$0.1', caption: '<1% used', monthly: '$0.10 of $100.00',
    })
    expect(instaboxDisplay({ ...report, creditRemainingUSD: 99.99 }, 'used').monthly).toBe('$0.01 of $100.00')
    expect(instaboxDisplay({ ...report, creditRemainingUSD: 99.999 }, 'used')).toMatchObject({
      figure: '<$0.1', caption: '<1% used', monthly: '<$0.01 of $100.00',
    })
    expect(instaboxDisplay({ ...report, creditRemainingUSD: 0.004 }, 'remaining')).toMatchObject({
      figure: '<$0.1', caption: '<1% left', monthly: '<$0.01 of $100.00',
    })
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
