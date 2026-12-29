import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PlanHistory } from './plan-history'
import type { FreshQuota } from './limit-history'
import type { QuotaService } from './index'

const sample = (provider: 'codex' | 'claude'): FreshQuota => ({
  at: 1000, quota: { provider, connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [] },
})

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('desktop plan history consent', () => {
  function fixture() {
    const service: Pick<QuotaService, 'onFresh' | 'getQuota'> = { onFresh: null, getQuota: vi.fn(async () => []) }
    const file = {
      read: vi.fn(async () => ['claude', 'codex'].map(provider => ({ provider, window: 'Weekly', account: 0, readings: [
        { at: 1, until: 1, usedFraction: 0.1, resetsAt: null },
        { at: Date.now(), until: Date.now(), usedFraction: 0.5, resetsAt: null },
      ] }))),
      record: vi.fn(async () => undefined),
    }
    return { history: new PlanHistory(service, file), service, file }
  }

  it('does not access history or schedule reads with missing, false or invalid settings', async () => {
    const { history, service, file } = fixture()
    for (const [value, disabled] of [[undefined, []], [false, []], ['true', []], [true, null], [true, [2]]]) {
      history.configure(value, disabled)
      expect(await history.read()).toEqual([])
      expect(service.onFresh).toBeNull()
    }
    await vi.advanceTimersByTimeAsync(7200000)
    expect(file.read).not.toHaveBeenCalled()
    expect(service.getQuota).not.toHaveBeenCalled()
  })

  it('stops before the first tick and after repeated ticks, and applies provider changes to new and saved readings', async () => {
    const { history, service, file } = fixture()
    history.configure(true, [])
    const first = service.onFresh
    history.configure(false, [])
    await vi.advanceTimersByTimeAsync(60000)
    expect(service.getQuota).not.toHaveBeenCalled()
    history.configure(true, [])
    history.configure(true, ['claude'])
    expect(service.onFresh).not.toBe(first)
    service.onFresh?.([sample('codex'), sample('claude')])
    expect(file.record).toHaveBeenCalledWith([sample('codex')])
    expect(await history.read()).toMatchObject([{ provider: 'codex', readings: [{ usedFraction: 0.5 }] }])
    await vi.advanceTimersByTimeAsync(31 * 60000)
    expect(service.getQuota).toHaveBeenCalledTimes(2)
    expect(service.getQuota).toHaveBeenCalledWith({ background: true, disabled: ['claude'] })
    history.configure(false, [])
    expect(service.onFresh).toBeNull()
    expect(await history.read()).toEqual([])
    await vi.advanceTimersByTimeAsync(90 * 60000)
    expect(service.getQuota).toHaveBeenCalledTimes(2)
  })
})
