// Grok Build account quota from a user API key.
//
// The key itself cannot read usage. CodeBurn exchanges it for an access token,
// then asks the dashboard for the current period:
//   POST https://api2.cursor.sh/auth/exchange_user_api_key
//   POST https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage
//
// One report per configured key. The Grok CLI login stays a separate fallback
// when no key is configured.

import { getGrokBuildKeys, readGrokBuildKeyValues, type GrokBuildKey } from '../providers/grok-build-keys.js'
import { quotaRequestSignal, sanitizeError } from './security.js'
import type { QuotaCommandWindow } from './index.js'

const API_BASE = 'https://api2.cursor.sh'
const EXCHANGE_URL = `${API_BASE}/auth/exchange_user_api_key`
const USAGE_URL = `${API_BASE}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
const PLAN_URL = `${API_BASE}/aiserver.v1.DashboardService/GetPlanInfo`

export type GrokBuildAccountReport = {
  id: string
  label: string
  available: boolean
  plan?: string
  windows: QuotaCommandWindow[]
  error?: string
  notes?: string[]
}

export type GrokBuildQuotaDeps = {
  keys: () => GrokBuildKey[]
  values: () => Promise<Map<string, string>>
  fetch: typeof fetch
}

function defaultDeps(): GrokBuildQuotaDeps {
  return {
    keys: () => getGrokBuildKeys({ env: process.env }),
    values: () => readGrokBuildKeyValues({ env: process.env }),
    fetch: globalThis.fetch,
  }
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return null
}

function clampPct(value: number): number {
  return Math.min(100, Math.max(0, value))
}

function asPercent(value: unknown): number | null {
  const parsed = num(value)
  if (parsed === null || parsed < 0) return null
  // The dashboard's *PercentUsed fields are already in percent, even below 1%.
  return clampPct(parsed)
}

function cycleDate(value: unknown): Date | undefined {
  const timestamp = num(value)
  let at: Date
  if (timestamp !== null) {
    at = new Date(timestamp > 1e12 ? timestamp : timestamp * 1000)
  } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    at = new Date(value)
  } else {
    return undefined
  }
  return at.getTime() > 0 ? at : undefined
}

// Windows projects usage from this label. Only a full cycle tells us its length.
function windowLabel(start: Date | undefined, end: Date | undefined): string {
  if (!start || !end) return 'Usage'
  const days = Math.round((end.getTime() - start.getTime()) / 86_400_000)
  if (days === 7) return 'Weekly'
  if (days >= 28 && days <= 31) return 'Monthly'
  return 'Usage'
}

/** Used percent of the included pool. Prefer spend against the limit: the
 *  payload's totalPercentUsed can disagree with the same numbers. */
export function grokBuildUsedPct(plan: Record<string, unknown> | null): number | null {
  if (!plan) return null
  const limit = num(plan['limit'])
  const remaining = num(plan['remaining'])
  const totalSpend = num(plan['totalSpend']) ?? num(plan['includedSpend'])
  if (limit !== null && limit > 0) {
    const used = remaining !== null ? limit - remaining : totalSpend
    if (used !== null) return clampPct((used / limit) * 100)
  }
  const auto = asPercent(plan['autoPercentUsed'])
  const api = asPercent(plan['apiPercentUsed'])
  if (auto !== null && api !== null) return Math.max(auto, api)
  return auto ?? api ?? asPercent(plan['totalPercentUsed'])
}

export function decodeGrokBuildUsage(body: unknown): { window: QuotaCommandWindow; plan?: string } | null {
  const data = body && typeof body === 'object' ? body as Record<string, unknown> : {}
  const plan = data['planUsage'] && typeof data['planUsage'] === 'object'
    ? data['planUsage'] as Record<string, unknown>
    : null
  const usedPct = grokBuildUsedPct(plan)
  if (usedPct === null) return null
  const start = cycleDate(data['billingCycleStart'])
  const end = cycleDate(data['billingCycleEnd'])
  return {
    window: {
      label: windowLabel(start, end),
      usedPct: Math.round(usedPct * 10) / 10,
      ...(end ? { resetsAt: end.toISOString() } : {}),
    },
  }
}

async function postJson(
  fetchFn: typeof fetch,
  url: string,
  token: string,
  signal: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const response = await fetchFn(url, {
    method: 'POST',
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'User-Agent': 'CodeBurn',
    },
    body: '{}',
  })
  let body: unknown = null
  try { body = await response.json() } catch { body = null }
  return { status: response.status, body }
}

async function exchangeKey(fetchFn: typeof fetch, key: string, signal: AbortSignal): Promise<string | null> {
  const { status, body } = await postJson(fetchFn, EXCHANGE_URL, key, signal)
  if (status === 401 || status === 403) return null
  if (status < 200 || status >= 300) throw new Error(`exchange ${status}`)
  const token = body && typeof body === 'object' ? (body as { accessToken?: unknown }).accessToken : null
  return typeof token === 'string' && token.length > 0 ? token : null
}

async function readPlan(fetchFn: typeof fetch, token: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const { status, body } = await postJson(fetchFn, PLAN_URL, token, signal)
    if (status < 200 || status >= 300 || !body || typeof body !== 'object') return undefined
    const data = body as Record<string, unknown>
    const plan = data['planName'] ?? data['membershipType'] ?? data['plan']
    return typeof plan === 'string' && plan.trim() ? plan.trim() : undefined
  } catch {
    return undefined
  }
}

export async function fetchGrokBuildAccountQuota(
  key: GrokBuildKey,
  value: string,
  deps: GrokBuildQuotaDeps,
  signal?: AbortSignal,
): Promise<GrokBuildAccountReport> {
  const timeout = quotaRequestSignal(signal)
  try {
    const token = await exchangeKey(deps.fetch, value, timeout)
    if (!token) {
      return { id: key.id, label: key.label, available: false, windows: [], error: 'Grok Build refused this API key.' }
    }
    const usage = await postJson(deps.fetch, USAGE_URL, token, timeout)
    if (usage.status === 401 || usage.status === 403) {
      return { id: key.id, label: key.label, available: false, windows: [], error: 'Grok Build rejected the exchanged session.' }
    }
    if (usage.status === 429) {
      return { id: key.id, label: key.label, available: false, windows: [], error: 'Grok Build rate-limited the quota request.' }
    }
    if (usage.status < 200 || usage.status >= 300) {
      return { id: key.id, label: key.label, available: false, windows: [], error: `Grok Build answered with error ${usage.status}.` }
    }
    const decoded = decodeGrokBuildUsage(usage.body)
    if (!decoded) {
      return { id: key.id, label: key.label, available: false, windows: [], error: 'Grok Build returned an unrecognized quota response.' }
    }
    const plan = await readPlan(deps.fetch, token, timeout)
    return {
      id: key.id,
      label: key.label,
      available: true,
      windows: [decoded.window],
      ...(plan ? { plan } : {}),
      notes: ['Source: Grok Build API key'],
    }
  } catch (error) {
    return {
      id: key.id,
      label: key.label,
      available: false,
      windows: [],
      error: sanitizeError(error) || 'Grok Build quota is temporarily unavailable.',
    }
  }
}

export async function collectGrokBuildAccounts(
  opts: { timeoutMs?: number; deps?: Partial<GrokBuildQuotaDeps> } = {},
): Promise<GrokBuildAccountReport[]> {
  const deps = { ...defaultDeps(), ...opts.deps }
  const keys = deps.keys()
  if (keys.length === 0) return []
  const values = await deps.values()
  const controller = new AbortController()
  const timer = opts.timeoutMs ? setTimeout(() => controller.abort(), opts.timeoutMs) : null
  try {
    return await Promise.all(keys.map(async key => {
      const value = values.get(key.id)
      if (!value) {
        return { id: key.id, label: key.label, available: false, windows: [], error: 'The stored Grok Build key could not be read.' }
      }
      return fetchGrokBuildAccountQuota(key, value, deps, controller.signal)
    }))
  } finally {
    if (timer) clearTimeout(timer)
  }
}
