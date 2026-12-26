/// The data behind the Capacity Dock's glance bubble: the sessions running right now and
/// today's totals. Ported from the LiveSession half of
/// mac/Sources/CodeBurnMenubar/Data/MenubarPayload.swift and AppStore.capacityDockToday.
///
/// Nothing here fetches. `src-tauri/src/glance.rs` keeps the slice of every payload the
/// popover's own fetch goes past and broadcasts it on `codeburn://glance`; the one fetch
/// below is the cold-start case, for a dock opened before any window has asked for a payload.

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { USD, formatCurrency } from './currency'
import type { ProviderAccountRow } from './payload'

export type LiveSession = {
  id: string
  /// Provider id, matching the rail row the session runs under.
  provider: string
  /// For Claude sessions, the config directory (or Claude Desktop bucket) the transcript
  /// belongs to, matching a claudeProfiles entry's id. Absent on non-Claude providers and on
  /// payloads from a CLI that predates it.
  claudeConfigSourceId?: string
  project: string
  branch: string | null
  model: string | null
  contextTokens: number | null
  contextWindow: number | null
  startedAt: string
  lastActivityAt: string
  /// Seconds since this session last wrote, as of the payload's build. Absent on payloads
  /// from a CLI that predates it, which reads as "not idle".
  idleSeconds?: number
}

export type LiveSessionsBlock = { windowSeconds: number; sessions: LiveSession[] }

export type GlanceToday = {
  cost: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

/// Both halves are absent for different reasons: no live-session block means the CLI never
/// said (so the section hides rather than claiming nothing is running), no today means no
/// today payload has come back yet. `providerAccounts` is today's per-login split of each
/// provider whose row carried one, keyed by provider id; absent on older tray builds and on
/// a day no provider split.
export type ProviderToday = {
  cost: number
  calls: number
  sessions: number
  hasUsage?: boolean
}

export type Glance = {
  liveSessions: LiveSessionsBlock | null
  today: GlanceToday | null
  providerAccounts?: Record<string, ProviderAccountRow[]> | null
  /// Today's own activity for each CLI provider id. Absent on older tray builds.
  providerToday?: Record<string, ProviderToday> | null
}

export const EMPTY_GLANCE: Glance = { liveSessions: null, today: null }

/// A live session that is waiting on the user rather than generating. The bubble dims these
/// so the two states are told apart at a glance.
export const IDLE_THRESHOLD_SECONDS = 120

export function isIdle(session: LiveSession): boolean {
  return (session.idleSeconds ?? 0) > IDLE_THRESHOLD_SECONDS
}

/// Row title: the folder in flight, plus the branch when the transcript named one.
export function sessionTitle(session: LiveSession): string {
  return session.branch ? `${session.project} · ${session.branch}` : session.project
}

/// Share of the context window in use, null when the CLI could not read a usage record so the
/// row renders without a gauge.
export function contextFraction(session: LiveSession): number | null {
  const { contextTokens, contextWindow } = session
  if (contextTokens === null || contextWindow === null || contextWindow <= 0) return null
  return Math.min(Math.max(contextTokens / contextWindow, 0), 1)
}

export function contextRemaining(session: LiveSession): number | null {
  const { contextTokens, contextWindow } = session
  if (contextTokens === null || contextWindow === null) return null
  return Math.max(0, contextWindow - contextTokens)
}

/// How long this session has been open, in the same shape the quota rows use for resets.
/// Empty when the timestamp is unparseable.
export function elapsedLabel(session: LiveSession, now = Date.now()): string {
  const started = Date.parse(session.startedAt)
  if (!Number.isFinite(started)) return ''
  const minutes = Math.floor(Math.max(0, now - started) / 60_000)
  const hours = Math.floor(minutes / 60)
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}

/// The model name identifies the row; the elapsed time says how long it has been at it.
export function sessionSubtitle(session: LiveSession, now = Date.now()): string {
  return [session.model, elapsedLabel(session, now)].filter(Boolean).join(' · ')
}

/// Sessions the CLI reported under this provider, or null when the payload carried no block
/// at all: the section hides rather than saying "none running" on a CLI that cannot answer.
export function sessionsFor(glance: Glance, providerId: string): LiveSession[] | null {
  if (!glance.liveSessions) return null
  return glance.liveSessions.sessions.filter((session) => session.provider === providerId)
}

/// The Claude sessions belonging to one config directory. A session with no
/// claudeConfigSourceId (Claude Desktop bucket, or an older CLI) belongs to no profile.
export function sessionsForSource(glance: Glance, sourceId: string): LiveSession[] | null {
  if (!glance.liveSessions) return null
  return glance.liveSessions.sessions.filter(
    (session) => session.provider === 'claude' && session.claudeConfigSourceId === sourceId,
  )
}

const NO_SPEND: GlanceToday = {
  cost: 0,
  calls: 0,
  sessions: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
}

/// One login's share of today, for a ring that stands for that login alone. Null when today's
/// row for the provider named no split, since there is then no telling whose day it was. Once
/// a split is present its rows sum to the provider's day, so a login with no row of its own
/// spent nothing today and reads as zero rather than unknown.
export function todayForAccount(glance: Glance, providerId: string, accountId: string): GlanceToday | null {
  const rows = glance.providerAccounts?.[providerId]
  if (!rows || rows.length < 2) return null
  const row = rows.find((r) => r.id === accountId)
  if (!row) return NO_SPEND
  return {
    cost: row.cost,
    calls: row.calls,
    sessions: row.sessions,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
  }
}

function dayHasActivity(row: { cost: number; calls: number; sessions: number; hasUsage?: boolean } | null | undefined): boolean {
  return !!row && (row.hasUsage === true || row.cost > 0 || row.calls > 0 || row.sessions > 0)
}

/// Cursor's dock ring stands for the editor and the agent CLI. T3 Code Grok Build
/// sessions land under `cursor-agent`, so that row is this ring's day too.
function providerTodayIds(providerId: string): string[] {
  return providerId === 'cursor' ? ['cursor', 'cursor-agent'] : [providerId]
}

/// Whether this rail row is in use right now or spent on its own today.
/// The glance `today` block is every provider combined, so it is not a reason to keep one
/// provider's ring: Codex spend must not read as Claude still being used.
export function railRowInUse(
  glance: Glance,
  row: {
    providerId: string
    accountId?: string
    profileSourceId?: string
    ownToday?: { cost: number; calls: number; sessions: number } | null
    platformTodayUsd?: number
  },
): boolean {
  if ((row.platformTodayUsd ?? 0) > 0 || dayHasActivity(row.ownToday)) return true
  if (row.profileSourceId) {
    return (sessionsForSource(glance, row.profileSourceId)?.length ?? 0) > 0
  }
  if ((sessionsFor(glance, row.providerId)?.length ?? 0) > 0) return true
  if (providerTodayIds(row.providerId).some((id) => dayHasActivity(glance.providerToday?.[id]))) return true
  const accounts = glance.providerAccounts?.[row.providerId]
  if (!accounts) return false
  const mine = row.accountId ? accounts.filter((account) => account.id === row.accountId) : accounts
  return mine.some((account) => dayHasActivity(account))
}

/// The today block one Dock ring draws. A ring that stands for one login draws that login's
/// share or none: every provider's total under a login's name would read as that login's day,
/// and would turn into its own share the moment a second login spent. A day only one login
/// has used names no split (the CLI splits a row only between two named accounts), so neither
/// login's ring draws a day then. A Claude profile ring draws its own totals when it has
/// them; every other ring draws the glance's.
export function ringToday(
  glance: Glance,
  ring: { providerId: string; accountId?: string; profileToday?: GlanceToday | null },
): GlanceToday | null {
  if (ring.accountId !== undefined) return todayForAccount(glance, ring.providerId, ring.accountId)
  return ring.profileToday ?? glance.today
}

export function runningLabel(count: number): string {
  if (count === 0) return 'none running'
  return count === 1 ? '1 running' : `${count} running`
}

/// The mac's asCompactTokens with its lowercased thousands: 182k beside the uppercase M and B.
export function compactTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(0)}k`
  return `${Math.round(n)}`
}

export function thousands(n: number): string {
  return `${Math.round(n)}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/// Raw dollars with grouping, the mac's asUSD. The display currency is deliberately not
/// applied: the dock draws what the CLI reported, as the mac's own dock does.
export function usd(n: number): string {
  return formatCurrency(n, USD)
}

/// The dock's own today key. It is the popover's TODAY_ALL, which is what the Rust cache
/// accepts today's totals from, so a cold dock warms the same cache the popover fills.
const TODAY_ALL = {
  period: 'today',
  provider: 'all',
  days: [] as string[],
  scope: 'local',
  claudeConfigSource: null,
  account: null,
  includeOptimize: false,
}

/// The daily budget in dollars, or null when none is armed. The glance falls back to it for a
/// provider with no quota window at all, where money is the only capacity there is.
export function subscribeDailyBudget(onChange: (budget: number | null) => void): () => void {
  let cancelled = false
  const read = () => {
    void invoke<{ cost: number | null }>('daily_budgets')
      .then((budgets) => {
        if (!cancelled) onChange(budgets.cost ?? null)
      })
      .catch(() => null)
  }
  read()
  const unlisten = listen('codeburn://budget-changed', read)
  return () => {
    cancelled = true
    void unlisten.then((off) => off())
  }
}

/// Subscribes to the cached glance. The cold-start fetch runs at most once, and only when
/// nothing has been cached: its own answer comes back through the same broadcast, so there is
/// one path into the state either way.
export function subscribeGlance(onChange: (glance: Glance) => void): () => void {
  let cancelled = false
  void invoke<Glance | null>('dock_glance')
    .then((cached) => {
      if (cancelled) return null
      if (cached) {
        onChange(cached)
        return null
      }
      return invoke('fetch_payload', TODAY_ALL)
    })
    .catch(() => null)
  const unlisten = listen<Glance>('codeburn://glance', (event) => {
    if (!cancelled) onChange(event.payload)
  })
  return () => {
    cancelled = true
    void unlisten.then((off) => off())
  }
}
