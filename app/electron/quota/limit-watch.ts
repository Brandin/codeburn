const FIRST_MS = 60_000
const EVERY_MS = 30 * 60_000

/** Reads the limits while the app is open, with or without a window, so the history does not depend on
 *  somebody looking at the Plans page. */
export class LimitWatch {
  private disabled: string[] = []
  private timer?: ReturnType<typeof setTimeout>

  constructor(private readonly read: (disabled: string[]) => Promise<unknown>) {}

  isOff(provider: string): boolean { return this.disabled.includes(provider) }

  /** The tools turned off are known only to the pages. Until one has said so, nothing is read. */
  follow(disabled: unknown): void {
    if (!Array.isArray(disabled)) return
    this.disabled = disabled.filter((name): name is string => typeof name === 'string')
    if (this.timer) return
    const tick = (): void => { void this.read(this.disabled).catch(() => undefined) }
    this.timer = setTimeout(() => {
      this.timer = setInterval(tick, EVERY_MS)
      tick()
    }, FIRST_MS)
  }

  stop(): void {
    clearTimeout(this.timer)
    this.timer = undefined
  }
}
