import type { DockPercentMode } from '../lib/dockPrefs'
import { allowanceLabel, creditLabel, instaboxDisplay, isStale, type InstaboxState } from '../lib/instabox'
import { ProviderGlyph } from '../providerIcons'

const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const when = (time: number | null) => time == null ? 'Unavailable' : localTime.format(time)

export function InstaboxGlance({ state, glyphSize, percentMode }: {
  state: InstaboxState
  glyphSize: number
  percentMode: DockPercentMode
}) {
  const { usage, loading, updated, error } = state
  const { ring, direction, monthly, balance } = instaboxDisplay(usage, percentMode)
  const stale = isStale(state, Date.now())
  return (
    <div className="dock-glance dock-instabox">
      <header className="dock-glance-head has-rule">
        <span className="dock-glance-glyph"><ProviderGlyph id="instabox" size={glyphSize} /></span>
        <span className="dock-glance-name">Instabox</span>
        <span className="dock-glance-plan">{usage?.workspace}</span>
      </header>
      {stale && <p className="dock-conn is-stale">Last known figures · data may be out of date</p>}
      {error && <p role="status" className="dock-conn is-failed">{error}</p>}
      {usage && (
        <>
          <section className="dock-glance-block has-rule">
            <div className="dock-window-row">
              <div className="dock-window-col">
                <strong className="dock-window-pct">{balance ?? '--'}</strong>
                <span className="dock-window-label">Credit balance</span>
              </div>
              <div className="dock-window-col">
                <strong className={`dock-window-pct dock-pct is-${ring?.tone ?? 'empty'}`}>
                  {ring ? allowanceLabel(ring.percent) : '--'}
                </strong>
                <span className="dock-window-label">Allowance {direction}</span>
              </div>
            </div>
            <span className="dock-window-detail">Earliest expiry · {when(usage.creditsExpireAt)}</span>
          </section>
          <dl className="dock-glance-block has-rule">
            <dt>Monthly allowance {direction}</dt><dd>{monthly}</dd>
            <dt>Metered cost this month</dt><dd>{creditLabel(usage.costUSD)}</dd>
            <dt>Compute</dt><dd>{creditLabel(usage.runtimeUSD)}</dd>
            <dt>Storage</dt><dd>{creditLabel(usage.storageUSD)}</dd>
            <dt>Bandwidth</dt><dd>{creditLabel(usage.egressUSD)}</dd>
          </dl>
          <section className="dock-footer">
            <p className="dock-footer-line">Updated · {when(updated)}</p>
            <p className="dock-footer-line">Usage through · {when(usage.ratedUntil)}</p>
            <p className="dock-footer-line">Usage can lag by up to an hour.</p>
          </section>
        </>
      )}
      <div className="dock-connect-row">
        <button type="button" className="dock-connect is-quiet" onClick={state.refresh} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
    </div>
  )
}
