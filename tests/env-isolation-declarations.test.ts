// Static guard: every PROVIDER_ENV_VARS entry must be CLEARED or REDIRECTED
// by tests/setup/env-isolation.ts. A data-dir override that is fingerprinted
// for cache invalidation but not isolated in tests leaks the developer's real
// sessions into fixture parses — green on CI (no HERMES_HOME), red on a
// Hermes-shell laptop. The named hole was HERMES_HOME; the class is every
// sibling override that session-cache already knows about.
//
// The lists are imported from the same module applyIsolation() uses. Extra
// High #1064: scraping setup-file source treated a comment containing
// `'HERMES_HOME'` as isolation (false-green). Runtime membership cannot.
import { describe, expect, it } from 'vitest'

import { PROVIDER_ENV_FAMILIES, PROVIDER_ENV_VARS } from '../src/session-cache.js'
import { CLEARED, CLEARED_PREFIXES, REDIRECTED } from './setup/env-isolation-vars.js'

describe('env-isolation covers PROVIDER_ENV_VARS', () => {
  it('clears or redirects every provider data-dir override so a developer shell cannot leak real sessions into fixtures', () => {
    const isolated = new Set<string>([...CLEARED, ...REDIRECTED])

    const missing: string[] = []
    for (const [provider, vars] of Object.entries(PROVIDER_ENV_VARS)) {
      for (const varName of vars) {
        if (!isolated.has(varName)) missing.push(`${provider}:${varName}`)
      }
    }

    expect(missing).toEqual([])
  })

  it('clears every prefix-scanned credential family by prefix, not by a fixed name list', () => {
    const cleared = new Set<string>(CLEARED_PREFIXES)
    const missing = Object.entries(PROVIDER_ENV_FAMILIES)
      .filter(([, family]) => !cleared.has(family.prefix))
      .map(([provider, family]) => `${provider}:${family.prefix}*`)
    expect(missing).toEqual([])
  })

  // Tests in one file run in order: the first plants keys the way a developer
  // shell would hold them, the second sees what the setup's beforeEach left.
  const quotaKeyVars = (): string[] =>
    Object.keys(process.env).filter(name => /^(OPENAI_ADMIN_KEY|CURSOR_API_KEY)(_|$)/.test(name))

  it('plants OpenAI and Grok Build keys under plain names and suffixes', () => {
    process.env['OPENAI_ADMIN_KEY'] = 'sk-admin-planted-default'
    process.env['OPENAI_ADMIN_KEY_PERSONAL'] = 'sk-admin-planted-personal'
    process.env['OPENAI_ADMIN_KEY_SOME_ORG'] = 'sk-admin-planted-org'
    process.env['CURSOR_API_KEY'] = 'crsr_planted_default'
    process.env['CURSOR_API_KEY_P1'] = 'crsr_planted_p1'
    expect(quotaKeyVars()).toHaveLength(5)
  })

  it('scrubs both quota key families before the next test, whatever the suffix', () => {
    expect(quotaKeyVars()).toEqual([])
  })
})
