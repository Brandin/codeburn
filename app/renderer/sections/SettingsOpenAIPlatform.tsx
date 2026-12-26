// Settings → OpenAI Platform: the organization admin keys CodeBurn reads API
// spend with, and the credit balance entries its estimate starts from.
//
// The CLI owns both. Keys sit in its local store (the tray and the CLI read
// the same one), so this pane lists metadata only and hands a new key to the
// main process exactly once, which passes it to `codeburn platform-key set` on
// stdin. The field is emptied the moment the key is sent, whatever the answer.

import { useState } from 'react'

import { cliErrorDisplay, CliErrorText } from '../components/CliErrorPanel'
import { ConfirmButton } from '../components/ConfirmButton'
import { ProviderAccountGlyph } from '../components/ProviderAccountGlyph'
import { usePolled } from '../hooks/usePolled'
import { t } from '../i18n'
import { accountBadges } from '../lib/accountBadge'
import { codeburn, normalizeCliError } from '../lib/ipc'
import { entryDay, localDayKey, PLATFORM_BILLING_URL, platformUsd, validAmount, validDay, validKeyLabel } from '../lib/openaiPlatform'
import { showToast } from '../lib/toast'
import type { ActionResult, CliError, PlatformBalanceList, PlatformBalanceRow, PlatformKeyList, PlatformKeyRow } from '../lib/types'

const KIND_LABEL: Record<PlatformKeyRow['kind'], string> = {
  admin: 'platform.keys.kind.admin',
  project: 'platform.keys.kind.project',
  other: 'platform.keys.kind.other',
}

function ErrorText({ error }: { error: CliError }) {
  if (error.kind === 'not-found') return <p className="set-cap">{cliErrorDisplay(error).title}</p>
  return <CliErrorText error={error} />
}

/** The answer to a click, toasted: the CLI's own line on success, its stderr
 *  (or the fallback) on failure. */
function report(result: ActionResult, fallback: string): boolean {
  if (!result.ok) {
    showToast(result.stderr.trim() || fallback, 'error')
    return false
  }
  showToast(result.stdout.trim() || fallback, 'ok')
  return true
}

const rejected = (fallback: string) => (err: unknown) => { showToast(normalizeCliError(err).message || fallback, 'error') }

export function OpenAIPlatformPane({ refreshToken, onConfigMutated }: { refreshToken: number; onConfigMutated?: () => void }) {
  // The IDE host does not forward key entry; its pane says where keys are kept.
  const supported = typeof codeburn.platformKeyList === 'function' && typeof codeburn.platformBalanceList === 'function'
  const [nonce, setNonce] = useState(0)
  // Read on open and after a change only: nothing else moves these lists.
  const keys = usePolled<PlatformKeyList>(() => codeburn.platformKeyList!(), [refreshToken, nonce], { enabled: supported, intervalMs: null })
  const balances = usePolled<PlatformBalanceList>(() => codeburn.platformBalanceList!(), [refreshToken, nonce], { enabled: supported, intervalMs: null })
  const changed = () => {
    setNonce(value => value + 1)
    onConfigMutated?.()
  }

  const header = <div><h3 className="set-h">{t('platform.settings.heading')}</h3><p className="set-sub">{t('platform.settings.subtitle')}</p></div>
  if (!supported) {
    return <section className="set-p on">{header}<div className="card"><div className="about-sec set-last-sec"><p className="set-cap">{t('platform.ide.unavailable')}</p></div></div></section>
  }

  const rows = Array.isArray(keys.data?.keys) ? keys.data!.keys : []
  const entries = Array.isArray(balances.data?.balances) ? balances.data!.balances : []
  const badges = accountBadges(rows)
  const byId = new Map(entries.filter(entry => !entry.needsConfirmation).map(entry => [entry.id, entry]))
  // An entry outlives its key (the key was removed, or its variable unset).
  const orphans = entries.filter(entry => entry.needsConfirmation || !rows.some(row => row.id === entry.id))

  return (
    <section className="set-p on">
      {header}
      <div className="card">
        <div className="about-sec">
          <div className="about-sec-h">{t('platform.keys.heading')}</div>
          {keys.error && !keys.data
            ? <ErrorText error={keys.error} />
            : !keys.data
            ? <p className="set-cap">{t('platform.keys.loading')}</p>
            : rows.length === 0
            ? <p className="set-cap">{t('platform.keys.empty')}</p>
            : rows.map(row => <KeyRow key={row.id} row={row} badge={badges[row.id]!} balance={byId.get(row.id)} onChanged={changed} />)}
          {orphans.map(entry => <OrphanBalanceRow key={entry.id} entry={entry} onChanged={changed} />)}
          {balances.error && !balances.data ? <ErrorText error={balances.error} /> : null}
        </div>
        <div className="about-sec set-last-sec">
          <AddKeyForm onSaved={changed} />
        </div>
      </div>
      <p className="set-cap">
        {t('platform.balance.hint')}{' '}
        <button type="button" className="set-text-button" onClick={() => { void codeburn.openExternal(PLATFORM_BILLING_URL) }}>{t('platform.action.billing')}</button>
      </p>
    </section>
  )
}

function KeyRow({ row, badge, balance, onChanged }: { row: PlatformKeyRow; badge: string; balance?: PlatformBalanceRow; onChanged: () => void }) {
  const [editing, setEditing] = useState(false)
  // Two environment keys can both display as "Default". Only the id identifies the row.
  const remove = () => {
    void codeburn.platformKeyRemove!(row.id)
      .then(result => { if (report(result, t('platform.keys.removed'))) onChanged() })
      .catch(rejected(t('platform.keys.failed')))
  }
  const removeBalance = () => {
    void codeburn.platformBalanceRemove!(row.id)
      .then(result => { if (report(result, t('platform.balance.removed'))) onChanged() })
      .catch(rejected(t('platform.balance.failed')))
  }
  const warning = row.kind === 'project' ? t('platform.keys.projectWarning') : row.kind === 'other' ? t('platform.keys.otherWarning') : null
  const storage = row.source === 'env' ? t('platform.keys.fromEnv')
    : row.storage === 'file' ? t('platform.keys.file')
    : row.storage ? t('platform.keys.stored') : t('platform.keys.local')
  return (
    <div className="platform-key" data-testid={`platform-key-${row.id}`}>
      <div className="about-row">
        <ProviderAccountGlyph provider="openai-platform" badge={badge} />
        <span className="tx">
          {row.label}
          <small>{t(KIND_LABEL[row.kind] ?? KIND_LABEL.other)} · <span className="set-mono">{t('platform.keys.hash', { hash: row.keyHash })}</span> · {storage}</small>
          {warning ? <small className="platform-warn">{warning}</small> : null}
        </span>
        <span className="r">
          {/* A key from the environment is removed where it was set. */}
          {row.source === 'store' ? <ConfirmButton label={t('platform.keys.remove')} prompt={t('settings.confirm.removePrompt')} onConfirm={remove} /> : null}
        </span>
      </div>
      <div className="about-row platform-balance-row">
        <span className="tx">
          {t('platform.balance.heading')}
          <small>{balance ? balanceLine(balance) : t('platform.balance.none')}</small>
        </span>
        <span className="r">
          {balance && !editing ? <button type="button" className="set-text-button" onClick={removeBalance}>{t('platform.balance.remove')}</button> : null}
          {!editing ? <button type="button" className="btnp" onClick={() => setEditing(true)}>{balance ? t('platform.balance.update') : t('platform.balance.set')}</button> : null}
        </span>
      </div>
      {editing ? <BalanceForm id={row.id} current={balance} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged() }} /> : null}
    </div>
  )
}

function balanceLine(entry: PlatformBalanceRow): string {
  const base = { amount: platformUsd(entry.amountUsd), date: entryDay(entry.asOf) }
  return entry.expiresAt
    ? t('platform.balance.entryExpires', { ...base, expires: entryDay(entry.expiresAt) })
    : t('platform.balance.entry', base)
}

function OrphanBalanceRow({ entry, onChanged }: { entry: PlatformBalanceRow; onChanged: () => void }) {
  const remove = () => {
    void codeburn.platformBalanceRemove!(entry.id)
      .then(result => { if (report(result, t('platform.balance.removed'))) onChanged() })
      .catch(rejected(t('platform.balance.failed')))
  }
  return (
    <div className="about-row platform-balance-row">
      <span className="tx">{entry.label}<small>{balanceLine(entry)} · {entry.needsConfirmation ? t('platform.balance.unassigned') : t('platform.balance.noKey')}</small></span>
      <span className="r"><button type="button" className="set-text-button" onClick={remove}>{t('platform.balance.remove')}</button></span>
    </div>
  )
}

function AddKeyForm({ onSaved }: { onSaved: () => void }) {
  const [label, setLabel] = useState('')
  const [key, setKey] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const save = async () => {
    const secret = key.trim()
    // Emptied before anything else, so a refused key is not left on screen
    // either; pasting again is the cost of never holding it longer than this.
    setKey('')
    if (!validKeyLabel(label)) { setError(t('platform.keys.add.badLabel')); return }
    if (!secret.startsWith('sk-')) { setError(t('platform.keys.add.badKey')); return }
    setError('')
    setSaving(true)
    try {
      const result = await codeburn.platformKeySet!(label.trim(), secret)
      if (!result.ok) { setError(result.stderr.trim() || t('platform.keys.failed')); return }
      showToast(result.stdout.trim() || t('platform.keys.saved'), 'ok')
      // The CLI saves a key that is not an admin key, and says so on stderr.
      if (result.stderr.trim()) setError(result.stderr.trim())
      setLabel('')
      onSaved()
    } catch (err) {
      setError(normalizeCliError(err).message || t('platform.keys.failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <div className="about-sec-h">{t('platform.keys.add.heading')}</div>
      <form className="set-filter-form platform-key-form" onSubmit={event => { event.preventDefault(); void save() }}>
        <input
          aria-label={t('platform.keys.add.label')}
          className="set-input platform-key-label"
          placeholder={t('platform.keys.add.labelPlaceholder')}
          value={label}
          maxLength={32}
          onChange={event => setLabel(event.target.value)}
        />
        <input
          aria-label={t('platform.keys.add.key')}
          className="set-input set-mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk-admin-…"
          value={key}
          onChange={event => setKey(event.target.value)}
        />
        <button type="submit" className="btnp btnp-primary" disabled={saving || !label.trim() || !key.trim()}>
          {saving ? t('platform.keys.add.saving') : t('platform.keys.add.save')}
        </button>
      </form>
      {error ? <p className="set-action-msg error" role="alert">{error}</p> : null}
      <p className="set-cap">{t('platform.keys.add.hint')}</p>
    </>
  )
}

function BalanceForm({ id, current, onCancel, onSaved }: { id: string; current?: PlatformBalanceRow; onCancel: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState(current ? String(current.amountUsd) : '')
  // An update starts from the entry's own day: re-dating it would drop the
  // spend since that day from the estimate. A new entry starts from today.
  const [asOf, setAsOf] = useState(() => current?.asOf ?? localDayKey())
  const [expires, setExpires] = useState(current?.expiresAt ?? '')
  const [error, setError] = useState('')

  const save = () => {
    if (!validAmount(amount)) { setError(t('platform.balance.badAmount')); return }
    if (!validDay(asOf) || (expires !== '' && !validDay(expires))) { setError(t('platform.balance.badDate')); return }
    setError('')
    void codeburn.platformBalanceSet!(id, amount.trim(), asOf, expires || undefined)
      .then(result => {
        if (!result.ok) { setError(result.stderr.trim() || t('platform.balance.failed')); return }
        showToast(result.stdout.trim() || t('platform.balance.saved'), 'ok')
        onSaved()
      })
      .catch(err => setError(normalizeCliError(err).message || t('platform.balance.failed')))
  }

  return (
    <>
      <form className="set-price-form platform-balance-form" onSubmit={event => { event.preventDefault(); save() }}>
        <input aria-label={t('platform.balance.amount')} className="set-input" type="text" inputMode="decimal" placeholder={t('platform.balance.amount')} value={amount} onChange={event => setAmount(event.target.value)} />
        <label className="platform-date">{t('platform.balance.asOf')}<input aria-label={t('platform.balance.asOf')} className="set-input" type="date" value={asOf} onChange={event => setAsOf(event.target.value)} /></label>
        <label className="platform-date">{t('platform.balance.expires')}<input aria-label={t('platform.balance.expires')} className="set-input" type="date" value={expires} onChange={event => setExpires(event.target.value)} /></label>
        <button type="button" className="set-text-button" onClick={onCancel}>{t('settings.confirm.cancel')}</button>
        <button type="submit" className="btnp btnp-primary">{t('platform.balance.save')}</button>
      </form>
      {error ? <p className="set-action-msg error" role="alert">{error}</p> : null}
    </>
  )
}
