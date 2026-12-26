// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

import { createBridgeHandlers, vAmount, vDay, vPlatformKey, vPlatformLabel } from './bridge-handlers'
import type { ActionResult } from './cli'

// A fake key in the shape OpenAI issues. Nothing here is a real credential.
const FAKE_KEY = 'sk-admin-test-0123456789abcdefABCDEF'

function harness(result: ActionResult = { ok: true, stdout: 'Saved OpenAI Platform key "Personal" (admin key, sha256 9a8b7c6d5e4f)', stderr: '', code: 0 }) {
  const reads: string[][] = []
  const actions: Array<{ args: string[]; opts?: { timeoutMs?: number; stdin?: string } }> = []
  const spawnCli = vi.fn(async (args: string[]) => { reads.push(args); return { keys: [] } })
  const spawnCliAction = vi.fn(async (args: string[], opts?: { timeoutMs?: number; stdin?: string }) => { actions.push({ args, opts }); return result })
  const invalidateQuota = vi.fn()
  const handlers = createBridgeHandlers({ spawnCli, spawnCliAction, resolveCodeburnPath: () => '/bin/codeburn', getQuota: vi.fn(async () => []), invalidateQuota })
  return { handlers, reads, actions, spawnCliAction, invalidateQuota }
}

describe('OpenAI Platform validators', () => {
  it('takes a label of letters, digits, spaces, dashes and underscores, trimmed', () => {
    expect(vPlatformLabel('Personal')).toBe('Personal')
    expect(vPlatformLabel('  My Org_2 ')).toBe('My Org_2')
    expect(vPlatformLabel('a'.repeat(32))).toBe('a'.repeat(32))
  })

  it('refuses a label that could read as a flag, says nothing, or breaks the pattern', () => {
    for (const label of ['-rf', '--format', '', '   ', '___', 'a'.repeat(33), 'semi;colon', 'new\nline', 'Ünïcode', 42, null, undefined]) {
      expect(() => vPlatformLabel(label)).toThrow(expect.objectContaining({ kind: 'bad-args' }))
    }
  })

  it('takes an sk- key of printable characters and never quotes it back', () => {
    expect(vPlatformKey(` ${FAKE_KEY}\n`)).toBe(FAKE_KEY)
    for (const key of ['not-a-key', 'sk-', 'sk-short', `${FAKE_KEY} trailing words`, `sk-admin-${'x'.repeat(2000)}`, 'sk-admin-abc\u0000defghij', 7, undefined]) {
      let message = ''
      try { vPlatformKey(key) } catch (error) { message = (error as Error).message }
      expect(message).toBe('An OpenAI API key starts with "sk-".')
    }
  })

  it('takes a positive decimal amount, from a number or a string', () => {
    expect(vAmount('25')).toBe('25')
    expect(vAmount(' 12.50 ')).toBe('12.50')
    expect(vAmount(0.1 + 0.2)).toBe('0.3')
    expect(vAmount(100)).toBe('100')
    for (const amount of ['0', '-5', '1e3', '12,50', '1.1234567', '', 'Infinity', Number.NaN, Number.POSITIVE_INFINITY, -1, 0, null]) {
      expect(() => vAmount(amount)).toThrow(expect.objectContaining({ kind: 'bad-args' }))
    }
  })

  it('takes a real calendar day only', () => {
    expect(vDay('2026-10-31')).toBe('2026-10-31')
    expect(vDay('2028-02-29')).toBe('2028-02-29')
    for (const day of ['2026-02-30', '2026-13-01', '26-10-31', '2026-10-31T00:00:00Z', '--as-of', '', 20261031]) {
      expect(() => vDay(day)).toThrow(expect.objectContaining({ kind: 'bad-args' }))
    }
  })
})

describe('OpenAI Platform bridge channels', () => {
  it('lists keys and balances as JSON reads', async () => {
    const { handlers, reads } = harness()
    expect(await handlers['codeburn:platformKeyList']!()).toEqual({ ok: true, value: { keys: [] } })
    await handlers['codeburn:platformBalanceList']!()
    expect(reads).toEqual([
      ['platform-key', 'list', '--format', 'json'],
      ['platform-balance', 'list', '--format', 'json'],
    ])
  })

  it('hands the key to the CLI on stdin only, never in argv', async () => {
    const { handlers, actions, invalidateQuota } = harness()
    const res = await handlers['codeburn:platformKeySet']!('Personal', FAKE_KEY)
    expect(res).toEqual({ ok: true, value: { ok: true, stdout: 'Saved OpenAI Platform key "Personal" (admin key, sha256 9a8b7c6d5e4f)', stderr: '', code: 0 } })
    expect(actions).toEqual([{ args: ['platform-key', 'set', 'Personal'], opts: { stdin: `${FAKE_KEY}\n` } }])
    expect(actions[0]!.args.join(' ')).not.toContain('sk-')
    expect(invalidateQuota).toHaveBeenCalledWith('openai-platform')
  })

  it('refuses a bad label or key before spawning, without echoing the key', async () => {
    const { handlers, spawnCliAction, invalidateQuota } = harness()
    const badLabel = await handlers['codeburn:platformKeySet']!('--format', FAKE_KEY)
    const badKey = await handlers['codeburn:platformKeySet']!('Personal', 'pk-live-0123456789abcdef')
    expect(badLabel).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(badKey).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(JSON.stringify([badLabel, badKey])).not.toMatch(/sk-admin-test|pk-live/)
    expect(spawnCliAction).not.toHaveBeenCalled()
    expect(invalidateQuota).not.toHaveBeenCalled()
  })

  it('keeps the CLI advice readable and redacts a key-length token in its output', async () => {
    const { handlers } = harness({ ok: true, stdout: 'Saved', stderr: `Warning: ${FAKE_KEY} is not an Admin key (sk-admin-…).`, code: 0 })
    const res = await handlers['codeburn:platformKeySet']!('Personal', FAKE_KEY) as { value: ActionResult }
    expect(res.value.stderr).toBe('Warning: [REDACTED] is not an Admin key (sk-admin-…).')
  })

  it('leaves the cached quota alone when the CLI refused the change', async () => {
    const { handlers, invalidateQuota } = harness({ ok: false, stdout: '', stderr: 'An OpenAI key starts with "sk-".', code: 1 })
    expect(await handlers['codeburn:platformKeySet']!('Personal', FAKE_KEY)).toMatchObject({ ok: true, value: { ok: false, code: 1 } })
    expect(invalidateQuota).not.toHaveBeenCalled()
  })

  it('removes a key and a balance by label', async () => {
    const { handlers, actions } = harness()
    await handlers['codeburn:platformKeyRemove']!('Business')
    await handlers['codeburn:platformBalanceRemove']!('Business')
    expect(actions.map(action => action.args)).toEqual([
      ['platform-key', 'remove', 'Business'],
      ['platform-balance', 'remove', 'Business'],
    ])
    expect(actions.every(action => action.opts === undefined)).toBe(true)
  })

  it('sets a balance with its optional dates as flags', async () => {
    const { handlers, actions, invalidateQuota } = harness()
    await handlers['codeburn:platformBalanceSet']!('Personal', '25.50')
    await handlers['codeburn:platformBalanceSet']!('Personal', 40, '2026-10-25', '2027-10-25')
    expect(actions.map(action => action.args)).toEqual([
      ['platform-balance', 'set', 'Personal', '25.50'],
      ['platform-balance', 'set', 'Personal', '40', '--as-of', '2026-10-25', '--expires', '2027-10-25'],
    ])
    expect(invalidateQuota).toHaveBeenCalledTimes(2)
  })

  it.each([`${'a'.repeat(32)}-2`, `${'a'.repeat(27)}-env-${'b'.repeat(32)}`])('passes %s through both balance actions without relaxing key labels', async id => {
    const { handlers, actions } = harness()
    await handlers['codeburn:platformBalanceSet']!(id, '25')
    await handlers['codeburn:platformBalanceRemove']!(id)
    expect(await handlers['codeburn:platformKeySet']!(id, FAKE_KEY)).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(actions.map(action => action.args)).toEqual([
      ['platform-balance', 'set', id, '25'],
      ['platform-balance', 'remove', id],
    ])
  })

  it('refuses a balance with a bad amount or date', async () => {
    const { handlers, spawnCliAction } = harness()
    expect(await handlers['codeburn:platformBalanceSet']!('Personal', '-3')).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(await handlers['codeburn:platformBalanceSet']!('Personal', '3', '2026-02-30')).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(await handlers['codeburn:platformBalanceSet']!('Personal', '3', '2026-10-25', '--now')).toMatchObject({ ok: false, error: { kind: 'bad-args' } })
    expect(spawnCliAction).not.toHaveBeenCalled()
  })
})
