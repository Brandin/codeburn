import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { computeEnvFingerprint, PROVIDER_ENV_FAMILIES, PROVIDER_ENV_VARS } from '../src/session-cache.js'
import { openAIPlatformEnvFingerprint } from '../src/providers/openai-platform.js'

// Admin keys are read by prefix (OPENAI_ADMIN_KEY, OPENAI_ADMIN_KEY_<SUFFIX>),
// so the section fingerprint must move on ANY key change: a read-only refresh
// serves the cached section as-is, and a stale one would keep reporting the
// previous org's usage after a swap (#920). Fake values only; the setup file
// scrubs every OPENAI_ADMIN_KEY* var before each test.
const fp = () => computeEnvFingerprint('openai-platform')

describe('openai-platform env fingerprint', () => {
  it('moves when a key is added, swapped, suffixed or removed', () => {
    const none = fp()

    process.env['OPENAI_ADMIN_KEY'] = 'sk-admin-fixture-one'
    const one = fp()
    expect(one).not.toBe(none)

    process.env['OPENAI_ADMIN_KEY'] = 'sk-admin-fixture-two'
    const swapped = fp()
    expect(swapped).not.toBe(one)

    process.env['OPENAI_ADMIN_KEY_BUSINESS'] = 'sk-admin-fixture-business'
    const withBusiness = fp()
    expect(withBusiness).not.toBe(swapped)

    // Same value under a new suffix is a relabel: the id moves, so does the fingerprint.
    delete process.env['OPENAI_ADMIN_KEY_BUSINESS']
    process.env['OPENAI_ADMIN_KEY_WORK'] = 'sk-admin-fixture-business'
    expect(fp()).not.toBe(withBusiness)

    delete process.env['OPENAI_ADMIN_KEY']
    delete process.env['OPENAI_ADMIN_KEY_WORK']
    expect(fp()).toBe(none)
  })

  it('ignores values the provider never sends (not an sk- key)', () => {
    const none = fp()
    process.env['OPENAI_ADMIN_KEY_FILE'] = '/run/secrets/openai'
    process.env['OPENAI_ADMIN_KEY'] = '   '
    expect(fp()).toBe(none)
  })

  it('hashes the provider digest, never a raw key', () => {
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = 'sk-admin-fixture-personal'
    expect(PROVIDER_ENV_VARS['openai-platform']).toBeUndefined()
    expect(PROVIDER_ENV_FAMILIES['openai-platform']?.prefix).toBe('OPENAI_ADMIN_KEY')
    const digest = openAIPlatformEnvFingerprint(process.env)
    expect(digest).toMatch(/^[0-9a-f]{16}$/)
    const expected = createHash('sha256').update(`OPENAI_ADMIN_KEY*=${digest}`).digest('hex').slice(0, 16)
    expect(fp()).toBe(expected)
  })

  it('leaves every other provider fingerprint alone', () => {
    const codex = computeEnvFingerprint('codex')
    const gateway = computeEnvFingerprint('vercel-gateway')
    process.env['OPENAI_ADMIN_KEY'] = 'sk-admin-fixture-one'
    expect(computeEnvFingerprint('codex')).toBe(codex)
    expect(computeEnvFingerprint('vercel-gateway')).toBe(gateway)
  })
})
