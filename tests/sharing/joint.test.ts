import { describe, expect, it } from 'vitest'

import type { OverviewBlock } from '../../src/overview-block.js'
import { summarizeDeviceUsage, type DeviceUsage } from '../../src/sharing/host.js'
import { daysOf, jointChart, jointHistory } from '../../src/sharing/joint.js'

type Block = Pick<OverviewBlock, 'bucket' | 'buckets' | 'firstDay' | 'unplaced' | 'estimated'> & { from: string; to: string; cells: OverviewBlock['splits']['model']['cells'] }
const blockOf = ({ from, to, cells, ...rest }: Block) => ({ ...rest, total: { from, to }, splits: { model: { rows: [], cells } } }) as unknown as OverviewBlock

const day = (date: string, cost: number, calls = 1, inputTokens = 100) => ({ date, cost, calls, inputTokens, outputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 1 })
const here = (cost: number, daily: ReturnType<typeof day>[] = []): DeviceUsage => ({ id: 'local', name: 'Studio', local: true, payload: { current: { cost }, history: { daily } } })
const other = (cost: number, daily: ReturnType<typeof day>[], over: object = {}): DeviceUsage => ({ id: 'fp', name: 'MacBook', local: false, payload: { current: { cost }, history: { daily } }, ...over })
const hours = Array.from({ length: 24 }, (_, i) => i)
const invoice = 'a'.repeat(64)
/// What each column holds, by computer.
const drawn = (chart: ReturnType<typeof jointChart>) => Object.fromEntries(chart.split.cells.map(([at, row, cost, tokens]) => [`${chart.buckets[at]} ${chart.split.rows[row]!.name}`, [cost, tokens]]))

const week = (cells: Block['cells']) => blockOf({ bucket: 'day', buckets: ['2026-12-19', '2026-12-20', '2026-12-21'], firstDay: '2026-12-20', from: '2026-12-19', to: '2026-12-21', cells })

describe('the chart of all computers', () => {
  it('sums classic chart history with credits, free calls, older peers and an unreachable peer', () => {
    const local = here(5, [day('2026-12-20', 5, 2)])
    const peer = other(-2, [day('2026-12-19', 0), day('2026-12-20', -2, 0, 0)])
    const old = other(1, [])
    old.payload!.history!.daily = [{ date: '2026-12-20', cost: 1 }, { date: 'bad-date', cost: 12 }]
    const offline = other(10, [day('2026-12-20', 10)], { error: 'timeout' })
    expect(jointHistory([local, peer, old, offline])).toEqual([
      { ...day('2026-12-19', 0), topModels: [], savingsUSD: 0 },
      { ...day('2026-12-20', 4, 2), outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 2, topModels: [], savingsUSD: 0 },
    ])
    expect(local.payload!.history!.daily![0]!.cost).toBe(5)
  })

  it('has the days only another computer worked on, and counts a shared day of each', () => {
    const chart = jointChart([here(5, [day('2026-12-20', 5, 2)]), other(7, [day('2026-04-02', 9), day('2026-12-19', 3), day('2026-12-20', 4, 3)])], week([[1, 0, 2, 20], [1, 1, 3, 30]]))
    expect(drawn(chart)).toEqual({ '2026-12-20 Studio': [5, 50], '2026-12-19 MacBook': [3, 116], '2026-12-20 MacBook': [4, 116] })
    expect(chart.split.rows).toEqual([{ name: 'Studio', key: 'local', cost: 5, tokens: 50 }, { name: 'MacBook', key: 'fp', cost: 7, tokens: 232 }])
    expect(chart.total).toEqual({ cost: 12, tokens: 282 })
    expect(chart.unplaced).toBeUndefined()
    // The strip shows every day there is, not only those of the period.
    expect(chart.daily).toEqual([{ date: '2026-04-02', cost: 9, calls: 1 }, { date: '2026-12-19', cost: 3, calls: 1 }, { date: '2026-12-20', cost: 9, calls: 5 }])
    expect(chart.firstDay).toBe('2026-04-02')
  })

  it('counts shared credits once and keeps peer-only days and equal independent costs', () => {
    const first = '2026-12-19', second = '2026-12-20', earlier = '2026-11-01'
    const local = here(5, [day(first, 5), day(earlier, 7)])
    local.payload!.history!.platformCosts = [[first, -2, true, invoice]]
    const peer = other(11, [day(first, 5), day(second, 6), day(earlier, 7)])
    peer.payload!.history!.platformCosts = [[first, -2, true, invoice], [second, 6, true, null]]
    const devices = [peer, local, other(7, [day(first, 7)])]
    // Each computer independently spent $7 on the first day. Only the bill is shared.
    expect(summarizeDeviceUsage(devices).combined.cost).toBe(25)
    expect(jointHistory(devices).map(d => d.cost)).toEqual([14, 19, 6])
    const chart = jointChart(devices, week([[0, 0, 5, 116]]))
    expect(chart.daily.map(d => d.cost)).toEqual([14, 19, 6])
    expect(chart.total.cost).toBe(25)
    expect(chart.unplaced).toBeUndefined()
    expect(peer.payload!.history!.daily!.map(d => d.cost)).toEqual([5, 6, 7])
  })

  it('keeps older peers additive and ignores excluded and unavailable evidence', () => {
    const date = '2026-12-20'
    const excluded = here(2, [day(date, 2)])
    excluded.payload!.current!.providerDetails = [{ id: 'openai-platform', cost: 7, excludedFromTotal: true }]
    excluded.payload!.history!.platformCosts = [[date, 7, true, invoice]]
    const offline = other(7, [day(date, 7)], { error: 'timeout' })
    offline.payload!.history!.platformCosts = [[date, 7, true, invoice]]
    const first = other(10, [day(date, 10)])
    first.payload!.history!.platformCosts = [[date, 7, true, invoice]]
    const old = other(11, [day('2026-12-18', 1), day(date, 11)])
    old.payload!.current!.providerDetails = [{ id: 'openai-platform', cost: 7 }]
    const window = { start: date, end: date }
    const devices = [excluded, offline, first, old]
    expect(summarizeDeviceUsage(devices, window).perDevice.map(row => row.cost)).toEqual([2, 0, 10, 11])
    expect(jointHistory(devices).map(d => d.cost)).toEqual([1, 23])
  })

  it('keeps a peer bill when another device knows the date only outside its selected period', () => {
    const date = '2026-12-20'
    const local = here(0, [day(date, 7)])
    local.payload!.history!.platformCosts = [[date, 7, false, invoice]]
    const peer = other(10, [day(date, 10)])
    peer.payload!.history!.platformCosts = [[date, 7, true, invoice]]
    expect(summarizeDeviceUsage([local, peer]).combined.cost).toBe(10)
    expect(jointHistory([local, peer])).toMatchObject([{ cost: 10 }])
  })

  it('preserves multiple matching invoices on one device, including a peer with more invoices', () => {
    const date = '2026-12-20'
    const local = here(7, [day(date, 7)])
    const peer = other(14, [day(date, 14)])
    local.payload!.history!.platformCosts = [[date, 7, true, invoice]]
    peer.payload!.history!.platformCosts = [[date, 7, true, invoice], [date, 7, true, invoice]]
    expect(jointHistory([local, peer])).toMatchObject([{ cost: 14 }])
    expect(summarizeDeviceUsage([local, peer]).perDevice.map(row => row.cost)).toEqual([7, 7])
  })

  it('starts a long period with the first day of any computer', () => {
    // A new computer with two days of its own in the last six months.
    const block = blockOf({ bucket: 'day', buckets: ['2026-12-20', '2026-12-21'], firstDay: '2026-12-20', from: '2026-06-01', to: '2026-12-21', cells: [[0, 0, 5, 50]] })
    const chart = jointChart([here(5), other(9, [day('2026-05-30', 100), day('2026-07-01', 9)])], block)
    expect([chart.bucket, chart.buckets[0], chart.buckets.at(-1)]).toEqual(['week', '2026-06-29', '2026-12-21'])
    expect(drawn(chart)).toEqual({ '2026-12-14 Studio': [5, 50], '2026-06-29 MacBook': [9, 116] })
  })

  it('draws a long period by the week when this computer was first used today', () => {
    // Alone it has one day, so its own chart has hours.
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-21', from: '2026-06-01', to: '2026-12-21', unplaced: { cost: 2, tokens: 5 }, estimated: [[9, 1], [10, 1]], cells: [[9, 0, 4, 40], [10, 0, 1, 10]] })
    const chart = jointChart([here(7), other(12, [day('2026-07-06', 9), day('2026-10-05', 3)])], block)
    expect([chart.bucket, chart.buckets[0], chart.buckets.at(-1)]).toEqual(['week', '2026-07-06', '2026-12-21'])
    expect(drawn(chart)).toEqual({ '2026-12-21 Studio': [7, 55], '2026-07-06 MacBook': [9, 116], '2026-10-05 MacBook': [3, 116] })
    expect(chart.unplaced).toBeUndefined()
    expect(chart.estimated).toEqual([[chart.buckets.indexOf('2026-12-21'), 2]])
  })

  it('keeps the columns of this computer when no other one is older', () => {
    const block = blockOf({ bucket: 'week', buckets: ['2026-06-01', '2026-06-08'], firstDay: '2026-06-03', from: '2025-06-01', to: '2026-08-12', cells: [[0, 0, 5, 50], [1, 0, 1, 10]] })
    const chart = jointChart([here(6), other(1, [day('2026-06-09', 1)])], block)
    expect([chart.bucket, chart.buckets[0], chart.buckets.length]).toEqual(['week', '2026-06-01', 11])
    expect(drawn(chart)).toEqual({ '2026-06-01 Studio': [5, 50], '2026-06-08 Studio': [1, 10], '2026-06-08 MacBook': [1, 116] })
  })

  it('draws a single day by the hour, and says what has no hour', () => {
    const at = (hour: number, minute: number) => new Date(2026, 11, 21, hour, minute).toISOString()
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-20', from: '2026-12-21', to: '2026-12-21', unplaced: { cost: 1, tokens: 5 }, cells: [[9, 0, 4, 40]] })
    const peer = other(10, [day('2026-12-21', 10)])
    peer.payload!.history!.timeline = { points: [{ timestamp: at(9, 0), cost: 2 }, { timestamp: at(9, 45), cost: 3 }, { timestamp: at(14, 15), cost: 1 }] }
    const chart = jointChart([here(5), peer], block)
    expect(drawn(chart)).toEqual({ '9 Studio': [4, 40], '9 MacBook': [5, 0], '14 MacBook': [1, 0] })
    expect(chart.unplaced).toEqual({ cost: 5, tokens: 0 })
    // Nobody knows the tokens of an hour elsewhere, so no row claims to.
    expect(chart.split.rows.every(row => row.tokens === undefined)).toBe(true)
  })

  it('draws no hour of another day, and no more than the total beside it', () => {
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-21', from: '2026-12-21', to: '2026-12-21', cells: [] })
    const peer = (cost: number) => other(cost, [], { payload: { current: { cost }, history: { timeline: { points: [[20, 23, 3], [21, 1, 6], [21, 2, 2]].map(([date, hour, cost]) => ({ timestamp: new Date(2026, 11, date!, hour!).toISOString(), cost: cost! })) } } } })
    expect(drawn(jointChart([here(0), peer(4)], block))).toEqual({ '1 MacBook': [3, 0], '2 MacBook': [1, 0] })
    // Where it is another day already, the rest of its day is not in this one.
    expect(jointChart([here(0), peer(11)], block)).toMatchObject({ unplaced: { cost: 3, tokens: 0 } })
  })

  it('draws no hour a computer did not send', () => {
    // Both were first used today, so a long period is one day. Over a long period the other one sends days, at midnight.
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: '2026-12-21', from: '2026-06-01', to: '2026-12-21', cells: [[9, 0, 5, 50]] })
    const peer = other(10, [day('2026-12-21', 10)])
    peer.payload!.history!.timeline = { points: [{ timestamp: new Date(2026, 11, 21).toISOString(), cost: 10 }] }
    const chart = jointChart([here(5), peer], block)
    expect(drawn(chart)).toEqual({ '9 Studio': [5, 50] })
    expect(chart.unplaced).toEqual({ cost: 10, tokens: 0 })
  })

  it('keeps credits with no tokens, including a zero net total and a negative remainder', () => {
    const peer = other(3, [])
    peer.payload!.history!.daily = [{ date: '2026-12-19', cost: 5 }, { date: '2026-12-20', cost: -2 }]
    const chart = jointChart([here(0), peer], week([]))
    expect(chart.total.cost).toBe(3)
    expect(chart.split.cells).toEqual([[0, 1, 5, 0], [1, 1, -2, 0]])
    expect(chart.unplaced).toBeUndefined()
    peer.payload!.current!.cost = 0
    peer.payload!.history!.daily![1]!.cost = -5
    const cancelled = jointChart([here(0), peer], week([]))
    expect(cancelled.split.cells).toEqual([[0, 1, 5, 0], [1, 1, -5, 0]])
    expect(cancelled.unplaced).toBeUndefined()
    expect(jointChart([here(0), other(-2, [])], week([])).unplaced).toEqual({ cost: -2, tokens: 0 })
  })

  it('never flips the sign of a peer column or scales away a mixed credit', () => {
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: null, from: '2026-12-21', to: '2026-12-21', cells: [[9, 0, -2, 0]], unplaced: { cost: -1 } })
    const point = (hour: number, cost: number) => ({ timestamp: new Date(2026, 11, 21, hour).toISOString(), cost })
    const peer = other(-1, [])
    peer.payload!.history!.timeline = { points: [point(8, 5), point(10, -2)] }
    const chart = jointChart([here(-3), peer], block)
    expect(chart.split.cells).toEqual([[9, 0, -2, 0], [8, 1, 5, 0], [10, 1, -2, 0]])
    expect(chart.unplaced).toEqual({ cost: -5, tokens: 0 })
    expect(chart.total.cost).toBe(-4)
    peer.payload!.current!.cost = 0
    expect(jointChart([here(-3), peer], block).unplaced?.cost).toBe(-4)
  })

  it('draws no more in days than the total beside them', () => {
    expect(drawn(jointChart([here(0), other(5, [day('2026-12-20', 6), day('2026-12-21', 2)])], week([])))).toEqual({ '2026-12-20 MacBook': [3.75, 116], '2026-12-21 MacBook': [1.25, 116] })
  })

  it('marks what can be an estimate in every column', () => {
    const peer = other(10, [day('2026-12-20', 8), day('2026-12-21', 2)])
    peer.payload!.current!.estimatedCostUSD = 5
    expect(jointChart([here(5), peer], { ...week([[1, 0, 5, 50]]), estimated: [[1, 1]] }).estimated).toEqual([[1, 5], [2, 1]])
    expect(jointChart([here(5), other(10, [day('2026-12-20', 10)])], week([[1, 0, 5, 50]])).estimated).toBeUndefined()
  })

  it('keeps dated estimates separate from other estimated spending and unreported days', () => {
    const [a, b, c] = ['2026-12-19', '2026-12-20', '2026-12-21'] as const
    const peer = other(10, [day(a, 10), day(b, -13), day(c, 13)])
    peer.payload!.current!.estimatedCostUSD = 13
    peer.payload!.history!.platformCosts = [[a, 10, true, null, 10], [b, -13, true, null], [c, 7, true, null]]
    const original = JSON.stringify(peer)
    // The last day includes $7 billed and $6 of other use, $3 of it estimated.
    expect.soft(jointChart([here(0), peer], week([])).estimated).toEqual([[0, 10], [2, 3]])
    expect(JSON.stringify(peer)).toBe(original)
    peer.payload!.history!.daily = [day(b, -13), day(c, 13)]
    const partial = jointChart([here(0), peer], week([]))
    expect.soft(partial.estimated).toEqual([[2, 3]])
    expect(partial.split.rows[1]!.estimated).toBe(13)
    expect(partial.unplaced?.cost).toBe(10)
    peer.payload!.history!.daily = [day(a, 10), day(c, 13)]
    const missingCredit = jointChart([here(0), peer], week([]))
    expect(missingCredit.estimated).toEqual([[0, 10], [2, 3]])
    expect(missingCredit.unplaced?.cost).toBe(-13)
  })

  it.each([-9, -10, -11])('keeps the estimate with a %i USD adjustment, including from older peers', credit => {
    const a = '2026-12-19', b = '2026-12-20'
    const peer = other(10 + credit, [day(a, 10), day(b, credit)])
    peer.payload!.current!.estimatedCostUSD = 10
    expect.soft(jointChart([here(0), peer], week([])).estimated).toEqual([[0, 10]])
    peer.payload!.history!.platformCosts = [[a, 10, true, invoice, 10], [b, credit, true, null]]
    expect(jointChart([here(0), peer], week([])).estimated).toEqual([[0, 10]])
  })

  it('does not assign daily estimates to a peer session with a known hour', () => {
    const date = '2026-12-21'
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: date, from: date, to: date, cells: [] })
    const peer = other(13, [day(date, 13)])
    peer.payload!.history!.platformCosts = [[date, 10, true, null, 10]]
    peer.payload!.history!.timeline = { points: [{ timestamp: new Date(2026, 11, 21, 8).toISOString(), cost: 3 }] }
    peer.payload!.current!.estimatedCostUSD = 10
    const chart = jointChart([here(0), peer], block)
    expect(chart.unplaced?.cost).toBe(10)
    expect(chart.split.cells).toEqual([[8, 1, 3, 0]])
    expect.soft(chart.estimated).toBeUndefined()
    peer.payload!.current!.estimatedCostUSD = 11
    expect(jointChart([here(0), peer], block).estimated).toEqual([[8, 1]])
  })

  it('reprices the timed portion of an older peer estimate once, reserving any daily estimate', () => {
    const date = '2026-12-21'
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: date, from: date, to: date, cells: [] })
    const peer = other(2, [day(date, 2)])
    // The bill has a $10 estimate and an $11 credit. Only $3 of the $6
    // live sessions is estimated. The stored day values the sessions at $3.
    peer.payload!.history!.platformCosts = [[date, -1, true, null, 10]]
    peer.payload!.current!.estimatedCostUSD = 13
    peer.payload!.history!.timeline = { points: [4, 2].map((cost, i) => ({ timestamp: new Date(2026, 11, 21, 8 + i).toISOString(), cost })) }
    const devices = [here(0), peer]
    const chart = jointChart(devices, block)
    expect(chart.split.cells).toEqual([[8, 1, 2, 0], [9, 1, 1, 0]])
    expect(chart.unplaced?.cost).toBe(-1)
    expect.soft(chart.estimated).toEqual([[8, 1], [9, 0.5]])
    expect.soft(chart.split.rows[1]!.estimated).toBe(11.5)
    expect.soft(summarizeDeviceUsage(devices).perDevice[1]!.estimatedCostUSD).toBe(11.5)
    expect.soft(jointChart(devices, week([])).estimated).toEqual([[2, 11.5]])
    expect(peer.payload!.current!.estimatedCostUSD).toBe(13)
  })

  it('uses the estimated hours of each day without shifting estimates onto other activity', () => {
    const a = '2026-12-19', b = '2026-12-20'
    const peer = other(8, [day(a, 1), day(b, 7)])
    peer.payload!.history!.platformCosts = [[a, -2, true, null]]
    peer.payload!.current!.estimatedCostUSD = 7
    const points = [
      { timestamp: new Date(2026, 11, 19, 8).toISOString(), cost: 4, sessionEstimate: 4 },
      { timestamp: new Date(2026, 11, 19, 9).toISOString(), cost: 2 },
      { timestamp: new Date(2026, 11, 20, 9).toISOString(), cost: 7, sessionEstimate: 3 },
    ]
    peer.payload!.history!.timeline = { points }
    const devices = [here(0), peer]
    expect.soft(jointChart(devices, week([])).estimated).toEqual([[0, 2], [1, 3]])
    expect.soft(summarizeDeviceUsage(devices).perDevice[1]!.estimatedCostUSD).toBe(5)
    peer.payload!.history!.daily = [day(a, 1)]
    const partial = jointChart(devices, week([]))
    expect(partial.unplaced?.cost).toBe(7)
    expect.soft(partial.estimated).toEqual([[0, 2]])
    expect.soft(partial.split.rows[1]!.estimated).toBe(5)
    peer.payload!.current = { cost: 1, estimatedCostUSD: 4 }
    peer.payload!.history!.timeline = { points: points.slice(0, 2) }
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: a, from: a, to: a, cells: [] })
    expect(jointChart(devices, block).estimated).toEqual([[8, 2]])
  })

  it('respects a lower period total even if both the timeline and daily amount are stale', () => {
    const date = '2026-12-21'
    const peer = other(3, [day(date, 6)])
    peer.payload!.current!.estimatedCostUSD = 4
    const points = [0, 15].map(minute => ({ timestamp: new Date(2026, 11, 21, 8, minute).toISOString(), cost: 3, sessionEstimate: 2 }))
    peer.payload!.history!.timeline = { points }
    const block = blockOf({ bucket: 'hour', buckets: hours, firstDay: date, from: date, to: date, cells: [] })
    const chart = jointChart([peer], block)
    expect(chart.split.cells).toEqual([[8, 0, 3, 0]])
    expect.soft(chart.estimated).toEqual([[8, 2]])
    expect.soft(chart.split.rows[0]!.estimated).toBe(2)
    expect(jointChart([peer], week([])).estimated).toEqual([[2, 2]])
  })

  it('takes nothing for granted that another version sends', () => {
    const odd = [null, { date: '2026-04', cost: 1, calls: 1 }, { date: '2026-11-99', cost: 1, calls: 1 }, { cost: 1, calls: 1 }, { date: '2026-12-20', cost: 1, calls: 2, topModels: null }, { date: '2026-12-21', calls: 3, topModels: [null, { calls: 1 }, { name: 'Opus 5.5', calls: 2 }, { name: 'Haiku 5.5', calls: 0 }] }]
    expect(daysOf(other(1, odd as unknown as ReturnType<typeof day>[]))).toEqual([
      { date: '2026-12-20', cost: 1, calls: 2, tokens: 0, topModels: [] },
      { date: '2026-12-21', cost: 0, calls: 3, tokens: 0, topModels: [{ name: 'Opus 5.5', calls: 2 }] },
    ])
    // It knows its tokens, but not of which day they are.
    const old = other(1, [{ date: '2026-12-20', cost: 1, calls: 2 }] as unknown as ReturnType<typeof day>[])
    old.payload!.current!.inputTokens = 5000
    expect(jointChart([here(5), old], week([[1, 0, 5, 50]])).unplaced).toEqual({ cost: 0, tokens: 5000 })
  })

  it('leaves out a computer that did not answer, and names what an old one did not send', () => {
    const silent: DeviceUsage = { id: 'x', name: 'Off', local: false, error: 'timeout' }
    const chart = jointChart([here(5), silent, other(50, [day('2026-12-21', 20)])], week([[1, 0, 5, 50]]))
    expect(chart.split.rows.map(row => row.name)).toEqual(['Studio', 'MacBook'])
    expect(chart.unplaced).toEqual({ cost: 30, tokens: 0 })
    expect(jointChart([here(5), { id: 'y', name: 'Old', local: false, payload: {} }], week([[1, 0, 5, 50]])).daily).toEqual([])
  })
})
