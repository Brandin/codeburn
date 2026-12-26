// @vitest-environment jsdom
import { fireEvent, render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { __resetPolledMemo } from '../hooks/usePolled'
import { setActiveCurrency } from '../lib/format'
import type { PlatformAccountReport, QuotaProvider, StatusJson } from '../lib/types'
import { Plans } from './Plans'

const { getPlans, getQuota, openExternal } = vi.hoisted(() => ({
  getPlans: vi.fn<(period: string) => Promise<StatusJson>>(),
  getQuota: vi.fn<(force?: boolean) => Promise<QuotaProvider[]>>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
}))
vi.mock('../lib/ipc', async orig => {
  const actual = await orig<typeof import('../lib/ipc')>()
  return { ...actual, codeburn: { getPlans, getQuota, openExternal } }
})

const BILLING = 'https://platform.openai.com/settings/organization/billing/overview'

const status: StatusJson = {
  currency: 'USD',
  today: { cost: 0, savings: 0, calls: 0 },
  month: { cost: 0, savings: 0, calls: 0 },
}

function account(id: string, label: string, extra: Partial<PlatformAccountReport>): PlatformAccountReport {
  return { id, label, available: true, connection: 'connected', windows: [], spend: { monthToDateUsd: 0, todayUsd: 0 }, billingUrl: BILLING, ...extra }
}

function platformRow(accounts: PlatformAccountReport[]): QuotaProvider {
  return { provider: 'openai-platform', connection: 'connected', primary: null, details: [], planLabel: accounts.map(row => row.label).join(', '), footerLines: [], platformAccounts: accounts }
}

async function cardFor(label: string): Promise<HTMLElement> {
  const title = await screen.findByText(label, { selector: '.quota-title small' })
  return title.closest('.quota-card') as HTMLElement
}

describe('Plans: OpenAI Platform cards', () => {
  beforeEach(() => {
    __resetPolledMemo()
    setActiveCurrency({ code: 'USD', symbol: '$', rate: 1 })
    getPlans.mockReset().mockResolvedValue(status)
    getQuota.mockReset()
    openExternal.mockReset().mockResolvedValue(undefined)
  })

  it('draws one card per key, each glyph lettered for its key', async () => {
    getQuota.mockResolvedValue([platformRow([
      account('personal', 'Personal', {}),
      account('business', 'Business', {}),
    ])])
    render(<Plans period="month" />)
    const personal = await cardFor('Personal')
    const business = await cardFor('Business')
    expect(personal).not.toBe(business)
    expect(personal.querySelector('.quota-title .provider-glyph')).toHaveAttribute('data-badge', 'P')
    expect(business.querySelector('.quota-title .provider-glyph')).toHaveAttribute('data-badge', 'B')
    expect(within(personal).getByText('OpenAI Platform', { exact: false })).toBeInTheDocument()
  })

  it('updates every key on refresh even when the first becomes unreachable', async () => {
    const personal = account('personal', 'Personal', {})
    const business = account('business', 'Business', {})
    const team = account('team', 'Team', {})
    getQuota.mockResolvedValueOnce([platformRow([personal, business, team])]).mockResolvedValue([{
      ...platformRow([
        { ...personal, connection: 'unreachable', available: false, spend: null, error: 'Timed out.' },
        { ...business, windows: [{ label: 'Monthly hard limit', usedPct: 60 }], ringKind: 'spend-limit',
          limit: { thresholdUsd: 200, enforcing: true }, spend: { monthToDateUsd: 120, todayUsd: 5 } },
        { ...team, connection: 'accessDenied', available: false, spend: null },
      ]),
      connection: 'transientFailure',
    }])
    const { rerender } = render(<Plans period="month" />)
    expect(await screen.findAllByText('connected')).toHaveLength(3)
    rerender(<Plans period="month" userRefreshToken={1} />)
    expect(await within(await cardFor('Personal')).findByText(/Timed out/)).toBeInTheDocument()
    expect(within(await cardFor('Business')).getByText('$120.00 of $200.00 this month')).toBeInTheDocument()
    expect(within(await cardFor('Team')).getByText('access denied')).toBeInTheDocument()
    expect(screen.queryByText(/\$0\.00/)).toBeNull()
  })

  it('fills the ring from the monthly limit and says what it is in USD', async () => {
    // A display currency never converts OpenAI's own figures: they must match the billing page.
    setActiveCurrency({ code: 'EUR', symbol: '€', rate: 0.5 })
    getQuota.mockResolvedValue([platformRow([account('personal', 'Personal', {
      windows: [{ label: 'Monthly hard limit', usedPct: 92.5, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() }],
      ringKind: 'spend-limit',
      spend: { monthToDateUsd: 92.5, todayUsd: 4.25 },
      limit: { thresholdUsd: 100, enforcing: true },
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Personal')
    expect(within(card).getByText('Monthly hard limit')).toBeInTheDocument()
    expect(within(card).getByTestId('quota-track-Monthly hard limit').querySelector('i')).toHaveClass('bad')
    expect(within(card).getByText('$92.50 of $100.00 this month')).toBeInTheDocument()
    expect(within(card).getByText('This month $92.50 · Today $4.25')).toBeInTheDocument()
    expect(within(card).getByText('OpenAI counts days in UTC.')).toBeInTheDocument()
    expect(within(card).queryByRole('button', { name: 'Enter balance' })).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Open billing' }))
    expect(openExternal).toHaveBeenCalledWith(BILLING)
  })

  it('marks a credits estimate as an estimate and never as exhausted', async () => {
    getQuota.mockResolvedValue([platformRow([account('personal', 'Personal', {
      windows: [{ label: 'Credits (est.)', usedPct: 97 }],
      ringKind: 'credits-estimate',
      spend: { monthToDateUsd: 40, todayUsd: 1 },
      credits: { anchorUsd: 50, asOf: '2026-10-25', spentSinceUsd: 48.5, remainingUsd: 1.5, expiresAt: '2027-10-25' },
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Personal')
    const track = within(card).getByTestId('quota-track-Credits (est.)').querySelector('i')!
    expect(track).toHaveClass('warn')
    expect(track).not.toHaveClass('bad')
    expect(within(card).getByText('≈ $1.50 left of $50.00')).toBeInTheDocument()
    expect(within(card).getByText(/^Your entry on Oct 25, 2026, minus \$48\.50 spent since\.$/)).toBeInTheDocument()
    expect(within(card).getByText('Your entry expires Oct 25, 2027.')).toBeInTheDocument()
    expect(within(card).getByText(/OpenAI has no balance API\. ChatGPT Pro and Business plans add monthly API credit grants/)).toBeInTheDocument()
  })

  it('holds an estimate spent past its entry at ≈99%, never a full bar reading 100% used', async () => {
    // A $1 entry with $5 spent since: the CLI reports the ring at 100.
    getQuota.mockResolvedValue([platformRow([account('personal', 'Personal', {
      windows: [{ label: 'Credits (est.)', usedPct: 100 }],
      ringKind: 'credits-estimate',
      spend: { monthToDateUsd: 5, todayUsd: 5 },
      credits: { anchorUsd: 1, asOf: '2026-10-29', spentSinceUsd: 5, remainingUsd: 0 },
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Personal')
    expect(within(card).getByText('≈99% used')).toBeInTheDocument()
    expect(within(card).queryByText(/100\s*%/)).toBeNull()
    const track = within(card).getByTestId('quota-track-Credits (est.)').querySelector('i')!
    expect(track.style.width).toBe('99%')
    expect(track).toHaveClass('warn')
    expect(within(card).getByText('≈ $0.00 left of $1.00')).toBeInTheDocument()
  })

  it('draws a real spend limit at its full figure', async () => {
    getQuota.mockResolvedValue([platformRow([account('personal', 'Personal', {
      windows: [{ label: 'Monthly hard limit', usedPct: 100 }],
      ringKind: 'spend-limit',
      spend: { monthToDateUsd: 100, todayUsd: 2 },
      limit: { thresholdUsd: 100, enforcing: true },
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Personal')
    expect(within(card).getByText('100% used')).toBeInTheDocument()
    expect(within(card).getByTestId('quota-track-Monthly hard limit').querySelector('i')).toHaveClass('bad')
  })

  it('shows spend alone without a limit or balance, and offers the balance entry', async () => {
    const onNavigate = vi.fn()
    getQuota.mockResolvedValue([platformRow([account('default', 'Default', { spend: { monthToDateUsd: 12.3, todayUsd: 0.4 } })])])
    render(<Plans period="month" onNavigate={onNavigate} />)
    const card = await cardFor('Default')
    expect(card.querySelector('.quota-windows')).toBeNull()
    expect(within(card).getByText('This month $12.30 · Today $0.40')).toBeInTheDocument()
    expect(within(card).getByText(/No monthly spend limit is set/)).toBeInTheDocument()
    fireEvent.click(within(card).getByRole('button', { name: 'Enter balance' }))
    expect(onNavigate).toHaveBeenCalledWith('settings', 'openai-platform')
  })

  it.each([
    { limitUnread: true as const },
    { notes: ["This key cannot read the organization's spend limit (HTTP 403), so no limit ring is shown."] },
    { notes: ['Today: $1.00', "Could not read the organization's spend limit (network error); no limit ring this time."] },
  ])('keeps spend and distinguishes an unread limit from an unset one with %o', async failure => {
    getQuota.mockResolvedValue([platformRow([account('business', 'Business', {
      spend: { monthToDateUsd: 20, todayUsd: 1 }, ...failure,
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Business')
    expect(within(card).getByText('This month $20.00 · Today $1.00')).toBeInTheDocument()
    expect(card).toHaveTextContent('Could not read the monthly spend limit.')
    expect(card).not.toHaveTextContent(/No monthly spend limit is set|\$0\.00/)
    expect(card.querySelector('.quota-windows')).toBeNull()
  })

  it('keeps the credits estimate visible alongside an unread limit', async () => {
    getQuota.mockResolvedValue([platformRow([account('business', 'Business', {
      notes: ["Could not read the organization's spend limit (HTTP 429); no limit ring this time."],
      windows: [{ label: 'Credits (est.)', usedPct: 30 }], ringKind: 'credits-estimate',
      credits: { anchorUsd: 100, asOf: '2026-10-25', spentSinceUsd: 30, remainingUsd: 70 },
      spend: { monthToDateUsd: 25, todayUsd: 2 },
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Business')
    expect(card).toHaveTextContent('≈ $70.00 left of $100.00')
    expect(card).toHaveTextContent('Could not read the monthly spend limit.')
  })

  it('does not infer an unset limit or zero spend from an incomplete report', async () => {
    getQuota.mockResolvedValue([platformRow([account('business', 'Business', { spend: null })])])
    render(<Plans period="month" />)
    const card = await cardFor('Business')
    expect(card).toHaveTextContent('Usage not read')
    expect(card).not.toHaveTextContent(/No monthly spend limit is set|\$0\.00/)
  })

  it('says a refused key needs an admin key and sends the user to Settings', async () => {
    const onNavigate = vi.fn()
    getQuota.mockResolvedValue([platformRow([account('project', 'Project', {
      available: false, connection: 'accessDenied', spend: null,
      error: 'Needs an organization Admin key (sk-admin-…) with Usage API: Read',
    })])])
    render(<Plans period="month" onNavigate={onNavigate} />)
    const card = await cardFor('Project')
    expect(within(card).getByText('Needs an organization Admin key (sk-admin-…) with Usage API: Read')).toBeInTheDocument()
    expect(within(card).getByText('access denied')).toBeInTheDocument()
    // Never a $0 for a key that read nothing.
    expect(card.textContent).not.toMatch(/\$0\.00/)
    fireEvent.click(within(card).getByRole('button', { name: 'Open settings' }))
    expect(onNavigate).toHaveBeenCalledWith('settings', 'openai-platform')
    expect(within(card).getByRole('button', { name: 'Open billing' })).toBeInTheDocument()
  })

  it('names the failure of a key OpenAI could not be reached for', async () => {
    getQuota.mockResolvedValue([platformRow([account('personal', 'Personal', {
      available: false, connection: 'unreachable', spend: null, error: 'Timed out.',
    })])])
    render(<Plans period="month" />)
    const card = await cardFor('Personal')
    expect(within(card).getByText("Couldn't reach OpenAI: Timed out.")).toBeInTheDocument()
    expect(within(card).getByText('unreachable')).toBeInTheDocument()
  })

  it('never opens a billing link that is not OpenAI\'s own page', async () => {
    getQuota.mockResolvedValue([platformRow([account('personal', 'Personal', { billingUrl: 'https://evil.example/billing' })])])
    render(<Plans period="month" />)
    const card = await cardFor('Personal')
    fireEvent.click(within(card).getByRole('button', { name: 'Open billing' }))
    expect(openExternal).toHaveBeenCalledWith(BILLING)
  })

  it('names the missing admin key, not a keychain, on a row without per-key detail', async () => {
    getQuota.mockResolvedValue([{ provider: 'openai-platform', connection: 'accessDenied', primary: null, details: [], planLabel: null, footerLines: [] }])
    render(<Plans period="month" />)
    expect(await screen.findByText('Needs an organization Admin key (sk-admin-…) with Usage API: Read')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'How to connect' }))
    expect(screen.getByText(/in Settings → OpenAI Platform\./)).toBeInTheDocument()
    expect(screen.queryByText(/keychain/i)).toBeNull()
  })

  it('falls back to the generic card while no key has been read yet', async () => {
    getQuota.mockResolvedValue([{ provider: 'openai-platform', connection: 'keychainUnchecked', primary: null, details: [], planLabel: null, footerLines: [] }])
    render(<Plans period="month" />)
    expect(await screen.findByText('CodeBurn has not read your OpenAI Platform login yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Check now' })).toBeInTheDocument()
  })
})
