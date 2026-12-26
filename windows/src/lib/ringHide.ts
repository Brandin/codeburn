/// A Capacity Dock ring the user hid from the rail, and when it comes back.
/// `until` null is permanent. A timestamp is the instant the ring is drawn again.

import type { DockWindowMode } from './dockPrefs'
import { dockGauge, headlineWindow, resetsIn, type QuotaWindow } from './quota'

export type RingPeriod = { mode: DockWindowMode; fetchedAt: number | null }

export type HiddenRing = {
  id: string
  /** Null stays hidden until the user shows the ring. */
  until: string | null
  /** The caption from the click, so Settings can name a ring that is off the rail. */
  label: string
}

export type HideSpan = 'permanent' | '1d' | '7d' | '14d' | 'expected-reset' | 'reset'

const DAY_MS = 86_400_000

const DAY_SPANS: Record<'1d' | '7d' | '14d', number> = { '1d': 1, '7d': 7, '14d': 14 }

export const HIDE_SPANS: Array<{ span: HideSpan; label: string }> = [
  { span: 'permanent', label: 'Permanent' },
  { span: '1d', label: '1 day' },
  { span: '7d', label: '7 days' },
  { span: '14d', label: '14 days' },
  { span: 'expected-reset', label: 'Until expected reset' },
  { span: 'reset', label: 'Until reset' },
]

const RING_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,80}$/

function futureIso(iso: string | undefined, now: number): string | null {
  if (!iso) return null
  const at = Date.parse(iso)
  if (Number.isNaN(at) || at <= now) return null
  return new Date(at).toISOString()
}

/// When a hide ends. `null` is permanent. `undefined` means this span has no
/// time to wait for (a ring with no future reset).
///
/// "Until reset" is the soonest window on the ring that still rolls over.
/// "Until expected reset" follows the displayed window. A pair keeps its usual headline.
export function hideDeadline(span: HideSpan, windows: QuotaWindow[], now: number, period?: RingPeriod): string | null | undefined {
  if (span === '1d' || span === '7d' || span === '14d') return new Date(now + DAY_SPANS[span] * DAY_MS).toISOString()
  if (span === 'permanent') return null
  if (span === 'expected-reset') {
    const { gauge, pair } = dockGauge(windows, period?.mode ?? 'both', period?.fetchedAt ?? null, now)
    const shown = pair ? headlineWindow(windows) : gauge.kind === 'unknown' ? null : gauge.window
    return futureIso(shown?.resetsAt, now) ?? undefined
  }
  const soonest = windows
    .map(window => futureIso(window.resetsAt, now))
    .filter((iso): iso is string => iso !== null)
    .sort()[0]
  return soonest ?? undefined
}

export function hideChoiceLabel(span: HideSpan, windows: QuotaWindow[], now: number, period?: RingPeriod): string {
  const base = HIDE_SPANS.find(choice => choice.span === span)?.label ?? span
  const until = hideDeadline(span, windows, now, period)
  if (!until) return base
  const when = resetsIn(until, now)
  return when ? `${base} · ${when}` : base
}

export function parseHiddenRings(raw: unknown): HiddenRing[] {
  if (!Array.isArray(raw)) return []
  const out: HiddenRing[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const { id, until, label } = entry as { id?: unknown; until?: unknown; label?: unknown }
    if (typeof id !== 'string' || !RING_ID.test(id) || seen.has(id)) continue
    if (until !== null && (typeof until !== 'string' || Number.isNaN(Date.parse(until)))) continue
    seen.add(id)
    const name = typeof label === 'string' ? label.trim().slice(0, 80) : ''
    out.push({ id, until: until === null ? null : new Date(until).toISOString(), label: name || id })
  }
  return out
}

export function activeHiddenRings(rings: readonly HiddenRing[], now: number): HiddenRing[] {
  return rings.filter(ring => ring.until === null || Date.parse(ring.until) > now)
}

/// Ids still drawn. A hide never empties the rail: if every ring is hidden, the
/// first one stays.
export function ringsOnRail(ids: readonly string[], rings: readonly HiddenRing[], now: number): Set<string> {
  const hidden = new Set(activeHiddenRings(rings, now).map(ring => ring.id))
  const shown = ids.filter(id => !hidden.has(id))
  return new Set(shown.length > 0 ? shown : ids.slice(0, 1))
}

export function canHideRing(id: string, ids: readonly string[], rings: readonly HiddenRing[], now: number): boolean {
  const shown = ringsOnRail(ids, rings, now)
  if (!shown.has(id)) return false
  const without = ids.filter(candidate => candidate !== id && shown.has(candidate))
  return without.length > 0
}

export function withHiddenRing(rings: readonly HiddenRing[], ring: HiddenRing): HiddenRing[] {
  return [...rings.filter(existing => existing.id !== ring.id), ring]
}

export function withoutHiddenRing(rings: readonly HiddenRing[], id: string): HiddenRing[] {
  return rings.filter(ring => ring.id !== id)
}

export function hiddenRingHint(ring: HiddenRing, now = Date.now()): string {
  if (ring.until === null) return 'Hidden until you show it'
  const when = resetsIn(ring.until, now)
  return when ? `Back in ${when}` : 'Back at the next refresh'
}
