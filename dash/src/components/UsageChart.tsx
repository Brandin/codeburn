import { useMemo, useState } from 'react'
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'

import type { DailyEntry, DeviceUsage, GranularHistory } from '@/lib/api'
import { buildGranularChart, chartTooltip, TOP_N, type Breakdown, type Unit } from '@/lib/usage-chart'
import { CHART_COLORS, cn, compactUsd, fmtTokens, label, usd } from '@/lib/utils'

export type { Unit } from '@/lib/usage-chart'

const MONTHS = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
function fmtDay(d: string): string {
  const [, m, day] = String(d).split('-')
  return m && day ? `${Number(day)} ${MONTHS[Number(m)]}` : d
}

type Series = { key: string; label: string; color: string }

function makeTooltip(
  labels: Record<string, string>,
  fmt: (n: number) => string,
  formatPeriod = fmtDay,
  includeCredits = false,
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return function ChartTooltip({ active, payload, label: lbl }: any) {
    if (!active || !payload?.length) return null
    const { visibleItems, total } = chartTooltip(payload, includeCredits)
    if (!visibleItems.length) return null
    return (
      <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-xl ring-1 ring-border">
        <div className="mb-1.5 font-medium text-foreground">{formatPeriod(String(lbl))}</div>
        <div className="flex flex-col gap-1">
          {visibleItems.map(p => (
            <div key={p.dataKey} className="flex items-center gap-2">
              <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: p.color }} />
              <span
                className="flex-1 truncate text-tertiary-foreground"
                title={labels[String(p.dataKey)] ?? String(p.dataKey)}
              >
                {labels[String(p.dataKey)] ?? String(p.dataKey)}
              </span>
              <span className="tabular-nums text-muted-foreground">{fmt(p.value)}</span>
            </div>
          ))}
          <div className="mt-1 flex items-center justify-between border-t border-border pt-1 text-foreground">
            <span>Total</span>
            <span className="font-semibold tabular-nums">{fmt(total)}</span>
          </div>
        </div>
      </div>
    )
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function fmtTimelineTick(value: string, bucketMinutes: number): string {
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return value
  if (bucketMinutes >= 1440) return `${d.getDate()} ${MONTHS[d.getMonth() + 1]}`
  if (bucketMinutes >= 60) return `${d.getDate()} ${MONTHS[d.getMonth() + 1]} ${pad2(d.getHours())}:00`
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function fmtTimelineTooltip(value: string, bucketMinutes: number): string {
  const d = new Date(value)
  if (!Number.isFinite(d.getTime())) return value
  const day = `${d.getDate()} ${MONTHS[d.getMonth() + 1]} ${d.getFullYear()}`
  if (bucketMinutes >= 1440) return day
  return `${day}, ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function bucketLabel(bucketMinutes: number): string {
  if (bucketMinutes >= 1440) return 'Daily buckets'
  if (bucketMinutes >= 60) return 'Hourly buckets'
  return `${bucketMinutes}-minute buckets`
}

function fmtTimelineUsd(value: number | string): string {
  const number = Number(value)
  if (!Number.isFinite(number)) return '$0'
  const sign = number < 0 ? '-' : ''
  const amount = Math.abs(number)
  if (amount >= 100) return compactUsd(number)
  if (amount >= 10) return `${sign}$${amount.toFixed(0)}`
  if (amount >= 1) return `${sign}$${amount.toFixed(1)}`
  if (amount >= 0.01) return `${sign}$${amount.toFixed(2)}`
  if (amount > 0) return `${sign}$${amount.toFixed(3)}`
  return '$0'
}

function GranularLines({
  timeline,
  breakdown,
  unit,
}: {
  timeline: GranularHistory
  breakdown: Breakdown
  unit: Unit
}) {
  const { rows, series, labels } = useMemo(() => {
    const { rows, series } = buildGranularChart(timeline, breakdown, unit)
    const chartSeries = series.map((item, index) => ({
      key: item.key,
      label: breakdown === 'models' ? label(item.label) : item.label,
      color: CHART_COLORS[index % CHART_COLORS.length]!,
    }))
    return {
      rows,
      series: chartSeries,
      labels: Object.fromEntries(chartSeries.map(item => [item.key, item.label])),
    }
  }, [timeline, breakdown, unit])

  if (series.length === 0) {
    return <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-tertiary-foreground">No timestamped usage in this period.</div>
  }

  const fmt = unit === 'tokens' ? fmtTokens : usd
  const axisFmt = (value: number | string) => (unit === 'tokens' ? fmtTokens(Number(value)) : fmtTimelineUsd(value))
  const Tip = makeTooltip(labels, fmt, value => fmtTimelineTooltip(value, timeline.bucketMinutes), unit === 'cost')

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 px-2 pb-1 text-[10px] text-tertiary-foreground">
        {series.map(item => (
          <span key={item.key} className="flex min-w-0 items-center gap-1.5">
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: item.color }} />
            <span className="max-w-40 truncate" title={item.label}>{item.label}</span>
          </span>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -6 }}>
            <CartesianGrid vertical={false} strokeDasharray="2 2" stroke="var(--color-chart-grid-stroke)" />
            <XAxis
              dataKey="period"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              interval="equidistantPreserveStart"
              minTickGap={36}
              tick={{ fontSize: 11, fill: 'var(--color-tertiary-foreground)' }}
              tickFormatter={(value) => fmtTimelineTick(String(value), timeline.bucketMinutes)}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={50}
              tick={{ fontSize: 11, fill: 'var(--color-tertiary-foreground)' }}
              tickFormatter={axisFmt}
            />
            <Tooltip cursor={{ stroke: 'var(--color-chart-grid-stroke)' }} content={<Tip />} />
            {series.map(item => (
              <Line
                key={item.key}
                type="linear"
                dataKey={item.key}
                stroke={item.color}
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 3 }}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  )
}

function StackedBars({
  rows,
  series,
  labels,
  unit,
}: {
  rows: Array<Record<string, number | string>>
  series: Series[]
  labels: Record<string, string>
  unit: Unit
}) {
  const fmt = unit === 'tokens' ? fmtTokens : usd
  const axisFmt = (v: number | string) => (unit === 'tokens' ? fmtTokens(Number(v)) : compactUsd(Number(v)))
  const Tip = makeTooltip(labels, fmt)
  return (
    <div className="relative h-full w-full [&_.recharts-bar-rectangle]:transition-opacity [&_.recharts-bar-rectangle]:duration-75 [&:has(.recharts-bar-rectangle:hover)_.recharts-bar-rectangle:not(:hover)]:opacity-40">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} margin={{ top: 8, right: 8, bottom: 0, left: -6 }} barCategoryGap="16%">
          <CartesianGrid vertical={false} strokeDasharray="2 2" stroke="var(--color-chart-grid-stroke)" />
          <XAxis
            dataKey="period"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            interval="equidistantPreserveStart"
            tick={{ fontSize: 11, fill: 'var(--color-tertiary-foreground)' }}
            tickFormatter={fmtDay}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={50}
            tick={{ fontSize: 11, fill: 'var(--color-tertiary-foreground)' }}
            tickFormatter={axisFmt}
          />
          <Tooltip cursor={{ fill: 'var(--chart-hover-cursor)' }} content={<Tip />} />
          {series.map((s, i) => (
            <Bar
              key={s.key}
              dataKey={s.key}
              stackId="a"
              fill={s.color}
              isAnimationActive={false}
              radius={i === series.length - 1 ? [3, 3, 0, 0] : undefined}
            />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  )
}

// Spend (or tokens) per day, stacked by model (single device).
export function UsageChart({ daily, unit = 'cost' }: { daily: DailyEntry[]; unit?: Unit }) {
  return <LegacyUsageChart daily={daily} unit={unit} />
}

function LegacyUsageChart({ daily, unit = 'cost' }: { daily: DailyEntry[]; unit?: Unit }) {
  const { rows, series, labels } = useMemo(() => {
    const measure = (m: { cost: number; inputTokens: number; outputTokens: number }) =>
      unit === 'tokens' ? m.inputTokens + m.outputTokens : m.cost
    const totals = new Map<string, number>()
    for (const d of daily) for (const m of d.topModels) totals.set(m.name, (totals.get(m.name) ?? 0) + measure(m))
    const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, TOP_N).map(([k]) => k)
    const topSet = new Set(top)
    const hasOther = [...totals.keys()].some((k) => !topSet.has(k))
    const keys = hasOther ? [...top, 'Other'] : top
    const rowData = daily.map((d) => {
      const row: Record<string, number | string> = { period: d.date }
      for (const k of keys) row[k] = 0
      for (const m of d.topModels) {
        const key = topSet.has(m.name) ? m.name : 'Other'
        row[key] = (row[key] as number) + measure(m)
      }
      return row
    })
    const series: Series[] = keys.map((k, i) => ({ key: k, label: label(k), color: CHART_COLORS[i % CHART_COLORS.length]! }))
    const labels = Object.fromEntries(series.map((s) => [s.key, s.label]))
    return { rows: rowData, series, labels }
  }, [daily, unit])

  return <StackedBars rows={rows} series={series} labels={labels} unit={unit} />
}

export function GranularUsageChart({
  daily,
  timeline,
  unit = 'cost',
}: {
  daily: DailyEntry[]
  timeline?: GranularHistory
  unit?: Unit
}) {
  const [selectedBreakdown, setSelectedBreakdown] = useState<Breakdown>('sessions')
  if (!timeline) return <LegacyUsageChart daily={daily} unit={unit} />

  const hasSessions = timeline.sessionSeries.length > 0
  const hasModels = timeline.modelSeries.length > 0
  const breakdown = selectedBreakdown === 'sessions' && !hasSessions && hasModels ? 'models' : selectedBreakdown

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-3 px-2 pb-1">
        <span className="text-[10px] font-medium uppercase tracking-[0.1em] text-tertiary-foreground">
          {bucketLabel(timeline.bucketMinutes)}
        </span>
        <div className="flex rounded-md border border-border bg-interactive-secondary p-0.5">
          {(['sessions', 'models'] as Breakdown[]).map(option => {
            const available = option === 'sessions' ? hasSessions : hasModels
            return (
              <button
                key={option}
                type="button"
                disabled={!available}
                onClick={() => setSelectedBreakdown(option)}
                className={cn(
                  'rounded-[4px] px-2 py-0.5 text-[10px] font-medium capitalize transition-colors',
                  breakdown === option ? 'bg-card text-foreground shadow-sm' : 'text-tertiary-foreground hover:text-foreground',
                  !available && 'cursor-not-allowed opacity-40',
                )}
              >
                {option}
              </button>
            )
          })}
        </div>
      </div>
      <GranularLines timeline={timeline} breakdown={breakdown} unit={unit} />
    </div>
  )
}

// Spend (or tokens) per day, stacked by device (one color per device) for the All view.
export function DeviceUsageChart({ devices, unit = 'cost' }: { devices: DeviceUsage[]; unit?: Unit }) {
  const { rows, series, labels } = useMemo(() => {
    const named = devices.filter((d) => d.payload)
    const dailyOf = (d: DeviceUsage) => d.payload?.history?.daily ?? []
    // Stable key + color per device (by unique id) so a device keeps its color
    // and its bars don't remount when another device drops/returns between
    // polls, and two devices sharing a hostname never collide.
    const keyOf = (d: DeviceUsage) => 'dev_' + d.id.replace(/[^a-zA-Z0-9]/g, '_')
    const colorOf = (id: string) => {
      let h = 0
      for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
      return CHART_COLORS[Math.abs(h) % CHART_COLORS.length]!
    }
    const dates = [...new Set(named.flatMap((d) => dailyOf(d).map((e) => e.date)))].sort((a, b) => a.localeCompare(b))
    const series: Series[] = named.map((d) => ({
      key: keyOf(d),
      label: d.name + (d.local ? ' (this Mac)' : ''),
      color: colorOf(d.id),
    }))
    const rowData = dates.map((date) => {
      const row: Record<string, number | string> = { period: date }
      named.forEach((d) => {
        const e = dailyOf(d).find((x) => x.date === date)
        row[keyOf(d)] = e ? (unit === 'tokens' ? e.inputTokens + e.outputTokens : e.cost) : 0
      })
      return row
    })
    const labels = Object.fromEntries(series.map((s) => [s.key, s.label]))
    return { rows: rowData, series, labels }
  }, [devices, unit])

  return <StackedBars rows={rows} series={series} labels={labels} unit={unit} />
}
