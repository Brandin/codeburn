import type { GranularHistory, GranularPoint } from './api'

export type Unit = 'cost' | 'tokens'
export type Breakdown = 'sessions' | 'models'
export const TOP_N = 6

function hasValue(value: number, includeCredits: boolean) {
  return value > 0 || (includeCredits && value < 0)
}

// Grouping calls can change the order of addition. Avoid a spurious billing
// line or a negative zero in the tooltip when the amounts cancel.
function ignoreCostNoise(value: number) {
  return Math.abs(value) > 1e-9 ? value : 0
}

type TooltipItem = { dataKey: string; value: number; color?: string }

export function chartTooltip(payload: TooltipItem[], includeCredits: boolean) {
  const items = payload.filter(p => hasValue(p.value, includeCredits)).sort((a, b) => b.value - a.value)
  const total = items.reduce((sum, p) => sum + p.value, 0)
  // The cost timeline is already bounded. Show every amount in its net total,
  // including Other and any non-session charge or credit after the top six.
  const visibleItems = includeCredits ? items : items.slice(0, TOP_N)
  return { visibleItems, total: includeCredits ? ignoreCostNoise(total) : total }
}

function nonSessionCost(point: GranularPoint) {
  // Bills without requests contribute to the bucket but have no session.
  // Subtract every session, including the backend's Other.
  const sessionTotal = point.sessions.reduce((sum, value) => sum + value.cost, 0)
  return ignoreCostNoise(point.cost - sessionTotal)
}

export function buildGranularChart(timeline: GranularHistory, breakdown: Breakdown, unit: Unit) {
  const metadata = breakdown === 'sessions' ? timeline.sessionSeries : timeline.modelSeries
  const totals = new Map<string, number>()
  for (const point of timeline.points) {
    for (const value of point[breakdown]) {
      // Rank by magnitude so a later credit cannot erase an earlier charge.
      // The plotted rows below keep the original signs.
      const amount = unit === 'tokens' ? value.tokens : Math.abs(value.cost)
      totals.set(value.seriesId, (totals.get(value.seriesId) ?? 0) + amount)
    }
  }

  // Fold the backend's remainder into the same Other as the display overflow.
  const isBackendOther = (id: string) => id === 'session_other' || id === 'model_other'
  const top = [...totals.entries()]
    .filter(([id, total]) => total > 0 && !isBackendOther(id))
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_N)
    .map(([id]) => id)
  const topSet = new Set(top)
  const hasOther = [...totals.entries()].some(([id, total]) => total > 0 && !topSet.has(id))
  const metadataById = new Map(metadata.map(item => [item.id, item.label]))
  const series = top.map(key => ({ key, label: metadataById.get(key) ?? key }))
  if (hasOther) series.push({ key: 'display_other', label: 'Other' })

  const billing = breakdown === 'sessions' && unit === 'cost' && timeline.sessionSeries.length > 0
    ? timeline.points.map(nonSessionCost)
    : []
  const hasBilling = billing.some(value => value !== 0)
  if (hasBilling) series.push({ key: 'non_session_cost', label: 'Non-session costs & credits' })

  const rowData = timeline.points.map((point, index) => {
    const row: Record<string, number | string> = { period: point.timestamp }
    for (const { key } of series) row[key] = 0
    if (hasBilling) row.non_session_cost = billing[index]
    for (const value of point[breakdown]) {
      const key = topSet.has(value.seriesId) ? value.seriesId : 'display_other'
      if (!(key in row)) continue
      row[key] = (row[key] as number) + value[unit]
    }
    return row
  })
  // Trim only leading zero-filled buckets. Checking values avoids timezone
  // skew and preserves idle buckets after the first charge or credit.
  const firstValueIdx = rowData.findIndex(row =>
    series.some(item => hasValue(Number(row[item.key] ?? 0), unit === 'cost')),
  )
  const rows = firstValueIdx > 0 ? rowData.slice(firstValueIdx) : firstValueIdx === 0 ? rowData : []
  return { rows, series }
}
