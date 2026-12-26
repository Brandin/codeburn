import type { CombinedUsage, CursorSyncStatus, MenubarPayload, ProviderAccountRow, ProviderIssue } from '../lib/payload'
import type { CurrencyState } from '../lib/currency'
import { formatCurrency, formatTokens, isEstimatedCost } from '../lib/currency'
import { headlineEstimatedUSD } from '../lib/providerDetails'
import { issueLines } from '../lib/accounts'
import { prettyDate, relativePast, todayKey } from '../lib/dates'
import { SectionCaption } from './CollapsibleSection'
import { ArrowDownRight, ArrowUpRight, LeafIcon, MonitorIcon, WarningIcon } from './Icons'
import type { DisplayMetric } from '../lib/appSettings'
import { formatCombinedSessionCount, formatSessionCount, sessionCountIsExact, COMBINED_SESSION_COUNT_HELP, SESSION_COUNT_HELP } from '../lib/session-count-label'

const CURSOR_SYNC_ERRORS: Record<string, string> = {
  login: 'Cursor login expired, open Cursor to sign in again',
  network: "Couldn't reach cursor.com, will retry",
  export: "Couldn't read the usage export from cursor.com, will retry",
  locked: "Cursor encrypted its app session, CodeBurn can't unlock it on Windows yet",
}

type Props = {
  payload: MenubarPayload | null
  currency: CurrencyState
  periodLabel: string
  isToday: boolean
  /// Today's limit from the CLI config, in whatever the metric counts, or null when the
  /// alert is off.
  dailyBudget: number | null
  /// The settings window's Display metric, so the hero and the tray figure never disagree.
  metric: DisplayMetric
  /// True when the reader asked for every paired device, not just this one.
  combinedScope: boolean
  /// Passed only on the Grok Build tab.
  cursorSync?: CursorSyncStatus
  /// Passed only on a provider tab whose spend splits across two or more logins or keys.
  accounts?: ProviderAccountRow[] | null
  /// Passed only on a provider tab the CLI leaves out of the All total.
  excludedFromTotal?: boolean
  /// The login or key an account tab scopes the view to, for the caption.
  accountLabel?: string | null
  /// That login's or key's id, so its own issues go unnamed and any other key's are named.
  accountId?: string | null
  /// OpenAI Platform keys whose usage could not be read this run.
  issues?: ProviderIssue[]
}

export function HeroSection({ payload, currency, periodLabel, isToday, dailyBudget, metric, combinedScope, cursorSync, accounts, excludedFromTotal, accountLabel, accountId = null, issues }: Props) {
  const todayLabel = prettyDate(todayKey())
  // Pulling the peers is best effort in the CLI, so combined scope can come back with local
  // totals and no `combined` block. The hero then reads as a plain local view, plus a note.
  const combined = combinedScope ? payload?.combined ?? null : null
  const totals = combined?.combined
  const cost = totals?.cost ?? payload?.current.cost ?? 0
  const calls = totals?.calls ?? payload?.current.calls ?? 0
  const sessions = totals?.sessions ?? payload?.current.sessions ?? 0
  const sessionLabel = combined
    ? formatCombinedSessionCount()
    : formatSessionCount(sessions, payload?.current.sessionCountBasis)
  const sessionHelp = combined
    ? COMBINED_SESSION_COUNT_HELP
    : (sessionCountIsExact(payload?.current.sessionCountBasis) ? undefined : SESSION_COUNT_HELP)
  const inputTokens = totals?.inputTokens ?? payload?.current.inputTokens ?? 0
  const outputTokens = totals?.outputTokens ?? payload?.current.outputTokens ?? 0

  // Both token metrics put the total in the headline, as the mac's heroText does; only the
  // Tokens metric replaces calls and sessions with the up and down split.
  const isTokenMetric = metric === 'tokens' || metric === 'totalTokens'
  const shownCost = formatCurrency(cost, currency)
  // The combined aggregate carries no estimated split, so it is never marked.
  const estimated = !totals && isEstimatedCost(cost, headlineEstimatedUSD(payload?.current.providerDetails), shownCost)
  const headline = isTokenMetric
    ? `${formatTokens(inputTokens + outputTokens)} tok`
    : `${estimated ? '~' : ''}${shownCost}`

  const label = payload?.current.label || periodLabel
  const span = combined ? `Combined · ${label}` : isToday ? `Today · ${todayLabel}` : label
  const caption = accountLabel ? `${span} · ${accountLabel}` : span
  // The spend limit is stored in the display currency, as the CLI's own budget.daily is, and
  // reaches this component already converted to the dollars the payload is measured in. It is
  // printed back in the display currency, which is what the reader typed. Combined totals are
  // several machines' spend, which the limit was never set against.
  const measured = isTokenMetric ? inputTokens + outputTokens : cost
  const overBudget = isToday && !combinedScope && dailyBudget !== null && payload !== null && measured >= dailyBudget
  const savings = combined ? 0 : payload?.current.localModelSavings?.totalUSD ?? 0

  return (
    <section className="hero">
      <SectionCaption text={caption} />
      <div className="hero-row">
        {payload ? (
          <div className="hero-amount">{headline}</div>
        ) : (
          <div className="hero-amount hero-skeleton" aria-label="Loading" />
        )}
        <div className="hero-meta">
          {!payload ? (
            <>
              <span className="hero-skeleton-line" />
              <span className="hero-skeleton-line short" />
            </>
          ) : metric === 'tokens' ? (
            <>
              <span className="hero-calls"><ArrowUpRight size={9} />{formatTokens(outputTokens)}</span>
              <span className="hero-sessions"><ArrowDownRight size={9} />{formatTokens(inputTokens)}</span>
            </>
          ) : (
            <>
              <span className="hero-calls">{calls.toLocaleString()} {calls === 1 ? 'call' : 'calls'}</span>
              <span className="hero-sessions" title={sessionHelp}>{sessionLabel}</span>
            </>
          )}
        </div>
      </div>
      {overBudget && dailyBudget !== null && (
        <div className="hero-note hero-note-warn">
          <WarningIcon size={10} />
          <span>
            Daily budget of {isTokenMetric ? `${formatTokens(dailyBudget)} tok` : formatCurrency(dailyBudget, currency)} exceeded
          </span>
        </div>
      )}
      {combined ? (
        <DeviceBreakdown usage={combined} currency={currency} />
      ) : combinedScope && payload !== null ? (
        <div className="hero-note hero-note-muted">
          <WarningIcon size={10} />
          <span>Combined unavailable · showing local</span>
        </div>
      ) : null}
      {/* A key OpenAI refused or could not be reached reads $0, which says nothing on its
          own: the reason goes right under the figure. */}
      {issues && issues.length > 0 && payload !== null && issueLines(issues, accountId).map(line => (
        <div key={line} className="hero-note hero-note-caution">
          <WarningIcon size={10} />
          <span>{line}</span>
        </div>
      ))}
      {excludedFromTotal && payload !== null && (
        <div className="hero-note hero-note-muted">
          <span>Not counted in the All total · local tools may already report it</span>
        </div>
      )}
      {!combined && accounts && payload !== null && (
        <AccountBreakdown rows={accounts} currency={currency} tokens={isTokenMetric} />
      )}
      {/* Actual spend above, hypothetical avoided spend here: kept apart so the two are
          never read as one number. */}
      {savings > 0 && (
        <div className="hero-note hero-note-saved">
          <LeafIcon size={10} />
          <span>Saved {formatCurrency(savings, currency)} with local models</span>
        </div>
      )}
      {cursorSync && cursorSync.state !== 'off' && (
        cursorSync.errorCode ? (
          <div className="hero-note hero-note-caution">
            <WarningIcon size={10} />
            <span>{CURSOR_SYNC_ERRORS[cursorSync.errorCode] ?? CURSOR_SYNC_ERRORS.export}</span>
          </div>
        ) : (
          <div className="hero-note hero-note-muted">
            <span>{cursorSync.lastSuccessAt ? `Synced from cursor.com ${relativePast(new Date(cursorSync.lastSuccessAt))}` : 'Not synced from cursor.com yet'}</span>
          </div>
        )
      )}
    </section>
  )
}

/// One line per login or key the provider's spend went to, as `codeburn report` lists them.
/// The rows sum to the headline above, so the second figure follows the metric the hero is
/// showing: tokens on the token metrics, calls otherwise.
function AccountBreakdown({ rows, currency, tokens }: { rows: ProviderAccountRow[]; currency: CurrencyState; tokens: boolean }) {
  return (
    <div className="account-breakdown" aria-label="By account">
      {rows.map(row => {
        const shown = formatCurrency(row.cost, currency)
        return (
          <div key={row.id} className="account-row">
            <span className="account-name" title={row.plan}>{row.label}</span>
            <span className="account-cost">{isEstimatedCost(row.cost, row.estimatedCostUSD, shown) ? '~' : ''}{shown}</span>
            <span className="account-meta">
              {tokens
                ? `${formatTokens(row.inputTokens + row.outputTokens)} tok`
                : `${row.calls.toLocaleString()} ${row.calls === 1 ? 'call' : 'calls'}`}
            </span>
          </div>
        )
      })}
    </div>
  )
}

function DeviceBreakdown({ usage, currency }: { usage: CombinedUsage; currency: CurrencyState }) {
  return (
    <div className="device-breakdown">
      <div className="hero-note hero-note-muted">
        <MonitorIcon size={10} />
        <span>{usage.combined.reachableCount} of {usage.combined.deviceCount} devices</span>
      </div>
      {usage.perDevice.map(device => (
        <div key={device.id} className="device-row">
          <span className={`device-dot ${device.error ? 'is-error' : ''}`} />
          <span className="device-name">{device.local ? `${device.name} · local` : device.name}</span>
          <span className="device-cost">
            {device.error ? 'Unavailable' : formatCurrency(device.cost, currency)}
          </span>
          <span className="device-tokens">{formatTokens(device.totalTokens)}</span>
        </div>
      ))}
    </div>
  )
}
