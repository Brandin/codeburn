import { createHash } from 'node:crypto'
import { platformShareCosts, platformShares, type AccountDaySlice, type DailyEntry } from '../daily-cache.js'
import type { MenubarPayload } from '../menubar-json.js'
import type { DeviceUsage } from './host.js'

type Bills = NonNullable<MenubarPayload['history']['platformCosts']>
export type PlatformDay = { cost: number; estimated: number }
type Contribution = { device: DeviceUsage; platformCost: number; platformDays?: Map<string, PlatformDay> }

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
  return contributions
}
