/// The Capacity Dock's own preferences, from mac/.../Data/CapacityDockPreferences.swift.
///
/// They live in `windows-dock.json` rather than `windows-settings.json` because the rail's
/// placement is already there and the dock reads the file from Rust before the page exists.
/// `codeburn://dock-settings-changed` tells both windows to read the latest saved choices.

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

import { OPENAI_PLATFORM_ID } from './openaiPlatform'
import type { QuotaState } from './quota'
import { parseHiddenRings, type HiddenRing } from './ringHide'

export type DockTheme = 'graphite' | 'glass'
export type DockGaugeShape = 'circle' | 'squircle'
export type DockWindowMode = 'billing' | 'burst' | 'both'
export type DockPercentMode = 'used' | 'remaining'
/// How the rail draws Claude with more than one config directory.
export type DockClaudeProfiles = 'combined' | 'separate'

export const DOCK_CLAUDE_PROFILES: Array<{ id: DockClaudeProfiles; label: string }> = [
  { id: 'combined', label: 'Combined' },
  { id: 'separate', label: 'Separate rings' },
]

export const DOCK_THEMES: Array<{ id: DockTheme; label: string }> = [
  { id: 'graphite', label: 'Graphite' },
  // The mac's second appearance is Liquid Glass. Windows cannot shape its acrylic material:
  // the DWM backdrop is drawn for the whole window rectangle and neither a window region nor
  // the corner preference clips it, and the dock's window is far bigger than the rail it
  // paints. So this is a translucent surface the page draws inside the rail's own outline,
  // which is what "glass" can mean for a shaped window here.
  { id: 'glass', label: 'Glass' },
]

export const DOCK_GAUGE_SHAPES: Array<{ id: DockGaugeShape; label: string }> = [
  { id: 'circle', label: 'Circle' },
  { id: 'squircle', label: 'Squircle' },
]

export type DockDetailTheme = 'match' | 'graphite' | 'glass'

/// The hover bubble's surface. `match` is the rail's own theme, which is what it always was.
export const DOCK_DETAIL_THEMES: Array<{ id: DockDetailTheme; label: string }> = [
  { id: 'match', label: 'Match dock' },
  { id: 'graphite', label: 'Graphite' },
  { id: 'glass', label: 'Glass' },
]

/// CapacityDockPreferences.scaleRange and its 0.05 step.
export const DOCK_SCALE_MIN = 0.6
export const DOCK_SCALE_MAX = 1.2
export const DOCK_SCALE_STEP = 0.05
/// A second line does not fit the smaller rails.
export const DOCK_RESET_TIME_MIN_PERCENT = 80
/// CapacityDockPreferences.maxAutoProviders.
export const DOCK_MAX_AUTO_PROVIDERS = 5

export type DockPrefs = {
  enabled: boolean
  preferred: string | null
  scale: number
  theme: DockTheme
  gaugeShape: DockGaugeShape
  detailTheme: DockDetailTheme
  /// Which providers the rail shows. Empty means nothing has been chosen yet, which is what
  /// lets the dock auto-seed from whatever is connected.
  providers: string[]
  /// Latches once the user edits the provider set, so auto-seeding stops second-guessing them.
  manualSelection: boolean
  /// Keeps every selected ring out at rest instead of collapsing to the resting provider.
  keepExpanded: boolean
  /// One Claude ring, or one captioned ring per config directory.
  claudeProfiles: DockClaudeProfiles
  /// A line under each number with the time until the reset, from DOCK_RESET_TIME_MIN_PERCENT up.
  showResetTime: boolean
  /// Periods are shared by all profiles of a provider.
  glanceWindows: Partial<Record<string, DockWindowMode>>
  percentMode: DockPercentMode
  /// Rings the user hid from the rail, each with when it comes back.
  hiddenRings: HiddenRing[]
  /// Infrastructure is independent of the AI provider set. Empty uses the CLI default.
  instaboxEnabled: boolean
  instaboxWorkspace: string
}

export const DEFAULT_DOCK_PREFS: DockPrefs = {
  enabled: false,
  preferred: null,
  scale: DOCK_SCALE_MIN,
  theme: 'graphite',
  gaugeShape: 'circle',
  detailTheme: 'match',
  providers: [],
  manualSelection: false,
  keepExpanded: false,
  claudeProfiles: 'combined',
  showResetTime: true,
  glanceWindows: {},
  percentMode: 'used',
  hiddenRings: [],
  instaboxEnabled: false,
  instaboxWorkspace: '',
}

// Preserve the compact dual rings when upgrading from a build without period controls.
export function dockWindowMode(prefs: DockPrefs, id: string): DockWindowMode {
  return Object.hasOwn(prefs.glanceWindows, id) ? prefs.glanceWindows[id] ?? 'both' : 'both'
}

function parsePeriods(raw: unknown): DockPrefs['glanceWindows'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(Object.entries(raw).filter(([id, mode]) =>
    id.trim() && (mode === 'billing' || mode === 'burst' || mode === 'both'),
  ))
}

export function parseDockPrefs(raw: Record<string, unknown>): DockPrefs {
  const scale = typeof raw.scale === 'number' && Number.isFinite(raw.scale) ? raw.scale : DOCK_SCALE_MIN
  return {
    enabled: raw.enabled === true,
    preferred: typeof raw.preferred === 'string' ? raw.preferred : null,
    scale: Math.min(DOCK_SCALE_MAX, Math.max(DOCK_SCALE_MIN, scale)),
    theme: raw.theme === 'glass' || raw.theme === 'acrylic' ? 'glass' : 'graphite',
    gaugeShape: raw.gaugeShape === 'squircle' ? 'squircle' : 'circle',
    detailTheme: raw.detailTheme === 'graphite' || raw.detailTheme === 'glass' ? raw.detailTheme : 'match',
    providers: Array.isArray(raw.providers) ? raw.providers.filter((p): p is string => typeof p === 'string') : [],
    manualSelection: raw.manualSelection === true,
    keepExpanded: raw.keepExpanded === true,
    claudeProfiles: raw.claudeProfiles === 'separate' ? 'separate' : 'combined',
    showResetTime: typeof raw.showResetTime === 'boolean' ? raw.showResetTime : DEFAULT_DOCK_PREFS.showResetTime,
    glanceWindows: parsePeriods(raw.glanceWindows),
    percentMode: raw.percentMode === 'remaining' ? 'remaining' : 'used',
    hiddenRings: parseHiddenRings(raw.hiddenRings),
    instaboxEnabled: raw.instaboxEnabled === true,
    instaboxWorkspace: typeof raw.instaboxWorkspace === 'string' ? raw.instaboxWorkspace : '',
  }
}

export function hasResetLine(prefs: DockPrefs, scale: number): boolean {
  return prefs.showResetTime && Math.round(scale * 100) >= DOCK_RESET_TIME_MIN_PERCENT
}

export async function loadDockPrefs(): Promise<DockPrefs> {
  try {
    return parseDockPrefs(await invoke<Record<string, unknown>>('dock_prefs') ?? {})
  } catch {
    return DEFAULT_DOCK_PREFS
  }
}

/// One write at a time. The command is async on the Rust side, so two writes started together
/// are two tasks that can finish in either order, and a dragged size slider starts one every
/// few pixels: the last value the reader chose could be overwritten by an earlier one, leaving
/// the rail at a size the slider does not show. Writes queue behind each other, and a patch
/// that is still waiting is merged into the one ahead of it rather than costing another round
/// trip, which is also what keeps the rail moving smoothly under the slider.
let writeChain: Promise<void> = Promise.resolve()
let writing: Partial<DockPrefs> | null = null
let pending: Partial<DockPrefs> | null = null
const refreshers = new Set<() => void>()

export function writeDockPrefs(patch: Partial<DockPrefs>): Promise<void> {
  if (pending) {
    Object.assign(pending, patch)
    return writeChain
  }
  const queued: Partial<DockPrefs> = { ...patch }
  pending = queued
  writeChain = writeChain.then(async () => {
    pending = null
    writing = queued
    try {
      await invoke('set_dock_prefs', { patch: queued })
    } catch {
      // The read below also rolls back optimistic changes if the write failed.
    }
    writing = null
    // Supersede reads that began before this save, even if a different key is queued.
    refreshers.forEach(refresh => refresh())
  })
  return writeChain
}

// A provider write can finish after a workspace switch in another window. Neither its
// reply nor a delayed broadcast is authoritative. Subscribe before the first read and
// accept only the newest read. Local edits take priority until their writes finish.
export function subscribeDockPrefs(listener: (prefs: DockPrefs) => void): () => void {
  let generation = 0
  let cancelled = false
  const refresh = async () => {
    if (cancelled) return
    const request = ++generation
    const prefs = await loadDockPrefs()
    if (!cancelled && request === generation) listener({ ...prefs, ...writing, ...pending })
  }
  refreshers.add(refresh)
  const unlisten = listen('codeburn://dock-settings-changed', refresh)
  void unlisten.then(refresh, refresh)
  return () => {
    cancelled = true
    refreshers.delete(refresh)
    void unlisten.then(stop => stop(), () => {})
  }
}

/// An account keeps the same ring when it becomes the first or only key.
export function keyRing(provider: 'grok' | typeof OPENAI_PLATFORM_ID, accountId: string) {
  return { id: `${provider}:${accountId}`, baseId: provider, accountId }
}

/// Settings and auto-seeding work with providers. Only the dock selects a specific ring.
export function restingProvider(preferred: string | null): string | null {
  if (!preferred) return preferred
  const provider = preferred.split(':', 1)[0]
  return provider === OPENAI_PLATFORM_ID || provider === 'grok' || provider === 'codex' ? provider : preferred
}

export function normalizedPreferred(preferred: string | null, selected: string[]): string | null {
  if (preferred !== null && selected.includes(preferred)) return preferred
  // Older preferences and the provider menu pick the first visible ring for that provider.
  if (preferred === OPENAI_PLATFORM_ID || preferred === 'grok') {
    return selected.find(id => restingProvider(id) === preferred) ?? selected[0] ?? null
  }
  return selected[0] ?? null
}

/// Ids in order, skipping duplicates, capped at the rail's auto-seed limit.
function cappedIds(ids: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= DOCK_MAX_AUTO_PROVIDERS) break
  }
  return out
}

/// CapacityDockPreferences.autoSeedFromConnected: until the user edits the provider set, a
/// newly connected provider fills a free slot. The resting provider and anyone already on
/// the rail stay, in their current order, so one quota refresh that misses Codex cannot
/// replace the rail with Cursor and leave that as the saved choice. Returns the patch to
/// write, or null when there is nothing to do.
export function autoSeed(prefs: DockPrefs, connected: string[], known?: string[]): Partial<DockPrefs> | null {
  if (prefs.manualSelection) return null
  // Nothing connected yet is a reason to wait, not a reason to empty the dock.
  if (connected.length === 0 && prefs.providers.length === 0) return null
  // A resting provider that this refresh did not report is kept at the front of the
  // candidates so the cap cannot drop it to make room for whoever did answer. Only one the
  // CLI reads: a rail of separate Claude rings also saves its profile row id as the resting
  // choice, and that id is not a provider.
  const provider = restingProvider(prefs.preferred)
  const pinned = provider !== null
    && !prefs.providers.includes(provider)
    && (known?.includes(provider) ?? true)
    ? [provider]
    : []
  const desired = cappedIds([...pinned, ...prefs.providers, ...connected])
  if (desired.length === 0) return null
  if (desired.length === prefs.providers.length && desired.every((id, i) => prefs.providers[i] === id)) {
    return null
  }
  const preferred = provider && desired.includes(provider) ? prefs.preferred : desired[0]
  // Leave a saved resting provider out of the patch when it did not change. The file is
  // shared with the desktop app, and a key this write does not mean to change stays as it was.
  if (preferred === prefs.preferred) return { providers: desired }
  return { providers: desired, preferred }
}

/// The main row may only describe the first login. Keep the other logins available
/// for provider selection and look up quota periods within one account at a time.
export function dockProviderAccounts(quota: QuotaState, id: string) {
  switch (id) {
    case 'claude': return quota.claudeProfiles
    case 'codex': return quota.codexAccounts
    case 'grok': return quota.grokBuildAccounts
    case OPENAI_PLATFORM_ID: return quota.platformAccounts
    default: return []
  }
}

export function dockProviderAvailable(quota: QuotaState, id: string): boolean {
  return quota.providers.some(provider => provider.id === id && provider.available)
    || dockProviderAccounts(quota, id).some(account => account.available)
}

/// CapacityDockProviderSelection.canDeselect: the rail must never end up with nothing to
/// show, so the last connected provider in the set stays switched on.
export function canDeselect(id: string, selected: string[], isConnected: (id: string) => boolean): boolean {
  if (!selected.includes(id)) return true
  if (!isConnected(id)) return true
  return selected.filter(isConnected).length > 1
}

/// CapacityDockProviderSelection.manageableProviders: everything connected, plus anything
/// already in the set, so a provider whose connection later fails can still be removed.
export function manageableProviders(all: string[], selected: string[], isConnected: (id: string) => boolean): string[] {
  return all.filter(id => selected.includes(id) || isConnected(id))
}

/// A read that failed because the network blipped, not because the login is gone.
/// These strings are the CLI's own (`src/quota/index.ts`).
const RAIL_BLIP_ERRORS = new Set(['Timed out.', 'Temporarily unavailable.'])

/// Whether a Capacity Dock ring, or a settings sidebar row, should be drawn.
/// A live login stays even when it has been idle today. A second Codex login or an extra
/// OpenAI Platform key stays so a failed read of that account is still a dashed ring.
/// A timeout stays. A provider with no login, or one that refused the login, stays only
/// while it is actually in use.
export function showOnRail(row: {
  available: boolean
  error?: string
  keepWhenUnread?: boolean
  inUse?: boolean
}): boolean {
  if (row.available || row.keepWhenUnread || row.inUse) return true
  return row.error !== undefined && RAIL_BLIP_ERRORS.has(row.error)
}
