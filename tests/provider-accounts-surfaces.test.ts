import { PassThrough } from 'node:stream'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import React from 'react'
import { render } from 'ink'
import stripAnsi from 'strip-ansi'
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest'

import { filterProjectsByBillingRoute } from '../src/billing-filter.js'
import { InteractiveDashboard, selectDashboardHistoryIndex } from '../src/dashboard.js'
import { aggregateProjectsIntoDays } from '../src/day-aggregator.js'
import type { DailyCache } from '../src/daily-cache.js'
import { exportCsv, exportJson } from '../src/export.js'
import { buildMenubarPayload, type PeriodData, type ProviderCost } from '../src/menubar-json.js'
import { renderOverview } from '../src/overview.js'
import { registerProviderAccountResolver, resetProviderAccountResolvers, type ProviderAccount, type ProviderAccountRow } from '../src/provider-accounts.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'
import { buildOtlpPayload } from '../src/sync/otlp.js'
import { buildDurableOverviewFromNormalizedIndex, providerAccountsForPeriod } from '../src/usage-aggregator.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

// Fixture ids only: every value here is made up.
const PERSONAL = 'acct-fixture-personal-0001'
const BUSINESS = 'acct-fixture-business-0002'

function fakeCodex(key: string): ProviderAccount {
  if (key === PERSONAL) return { id: 'personal', label: 'Personal', plan: 'plus', primary: true }
  if (key === BUSINESS || key === 'plan:team') return { id: 'business', label: 'Business', plan: 'team' }
  return { id: 'other', label: 'Other' }
}

function daysAgoIso(n: number, hour = 12): string {
  const d = new Date()
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - n, hour).toISOString()
}

function call(timestamp: string, costUSD: number, provider: string, account?: string, extra: Partial<ParsedApiCall> = {}): ParsedApiCall {
  return {
    provider,
    model: provider === 'claude' ? 'claude-sonnet-4-5' : 'gpt-5.5',
    usage: {
      inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 30,
      cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
    },
    costUSD,
    tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false,
    speed: 'standard', timestamp, bashCommands: [],
    deduplicationKey: `dk-${timestamp}-${costUSD}-${account ?? 'none'}`,
    ...(account ? { account } : {}),
    ...extra,
  }
}

function session(id: string, calls: ParsedApiCall[], project = 'app'): SessionSummary {
  return {
    sessionId: id, project, firstTimestamp: calls[0]!.timestamp, lastTimestamp: calls.at(-1)!.timestamp,
    totalCostUSD: calls.reduce((s, c) => s + c.costUSD, 0), totalSavingsUSD: 0,
    totalInputTokens: calls.reduce((s, c) => s + c.usage.inputTokens, 0),
    totalOutputTokens: calls.reduce((s, c) => s + c.usage.outputTokens, 0),
    totalCacheReadTokens: calls.reduce((s, c) => s + c.usage.cacheReadInputTokens, 0),
    totalCacheWriteTokens: 0,
    apiCalls: calls.length,
    turns: calls.map(c => ({ userMessage: 'go', timestamp: c.timestamp, sessionId: id, category: 'coding' as const, retries: 0, hasEdits: false, assistantCalls: [c] })),
    modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
    categoryBreakdown: {} as never, skillBreakdown: {}, subagentBreakdown: {},
  }
}

function project(name: string, sessions: SessionSummary[]): ProjectSummary {
  return {
    project: name, projectPath: `/work/${name}`, sessions,
    totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0),
    totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0),
    totalSavingsUSD: 0,
  } as ProjectSummary
}

/// Codex used from both logins over two days, beside an unsplit Claude session.
function corpus(): ProjectSummary[] {
  return [project('app', [
    session('codex-p', [call(daysAgoIso(3, 9), 3, 'codex', PERSONAL), call(daysAgoIso(3, 10), 1, 'codex', PERSONAL, { isEstimated: true })]),
    session('codex-b', [call(daysAgoIso(2, 9), 2, 'codex', BUSINESS), call(daysAgoIso(2, 10), 0.5, 'codex', 'plan:team')]),
    session('claude', [call(daysAgoIso(2, 11), 7, 'claude')]),
  ])]
}

function emptyPeriod(label: string): PeriodData {
  return { label, cost: 0, calls: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, categories: [], models: [] }
}

const ACCOUNT_ROWS: ProviderAccountRow[] = [
  { id: 'personal', label: 'Personal', plan: 'plus', cost: 4, calls: 2, inputTokens: 200, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 0, sessions: 1 },
  { id: 'acme', label: 'Acme Client', cost: 2.5, calls: 2, inputTokens: 200, outputTokens: 40, cacheReadTokens: 60, cacheWriteTokens: 0, sessions: 1 },
]

let tmp: string

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'codeburn-account-surfaces-'))
  resetProviderAccountResolvers()
  registerProviderAccountResolver('codex', fakeCodex)
})

afterEach(async () => {
  resetProviderAccountResolvers()
  await rm(tmp, { recursive: true, force: true })
})

describe('providerAccountsForPeriod', () => {
  it('builds rows from the day slices with live sessions and estimated cost', () => {
    const projects = corpus()
    const rows = providerAccountsForPeriod(aggregateProjectsIntoDays(projects), projects, [])
    expect(Object.keys(rows ?? {})).toEqual(['codex'])
    expect(rows!['codex']!.map(r => [r.id, r.cost, r.calls, r.sessions, r.estimatedCostUSD])).toEqual([
      ['personal', 4, 2, 1, 1],
      ['business', 2.5, 2, 1, undefined],
    ])
  })

  it('keeps the split under a project filter only on days the filter keeps whole', () => {
    // Day 5: codex only in `app`, so the filter keeps the whole slice. Day 4:
    // codex also ran in `lib`, and the split cannot say which project it was.
    const projects = [
      project('app', [
        session('d5', [call(daysAgoIso(5, 9), 2, 'codex', PERSONAL), call(daysAgoIso(5, 10), 1, 'codex', BUSINESS)]),
        session('d4', [call(daysAgoIso(4, 9), 4, 'codex', PERSONAL)]),
      ]),
      project('lib', [session('d4-lib', [call(daysAgoIso(4, 10), 8, 'codex', BUSINESS)], 'lib')]),
    ]
    const cache: DailyCache = { version: 1, savingsConfigHash: '', lastComputedDate: null, days: aggregateProjectsIntoDays(projects), complete: true }
    const overview = buildDurableOverviewFromNormalizedIndex(
      { range: { start: new Date(daysAgoIso(10, 0)), end: new Date() }, label: '10 days' },
      [], cache, { provider: 'all', project: ['app'] },
    )
    expect(overview.cost).toBe(7)
    expect(overview.providerAccounts?.['codex']?.map(r => [r.id, r.cost])).toEqual([
      ['personal', 2], ['business', 1], ['unattributed', 4],
    ])
  })
})

describe('menubar payload accounts', () => {
  it('passes provider account rows through providerDetails, and only where present', () => {
    const providers: ProviderCost[] = [
      { name: 'codex', displayName: 'Codex', cost: 6.5, calls: 4, hasUsage: true, accounts: ACCOUNT_ROWS },
      { name: 'claude', displayName: 'Claude', cost: 7, calls: 1, hasUsage: true },
    ]
    const payload = buildMenubarPayload(emptyPeriod('Week'), providers, null)
    const [codex, claude] = payload.current.providerDetails
    expect(codex!.accounts).toEqual(ACCOUNT_ROWS)
    expect('accounts' in claude!).toBe(false)
    // The legacy map and the telemetry snapshot never see the split.
    expect(payload.current.providers).toEqual({ codex: 6.5, claude: 7 })
    expect(JSON.stringify(payload.telemetrySnapshot)).not.toContain('Acme')
    expect(JSON.stringify(payload.telemetrySnapshot)).not.toContain('Personal')
  })

  it('strips account rows before a payload is shared', () => {
    const payload = buildMenubarPayload(emptyPeriod('Week'), [
      { name: 'codex', displayName: 'Codex', cost: 6.5, calls: 4, hasUsage: true, accounts: ACCOUNT_ROWS },
    ], null)
    const shared = sanitizeForSharing(payload)
    expect(shared.current.providerDetails).toEqual([{ id: 'codex', label: 'Codex', cost: 6.5, calls: 4, hasUsage: true }])
    expect(JSON.stringify(shared)).not.toContain('Acme')
    // The local payload is untouched.
    expect(payload.current.providerDetails[0]!.accounts).toHaveLength(2)
  })
})

describe('sync payloads', () => {
  it('never put a raw account key on an OTLP span', () => {
    const payload = buildOtlpPayload([{ call: call(daysAgoIso(1), 1, 'codex', PERSONAL), sessionId: 's-1' }])
    expect(JSON.stringify(payload)).not.toContain(PERSONAL)
  })
})

describe('export account column', () => {
  it('labels each record with its account and leaves it empty when there is none', async () => {
    const target = await exportJson([{ label: '30 Days', projects: corpus() }], join(tmp, 'out.json'))
    const data = JSON.parse(await readFile(target, 'utf-8')) as { records: Array<{ provider: string; account?: string; cost: number }> }
    expect(data.records.map(r => [r.provider, r.account ?? null]).sort()).toEqual([
      ['claude', null], ['codex', 'Business'], ['codex', 'Business'], ['codex', 'Personal'], ['codex', 'Personal'],
    ])
    const raw = await readFile(target, 'utf-8')
    expect(raw).not.toContain(PERSONAL)
    expect(raw).not.toContain('plan:team')
  })

  it('writes the column on every records.csv row', async () => {
    const folder = await exportCsv([{ label: '30 Days', projects: corpus() }], join(tmp, 'csv'))
    const [header, ...rows] = (await readFile(join(folder, 'records.csv'), 'utf-8')).trimEnd().split('\n')
    const columns = header!.split(',')
    const at = columns.indexOf('account')
    expect(columns[at - 1]).toBe('provider')
    const cells = rows.map(r => r.split(','))
    expect(cells.map(c => `${c[at - 1]}:${c[at]}`).sort()).toEqual(['claude:', 'codex:Business', 'codex:Business', 'codex:Personal', 'codex:Personal'])
  })
})

describe('--account filter', () => {
  const callsOf = (projects: ProjectSummary[]) => projects.flatMap(p => p.sessions.flatMap(s => s.turns.flatMap(t => t.assistantCalls)))

  it('keeps the calls billed to the account named by id or label, any case', () => {
    expect(callsOf(filterProjectsByBillingRoute(corpus(), { account: 'business' })).map(c => c.costUSD).sort()).toEqual([0.5, 2])
    expect(callsOf(filterProjectsByBillingRoute(corpus(), { account: 'PERSONAL' })).map(c => c.costUSD).sort()).toEqual([1, 3])
    // Calls that name no account are Unattributed, whatever the provider.
    expect(callsOf(filterProjectsByBillingRoute(corpus(), { account: 'Unattributed' })).map(c => c.provider)).toEqual(['claude'])
    expect(filterProjectsByBillingRoute(corpus(), { account: 'nobody' })).toEqual([])
  })

  it('composes with --billing and rebuilds the totals from what it keeps', () => {
    const [kept] = filterProjectsByBillingRoute(corpus(), { account: 'business' })
    expect(kept!.totalCostUSD).toBe(2.5)
    expect(kept!.sessions.map(s => s.sessionId)).toEqual(['codex-b'])
  })
})

describe('overview By tool', () => {
  it('lists each account under the tool it ran on, summing to it', () => {
    const text = renderOverview(corpus(), { label: 'Week', color: false })
    const lines = text.split('\n')
    const codex = lines.findIndex(line => /│\s+codex\s+│/.test(line))
    expect(codex).toBeGreaterThan(-1)
    expect(lines[codex]).toContain('$6.50')
    expect(lines[codex + 1]).toMatch(/│\s+Personal\s+│\s+\$4\.00\s+│/)
    expect(lines[codex + 2]).toMatch(/│\s+Business\s+│\s+\$2\.50\s+│/)
    // Claude names no account and gets no sub-rows.
    const claude = lines.findIndex(line => /│\s+claude\s+│/.test(line))
    expect(lines[claude + 1]).not.toMatch(/Personal|Business|Unattributed/)
  })
})

describe('TUI dashboard', () => {
  it('projects account rows into the history index overview', () => {
    const durable = selectDashboardHistoryIndex({
      provider: 'all', normalizedProjects: corpus(), planUsages: [], readyThrough: 'lifetime',
      cache: { version: 1, savingsConfigHash: '', lastComputedDate: null, days: [], complete: true },
    }, 'week').durable
    expect(durable.providerAccounts?.['codex']?.map(r => r.label)).toEqual(['Personal', 'Business'])
  })

  it('renders each account under the Overview headline', async () => {
    const stdin = new PassThrough() as PassThrough & NodeJS.ReadStream
    const stdout = new PassThrough() as PassThrough & NodeJS.WriteStream
    stdin.isTTY = true
    stdin.setRawMode = () => stdin
    stdin.ref = () => stdin
    stdin.unref = () => stdin
    stdout.isTTY = true
    stdout.columns = 140
    stdout.rows = 60
    const frames: string[] = []
    stdout.on('data', chunk => frames.push(stripAnsi(String(chunk))))
    const app = render(React.createElement(InteractiveDashboard, {
      initialProjects: corpus(), initialPeriod: 'week', initialProvider: 'all', refreshSeconds: 0, windowColumns: 140,
      initialDurable: {
        cost: 13.5, savingsUSD: 0, calls: 5, sessions: 3, inputTokens: 500, outputTokens: 100, cacheReadTokens: 150, cacheWriteTokens: 0,
        carriedCostUSD: 0, providerAccounts: { codex: ACCOUNT_ROWS },
      },
      initialIndexPendingFiles: 1000, initialCacheWasCold: true,
    }), { stdin, stdout, debug: true, interactive: true, patchConsole: false })
    onTestFinished(() => app.unmount())
    await app.waitUntilRenderFlush()

    const frame = frames.filter(value => value.trim()).at(-1) ?? ''
    expect(frame).toMatch(/Codex · Personal\s+\$4\.00 cost\s+2 calls/)
    expect(frame).toMatch(/Codex · Acme Client\s+\$2\.50 cost\s+2 calls/)
  })
})
