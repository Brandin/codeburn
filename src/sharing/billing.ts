import { createHash } from 'node:crypto'
import type { AccountDaySlice, DailyEntry, ProviderDaySlice } from '../daily-cache.js'
import type { MenubarPayload } from '../menubar-json.js'
import type { DeviceUsage } from './host.js'

type Bills = NonNullable<MenubarPayload['history']['platformCosts']>
type Contribution = { device: DeviceUsage; platformCost: number }

// Only compare the contents of a single day's invoice. Deliberately omit the
// account map keys, aliases, projects and provider organization fingerprints.
// Equal totals alone (including a credit with no usage) are insufficient.
function evidenceFor(date: string, part: ProviderDaySlice | AccountDaySlice, models = part.models): string | null {
  const prices = 'platformPrices' in part ? part.platformPrices : undefined
  const lines = (prices ?? []).filter(p => p.source !== 'estimated')
    .map(p => JSON.stringify([p.utcDay, p.source, p.model, p.cost])).sort()
  const usage = [part.calls, part.inputTokens, part.outputTokens, part.cacheReadTokens, part.cacheWriteTokens]
  if (!lines.length) {
    for (const [model, row] of Object.entries(models ?? {})) {
      lines.push(JSON.stringify([model, row.calls, row.inputTokens, row.outputTokens, row.cost]))
    }
    lines.sort()
  }
  if (!lines.length && !usage.some(Boolean)) return null
  return createHash('sha256').update(JSON.stringify([date, part.cost, usage, lines])).digest('hex')
}

export function platformCostsForSharing(history: DailyEntry[], period: DailyEntry[]): Bills | undefined {
  const days = new Map(history.map(day => [day.date, day]))
  const selected = new Set(period.map(day => day.date))
  for (const day of period) days.set(day.date, day)
  const bills: Bills = []
  for (const [date, day] of days) {
    const slice = day.providers['openai-platform']
    if (!slice) continue
    const accounts = Object.values(slice.accounts ?? {})
    const parts = accounts.length ? accounts : [slice]
    let remainder = slice.cost
    for (const part of parts) {
      if (!part.cost) continue
      const models = parts.length === 1 ? slice.models : part.models
      bills.push([date, part.cost, selected.has(date), evidenceFor(date, part, models)])
      remainder -= part.cost
    }
    // A carried day can predate the account split. Do not lose that spend.
    if (Math.abs(remainder) > 1e-9) bills.push([date, remainder, selected.has(date), null])
  }
  return bills.length ? bills : undefined
}

export function validPlatformBill(bill: Bills[number]): boolean {
  return Array.isArray(bill) && bill.length === 4 && typeof bill[0] === 'string' && /^\d{4}-\d\d-\d\d$/.test(bill[0])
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
    let platformCost = 0, deduction = 0
    for (const [date, cost, inPeriod, evidence] of bills.filter(validPlatformBill)) {
      const included = inPeriod && Number.isFinite(current?.cost)
      if (included) platformCost += cost
      if (!evidence) continue
      // Equal invoices on two accounts of ONE device are still two bills.
      const key = `${date}:${cost}:${evidence}`
      const count = (copies.get(key) ?? 0) + 1
      copies.set(key, count)
      const copy = `${key}:${count}`
      if (included) {
        if (inTotal.has(copy)) {
          deduction += cost
          platformCost -= cost
        }
        inTotal.add(copy)
      }
      if (historyDates.has(date)) {
        if (inHistory.has(copy)) deductions.set(date, (deductions.get(date) ?? 0) + cost)
        inHistory.add(copy)
      }
    }
    const daily = history?.daily?.map(day => {
      if (!day?.date || day.cost === undefined || !Number.isFinite(day.cost)) return day
      const duplicate = deductions.get(day.date)
      return duplicate === undefined ? day : { ...day, cost: day.cost - duplicate }
    })
    const payload = {
      ...device.payload,
      current: current?.cost === undefined ? current : { ...current, cost: current.cost - deduction },
      history: { ...history, daily },
    }
    contributions[index] = { device: { ...device, payload }, platformCost }
  }
  return contributions
}
