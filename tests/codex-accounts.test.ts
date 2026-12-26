import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  clearCodexAccountDirectoryCache,
  codexAccountDirectoryFingerprint,
  codexPlanFamily,
  codexSessionHomes,
  discoverCodexAccountHomes,
  labelCodexHome,
  readCodexAccountDirectory,
  resolveCodexAccount,
  type CodexAccountDirectoryEntry,
} from '../src/codex-accounts.js'

function homeWith(layout: Record<string, boolean>): string {
  const root = mkdtempSync(join(tmpdir(), 'codeburn-codex-homes-'))
  for (const [name, withAuth] of Object.entries(layout)) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    if (withAuth) writeFileSync(join(dir, 'auth.json'), '{}\n')
  }
  return root
}

describe('Codex account homes', () => {
  const roots: string[] = []
  afterEach(() => { roots.length = 0 })

  it('names the default home Personal and a _business sibling Business', () => {
    expect(labelCodexHome('/Users/ada/.codex', '/Users/ada')).toEqual({ id: 'personal', label: 'Personal' })
    expect(labelCodexHome('/Users/ada/.codex_business', '/Users/ada')).toEqual({ id: 'business', label: 'Business' })
    expect(labelCodexHome('/Users/ada/.codex_personal', '/Users/ada')).toEqual({ id: 'personal', label: 'Personal' })
    expect(labelCodexHome('/Users/ada/.codex', '/Users/ada', { pinnedPersonal: true })).toEqual({ id: 'desktop', label: 'Desktop' })
    expect(labelCodexHome('/Users/ada/.codex-work', '/Users/ada')).toEqual({ id: 'work', label: 'Work' })
  })

  it('returns nothing when only the Codex app login is on disk', async () => {
    const root = homeWith({ '.codex': true, '.codex_business': false, '.codex.bak': true })
    roots.push(root)
    const homes = await discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
    expect(homes).toEqual([])
  })

  it('finds the app login and a sibling business home, and ignores a folder with no auth file', async () => {
    const root = homeWith({ '.codex': true, '.codex_business': true, '.codex_empty': false, '.notcodex': true })
    roots.push(root)
    const homes = await discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
    expect(homes.map(home => home.id)).toEqual(['personal', 'business'])
    expect(homes[0]).toMatchObject({ label: 'Personal', primary: true })
    expect(homes[1]).toMatchObject({ label: 'Business', primary: false, authPath: join(root, '.codex_business', 'auth.json') })
  })

  it('includes CODEX_HOME and a configured folder once each, even when a name collides', async () => {
    const root = homeWith({ '.codex': true })
    const extra = homeWith({ 'work': true })
    const again = join(extra, 'work')
    roots.push(root, extra)
    const homes = await discoverCodexAccountHomes({
      homeDir: root,
      codexHome: again,
      configHomes: [again, join(root, '.codex')],
    })
    expect(homes.map(home => home.label)).toEqual(['Personal', 'Work'])
    expect(homes.filter(home => home.primary)).toHaveLength(1)
  })

  // Quota's accounts are matched to the usage payload's accounts by id, so the
  // two sides must name every home alike.
  it('gives quota homes the ids the usage directory gives them: no fallback bucket id', async () => {
    const root = homeWith({ '.codex': true, '.codex_other': true, '.codex_unattributed': true })
    roots.push(root)
    const quota = await discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
    expect(quota.map(home => [home.id, home.label])).toEqual([['personal', 'Personal'], ['other-2', 'Other 2'], ['unattributed-2', 'Unattributed 2']])
    clearCodexAccountDirectoryCache()
    const usage = await readCodexAccountDirectory({ homeDir: root, codexHome: null, configHomes: [] })
    expect(usage.map(home => home.id)).toEqual(quota.map(home => home.id))
  })

  it('a folder linked to ~/.codex is the same quota home, fetched once', async () => {
    const root = homeWith({ '.codex': true, '.codex_business': true })
    roots.push(root)
    symlinkSync(join(root, '.codex'), join(root, '.codex_mirror'), process.platform === 'win32' ? 'junction' : 'dir')
    const homes = await discoverCodexAccountHomes({ homeDir: root, codexHome: null, configHomes: [] })
    expect(homes.map(home => home.id)).toEqual(['personal', 'business'])

    // CODEX_HOME naming the real folder behind a linked ~/.codex is the primary, not a second login.
    const real = homeWith({ 'dotfiles-codex': true })
    const linked = homeWith({ '.codex_business': true })
    roots.push(real, linked)
    symlinkSync(join(real, 'dotfiles-codex'), join(linked, '.codex'), process.platform === 'win32' ? 'junction' : 'dir')
    const viaEnv = await discoverCodexAccountHomes({ homeDir: linked, codexHome: join(real, 'dotfiles-codex'), configHomes: [] })
    expect(viaEnv.map(home => [home.id, home.primary])).toEqual([['personal', true], ['business', false]])
  })
})

// Fake ids only. A real auth.json holds secrets; these fixtures hold none, and
// the directory must never hand the token strings back.
const PERSONAL_ID = 'acct-test-personal'
const BUSINESS_ID = 'acct-test-business'

function fakeJwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none' })}.${part(claims)}.sig`
}

function authJson(opts: { accountId?: string; claimAccountId?: string; plan?: string }): string {
  const auth = {
    ...(opts.claimAccountId ? { chatgpt_account_id: opts.claimAccountId } : {}),
    ...(opts.plan ? { chatgpt_plan_type: opts.plan } : {}),
  }
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: fakeJwt({ sub: 'user-test', 'https://api.openai.com/auth': auth }),
      access_token: 'test-access-token-value',
      refresh_token: 'test-refresh-token-value',
      ...(opts.accountId ? { account_id: opts.accountId } : {}),
    },
  })
}

function homeWithAuth(layout: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), 'codeburn-codex-directory-'))
  for (const [name, auth] of Object.entries(layout)) {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    if (auth !== null) writeFileSync(join(dir, 'auth.json'), auth)
  }
  return root
}

const isolated = (root: string) => ({ homeDir: root, codexHome: null, configHomes: [] })

describe('Codex account directory', () => {
  afterEach(() => clearCodexAccountDirectoryCache())

  it('lists a single login, with its account and plan', async () => {
    const root = homeWithAuth({ '.codex': authJson({ accountId: PERSONAL_ID, plan: 'promax' }) })
    const homes = await readCodexAccountDirectory(isolated(root))
    expect(homes).toEqual([{ id: 'personal', label: 'Personal', path: join(root, '.codex'), primary: true, accountId: PERSONAL_ID, plan: 'promax' }])
  })

  it('keeps a pinned personal home when the app login switches to the business workspace', async () => {
    const root = homeWithAuth({
      '.codex': authJson({ accountId: BUSINESS_ID, plan: 'team' }),
      '.codex_personal': authJson({ accountId: PERSONAL_ID, plan: 'promax' }),
      '.codex_business': authJson({ accountId: BUSINESS_ID, plan: 'self_serve_business_prolite' }),
    })
    const expected = [
      ['business', 'Business', false],
      ['personal', 'Personal', false],
    ]
    const quota = await discoverCodexAccountHomes(isolated(root))
    expect(quota.map(home => [home.id, home.label, home.primary])).toEqual(expected)
    clearCodexAccountDirectoryCache()
    const usage = await readCodexAccountDirectory(isolated(root))
    expect(usage.map(home => [home.id, home.label, home.primary])).toEqual(expected)
    expect(usage.map(home => home.accountId)).toEqual([BUSINESS_ID, PERSONAL_ID])
  })

  it('names the app login Desktop when the pinned personal home is a different workspace', async () => {
    const root = homeWithAuth({
      '.codex': authJson({ accountId: 'acct-test-desktop', plan: 'plus' }),
      '.codex_personal': authJson({ accountId: PERSONAL_ID, plan: 'promax' }),
    })
    const homes = await discoverCodexAccountHomes(isolated(root))
    expect(homes.map(home => [home.id, home.label, home.primary])).toEqual([
      ['desktop', 'Desktop', true],
      ['personal', 'Personal', false],
    ])
  })

  it('names both logins, falls back to the id_token account claim, and returns no token', async () => {
    const root = homeWithAuth({
      '.codex': authJson({ accountId: PERSONAL_ID, plan: 'promax' }),
      '.codex_business': authJson({ claimAccountId: BUSINESS_ID, plan: 'self_serve_business_prolite' }),
      '.codex_empty': null,
    })
    const homes = await readCodexAccountDirectory(isolated(root))
    expect(homes.map(home => [home.id, home.accountId, home.plan])).toEqual([
      ['personal', PERSONAL_ID, 'promax'],
      ['business', BUSINESS_ID, 'self_serve_business_prolite'],
    ])
    const text = JSON.stringify(homes)
    for (const secret of ['test-access-token-value', 'test-refresh-token-value', 'user-test', '.sig']) {
      expect(text).not.toContain(secret)
    }
  })

  it('keeps a home whose auth.json is not a readable login, unnamed', async () => {
    const root = homeWithAuth({ '.codex': '{not json', '.codex-work': JSON.stringify({ tokens: { id_token: 'garbage' } }) })
    const homes = await readCodexAccountDirectory(isolated(root))
    expect(homes).toEqual([
      { id: 'personal', label: 'Personal', path: join(root, '.codex'), primary: true },
      { id: 'work', label: 'Work', path: join(root, '.codex-work'), primary: false },
    ])
  })

  it('counts a sibling that links to ~/.codex once', async () => {
    const root = homeWithAuth({ '.codex': authJson({ accountId: PERSONAL_ID }) })
    symlinkSync(join(root, '.codex'), join(root, '.codex_alias'), process.platform === 'win32' ? 'junction' : 'dir')
    const homes = await readCodexAccountDirectory(isolated(root))
    expect(homes.map(home => home.id)).toEqual(['personal'])
  })

  it('never lets a home take a fallback bucket id', async () => {
    const root = homeWithAuth({ '.codex': authJson({}), '.codex_other': authJson({ accountId: BUSINESS_ID }) })
    const homes = await readCodexAccountDirectory(isolated(root))
    expect(homes.map(home => [home.id, home.label])).toEqual([['personal', 'Personal'], ['other-2', 'Other 2']])
  })

  it('serves the memo until an auth.json is replaced', async () => {
    const root = homeWithAuth({ '.codex': authJson({ accountId: PERSONAL_ID, plan: 'plus' }) })
    const first = await readCodexAccountDirectory(isolated(root))
    first[0]!.plan = 'mutated by caller'
    expect((await readCodexAccountDirectory(isolated(root)))[0]!.plan).toBe('plus')
    writeFileSync(join(root, '.codex', 'auth.json'), authJson({ accountId: PERSONAL_ID, plan: 'promax-upgraded' }))
    expect((await readCodexAccountDirectory(isolated(root)))[0]!.plan).toBe('promax-upgraded')
  })

  it('reads through an injected reader, which skips the memo', async () => {
    const root = homeWithAuth({ '.codex': null, '.codex_business': null })
    const reads: string[] = []
    const readFile = async (authPath: string) => {
      reads.push(authPath)
      return authPath.includes('.codex_business') ? authJson({ accountId: BUSINESS_ID, plan: 'team' }) : null
    }
    const options = { ...isolated(root), readFile }
    expect((await readCodexAccountDirectory(options)).map(home => home.id)).toEqual(['business'])
    await readCodexAccountDirectory(options)
    expect(reads).toHaveLength(4)
  })
})

describe('resolveCodexAccount', () => {
  const personal: CodexAccountDirectoryEntry = { id: 'personal', label: 'Personal', path: '/h/.codex', primary: true, accountId: PERSONAL_ID, plan: 'promax' }
  const business: CodexAccountDirectoryEntry = { id: 'business', label: 'Business', path: '/h/.codex_business', primary: false, accountId: BUSINESS_ID, plan: 'self_serve_business_prolite' }
  const both = [personal, business]

  it('matches a creator id to the login that names it', () => {
    expect(resolveCodexAccount(PERSONAL_ID, both)).toEqual({ id: 'personal', label: 'Personal', plan: 'promax' })
    expect(resolveCodexAccount(BUSINESS_ID, both)).toEqual({ id: 'business', label: 'Business', plan: 'self_serve_business_prolite' })
  })

  it('matches a plan key exactly, then by plan family in both directions', () => {
    expect(resolveCodexAccount('plan:self_serve_business_prolite', both).id).toBe('business')
    expect(resolveCodexAccount('plan:team', both).id).toBe('business')
    expect(resolveCodexAccount('plan:enterprise', both).id).toBe('business')
    expect(resolveCodexAccount('plan:plus', both).id).toBe('personal')
    expect(resolveCodexAccount('plan:promax', both).id).toBe('personal')
  })

  it('answers Other when nothing matches, or the plan family is ambiguous', () => {
    expect(resolveCodexAccount('acct-test-unknown', both)).toEqual({ id: 'other', label: 'Other' })
    const twoPersonal = [personal, { ...business, id: 'work', label: 'Work', plan: 'plus' }]
    expect(resolveCodexAccount('plan:pro', twoPersonal)).toEqual({ id: 'other', label: 'Other' })
    // An exact plan still singles one out.
    expect(resolveCodexAccount('plan:plus', twoPersonal).id).toBe('work')
    expect(resolveCodexAccount('plan:team', [personal])).toEqual({ id: 'other', label: 'Other' })
    expect(resolveCodexAccount('plan:team', [{ ...personal, plan: undefined }])).toEqual({ id: 'other', label: 'Other' })
  })

  it('answers Unattributed when the call has no key', () => {
    expect(resolveCodexAccount(undefined, both)).toEqual({ id: 'unattributed', label: 'Unattributed' })
    expect(resolveCodexAccount('', both)).toEqual({ id: 'unattributed', label: 'Unattributed' })
    expect(resolveCodexAccount('plan:', both)).toEqual({ id: 'unattributed', label: 'Unattributed' })
  })

  it('resolves against a single login', () => {
    expect(resolveCodexAccount(PERSONAL_ID, [personal]).id).toBe('personal')
    expect(resolveCodexAccount('plan:plus', [personal]).id).toBe('personal')
    expect(resolveCodexAccount(BUSINESS_ID, [personal]).id).toBe('other')
    expect(resolveCodexAccount(PERSONAL_ID, []).id).toBe('other')
  })

  it('names plan families', () => {
    expect(['team', 'self_serve_business_prolite', 'Enterprise', 'edu'].map(codexPlanFamily)).toEqual(['workspace', 'workspace', 'workspace', 'workspace'])
    expect(['plus', 'pro', 'promax', 'free'].map(codexPlanFamily)).toEqual(['personal', 'personal', 'personal', 'personal'])
  })

  it('fingerprints the directory without carrying an account id', () => {
    const print = codexAccountDirectoryFingerprint(both)
    expect(print).toMatch(/^[0-9a-f]{16}$/)
    expect(codexAccountDirectoryFingerprint([{ ...personal }, { ...business }])).toBe(print)
    expect(codexAccountDirectoryFingerprint([personal, { ...business, plan: 'team' }])).not.toBe(print)
    expect(codexAccountDirectoryFingerprint([personal, { ...business, accountId: 'acct-test-moved' }])).not.toBe(print)
    expect(codexAccountDirectoryFingerprint([personal])).not.toBe(print)
  })
})

describe('codexSessionHomes', () => {
  it('lists sibling logins by name, then configured homes whether or not they hold a login', async () => {
    const root = homeWith({ '.codex': true, '.codex_zeta': true, '.codex-alpha': true, '.codex_nologin': false })
    const configured = join(root, 'elsewhere')
    const homes = await codexSessionHomes({ homeDir: root, codexHome: null, configHomes: [configured, '  '] })
    expect(homes).toEqual([join(root, '.codex-alpha'), join(root, '.codex_zeta'), configured])
  })
})
