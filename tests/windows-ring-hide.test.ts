import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { autoSeed, keyRing, normalizedPreferred, parseDockPrefs, restingProvider } from '../windows/src/lib/dockPrefs'
import type { QuotaWindow } from '../windows/src/lib/quota'
import {
  activeHiddenRings,
  canHideRing,
  hiddenRingHint,
  hideChoiceLabel,
  hideDeadline,
  parseHiddenRings,
  ringsOnRail,
  withHiddenRing,
  withoutHiddenRing,
} from '../windows/src/lib/ringHide'

const NOW = Date.parse('2026-11-16T12:00:00.000Z')
const WEEK = '2026-11-20T12:00:00.000Z'
const SESSION = '2026-11-16T16:00:00.000Z'

const windows: QuotaWindow[] = [
  { label: '5-hour', usedPct: 10, resetsAt: SESSION },
  { label: 'Weekly', usedPct: 56, resetsAt: WEEK },
]

describe('hide deadlines', () => {
  it('counts a day span from the click and leaves a permanent hide open', () => {
    expect(hideDeadline('permanent', windows, NOW)).toBeNull()
    expect(hideDeadline('1d', windows, NOW)).toBe('2026-11-17T12:00:00.000Z')
    expect(hideDeadline('7d', windows, NOW)).toBe('2026-11-23T12:00:00.000Z')
    expect(hideDeadline('14d', windows, NOW)).toBe('2026-11-30T12:00:00.000Z')
  })

  it('waits for the headline window, or the soonest window, and refuses a ring with neither', () => {
    expect(hideDeadline('expected-reset', windows, NOW)).toBe(WEEK)
    expect(hideDeadline('reset', windows, NOW)).toBe(SESSION)
    expect(hideDeadline('reset', [], NOW)).toBeUndefined()
    expect(hideDeadline('expected-reset', [{ label: 'Weekly', usedPct: 1, resetsAt: '2026-11-01T00:00:00.000Z' }], NOW)).toBeUndefined()
  })

  it('uses the displayed period or blocking limit for the expected reset only', () => {
    const short = { mode: 'burst', fetchedAt: NOW } as const
    const long = { mode: 'billing', fetchedAt: NOW } as const
    expect(hideDeadline('expected-reset', windows, NOW, short)).toBe(SESSION)
    expect(hideChoiceLabel('expected-reset', windows, NOW, short)).toBe('Until expected reset · 4h 0m')
    expect(hideDeadline('expected-reset', windows, NOW, long)).toBe(WEEK)
    expect(hideDeadline('reset', windows, NOW, long)).toBe(SESSION)
    const blocked = [{ ...windows[0], usedPct: 100 }, windows[1]]
    expect(hideDeadline('expected-reset', blocked, NOW, long)).toBe(SESSION)
  })

  it('names a timed choice with how long it lasts', () => {
    expect(hideChoiceLabel('permanent', windows, NOW)).toBe('Permanent')
    expect(hideChoiceLabel('reset', windows, NOW)).toBe('Until reset · 4h 0m')
    expect(hideChoiceLabel('expected-reset', windows, NOW)).toBe('Until expected reset · 4d 0h')
    expect(hideChoiceLabel('reset', [], NOW)).toBe('Until reset')
  })
})

describe.each(['openai-platform', 'grok'] as const)('%s account preferences', provider => {
  it('keeps a hide and a resting choice on the same key when the first key changes', () => {
    const business = keyRing(provider, 'business')
    const personal = keyRing(provider, 'personal')
    const stored = parseDockPrefs({
      providers: ['claude', provider],
      preferred: business.id,
      hiddenRings: withHiddenRing([], { id: business.id, until: null, label: 'Business' }),
    })
    const reordered = ['claude', personal.id, business.id]
    const shown = [...ringsOnRail(reordered, stored.hiddenRings, NOW)]
    expect(shown).toEqual(['claude', personal.id])
    expect(normalizedPreferred(provider, shown)).toBe(personal.id)
    expect(normalizedPreferred(stored.preferred, reordered)).toBe(`${provider}:business`)
    expect(normalizedPreferred(stored.preferred, ['claude', business.id])).toBe(business.id)
    expect(restingProvider(stored.preferred)).toBe(provider)
    expect(autoSeed(stored, ['cursor'])).toEqual({ providers: ['claude', provider, 'cursor'] })
  })

  it('keeps an old provider choice usable without moving an ambiguous hide to a key', () => {
    const legacy = parseDockPrefs({ preferred: provider, hiddenRings: [{ id: provider, label: 'Unspecified', until: null }] })
    const ids = ['claude', keyRing(provider, 'business').id, keyRing(provider, 'personal').id]
    const shown = [...ringsOnRail(ids, legacy.hiddenRings, NOW)]
    expect(shown).toEqual(ids)
    expect(normalizedPreferred(legacy.preferred, shown)).toBe(`${provider}:business`)
    expect(normalizedPreferred(legacy.preferred, ['claude'])).toBe('claude')
  })
})

describe('stored hides', () => {
  it('keeps one well-formed record per ring and drops the rest', () => {
    expect(parseHiddenRings([
      { id: 'codex:api', until: null, label: 'Api' },
      { id: 'codex:api', until: WEEK, label: 'again' },
      { id: 'codex:personal-2', until: SESSION, label: '  Personal 2  ' },
      { id: '../nope', until: null, label: 'No' },
      { id: 'claude', until: 'soon', label: 'Claude' },
      'codex',
    ])).toEqual([
      { id: 'codex:api', until: null, label: 'Api' },
      { id: 'codex:personal-2', until: SESSION, label: 'Personal 2' },
    ])
    expect(parseHiddenRings(null)).toEqual([])
  })

  it('drops a hide whose time has passed and never empties the rail', () => {
    const rings = [
      { id: 'codex', until: null, label: 'Personal' },
      { id: 'codex:business', until: '2026-11-16T11:00:00.000Z', label: 'Business' },
    ]
    expect(activeHiddenRings(rings, NOW).map(ring => ring.id)).toEqual(['codex'])
    expect([...ringsOnRail(['codex', 'codex:business', 'codex:api'], rings, NOW)]).toEqual(['codex:business', 'codex:api'])
    expect([...ringsOnRail(['codex'], [{ id: 'codex', until: null, label: 'Personal' }], NOW)]).toEqual(['codex'])
    expect(canHideRing('codex', ['codex'], rings, NOW)).toBe(false)
    expect(canHideRing('codex:api', ['codex', 'codex:business', 'codex:api'], rings, NOW)).toBe(true)
  })

  it('replaces a ring already hidden and says when a saved hide ends', () => {
    const next = withHiddenRing(
      [{ id: 'codex:api', until: null, label: 'Api' }],
      { id: 'codex:api', until: WEEK, label: 'Api' },
    )
    expect(next).toEqual([{ id: 'codex:api', until: WEEK, label: 'Api' }])
    expect(withoutHiddenRing(next, 'codex:api')).toEqual([])
    expect(hiddenRingHint({ id: 'codex:api', until: null, label: 'Api' }, NOW)).toBe('Hidden until you show it')
    expect(hiddenRingHint({ id: 'codex', until: WEEK, label: 'Personal' }, NOW)).toBe('Back in 4d 0h')
  })
})
