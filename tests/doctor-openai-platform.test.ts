import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { collectDoctorReport, renderDoctorJson, renderDoctorTable } from '../src/doctor.js'
import { allProviderNames, getAllProviders, getProvider, providerDisplayName } from '../src/providers/index.js'
import { saveOpenAIPlatformKey } from '../src/providers/openai-platform-keys.js'
import { clearOpenAIPlatformState, openaiPlatform } from '../src/providers/openai-platform.js'
import { emptyCache } from '../src/session-cache.js'
import { setHome } from './setup/home.js'

// Fake values only; the setup file scrubs every OPENAI_ADMIN_KEY* var first.
const PERSONAL = 'sk-admin-fixture-personal-111'
const BUSINESS = 'sk-admin-fixture-business-222'
const PROJECT = 'sk-proj-fixture-project-333'
const hash12 = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 12)

const originalFetch = globalThis.fetch
let fetchSpy: ReturnType<typeof vi.fn>

beforeEach(() => {
  clearOpenAIPlatformState()
  fetchSpy = vi.fn(async () => { throw new Error('network disabled in tests') })
  globalThis.fetch = fetchSpy as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

async function platformRow() {
  const report = await collectDoctorReport('all', { providers: [openaiPlatform], cache: emptyCache(), dailyCacheDays: [], launchers: [] })
  return { report, row: report.providers.find(p => p.provider === 'openai-platform')! }
}

describe('openai-platform registration', () => {
  it('is a lazy provider every registry path knows', async () => {
    expect(allProviderNames()).toContain('openai-platform')
    expect(providerDisplayName('openai-platform')).toBe('OpenAI Platform')
    const loaded = await getProvider('openai-platform')
    expect(loaded?.name).toBe('openai-platform')
    expect(loaded?.network).toBe(true)
    const all = await getAllProviders()
    const fromAll = all.find(p => p.name === 'openai-platform')
    expect(fromAll?.displayName).toBe(providerDisplayName('openai-platform'))
    // Exactly once, right after the other aggregate-only network provider.
    expect(all.filter(p => p.name === 'openai-platform')).toHaveLength(1)
    expect(all.findIndex(p => p.name === 'openai-platform')).toBe(all.findIndex(p => p.name === 'vercel-gateway') + 1)
  })
})

describe('doctor: openai-platform', () => {
  it('says it is not configured without an admin key', async () => {
    const { row } = await platformRow()
    expect(row.status).toBe('network')
    expect(row.verdict).toBe('NETWORK (not configured; no admin key)')
    expect(row.envOverrides).toEqual([])
    expect(row.probePaths).toEqual([])
  })

  it('names configured keys by label and redacts every OPENAI_ADMIN_KEY* value', async () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL
    process.env['OPENAI_ADMIN_KEY_BUSINESS'] = BUSINESS
    // Not a key the provider would send, but still a member of the family:
    // doctor redacts by name, not by guessing which values are live.
    process.env['OPENAI_ADMIN_KEY_FILE'] = '/run/secrets/openai-admin'
    const { report, row } = await platformRow()

    expect(row.candidatesFound).toBe(2)
    expect(row.verdict).toBe('NETWORK (2 admin keys configured: Personal, Business; parse skipped offline)')
    expect(row.envOverrides).toEqual([
      { name: 'OPENAI_ADMIN_KEY_BUSINESS', value: '<set>' },
      { name: 'OPENAI_ADMIN_KEY_FILE', value: '<set>' },
      { name: 'OPENAI_ADMIN_KEY_PERSONAL', value: '<set>' },
    ])
    // A network source path holds the key hash, so it is never shown as a path.
    expect(row.probePaths).toEqual([])

    const table = renderDoctorTable(report, { color: false })
    const json = renderDoctorJson(report)
    for (const out of [table, json]) {
      expect(out).not.toContain(PERSONAL)
      expect(out).not.toContain(BUSINESS)
      expect(out).not.toContain('/run/secrets/openai-admin')
      expect(out).not.toContain(hash12(PERSONAL))
      expect(out).not.toContain(hash12(BUSINESS))
    }
    expect(table).toContain('OPENAI_ADMIN_KEY_PERSONAL=<set>')
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('counts one plain key in the singular', async () => {
    process.env['OPENAI_ADMIN_KEY'] = PERSONAL
    const { row } = await platformRow()
    expect(row.verdict).toBe('NETWORK (1 admin key configured: Default; parse skipped offline)')
    expect(row.envOverrides).toEqual([{ name: 'OPENAI_ADMIN_KEY', value: '<set>' }])
  })

  it('shows stored keys by label, kind and source, says which is not an admin key, and never decrypts', async () => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-doctor-platform-'))
    try {
      setHome(home)
      // The test setup's file backend, under the temp home.
      await saveOpenAIPlatformKey('Business', PROJECT)
      process.env['OPENAI_ADMIN_KEY_PERSONAL'] = PERSONAL
      const { report, row } = await platformRow()

      expect(row.verdict).toBe('NETWORK (2 keys configured: Personal, Business; 1 not an Admin key (sk-admin-…); parse skipped offline)')
      expect(row.platformKeys).toEqual([
        { label: 'Personal', kind: 'admin', source: 'env' },
        { label: 'Business', kind: 'project', source: 'store' },
      ])
      const table = renderDoctorTable(report, { color: false })
      expect(table).toContain('key Personal (admin key, from the environment)')
      expect(table).toContain('key Business (project key, stored with codeburn platform-key)')
      for (const out of [table, renderDoctorJson(report)]) {
        expect(out).not.toContain(PROJECT)
        expect(out).not.toContain(hash12(PROJECT))
        expect(out).not.toContain(PERSONAL)
      }
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
