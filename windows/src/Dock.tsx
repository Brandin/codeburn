import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { openUrl } from '@tauri-apps/plugin-opener'
import { BadgedGlyph } from './providerIcons'
import { InstaboxGlance } from './components/InstaboxGlance'
import { allowanceLabel, allowanceLeft, allowanceTone, creditLabel, isStale, watchInstabox, type InstaboxState } from './lib/instabox'
import { IS_WINDOWS } from './lib/platform'
import { providerColor } from './components/AgentTabStrip'
import { accountBadges } from './lib/accounts'
import { dockPublisher } from './lib/missionControl'
import {
  BILLING_URL,
  OPENAI_PLATFORM_ID,
  OPENAI_PLATFORM_NAME,
  accountProblem,
  capacityLine,
  estimateSource,
  isEstimate,
  limitWarning,
  platformWindows,
  ringCaption,
  type PlatformAccount,
} from './lib/openaiPlatform'
import {
  ACCEPTS_KEY,
  EMPTY_QUOTA,
  connectionFor,
  dockGauge,
  dockPercent,
  pairResetLine,
  refreshQuota,
  subscribeQuota,
  dockCadenceSeconds,
  visibleFooterLines,
  type Connection,
  type ProfileToday,
  type QuotaState,
} from './lib/quota'
import {
  accountWindow,
  ageLabel,
  cardAccounts,
  isCurrent,
  otherLimits,
  refreshClaudeAccounts,
  subscribeClaudeAccounts,
  type ClaudeAccount,
} from './lib/claudeAccounts'
import {
  DEFAULT_DOCK_PREFS,
  autoSeed,
  dockProviderAvailable,
  dockWindowMode,
  hasResetLine,
  keyRing,
  type DockPercentMode,
  type DockWindowMode,
  normalizedPreferred,
  showOnRail,
  subscribeDockPrefs,
  writeDockPrefs,
  type DockPrefs,
} from './lib/dockPrefs'
import {
  HIDE_SPANS,
  activeHiddenRings,
  canHideRing,
  hideChoiceLabel,
  hideDeadline,
  ringsOnRail,
  withHiddenRing,
  type RingPeriod,
} from './lib/ringHide'
import {
  EMPTY_GLANCE,
  compactTokens,
  contextFraction,
  contextRemaining,
  isIdle,
  railRowInUse,
  ringToday,
  runningLabel,
  sessionSubtitle,
  sessionTitle,
  sessionsFor,
  sessionsForSource,
  subscribeDailyBudget,
  subscribeGlance,
  thousands,
  usd,
  type Glance,
  type LiveSession,
} from './lib/glance'
import {
  MAX_WINDOW_COLUMNS,
  MOTION,
  accountListHeight,
  alongPad,
  bezier,
  bubblePath,
  clampFraction,
  detailPadding,
  displayLabel,
  gaugeClipPath,
  gaugeLabel,
  gaugePath,
  glanceMetrics,
  glanceSeverity,
  isVertical,
  opposite,
  pct,
  railLength,
  metrics,
  railPath,
  resetLine,
  resetsIn,
  sessionListHeight,
  severity,
  type Curve,
  type Edge,
  type GaugeShape,
  type GlanceMetrics,
  type Metrics,
  type QuotaWindow,
  type Severity,
} from './dockGeometry'
import { track } from './lib/telemetry'
import './dock.css'

const PROVIDER_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  copilot: 'GitHub Copilot',
  antigravity: 'Antigravity',
  kimi: 'Kimi',
  [OPENAI_PLATFORM_ID]: OPENAI_PLATFORM_NAME,
}

type Provider = {
  id: string
  name: string
  available: boolean
  plan?: string
  windows: QuotaWindow[]
  error?: string
  /// On the per-profile rows a separate rail draws in place of the claude row: the base
  /// provider the row stands for, its own today totals, and its caption. Provider-id
  /// addressing (the settings' set, glyphs, colours, the connect button) uses `baseId`.
  baseId?: string
  today?: ProfileToday
  caption?: string
  /// On a split Codex rail, the login this ring stands for: the quota answer's account id,
  /// which is the same `personal` / `business` id the usage payload splits a provider by.
  accountId?: string
  /// The account's letter on the glyph, when the provider has two or more rings.
  badge?: string
  /// An OpenAI Platform ring's whole answer: its bubble shows spend, not sessions.
  platform?: PlatformAccount
}

type RailItem = Provider | { id: 'instabox'; instabox: InstaboxState }
type Rect = { x: number; y: number; w: number; h: number }
type DockFrame = {
  rail: Rect
  edge: Edge
  vertical: boolean
  docked: boolean
  alongPad: number
  rowScale: number
  anchor: 'start' | 'end'
  bubbleSide: Edge
  detail: (Rect & { tail: number }) | null
  nativePointer: boolean
}
type PointerSnapshot = { railHovered: boolean; row: number | null; detailHovered: boolean }
const NO_POINTER: PointerSnapshot = { railHovered: false, row: null, detailHovered: false }

/// Port of CapacityDockInteractionState: the immediate truth that decides whether a delayed
/// hover action is still valid when its timer fires.
type Interaction = {
  railHovered: boolean
  detailHovered: boolean
  pinned: boolean
  collapseGrace: boolean
  dragging: boolean
}
const REST: Interaction = { railHovered: false, detailHovered: false, pinned: false, collapseGrace: false, dragging: false }
const isExpanded = (i: Interaction) => i.pinned || i.railHovered || i.detailHovered || i.collapseGrace
const canCollapse = (i: Interaction) => !i.pinned && !i.railHovered && !i.detailHovered && !i.collapseGrace && !i.dragging

type DetailPhase = 'entering' | 'shown' | 'dismissing'

function useTimers() {
  const timers = useRef<Record<string, number>>({})
  const cancel = useCallback((name: string) => {
    window.clearTimeout(timers.current[name])
    delete timers.current[name]
  }, [])
  const schedule = useCallback(
    (name: string, ms: number, fn: () => void) => {
      cancel(name)
      timers.current[name] = window.setTimeout(() => {
        delete timers.current[name]
        fn()
      }, ms)
    },
    [cancel]
  )
  useEffect(() => {
    const all = timers.current
    return () => Object.values(all).forEach((id) => window.clearTimeout(id))
  }, [])
  return { schedule, cancel }
}

type Motion = { duration: number; curve: Curve }

/// A value eased toward its target with the mac's curves. A retarget restarts from the current
/// value so a quick reversal never snaps.
function useEased(target: number, motionFor: (from: number, to: number) => Motion, onSettled?: (value: number) => void): number {
  const [value, setValue] = useState(target)
  const live = useRef<{ value: number; raf: number }>({ value: target, raf: 0 })
  const settled = useRef(onSettled)
  settled.current = onSettled
  const pick = useRef(motionFor)
  pick.current = motionFor
  useEffect(() => {
    const from = live.current.value
    if (from === target) return
    const motion = pick.current(from, target)
    const start = performance.now()
    const step = (now: number) => {
      const linear = Math.min(1, (now - start) / motion.duration)
      const next = from + (target - from) * bezier(motion.curve, linear)
      live.current.value = next
      setValue(next)
      if (linear < 1) {
        live.current.raf = requestAnimationFrame(step)
      } else {
        settled.current?.(target)
      }
    }
    cancelAnimationFrame(live.current.raf)
    live.current.raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(live.current.raf)
  }, [target])
  return value
}

const RING_COLORS: Record<Severity, string> = {
  normal: '#30D158',
  warning: '#FFD60A',
  critical: '#FF9F0A',
  danger: '#FF453A',
}

type RingValue = { percent: number; tone: Severity }

function Ring({ m, shape, size, values }: {
  m: Metrics
  shape: GaugeShape
  size: number
  values: RingValue[]
}) {
  const sheenId = useId()
  const stroke = values.length === 2 ? m.ringStroke * 0.72 : m.ringStroke
  // Strokes are centred on the gauge path like SwiftUI's, so the box gets a margin for them.
  const box = size + m.ringMargin * 2
  const rings = [{ path: gaugePath(shape, box, size), value: values[0] }]
  if (values[1]) {
    const inset = stroke + 2 * m.scale
    rings.push({ path: gaugePath(shape, box, size - 2 * inset), value: values[1] })
  }
  return (
    <svg className="dock-ring" width={box} height={box} viewBox={`0 0 ${box} ${box}`} aria-hidden="true">
      <defs>
        <linearGradient id={sheenId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#fff" stopOpacity="0.16" />
          <stop offset="0.5" stopColor="#fff" stopOpacity="0.07" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.12" />
        </linearGradient>
      </defs>
      {rings.map((ring, index) => (
        <g key={index}>
          <path d={ring.path} fill="none" stroke="rgba(0,0,0,0.74)" strokeWidth={stroke + 2 * m.scale} />
          <path d={ring.path} fill="none" stroke={`url(#${sheenId})`} strokeWidth={stroke + 0.6 * m.scale} />
          {!ring.value ? (
            <path d={ring.path} fill="none" stroke="rgba(255,255,255,0.24)" strokeWidth={2 * m.scale} strokeDasharray={`${3 * m.scale} ${4 * m.scale}`} />
          ) : (
            <path
              d={ring.path}
              fill="none"
              stroke={RING_COLORS[ring.value.tone]}
              strokeWidth={stroke}
              strokeLinecap={ring.value.percent === 0 ? 'butt' : 'round'}
              pathLength={100}
              strokeDasharray={`${ring.value.percent} 100`}
              className="dock-ring-arc"
            />
          )}
        </g>
      ))}
    </svg>
  )
}

type RowProps = {
  m: Metrics
  shape: GaugeShape
  provider: Provider
  fetchedAt: number | null
  loading: boolean
  showResetLine: boolean
  windowMode: DockWindowMode
  percentMode: DockPercentMode
  style: CSSProperties
  onEnter: () => void
  onLeave: () => void
  onClick: () => void
  onContextMenu: (event: ReactMouseEvent) => void
}

/// "$4.2", "$118", "$1.2K": a month's spend in the space a percentage takes, for an OpenAI
/// Platform key with no limit and no balance entry to measure it against.
function compactUsd(n: number): string {
  if (n <= 0) return '$0'
  if (n < 10) return `$${n.toFixed(1)}`
  if (n < 1000) return `$${Math.round(n)}`
  return `$${(n / 1000).toFixed(1)}K`
}

/// What the rail prints under a ring: the percentage, an estimate marked as one, or a
/// limitless key's month to date.
function ringFigure(provider: Provider, percent: number | null): string {
  if (percent !== null) return `${provider.platform && isEstimate(provider.platform) ? '≈' : ''}${percent}%`
  const spend = provider.available ? provider.platform?.spend : null
  return spend ? compactUsd(spend.monthToDateUsd) : '--'
}

function Row({ m, shape, provider, fetchedAt, loading, showResetLine, windowMode, percentMode, style, onEnter, onLeave, onClick, onContextMenu }: RowProps) {
  // A wait counts down between two quota readings.
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => window.clearInterval(timer)
  }, [fetchedAt])
  const windows = provider.available ? provider.windows : []
  // A monthly spend limit is a budget. Crossing it does not supply a service wait time.
  const { gauge, pair } = provider.platform && Number.isFinite(windows[0]?.usedPct)
    ? { gauge: { kind: 'window' as const, window: windows[0] }, pair: null }
    : dockGauge(windows, windowMode, fetchedAt, now)
  const shown = pair ?? (gauge.kind === 'unknown' ? [] : [gauge.window])
  const values = shown.map(row => ({
    percent: dockPercent(row.usedPct, percentMode)!,
    tone: severity(pct(row.usedPct)),
  }))
  const reset = showResetLine
    ? (pair ? pairResetLine(pair, now) : resetLine(gauge, now))
    : null
  const extraLine = Boolean(provider.caption && reset)
  const gaugeSize = extraLine ? Math.round(m.ringSize * 0.84) : m.ringSize
  const iconSize = Math.round(m.providerIconSize * (gaugeSize / m.ringSize) * (pair ? 0.875 : 1))
  const figure = gauge.kind === 'full' ? gaugeLabel(gauge, now) : ringFigure(provider, values[0]?.percent ?? null)
  const description = gauge.kind === 'window'
    ? shown.map((row, i) => `${row.label}: ${ringFigure(provider, values[i].percent)} ${percentMode}`).join(', ')
    : figure
  return (
    <button
      type="button"
      className={`dock-row${extraLine ? ' has-quota-subtext' : ''}`}
      style={style}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      onClick={onClick}
      onContextMenu={onContextMenu}
      aria-label={`${provider.name} usage`}
      aria-description={reset ? `${description}, reset ${reset}` : description}
    >
      <span className="dock-gauge" style={{ width: gaugeSize, height: gaugeSize }}>
        <Ring m={m} shape={shape} size={gaugeSize} values={values} />
        <span className={`dock-glyph${loading ? ' is-loading' : ''}`}>
          <BadgedGlyph id={provider.baseId ?? provider.id} size={iconSize} badge={provider.badge} />
        </span>
        {provider.error ? <span className="dock-row-alert" /> : null}
      </span>
      {pair ? (
        <span className="dock-pct-pair">
          <span className={`dock-pct is-${values[0].tone}`}>{values[0].percent}%</span>
          <span aria-hidden="true">·</span>
          <span className={`dock-pct is-${values[1].tone}`}>{values[1].percent}%</span>
        </span>
      ) : (
        <span className={`dock-pct is-${values[0]?.tone ?? 'empty'}`}>
          {figure}
        </span>
      )}
      {extraLine && reset && (
        <span className="dock-row-caption is-tight">{reset}</span>
      )}
      {provider.caption || showResetLine ? (
        <span className={`dock-row-caption${showResetLine ? ' is-tight' : ''}`}>
          {provider.caption ?? reset}
        </span>
      ) : null}
    </button>
  )
}

function InstaboxRow({ m, shape, state, showResetLine, style, onEnter, onLeave, onClick }: Pick<
  RowProps, 'm' | 'shape' | 'showResetLine' | 'style' | 'onEnter' | 'onLeave' | 'onClick'
> & { state: InstaboxState }) {
  const percent = allowanceLeft(state.usage)
  const remaining = percent === null ? '' : `${allowanceLabel(percent)} left`
  const values: RingValue[] = percent === null ? [] : [{ percent, tone: allowanceTone(percent) }]
  const stale = isStale(state, Date.now())
  const balance = state.usage?.creditsUSD
  const description = [
    balance == null ? 'Balance unavailable' : `${creditLabel(balance)} credit`,
    remaining && `Monthly allowance ${remaining}`,
    stale && 'Last known balance', state.error,
  ].filter(Boolean).join(', ')
  return (
    <button
      type="button" className="dock-row dock-instabox-row" style={style}
      onMouseEnter={onEnter} onMouseLeave={onLeave} onClick={onClick}
      aria-label="Instabox credits" aria-description={description} aria-busy={state.loading}
    >
      <span className="dock-gauge" style={{ width: m.ringSize, height: m.ringSize }}>
        <Ring m={m} shape={shape} size={m.ringSize} values={values} />
        <span className={`dock-glyph${state.loading ? ' is-loading' : ''}`}>
          <BadgedGlyph id="instabox" size={m.providerIconSize} />
        </span>
        {state.error || stale ? <span className="dock-row-alert" /> : null}
      </span>
      <span className={`dock-pct is-${values[0]?.tone ?? 'empty'}`}>{creditLabel(balance, true)}</span>
      {showResetLine && <span className="dock-row-caption is-tight">{remaining}</span>}
    </button>
  )
}

function HideMenu({
  provider,
  period,
  x,
  y,
  enabled,
  onHide,
  onBounds,
  onClose,
}: {
  provider: Provider
  period: RingPeriod
  x: number
  y: number
  enabled: boolean
  onHide: (until: string | null) => void
  onBounds: (bounds: Rect | null) => void
  onClose: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      if (ref.current?.contains(event.target as Node)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointer)
    return () => window.removeEventListener('pointerdown', onPointer)
  }, [onClose])
  const width = 220
  const height = 28 + HIDE_SPANS.length * 28
  const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
  const top = Math.max(8, Math.min(y, window.innerHeight - height - 8))
  const now = Date.now()
  // Windows passes clicks through transparent parts of the dock. Include the
  // actual popup, even when it extends beyond the rail and the hover card.
  useLayoutEffect(() => {
    const menu = ref.current
    if (!menu) return
    const measure = () => {
      const bounds = menu.getBoundingClientRect()
      const x = Math.floor(bounds.left)
      const y = Math.floor(bounds.top)
      onBounds({ x, y, w: Math.ceil(bounds.right) - x, h: Math.ceil(bounds.bottom) - y })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(menu)
    return () => {
      observer.disconnect()
      onBounds(null)
    }
  }, [left, top, onBounds])
  const title = provider.name
  return (
    <div
      ref={ref}
      className="dock-hide-menu"
      role="menu"
      aria-label={`Hide ${title}`}
      style={{ left, top }}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      <p className="dock-hide-title">{enabled ? `Hide ${title}` : 'The rail keeps its last ring'}</p>
      {HIDE_SPANS.map((choice) => {
        const until = hideDeadline(choice.span, provider.windows, now, period)
        return (
          <button
            key={choice.span}
            type="button"
            role="menuitem"
            disabled={!enabled || until === undefined}
            onClick={() => {
              const deadline = hideDeadline(choice.span, provider.windows, Date.now(), period)
              if (deadline !== undefined) onHide(deadline)
            }}
          >
            {hideChoiceLabel(choice.span, provider.windows, now, period)}
          </button>
        )
      })}
    </div>
  )
}

/// CapacityDockConnectionAction.resolve: the one recovery the bubble offers. A provider the
/// CLI could not read at all needs connecting; one it read and was refused needs reconnecting.
function connectionAction(provider: Provider): 'Connect' | 'Reconnect' | null {
  if (provider.available) return null
  return provider.error ? 'Reconnect' : 'Connect'
}

/// The mac says "Add API Key" where the provider's only credential is a token. Here that is
/// the same two providers whose settings pane offers a paste field.
function actionTitle(provider: Provider, action: 'Connect' | 'Reconnect'): string {
  if ((provider.baseId ?? provider.id) === OPENAI_PLATFORM_ID) return 'Add admin key'
  return ACCEPTS_KEY.includes(provider.id) ? 'Add API Key' : action
}

function checkedLabel(fetchedAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - fetchedAt) / 60_000)
  if (minutes < 1) return 'Checked just now'
  if (minutes < 60) return `Checked ${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return `Checked ${hours}h ${minutes % 60}m ago`
}

/// The mac's footer carries provider facts its own adapters return. The CLI's `quota` output
/// drops those, so the two the dock can still tell honestly are how old the reading is and
/// what the bubble had no room to show.
function footerLines(provider: Provider, fetchedAt: number | null, now: number): string[] {
  const lines: string[] = []
  if (fetchedAt !== null) lines.push(checkedLabel(fetchedAt, now))
  const hidden = provider.windows.length - MAX_WINDOW_COLUMNS
  if (hidden > 0) lines.push(`${hidden} more window${hidden === 1 ? '' : 's'} not shown`)
  return visibleFooterLines(lines, provider.error ?? null).slice(0, 2)
}

function instruction(provider: Provider, quota: QuotaState): string {
  if (quota.cliOutdated) return 'CLI update needed for live quota. Run npm install -g codeburn.'
  if (quota.error) return quota.error
  const name = PROVIDER_NAMES[provider.baseId ?? provider.id] ?? provider.name
  return `Sign in with the ${name} app or CLI. The dock checks again on the quota refresh cadence.`
}

/// A percentage drawn as its own gauge (PercentGaugeText): the glyphs sit dim, and the
/// value's own severity colour fills them left to right up to the value, wiped off on a
/// slant. One band colour, so the fill says how bad it is and the wipe says how far along.
function GaugeText({
  label,
  fraction,
  solid = false,
  lineHeight,
  className,
}: {
  label: string
  fraction: number
  solid?: boolean
  lineHeight: number
  className: string
}) {
  return (
    <span className={`dock-gauge-text ${className}`}>
      {/* The wipe is measured against the glyph run, as it is on the mac, so the run gets a
          box of its own rather than being clipped against the column it is centred in. */}
      <span className="dock-gauge-run">
        <span className="dock-gauge-base">{label}</span>
        <span
          className={`dock-gauge-fill is-${glanceSeverity(fraction)}`}
          // A wipe on a low remaining value would hide its warning color at the limit.
          style={solid ? undefined : { clipPath: gaugeClipPath(fraction, lineHeight) }}
          aria-hidden="true"
        >
          {label}
        </span>
      </span>
    </span>
  )
}

/// One running session. The pill itself is the context gauge: a tinted band over the first
/// N% of its width, faded out at the leading edge so the boundary reads as a gradient rather
/// than a rule. A session waiting on the user recedes; one that is generating does not.
function SessionPill({ g, session, now }: { g: GlanceMetrics; session: LiveSession; now: number }) {
  const fraction = contextFraction(session)
  const remaining = contextRemaining(session)
  const tint = fraction === null ? '' : ` is-${glanceSeverity(fraction)}`
  return (
    <div className={`dock-pill${tint}${isIdle(session) ? ' is-idle' : ''}`}>
      {fraction === null ? null : (
        <span className="dock-pill-fill" style={{ width: `${(clampFraction(fraction) * 100).toFixed(2)}%` }} />
      )}
      <span className="dock-pill-text">
        <span className="dock-pill-title">{sessionTitle(session)}</span>
        <span className="dock-pill-sub">{sessionSubtitle(session, now)}</span>
      </span>
      {fraction === null ? null : (
        <span className="dock-pill-right">
          <GaugeText
            className="dock-pill-pct"
            label={`${Math.round(fraction * 100)}%`}
            fraction={fraction}
            lineHeight={g.pillTitleLine}
          />
          {remaining === null ? null : (
            <span className="dock-pill-left">{compactTokens(remaining)} left</span>
          )}
        </span>
      )}
    </div>
  )
}

/// A provider that is not connected has no quota and no spend to stand in for one, so the
/// windows row gives way to the reconnect guidance entirely (CapacityDockGlance.drawsWindows).
function drawsWindows(connection: Connection): boolean {
  return connection !== 'disconnected' && connection !== 'terminalFailure'
}

function AccountCell({ g, window, current, percentMode }: {
  g: GlanceMetrics
  window: QuotaWindow | null
  current: boolean
  percentMode: DockPercentMode
}) {
  const value = window && dockPercent(window.usedPct, percentMode)
  if (!window || value === null) return <span className="dock-account-cell dock-account-unknown">Unknown</span>
  return (
    <span className="dock-account-cell">
      {current ? (
        <GaugeText className="dock-account-pct" label={`${value}%`} fraction={pct(window.usedPct) / 100}
          solid={percentMode === 'remaining'} lineHeight={g.accountName} />
      ) : (
        // No colour: an old share must not pass for a fine one.
        <span className="dock-account-pct is-old">{value}%</span>
      )}
      <span className="dock-account-detail">{resetsIn(window.resetsAt)}</span>
    </span>
  )
}

/// Every Claude account in place of the one account's windows, one line per text.
export function Accounts({ g, accounts, now, percentMode = 'used' }: {
  g: GlanceMetrics
  accounts: ClaudeAccount[]
  now: number
  percentMode?: DockPercentMode
}) {
  const others = accounts.map((account) => otherLimits(account, now))
  return (
    <section className="dock-glance-block">
      <div className="dock-glance-caption dock-account-head">
        <span className="dock-account-who">{percentMode === 'remaining' ? 'Remaining' : 'Account'}</span>
        <span className="dock-account-cell">5-hour</span>
        <span className="dock-account-cell">Week</span>
      </div>
      <div className="dock-accounts" style={{ height: accountListHeight(g, others.map((rows) => (rows.length > 0 ? 2 : 1))) }}>
        {accounts.map((account, index) => {
          const { reading } = account
          const current = reading !== null && isCurrent(reading, now)
          const detail = reading && [reading.plan, current ? null : ageLabel(reading.at, now)].filter(Boolean).join(' · ')
          return (
            <div className="dock-account" key={account.id}>
              <div className="dock-account-row">
                <span className="dock-account-who">
                  <span className="dock-account-name" title={account.name}>{account.name}</span>
                  <span className="dock-account-detail">{detail}</span>
                </span>
                {reading ? (
                  <>
                    <AccountCell g={g} window={accountWindow(account, '5-hour', now)} current={current} percentMode={percentMode} />
                    <AccountCell g={g} window={accountWindow(account, 'Weekly', now)} current={current} percentMode={percentMode} />
                  </>
                ) : (
                  <span className="dock-account-none">{account.isSignedOut ? 'Not connected' : 'No reading yet'}</span>
                )}
              </div>
              {others[index].length > 0 ? (
                <span className="dock-account-detail">
                  {others[index].map((row) => {
                    const value = dockPercent(row.usedPct, percentMode)
                    return `${displayLabel(row.label)} ${value === null ? '--' : `${value}%`}`
                  }).join(', ')}
                </span>
              ) : null}
            </div>
          )
        })}
      </div>
    </section>
  )
}

/// The glance popover. Sections stack at fixed heights, every one a whole pixel, separated by
/// hairlines drawn as overlays so a rule never adds a pixel the height did not reserve. The
/// page measures the result and Rust lays the window out around it.
function Detail({
  m,
  provider,
  quota,
  percentMode,
  accounts,
  glance,
  budget,
  loading,
  fetchedAt,
}: {
  m: Metrics
  provider: Provider
  quota: QuotaState
  percentMode: DockPercentMode
  accounts: ClaudeAccount[]
  glance: Glance
  budget: number | null
  loading: boolean
  fetchedAt: number | null
}) {
  if (provider.platform) {
    return <PlatformGlance percentMode={percentMode} m={m} provider={provider} account={provider.platform} quota={quota} loading={loading} fetchedAt={fetchedAt} />
  }
  return <QuotaGlance accounts={accounts} percentMode={percentMode} m={m} provider={provider} quota={quota} glance={glance} budget={budget} loading={loading} fetchedAt={fetchedAt} />
}

function QuotaGlance({
  m,
  provider,
  quota,
  accounts,
  percentMode,
  glance,
  budget,
  loading,
  fetchedAt,
}: {
  m: Metrics
  provider: Provider
  quota: QuotaState
  accounts: ClaudeAccount[]
  percentMode: DockPercentMode
  glance: Glance
  budget: number | null
  loading: boolean
  fetchedAt: number | null
}) {
  const g = glanceMetrics(m.detailScale)
  const now = Date.now()
  const connection: Connection = loading ? 'loading' : connectionFor(provider, quota)
  // Only Claude profile rows have session source IDs. Other extra logins have
  // account totals, but a provider-wide live session has no login to match.
  const profile = provider.baseId === 'claude' && provider.id !== 'claude'
  const sessions = profile
    ? sessionsForSource(glance, provider.id)
    : provider.accountId && (provider.baseId === 'grok' || provider.id !== provider.baseId)
      ? null
      : sessionsFor(glance, provider.baseId ?? provider.id)
  const today = ringToday(glance, {
    providerId: provider.baseId ?? provider.id,
    accountId: provider.accountId,
    profileToday: profile ? provider.today : undefined,
  })
  const windows = provider.windows.slice(0, MAX_WINDOW_COLUMNS)
  // An expired login of the first account says nothing about the others, so they stay.
  const drawsAccounts = accounts.length > 1 && (connection !== 'disconnected' || accounts.some(({ reading }) => reading && isCurrent(reading, now)))
  const footer = footerLines(drawsAccounts ? { ...provider, windows: [] } : provider, fetchedAt, now)
  const action = loading ? null : connectionAction(provider)
  // A single window has no siblings to line up with, so it reads as a left-aligned figure
  // rather than as a lone centred digit.
  const windowAlign = windows.length === 1 ? 'start' : 'center'
  const baseId = provider.baseId ?? provider.id
  const title = profile ? `${PROVIDER_NAMES[baseId] ?? baseId} · ${provider.name}` : provider.name
  return (
    <div className="dock-glance">
      <header className="dock-glance-head has-rule">
        <span className="dock-glance-glyph">
          <BadgedGlyph id={baseId} size={m.detailGlyphSize} badge={provider.badge} />
        </span>
        <span className="dock-glance-name">{title}</span>
        {drawsAccounts ? (
          <span className="dock-glance-plan">{accounts.length} accounts</span>
        ) : provider.plan ? (
          <span className="dock-glance-plan">{provider.plan}</span>
        ) : null}
      </header>

      {connection === 'loading' ? <p className="dock-conn is-loading">Refreshing…</p> : null}
      {connection === 'stale' ? <p className="dock-conn is-stale">Last known usage · refreshing</p> : null}
      {connection === 'transientFailure' ? (
        <p className="dock-conn is-retrying">Last known usage · retrying</p>
      ) : null}
      {connection === 'disconnected' ? (
        <div className="dock-conn-block is-disconnected">
          <p className="dock-conn is-disconnected">Not connected</p>
          <p className="dock-conn-instruction">{instruction(provider, quota)}</p>
        </div>
      ) : null}
      {connection === 'terminalFailure' ? (
        <div className="dock-conn-block is-failed">
          <p className="dock-conn is-failed">Reconnect required</p>
          <p className="dock-conn-reason">{provider.error}</p>
          <p className="dock-conn-hint">{instruction(provider, quota)}</p>
        </div>
      ) : null}

      {sessions ? (
        <section className="dock-glance-block has-rule">
          <div className="dock-glance-caption">
            <span>Sessions</span>
            <span className="dock-glance-caption-end">{runningLabel(sessions.length)}</span>
          </div>
          {sessions.length > 0 ? (
            <div className="dock-pills" style={{ height: sessionListHeight(g, sessions.length) }}>
              {sessions.map((session) => (
                <SessionPill key={session.id} g={g} session={session} now={now} />
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      {today ? (
        <section className="dock-glance-block has-rule">
          <div className="dock-glance-caption">
            <span>Today</span>
          </div>
          <div className="dock-today">
            <span className="dock-today-figure">
              <span className="dock-today-cost">{usd(today.cost)}</span>
              <span className="dock-today-burned">burned</span>
            </span>
            <span className="dock-today-stack">
              <span className="dock-today-token">
                <span className="dock-today-arrow">&darr;</span>
                {compactTokens(today.inputTokens)}
              </span>
              <span className="dock-today-token">
                <span className="dock-today-arrow">&uarr;</span>
                {compactTokens(today.outputTokens)}
              </span>
              <span className="dock-today-calls">{thousands(today.calls)} calls</span>
            </span>
          </div>
        </section>
      ) : null}

      {drawsAccounts ? (
        <Accounts g={g} accounts={accounts} now={now} percentMode={percentMode} />
      ) : drawsWindows(connection) ? (
        <section className={`dock-glance-windows${footer.length > 0 ? ' has-rule' : ''}`}>
          {windows.length > 0 && percentMode === 'remaining' && (
            <div className="dock-glance-caption">Quota remaining</div>
          )}
          {windows.length === 0 ? (
            <p className="dock-budget-line">
              {budget && budget > 0 ? `today ${usd(today?.cost ?? 0)} of ${usd(budget)}` : 'no budget set'}
            </p>
          ) : (
            <div className="dock-window-row" style={{ textAlign: windowAlign }}>
              {windows.map((row) => {
                const value = dockPercent(row.usedPct, percentMode)
                const resets = resetsIn(row.resetsAt)
                return (
                  <div className="dock-window-col" key={`${provider.id}-${row.label}`}>
                    <GaugeText
                      className="dock-window-pct"
                      label={value === null ? '--' : `${value}%`}
                      fraction={value === null ? 0 : pct(row.usedPct) / 100}
                      solid={percentMode === 'remaining' && value !== null}
                      lineHeight={g.windowPercent}
                    />
                    <span className="dock-window-label">{displayLabel(row.label)}</span>
                    <span className="dock-window-reset">{resets}</span>
                  </div>
                )
              })}
            </div>
          )}
        </section>
      ) : null}

      {footer.length > 0 ? (
        <section className="dock-footer">
          {footer.map((line) => (
            <p className="dock-footer-line" key={line}>
              {line}
            </p>
          ))}
        </section>
      ) : null}

      {action ? (
        <div className="dock-connect-row">
          <button
            type="button"
            className="dock-connect"
            style={{ background: providerColor(baseId) }}
            onClick={() => void invoke('open_settings_window', { section: baseId })}
          >
            {actionTitle(provider, action)}
          </button>
        </div>
      ) : null}
    </div>
  )
}

/// An OpenAI Platform key's bubble. There are no sessions and no rate windows: what it has is
/// spend, and the one ring the CLI could build for it (OpenAI's own monthly limit, or the
/// reader's balance entry minus spend since, which is only ever an estimate). Billing is
/// always one click away, since that page is the only place the real balance is shown.
function PlatformGlance({
  m,
  provider,
  account,
  quota,
  percentMode,
  loading,
  fetchedAt,
}: {
  m: Metrics
  provider: Provider
  account: PlatformAccount
  quota: QuotaState
  percentMode: DockPercentMode
  loading: boolean
  fetchedAt: number | null
}) {
  const g = glanceMetrics(m.detailScale)
  const now = Date.now()
  const connected = account.connection === 'connected'
  const connection: Connection = loading ? 'loading' : connectionFor(provider, quota)
  const ring = connected ? platformWindows(account)[0] ?? null : null
  const estimate = isEstimate(account)
  const used = ring ? pct(ring.usedPct) : 0
  const resets = ring ? resetsIn(ring.resetsAt) : ''
  const capacity = capacityLine(account)
  // The month and the day are drawn above, so the CLI's notes repeating them are not.
  const notes = (account.notes ?? []).filter((note) => !/^(month to date|today):/i.test(note))
  // Said wherever an estimate is, unless the CLI already said it.
  const grants = estimate && !notes.some((note) => /grant/i.test(note))
    ? ['ChatGPT Pro and Business API credit grants expire monthly and are spent first, so this can run low.']
    : []
  const source = estimate && !notes.some((note) => /your entry/i.test(note)) ? estimateSource(account) : null
  const footer = [
    ...[...(source ? [source] : []), ...notes, ...grants].slice(0, 3),
    ...(fetchedAt !== null ? [checkedLabel(fetchedAt, now)] : []),
  ]
  const settings = () => void invoke('open_settings_window', { section: OPENAI_PLATFORM_ID })
  const billing = () => void openUrl(account.billingUrl || BILLING_URL).catch(() => {})
  return (
    <div className="dock-glance">
      <header className="dock-glance-head has-rule">
        <span className="dock-glance-glyph">
          <BadgedGlyph id={OPENAI_PLATFORM_ID} size={m.detailGlyphSize} badge={provider.badge} />
        </span>
        <span className="dock-glance-name">{provider.name}</span>
        {connected && estimate ? <span className="dock-glance-plan">Estimate</span> : null}
      </header>

      {connection === 'loading' ? <p className="dock-conn is-loading">Refreshing…</p> : null}
      {connected && connection === 'stale' ? <p className="dock-conn is-stale">Last known spend · refreshing</p> : null}
      {connected && connection === 'transientFailure' ? <p className="dock-conn is-retrying">Last known spend · retrying</p> : null}
      {account.connection === 'accessDenied' ? (
        <div className="dock-conn-block is-failed">
          <p className="dock-conn is-failed">Access denied</p>
          <p className="dock-conn-reason">{accountProblem(account)}</p>
          <p className="dock-conn-hint">Add an organization Admin key with Usage API: Read in Settings.</p>
        </div>
      ) : null}
      {account.connection === 'unreachable' ? (
        <div className="dock-conn-block is-failed">
          <p className="dock-conn is-failed is-soft">Unreachable</p>
          <p className="dock-conn-reason">{accountProblem(account)}</p>
          <p className="dock-conn-hint">The dock checks again on the quota refresh cadence.</p>
        </div>
      ) : null}

      {account.spend ? (
        <section className="dock-glance-block has-rule">
          <div className="dock-glance-caption">
            <span>Spend</span>
          </div>
          <div className="dock-today">
            <span className="dock-today-figure">
              <span className="dock-today-cost">{usd(account.spend.monthToDateUsd)}</span>
              <span className="dock-today-burned">this month</span>
            </span>
            <span className="dock-today-stack">
              <span className="dock-today-calls">{usd(account.spend.todayUsd)} today</span>
            </span>
          </div>
        </section>
      ) : null}

      {connected ? (
        <section className={`dock-glance-windows${footer.length > 0 ? ' has-rule' : ''}`}>
          {ring ? (
            <div className="dock-window-row" style={{ textAlign: 'start' }}>
              <div className="dock-window-col">
                <GaugeText
                  className="dock-window-pct"
                  label={`${estimate ? '≈' : ''}${dockPercent(ring.usedPct, percentMode)}%`}
                  solid={percentMode === 'remaining'}
                  fraction={used / 100}
                  lineHeight={g.windowPercent}
                />
                <span className="dock-window-label">{displayLabel(ring.label)}{percentMode === 'remaining' ? ' remaining' : ''}</span>
                <span className="dock-window-detail">
                  {[capacity, resets ? `resets in ${resets}` : ''].filter(Boolean).join(' · ')}
                </span>
              </div>
            </div>
          ) : (
            <p className="dock-budget-line">{limitWarning(account) ?? 'No spend limit or balance entry set'}</p>
          )}
        </section>
      ) : null}

      {footer.length > 0 ? (
        <section className="dock-footer">
          {footer.map((line) => (
            <p className="dock-footer-line dock-footer-note" key={line}>
              {line}
            </p>
          ))}
        </section>
      ) : null}

      <div className="dock-connect-row dock-connect-pair">
        {account.connection === 'accessDenied' ? (
          <button type="button" className="dock-connect" style={{ background: providerColor(OPENAI_PLATFORM_ID) }} onClick={settings}>
            Add admin key
          </button>
        ) : null}
        <button
          type="button"
          className={`dock-connect${account.connection === 'accessDenied' ? ' is-quiet' : ''}`}
          style={account.connection === 'accessDenied' ? undefined : { background: providerColor(OPENAI_PLATFORM_ID) }}
          onClick={billing}
        >
          Open billing
        </button>
      </div>
    </div>
  )
}

/// The metrics the stylesheet needs. Everything the page can set inline is set inline; these
/// are the ones that belong to a rule (gaps, type sizes, the alert dot's corner, and every
/// block height of the glance popover).
function dockVars(m: Metrics): CSSProperties {
  const g = glanceMetrics(m.detailScale)
  return {
    '--dock-row-gap': `${m.rowSpacing}px`,
    '--dock-ring-gap': `${m.ringLabelSpacing}px`,
    '--dock-ring-margin': `${m.ringMargin}px`,
    '--dock-pct-size': `${m.percentTextSize}px`,
    '--dock-caption-size': `${m.captionTextSize}px`,
    '--dock-caption-line': `${m.captionLine}px`,
    '--dock-caption-gap': `${m.captionGap}px`,
    '--dock-alert-size': `${m.alertSize}px`,
    // The mac hangs the badge 19 points out from the ring centre, at 12 points across.
    '--dock-alert-inset': `${Math.round(m.ringSize / 2 - m.alertOffset - m.alertSize / 2)}px`,
    '--glance-inset': `${g.inset}px`,
    '--glance-head-title': `${g.headerTitle}px`,
    '--glance-head-pad-bottom': `${g.headerPadBottom}px`,
    '--glance-head-gap': `${g.headGap}px`,
    '--glance-pad-top': `${g.sectionPadTop}px`,
    '--glance-pad-bottom': `${g.sectionPadBottom}px`,
    '--glance-caption': `${g.captionLine}px`,
    '--glance-line-gap': `${g.lineGap}px`,
    '--glance-block-gap': `${g.blockGap}px`,
    '--glance-pill-h': `${g.pillHeight}px`,
    '--glance-pill-gap': `${g.pillGap}px`,
    '--glance-pill-radius': `${g.pillRadius}px`,
    '--glance-pill-pad-x': `${g.pillPadX}px`,
    '--glance-pill-title': `${g.pillTitleLine}px`,
    '--glance-pill-sub': `${g.pillSubLine}px`,
    '--glance-pill-fade': `${g.pillFade}px`,
    '--glance-today-content': `${g.todayContent}px`,
    '--glance-today-line': `${g.todayLine}px`,
    '--glance-today-calls': `${g.todayCallsLine}px`,
    '--glance-today-line-gap': `${g.todayLineGap}px`,
    '--glance-today-cost-gap': `${g.todayCostGap}px`,
    '--glance-window-pct': `${g.windowPercent}px`,
    '--glance-window-reset': `${g.windowReset}px`,
    '--glance-window-gap': `${g.windowGap}px`,
    '--glance-account-name': `${g.accountName}px`,
    '--glance-account-detail': `${g.accountDetail}px`,
    '--glance-account-gap': `${g.accountGap}px`,
    '--glance-account-col': `${g.accountColumn}px`,
    '--glance-account-col-gap': `${g.accountColumnGap}px`,
    '--glance-connect-h': `${g.connectHeight}px`,
    '--glance-conn-loading': `${g.connLoading}px`,
    '--glance-conn-title': `${g.connTitle}px`,
    '--glance-conn-line': `${g.connLine}px`,
    '--glance-conn-terminal': `${g.connTerminal}px`,
  } as CSSProperties
}

const RAIL_MOTION = (_from: number, to: number) => (to === 1 ? MOTION.railExpand : MOTION.railCollapse)
const ATTACH_MOTION = (_from: number, to: number) => (to === 1 ? MOTION.dockAttach : MOTION.dockDetach)

/// Coming out of the edge, resting, or going back into it.
type Presence = 'entering' | 'present' | 'leaving'

/// Somebody who has asked for less movement gets the rail placed rather than played.
function motionAllowed(): boolean {
  return typeof window.matchMedia === 'function'
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/// How far the rail sits outside the window while it is tucked away: its whole cross extent,
/// pushed toward the edge it is docked to, so nothing of it shows. A floating rail has no edge
/// to hide behind, so it fades and scales instead.
function tuckedTransform(docked: boolean, edge: Edge, cross: number): string {
  if (!docked) return 'scale(0.92)'
  switch (edge) {
    case 'left': return `translateX(${-cross}px)`
    case 'right': return `translateX(${cross}px)`
    case 'top': return `translateY(${-cross}px)`
    default: return `translateY(${cross}px)`
  }
}

const publishCapacity = dockPublisher(summary => invoke<void>('publish_mission_capacity', { summary }))

export function Dock() {
  const [quota, setQuota] = useState<QuotaState>(EMPTY_QUOTA)
  const [claudeAccounts, setClaudeAccounts] = useState<ClaudeAccount[]>([])
  // What the glance bubble draws beside the quota: the sessions running now and today's
  // totals. Rust caches the slice of every payload the popover's own fetch goes past.
  const [glance, setGlance] = useState<Glance>(EMPTY_GLANCE)
  const [budget, setBudget] = useState<number | null>(null)
  const [prefs, setPrefs] = useState<DockPrefs>(DEFAULT_DOCK_PREFS)
  const [menuBounds, setMenuBounds] = useState<Rect | null>(null)
  const [hideMenu, setHideMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  // Nothing may be written back before the stored preferences have arrived: the defaults say
  // nobody has chosen a provider set yet, and acting on that would overwrite one.
  const [prefsLoaded, setPrefsLoaded] = useState(false)
  const [interaction, setInteraction] = useState<Interaction>(REST)
  const [presentationExpanded, setPresentationExpanded] = useState(false)
  const [hovered, setHovered] = useState<string | null>(null)
  const [detailPhase, setDetailPhase] = useState<DetailPhase>('entering')
  const [detailHeight, setDetailHeight] = useState(0)
  const [frame, setFrame] = useState<DockFrame | null>(null)
  // The scale the current frame was laid out for; see the metrics comment below.
  const [layoutScale, setLayoutScale] = useState(DEFAULT_DOCK_PREFS.scale)
  // Attachment while dragging comes straight from the cursor poll; otherwise it eases. The
  // edge it refers to matters: a flare only makes sense on an edge of the rail's own
  // orientation, so nearing a perpendicular edge shows the loose pill until the drop.
  const [drag, setDrag] = useState<{ attachment: number; edge: Edge | null } | null>(null)
  // Where the rail was before a settle, relative to the new window, so it can glide in.
  const [glide, setGlide] = useState<{ dx: number; dy: number; key: number } | null>(null)
  // The rail's whole life in this window, which is created for it and destroyed with it: it
  // opens tucked behind its edge and leaves the same way, and the window itself never moves.
  const [presence, setPresence] = useState<Presence>('entering')
  const { schedule, cancel } = useTimers()

  const interactionRef = useRef(interaction)
  interactionRef.current = interaction
  const hoveredRef = useRef(hovered)
  hoveredRef.current = hovered
  const phaseRef = useRef(detailPhase)
  phaseRef.current = detailPhase
  const pointerRef = useRef<PointerSnapshot>(NO_POINTER)
  const pointedId = useRef<string | null>(null)
  const orderedRef = useRef<RailItem[]>([])
  const detailRef = useRef<HTMLDivElement>(null)
  const press = useRef<{ x: number; y: number; dragged: boolean } | null>(null)
  const suppressClick = useRef(false)
  // The retract's own timer, cleared when the dock comes back on before it has run out.
  const closeTimer = useRef(0)

  // The same store the popover and the settings window use: it polls on the quota refresh
  // cadence with the mac's backoff and jitter, rather than the fixed five minutes this window
  // used to keep to itself, and it stops while nobody could see the rail.
  useEffect(() => subscribeQuota(setQuota), [])
  useEffect(() => subscribeClaudeAccounts(setClaudeAccounts), [])
  useEffect(() => subscribeGlance(setGlance), [])
  useEffect(() => subscribeDailyBudget(setBudget), [])

  const [credits, setCredits] = useState<InstaboxState | null>(null)
  const workspace = IS_WINDOWS && prefs.enabled && prefs.instaboxEnabled && presence !== 'leaving'
    ? prefs.instaboxWorkspace : null
  useEffect(() => {
    if (workspace === null) {
      setCredits(null)
      return
    }
    return watchInstabox(workspace, setCredits)
  }, [workspace])
  const instabox = credits?.selection === workspace ? credits : null

  // The settings window writes these, so the rail follows a switch, a resting provider or a
  // size the moment it is changed rather than at the next refresh.
  useEffect(() => {
    let first = true
    return subscribeDockPrefs(stored => {
      setPrefs(stored)
      if (first) {
        first = false
        setLayoutScale(stored.scale)
        setPrefsLoaded(true)
      }
    })
  }, [])
  // A hide whose time has passed comes back on the next quota read, and the
  // file drops it so a later launch does not keep a finished timer.
  useEffect(() => {
    const active = activeHiddenRings(prefs.hiddenRings, Date.now())
    if (active.length === prefs.hiddenRings.length) return
    void writeDockPrefs({ hiddenRings: active })
  }, [prefs.hiddenRings, quota.fetchedAt])
  // The size the rail is drawn at follows the frame rather than the preference: a rail drawn
  // at a size the window it sits in was not laid out for hangs off its own edge for as long
  // as it takes a round trip to correct. Rust sends the new size and the new frame in one
  // event and they are applied in one render, below.
  const m = metrics(layoutScale)

  // Switching the profiles mode changes what the CLI is asked for (the --claude-profiles
  // flag rides on the preference), so the rail asks for a fresh answer instead of drawing
  // dashed list-mode rings until the cadence ticks.
  const profilesModeRef = useRef(prefs.claudeProfiles)
  useEffect(() => {
    if (profilesModeRef.current === prefs.claudeProfiles) return
    profilesModeRef.current = prefs.claudeProfiles
    if (prefsLoaded) void refreshQuota()
  }, [prefs.claudeProfiles, prefsLoaded])

  // Rides along with the quota poll, so it stops when that does; the store keeps its own wait.
  useEffect(() => {
    if (prefsLoaded) void refreshClaudeAccounts(quota, prefs)
  }, [prefsLoaded, prefs, quota, claudeAccounts])

  // The combined card can still show a working second login when the primary expires.
  const combinedClaude = cardAccounts(claudeAccounts, quota)
  const hasClaudeReading = prefs.claudeProfiles === 'combined'
    && combinedClaude.some(({ reading }) => reading && isCurrent(reading))

  // Until the user edits the set in the settings window, a newly connected provider fills a
  // free slot. The resting provider stays the one already saved. The write reaches the
  // settings window through the same event, so a window open on the Capacity Dock section
  // fills its switches in as the answer arrives.
  useEffect(() => {
    if (!prefsLoaded || quota.fetchedAt === null) return
    // A secondary login may still answer when the primary login fails.
    const connected = quota.providers
      .filter((p) => dockProviderAvailable(quota, p.id) || (p.id === 'claude' && hasClaudeReading))
      .map((p) => p.id)
    const patch = autoSeed(prefs, connected, quota.providers.map((p) => p.id))
    if (patch) void writeDockPrefs(patch)
  }, [prefsLoaded, quota, prefs, hasClaudeReading])

  // Providers: the ones the CLI reports signed in, narrowed to the settings window's choice
  // when one has been made, else the preferred one as a dashed stand-in. An empty choice is
  // "nobody has picked yet", which is why it means everything rather than nothing.
  // In separate mode the claude row is drawn as one captioned row per config directory;
  // provider-id addressing keeps using 'claude', and a 'claude' resting choice rests on the
  // first ring.
  const separateProfiles = prefs.claudeProfiles === 'separate' && quota.claudeProfiles.length > 1
  // Two Codex logins are different limits, so the rail always splits them.
  // Personal keeps the id `codex` so a saved resting choice still lands on it.
  const codexBadges = accountBadges(quota.codexAccounts)
  const codexRows: Provider[] = quota.codexAccounts.length > 1
    ? quota.codexAccounts.map((account) => ({
        id: account.id === 'personal' ? 'codex' : `codex:${account.id}`,
        baseId: 'codex',
        name: `Codex ${account.label}`,
        available: account.available,
        ...(account.plan ? { plan: account.plan } : {}),
        windows: account.windows ?? [],
        ...(account.error ? { error: account.error } : {}),
        caption: account.label,
        accountId: account.id,
        badge: codexBadges[account.id],
      }))
    : []
  // Hides and resting choices follow the key even when a new key sorts ahead of it.
  const platformSplit = quota.platformAccounts.length > 1
  const platformBadges = accountBadges(quota.platformAccounts)
  const grokBuildSplit = quota.grokBuildAccounts.length > 1
  const grokBuildBadges = accountBadges(quota.grokBuildAccounts)
  const grokBuildRows: Provider[] = quota.grokBuildAccounts.map((account) => ({
    ...keyRing('grok', account.id),
    name: `Grok ${account.label}`,
    available: account.available,
    ...(account.plan ? { plan: account.plan } : {}),
    windows: account.windows ?? [],
    ...(account.error ? { error: account.error } : {}),
    caption: account.label,
    ...(grokBuildSplit ? { badge: grokBuildBadges[account.id] } : {}),
  }))
  const platformRows: Provider[] = quota.platformAccounts.map((account) => {
    const problem = accountProblem(account)
    const caption = ringCaption(account) ?? (account.available && account.spend ? 'This month' : null)
    return {
      ...keyRing(OPENAI_PLATFORM_ID, account.id),
      name: platformSplit ? `${OPENAI_PLATFORM_NAME} ${account.label}` : OPENAI_PLATFORM_NAME,
      available: account.available,
      windows: platformWindows(account),
      ...(problem ? { error: problem } : {}),
      ...(caption ? { caption } : {}),
      ...(platformSplit ? { badge: platformBadges[account.id] } : {}),
      platform: account,
    }
  })
  const profileRows: Provider[] = quota.claudeProfiles.map((profile) => ({
    id: profile.id,
    baseId: 'claude',
    name: profile.label,
    // A list-mode answer (fetched while the preference was still combined) carries no
    // windows or availability yet; those rows read as unknown rings until the next refresh.
    available: profile.available ?? false,
    ...(profile.plan ? { plan: profile.plan } : {}),
    windows: profile.windows ?? [],
    ...(profile.error ? { error: profile.error } : {}),
    ...(profile.today ? { today: profile.today } : {}),
    caption: profile.label === 'Default Claude' ? 'Default' : profile.label,
  }))
  const rowBase = (p: Provider) => p.baseId ?? p.id
  const all: Provider[] = quota.providers.flatMap((p): Provider[] => {
    if (separateProfiles && p.id === 'claude') return profileRows
    if (p.id === 'codex' && codexRows.length > 1) return codexRows
    if (p.id === OPENAI_PLATFORM_ID && platformRows.length > 0) return platformRows
    if (p.id === 'grok') {
      // The CLI login keeps its own identity with or without configured keys.
      if (!p.available && grokBuildRows.length > 0) return grokBuildRows
      const login = { ...p, id: 'grok:login:cli', baseId: 'grok' }
      return grokBuildRows.length > 0 ? [...grokBuildRows, { ...login, caption: 'CLI' }] : [login]
    }
    return [p]
  })
  // A second Codex login stays on the rail even when its read failed. The two
  // limits are different subscriptions, so a dashed ring is the honest state. The same
  // goes for a second OpenAI Platform key.
  const keepWhenUnread = (row: Provider) =>
    (row.id === 'claude' && hasClaudeReading)
    || (codexRows.length > 1 && row.baseId === 'codex')
    || (platformSplit && row.baseId === OPENAI_PLATFORM_ID)
    || (row.accountId !== undefined && row.baseId === 'grok')
  const signedIn = all.filter((p) => p.available || keepWhenUnread(p))
  const chosenIds = prefs.providers
  // A saved provider with no login, and no session or spend of its own, is not drawn.
  // Reconnecting puts it back: the id stays in the saved set, and auto-seed still adds a
  // provider the moment it is available again. A timeout, a second Codex login and an extra
  // OpenAI Platform key stay, including as a dashed ring. Nothing chosen yet means everything
  // signed in, which is what the empty set is for until the seed runs.
  const visibleOnRail = (row: Provider) => showOnRail({
    available: row.available,
    error: row.error,
    keepWhenUnread: keepWhenUnread(row),
    inUse: railRowInUse(glance, {
      providerId: row.baseId ?? row.id,
      accountId: row.accountId,
      profileSourceId: row.baseId === 'claude' && row.id !== 'claude' ? row.id : undefined,
      ownToday: row.today,
      platformTodayUsd: row.platform?.spend?.todayUsd,
    }),
  })
  const candidates = chosenIds.length > 0
    ? all.filter((p) => chosenIds.includes(rowBase(p)) && visibleOnRail(p))
    : signedIn
  // A right-click hide drops that ring until its timer. The last ring stays,
  // so a hide can never leave the rail with nothing to rest on.
  const shownIds = ringsOnRail(candidates.map((p) => p.id), prefs.hiddenRings, Date.now())
  const available = candidates.filter((p) => shownIds.has(p.id))
  const rowIds = available.map((p) => p.id)
  // A 'claude' resting choice means the Claude rail; drawn per profile, that is its first ring.
  const restingChoice =
    separateProfiles && prefs.preferred === 'claude' ? profileRows[0]?.id ?? prefs.preferred : prefs.preferred
  const resolvedPreferredId =
    normalizedPreferred(restingChoice, rowIds) ?? restingChoice ?? all[0]?.id ?? 'claude'
  const preferred: Provider = available.find((p) => p.id === resolvedPreferredId) ?? available[0] ?? {
    id: resolvedPreferredId,
    name: PROVIDER_NAMES[resolvedPreferredId] ?? resolvedPreferredId,
    available: false,
    windows: [],
  }
  // Do not invent a dashed ring for a provider the filter just hid.
  const selected = available
  // Reuse this render's filtered rail. A hide or pin changes visibility, never the account's check time.
  const railSignature = JSON.stringify(rowIds)
  useEffect(() => {
    if (!prefsLoaded || quota.loading || quota.fetchedAt === null) return
    void publishCapacity({
      accounts: quota.codexAccounts,
      badges: codexBadges,
      rail: rowIds,
      pinnedId: interaction.pinned ? preferred.id : null,
      failed: quota.retrying || quota.cliOutdated || quota.error !== null,
      cadenceSeconds: dockCadenceSeconds(),
    })
  }, [prefsLoaded, quota, railSignature, interaction.pinned, preferred.id])
  // Append infrastructure only after account selection, hiding and capacity export.
  const displayed: RailItem[] = selected.length === 0
    ? []
    : presentationExpanded
      ? [preferred, ...selected.filter((p) => p.id !== preferred.id)]
      : [preferred]
  if (instabox && (presentationExpanded || !selected.length)) {
    displayed.push({ id: 'instabox', instabox })
  }
  // Hit testing uses a uniform pitch, even when only one account needs a caption.
  const showResetLine = hasResetLine(prefs, layoutScale)
  const captioned = showResetLine || selected.some((p) => Boolean(p.caption))
  const rowExtent = m.rowHeight + (captioned ? m.captionGap + m.captionLine : 0)
  const anchor = frame?.anchor ?? 'start'
  const ordered = anchor === 'end' ? [...displayed].reverse() : displayed
  orderedRef.current = ordered
  const loading = quota.fetchedAt === null && quota.error === null

  // With the preference on the rail never rests on one ring: it reads as pinned, so every
  // selected row stays out and the hover-out collapse has nothing to do.
  const expanded = prefs.keepExpanded || hideMenu !== null || isExpanded(interaction)
  useEffect(() => {
    if (expanded) setPresentationExpanded(true)
  }, [expanded])
  const progress = useEased(expanded ? 1 : 0, RAIL_MOTION, (value) => {
    if (value === 0) setPresentationExpanded(false)
  })

  // Detail lifecycle, port of showDetail / hideDetail / dismissDetail.
  const showDetail = useCallback(
    (id: string) => {
      cancel('detailDismiss')
      if (hoveredRef.current === id) {
        if (phaseRef.current === 'dismissing') setDetailPhase('shown')
        return
      }
      // Past the guard above, so a bubble already on screen for this provider is not a
      // second opening of it.
      track('glance_open')
      setHovered(id)
      setDetailPhase(hoveredRef.current && phaseRef.current === 'shown' ? 'shown' : 'entering')
    },
    [cancel]
  )
  const hideDetail = useCallback(
    (animated = true) => {
      if (!hoveredRef.current) return
      if (!animated) {
        cancel('detailDismiss')
        setHovered(null)
        setDetailPhase('entering')
        return
      }
      setDetailPhase('dismissing')
      schedule('detailDismiss', MOTION.detailDismiss.duration, () => {
        setHovered(null)
        setDetailPhase('entering')
      })
    },
    [cancel, schedule]
  )

  const scheduleCollapse = useCallback(() => {
    schedule('collapse', MOTION.railHoverCloseDelay, () => {
      setInteraction((i) => ({ ...i, collapseGrace: false }))
      const next = { ...interactionRef.current, collapseGrace: false }
      if (canCollapse(next)) hideDetail()
    })
  }, [schedule, hideDetail])

  const railHoverChanged = useCallback(
    (hovering: boolean) => {
      if (interactionRef.current.dragging) return
      cancel('expand')
      cancel('collapse')
      if (hovering) {
        schedule('expand', MOTION.railHoverOpenDelay, () => {
          if (!pointerRef.current.railHovered) return
          setInteraction((i) => ({ ...i, railHovered: true, collapseGrace: false }))
        })
      } else {
        setInteraction((i) => ({ ...i, railHovered: false, collapseGrace: true }))
        scheduleCollapse()
      }
    },
    [cancel, schedule, scheduleCollapse]
  )
  const rowHoverChanged = useCallback(
    (id: string, hovering: boolean) => {
      if (interactionRef.current.dragging) return
      cancel('detailShow')
      cancel('detailExit')
      if (hovering) {
        // Re-entering a row aborts a pending collapse; a row exit must not touch it.
        cancel('collapse')
        schedule('detailShow', MOTION.detailShowDelay, () => showDetail(id))
      } else if (hoveredRef.current === id) {
        // Enough time to cross the transparent gap into the bubble.
        schedule('detailExit', MOTION.detailExitDelay, () => {
          if (interactionRef.current.detailHovered) return
          hideDetail()
          scheduleCollapse()
        })
      }
    },
    [cancel, schedule, showDetail, hideDetail, scheduleCollapse]
  )
  const detailHoverChanged = useCallback(
    (hovering: boolean) => {
      if (interactionRef.current.dragging) return
      cancel('collapse')
      cancel('detailExit')
      setInteraction((i) => ({ ...i, detailHovered: hovering }))
      if (hovering && phaseRef.current === 'dismissing') {
        cancel('detailDismiss')
        setDetailPhase('shown')
      } else if (!hovering) {
        scheduleCollapse()
      }
    },
    [cancel, scheduleCollapse]
  )

  // One entry point for hover, fed by the cursor poll on Windows and by DOM events elsewhere,
  // the way the mac synthesizes hover from its event monitor.
  const applyPointer = useCallback(
    (next: PointerSnapshot) => {
      const prev = pointerRef.current
      pointerRef.current = next
      if (next.detailHovered !== prev.detailHovered) detailHoverChanged(next.detailHovered)
      if (next.railHovered !== prev.railHovered) railHoverChanged(next.railHovered)
      const before = pointedId.current
      const after = next.row === null ? null : orderedRef.current[next.row]?.id ?? null
      if (before !== after) {
        pointedId.current = after
        if (before) rowHoverChanged(before, false)
        if (after) rowHoverChanged(after, true)
      }
    },
    [detailHoverChanged, railHoverChanged, rowHoverChanged]
  )
  const nativePointer = frame?.nativePointer ?? false
  // A returning ring can change the item under a stationary cursor without changing
  // the index reported by the native poll. Compare the rail before preferred-first sorting.
  const hasInstabox = instabox !== null
  useEffect(() => {
    if (nativePointer) applyPointer(pointerRef.current)
  }, [nativePointer, railSignature, hasInstabox, anchor, presentationExpanded, applyPointer])

  // A click already opened the chosen card. Only a preference change from elsewhere
  // should replay the old index when the preferred ring moves.
  const lastPreferred = useRef(preferred.id)
  useEffect(() => {
    if (nativePointer && preferred.id !== lastPreferred.current) applyPointer(pointerRef.current)
    lastPreferred.current = preferred.id
  }, [nativePointer, preferred.id, applyPointer])

  const domPointer = (patch: Partial<PointerSnapshot>) => {
    if (nativePointer) return
    applyPointer({ ...pointerRef.current, ...patch })
  }

  const dismiss = useCallback(() => {
    ;['expand', 'collapse', 'detailShow', 'detailExit'].forEach(cancel)
    setInteraction((i) => ({ ...REST, dragging: i.dragging }))
    hideDetail()
  }, [cancel, hideDetail])

  // The rail emerges once there is a frame to emerge into: before the first layout it has no
  // edge and no size, so there is nothing to tuck it behind. One frame later the transform is
  // released and the transition carries it out. Reduced motion places it and skips the play.
  useEffect(() => {
    if (frame === null || presence !== 'entering') return
    if (!motionAllowed()) {
      setPresence('present')
      return
    }
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => setPresence('present')))
    return () => cancelAnimationFrame(raf)
  }, [frame, presence])

  // Rust asks before it destroys the window, so the rail can go back into the edge rather than
  // vanish. The bubble goes first, then the rail retracts, then the window is released. Rust
  // keeps its own timer, so a page that never gets here costs a moment, not a stuck window.
  //
  // The generation the dismiss carries goes back with the answer. A dock switched off and
  // straight back on reuses this very window, and the retract already under way still finishes:
  // without the number, its answer would destroy the rail that was just switched back on.
  useEffect(() => {
    const listeners = [
      listen<{ generation: number }>('codeburn://dock-dismiss', (event) => {
        const { generation } = event.payload
        setHideMenu(null)
        hideDetail()
        setPresence('leaving')
        window.clearTimeout(closeTimer.current)
        const wait = motionAllowed() ? MOTION.dockDetach.duration : 0
        closeTimer.current = window.setTimeout(() => { void invoke('dock_close', { generation }) }, wait)
      }),
      // The window was kept rather than rebuilt, so the retract is called off here too and the
      // rail comes back out of its edge instead of staying tucked behind it.
      listen('codeburn://dock-present', () => {
        setHideMenu(null)
        window.clearTimeout(closeTimer.current)
        closeTimer.current = 0
        setPresence((current) => (current === 'present' ? current : 'entering'))
      }),
    ]
    return () => {
      window.clearTimeout(closeTimer.current)
      listeners.forEach((p) => void p.then((stop) => stop()))
    }
  }, [hideDetail])

  useEffect(() => {
    const listeners = [
      listen('codeburn://dock-menu-dismiss', () => setHideMenu(null)),
      listen('codeburn://dock-refresh', () => void refreshQuota()),
      listen<PointerSnapshot>('codeburn://dock-pointer', (event) => applyPointer(event.payload)),
      listen<{ attachment: number; edge: Edge | null; frame?: DockFrame }>('codeburn://dock-drag', (event) => {
        setHideMenu(null)
        setDrag({ attachment: event.payload.attachment, edge: event.payload.edge })
        // A rail that has just turned is in a different window, painting a different shape.
        if (event.payload.frame) setFrame(event.payload.frame)
      }),
      listen<{ scale: number; frame: DockFrame }>('codeburn://dock-metrics', (event) => {
        // One render for both, so the rail is never drawn at a size its window was not laid
        // out for. No glide: the rail is changing size in place, not moving home.
        setFrame(event.payload.frame)
        setLayoutScale(event.payload.scale)
      }),
      listen<{ from: Rect; frame: DockFrame }>('codeburn://dock-settled', (event) => {
        const { from, frame: next } = event.payload
        track('dock_drag_end', { edge: next.edge })
        setFrame(next)
        setDrag(null)
        // Glide from centre to centre: the rail may have changed orientation on the way.
        setGlide({
          dx: from.x + from.w / 2 - (next.rail.x + next.rail.w / 2),
          dy: from.y + from.h / 2 - (next.rail.y + next.rail.h / 2),
          key: Date.now(),
        })
        // A re-homed rail starts from a clean hover: the bubble is gone on the Rust side, and
        // the poll re-derives hover from the settled geometry on its next tick.
        ;['expand', 'collapse', 'detailShow', 'detailExit'].forEach(cancel)
        hideDetail(false)
        setInteraction((i) => ({ ...REST, pinned: i.pinned }))
        pointerRef.current = NO_POINTER
        pointedId.current = null
      }),
    ]
    return () => {
      listeners.forEach((p) => void p.then((unlisten) => unlisten()))
    }
  }, [applyPointer, cancel, hideDetail])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && hideMenu) {
        setHideMenu(null)
        return
      }
      // Enter can open the credits card without a pointer hover or a provider pin.
      if (event.key === 'Escape' && hoveredRef.current === 'instabox') {
        if (detailRef.current?.contains(document.activeElement)) {
          document.querySelector<HTMLButtonElement>('.dock-instabox-row')?.focus()
        }
        dismiss()
      } else if (event.key === 'Escape' && isExpanded(interactionRef.current)) dismiss()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dismiss, hideMenu])

  // Dragging: the page owns the 3 px threshold, the cursor poll owns the rest.
  const onPointerDown = (event: ReactPointerEvent) => {
    if (event.button !== 0) return
    suppressClick.current = false
    press.current = { x: event.clientX, y: event.clientY, dragged: false }
    // Keep drag events on the rail, but let a click land on the pressed row so it can pin.
    const row = event.target instanceof Element ? event.target.closest('.dock-row') : null
    const capture = row ?? event.currentTarget
    capture.setPointerCapture(event.pointerId)
  }
  const onClickCapture = (event: ReactMouseEvent) => {
    if (!suppressClick.current) return
    suppressClick.current = false
    event.stopPropagation()
  }
  const onPointerMove = (event: ReactPointerEvent) => {
    const start = press.current
    if (!start || start.dragged) return
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) <= MOTION.dragThreshold) return
    start.dragged = true
    suppressClick.current = true
    ;['expand', 'collapse', 'detailShow', 'detailExit'].forEach(cancel)
    hideDetail(false)
    setInteraction((i) => ({ ...i, dragging: true, railHovered: false, detailHovered: false, collapseGrace: false }))
    // The press point, not the cursor when the command lands: the rail must stay under the
    // finger exactly where it was grabbed.
    void invoke('dock_begin_drag', { x: Math.round(start.x), y: Math.round(start.y) })
  }
  const onPointerUp = () => {
    press.current = null
  }

  const hideTarget = hideMenu ? candidates.find((provider) => provider.id === hideMenu.id) ?? null : null
  useEffect(() => {
    if (!hideTarget || !prefs.enabled) setHideMenu(null)
  }, [hideTarget, prefs.enabled])
  const hideRing = (provider: Provider, until: string | null) => {
    const label = provider.platform ? `${OPENAI_PLATFORM_NAME} ${provider.platform.label}` : provider.name
    const hiddenRings = withHiddenRing(prefs.hiddenRings, { id: provider.id, until, label })
    setPrefs((current) => ({ ...current, hiddenRings }))
    void writeDockPrefs({ hiddenRings })
    setHideMenu(null)
  }

  const onRowClick = (provider: Provider) => {
    if (interactionRef.current.dragging) return
    cancel('expand')
    cancel('collapse')
    const switching = provider.id !== resolvedPreferredId
    // Pinning an already visible provider choice also selects this particular account.
    const pinAccount = (provider.baseId === 'grok' || provider.baseId === OPENAI_PLATFORM_ID)
      && (prefs.preferred === null || prefs.preferred === provider.baseId)
    if (switching || pinAccount) {
      lastPreferred.current = provider.id
      setPrefs((current) => ({ ...current, preferred: provider.id, manualSelection: true }))
      void writeDockPrefs({ preferred: provider.id, manualSelection: true })
    }
    if (switching) {
      track('dock_provider_switch', { provider: rowBase(provider) })
      setInteraction((i) => (i.pinned ? i : { ...i, pinned: true }))
    } else {
      setInteraction((i) => ({ ...i, pinned: !i.pinned }))
    }
    showDetail(provider.id)
  }

  // The bubble is laid out at its natural height first; its frame is computed from that.
  useLayoutEffect(() => {
    if (!hovered) {
      setDetailHeight(0)
      return
    }
    const el = detailRef.current
    if (el) setDetailHeight(Math.ceil(el.offsetHeight))
  }, [hovered, quota, claudeAccounts, glance, budget, m, prefs.percentMode, instabox])

  const rows = ordered.length
  const totalRows = Math.max(selected.length + (instabox ? 1 : 0), 1)
  const detailRow = hovered ? ordered.findIndex((p) => p.id === hovered) : -1
  const detailRequest = hovered && detailHeight > 0 && detailRow >= 0 ? { row: detailRow, height: detailHeight } : null
  // The window is sized from the last request Rust accepted. A later show() used to replace
  // that with one uncaptioned row and publish the short frame; depending on the rail length
  // sends the real row count again so the window grows back around the rings.
  const frameRail = frame == null ? 0 : (frame.vertical ? frame.rail.h : frame.rail.w)
  useEffect(() => {
    let stale = false
    void invoke<DockFrame>('dock_set_layout', {
      request: { rows, totalRows, expanded: presentationExpanded, detail: detailRequest, captioned, menu: menuBounds },
    }).then((next) => {
      if (!stale) setFrame(next)
    })
    return () => {
      stale = true
    }
    // detailRequest is derived from the two scalars below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, totalRows, presentationExpanded, detailRow, detailHeight, m, captioned, frameRail, menuBounds])

  // Entering: the card is placed while invisible, then slides in on the next frame.
  const detailPlaced = frame?.detail != null && detailRequest != null
  useEffect(() => {
    if (detailPhase !== 'entering' || !detailPlaced) return
    const raf = requestAnimationFrame(() => setDetailPhase('shown'))
    return () => cancelAnimationFrame(raf)
  }, [detailPhase, detailPlaced])

  // Attachment: 1 docked, 0 loose. Eases home after a drop; tracks the poll during a drag.
  const attachmentTarget = frame?.docked ? 1 : 0
  const easedAttachment = useEased(attachmentTarget, ATTACH_MOTION)
  const railVertical = frame?.vertical ?? true
  const dragEdgeFits = drag?.edge != null && isVertical(drag.edge) === railVertical
  const attachment = drag ? (dragEdgeFits ? drag.attachment : 0) : easedAttachment
  const flareEdge: Edge = dragEdgeFits && drag?.edge ? drag.edge : (frame?.edge ?? 'right')

  // Glide: after a settle the rail starts where it was dropped and eases into place.
  const glideKey = glide?.key ?? 0
  const glideProgress = useEased(glideKey ? 1 : 0, () => (frame?.docked ? MOTION.dockAttach : MOTION.dockDetach))
  const glideDx = glide ? glide.dx * (1 - glideProgress) : 0
  const glideDy = glide ? glide.dy * (1 - glideProgress) : 0
  useEffect(() => {
    if (glide && glideProgress >= 1) setGlide(null)
  }, [glide, glideProgress])

  // The mac's second appearance. Windows cannot shape its acrylic material, so the glass is
  // painted inside the same outline as the graphite surface: translucent enough for the
  // desktop to move behind it, dark enough to carry the warm off-white type over any
  // wallpaper, with a brighter rim than graphite gets.
  const glass = prefs.theme === 'glass'
  const surfaceFill = glass ? 'url(#dock-glass-fill)' : 'url(#dock-rail-fill)'
  // The bubble may keep its own surface: a Glass rail can carry a Graphite bubble so the
  // figures stay readable over any wallpaper. `match` is what it always did.
  const bubbleGlass = prefs.detailTheme === 'match' ? glass : prefs.detailTheme === 'glass'
  const bubbleFill = bubbleGlass ? 'url(#dock-glass-fill)' : 'url(#dock-rail-fill)'
  const edge = flareEdge
  const vertical = railVertical
  const cross = vertical ? m.railWidth : m.horizontalRailWidth
  const pad = alongPad(m, attachment)
  // The shape grows by the same caption allowance the rows and Rust's layout already carry.
  const rowM = captioned ? { ...m, rowHeight: rowExtent } : m
  const restLength = railLength(rowM, 1, attachment)
  const rowScale = frame?.rowScale ?? 1
  const targetLength = 2 * pad + (railLength(rowM, rows, attachment) - 2 * pad) * rowScale
  const bodyLength = Math.round(restLength + (targetLength - restLength) * progress)
  const railRect = frame?.rail ?? { x: 0, y: 0, w: cross, h: restLength }
  // The frame's rail is the target; the visual rail grows from the anchored end toward it.
  const railTarget = vertical ? railRect.h : railRect.w
  const alongOffset = anchor === 'end' ? railTarget - bodyLength : 0
  const railLeft = (vertical ? railRect.x : railRect.x + alongOffset) + glideDx
  const railTop = (vertical ? railRect.y + alongOffset : railRect.y) + glideDy
  const railW = vertical ? cross : bodyLength
  const railH = vertical ? bodyLength : cross
  const shape = railPath(m, edge, cross, bodyLength, attachment)
  // A docked rail's outer edge is the window's own edge, because the window is sized from the
  // rail. Pinning it there with `right`/`bottom` rather than `left`/`top` is what keeps it
  // flush while the window is resized underneath it: a size change moves the window before
  // the page can repaint, and a left-anchored rail rides that move away from its edge for a
  // frame, which reads as the rail coming loose.
  const railPosition: CSSProperties =
    frame?.docked && frame.edge === 'right'
      ? { right: -glideDx, top: railTop }
      : frame?.docked && frame.edge === 'bottom'
        ? { left: railLeft, bottom: -glideDy }
        : { left: railLeft, top: railTop }

  // Tucked behind the edge before the entrance plays and again once the retract starts.
  const tucked = presence !== 'present'

  const hoveredProvider = hovered ? (ordered.find((p) => p.id === hovered) ?? null) : null
  const detailFrame = frame?.detail ?? null
  const tailEdge = opposite(frame?.bubbleSide ?? 'left')
  const detailW = m.detailWidth
  const detailH = detailHeight
  const tail = detailFrame ? detailFrame.tail : (isVertical(tailEdge) ? detailH : detailW) / 2

  // Rows hug the reveal origin: the anchored end gets the along padding, the other end floats.
  const rowsStyle: CSSProperties = vertical
    ? {
        flexDirection: 'column',
        left: m.railCrossPad,
        right: m.railCrossPad,
        top: anchor === 'end' ? 'auto' : pad,
        bottom: anchor === 'end' ? pad : 'auto',
      }
    : {
        flexDirection: 'row',
        top: 0,
        bottom: 0,
        left: anchor === 'end' ? 'auto' : pad,
        right: anchor === 'end' ? pad : 'auto',
      }
  if (rowScale < 1) {
    // Keep circles round, including on horizontal rails where flex could shrink the
    // buttons before the transform. Rust uses the same scale for hover and hit tests.
    if (!vertical) rowsStyle.width = 'max-content'
    rowsStyle.transformOrigin = vertical
      ? (anchor === 'end' ? 'center bottom' : 'center top')
      : (anchor === 'end' ? 'right center' : 'left center')
    rowsStyle.transform = `scale(${1 + (rowScale - 1) * progress})`
  }

  return (
    <div
      className="dock"
      style={dockVars(m)}
      onContextMenu={(e) => {
        e.preventDefault()
        void invoke('dock_context_menu')
      }}
    >
      <div
        className={`dock-rail${interaction.dragging ? ' is-dragging' : ''}${tucked ? ' is-tucked' : ''}${presence === 'leaving' ? ' is-leaving' : ''}`}
        style={{
          ...railPosition,
          width: railW,
          height: railH,
          clipPath: `path('${shape}')`,
          ...(tucked ? { transform: tuckedTransform(Boolean(frame?.docked), edge, cross), opacity: frame?.docked ? 1 : 0 } : {}),
        }}
        onMouseEnter={() => domPointer({ railHovered: true })}
        onMouseLeave={() => domPointer({ railHovered: false, row: null })}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClickCapture={onClickCapture}
      >
        <svg className="dock-surface" width={railW} height={railH} viewBox={`0 0 ${railW} ${railH}`} aria-hidden="true">
          <defs>
            <linearGradient id="dock-rail-fill" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#131416" />
              <stop offset="0.46" stopColor="#09090A" />
              <stop offset="1" stopColor="#030304" />
            </linearGradient>
            <linearGradient id="dock-glass-fill" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#2A2C31" stopOpacity="0.60" />
              <stop offset="0.46" stopColor="#131416" stopOpacity="0.66" />
              <stop offset="1" stopColor="#060607" stopOpacity="0.74" />
            </linearGradient>
            <linearGradient id="dock-glass-edge" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0.22" />
              <stop offset="0.55" stopColor="#fff" stopOpacity="0.14" />
              <stop offset="1" stopColor="#fff" stopOpacity="0.20" />
            </linearGradient>
            <radialGradient id="dock-rail-glow" cx="0" cy="0" r="180" gradientUnits="userSpaceOnUse">
              <stop offset="0" stopColor="#fff" stopOpacity="0.055" />
              <stop offset="1" stopColor="#fff" stopOpacity="0" />
            </radialGradient>
            <linearGradient id="dock-rail-edge" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#fff" stopOpacity="0.05" />
              <stop offset="0.55" stopColor="#fff" stopOpacity="0.09" />
              <stop offset="0.86" stopColor="#fff" stopOpacity="0.14" />
              <stop offset="1" stopColor="#fff" stopOpacity="0.08" />
            </linearGradient>
          </defs>
          <path d={shape} fill={surfaceFill} />
          <path d={shape} fill="url(#dock-rail-glow)" />
          <path
            d={shape}
            fill="none"
            stroke={glass ? 'url(#dock-glass-edge)' : 'url(#dock-rail-edge)'}
            strokeWidth={Math.max(0.6, m.scale * 0.8)}
          />
        </svg>
        <div className="dock-rows" style={rowsStyle}>
          {ordered.map((provider, index) => {
            const isPreferred = 'instabox' in provider ? selected.length === 0 : provider.id === preferred.id
            const reveal = isPreferred ? 0 : m.rowReveal * (1 - progress)
            const rowProps = {
              m,
              shape: prefs.gaugeShape,
              showResetLine,
              style: {
                width: vertical ? cross - m.railCrossPad * 2 : rowExtent,
                height: rowExtent,
                opacity: isPreferred ? 1 : progress,
                transform: vertical ? `translateY(${reveal}px)` : `translateX(${reveal}px)`,
              },
              onEnter: () => domPointer({ row: index }),
              onLeave: () => domPointer({ row: null }),
            }
            if ('instabox' in provider) {
              return <InstaboxRow key={provider.id} {...rowProps} state={provider.instabox} onClick={() => showDetail(provider.id)} />
            }
            return (
              <Row
                key={provider.id}
                {...rowProps}
                provider={provider}
                fetchedAt={quota.fetchedAt}
                loading={loading}
                windowMode={dockWindowMode(prefs, rowBase(provider))}
                percentMode={prefs.percentMode}
                onClick={() => onRowClick(provider)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  setHideMenu({ id: provider.id, x: event.clientX, y: event.clientY })
                }}
              />
            )
          })}
        </div>
      </div>

      {hideMenu && hideTarget ? (
        <HideMenu
          provider={hideTarget}
          period={{ mode: dockWindowMode(prefs, rowBase(hideTarget)), fetchedAt: quota.fetchedAt }}
          x={hideMenu.x}
          y={hideMenu.y}
          enabled={canHideRing(hideTarget.id, candidates.map((provider) => provider.id), prefs.hiddenRings, Date.now())}
          onHide={(until) => hideRing(hideTarget, until)}
          onBounds={setMenuBounds}
          onClose={() => setHideMenu(null)}
        />
      ) : null}

      {hoveredProvider ? (
        <div
          ref={detailRef}
          className={`dock-detail is-${detailPhase} is-tail-${tailEdge}${detailPlaced ? '' : ' is-measuring'}`}
          style={{ left: detailFrame?.x ?? 0, top: detailFrame?.y ?? 0, width: detailW, padding: detailPadding(m, tailEdge) }}
          onMouseEnter={() => domPointer({ detailHovered: true })}
          onMouseLeave={() => domPointer({ detailHovered: false })}
        >
          {detailH > 0 ? (
            <svg className="dock-surface" width={detailW} height={detailH} viewBox={`0 0 ${detailW} ${detailH}`} aria-hidden="true">
              <path d={bubblePath(tailEdge, detailW, detailH, tail)} fill={bubbleFill} />
              <path d={bubblePath(tailEdge, detailW, detailH, tail)} fill="url(#dock-rail-glow)" />
              <path
                d={bubblePath(tailEdge, detailW, detailH, tail)}
                fill="none"
                stroke={bubbleGlass ? 'rgba(255,255,255,0.20)' : 'rgba(255,255,255,0.09)'}
                strokeWidth={Math.max(0.5, m.detailScale)}
              />
            </svg>
          ) : null}
          {'instabox' in hoveredProvider ? (
            <InstaboxGlance state={hoveredProvider.instabox} glyphSize={m.detailGlyphSize} />
          ) : (
            <Detail
              m={m}
              provider={hoveredProvider}
              quota={quota}
              percentMode={prefs.percentMode}
              accounts={hoveredProvider.id === 'claude' ? combinedClaude : []}
              glance={glance}
              budget={budget}
              loading={loading}
              fetchedAt={quota.fetchedAt}
            />
          )}
        </div>
      ) : null}
    </div>
  )
}
