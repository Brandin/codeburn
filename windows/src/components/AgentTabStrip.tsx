import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type WheelEvent } from 'react'
import type { MenubarPayload, ProviderIssue } from '../lib/payload'
import type { CurrencyState } from '../lib/currency'
import { formatCompactCurrency, formatCurrency, isEstimatedCost, plural } from '../lib/currency'
import { accountBadges, issueLines, issuesForTab } from '../lib/accounts'
import { accountRowsOf, countedDetails, headlineEstimatedUSD } from '../lib/providerDetails'
import { severity, summaryForAccount, tabSummary, type QuotaState, type QuotaSummary } from '../lib/quota'
import { WATCHED_TOOLS, watchedSource } from '../lib/watched'
import { BadgedGlyph } from '../providerIcons'
import { ChevronRight, WarningIcon } from './Icons'
import { QuotaPopover } from './QuotaPopover'

/// Any provider id the CLI reports, plus `all`. The CLI's own ids are what `--provider`
/// accepts, so a tab built from the payload is directly usable as a filter argument.
export type Provider = string

export const ALL_PROVIDER: Provider = 'all'

/// The popover's horizontal gutter, which the strip and the hover cards share.
const GUTTER = 12

export type ProviderTab = {
  id: Provider
  label: string
  cost: number
  /// False only for a known tool the payload never mentioned: it stays visible, dimmed,
  /// so a first-time reader can see what CodeBurn watches for.
  detected: boolean
  estimatedCostUSD?: number
  /// Where CodeBurn would find this tool, shown in the hover preview when it is missing.
  source: string | null
  /// The CLI leaves this provider out of the headline, so the All chip does too.
  excludedFromTotal?: boolean
  /// On one login's or key's tab of a provider whose spend splits across two or more: its
  /// resolved id (what `--account` takes), its label, the provider's own label and the
  /// letter badge the glyph carries. `label` is then "Codex · Personal".
  account?: string
  accountLabel?: string
  providerLabel?: string
  badge?: string
  /// Keys whose usage read failed this run, so a $0 tab says why.
  issues?: ProviderIssue[]
}

/// A tab's identity in the strip: the provider, or the provider and one of its accounts.
export function tabKey(tab: Pick<ProviderTab, 'id' | 'account'>): string {
  return tab.account ? `${tab.id}#${tab.account}` : tab.id
}

/// The tab for a selection, if the strip has one. A provider picked as a whole has no tab of
/// its own once it splits; the strip outlines its account tabs instead.
export function tabFor(tabs: ProviderTab[], provider: Provider, account: string | null): ProviderTab | null {
  return tabs.find(t => t.id === provider && (t.account ?? null) === account) ?? null
}

/// The tools the app can describe without any help from the payload. Used only when the CLI
/// reports no provider with activity, which is the first-run case the copy is written for.
/// Both the label and the location come from lib/watched, which the empty state reads too.
const KNOWN_TOOLS: Array<{ id: Provider; label: string; source: string }> = WATCHED_TOOLS.map(t => ({
  id: t.id,
  label: t.label,
  source: watchedSource(t),
}))

/// Provider marks from mac/Sources/CodeBurnMenubar/Views/AgentTabStrip.swift (ProviderFilter
/// .color), keyed by the CLI provider id rather than the Swift case name. Kept for the
/// surfaces that still want a brand colour; the tab chips themselves carry none.
const PROVIDER_COLORS: Record<string, string> = {
  all: '#C9521D',
  claude: '#C9521D',
  cline: '#238A7E',
  codewhale: '#38BDF8',
  'command-code': '#10B981',
  codex: '#4A7D5C',
  cursor: '#3F6B8C',
  'cursor-agent': '#4EC9B0',
  copilot: '#6D8FA6',
  devin: '#25A08D',
  droid: '#7C3AED',
  gemini: '#4485F4',
  'ibm-bob': '#0F62FE',
  'kilo-code': '#009688',
  kiro: '#4A9EC4',
  kimi: '#A4C639',
  kimicode: '#A3E635',
  'lingtai-tui': '#22A7A0',
  openclaw: '#DA7056',
  openclaude: '#C2416B',
  opencode: '#5B835B',
  'openai-platform': '#10A37F',
  pi: '#B26B3D',
  qwen: '#615EEB',
  omp: '#8B5CB0',
  amp: '#3A3A3C',
  crush: '#E06C9F',
  antigravity: '#FF7A45',
  goose: '#B78D52',
  grok: '#8E8E93',
  hermes: '#C7523E',
  zcode: '#526ED6',
}

export function providerColor(id: Provider): string {
  return PROVIDER_COLORS[id] ?? 'var(--label-3)'
}

/// The tabs for a payload: All first, then every provider the CLI saw activity for, dearest
/// first. Falls back to the known-tool list only when the payload names nobody, so a fresh
/// machine still shows what is being watched. The All chip is the CLI's headline, so a
/// provider the headline leaves out keeps its own tab but adds nothing to All.
///
/// A provider whose spend splits across two or more logins or keys gets one tab per account
/// in its place, in the CLI's order (default login first), each the provider glyph with the
/// account's letter badge. The All chip stays the CLI's headline: it is summed from the
/// provider rows, never from the account tabs. A row whose key could not be read keeps a tab
/// even at $0, so the reason has somewhere to be shown.
export function providerTabs(payload: MenubarPayload | null): ProviderTab[] {
  const details = payload?.current.providerDetails ?? []
  const active = details.filter(d => (d.issues?.length ?? 0) > 0 || (d.hasUsage ?? (d.cost > 0 || (d.calls ?? 0) > 0)))
  if (active.length > 0) {
    const sorted = [...active].sort((a, b) => (b.cost - a.cost) || a.label.localeCompare(b.label))
    const total = countedDetails(sorted).reduce((sum, d) => sum + d.cost, 0)
    return [
      {
        id: ALL_PROVIDER, label: 'All', cost: total, detected: true,
        estimatedCostUSD: headlineEstimatedUSD(sorted), source: 'every detected tool',
      },
      ...sorted.flatMap((d): ProviderTab[] => {
        const shared = {
          detected: true,
          source: null,
          ...(d.excludedFromTotal ? { excludedFromTotal: true } : {}),
        }
        const accounts = accountRowsOf(d)
        if (!accounts) {
          const issues = issuesForTab(d.issues, null, [])
          return [{
            ...shared,
            id: d.id,
            label: d.label,
            cost: d.cost,
            estimatedCostUSD: d.estimatedCostUSD,
            ...(issues.length > 0 ? { issues } : {}),
          }]
        }
        const badges = accountBadges(accounts)
        const ids = accounts.map(a => a.id)
        return accounts.map((a): ProviderTab => {
          const issues = issuesForTab(d.issues, a.id, ids)
          return {
            ...shared,
            id: d.id,
            label: `${d.label} · ${a.label}`,
            cost: a.cost,
            estimatedCostUSD: a.estimatedCostUSD,
            account: a.id,
            accountLabel: a.label,
            providerLabel: d.label,
            badge: badges[a.id],
            ...(issues.length > 0 ? { issues } : {}),
          }
        })
      }),
    ]
  }
  const legacy = payload?.current.providers ?? {}
  const known = KNOWN_TOOLS.map(t => ({
    id: t.id,
    label: t.label,
    cost: legacy[t.id] ?? 0,
    detected: t.id in legacy,
    source: t.source,
  }))
  const total = known.reduce((sum, t) => sum + t.cost, 0)
  return [
    { id: ALL_PROVIDER, label: 'All', cost: total, detected: known.some(t => t.detected), source: 'every detected tool' },
    ...known,
  ]
}

export function providerLabel(tabs: ProviderTab[], id: Provider, account: string | null = null): string {
  const tab = tabFor(tabs, id, account)
  if (tab) return tab.label
  const any = tabs.find(t => t.id === id)
  return any?.providerLabel ?? any?.label ?? id
}

/// What a screen reader announces for a tab, or undefined when its face already says it. An
/// account tab's face is a glyph and a letter, and the warning on a tab whose key was refused
/// is an icon, so either tab gets its label, its cost when it shows one, and the warning in
/// words.
export function tabAccessibleName(tab: ProviderTab, currency: CurrencyState): string | undefined {
  const flagged = (tab.issues?.length ?? 0) > 0
  if (!tab.account && !flagged) return undefined
  const parts = [tab.label]
  if (tab.detected && tab.cost > 0) {
    const shown = formatCompactCurrency(tab.cost, currency)
    parts.push(isEstimatedCost(tab.cost, tab.estimatedCostUSD, shown) ? `about ${shown}` : shown)
  }
  if (flagged) parts.push('needs attention')
  return parts.join(', ')
}

/// The quota card a tab shows: one account's own windows on an account tab, else the
/// provider's.
function summaryForChip(quota: QuotaState, tab: ProviderTab): QuotaSummary | null {
  if (tab.account) return summaryForAccount(quota, tab.id, tab.account)
  return tabSummary(quota, tab.id)
}

/// Hover delays from AgentTab in AgentTabStrip.swift.
const QUOTA_HOVER_IN_MS = 250
const QUOTA_HOVER_OUT_MS = 150
const QUOTA_CARD_WIDTH = 260

type Props = {
  selected: Provider
  /// The account tab picked within `selected`, or null for the provider as a whole.
  selectedAccount: string | null
  onSelect: (p: Provider, account: string | null) => void
  payload: MenubarPayload | null
  currency: CurrencyState
  quota: QuotaState
}

export function AgentTabStrip({ selected, selectedAccount, onSelect, payload, currency, quota }: Props) {
  // Both keyed by tabKey, since two account tabs share a provider id.
  const [hovered, setHovered] = useState<string | null>(null)
  const [quotaCard, setQuotaCard] = useState<{ key: string; left: number } | null>(null)
  const [overflowing, setOverflowing] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const hoverTimer = useRef<number>(0)
  // A click dismisses the card and holds it dismissed until the pointer leaves the tab, so
  // switching provider does not leave a card sitting over the view you just switched to.
  const clickDismissed = useRef(false)
  const previewId = useId()
  const tabs = providerTabs(payload)

  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (scroller.current && e.deltaY !== 0 && e.deltaX === 0) {
      scroller.current.scrollLeft += e.deltaY
    }
  }

  /// The mac calls the strip overflowing 30pt before the content actually clips, so the
  /// chevrons appear while there is still room for them. Both measurements are of elements
  /// the chevrons do not resize, so showing them cannot feed back into the decision.
  const measure = useCallback(() => {
    if (row.current && content.current) {
      setOverflowing(content.current.scrollWidth > row.current.clientWidth - 30)
    }
  }, [])

  useLayoutEffect(measure)
  useEffect(() => {
    const el = row.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [measure])

  // Keep the active tab in view, the way the mac scrolls it to centre on every change.
  useEffect(() => {
    scroller.current?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
  }, [selected, selectedAccount, tabs.length])

  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])

  const isActive = (tab: ProviderTab) => tab.id === selected && (tab.account ?? null) === selectedAccount
  // A provider picked as a whole that has since split into account tabs: none of them is
  // what is on screen, so all of them are outlined instead of one being lit.
  const groupSelected = selectedAccount === null && !tabs.some(isActive)
  const inGroup = (tab: ProviderTab) => groupSelected && tab.id === selected && tab.account !== undefined
  const activeIndex = tabs.findIndex(isActive)
  const index = Math.max(0, activeIndex >= 0 ? activeIndex : tabs.findIndex(t => t.id === selected))
  const step = (direction: -1 | 1) => {
    const target = tabs[Math.min(Math.max(index + direction, 0), tabs.length - 1)]
    if (target && target.detected) onSelect(target.id, target.account ?? null)
  }

  const enter = (tab: ProviderTab, event: ReactMouseEvent<HTMLElement>) => {
    setHovered(tabKey(tab))
    window.clearTimeout(hoverTimer.current)
    if (clickDismissed.current || summaryForChip(quota, tab) === null) return
    // Centre the card under its tab, then keep it inside the popover's gutters.
    const chip = event.currentTarget.getBoundingClientRect()
    const strip = row.current?.getBoundingClientRect()
    const span = strip ? strip.width - 2 * GUTTER : QUOTA_CARD_WIDTH
    const centred = chip.left + chip.width / 2 - (strip?.left ?? 0) - GUTTER - QUOTA_CARD_WIDTH / 2
    const left = Math.min(Math.max(centred, 0), Math.max(0, span - QUOTA_CARD_WIDTH))
    hoverTimer.current = window.setTimeout(() => setQuotaCard({ key: tabKey(tab), left }), QUOTA_HOVER_IN_MS)
  }

  const leave = () => {
    setHovered(null)
    clickDismissed.current = false
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => setQuotaCard(null), QUOTA_HOVER_OUT_MS)
  }

  const preview = hovered ? previewFor(hovered, tabs, currency) : null
  const cardTab = quotaCard ? tabs.find(t => tabKey(t) === quotaCard.key) ?? null : null
  const card = cardTab ? summaryForChip(quota, cardTab) : null

  return (
    <div className="agent-tabs-wrap" onMouseLeave={leave}>
      <div className="agent-tabs-row" ref={row}>
        {overflowing && (
          <button
            type="button"
            className="tab-chevron"
            disabled={index <= 0}
            aria-label="Show previous providers"
            onClick={() => step(-1)}
          >
            <ChevronRight size={11} style={{ transform: 'rotate(180deg)' }} />
          </button>
        )}
        <nav className="agent-tabs" aria-label="Provider" ref={scroller} onWheel={onWheel}>
          <div className="agent-tabs-content" ref={content}>
            {tabs.map(tab => {
              const active = isActive(tab)
              const key = tabKey(tab)
              const summary = summaryForChip(quota, tab)
              const cost = tab.detected && tab.cost > 0 && (
                <span className="tab-cost">{isEstimatedCost(tab.cost, tab.estimatedCostUSD, formatCompactCurrency(tab.cost, currency)) ? '~' : ''}{formatCompactCurrency(tab.cost, currency)}</span>
              )
              const issue = tab.issues && tab.issues.length > 0 && (
                <span className="tab-issue" aria-hidden="true"><WarningIcon size={9} /></span>
              )
              return (
                <button
                  key={key}
                  type="button"
                  data-active={active}
                  className={`tab ${active ? 'tab-active' : ''} ${inGroup(tab) ? 'tab-group-active' : ''} ${tab.account ? 'tab-account' : ''} ${tab.detected ? '' : 'tab-muted'}`}
                  aria-pressed={active}
                  aria-disabled={!tab.detected}
                  aria-label={tabAccessibleName(tab, currency)}
                  // The preview says why a key was refused; it is this tab's description
                  // while it is up for this tab.
                  aria-describedby={preview && hovered === key ? previewId : undefined}
                  title={tab.account ? tab.label : undefined}
                  onMouseEnter={event => enter(tab, event)}
                  onFocus={() => setHovered(key)}
                  onClick={() => {
                    clickDismissed.current = true
                    window.clearTimeout(hoverTimer.current)
                    setQuotaCard(null)
                    if (tab.detected) onSelect(tab.id, tab.account ?? null)
                  }}
                >
                  {tab.account ? (
                    <span className="tab-chip tab-chip-account">
                      <BadgedGlyph id={tab.id} size={14} badge={tab.badge} />
                      {issue}
                      {cost}
                    </span>
                  ) : (
                    <span className="tab-chip">
                      <span className="tab-label">{tab.label}</span>
                      {issue}
                      {cost}
                    </span>
                  )}
                  {summary && <QuotaCapsule quota={summary} active={active} />}
                </button>
              )
            })}
          </div>
        </nav>
        {overflowing && (
          <button
            type="button"
            className="tab-chevron"
            disabled={index >= tabs.length - 1}
            aria-label="Show next providers"
            onClick={() => step(1)}
          >
            <ChevronRight size={11} />
          </button>
        )}
      </div>
      {(preview || card) && (
        <div className="tab-hover">
          {preview && (
            <div className="tab-preview" role="tooltip" id={previewId}>
              <div className="tab-preview-title">{preview.title}</div>
              <div className="tab-preview-body">{preview.body}</div>
            </div>
          )}
          {card && quotaCard && (
            <div className="quota-anchor" style={{ marginLeft: quotaCard.left }} role="tooltip">
              <QuotaPopover quota={card} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/// AgentTabQuotaBar: the 3px capsule under a tab whose provider reports live quota. Solid red
/// when the credential needs re-connecting, so a broken provider reads as broken at a glance.
function QuotaCapsule({ quota, active }: { quota: QuotaSummary; active: boolean }) {
  const percent = quota.headline?.usedPct
  const broken = quota.connection === 'terminalFailure'
  const tone = percent === undefined ? 'normal' : severity(percent)
  return (
    <span className={`tab-quota ${active ? 'tab-quota-active' : ''}`}>
      {broken ? (
        <span className="tab-quota-fill is-danger" style={{ width: '100%' }} />
      ) : percent !== undefined ? (
        <span
          className={`tab-quota-fill is-${tone} ${active && tone === 'normal' ? 'tab-quota-fill-active' : ''}`}
          style={{ width: `${Math.min(100, Math.max(2, percent))}%` }}
        />
      ) : null}
    </span>
  )
}

function previewFor(key: string, tabs: ProviderTab[], currency: CurrencyState): { title: string; body: string } | null {
  const tab = tabs.find(t => tabKey(t) === key)
  if (!tab) return null
  const others = tabs.filter(t => t.id !== ALL_PROVIDER && t.detected)
  const counted = others.filter(t => !t.excludedFromTotal)
  const total = tabs.find(t => t.id === ALL_PROVIDER)?.cost ?? 0
  const entry = (t: ProviderTab) => `${t.label} ${formatCompactCurrency(t.cost, currency)}`
  if (tab.id === ALL_PROVIDER) {
    if (others.length === 0) return { title: 'No tools detected yet', body: 'Run one of the supported tools once, then refresh.' }
    const left = others.filter(t => t.excludedFromTotal).map(t => `${entry(t)} not in total`)
    // A provider split into account tabs is still one tool.
    const tools = new Set(counted.map(t => t.id)).size
    const across = tools ? ` across ${plural(tools, 'tool')}` : ''
    return {
      title: `${formatCurrency(total, currency)} today${across}`,
      body: [...counted.map(entry), ...left].join(' · '),
    }
  }
  if (!tab.detected) {
    return { title: `${tab.label} not detected on this machine`, body: `CodeBurn watches ${tab.source ?? 'this tool'}.` }
  }
  const title = `${tab.label} · ${formatCurrency(tab.cost, currency)} today`
  if (tab.issues && tab.issues.length > 0) {
    return { title, body: issueLines(tab.issues, tab.account ?? null).join(' · ') }
  }
  const share = total > 0 ? Math.round((tab.cost / total) * 100) : 0
  const lead = tab.excludedFromTotal
    ? 'Not counted in the All total'
    : tab.cost > 0 ? `${share}% of today's spend` : 'No spend yet today'
  return { title, body: `${lead} · click to filter every view` }
}
