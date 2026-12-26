import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Every served request fingerprints the account labels (serve.ts
// getConfigFingerprint), so a warm fingerprint must cost a few stats, not a
// config read, a home listing and a realpath per Codex home. These wrappers
// count the filesystem calls that land under the fixture home.
const { fsCalls, counting, SYNC, ASYNC } = vi.hoisted(() => {
  const fsCalls: Array<{ op: string; path: string }> = []
  const counting = <T extends Record<string, unknown>>(actual: T, names: string[]): T => {
    const out: Record<string, unknown> = { ...actual }
    for (const name of names) {
      const original = actual[name] as ((...args: unknown[]) => unknown) & Record<string, unknown>
      out[name] = Object.assign((...args: unknown[]) => {
        fsCalls.push({ op: name, path: String(args[0]) })
        return original(...args)
      }, original)
    }
    return { ...out, default: { ...out } } as T
  }
  return {
    fsCalls,
    counting,
    SYNC: ['statSync', 'lstatSync', 'readdirSync', 'realpathSync', 'existsSync', 'readFileSync'],
    ASYNC: ['stat', 'lstat', 'readdir', 'realpath', 'readFile'],
  }
})

vi.mock('node:fs', async importOriginal => counting(await importOriginal<Record<string, unknown>>(), SYNC))
vi.mock('fs', async importOriginal => counting(await importOriginal<Record<string, unknown>>(), SYNC))
vi.mock('node:fs/promises', async importOriginal => counting(await importOriginal<Record<string, unknown>>(), ASYNC))
vi.mock('fs/promises', async importOriginal => counting(await importOriginal<Record<string, unknown>>(), ASYNC))

const { clearCodexAccountDirectoryCache } = await import('../src/codex-accounts.js')
const { providerAccountsFingerprint, resetProviderAccountResolvers } = await import('../src/provider-accounts.js')

// Fixture ids only: every value here is made up.
const PERSONAL_ID = 'acct-fixture-personal-0001'
const BUSINESS_ID = 'acct-fixture-business-0002'

let home: string

async function login(dir: string, accountId: string, plan: string): Promise<void> {
  const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })).toString('base64url')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { account_id: accountId, id_token: `e30.${claims}.sig` } }))
}

function callsUnderHome(): Array<{ op: string; path: string }> {
  const root = home.toLowerCase()
  return fsCalls.filter(call => call.path.toLowerCase().startsWith(root))
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'codeburn-accounts-memo-'))
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  clearCodexAccountDirectoryCache()
  resetProviderAccountResolvers()
  await login(join(home, '.codex'), PERSONAL_ID, 'plus')
  await login(join(home, '.codex_business'), BUSINESS_ID, 'team')
})

afterEach(async () => {
  clearCodexAccountDirectoryCache()
  resetProviderAccountResolvers()
  await rm(home, { recursive: true, force: true })
})

describe('providerAccountsFingerprint on a warm process', () => {
  it('costs a few stats: no listing, realpath, config or auth.json read', async () => {
    const cold = await providerAccountsFingerprint()
    fsCalls.length = 0
    const warm = await providerAccountsFingerprint()
    expect(warm).toBe(cold)

    const calls = callsUnderHome()
    expect(calls.filter(call => call.op !== 'statSync')).toEqual([])
    // The home folder, config.json, one auth.json per login and the OpenAI
    // Platform key metadata: never a walk that grows with the folder.
    expect(calls.length).toBeLessThanOrEqual(5)
    expect(calls.map(call => call.path)).toEqual(expect.arrayContaining([
      home, join(home, '.codex', 'auth.json'), join(home, '.codex_business', 'auth.json'),
    ]))
  })

  it('still moves for a new login home, a re-login and a configured home', async () => {
    const first = await providerAccountsFingerprint()

    await login(join(home, '.codex_work'), 'acct-fixture-work-0003', 'plus')
    const withWork = await providerAccountsFingerprint()
    expect(withWork).not.toBe(first)

    await login(join(home, '.codex_business'), BUSINESS_ID, 'enterprise')
    const relogin = await providerAccountsFingerprint()
    expect(relogin).not.toBe(withWork)

    const elsewhere = join(home, 'elsewhere', 'codex-client')
    await login(elsewhere, 'acct-fixture-client-0004', 'team')
    await mkdir(join(home, '.config', 'codeburn'), { recursive: true })
    await writeFile(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ codexHomes: [elsewhere] }))
    const configured = await providerAccountsFingerprint()
    expect(configured).not.toBe(relogin)
    expect(await providerAccountsFingerprint()).toBe(configured)
  })
})
