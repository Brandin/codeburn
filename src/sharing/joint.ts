import type { DailyHistoryEntry, JointChart } from '../menubar-json.js'
import { columnsBetween, dayTokens, round, type OverviewBlock, type OverviewCell } from '../overview-block.js'
import { toDateString } from '../daily-cache.js'
import type { OtherDay } from '../recap.js'
import { combinedCosts } from './billing.js'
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
    .map(({ device, platformCost }) => ({ device, platformCost, days: daysOf(device) }))
  const known = here.filter(({ device }) => !device.local).flatMap(({ days }) => days.map(day => day.date)).sort()
  const { bucket, buckets, bucketOf } = columnsBetween(from, to, [dayAt(0), ...known.filter(date => date >= from)].sort()[0]!)
  const isHours = bucket === 'hour'

  const cells: OverviewCell[] = [], guesses = new Map<number, number>()
  const guess = (at: number, cost: number) => { if (cost > 0) guesses.set(at, (guesses.get(at) ?? 0) + cost) }
  const unplaced = { cost: 0, tokens: 0 }
  const rows = here.map(({ device, days, platformCost }, row) => {
    const columns = new Map<number, { cost: number; tokens: number }>()
    let hasCredit = false
    const put = (at: number, cost: number, tokens: number) => {
      if (cost < 0) hasCredit = true
      const column = columns.get(at) ?? { cost: 0, tokens: 0 }
      columns.set(at, { cost: column.cost + cost, tokens: column.tokens + tokens })
    }
    const { cost = 0, estimatedCostUSD: estimated } = device.payload?.current ?? {}
    if (device.local) {
      const columnOf = (at: number): number => isHours ? at : bucketOf(dayAt(at))
      for (const [at, , cost, tokens] of block.splits.model.cells) put(columnOf(at), cost, tokens)
      for (const [at, cost] of block.estimated ?? []) guess(columnOf(at), cost)
      // What has no hour still has a day.
      const { cost, tokens = 0 } = block.unplaced ?? { cost: 0 }
      if (block.bucket === 'hour' && !isHours) put(bucketOf(to), cost, tokens)
      else {
        unplaced.cost += cost
        if (!isHours) unplaced.tokens += tokens
      }
    } else {
      if (isHours) {
        // An older peer mixes the bill's artificial timestamp into the hours.
        // Without a split we know the day's spend, but not its distribution.
        const history = device.payload?.history
        const knownHours = from === to && (!platformCost || history?.platformCosts)
        for (const { timestamp, cost, platformCost: bill } of knownHours ? history?.timeline?.points ?? [] : []) {
          const at = new Date(timestamp)
          if (toDateString(at) === to) put(at.getHours(), cost - (bill ?? 0), 0)
        }
      } else for (const day of days) if (day.date >= from && day.date <= to) put(bucketOf(day.date), day.cost, day.tokens)
      const placed = [...columns.values()].reduce((sum, column) => ({ cost: sum.cost + column.cost, tokens: sum.tokens + column.tokens }), { cost: 0, tokens: 0 })
      // A daily Platform bill has no hour. Reconcile the remaining activity
      // separately so an unplaced credit never shrinks the hours we do know.
      const bill = isHours ? platformCost : 0
      const target = cost - bill
      unplaced.cost += bill
      if (hasCredit || target < 0) unplaced.cost += target - placed.cost
      // Only a positive series can safely be scaled down after repricing.
      else if (placed.cost > target) for (const column of columns.values()) column.cost *= target / placed.cost
      else unplaced.cost += missing(target, placed.cost)
      if (!isHours) unplaced.tokens += missing(dayTokens(device.payload?.current ?? {}), placed.tokens)
      // Which of its days are estimates is not sent.
      if (estimated && cost > 0) for (const [at, column] of columns) guess(at, column.cost * estimated / cost)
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
