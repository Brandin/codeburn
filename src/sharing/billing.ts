import { createHash } from 'node:crypto'
import { platformShareCosts, platformShares, toDateString, type AccountDaySlice, type DailyEntry } from '../daily-cache.js'
import type { GranularPoint } from '../granular-history.js'
import type { MenubarPayload } from '../menubar-json.js'
import type { DeviceUsage } from './host.js'

type Bills = NonNullable<MenubarPayload['history']['platformCosts']>
export type PlatformDay = { cost: number; estimated: number }
type SessionDay = { cost: number; estimated: number; scale: number }
type Contribution = { device: DeviceUsage; platformCost: number; platformDays?: Map<string, PlatformDay>; sessionDays?: Map<string, SessionDay> }

// The same lines can arrive in a different order. Ignore floating point
// addition noise while keeping much more precision than the displayed cents.
const dollars = (cost: number): number => Number(cost.toFixed(12))

// Only compare one day's charges and usage. Keys, aliases, organizations
// and projects never participate. An ungrouped amount is not an invoice id.
function evidenceFor(date: string, part: AccountDaySlice, estimated: number): string | null {
  const facts: string[] = []
  let described = false
  for (const price of part.platformPrices ?? []) {
    if (price.source === 'estimated') {
      // These are Usage inputs even when the bill covers their entire cost.
      facts.push(JSON.stringify(['usage', price.utcDay, price.model, price.usage]))
    } else {
      if (price.model && !/^unknown$/i.test(price.model) && (price.source === 'other' || price.kind)) described = true
      facts.push(JSON.stringify([price.source, price.utcDay, price.model, price.kind, dollars(price.cost)]))
    }
  }
  // The day rows also cover older caches without per-model Usage inputs.
  for (const [model, row] of Object.entries(part.models ?? {})) {
    const counts = [row.calls, row.inputTokens, row.outputTokens, row.cacheReadTokens, row.cacheWriteTokens]
    if (counts.some(Boolean) && !/^unknown$/i.test(model)) described = true
    facts.push(JSON.stringify(['model', model, counts, dollars(row.cost)]))
  }
  if (!described) return null
  const totals = [part.calls, part.inputTokens, part.outputTokens, part.cacheReadTokens, part.cacheWriteTokens]
  return createHash('sha256').update(JSON.stringify([date, dollars(part.cost), estimated, totals, facts.sort()])).digest('hex')
}

export function platformCostsForSharing(history: DailyEntry[], period: DailyEntry[]): Bills | undefined {
  const days = new Map(history.map(day => [day.date, day]))
  const selected = new Set(period.map(day => day.date))
  for (const day of period) days.set(day.date, day)
  const bills: Bills = []
  for (const [date, day] of days) {
    const slice = day.providers['openai-platform']
    if (!slice) continue
    let remainder = slice.cost
    for (const part of platformShares(slice).values()) {
      const estimated = dollars(platformShareCosts(part).reduce((sum, row) => sum + (row.estimated ? row.cost : 0), 0))
      if (!part.cost && !estimated) continue
      const bill: Bills[number] = [date, part.cost, selected.has(date), evidenceFor(date, part, estimated)]
      if (estimated > 0) bill.push(estimated)
      bills.push(bill)
      remainder -= part.cost
    }
    // A carried day can predate the account split. Do not lose that spend.
    if (dollars(remainder)) bills.push([date, remainder, selected.has(date), null])
  }
  return bills.length ? bills : undefined
}

export function validPlatformBill(bill: Bills[number]): boolean {
  return Array.isArray(bill) && (bill.length === 4 || (bill.length === 5 && typeof bill[4] === 'number' && Number.isFinite(bill[4]) && bill[4] > 0))
    && typeof bill[0] === 'string' && /^\d{4}-\d\d-\d\d$/.test(bill[0]) && Number.isFinite(Date.parse(bill[0]))
    && Number.isFinite(bill[1]) && typeof bill[2] === 'boolean'
    && (bill[3] === null || (typeof bill[3] === 'string' && /^[a-f0-9]{64}$/.test(bill[3])))
}

export type SharedPoint = Pick<GranularPoint, 'timestamp' | 'senderDay' | 'cost' | 'platformCost' | 'sessionEstimate'>

// Price the whole sender day together, even when its hours fall on two
// different days here. Older peers only supply the instant.
export function sessionPrice(point: SharedPoint) {
  const at = new Date(point.timestamp)
  const senderDay = point.senderDay ?? toDateString(at)
  const cost = point.cost - (point.platformCost ?? 0)
  const estimate = point.sessionEstimate ?? 0
  const estimated = Number.isFinite(estimate) ? Math.max(0, Math.min(cost, estimate)) : 0
  return { at, senderDay, cost, estimated }
}

function sessionPricesByDay(points: SharedPoint[]) {
  const days = new Map<string, SessionDay>()
  let live = 0, known = 0, signed = false
  for (const point of points) {
    if (point.cost === (point.platformCost ?? 0)) continue
    const { at, senderDay, cost, estimated } = sessionPrice(point)
    if (cost < 0) signed = true
    if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(at.getTime())) continue
    const day = days.get(senderDay) ?? { cost: 0, estimated: 0, scale: 1 }
    day.cost += cost
    live += cost
    day.estimated += estimated
    known += estimated
    days.set(senderDay, day)
  }
  return { days, live, known, signed }
}

// The session timeline is priced live. The daily history and period total
// can still hold an earlier price for those same calls. Reconcile once, by
// day, so a chart and the summary beside it use the same estimate.
function withEstimates(part: Contribution): Contribution {
  const { device, platformCost, platformDays } = part
  const { current, history, overview } = device.payload ?? {}
  if (!current || device.error !== undefined) return part
  const result = (estimated: number, sessionDays?: Map<string, SessionDay>): Contribution => ({
    ...part, sessionDays,
    device: { ...device, payload: { ...device.payload, current: { ...current, estimatedCostUSD: dollars(estimated) } } },
  })
  if (device.local && overview?.total.estimated !== undefined) return result(overview.total.estimated)
  const reported = current.estimatedCostUSD
  if (!reported || current.cost === undefined) return part
  if (!Number.isFinite(reported) || reported < 0) return result(0)
  const reserved = [...(platformDays?.values() ?? [])].reduce((sum, day) => sum + day.estimated, 0)
  const other = reported - reserved
  if (other <= 0 || (!platformDays && platformCost !== 0)) return part
  const { days, live, known, signed } = sessionPricesByDay(history?.timeline?.points ?? [])
  const target = current.cost - platformCost
  // Older payloads lack an estimate per hour. Only scale when the positive
  // series is known to exceed the stored amount, never against a signed net.
  if (!known) {
    if (signed || target < 0) return part
    if (!platformDays && (!live || history?.daily?.some(day => (day?.cost ?? 0) < 0))) return part
    const basis = Math.max(live, other)
    return basis > target ? result(reserved + other * target / basis) : part
  }

  const stored = new Map<string, number>()
  for (const day of history?.daily ?? []) {
    if (!day?.date || day.cost === undefined || !Number.isFinite(day.cost) || !days.has(day.date)) continue
    stored.set(day.date, day.cost - (platformDays?.get(day.date)?.cost ?? 0))
  }
  // A truncated history may have no day for some of the timeline. Only
  // the remainder of the period can belong to those points.
  let represented = 0, missing = 0
  for (const [date, day] of days) {
    const cost = stored.get(date)
    if (cost === undefined) missing += day.cost
    else represented += cost
  }
  const scaleTo = (cost: number, limit: number) => !signed && limit >= 0 && cost > limit ? limit / cost : 1
  const dailyScale = scaleTo(represented, target)
  const remainingScale = target < 0 ? 1 : scaleTo(missing, Math.max(0, target - represented))
  let estimated = Math.max(0, other - known)
  for (const [date, day] of days) {
    const cost = stored.get(date)
    day.scale = cost === undefined ? remainingScale : scaleTo(day.cost, cost * dailyScale)
    day.estimated *= day.scale
    estimated += day.estimated
  }
  return result(reserved + Math.min(other, estimated), days)
}

// Prefer local, then configured peer order, only for matching invoices.
// Preserve each computer's original payload and all independent activity.
export function combinedCosts(devices: DeviceUsage[]): Contribution[] {
  // The selected period can extend beyond daily history and vice versa.
  const inTotal = new Set<string>(), inHistory = new Set<string>()
  const contributions: Contribution[] = []
  const ordered = [...devices.entries()].sort(([, a], [, b]) => Number(b.local) - Number(a.local))
  for (const [index, device] of ordered) {
    const bills = device.payload?.history?.platformCosts
    const details = device.payload?.current?.providerDetails
    const row = Array.isArray(details) ? details.find(detail => detail?.id === 'openai-platform') : undefined
    if (!device.payload || device.error !== undefined || row?.excludedFromTotal) {
      contributions[index] = { device, platformCost: 0 }
      continue
    }
    // Older peers have no invoice evidence. Keep their dollars additive.
    if (!Array.isArray(bills)) {
      contributions[index] = { device, platformCost: row && Number.isFinite(row.cost) ? row.cost : 0 }
      continue
    }
    const { current, history } = device.payload
    const historyDates = new Set(history?.daily?.filter(day => Number.isFinite(day?.cost)).map(day => day.date))
    const deductions = new Map<string, number>()
    const copies = new Map<string, number>()
    const platformDays = new Map<string, PlatformDay>()
    let platformCost = 0, deduction = 0, estimatedDeduction = 0
    for (const [date, cost, inPeriod, evidence, estimated = 0] of bills.filter(validPlatformBill)) {
      const included = inPeriod && Number.isFinite(current?.cost)
      // Equal invoices on two accounts of ONE device are still two bills.
      let copy: string | undefined
      if (evidence) {
        const key = `${date}:${dollars(cost)}:${dollars(estimated)}:${evidence}`
        const count = (copies.get(key) ?? 0) + 1
        copies.set(key, count)
        copy = `${key}:${count}`
      }
      if (included) {
        if (copy && inTotal.has(copy)) {
          deduction += cost
          estimatedDeduction += estimated
        } else {
          const day = platformDays.get(date) ?? { cost: 0, estimated: 0 }
          day.cost += cost
          day.estimated += estimated
          platformDays.set(date, day)
          platformCost += cost
        }
        if (copy) inTotal.add(copy)
      }
      if (copy && historyDates.has(date)) {
        if (inHistory.has(copy)) deductions.set(date, (deductions.get(date) ?? 0) + cost)
        inHistory.add(copy)
      }
    }
    const daily = history?.daily?.map(day => {
      if (!day?.date || day.cost === undefined || !Number.isFinite(day.cost)) return day
      const duplicate = deductions.get(day.date)
      return duplicate === undefined ? day : { ...day, cost: dollars(day.cost - duplicate) }
    })
    const adjusted = current ? { ...current } : undefined
    if (adjusted?.cost !== undefined && deduction) adjusted.cost = dollars(adjusted.cost - deduction)
    if (adjusted?.estimatedCostUSD && Number.isFinite(adjusted.estimatedCostUSD) && estimatedDeduction) {
      adjusted.estimatedCostUSD = Math.max(0, dollars(adjusted.estimatedCostUSD - estimatedDeduction))
    }
    const payload = {
      ...device.payload,
      current: adjusted,
      history: { ...history, daily },
    }
    contributions[index] = { device: { ...device, payload }, platformCost, platformDays }
  }
  return contributions.map(withEstimates)
}
