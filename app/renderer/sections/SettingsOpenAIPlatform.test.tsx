// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ToastHost } from '../components/ToastHost'
import { __resetPolledMemo } from '../hooks/usePolled'
import { localDayKey } from '../lib/openaiPlatform'
import type { ActionResult, PlatformBalanceList, PlatformKeyList } from '../lib/types'
import { Settings } from './Settings'
import { OpenAIPlatformPane } from './SettingsOpenAIPlatform'

const mocks = vi.hoisted(() => ({
  platformKeyList: vi.fn<() => Promise<PlatformKeyList>>(),
  platformKeySet: vi.fn<(label: string, key: string) => Promise<ActionResult>>(),
  platformKeyRemove: vi.fn<(id: string) => Promise<ActionResult>>(),
  platformBalanceList: vi.fn<() => Promise<PlatformBalanceList>>(),
  platformBalanceSet: vi.fn<(id: string, amount: string, asOf?: string, expires?: string) => Promise<ActionResult>>(),
  platformBalanceRemove: vi.fn<(id: string) => Promise<ActionResult>>(),
  openExternal: vi.fn<(url: string) => Promise<void>>(),
  companionStatus: vi.fn(),
}))
vi.mock('../lib/ipc', async orig => {
  const actual = await orig<typeof import('../lib/ipc')>()
  return { ...actual, codeburn: mocks }
})

// A fake key in the shape OpenAI issues. Nothing here is a real credential.
const FAKE_KEY = 'sk-admin-test-0123456789abcdefABCDEF'

const keys: PlatformKeyList = {
  keys: [
    { id: 'personal', label: 'Personal', keyHash: 'a1b2c3d4e5f6', kind: 'admin', source: 'store', storage: 'keychain' },
    { id: 'project', label: 'Project', keyHash: '0f0f0f0f0f0f', kind: 'project', source: 'store', storage: 'file' },
    { id: 'default', label: 'Default', keyHash: '123456abcdef', kind: 'admin', source: 'env' },
  ],
}
const balances: PlatformBalanceList = {
  balances: [
    { id: 'personal', label: 'Personal', amountUsd: 50, asOf: '2026-10-25', expiresAt: '2027-10-25' },
    { id: 'old', label: 'Old', amountUsd: 5, asOf: '2026-01-02' },
  ],
}
const ok = (stdout: string): ActionResult => ({ ok: true, stdout, stderr: '', code: 0 })

function renderPane() {
  return render(<><ToastHost /><OpenAIPlatformPane refreshToken={0} /></>)
}

describe('Settings → OpenAI Platform', () => {
  beforeEach(() => {
    __resetPolledMemo()
    Object.values(mocks).forEach(mock => mock.mockReset())
    mocks.platformKeyList.mockResolvedValue(keys)
    mocks.platformBalanceList.mockResolvedValue(balances)
    mocks.platformKeySet.mockResolvedValue(ok('Saved OpenAI Platform key "Business" (admin key, sha256 9a8b7c6d5e4f)'))
    mocks.platformKeyRemove.mockResolvedValue(ok('Removed'))
    mocks.platformBalanceSet.mockResolvedValue(ok('Saved'))
    mocks.platformBalanceRemove.mockResolvedValue(ok('Removed'))
    mocks.openExternal.mockResolvedValue(undefined)
    mocks.companionStatus.mockResolvedValue({ supported: false, menuBar: false })
  })

  it('lists every key by its metadata, lettered, and keeps env keys where they were set', async () => {
    renderPane()
    const personal = await screen.findByTestId('platform-key-personal')
    expect(personal.querySelector('.provider-glyph')).toHaveAttribute('data-badge', 'PE')
    expect(screen.getByTestId('platform-key-project').querySelector('.provider-glyph')).toHaveAttribute('data-badge', 'PR')
    expect(screen.getByTestId('platform-key-default').querySelector('.provider-glyph')).toHaveAttribute('data-badge', 'D')
    expect(within(personal).getByText(/Admin key/)).toBeInTheDocument()
    expect(within(personal).getByText('sha256 a1b2c3d4e5f6')).toBeInTheDocument()
    expect(within(personal).getByText(/Encrypted on this device/)).toBeInTheDocument()
    expect(within(personal).getByText('$50.00 on Oct 25, 2026, expires Oct 25, 2027')).toBeInTheDocument()
    expect(within(personal).getByRole('button', { name: 'Remove key' })).toBeInTheDocument()
    expect(within(personal).getByRole('button', { name: 'Remove balance' })).toBeInTheDocument()

    const project = screen.getByTestId('platform-key-project')
    expect(within(project).getByText(/Unencrypted file on this device/)).toBeInTheDocument()
    expect(within(project).queryByText(/Encrypted on this device/)).toBeNull()
    expect(within(project).getByText(/A project key cannot read organization usage/)).toBeInTheDocument()
    expect(within(project).getByText('Not entered')).toBeInTheDocument()

    const env = screen.getByTestId('platform-key-default')
    expect(within(env).getByText(/From an environment variable/)).toBeInTheDocument()
    expect(within(env).queryByRole('button', { name: 'Remove key' })).toBeNull()

    // A balance whose key is gone is still listed, so it can be removed.
    expect(screen.getByText('Old')).toBeInTheDocument()
    expect(screen.getByText(/no key with this label/)).toBeInTheDocument()
  })

  it('sends a new key once, empties the field at once, and re-reads the list', async () => {
    const user = userEvent.setup()
    const { container } = renderPane()
    await screen.findByTestId('platform-key-personal')
    await user.type(screen.getByLabelText('Label'), 'Business')
    const field = screen.getByLabelText('Admin key') as HTMLInputElement
    expect(field.type).toBe('password')
    expect(field).toHaveAttribute('autocomplete', 'off')
    await user.type(field, FAKE_KEY)
    await user.click(screen.getByRole('button', { name: 'Save key' }))

    expect(mocks.platformKeySet).toHaveBeenCalledTimes(1)
    expect(mocks.platformKeySet).toHaveBeenCalledWith('Business', FAKE_KEY)
    expect(field.value).toBe('')
    expect(await screen.findByText('Saved OpenAI Platform key "Business" (admin key, sha256 9a8b7c6d5e4f)')).toBeInTheDocument()
    expect((screen.getByLabelText('Label') as HTMLInputElement).value).toBe('')
    await waitFor(() => expect(mocks.platformKeyList).toHaveBeenCalledTimes(2))
    expect(container.innerHTML).not.toContain(FAKE_KEY)
  })

  it('shows the CLI refusal beside the form and never keeps the key on screen', async () => {
    mocks.platformKeySet.mockResolvedValue({ ok: false, stdout: '', stderr: 'An OpenAI key starts with "sk-".', code: 1 })
    const user = userEvent.setup()
    const { container } = renderPane()
    await screen.findByTestId('platform-key-personal')
    await user.type(screen.getByLabelText('Label'), 'Work')
    await user.type(screen.getByLabelText('Admin key'), FAKE_KEY)
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('An OpenAI key starts with "sk-".')
    expect((screen.getByLabelText('Admin key') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Label') as HTMLInputElement).value).toBe('Work')
    expect(container.innerHTML).not.toContain(FAKE_KEY)
  })

  it('checks the label and the key prefix before anything leaves the page', async () => {
    const user = userEvent.setup()
    renderPane()
    await screen.findByTestId('platform-key-personal')
    await user.type(screen.getByLabelText('Label'), '-flag')
    await user.type(screen.getByLabelText('Admin key'), FAKE_KEY)
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Use up to 32 letters, numbers, spaces, dashes or underscores.')
    expect((screen.getByLabelText('Admin key') as HTMLInputElement).value).toBe('')

    await user.clear(screen.getByLabelText('Label'))
    await user.type(screen.getByLabelText('Label'), 'Work')
    await user.type(screen.getByLabelText('Admin key'), 'not-a-key')
    await user.click(screen.getByRole('button', { name: 'Save key' }))
    expect(screen.getByRole('alert')).toHaveTextContent('An OpenAI API key starts with "sk-".')
    expect(mocks.platformKeySet).not.toHaveBeenCalled()
  })

  it('removes a stored key after the inline confirm', async () => {
    const user = userEvent.setup()
    renderPane()
    const personal = await screen.findByTestId('platform-key-personal')
    await user.click(within(personal).getByRole('button', { name: 'Remove key' }))
    await user.click(within(personal).getByRole('button', { name: 'Confirm' }))
    expect(mocks.platformKeyRemove).toHaveBeenCalledWith('personal')
    await waitFor(() => expect(mocks.platformKeyList).toHaveBeenCalledTimes(2))
  })

  it('enters a balance dated today by default, with an optional expiry', async () => {
    const user = userEvent.setup()
    renderPane()
    const project = await screen.findByTestId('platform-key-project')
    await user.click(within(project).getByRole('button', { name: 'Enter balance' }))
    expect((within(project).getByLabelText('As of') as HTMLInputElement).value).toBe(localDayKey())
    await user.type(within(project).getByLabelText('Balance in USD'), '25.50')
    fireEvent.change(within(project).getByLabelText('Expires'), { target: { value: '2027-01-01' } })
    await user.click(within(project).getByRole('button', { name: 'Save balance' }))
    expect(mocks.platformBalanceSet).toHaveBeenCalledWith('project', '25.50', localDayKey(), '2027-01-01')
    await waitFor(() => expect(within(project).queryByLabelText('Balance in USD')).toBeNull())
  })

  it('updates an entry from its own day, so changing only the expiry keeps the estimate anchored', async () => {
    const user = userEvent.setup()
    renderPane()
    const personal = await screen.findByTestId('platform-key-personal')
    await user.click(within(personal).getByRole('button', { name: 'Update' }))
    expect((within(personal).getByLabelText('Balance in USD') as HTMLInputElement).value).toBe('50')
    expect((within(personal).getByLabelText('As of') as HTMLInputElement).value).toBe('2026-10-25')
    fireEvent.change(within(personal).getByLabelText('Expires'), { target: { value: '2027-12-31' } })
    await user.click(within(personal).getByRole('button', { name: 'Save balance' }))
    expect(mocks.platformBalanceSet).toHaveBeenCalledWith('personal', '50', '2026-10-25', '2027-12-31')
  })

  it('refuses an amount or a date that is not one', async () => {
    const user = userEvent.setup()
    renderPane()
    const project = await screen.findByTestId('platform-key-project')
    await user.click(within(project).getByRole('button', { name: 'Enter balance' }))
    await user.type(within(project).getByLabelText('Balance in USD'), '-5')
    await user.click(within(project).getByRole('button', { name: 'Save balance' }))
    expect(within(project).getByRole('alert')).toHaveTextContent('Enter a positive amount in USD')
    await user.clear(within(project).getByLabelText('Balance in USD'))
    await user.type(within(project).getByLabelText('Balance in USD'), '10')
    fireEvent.change(within(project).getByLabelText('As of'), { target: { value: '' } })
    await user.click(within(project).getByRole('button', { name: 'Save balance' }))
    expect(within(project).getByRole('alert')).toHaveTextContent('Pick a real date.')
    expect(mocks.platformBalanceSet).not.toHaveBeenCalled()
  })

  it('updates and removes only the second of two keys displayed as Default', async () => {
    mocks.platformKeyList.mockResolvedValue({ keys: [
      { id: 'default', label: 'Default', keyHash: '123456abcdef', kind: 'admin', source: 'env' },
      { id: 'default-2', label: 'Default', keyHash: 'fedcba654321', kind: 'admin', source: 'env' },
    ] })
    mocks.platformBalanceList.mockResolvedValue({ balances: [
      { id: 'default', label: 'Default', amountUsd: 10, asOf: '2026-01-03' },
      { id: 'default-2', label: 'Default', amountUsd: 50, asOf: '2026-01-04' },
    ] })
    const user = userEvent.setup()
    renderPane()
    const second = within(await screen.findByTestId('platform-key-default-2'))
    expect(screen.getAllByText('Default')).toHaveLength(2)
    await user.click(second.getByRole('button', { name: 'Update' }))
    const amount = second.getByLabelText('Balance in USD')
    await user.clear(amount)
    await user.type(amount, '75')
    await user.click(second.getByRole('button', { name: 'Save balance' }))
    await user.click(await second.findByRole('button', { name: 'Remove balance' }))
    expect(mocks.platformBalanceSet.mock.calls).toEqual([['default-2', '75', '2026-01-04', undefined]])
    expect(mocks.platformBalanceRemove.mock.calls).toEqual([['default-2']])
  })

  it('removes an orphaned balance by its own id', async () => {
    const user = userEvent.setup()
    mocks.platformBalanceList.mockResolvedValue({ balances: [
      { id: 'default-2', label: 'Default', amountUsd: 5, asOf: '2026-01-02' },
    ] })
    renderPane()
    await screen.findByText(/no key with this label/)
    await user.click(screen.getByRole('button', { name: 'Remove balance' }))
    expect(mocks.platformBalanceRemove).toHaveBeenCalledWith('default-2')
  })

  it('keeps a legacy balance separate from a new key with the same numbered id', async () => {
    const user = userEvent.setup()
    mocks.platformKeyList.mockResolvedValue({ keys: [
      { id: 'default-2', label: 'Default 2', keyHash: '123456abcdef', kind: 'admin', source: 'env' },
    ] })
    mocks.platformBalanceList.mockResolvedValue({ balances: [
      { id: 'default-2', label: 'Default 2', amountUsd: 100, asOf: '2026-01-02', needsConfirmation: true },
    ] })
    renderPane()
    await screen.findByText(/unassigned balance/)
    const row = within(await screen.findByTestId('platform-key-default-2'))
    expect(row.getByText('Not entered')).toBeInTheDocument()
    expect(row.queryByText(/100\.00/)).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Remove balance' }))
    expect(mocks.platformBalanceRemove).toHaveBeenCalledWith('default-2')
  })

  it('points at the CLI on a host that does not carry key entry', () => {
    const { platformKeyList, platformBalanceList } = mocks
    delete (mocks as Partial<typeof mocks>).platformKeyList
    delete (mocks as Partial<typeof mocks>).platformBalanceList
    try {
      renderPane()
      expect(screen.getByText(/codeburn platform-key set <label>/)).toBeInTheDocument()
      expect(screen.queryByLabelText('Admin key')).toBeNull()
    } finally {
      Object.assign(mocks, { platformKeyList, platformBalanceList })
    }
  })

  it('is a Settings rail entry of its own', async () => {
    const user = userEvent.setup()
    render(<Settings period="month" initialPane="openai-platform" />)
    expect(await screen.findByTestId('platform-key-personal')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'OpenAI Platform' })).toHaveAttribute('aria-current', 'page')
    await user.click(screen.getByRole('button', { name: 'Open billing' }))
    expect(mocks.openExternal).toHaveBeenCalledWith('https://platform.openai.com/settings/organization/billing/overview')
  })
})
