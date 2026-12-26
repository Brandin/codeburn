import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { getDateRange } from '../src/cli-date.js'
import { loadPricing } from '../src/models.js'
import { clearSessionCache } from '../src/parser.js'
import { OPENAI_PLATFORM_ACCESS_DENIED } from '../src/providers/openai-platform-keys.js'
import { clearOpenAIPlatformState } from '../src/providers/openai-platform.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { sanitizeForSharing } from '../src/sharing/sanitize.js'
import { buildMenubarPayloadForRange } from '../src/usage-aggregator.js'
import { setHome } from './setup/home.js'

// The real parse pipeline against a stubbed Admin API: Personal is a working
// admin key, Business a project key OpenAI refuses with 403 "Missing scopes".
// The refused key must surface on the providerDetails row, not as a silent $0.
vi.setConfig({ testTimeout: 60_000 })

const PERSONAL_KEY = 'sk-admin-fixture-personal-issues'
const BUSINESS_KEY = 'sk-proj-fixture-business-issues'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

const DAY = 86_400
function utcMidnightDaysAgo(n: number): number {
  const now = new Date()
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - n) / 1000
}

function page(day: number, results: unknown[]) {
  return { object: 'page', data: [{ object: 'bucket', start_time: day, end_time: day + DAY, results }], has_more: false, next_page: null }
}

let refuseBusiness = true

const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = new URL(String(input))
  if (url.hostname !== 'api.openai.com') throw new Error('network disabled in tests')
  const bearer = ((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '').replace(/^Bearer /, '')
  if (bearer === BUSINESS_KEY && refuseBusiness) {
    return new Response(JSON.stringify({
      error: { message: `You have insufficient permissions for this operation. Missing scopes: api.usage.read. (${BUSINESS_KEY})`, type: 'invalid_request_error' },
    }), { status: 403 })
  }
  if (bearer !== PERSONAL_KEY && bearer !== BUSINESS_KEY) return new Response('{"error":{"message":"invalid key"}}', { status: 401 })
  const day = utcMidnightDaysAgo(1)
  const body = url.pathname === '/v1/organization/costs'
    ? page(day, [{ amount: { value: 2, currency: 'usd' }, line_item: 'gpt-4.1-2025-04-14, input' }])
    : page(day, [{ model: 'gpt-4.1-2025-04-14', input_tokens: 1000, input_cached_tokens: 0, output_tokens: 100, num_model_requests: 1 }])
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
})

let home: string
const originalFetch = globalThis.fetch

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-openai-platform-issues-'))
  await loadPricing()
})

afterAll(async () => {
  await rm(home, { recursive: true, force: true })
})

beforeEach(() => {
  setHome(home)
  process.env['CLAUDE_CONFIG_DIR'] = join(home, 'no-claude')
  process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
  process.env['CODEBURN_WSL'] = 'off'
  process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL_KEY
  process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS_KEY
  refuseBusiness = true
  clearSessionCache()
  clearLoadCacheMemo()
  clearOpenAIPlatformState()
  fetchStub.mockClear()
  globalThis.fetch = fetchStub as unknown as typeof fetch
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  globalThis.fetch = originalFetch
  delete process.env['CODEBURN_WSL']
  vi.restoreAllMocks()
})

describe('openai-platform issues in the menubar payload', () => {
  it.each(['MY-ORG', 'My Org'])('shows only the refused account selected by %s', async account => {
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    process.env['OPENAI_ADMIN_KEY_MY_ORG'] = BUSINESS_KEY
    process.env['OPENAI_ADMIN_KEY_OTHER'] = 'sk-proj-fixture-unrecognized'
    const payload = await buildMenubarPayloadForRange(getDateRange('week'), {
      provider: 'openai-platform', account, optimize: false, timeline: false,
    })
    expect(payload.current.providerDetails![0]!.issues).toEqual([
      { accountId: 'my-org', label: 'My Org', kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED },
    ])
  })

  it('names the refused key on the provider row, with no key material', async () => {
    const payload = await buildMenubarPayloadForRange(getDateRange('week'), { provider: 'all', optimize: false, timeline: false })
    const row = payload.current.providerDetails!.find(p => p.id === 'openai-platform')!
    expect(row.issues).toEqual([
      { accountId: 'business', label: 'Business', kind: 'accessDenied', message: OPENAI_PLATFORM_ACCESS_DENIED },
    ])
    expect(row.cost).toBeCloseTo(2, 10)

    const text = JSON.stringify(payload)
    for (const secret of [PERSONAL_KEY, BUSINESS_KEY, hash12(PERSONAL_KEY), hash12(BUSINESS_KEY), 'Missing scopes']) {
      expect(text).not.toContain(secret)
    }
    // Labels are as identifying as account rows: never shared.
    const shared = sanitizeForSharing(payload)
    expect(shared.current.providerDetails!.find(p => p.id === 'openai-platform')!.issues).toBeUndefined()
  })

  it('a single-provider payload carries them too, and a fetch that works again clears them', async () => {
    const scoped = await buildMenubarPayloadForRange(getDateRange('today'), { provider: 'openai-platform', optimize: false, timeline: false })
    expect(scoped.current.providerDetails!.find(p => p.id === 'openai-platform')!.issues?.map(i => i.accountId)).toEqual(['business'])

    // Another range is a new fetch (the failed one stays memoized); once the
    // key is accepted, its issue is gone.
    refuseBusiness = false
    clearSessionCache()
    clearLoadCacheMemo()
    const healed = await buildMenubarPayloadForRange(getDateRange('30days'), { provider: 'openai-platform', optimize: false, timeline: false })
    expect(healed.current.providerDetails!.find(p => p.id === 'openai-platform')!.issues).toBeUndefined()
  })
})
