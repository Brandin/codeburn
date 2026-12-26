import { useCallback, useEffect, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'

import type { QuotaState } from '../lib/quota'
import { accountBadges } from '../lib/accounts'
import {
  ACCESS_DENIED_MESSAGE,
  ADMIN_KEYS_URL,
  BILLING_URL,
  OPENAI_PLATFORM_ID,
  accountProblem,
  summaryLines,
  type PlatformAccount,
} from '../lib/openaiPlatform'
import {
  LABEL_SUGGESTIONS,
  isValidAmount,
  isValidDay,
  isValidKeyId,
  isValidLabel,
  kindLabel,
  labelId,
  listPlatformBalances,
  listPlatformKeys,
  localDay,
  removePlatformBalance,
  removePlatformKey,
  savePlatformBalance,
  savePlatformKey,
  suggestedLabel,
  type PlatformBalance,
  type PlatformKey,
  type PlatformOutcome,
} from '../lib/platformKeys'
import { BadgedGlyph } from '../providerIcons'
import { ArrowUpRight } from '../components/Icons'
import { Field, Group, Note, Pane, Row } from './controls'

/// Settings, Providers, OpenAI Platform. Unlike every other provider pane there is a
/// credential to enter here: an organization Admin key per OpenAI org. The keys live in the
/// codeburn CLI's own encrypted store, so the CLI, this tray and the desktop app all read the
/// same ones; this window only ever sees a label, a kind and a short hash.
///
/// OpenAI publishes no prepaid-balance API, so a balance the reader types in is the only way
/// to draw a credits ring, and it is always labelled as an estimate.

type Feedback = { tone: 'ok' | 'warn' | 'error'; text: string }

function outcomeFeedback(outcome: PlatformOutcome): Feedback[] {
  return [
    { tone: 'ok', text: outcome.message || 'Saved.' },
    ...(outcome.warning ? [{ tone: 'warn' as const, text: outcome.warning }] : []),
  ]
}

function FeedbackNotes({ results }: { results: Feedback[] }) {
  if (results.length === 0) return null
  return (
    <>
      {results.map(result => (
        <Note key={result.text}>
          <span className={result.tone === 'error' ? 'stg-error' : result.tone === 'warn' ? 'stg-warn' : 'stg-ok'}>
            {result.text}
          </span>
        </Note>
      ))}
    </>
  )
}

export function OpenAIPlatformPane({ quota }: { quota: QuotaState }) {
  const [keys, setKeys] = useState<PlatformKey[] | null>(null)
  const [balances, setBalances] = useState<PlatformBalance[]>([])
  const [listError, setListError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      const [nextKeys, nextBalances] = await Promise.all([listPlatformKeys(), listPlatformBalances()])
      setKeys(nextKeys)
      setBalances(nextBalances)
      setListError(null)
    } catch (err) {
      setKeys(current => current ?? [])
      setListError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  // Rust says so after every change made through it, and the quota store listens for the
  // same event, so a save here needs no reload of its own.
  useEffect(() => {
    void reload()
    const unlisten = listen('codeburn://platform-keys-changed', () => { void reload() })
    return () => { void unlisten.then(fn => fn()) }
  }, [reload])

  const listed = keys ?? []
  const badges = listed.length > 1 ? accountBadges(listed) : {}
  const accountOf = (key: PlatformKey) => quota.platformAccounts.find(account => account.id === key.id) ?? null

  return (
    <Pane>
      <Group
        title="Admin keys"
        footer="Stored by the codeburn CLI, encrypted for this Windows account with DPAPI, and shared with the desktop app and the CLI itself. OPENAI_ADMIN_KEY and OPENAI_ADMIN_KEY_<LABEL> environment variables still work and win over a stored key with the same label."
      >
        {keys === null ? (
          <Note>Reading keys...</Note>
        ) : listed.length === 0 ? (
          <Note>No admin key yet. Add one below to read your organization's spend.</Note>
        ) : (
          listed.map(key => (
            <KeyRow key={key.id} entry={key} badge={badges[key.id]} account={accountOf(key)} />
          ))
        )}
        {listError && <Note><span className="stg-error">{listError}</span></Note>}
      </Group>

      <AddKey keys={listed} />

      {listed.length > 0 && (
        <Group
          title="Credit balance"
          footer="OpenAI has no API for a prepaid credit balance, so CodeBurn can only estimate it: the amount you enter, minus the spend OpenAI reports since that date. An organization with a monthly spend limit shows that limit instead. Since 28 October 2026, ChatGPT Pro and Business subscribers also get monthly API credit grants that expire and are spent before purchased credits, so the estimate can run low. The billing page has the real balance."
        >
          {balances.filter(balance => balance.needsConfirmation).map(balance => (
            <Note key={balance.id}>
              Unassigned balance for {balance.label} (${balance.amountUsd.toFixed(2)} on {balance.asOf}). Enter it again for the correct key.
            </Note>
          ))}
          {listed.map(key => (
            <BalanceRow
              key={key.id}
              entry={key}
              balance={balances.find(balance => !balance.needsConfirmation && balance.id === key.id) ?? null}
              account={accountOf(key)}
            />
          ))}
        </Group>
      )}

      <Group title="OpenAI">
        <button type="button" className="stg-link-row" onClick={() => { void openUrl(ADMIN_KEYS_URL) }}>
          <span className="stg-row-label">Create an Admin key</span>
          <span className="stg-link-arrow"><ArrowUpRight size={11} /></span>
        </button>
        <button type="button" className="stg-link-row" onClick={() => { void openUrl(BILLING_URL) }}>
          <span className="stg-row-label">Open billing</span>
          <span className="stg-link-arrow"><ArrowUpRight size={11} /></span>
        </button>
      </Group>

      <Group title="How it works">
        <Note>
          OpenAI Platform spend comes from the organization Costs and Usage APIs, one admin key per
          organization. Only an Admin key (sk-admin-...) with Usage API: Read can read them; a project
          key is refused. A key you save here goes to the codeburn CLI on its standard input, never on
          a command line or in a log, and the CLI encrypts it before it touches the disk. OpenAI
          Platform spend stays out of the All total unless platform totals are turned on in the CLI,
          because local tools may already report the same calls.
        </Note>
      </Group>
    </Pane>
  )
}

function KeyRow({ entry, badge, account }: {
  entry: PlatformKey
  badge?: string
  account: PlatformAccount | null
}) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<Feedback[]>([])

  const remove = async () => {
    if (!confirming) {
      setConfirming(true)
      return
    }
    setBusy(true)
    setResults([])
    try {
      setResults(outcomeFeedback(await removePlatformKey(entry.id)))
    } catch (err) {
      setResults([{ tone: 'error', text: err instanceof Error ? err.message : String(err) }])
    } finally {
      setBusy(false)
      setConfirming(false)
    }
  }

  const facts = [kindLabel(entry.kind), `sha256 ${entry.keyHash}`, entry.source === 'env' ? 'from the environment' : 'stored']
  const problem = account ? accountProblem(account) : null
  // A project key is refused by the Usage API whatever OpenAI answered this time.
  const refusal = problem ?? (entry.kind === 'project' ? ACCESS_DENIED_MESSAGE : null)
  const status = refusal ?? (account ? summaryLines(account).join(' · ') : null)

  return (
    <>
      <Row
        label={
          <span className="stg-provider">
            <BadgedGlyph id={OPENAI_PLATFORM_ID} size={15} badge={badge} />
            {entry.label}
          </span>
        }
        hint={
          <>
            <span className="stg-path">{facts.join(' · ')}</span>
            {status && <><br /><span className={refusal ? 'stg-error' : undefined}>{status}</span></>}
            {entry.source === 'env' && (
              <><br />Set by an OPENAI_ADMIN_KEY variable, so it is read-only here. Change or remove it where it is set.</>
            )}
          </>
        }
        control={entry.source === 'store' ? (
          <>
            {confirming && (
              <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
            )}
            <button type="button" className="btn" disabled={busy} onClick={() => { void remove() }} aria-label={`Remove the ${entry.label} key`}>
              {confirming ? 'Remove key' : 'Remove'}
            </button>
          </>
        ) : undefined}
      />
      <FeedbackNotes results={results} />
    </>
  )
}

function AddKey({ keys }: { keys: PlatformKey[] }) {
  const [label, setLabel] = useState(() => suggestedLabel(keys))
  const [touched, setTouched] = useState(false)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<Feedback[]>([])

  // Follow the list until the reader types a label of their own, so the field offers the
  // next free suggestion rather than one that would replace a key.
  useEffect(() => {
    if (!touched) setLabel(suggestedLabel(keys))
  }, [keys, touched])

  const trimmedLabel = label.trim()
  const existing = keys.find(key => key.id === labelId(trimmedLabel)) ?? null
  const labelOk = isValidLabel(trimmedLabel)

  const save = async () => {
    // The field is emptied before the answer, whatever it is: the key is not kept in this
    // window any longer than the hand-off takes.
    const key = draft
    setDraft('')
    setBusy(true)
    setResults([])
    try {
      setResults(outcomeFeedback(await savePlatformKey(trimmedLabel, key)))
      setTouched(false)
    } catch (err) {
      setResults([{ tone: 'error', text: err instanceof Error ? err.message : String(err) }])
    } finally {
      setBusy(false)
    }
  }

  return (
    <Group
      title={existing ? 'Replace a key' : 'Add a key'}
      footer="Paste an organization Admin key from the Admin keys page. One key per organization; give each a label such as Personal or Business."
    >
      <Row
        stacked
        label="Label and key"
        hint={
          existing?.source === 'env'
            ? `An environment variable already sets ${existing.label}, and it wins over a stored key.`
            : existing
              ? `Saving replaces the stored ${existing.label} key.`
              : undefined
        }
        control={
          <>
            <input
              type="text"
              className="stg-field"
              aria-label="Key label"
              list="openai-platform-labels"
              placeholder="Personal"
              value={label}
              maxLength={32}
              style={{ width: 120 }}
              onChange={event => { setTouched(true); setLabel(event.target.value) }}
            />
            <datalist id="openai-platform-labels">
              {LABEL_SUGGESTIONS.map(suggestion => <option key={suggestion} value={suggestion} />)}
            </datalist>
            <Field
              secure
              ariaLabel="OpenAI Platform admin key"
              placeholder="sk-admin-..."
              value={draft}
              onChange={setDraft}
              width={240}
            />
            <button
              type="button"
              className="btn btn-prominent"
              disabled={busy || !labelOk || draft.trim().length === 0}
              onClick={() => { void save() }}
            >
              {busy ? 'Saving...' : existing ? 'Replace' : 'Save'}
            </button>
          </>
        }
      />
      {!labelOk && trimmedLabel.length > 0 && (
        <Note><span className="stg-error">A label is up to 32 letters, digits, spaces, dashes or underscores.</span></Note>
      )}
      <FeedbackNotes results={results} />
    </Group>
  )
}

function BalanceRow({ entry, balance, account }: {
  entry: PlatformKey
  balance: PlatformBalance | null
  account: PlatformAccount | null
}) {
  const [amount, setAmount] = useState(balance ? String(balance.amountUsd) : '')
  const [asOf, setAsOf] = useState(balance?.asOf ?? localDay())
  const [expires, setExpires] = useState(balance?.expiresAt ?? '')
  const [busy, setBusy] = useState(false)
  const [results, setResults] = useState<Feedback[]>([])

  // A change made elsewhere (the desktop app, a terminal) arrives as a new balance.
  useEffect(() => {
    setAmount(balance ? String(balance.amountUsd) : '')
    setAsOf(balance?.asOf ?? localDay())
    setExpires(balance?.expiresAt ?? '')
  }, [balance?.amountUsd, balance?.asOf, balance?.expiresAt])

  const valid = isValidKeyId(entry.id) && isValidAmount(amount) && isValidDay(asOf) && (expires === '' || isValidDay(expires))

  const run = async (action: () => Promise<PlatformOutcome>) => {
    setBusy(true)
    setResults([])
    try {
      setResults(outcomeFeedback(await action()))
    } catch (err) {
      setResults([{ tone: 'error', text: err instanceof Error ? err.message : String(err) }])
    } finally {
      setBusy(false)
    }
  }

  const limitWins = account?.ringKind === 'spend-limit'
  const estimate = account?.ringKind === 'credits-estimate' && account.credits
    ? `≈ $${Math.max(0, account.credits.remainingUsd).toFixed(2)} left (estimate)`
    : null
  const hint = [
    balance ? `$${balance.amountUsd.toFixed(2)} as of ${balance.asOf}${balance.expiresAt ? `, expires ${balance.expiresAt}` : ''}` : 'No balance entered',
    estimate,
    limitWins ? 'This organization has a monthly spend limit, so the ring follows that limit instead.' : null,
  ].filter(Boolean).join(' · ')

  return (
    <>
      <Row
        stacked
        label={entry.label}
        hint={hint}
        control={
          <>
            <input
              type="text"
              inputMode="decimal"
              className="stg-field"
              aria-label={`${entry.label} balance in US dollars`}
              placeholder="Balance, USD"
              value={amount}
              style={{ width: 110 }}
              onChange={event => setAmount(event.target.value)}
            />
            <label className="stg-inline-field">
              <span>As of</span>
              <input
                type="date"
                className="stg-field stg-date"
                aria-label={`${entry.label} balance date`}
                value={asOf}
                max={localDay()}
                onChange={event => setAsOf(event.target.value)}
              />
            </label>
            <label className="stg-inline-field">
              <span>Expires</span>
              <input
                type="date"
                className="stg-field stg-date"
                aria-label={`${entry.label} credit expiry date, optional`}
                value={expires}
                onChange={event => setExpires(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn btn-prominent"
              disabled={busy || !valid}
              onClick={() => { void run(() => savePlatformBalance(entry.id, amount, asOf, expires === '' ? null : expires)) }}
            >
              Save
            </button>
            {balance && (
              <button type="button" className="btn" disabled={busy} onClick={() => { void run(() => removePlatformBalance(entry.id)) }}>
                Clear
              </button>
            )}
          </>
        }
      />
      <FeedbackNotes results={results} />
    </>
  )
}
