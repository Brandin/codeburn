import { useRef, useState } from 'react'

import { CliErrorPanel } from '../components/CliErrorPanel'
import { ConnectAffordance } from '../components/ConnectAffordance'
import { Panel } from '../components/Panel'
import { ProviderAccountGlyph } from '../components/ProviderAccountGlyph'
import { ProviderLogo, hasProviderLogo } from '../components/ProviderLogo'
import { SectionSkeleton } from '../components/Skeleton'
import type { Section } from '../components/Sidebar'
import { StaleBanner } from '../components/StaleBanner'
import { BarNav } from '../components/TopBar'
import { usePolled } from '../hooks/usePolled'
import { localeTag, t } from '../i18n'
import { formatConverted, formatResetTime } from '../lib/format'
import { accountBadges } from '../lib/accountBadge'
import { codeburn } from '../lib/ipc'
import { motionClass } from '../lib/motion'
import { entryDay, PLATFORM_BILLING_URL, platformUsd, ringLabel, ringUsedPct } from '../lib/openaiPlatform'
import { PROVIDER_NAMES, PROVIDER_OWNERS, planHistoryEnabled, readDisabledProviders } from '../lib/providers'
import { reportMemoKey } from '../lib/reportMemoKey'
import type { JsonPlanSummary, Period, PlanId, PlanProvider, PlatformAccountReport, QuotaProvider, QuotaWindow, StatusJson } from '../lib/types'
import type { SettingsPane } from './Settings'

const PROVIDER_ORDER: PlanProvider[] = ['all', 'claude', 'codex', 'cursor', 'grok', 'antigravity']

const PLAN_NAMES: Record<PlanId, string> = {
  'claude-pro': 'Claude Pro',
  'claude-max': 'Claude Max',
  'claude-max-5x': 'Claude Max 5x',
  'cursor-pro': 'Cursor Pro',
  supergrok: 'SuperGrok',
  'supergrok-heavy': 'SuperGrok Heavy',
  'google-ai-pro': 'Google AI Pro',
  'google-ai-ultra-5x': 'Google AI Ultra 5x',
  'google-ai-ultra-20x': 'Google AI Ultra 20x',
  custom: 'Custom plan',
  none: 'API usage',
}

function fmtPct(n: number): string {
  return Number.isInteger(n) ? `${n}%` : `${n.toFixed(1)}%`
}

/** Honest copy for a 429 backoff window (the upstream quota endpoint rate
 *  limited us), replacing the generic "waiting" note. */
export function rateLimitedNote(provider: QuotaProvider['provider']): string {
  // Only Claude's block is lifted by a manual refresh.
  return t(provider === 'claude' ? 'plans.quota.rateLimitedRetryNow' : 'plans.quota.rateLimited', { owner: PROVIDER_OWNERS[provider] })
}

function cycleEndDate(plan: JsonPlanSummary): Date | null {
  const date = new Date(plan.periodEnd)
  if (Number.isNaN(date.getTime())) return null
  date.setDate(date.getDate() - 1)
  return date
}

function formatShortDate(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return t('plans.date.unknown')
  return new Intl.DateTimeFormat(localeTag(), {
    month: 'short',
    day: 'numeric',
  }).format(date)
}

function planSummaries(status: StatusJson): JsonPlanSummary[] {
  const plans = status.plans
  if (plans) {
    const ordered = PROVIDER_ORDER.flatMap(provider => {
      const plan = plans[provider]
      return plan ? [plan] : []
    })
    if (ordered.length > 0) return ordered
  }
  return status.plan ? [status.plan] : []
}

function manualPlanSummaries(status: StatusJson): JsonPlanSummary[] {
  return planSummaries(status).filter(plan => plan.provider !== 'claude' && plan.provider !== 'codex')
}

// A single anomalous poll must not flip a live provider to "disconnected". A
// slow/empty serve drops the provider from the array, and a cold or aborted
// read can momentarily report `disconnected`; either one, rendered verbatim,
// flickers a connected row to the Connect affordance and back. So we hold the
// last known status per provider and require `disconnected` to be reported this
// many consecutive polls before the row actually shows it. Other honest states
// (transientFailure/stale/rate-limited/accessDenied) pass through unchanged.
const DISCONNECT_DEBOUNCE = 2
// A provider stuck "waiting" (transientFailure/stale, not rate limited) never
// resolves on its own — the quota service just re-serves the same cached failure
// — so past this cap we stop showing an open-ended spinner and surface an
// actionable, terminal state (Connect + Refresh). The steady poll is 30–60s and
// already cheap (5-min service cache, no repeated spawn), so this only changes
// the copy, not the fetch cadence. Comfortably clears a normal 1–2s answer.
const WAITING_CAP_MS = 20_000

type QuotaKnown = { last: QuotaProvider; strikes: number; waitingSince?: number }

function isWaiting(quota: QuotaProvider): boolean {
  return (quota.connection === 'transientFailure' || quota.connection === 'stale') && !quota.rateLimited
}

// The Platform row summarizes only the first key. Each returned card has
// its own result, even if the first key timed out or every key failed.
function hasReading(quota: QuotaProvider): boolean {
  return quota.connection === 'connected' || (quota.provider === 'openai-platform' && !!quota.platformAccounts?.length)
}

export function stabilizeQuota(raw: QuotaProvider[], known: Map<QuotaProvider['provider'], QuotaKnown>, now: number): QuotaProvider[] {
  const out: QuotaProvider[] = []
  const seen = new Set<QuotaProvider['provider']>()
  for (const provider of raw) {
    seen.add(provider.provider)
    const prev = known.get(provider.provider)
    if (hasReading(provider)) {
      known.set(provider.provider, { last: provider, strikes: 0 })
      out.push(provider)
      continue
    }
    // Only debounce a provider we last saw connected reporting `disconnected`;
    // a provider that was never connected shows disconnected immediately.
    if (provider.connection === 'disconnected' && prev?.last.connection === 'connected') {
      const strikes = prev.strikes + 1
      if (strikes < DISCONNECT_DEBOUNCE) {
        known.set(provider.provider, { last: prev.last, strikes })
        out.push(prev.last)
        continue
      }
    }
    if (isWaiting(provider)) {
      // A provider that has already shown real numbers keeps them through a
      // transient miss (e.g. a manual Refresh where the serve was busy bringing
      // another provider online): never blank connected bars back to "Waiting…".
      if (prev && hasReading(prev.last)) {
        known.set(provider.provider, { last: prev.last, strikes: 0 })
        out.push(prev.last)
        continue
      }
      // A genuinely cold provider that has never returned data shows "Waiting…",
      // and past the cap escalates to a terminal, actionable error rather than
      // spinning forever.
      const waitingSince = prev?.waitingSince ?? now
      if (now - waitingSince >= WAITING_CAP_MS) {
        known.set(provider.provider, { last: provider, strikes: 0, waitingSince })
        out.push({ ...provider, connection: 'terminalFailure', connectable: true, footerLines: [t('plans.quota.couldNotReach', { name: PROVIDER_NAMES[provider.provider] })] })
        continue
      }
      known.set(provider.provider, { last: provider, strikes: 0, waitingSince })
      out.push(provider)
      continue
    }
    known.set(provider.provider, { last: provider, strikes: 0 })
    out.push(provider)
  }
  // A provider missing from this poll (empty/slow serve) is a transient miss,
  // never a disconnect: keep its last known row.
  for (const [provider, entry] of known) {
    if (!seen.has(provider)) out.push(entry.last)
  }
  return out
}

function useStableQuota(raw: QuotaProvider[] | null): QuotaProvider[] | null {
  const known = useRef(new Map<QuotaProvider['provider'], QuotaKnown>())
  const lastRaw = useRef<QuotaProvider[] | null | undefined>(undefined)
  const stable = useRef<QuotaProvider[] | null>(null)
  if (raw !== lastRaw.current) {
    lastRaw.current = raw
    if (raw) stable.current = stabilizeQuota(raw, known.current, Date.now())
  }
  return raw === null ? null : stable.current
}

export function Plans({ period, refreshToken = 0, userRefreshToken = 0, onNavigate, ready = true }: { period: Period; refreshToken?: number; userRefreshToken?: number; onNavigate?: (section: Section, pane?: SettingsPane) => void; ready?: boolean }) {
  // Force a fresh fetch (bypassing QuotaService's 5-min cache, and its keychain
  // guard) only on ⌘R or a card's Refresh / Check now. refreshToken also bumps
  // after config changes and project picks, which are no keychain consent.
  const [reconnectNonce, setReconnectNonce] = useState(0)
  const lastForced = useRef(`${userRefreshToken}:${reconnectNonce}`)
  const disabledProviders = readDisabledProviders()
  const quotaMemoKey = `quota|${[...disabledProviders].sort().join(',')}`
  const quota = usePolled<QuotaProvider[]>(() => {
    const key = `${userRefreshToken}:${reconnectNonce}`
    const force = key !== lastForced.current
    lastForced.current = key
    return codeburn.getQuota(force, disabledProviders)
  }, [refreshToken, userRefreshToken, reconnectNonce, quotaMemoKey], { memoKey: quotaMemoKey })
  const reconnect = () => setReconnectNonce(value => value + 1)
  const budgetReport = usePolled<StatusJson>(() => codeburn.getPlans(period), [period, refreshToken], {
    enabled: ready,
    memoKey: reportMemoKey('plans', period),
  })
  const manualPlans = budgetReport.data ? manualPlanSummaries(budgetReport.data) : []
  const stableQuota = useStableQuota(quota.data)

  return (
    <>
      <div className="bar">
        <BarNav />
        <h1 className="t">{t('plans.title')}</h1>
        <div className="sp" />
        <button type="button" className="btn btn-s" onClick={() => onNavigate?.('settings', 'plans')}>
          {t('plans.addPlan')}
        </button>
      </div>
      <div className={motionClass('body', 'section-fade')}>
        {budgetReport.data && budgetReport.error && <StaleBanner error={budgetReport.error} />}
        {renderQuota(stableQuota, quota.error, reconnect, onNavigate)}
        {planHistoryEnabled() && codeburn.getLimitHistory && <PlanHistory refreshToken={refreshToken} quota={quota.data} />}
        {renderBudgetPlans(budgetReport.data, budgetReport.error, manualPlans)}
      </div>
    </>
  )
}

function PlanHistory({ refreshToken, quota }: { refreshToken: number; quota: QuotaProvider[] | null }) {
  // Keep history out of the report snapshot cache. Read again once a quota refresh settles.
  const { data, error } = usePolled(() => codeburn.getLimitHistory!(), [refreshToken, quota])
  const date = new Intl.DateTimeFormat(localeTag(), { year: 'numeric', month: 'short', day: 'numeric' })
  const percent = new Intl.NumberFormat(localeTag(), { style: 'percent', maximumFractionDigits: 1 })
  return <Panel title={t('plans.history.title')} right={t('plans.history.peaks')}>
    {error || !data?.length
      ? <p className="quota-connection-note">{t(error ? 'plans.quota.unavailable' : data ? 'plans.history.empty' : 'plans.quota.loading')}</p>
      : data.map(({ provider, account, window, readings }) => {
        const peaks = new Map<string, number>()
        const add = (at: number, fraction: number) => {
          const day = date.format(at)
          peaks.set(day, Math.max(peaks.get(day) ?? 0, fraction))
        }
        for (const reading of readings) {
          add(reading.at, reading.usedFraction)
          // Repeated samples at one level are compressed into an interval.
          const cursor = new Date(reading.at)
          cursor.setHours(0, 0, 0, 0)
          while (cursor.setDate(cursor.getDate() + 1) <= reading.until) add(cursor.getTime(), reading.usedFraction)
        }
        const label = PROVIDER_NAMES[provider as QuotaProvider['provider']] ?? provider
        return <details key={JSON.stringify([provider, account, window])} className="plan-history">
          <summary>{label} · {t('plans.history.account', { number: account + 1 })} · {window}</summary>
          {[...peaks].reverse().map(([day, peak]) => <div key={day}>
            <span>{day}</span>
            <span className="track" aria-hidden="true"><i className={quotaSeverity(peak)} style={{ width: `${peak * 100}%` }} /></span>
            <span>{percent.format(peak)}</span>
          </div>)}
        </details>
      })}
  </Panel>
}

type Navigate = (section: Section, pane?: SettingsPane) => void

function renderQuota(data: QuotaProvider[] | null, error: ReturnType<typeof usePolled<QuotaProvider[]>>['error'], onReconnect: () => void, onNavigate?: Navigate) {
  if (!data) {
    if (error) {
      return (
        <Panel title={t('plans.quota.panelTitle')}>
          <p className="quota-connection-note quota-terminal">{t('plans.quota.unavailable')}</p>
        </Panel>
      )
    }
    return <SectionSkeleton label={t('plans.quota.loading')} rows={3} />
  }

  if (data.length === 0) {
    return (
      <Panel title={t('plans.quota.panelTitle')}>
        <p className="quota-connection-note">{t('plans.quota.noProviders')}</p>
      </Panel>
    )
  }

  return (
    <div className="plans-grid">
      {data.map(provider => provider.provider === 'openai-platform' && provider.platformAccounts?.length
        ? <PlatformPanels key={provider.provider} accounts={provider.platformAccounts} onNavigate={onNavigate} />
        : <QuotaPanel key={provider.provider} quota={provider} onReconnect={onReconnect} />)}
    </div>
  )
}

/** The provider's own logo, embossed large and faint into the card's
 *  bottom-right — the menu-bar plugin-card wordmark treatment. Providers with no
 *  logo asset get no background art rather than an invented one. */
function CardEmboss({ provider }: { provider: string }) {
  if (!hasProviderLogo(provider)) return null
  return <div className="plan-card-art" aria-hidden><ProviderLogo provider={provider} size={132} /></div>
}

function renderBudgetPlans(data: StatusJson | null, error: ReturnType<typeof usePolled<StatusJson>>['error'], plans: JsonPlanSummary[]) {
  if (!data && error) {
    return (
      <section className="budget-plans">
        <h2 className="plans-section-heading">{t('plans.budget.heading')}</h2>
        <CliErrorPanel error={error} subject={t('plans.budget.pacingSubject')} />
      </section>
    )
  }
  if (plans.length === 0) return null

  return (
    <section className="budget-plans">
      <h2 className="plans-section-heading">{t('plans.budget.heading')}</h2>
      <div className="plans-grid">
        {plans.map(plan => <PlanPanel key={`${plan.provider}-${plan.id}`} plan={plan} />)}
      </div>
    </section>
  )
}

function QuotaPanel({ quota, onReconnect }: { quota: QuotaProvider; onReconnect: () => void }) {
  const providerName = PROVIDER_NAMES[quota.provider]
  return (
    <Panel
      className="quota-card"
      title={<span className="quota-title">{providerName}{quota.planLabel ? <small>{quota.planLabel}</small> : null}</span>}
      right={<ConnectionIndicator connection={quota.connection} />}
    >
      <CardEmboss provider={quota.provider} />
      <QuotaContent quota={quota} onReconnect={onReconnect} />
    </Panel>
  )
}

const CONNECTION_LABEL_KEYS: Record<QuotaProvider['connection'], string> = {
  connected: 'plans.quota.status.connected',
  disconnected: 'plans.quota.status.disconnected',
  keychainUnchecked: 'plans.quota.status.notChecked',
  accessDenied: 'plans.quota.status.locked',
  loading: 'plans.quota.status.loading',
  stale: 'plans.quota.status.stale',
  transientFailure: 'plans.quota.status.waiting',
  terminalFailure: 'plans.quota.status.error',
}

function ConnectionIndicator({ connection, label = t(CONNECTION_LABEL_KEYS[connection]) }: { connection: QuotaProvider['connection']; label?: string }) {
  return <span className={`quota-connection quota-connection-${connection}`}><i />{label}</span>
}

function QuotaContent({ quota, onReconnect }: { quota: QuotaProvider; onReconnect: () => void }) {
  // Not "logged out": we have not read the login yet. Offer the read instead of
  // instructions for a login the user has probably already done.
  if (quota.connection === 'keychainUnchecked') {
    return (
      <div className="quota-connect">
        <span className="quota-connection-note">{t('plans.quota.notChecked.line', { name: PROVIDER_NAMES[quota.provider] })}</span>
        <button type="button" className="btnp btnp-primary" onClick={onReconnect}>{t('plans.quota.notChecked.action')}</button>
        <span className="quota-connection-note">{t('plans.quota.notChecked.keychainNote')}</span>
      </div>
    )
  }
  if (quota.connection === 'disconnected' || quota.connection === 'accessDenied') {
    return <ConnectAffordance provider={quota.provider} connection={quota.connection} onRefresh={onReconnect} message={quota.connection === 'accessDenied' ? quota.footerLines[0] : undefined} />
  }
  if (quota.connection === 'loading') return <p className="quota-connection-note">{t('plans.quota.loading')}</p>
  if (quota.connection === 'stale' || quota.connection === 'transientFailure') {
    if (quota.rateLimited) return <p className="quota-connection-note">{rateLimitedNote(quota.provider)}</p>
    return <p className="quota-connection-note">{t('plans.quota.waitingOnCli')}</p>
  }
  if (quota.connection === 'terminalFailure') {
    // An auth expiry (or a capped "waiting") is recoverable: show the same
    // Connect affordance the disconnected state uses, keeping the error line.
    if (quota.connectable) {
      return <ConnectAffordance provider={quota.provider} connection="disconnected" onRefresh={onReconnect} message={quota.footerLines[0]} />
    }
    // A genuinely terminal provider (a retired Gemini tier, no allowance) says
    // why; the generic line is the fallback. No action to offer.
    return <p className="quota-connection-note quota-terminal">{quota.footerLines[0] ?? t('plans.quota.unavailableGeneric')}</p>
  }

  return (
    <>
      <div className="quota-windows">
        {quota.details.map((window, index) => <QuotaMeter key={`${window.label}-${index}`} window={window} />)}
      </div>
      {quota.footerLines.length > 0 ? (
        <div className="quota-footer">{quota.footerLines.map((line, index) => <span key={`${line}-${index}`}>{line}</span>)}</div>
      ) : null}
    </>
  )
}

function quotaSeverity(fraction: number, estimate = false) {
  return fraction >= 0.9 && !estimate ? 'bad' : fraction >= 0.7 ? 'warn' : 'accent'
}

/** `estimate` caps the colour at a warning and marks the figure ≈: a ring drawn
 *  from the user's own balance entry is a guess, and a guess never reads as
 *  exhausted. Its caller also holds the fill short of full (ringUsedPct). */
function QuotaMeter({ window, estimate = false }: { window: QuotaWindow; estimate?: boolean }) {
  const percent = Math.round(window.percent * 100)
  const severity = quotaSeverity(window.percent, estimate)
  const reset = formatResetTime(window.resetsAt)
  return (
    <div className="quota-window">
      <div className="quota-window-labels">
        <span>{window.label}</span>
        <span>{estimate ? t('platform.ring.usedEstimate', { percent }) : reset ? t('plans.quota.usedWithReset', { percent, reset }) : t('plans.quota.used', { percent })}</span>
      </div>
      <div className="track" data-testid={`quota-track-${window.label}`}>
        <i className={severity} style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      </div>
    </div>
  )
}

// One card per OpenAI Platform key, each glyph lettered like its account rows.
function PlatformPanels({ accounts, onNavigate }: { accounts: PlatformAccountReport[]; onNavigate?: Navigate }) {
  const badges = accountBadges(accounts)
  return <>{accounts.map(account => <PlatformAccountPanel key={account.id} account={account} badge={badges[account.id]!} onNavigate={onNavigate} />)}</>
}

const PLATFORM_CONNECTION: Record<PlatformAccountReport['connection'], { connection: QuotaProvider['connection']; label: string }> = {
  connected: { connection: 'connected', label: 'plans.quota.status.connected' },
  accessDenied: { connection: 'accessDenied', label: 'platform.status.accessDenied' },
  unreachable: { connection: 'transientFailure', label: 'platform.status.unreachable' },
}

function PlatformAccountPanel({ account, badge, onNavigate }: { account: PlatformAccountReport; badge: string; onNavigate?: Navigate }) {
  const state = PLATFORM_CONNECTION[account.connection]
  return (
    <Panel
      className="quota-card platform-card"
      title={<span className="quota-title"><ProviderAccountGlyph provider="openai-platform" badge={badge} />{PROVIDER_NAMES['openai-platform']}<small>{account.label}</small></span>}
      right={<ConnectionIndicator connection={state.connection} label={t(state.label)} />}
    >
      <CardEmboss provider="openai-platform" />
      <PlatformAccountContent account={account} onNavigate={onNavigate} />
    </Panel>
  )
}

function PlatformAccountContent({ account, onNavigate }: { account: PlatformAccountReport; onNavigate?: Navigate }) {
  const openSettings = () => onNavigate?.('settings', 'openai-platform')
  // The CLI only ever names OpenAI's own billing page; anything else is not opened.
  const billingUrl = account.billingUrl.startsWith('https://platform.openai.com/') ? account.billingUrl : PLATFORM_BILLING_URL
  const billing = <button type="button" className="set-text-button" onClick={() => { void codeburn.openExternal(billingUrl) }}>{t('platform.action.billing')}</button>

  if (account.connection === 'accessDenied') {
    return (
      <div className="quota-connect">
        <span className="quota-connection-note quota-terminal">{t('platform.accessDenied')}</span>
        <span className="platform-actions">
          <button type="button" className="btnp btnp-primary" onClick={openSettings}>{t('platform.action.settings')}</button>
          {billing}
        </span>
      </div>
    )
  }
  if (account.connection === 'unreachable') {
    return (
      <>
        <p className="quota-connection-note">{account.error ? t('platform.unreachableWith', { error: account.error }) : t('platform.unreachable')}</p>
        {account.notes?.length ? <div className="quota-footer">{account.notes.map((note, index) => <span key={`${note}-${index}`}>{note}</span>)}</div> : null}
        <div className="platform-actions">{billing}</div>
      </>
    )
  }

  const ring = account.windows[0]
  const usedPct = ringUsedPct(account)
  const { spend, limit, credits } = account
  // Older CLIs and stored snapshots only carry the failure in the notes.
  const limitUnread = account.limitUnread || account.notes?.some(note =>
    /^(?:This key cannot|Could not) read the organization's spend limit\b/.test(note))
  return (
    <>
      {ring && usedPct !== null ? (
        <div className="quota-windows">
          <QuotaMeter window={{ label: ringLabel(ring.label), percent: usedPct / 100, resetsAt: ring.resetsAt ?? null }} estimate={account.ringKind === 'credits-estimate'} />
        </div>
      ) : null}
      <div className="quota-footer platform-lines">
        {limit && spend ? <span>{t('platform.limit.line', { spent: platformUsd(spend.monthToDateUsd), limit: platformUsd(limit.thresholdUsd) })}</span> : null}
        {credits ? (
          <>
            <span className="platform-credits">{t('platform.credits.left', { remaining: platformUsd(credits.remainingUsd), anchor: platformUsd(credits.anchorUsd) })}</span>
            <span>{t('platform.credits.basis', { date: entryDay(credits.asOf), spent: platformUsd(credits.spentSinceUsd) })}</span>
            {credits.expiresAt ? <span>{t('platform.credits.expires', { date: entryDay(credits.expiresAt) })}</span> : null}
            <span>{t('platform.credits.estimate')}</span>
          </>
        ) : null}
        <span>{spend ? t('platform.spend.line', { month: platformUsd(spend.monthToDateUsd), today: platformUsd(spend.todayUsd) }) : t('platform.issue.unread')}</span>
        {limitUnread ? <span className="platform-warn">{t('platform.limit.unread')}</span>
          : account.available && spend && !limit && !ring && !credits ? <span>{t('platform.noRing')}</span> : null}
        {spend ? <span>{t('platform.spend.utc')}</span> : null}
      </div>
      <div className="platform-actions">
        {!ring ? <button type="button" className="set-text-button" onClick={openSettings}>{t('platform.action.setBalance')}</button> : null}
        {billing}
      </div>
    </>
  )
}

// Preset plans are flat subscriptions: usage past the price is API value
// received, not a bill. Only a custom plan is a cap the user set.
function isSubscription(plan: JsonPlanSummary): boolean {
  return plan.id !== 'custom'
}

function PlanPanel({ plan }: { plan: JsonPlanSummary }) {
  const hasBudget = plan.budget > 0
  const displayPercent = Math.min(100, Math.max(0, plan.percentUsed))
  const over = plan.status === 'over' || plan.percentUsed > 100
  const trackClass = hasBudget ? (over && !isSubscription(plan) ? 'over' : undefined) : 'mut'
  const overage = Math.max(0, plan.spent - plan.budget)
  const right = hasBudget
    ? overage > 0
      ? isSubscription(plan)
        ? t('plans.card.spentValueMultiple', { spent: formatConverted(plan.spent), multiple: (plan.percentUsed / 100).toLocaleString(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) })
        : t('plans.card.spentPercentOver', { spent: formatConverted(plan.spent), percent: fmtPct(plan.percentUsed), overage: formatConverted(overage) })
      : t('plans.card.spentPercent', { spent: formatConverted(plan.spent), percent: fmtPct(plan.percentUsed) })
    : t('plans.card.spentThisCycle', { spent: formatConverted(plan.spent) })
  const detail = hasBudget
    ? t('plans.card.budgetDetail', { budget: formatConverted(plan.budget), provider: plan.provider })
    : t('plans.card.noPlanDetail', { provider: plan.provider })

  return (
    <Panel
      className="plan-card"
      title={<span className="plan-title">{PLAN_NAMES[plan.id]}<small>{detail}</small></span>}
      right={right}
    >
      <CardEmboss provider={plan.provider} />
      <div className="track" data-testid={`plan-track-${plan.provider}`}>
        <i className={trackClass} style={{ width: `${displayPercent}%` }} />
      </div>
      {hasBudget ? <PaceLine plan={plan} /> : null}
    </Panel>
  )
}

function PaceLine({ plan }: { plan: JsonPlanSummary }) {
  const end = cycleEndDate(plan)
  const endLabel = end ? formatShortDate(end) : t('plans.date.unknown')
  if (isSubscription(plan) && (plan.status !== 'under' || plan.projectedMonthEnd > plan.budget)) {
    return <div className="pace">{t('plans.pace.value', { projected: formatConverted(plan.projectedMonthEnd), date: endLabel })}</div>
  }
  if (plan.status === 'over' || plan.projectedMonthEnd > plan.budget) {
    return (
      <div className="pace hot">
        {t('plans.pace.exceed', { projected: formatConverted(plan.projectedMonthEnd), date: endLabel })}
      </div>
    )
  }
  if (plan.status === 'near') {
    return (
      <div className="pace hot">
        {t('plans.pace.near', { percent: fmtPct(plan.percentUsed), projected: formatConverted(plan.projectedMonthEnd), date: endLabel })}
      </div>
    )
  }
  return <div className="pace ok">{t('plans.pace.onTrack')}</div>
}
