import { describe, expect, it, vi } from 'vitest'

import { QuotaService } from './index'
import { fetchOpenAIPlatformQuota, parsePlatformAccounts, platformQuota, redactPlatformText, type CliRead } from './openai-platform'
import type { PlatformAccountReport, ProviderName, QuotaProvider } from './types'

const BILLING = 'https://platform.openai.com/settings/organization/billing/overview'

const limited: PlatformAccountReport = {
  id: 'personal', label: 'Personal', available: true, connection: 'connected',
  windows: [{ label: 'Monthly hard limit', usedPct: 42.5, resetsAt: '2026-11-01T00:00:00.000Z' }],
  ringKind: 'spend-limit', spend: { monthToDateUsd: 42.5, todayUsd: 3 }, limit: { thresholdUsd: 100, enforcing: true },
  notes: ['Month to date: $42.50 of $100.00'], billingUrl: BILLING,
}
const refused: PlatformAccountReport = {
  id: 'business', label: 'Business', available: false, connection: 'accessDenied', windows: [], spend: null,
  error: 'Needs an organization Admin key (sk-admin-…) with Usage API: Read', billingUrl: BILLING,
}

/** A CLI that answers the two reads this fetcher makes, in the order it made them. */
function cli(answers: { keys?: unknown; quota?: unknown; keysError?: Error; quotaError?: Error }) {
  const calls: Array<{ args: string[]; opts?: Parameters<CliRead>[1] }> = []
  const run: CliRead = vi.fn(async (args, opts) => {
    calls.push({ args, opts })
    if (args[0] === 'platform-key') {
      if (answers.keysError) throw answers.keysError
      return answers.keys
    }
    if (answers.quotaError) throw answers.quotaError
    return answers.quota
  })
  return { run, calls }
}

const signal = () => new AbortController().signal
const oneKey = { keys: [{ id: 'personal', label: 'Personal', keyHash: 'a1b2c3d4e5f6', kind: 'admin', source: 'store' }] }

describe('fetchOpenAIPlatformQuota', () => {
  it('shows no row, and never runs the full quota read, while no key is configured', async () => {
    for (const keys of [{ keys: [] }, {}, null]) {
      const { run, calls } = cli({ keys })
      expect(await fetchOpenAIPlatformQuota({ run, signal: signal(), allowKeychain: false })).toBeNull()
      expect(calls.map(call => call.args)).toEqual([['platform-key', 'list', '--format', 'json']])
    }
  })

  it('shows no row when the CLI cannot list keys (one that predates the key store)', async () => {
    const { run, calls } = cli({ keysError: new Error("error: unknown command 'platform-key'") })
    expect(await fetchOpenAIPlatformQuota({ run, signal: signal(), allowKeychain: false })).toBeNull()
    expect(calls).toHaveLength(1)
  })

  it('reads platformAccounts from a quota read scoped to OpenAI Platform alone', async () => {
    const { run, calls } = cli({ keys: oneKey, quota: { providers: [], platformAccounts: [limited, refused] } })
    const abort = new AbortController()
    const result = await fetchOpenAIPlatformQuota({ run, signal: abort.signal, allowKeychain: false })
    // Never the full `quota`: that one re-reads every coding tool this process
    // already polls, their keychain logins and OAuth refresh tokens included.
    expect(calls).toEqual([
      { args: ['platform-key', 'list', '--format', 'json'], opts: { priority: 'background', signal: abort.signal } },
      { args: ['quota', '--provider', 'openai-platform', '--format', 'json'], opts: { timeoutMs: 60_000, priority: 'background', signal: abort.signal } },
    ])
    expect(result?.quota).toMatchObject({
      provider: 'openai-platform',
      connection: 'connected',
      primary: { label: 'Monthly hard limit', percent: 0.425, resetsAt: '2026-11-01T00:00:00.000Z' },
      planLabel: 'Personal, Business',
    })
    expect(result?.quota.platformAccounts?.map(row => [row.id, row.connection])).toEqual([['personal', 'connected'], ['business', 'accessDenied']])
  })

  it('reads on a background poll too, and at interactive priority on a forced refresh', async () => {
    const { run, calls } = cli({ keys: oneKey, quota: { platformAccounts: [limited] } })
    expect((await fetchOpenAIPlatformQuota({ run, signal: signal(), allowKeychain: false }))?.quota.connection).toBe('connected')
    expect((await fetchOpenAIPlatformQuota({ run, signal: signal(), allowKeychain: true }))?.quota.connection).toBe('connected')
    expect(calls.map(call => call.opts?.priority)).toEqual(['background', 'background', 'interactive', 'interactive'])
  })

  it('does not start the quota read once the caller has given up', async () => {
    const abort = new AbortController()
    const run: CliRead = vi.fn(async () => {
      abort.abort()
      return oneKey
    })
    expect((await fetchOpenAIPlatformQuota({ run, signal: abort.signal, allowKeychain: false }))?.quota.connection).toBe('disconnected')
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('reports a failed quota read as transient, and no accounts as no row', async () => {
    const failed = cli({ keys: oneKey, quotaError: new Error('codeburn quota produced no output') })
    const failedRow = (await fetchOpenAIPlatformQuota({ run: failed.run, signal: signal(), allowKeychain: false }))?.quota
    expect(failedRow?.connection).toBe('transientFailure')
    expect(failedRow).not.toHaveProperty('platformAccounts')
    const older = cli({ keys: oneKey, quota: { providers: [] } })
    expect(await fetchOpenAIPlatformQuota({ run: older.run, signal: signal(), allowKeychain: false })).toBeNull()
  })
})

describe('parsePlatformAccounts', () => {
  it('passes through an explicit unread limit alongside successful costs', () => {
    const row = { ...limited, windows: [], limit: undefined, ringKind: undefined, notes: [] }
    const [unread, unset] = parsePlatformAccounts([{ ...row, limitUnread: true }, { ...row, limitUnread: 'false' }])
    expect(unread).toMatchObject({ limitUnread: true, spend: limited.spend })
    expect(unset).not.toHaveProperty('limitUnread')
  })

  it('keeps well-formed rows and drops what the renderer cannot draw', () => {
    const rows = parsePlatformAccounts([
      limited,
      { id: 'x', label: 'X', connection: 'sideways', windows: [], spend: null, billingUrl: BILLING },
      { label: 'No id', connection: 'connected' },
      'nonsense',
      { ...refused, billingUrl: 'https://evil.example/', windows: [{ label: 'Bad', usedPct: 'lots' }], spend: { monthToDateUsd: 'NaN' } },
    ])
    expect(rows.map(row => row.id)).toEqual(['personal', 'business'])
    expect(rows[0]).toEqual(limited)
    expect(rows[1]).toMatchObject({ billingUrl: BILLING, windows: [], spend: null })
    expect(parsePlatformAccounts({ not: 'an array' })).toEqual([])
  })

  it('keeps one ring at most and redacts a key-length token, not the advice', () => {
    const [row] = parsePlatformAccounts([{
      ...limited,
      windows: [limited.windows[0], { label: 'Second', usedPct: 1 }],
      error: 'OpenAI rejected sk-admin-test-0123456789abcdef; use an Admin key (sk-admin-…)',
      notes: ['Bearer abc.def', 5],
    }])
    expect(row!.windows).toHaveLength(1)
    expect(row!.error).toBe('OpenAI rejected [REDACTED]; use an Admin key (sk-admin-…)')
    expect(row!.notes).toEqual(['[REDACTED]'])
  })
})

describe('redactPlatformText', () => {
  it('redacts real key and token shapes only', () => {
    expect(redactPlatformText('Needs an organization Admin key (sk-admin-…) with Usage API: Read')).toBe('Needs an organization Admin key (sk-admin-…) with Usage API: Read')
    expect(redactPlatformText('key sk-proj-ABCDEFGHIJKLMNOPQRST and eyJhbGciOi.x')).toBe('key [REDACTED] and [REDACTED]')
  })
})

describe('platformQuota', () => {
  it('summarises the first key and maps its state onto a quota row', () => {
    expect(platformQuota([refused, limited])).toMatchObject({ connection: 'accessDenied', footerLines: [refused.error], primary: null })
    expect(platformQuota([{ ...limited, connection: 'unreachable', windows: [], error: 'Timed out.' }]).connection).toBe('transientFailure')
  })

  it('keeps a credits estimate off the row, on its card only', () => {
    const estimate: PlatformAccountReport = { ...limited, ringKind: 'credits-estimate', windows: [{ label: 'Credits (est.)', usedPct: 97 }], limit: undefined }
    const row = platformQuota([estimate])
    expect(row).toMatchObject({ connection: 'connected', primary: null, details: [] })
    expect(row.platformAccounts?.[0]?.windows).toEqual([{ label: 'Credits (est.)', usedPct: 97 }])
  })
})

describe('QuotaService with OpenAI Platform', () => {
  const quota = (provider: ProviderName): QuotaProvider => ({ provider, connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [] })
  const base = () => ({
    claude: vi.fn(async () => ({ quota: quota('claude') })),
    codex: vi.fn(async () => ({ quota: quota('codex') })),
    gemini: vi.fn(async () => ({ quota: quota('gemini') })),
    copilot: vi.fn(async () => ({ quota: quota('copilot') })),
    antigravity: vi.fn(async () => ({ quota: quota('antigravity') })),
    kimi: vi.fn(async () => ({ quota: quota('kimi') })),
    zcode: vi.fn(async () => ({ quota: quota('zcode') })),
    grokbot: vi.fn(async () => ({ quota: quota('grokbot') })),
    grokbotInstalled: () => false,
    now: () => 1000,
    readFile: vi.fn(async () => null),
    writeFile: vi.fn(async () => undefined),
  })

  const deferred = <T,>() => {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }
  const tick = () => new Promise(resolve => setTimeout(resolve, 5))

  it.each(['platform', 'antigravity'])('keeps both late answers when %s finishes first', async first => {
    const platform = deferred<{ quota: QuotaProvider }>()
    const agy = deferred<{ quota: QuotaProvider }>()
    const service = new QuotaService({
      ...base(), openaiPlatform: () => platform.promise, antigravity: () => agy.promise,
      antigravityWaitMs: 1, platformGraceMs: 1,
    })
    const initial = await service.getQuota()
    expect(initial.find(row => row.provider === 'antigravity')?.connection).toBe('transientFailure')
    expect(initial.find(row => row.provider === 'openai-platform')).toBeUndefined()
    const finishPlatform = () => platform.resolve({ quota: platformQuota([limited]) })
    const finishAgy = () => agy.resolve({ quota: quota('antigravity') })
    const finish = first === 'platform' ? [finishPlatform, finishAgy] : [finishAgy, finishPlatform]
    for (const resolve of finish) {
      resolve()
      await tick()
    }
    const rows = await service.getQuota()
    expect(rows.find(row => row.provider === 'antigravity')?.connection).toBe('connected')
    expect(rows.find(row => row.provider === 'openai-platform')?.platformAccounts).toEqual([limited])
  })

  it('starts the platform read alongside the local reads, not after Codex and Gemini', async () => {
    const order: string[] = []
    const codex = deferred<void>()
    const deps = base()
    deps.codex = vi.fn(async () => { await codex.promise; order.push('codex'); return { quota: quota('codex') } })
    const openaiPlatform = vi.fn(async () => { order.push('platform read'); return { quota: platformQuota([limited]) } })
    const service = new QuotaService({ ...deps, openaiPlatform })
    const pending = service.getQuota({ force: true })
    await tick()
    expect(order).toEqual(['platform read'])
    codex.resolve()
    const rows = await pending
    expect(rows.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'openai-platform'])
  })

  it('answers with the local cards once a slow platform read runs past the grace, and caches it when it lands', async () => {
    const slow = deferred<{ quota: QuotaProvider }>()
    const openaiPlatform = vi.fn(() => slow.promise)
    const service = new QuotaService({ ...base(), openaiPlatform, platformGraceMs: 10, refreshMs: 60_000 })
    const first = await service.getQuota({})
    expect(first.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode'])
    slow.resolve({ quota: platformQuota([limited]) })
    await tick()
    const second = await service.getQuota({})
    expect(openaiPlatform).toHaveBeenCalledTimes(1)
    expect(second.find(row => row.provider === 'openai-platform')?.platformAccounts).toEqual([limited])
    expect(second.slice(0, 7)).toEqual(first)
  })

  it('keeps the last platform row in a late answer rather than dropping the card', async () => {
    let now = 1000
    const reads: Array<() => Promise<{ quota: QuotaProvider }>> = [
      async () => ({ quota: platformQuota([limited]) }),
      () => new Promise(() => {}),
    ]
    const service = new QuotaService({ ...base(), now: () => now, openaiPlatform: vi.fn(() => reads.shift()!()), platformGraceMs: 10, refreshMs: 1 })
    await service.getQuota({})
    now += 10
    const late = await service.getQuota({})
    expect(late.find(row => row.provider === 'openai-platform')?.platformAccounts).toEqual([limited])
  })

  it('reads again when a key changes mid-read, so a joined call never sees the aborted read', async () => {
    const reads: Array<ReturnType<typeof deferred<{ quota: QuotaProvider }>>> = []
    const signals: AbortSignal[] = []
    const openaiPlatform = vi.fn((options: { signal: AbortSignal }) => {
      signals.push(options.signal)
      const read = deferred<{ quota: QuotaProvider }>()
      reads.push(read)
      return read.promise
    })
    const service = new QuotaService({ ...base(), openaiPlatform, refreshMs: 60_000 })
    const poll = service.getQuota({})
    await tick()
    service.invalidate('openai-platform')
    // The CLI child is told to stop, and the poll's answer waits on a new read.
    expect(signals[0]!.aborted).toBe(true)
    const joined = service.getQuota({})
    reads[0]!.resolve({ quota: platformQuota([limited]) })
    await tick()
    expect(openaiPlatform).toHaveBeenCalledTimes(2)
    reads[1]!.resolve({ quota: platformQuota([limited, refused]) })
    for (const rows of [await poll, await joined]) {
      const row = rows.find(item => item.provider === 'openai-platform')
      expect(row?.connection).toBe('connected')
      expect(row?.platformAccounts?.map(account => account.id)).toEqual(['personal', 'business'])
    }
    // The fresh read is cached like any other answer.
    await service.getQuota({})
    expect(openaiPlatform).toHaveBeenCalledTimes(2)
  })

  it('leaves the row out without keys and skips the read when it is turned off', async () => {
    const openaiPlatform = vi.fn(async () => null)
    const service = new QuotaService({ ...base(), openaiPlatform })
    expect((await service.getQuota({ force: true })).some(row => row.provider === 'openai-platform')).toBe(false)
    await service.getQuota({ force: true, disabled: ['openai-platform'] })
    expect(openaiPlatform).toHaveBeenCalledTimes(1)
  })

  it('keeps the last per-key rows through a failed read, and lets fresh ones replace them', async () => {
    const answers: Array<{ quota: QuotaProvider } | null> = [
      { quota: platformQuota([limited]) },
      { quota: { ...quota('openai-platform'), connection: 'transientFailure' } },
      { quota: platformQuota([refused]) },
    ]
    // Background polls: a forced refresh starts from nothing on purpose.
    const service = new QuotaService({ ...base(), openaiPlatform: vi.fn(async () => answers.shift() ?? null), refreshMs: 0 })
    const first = (await service.getQuota({})).find(row => row.provider === 'openai-platform')!
    const second = (await service.getQuota({})).find(row => row.provider === 'openai-platform')!
    const third = (await service.getQuota({})).find(row => row.provider === 'openai-platform')!
    expect(first.connection).toBe('connected')
    expect(second).toMatchObject({ connection: 'transientFailure', platformAccounts: first.platformAccounts })
    // A refused key is news on any poll, never held back like a skipped keychain.
    expect(third).toMatchObject({ connection: 'accessDenied', platformAccounts: [refused] })
  })

  it('forgets the cached row on invalidate, so a new key shows on the next poll', async () => {
    const openaiPlatform = vi.fn(async () => ({ quota: platformQuota([limited]) }))
    const service = new QuotaService({ ...base(), openaiPlatform, refreshMs: 60_000 })
    await service.getQuota({})
    await service.getQuota({})
    expect(openaiPlatform).toHaveBeenCalledTimes(1)
    service.invalidate('openai-platform')
    await service.getQuota({})
    expect(openaiPlatform).toHaveBeenCalledTimes(2)
  })
})
