import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { periodInfoFromQuery } from '../../src/cli-date.js'
import { loadPricing } from '../../src/models.js'
import { clearSessionCache } from '../../src/parser.js'
import { clearLoadCacheMemo } from '../../src/session-cache.js'
import { summarizeDeviceUsage } from '../../src/sharing/host.js'
import { jointChart } from '../../src/sharing/joint.js'
import { sanitizeForSharing } from '../../src/sharing/sanitize.js'
import { buildMenubarPayloadForRange } from '../../src/usage-aggregator.js'

let root: string
beforeAll(async () => { await loadPricing() })
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-28T12:00:00Z'))
  root = await mkdtemp(join(tmpdir(), 'codeburn-paired-dates-'))
  await mkdir(join(root, 'peer', 'sessions'), { recursive: true })
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(root, { recursive: true, force: true })
})

function session(id: string, timestamp: string, tokens: number, metered?: number) {
  return writeFile(join(root, 'peer', 'sessions', id + '.json'), JSON.stringify({
    schema_version: 1, messages: [],
    metadata: { id, created_at: timestamp, updated_at: timestamp, message_count: 0,
      total_tokens: tokens, model: 'gpt-4.1', model_provider: 'openai', workspace: join(root, 'project'), mode: 'agent',
      cost: metered === undefined ? undefined : { session_cost_usd: metered } },
  }))
}

function report(zone: string, side: 'peer' | 'host', from: string, to: string) {
  process.env.TZ = zone
  process.env.CODEWHALE_HOME = join(root, side)
  process.env.CODEBURN_CACHE_DIR = join(root, side, 'cache')
  clearSessionCache()
  clearLoadCacheMemo()
  const period = periodInfoFromQuery({ from, to }, 'month')
  return buildMenubarPayloadForRange(period, { provider: 'all', optimize: false, overview: side === 'host' })
}

async function paired(sender: string, receiver: string, from: string, to: string) {
  const wire = JSON.stringify(sanitizeForSharing(await report(sender, 'peer', from, to)))
  const local = await report(receiver, 'host', from, to)
  const remote = sanitizeForSharing(JSON.parse(wire))
  const devices = [
    { id: 'a', name: 'A', local: true, payload: local },
    { id: 'b', name: 'B', local: false, payload: remote },
  ]
  return { chart: jointChart(devices, local.overview!), peer: summarizeDeviceUsage(devices).perDevice[1]!, remote }
}

it.each([
  ['UTC', 'America/Los_Angeles'],
  ['Asia/Kathmandu', 'UTC'],
  ['UTC', 'UTC'],
])('keeps the dates of the shared estimates from %s in %s', async (sender, receiver) => {
  await session('first', '2026-12-16T12:00:00Z', 1_500_000)
  await session('second', '2026-12-17T12:00:00Z', 3_000_000)
  const { chart, peer, remote } = await paired(sender, receiver, '2026-12-01', '2026-12-21')
  expect(chart.total.cost).toBe(9)
  expect.soft(peer.estimatedCostUSD).toBe(9)
  expect.soft(chart.split.rows[1]?.estimated).toBe(9)
  expect.soft(chart.estimated?.map(([at, cost]) => [chart.buckets[at], cost])).toEqual([['2026-12-16', 3], ['2026-12-17', 6]])
  expect(remote.current).toMatchObject({ cost: 9, estimatedCostUSD: 9 })
})

it('reprices the whole sender day but plots only the hours on the receiving day', async () => {
  const date = '2026-12-16'
  // Both charges are on the 16th in Kathmandu. The metered charge is on the 15th in UTC.
  await session('metered', '2026-12-15T19:30:00Z', 100, 2)
  await session('estimate', '2026-12-16T07:30:00Z', 500_000)
  expect((await report('Asia/Kathmandu', 'peer', date, date)).current.cost).toBe(3)
  // The live $6 now has $4 estimated. The cached $3 day halves that estimate.
  await session('estimate', '2026-12-16T07:30:00Z', 2_000_000)
  const { chart, peer, remote } = await paired('Asia/Kathmandu', 'UTC', date, date)
  expect(remote.current).toMatchObject({ cost: 3, estimatedCostUSD: 4 })
  expect(peer.estimatedCostUSD).toBe(2)
  expect(chart.split.cells).toEqual([[7, 1, 3, 0]])
  expect(chart.estimated).toEqual([[7, 2]])
})
