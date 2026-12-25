import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }))

import { hasResetLine, parseDockPrefs } from '../windows/src/lib/dockPrefs'
import { dockWindowPair, gaugeFor, gaugeLabel, pairResetLine, resetLine, type QuotaWindow } from '../windows/src/lib/quota'

const NOW = Date.parse('2027-01-15T08:00:00Z')
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()
const row = (label: string, usedPct: number, resetIn?: number): QuotaWindow =>
  ({ label, usedPct, ...(resetIn === undefined ? {} : { resetsAt: at(resetIn) }) })
const label = (windows: QuotaWindow[], readMinutesAgo = 0) =>
  gaugeLabel(gaugeFor(windows, NOW - readMinutesAgo * 60_000, NOW), NOW)

describe('the ring of the Windows dock', () => {
  it('shows a full 5-hour limit in place of a week at 42%', () => {
    const windows = [row('5-hour', 100, 48), row('Weekly', 42, 4000)]
    expect(gaugeFor(windows, NOW, NOW)).toEqual({ kind: 'full', window: windows[0], until: NOW + 48 * 60_000 })
    expect(label(windows)).toBe('48m')
    expect(label([row('5-hour', 99.6, 48), row('Weekly', 42)])).toBe('42%')
  })

  it.each([[0.2, '1m'], [48.9, '48m'], [59.5, '59m'], [60, '1h'], [61, '2h'], [134, '3h'], [23 * 60 + 1, '1d'], [25 * 60, '2d']])(
    'writes a wait of %s minutes as %s', (wait, expected) => {
      expect(label([row('5-hour', 100, wait)])).toBe(expected)
    })

  it('waits for the last of several full limits', () => {
    expect(label([row('5-hour', 100, 48), row('Weekly', 100, 3 * 24 * 60)])).toBe('3d')
  })

  it('says Full when the reset time is missing, unreadable or already past at the reading', () => {
    expect(label([row('5-hour', 100), row('Weekly', 42)])).toBe('Full')
    expect(label([{ label: '5-hour', usedPct: 100, resetsAt: 'soon' }, row('Weekly', 42)])).toBe('Full')
    expect(label([row('5-hour', 100, -5), row('Weekly', 42)], 1)).toBe('Full')
  })

  it('is unknown once the limit has reset after the reading', () => {
    expect(gaugeFor([row('5-hour', 100, -1), row('Weekly', 42)], NOW - 3 * 60_000, NOW)).toEqual({ kind: 'unknown' })
    expect(label([row('5-hour', 100, -1), row('Weekly', 100, 48)], 3)).toBe('48m')
    expect(label([])).toBe('--')
  })

  it('counts a model limit only for the group on the ring', () => {
    expect(label([row('Weekly', 42), row('Weekly · Opus', 100, 48)])).toBe('42%')
    expect(label([row('5-hour', 100, 48), row('Weekly · Opus', 0)])).toBe('48m')
    expect(label([row('Gemini Models · Weekly limit', 42), row('Gemini Models · Five hour limit', 100, 48)])).toBe('48m')
    expect(label([row('Gemini Models · Weekly limit', 42), row('Claude and GPT models · Five hour limit', 100, 48)])).toBe('42%')
  })

  it('counts a full allowance, short limits with unusual names, and no model that looks like one', () => {
    for (const name of ['Monthly usage limit · 5 / 5 credits', 'Monthly usage limit · 5 / 5 credits · limit reached', '90-min', '30-day', 'Daily', '10-minute', 'Rate Limit']) {
      expect(label([row('Weekly', 42), row(name, 100, 48)])).toBe('48m')
    }
    expect(label([row('Weekly', 42), row('Model-mini · Weekly', 100, 48)])).toBe('42%')
  })

  it('is not stretched by a full model that resets later', () => {
    expect(label([row('Weekly', 100, 24 * 60), row('Weekly · Opus', 100, 5 * 24 * 60)])).toBe('1d')
    expect(label([row('Weekly', 100, 24 * 60), row('Weekly · Opus', 100)])).toBe('1d')
  })

  it('waits for the first model when every model is full', () => {
    expect(label([row('large', 100, 1200), row('small', 100, 120)])).toBe('2h')
    expect(label([row('large', 100), row('small', 100, 120)])).toBe('2h')
    expect(label([row('large', 100, 1200), row('small', 10)])).toBe('20h')
    expect(label([row('large', 100, 1200), row('small', 100, -1)], 3)).toBe('--')
    expect(label([row('Premium requests', 100), row('Chat', 0)])).toBe('Full')
  })

  it('does not wait while a pool still has room', () => {
    expect(label([row('Monthly', 100, 600), row('Auto', 100, 600), row('On-demand', 20)])).toBe('100%')
    expect(label([row('Monthly', 100, 600), row('Auto', 100, 600), row('On-demand', 100, 600)])).toBe('10h')
    expect(label([row('Monthly', 100, 600), row('Something new', 10)])).toBe('10h')
    expect(label([row('Monthly', 100, -1), row('On-demand', 20)], 3)).toBe('--')
  })

  it('gives no wait for a full model while the tool itself has room', () => {
    expect(label([row('5-hour', 20), row('Model · Weekly', 100, 600)])).toBe('100%')
  })
})

describe('the reset line of the Windows dock', () => {
  const noon = new Date(2027, 0, 15, 12).getTime()
  const iso = (hours: number) => new Date(noon + hours * 3_600_000).toISOString()
  const line = (window: Partial<QuotaWindow>) =>
    resetLine(gaugeFor([{ label: 'Weekly', usedPct: 80, ...window }], noon, noon), noon)

  it('counts down to the reset', () => {
    expect(line({ resetsAt: iso(2.24) })).toEqual({ text: '2h 14m', runsOut: false })
  })

  it('says when the recent pace runs out before the reset', () => {
    expect(line({ resetsAt: iso(72), runsOutAt: iso(3.5) })).toEqual({ text: 'out 15:30', runsOut: true })
    expect(line({ resetsAt: iso(72), runsOutAt: iso(24) })).toEqual({ text: 'out Sat', runsOut: true })
    expect(line({ resetsAt: iso(72), runsOutAt: iso(-1) })).toBeNull()
    expect(line({ resetsAt: iso(480), runsOutAt: iso(120) })).toEqual({ text: 'out Wed', runsOut: true })
    expect(line({ resetsAt: iso(480), runsOutAt: iso(168) })).toEqual({ text: '20d 0h', runsOut: false })
  })

  it('is empty for an unknown or past reset and beside a full limit', () => {
    expect(resetLine(gaugeFor([], noon, noon), noon)).toBeNull()
    expect(line({})).toBeNull()
    expect(line({ resetsAt: iso(-1) })).toBeNull()
    expect(line({ resetsAt: iso(1), usedPct: 100 })).toBeNull()
  })

  it('is off until chosen and needs the 80% size', () => {
    expect(hasResetLine(parseDockPrefs({}), 1.2)).toBe(false)
    const on = parseDockPrefs({ showResetTime: true })
    expect([0.6, 0.75, 0.6 + 4 * 0.05, 1.2].map((scale) => hasResetLine(on, scale))).toEqual([false, false, true, true])
  })
})

describe('compact quota rings', () => {
  const pair = (windows: QuotaWindow[]) => dockWindowPair(windows, gaugeFor(windows, NOW, NOW), NOW)

  it('puts the shortest window outside and the longest inside regardless of order', () => {
    const week = row('Weekly', 42, 4000)
    const burst = row('90-min', 16, 50)
    expect(pair([week, row('Daily', 32), burst])).toEqual([burst, week])
    expect(pair([row('5-hour', 20), week, row('Weekly \u00b7 Opus', 90)])?.[1]).toBe(week)
    expect(pair([row('5-hour', 20), row('Weekly \u00b7 Opus', 90)])).toBeNull()
  })

  it('keeps reset labels short without understating the wait or hiding a forecast', () => {
    const five = row('5h', 42, 36)
    const week = row('Weekly', 88, 3 * 1440 - 60)
    expect(pair([week, five])).toEqual([five, week])
    expect(pairResetLine([five, week], NOW)?.text).toBe('36m \u00b7 3d')
    expect(pairResetLine([row('5-hour', 25), row('Weekly', 41)], NOW)).toBeNull()
    expect(pairResetLine([five, { ...week, runsOutAt: at(100) }], NOW)?.runsOut).toBe(true)
  })

  it.each([[120, 10], [10, 120]])('warns about the first limit to run out with forecasts %i and %i', (a, b) => {
    const short = { ...row('5-hour', 76, 180), runsOutAt: at(a) }
    const long = { ...row('Weekly', 93, 4000), runsOutAt: at(b) }
    const first = a < b ? short : long
    expect(pairResetLine([short, long], NOW)).toEqual(resetLine({ kind: 'window', window: first }, NOW))
  })

  it('preserves the upstream wait and single gauge for exhausted, stale or unrelated limits', () => {
    expect(pair([row('Weekly', 20), row('5-hour', 100, 40)])).toBeNull()
    expect(pair([row('Weekly', 20), row('5-hour', 25, -5)])).toBeNull()
    expect(pair([row('Weekly', 20), row('Weekly', 51)])).toBeNull()
    expect(pair([row('Hour', 20), row('Weekly', 51)])?.[0].label).toBe('Hour')
    expect(pair([row('Hourly', 20), row('Weekly', 51)])).toBeNull()
    expect(pair([row('Auto', 21), row('Weekly', 51)])).toBeNull()
    expect(pair([])).toBeNull()
  })
})
