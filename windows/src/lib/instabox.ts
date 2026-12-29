import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

const HOUR = 60 * 60 * 1000

export type InstaboxUsage = {
  workspace: string | null
  creditsUSD?: number
  creditsExpireAt: number | null
  allowanceUSD?: number
  creditRemainingUSD?: number
  costUSD?: number
  runtimeUSD?: number
  storageUSD?: number
  egressUSD?: number
  ratedUntil: number | null
}

export type InstaboxState = {
  selection: string
  usage: InstaboxUsage | null
  updated: number | null
  loading: boolean
  error: string | null
  refresh: () => void
}

export function instaboxMessage(error: unknown): string {
  switch (error) {
    case 'missing': return 'Install the Instabox CLI with npm on Windows.'
    case 'signin': return 'Sign in with instabox login, then refresh.'
    case 'workspace': return 'Check workspace access or choose another workspace.'
    case 'timeout': return 'Instabox timed out. Try refreshing.'
    case 'empty': return 'No usage data available.'
    default: return 'Instabox unavailable. Check your connection and CLI login.'
  }
}

// Each subscription owns exactly one workspace and its last successful reading.
// Changing the workspace or opting out retires even an in-flight reply.
export function watchInstabox(selection: string, publish: (state: InstaboxState) => void) {
  let stopped = false
  let state: InstaboxState = { selection, usage: null, updated: null, loading: false, error: null, refresh }
  async function refresh() {
    if (stopped || state.loading) return
    state = { ...state, loading: true }
    publish(state)
    try {
      const usage = await invoke<InstaboxUsage>('instabox_usage', { workspace: selection })
      state = { ...state, usage, updated: Date.now(), error: null }
    } catch (error) {
      // Only a transient failure can keep a previously verified workspace on screen.
      if (error !== 'timeout' && error !== 'unavailable') {
        state = { ...state, usage: null, updated: null }
      }
      state = { ...state, error: instaboxMessage(error) }
    }
    state = { ...state, loading: false }
    if (!stopped) publish(state)
  }
  void refresh()
  const timer = setInterval(refresh, HOUR)
  const unlisten = listen('codeburn://dock-refresh', refresh)
  return () => {
    stopped = true
    clearInterval(timer)
    void unlisten.then(off => off())
  }
}

export function isStale(state: InstaboxState, now: number): boolean {
  const through = state.usage?.ratedUntil
  // A normal read can already lag by an hour, then sit for the next hourly refresh.
  return state.updated !== null && (state.error !== null || now - state.updated > HOUR
    || (through != null && now - through > 2 * HOUR))
}

export function allowanceLeft(usage: InstaboxUsage | null): number | null {
  const total = usage?.allowanceUSD
  const left = usage?.creditRemainingUSD
  if (total == null || total <= 0 || left == null) return null
  return Math.min(100, 100 * (left / total))
}

export function allowanceLabel(percent: number): string {
  return percent > 0 && percent < 1 ? '<1%' : `${Math.round(percent)}%`
}

export function allowanceTone(percent: number) {
  return percent <= 10 ? 'danger' : percent <= 25 ? 'critical' : 'normal'
}

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 2 })
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' })

export function creditLabel(value: number | undefined, short = false): string {
  if (value == null) return '--'
  if (value > 0 && value < (short ? 0.1 : 0.01)) return short ? '<$0.1' : '<$0.01'
  if (!short) return dollars.format(value)
  if (value < 1000) return '$' + (value > 0 && value < 10 ? value.toFixed(1) : Math.round(value))
  return '$' + compact.format(value)
}
