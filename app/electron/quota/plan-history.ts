import { forgetClaudeLogin } from './claude'
import type { QuotaService } from './index'
import { KEEP_MS, type LimitHistory, type LimitCourse } from './limit-history'
import { LimitWatch } from './limit-watch'

/** One subscription for the whole desktop process, including when its window is hidden. */
export class PlanHistory {
  private readonly watch: LimitWatch

  constructor(
    private readonly service: Pick<QuotaService, 'onFresh' | 'getQuota'>,
    private readonly history: Pick<LimitHistory, 'record' | 'read'>,
  ) {
    this.watch = new LimitWatch(disabled => service.getQuota({ disabled, background: true }))
  }

  configure(enabled: unknown, disabled: unknown): void {
    if (enabled !== true || !Array.isArray(disabled) || disabled.some(item => typeof item !== 'string')) {
      this.watch.stop()
      if (this.service.onFresh) forgetClaudeLogin()
      this.service.onFresh = null
      return
    }
    this.watch.follow(disabled)
    if (this.watch.isOff('claude')) forgetClaudeLogin()
    // QuotaService checks the callback identity before delivering an in-flight response.
    this.service.onFresh ??= fresh => {
      const allowed = fresh.filter(item => !this.watch.isOff(item.quota.provider))
      if (allowed.length) void this.history.record(allowed)
    }
  }

  async read(): Promise<LimitCourse[]> {
    const subscription = this.service.onFresh
    if (!subscription) return []
    const courses = await this.history.read()
    if (subscription !== this.service.onFresh) return []
    // Resuming after months away can leave older readings on disk until the next writes.
    const now = Date.now(), from = now - KEEP_MS
    return courses.flatMap(course => {
      if (this.watch.isOff(course.provider)) return []
      const readings = course.readings.filter(r => r.until >= from && r.at <= now)
        .map(r => ({ ...r, at: Math.max(from, r.at), until: Math.min(now, r.until) }))
      return readings.length ? [{ ...course, readings }] : []
    })
  }
}
