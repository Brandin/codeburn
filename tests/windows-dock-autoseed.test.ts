import { describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { autoSeed, DEFAULT_DOCK_PREFS, DOCK_MAX_AUTO_PROVIDERS, showOnRail, type DockPrefs } from '../windows/src/lib/dockPrefs'
import { EMPTY_GLANCE, railRowInUse, type Glance } from '../windows/src/lib/glance'

function prefs(over: Partial<DockPrefs> = {}): DockPrefs {
  return { ...DEFAULT_DOCK_PREFS, enabled: true, ...over }
}

describe('Capacity Dock auto-seed', () => {
  it('leaves the rail alone once the user has taken the set', () => {
    const current = prefs({ providers: ['codex'], preferred: 'codex', manualSelection: true })
    expect(autoSeed(current, ['cursor'])).toBeNull()
  })

  it('does not hand a saved Codex rail to Cursor when Codex misses one refresh', () => {
    const current = prefs({
      providers: ['codex', 'cursor'],
      preferred: 'codex',
      keepExpanded: true,
    })
    expect(autoSeed(current, ['cursor'])).toBeNull()
  })

  it('adds a newly connected provider without moving the resting one', () => {
    const current = prefs({ providers: ['codex'], preferred: 'codex', keepExpanded: true })
    expect(autoSeed(current, ['codex', 'cursor'])).toEqual({ providers: ['codex', 'cursor'] })
  })

  it('puts a resting provider the set does not list yet onto the rail', () => {
    const current = prefs({ providers: ['cursor'], preferred: 'codex' })
    expect(autoSeed(current, ['cursor'])).toEqual({ providers: ['codex', 'cursor'] })
  })

  it('does not put a Claude profile row saved as the resting choice onto the rail', () => {
    const current = prefs({ providers: ['claude', 'codex'], preferred: 'claude-config:0123456789abcdef' })
    expect(autoSeed(current, ['claude', 'codex'], ['claude', 'codex'])).toBeNull()
  })

  it('seeds a fresh rail from whoever is connected and rests on the first', () => {
    expect(autoSeed(prefs(), ['codex', 'cursor'])).toEqual({
      providers: ['codex', 'cursor'],
      preferred: 'codex',
    })
  })

  it('waits, rather than writing an empty rail, when nobody is connected yet', () => {
    expect(autoSeed(prefs(), [])).toBeNull()
  })

  it('does not clear a rail when a refresh reports nobody', () => {
    const current = prefs({ providers: ['codex'], preferred: 'codex', keepExpanded: true })
    expect(autoSeed(current, [])).toBeNull()
  })

  it('shows a live login, a sibling account, a timeout and a provider that is in use', () => {
    expect(showOnRail({ available: true })).toBe(true)
    expect(showOnRail({ available: false, keepWhenUnread: true })).toBe(true)
    expect(showOnRail({ available: false, error: 'Timed out.' })).toBe(true)
    expect(showOnRail({ available: false, error: 'Temporarily unavailable.' })).toBe(true)
    expect(showOnRail({ available: false, error: 'Sign in again.', inUse: true })).toBe(true)
  })

  it('hides a provider with no login and a refused login that is not in use', () => {
    expect(showOnRail({ available: false })).toBe(false)
    expect(showOnRail({ available: false, error: 'Sign in again.', inUse: false })).toBe(false)
  })

  it('does not treat another provider\'s spend today as this provider being in use', () => {
    const glance: Glance = {
      ...EMPTY_GLANCE,
      today: {
        cost: 12,
        calls: 4,
        sessions: 2,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      liveSessions: { windowSeconds: 60, sessions: [] },
    }
    expect(railRowInUse(glance, { providerId: 'claude' })).toBe(false)
  })

  it('keeps a provider that has its own session or its own spend today', () => {
    const glance: Glance = {
      ...EMPTY_GLANCE,
      today: null,
      liveSessions: {
        windowSeconds: 60,
        sessions: [{
          id: 's',
          provider: 'claude',
          project: 'codeburn',
          branch: null,
          model: null,
          contextTokens: null,
          contextWindow: null,
          startedAt: '2026-11-10T00:00:00Z',
          lastActivityAt: '2026-11-10T00:00:00Z',
        }],
      },
      providerAccounts: {
        codex: [{
          id: 'personal',
          label: 'Personal',
          cost: 1,
          calls: 1,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          sessions: 1,
        }],
      },
    }
    expect(railRowInUse(glance, { providerId: 'claude' })).toBe(true)
    expect(railRowInUse(glance, { providerId: 'codex', accountId: 'personal' })).toBe(true)
    expect(railRowInUse(glance, { providerId: 'codex', accountId: 'business' })).toBe(false)
    expect(railRowInUse(glance, { providerId: 'openai-platform', platformTodayUsd: 0.4 })).toBe(true)
  })

  it('keeps the Cursor ring when Cursor Agent spent today', () => {
    const glance: Glance = {
      ...EMPTY_GLANCE,
      today: {
        cost: 12,
        calls: 4,
        sessions: 2,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      liveSessions: { windowSeconds: 60, sessions: [] },
      providerToday: {
        'cursor-agent': { cost: 0.4, calls: 3, sessions: 1, hasUsage: true },
      },
    }
    expect(railRowInUse(glance, { providerId: 'cursor' })).toBe(true)
    expect(railRowInUse(glance, { providerId: 'claude' })).toBe(false)
  })

  it('does not evict the resting provider to make room at the cap', () => {
    const held = ['codex', 'claude', 'gemini', 'copilot', 'antigravity']
    expect(held).toHaveLength(DOCK_MAX_AUTO_PROVIDERS)
    const current = prefs({ providers: held, preferred: 'codex' })
    expect(autoSeed(current, ['cursor', ...held])).toBeNull()
  })
})
