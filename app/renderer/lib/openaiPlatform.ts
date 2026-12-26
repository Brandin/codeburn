import { localeTag, t } from '../i18n'
import { formatUsdWithCurrency } from './format'

export const PLATFORM_BILLING_URL = 'https://platform.openai.com/settings/organization/billing/overview'

const USD = { code: 'USD', symbol: '$', rate: 1 }

/** OpenAI bills, limits and shows the balance in USD, so these figures stay in
 *  USD whatever the display currency: they have to match the billing page. */
export function platformUsd(n: number): string {
  return formatUsdWithCurrency(n, USD)
}

/** A YYYY-MM-DD the user entered, read as that local day ("Oct 25, 2026"). A
 *  bare ISO date parses as UTC midnight, the day before west of Greenwich. */
export function entryDay(key: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key)
  if (!match) return key
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return date.toLocaleDateString(localeTag(), { month: 'short', day: 'numeric', year: 'numeric' })
}

/** Today as the local YYYY-MM-DD the CLI dates a balance entry with. */
export function localDayKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

// The CLI names its one ring in English; the rest of a card is built from the
// structured fields, so only these three labels need a translation.
const RING_LABELS: Record<string, string> = {
  'Monthly hard limit': 'platform.ring.hardLimit',
  'Monthly spend limit': 'platform.ring.spendLimit',
  'Credits (est.)': 'platform.ring.credits',
}

export function ringLabel(label: string): string {
  const key = RING_LABELS[label]
  return key ? t(key) : label
}

/** An estimate is never drawn as used up: the user's entry can be stale or
 *  miss a credit grant, so only OpenAI's billing page can say the credits are
 *  gone. Same cap as the Windows tray's (windows/src/lib/openaiPlatform.ts). */
export const ESTIMATE_MAX_PCT = 99

/** The ring's used share, 0–100, with a credits estimate held short of 100. */
export function ringUsedPct(account: { ringKind?: string; windows: ReadonlyArray<{ usedPct: number }> }): number | null {
  const ring = account.windows[0]
  if (!ring) return null
  return account.ringKind === 'credits-estimate' ? Math.min(ring.usedPct, ESTIMATE_MAX_PCT) : ring.usedPct
}

// The same rules the main process enforces (bridge-handlers.ts), checked here
// first so a typo gets a message beside the field instead of a failed toast.
export function validKeyLabel(label: string): boolean {
  const value = label.trim()
  return /^[A-Za-z0-9 _-]{1,32}$/.test(value) && !value.startsWith('-') && /[A-Za-z0-9]/.test(value)
}

export function validAmount(amount: string): boolean {
  const value = amount.trim()
  return /^\d{1,9}(\.\d{1,6})?$/.test(value) && Number(value) > 0
}

export function validDay(day: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day)
  if (!match) return false
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const parsed = new Date(Date.UTC(year, month - 1, date))
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === date
}
