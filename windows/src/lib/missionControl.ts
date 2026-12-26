// Drop-in owner module for windows/src/lib. No network or access to files,
// account discovery, platform billing, settings or the quota refresh function.
type WindowRow = { label: string; usedPct: number; resetsAt?: string }
type CodexRow = {
  id: string
  available: boolean
  windows: WindowRow[]
  exportKey?: string
  checkedAt?: string
}
type DockState = {
  accounts: readonly CodexRow[]
  badges: Readonly<Record<string, string>>
  rail: readonly string[]
  pinnedId: string | null
  failed: boolean
  cadenceSeconds: number
}
type Slot = 'P' | 'P2' | 'B'
const mapping: ReadonlyMap<string, Slot> = new Map([
  ['personal', 'P'],
  ['personal-2', 'P2'],
  ['business', 'B'],
])
function instant(value: string | undefined) {
  if (!value || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return null
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) return null
  const normalized = new Date(parsed).toISOString()
  return normalized.slice(0, 19) === value.slice(0, 19) ? normalized : null
}
function remaining(rows: WindowRow[], label: string) {
  const matching = rows.filter((w) => w.label === label)
  const row = matching[0]
  if (matching.length !== 1 || !row || !Number.isFinite(row.usedPct) || row.usedPct < 0 || row.usedPct > 100)
    return null
  return { value: 100 - row.usedPct, reset: instant(row.resetsAt) }
}

export function dockSnapshot(view: DockState, now = Date.now()) {
  const { cadenceSeconds } = view
  if (!Number.isSafeInteger(cadenceSeconds) || cadenceSeconds < 1 || cadenceSeconds > 3600) return null
  const accounts = []
  const identities = new Set<string>(),
    slots = new Set<Slot>()
  for (const account of view.accounts) {
    const slot = mapping.get(account.id)
    // A display badge alone is not an identity. Only the matching native
    // account, admitted by CodeBurn's existing workspace deduplication, qualifies.
    const id = account.exportKey
    if (!slot || view.badges[account.id] !== slot || !id || !/^[0-9a-f]{64}$/.test(id)) continue
    if (identities.has(id) || slots.has(slot)) return null
    identities.add(id)
    slots.add(slot)
    const ring = account.id === 'personal' ? 'codex' : 'codex:' + account.id
    const checked = instant(account.checkedAt)
    if (checked && Date.parse(checked) > now) return null
    const failed = view.failed || !account.available
    const usable = !failed && checked !== null
    const short = usable ? remaining(account.windows, '5-hour') : null
    const week = usable ? remaining(account.windows, 'Weekly') : null
    accounts.push({
      provider: 'codex',
      id,
      slot,
      visible: view.rail.includes(ring),
      pinned: ring === view.pinnedId,
      checked,
      result: failed ? 'failed' : usable ? 'ok' : 'unavailable',
      short: short?.value ?? null,
      week: week?.value ?? null,
      shortReset: short?.reset ?? null,
      weekReset: week?.reset ?? null,
    })
  }
  return { schema: 1, source: 'CodeBurn', exportedAt: new Date(now).toISOString(), cadenceSeconds, accounts }
}

type Report = NonNullable<ReturnType<typeof dockSnapshot>>
// Serialize writes so a late callback cannot replace a newer view. A failed
// write has no effect on CodeBurn and never requests another quota refresh.
export function dockPublisher(send: (summary: Report) => Promise<void>) {
  let pending = Promise.resolve()
  return (view: DockState) => {
    const report = dockSnapshot(view)
    if (report) pending = pending.then(() => send(report)).catch(() => {})
    return pending
  }
}
