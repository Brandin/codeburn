import type { DailyHistoryEntry, JointChart } from '../menubar-json.js'
import { columnsBetween, dayTokens, round, type OverviewBlock, type OverviewCell } from '../overview-block.js'
import { toDateString } from '../daily-cache.js'
import type { OtherDay } from '../recap.js'
import { combinedCosts, sessionPrice, type PlatformDay } from './billing.js'
import type { DeviceUsage } from './host.js'

type Day = OtherDay & { cost: number; tokens: number }

/// What a computer says about its days. They come from another version of this tool, so nothing is taken for granted.
export const daysOf = (device: DeviceUsage): Day[] => (device.payload?.history?.daily ?? []).flatMap(day =>
  /^\d{4}-\d\d-\d\d$/.test(day?.date ?? '') && Date.parse(day.date!) && (day.cost || day.calls || dayTokens(day))
    ? [{ date: day.date!, cost: day.cost ?? 0, calls: day.calls ?? 0, tokens: dayTokens(day), topModels: (day.topModels ?? []).filter(model => model?.name && model.calls > 0) }]
    : [])

/// The classic cards need each day's token breakdown, even without an overview block.
/// Only add aggregate counters. No device contributes identifiers or a partial list of models.
export function jointHistory(devices: DeviceUsage[]): DailyHistoryEntry[] {
  const sums = new Map<string, DailyHistoryEntry>()
  for (const { device } of combinedCosts(devices)) {
    if (device.error !== undefined) continue
    for (const day of device.payload?.history?.daily ?? []) {
      const date = day?.date
      if (!date || !/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date))) continue
      const sum = sums.get(date) ?? { date, cost: 0, calls: 0, savingsUSD: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, topModels: [] }
      for (const key of ['cost', 'calls', 'savingsUSD', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
        const value = day[key]
        if (typeof value === 'number' && Number.isFinite(value)) sum[key] += value
      }
      sums.set(date, sum)
    }
  }
  return [...sums.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/// What the columns leave out of a total. Less than a hundredth of it is rounding.
const missing = (total: number, placed: number): number => total - placed > Math.max(0.005, total * 0.01) ? total - placed : 0

/// What all computers used on each day, oldest first.
function jointDays(days: Day[]): JointChart['daily'] {
  const daily = new Map<string, JointChart['daily'][number]>()
  for (const { date, cost, calls } of days) {
    const day = daily.get(date)
    daily.set(date, { date, cost: round((day?.cost ?? 0) + cost), calls: (day?.calls ?? 0) + calls })
  }
  return [...daily.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/// The chart of `block` with every computer that answered. This one is taken from the block itself, so it looks the
/// same alone and among others. An hour of another computer is known only by its cost.
export function jointChart(devices: DeviceUsage[], block: OverviewBlock): JointChart {
  const { from, to } = block.total
  // A computer whose first day is today has only hours of its own, also in a long period.
  const dayAt = (at: number): string => block.bucket === 'hour' ? to : String(block.buckets[at])
  const here = combinedCosts(devices)
    .filter(({ device }) => device.payload && device.error === undefined)
    .map(part => ({ ...part, days: daysOf(part.device) }))
  const known = here.filter(({ device }) => !device.local).flatMap(({ days }) => days.map(day => day.date)).sort()
  const { bucket, buckets, bucketOf } = columnsBetween(from, to, [dayAt(0), ...known.filter(date => date >= from)].sort()[0]!)
  const isHours = bucket === 'hour'

  const cells: OverviewCell[] = [], guesses = new Map<number, number>()
  const guess = (at: number, cost: number) => { if (cost > 0) guesses.set(at, (guesses.get(at) ?? 0) + cost) }
  const unplaced = { cost: 0, tokens: 0 }
  const rows = here.map(({ device, days, platformCost, platformDays, sessionDays }, row) => {
    const columns = new Map<number, { cost: number; tokens: number; estimated: number; otherSpend: number }>()
    // A credit may be in the period but outside the peer's daily history.
    const bills = [...(platformDays?.values() ?? [])]
    let hasCredit = !isHours && bills.some(day => day.cost < 0)
    const put = (at: number, cost: number, tokens: number, bill?: PlatformDay, sessionEstimate = 0) => {
      if (cost < 0) hasCredit = true
      const column = columns.get(at) ?? { cost: 0, tokens: 0, estimated: 0, otherSpend: 0 }
      column.cost += cost
      column.tokens += tokens
      column.estimated += (bill?.estimated ?? 0) + sessionEstimate
      column.otherSpend += Math.max(0, cost - (bill?.cost ?? 0))
      columns.set(at, column)
    }
    const { cost = 0, estimatedCostUSD: estimated } = device.payload?.current ?? {}
    if (device.local) {
      const columnOf = (at: number): number => isHours ? at : bucketOf(dayAt(at))
      for (const [at, , cost, tokens] of block.splits.model.cells) put(columnOf(at), cost, tokens)
      for (const [at, cost] of block.estimated ?? []) guess(columnOf(at), cost)
      // What has no hour still has a day.
      const { cost, tokens = 0 } = block.unplaced ?? { cost: 0 }
      if (block.bucket === 'hour' && !isHours) {
        put(bucketOf(to), cost, tokens)
        guess(bucketOf(to), platformDays?.get(to)?.estimated ?? 0)
      } else {
        unplaced.cost += cost
        if (!isHours) unplaced.tokens += tokens
      }
    } else {
      if (isHours) {
        // An older peer mixes the bill's artificial timestamp into the hours.
        // Without a split we know the day's spend, but not its distribution.
        const history = device.payload?.history
        const knownHours = from === to && (!platformCost || history?.platformCosts)
        // Plot each charge and its repriced estimate at the same local hour.
        for (const point of knownHours ? history?.timeline?.points ?? [] : []) {
          const { at, senderDay, cost, estimated } = sessionPrice(point)
          if (toDateString(at) !== to) continue
          const scale = sessionDays?.get(senderDay)?.scale ?? 0
          put(at.getHours(), cost, 0, undefined, estimated * scale)
        }
      } else {
        for (const day of days) if (day.date >= from && day.date <= to) {
          put(bucketOf(day.date), day.cost, day.tokens, platformDays?.get(day.date), sessionDays?.get(day.date)?.estimated)
        }
      }
      const placed = { cost: 0, tokens: 0, estimated: 0, otherSpend: 0 }
      for (const column of columns.values()) {
        placed.cost += column.cost
        placed.tokens += column.tokens
        placed.estimated += column.estimated
        placed.otherSpend += column.otherSpend
      }
      // A daily Platform bill has no hour. Reconcile the remaining activity
      // separately so an unplaced credit never shrinks the hours we do know.
      const bill = isHours ? platformCost : 0
      const target = cost - bill
      unplaced.cost += bill
      if (hasCredit || target < 0) unplaced.cost += target - placed.cost
      // Only a positive series can safely be scaled down after repricing.
      else if (placed.cost > target) {
        const scale = target / placed.cost
        for (const column of columns.values()) {
          column.cost *= scale
          column.otherSpend *= scale
        }
        placed.otherSpend *= scale
      } else unplaced.cost += missing(target, placed.cost)
      if (!isHours) unplaced.tokens += missing(dayTokens(device.payload?.current ?? {}), placed.tokens)
      if (estimated !== undefined && estimated > 0 && Number.isFinite(estimated)) {
        // Only older peers need proportional allocation. Keep all known
        // estimates on their own days, including those outside the chart.
        const reserved = sessionDays ? estimated : Math.min(estimated, bills.reduce((sum, day) => sum + day.estimated, 0))
        // Credits cannot shrink the denominator. Missing spend gets its own
        // share of the estimate, which stays off the plotted columns.
        const basis = Math.max(placed.otherSpend, platformDays ? cost - platformCost : cost)
        const share = basis > 0 ? Math.min(1, (estimated - reserved) / basis) : 0
        const scale = placed.estimated > reserved ? reserved / placed.estimated : 1
        for (const [at, column] of columns) guess(at, column.estimated * scale + column.otherSpend * share)
      }
    }

    for (const [at, { cost, tokens }] of [...columns].sort(([a], [b]) => a - b)) if (cost !== 0 || tokens > 0) cells.push([at, row, round(cost), Math.round(tokens)])
    const tokens = [...columns.values()].reduce((sum, column) => sum + column.tokens, 0)
    return { name: device.name, key: device.id, cost: round(cost), ...(isHours ? {} : { tokens: Math.round(tokens) }), ...(estimated ? { estimated } : {}) }
  })

  return {
    bucket, buckets, firstDay: [block.firstDay, known[0]].filter(day => day != null).sort()[0] ?? null,
    total: { cost: round(rows.reduce((sum, row) => sum + row.cost, 0)), tokens: rows.reduce((sum, row) => sum + (row.tokens ?? 0), 0) },
    ...(round(unplaced.cost) !== 0 || unplaced.tokens > 0 ? { unplaced: { cost: round(unplaced.cost), tokens: Math.round(unplaced.tokens) } } : {}),
    ...(guesses.size > 0 ? { estimated: [...guesses].sort(([a], [b]) => a - b).map(([at, cost]): [number, number] => [at, round(cost)]) } : {}),
    split: { rows, cells },
    daily: jointDays(here.flatMap(({ days }) => days)),
  }
}
