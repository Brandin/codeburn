function normalizedModelId(model: string): string {
  return model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '')
}

// The usage model a cost line's model text names, if that day has one. Line
// items name models as usage does (`gpt-4o-2024-08-06, input`), but may lead
// with a product (`evals | gpt-4o-mini-2024-07-18, input`) or drop the date.
function matchUsageModel(name: string, dayUsage: ReadonlyMap<string, unknown>): string | undefined {
  const candidates = [name]
  const bar = name.lastIndexOf(' | ')
  if (bar >= 0) candidates.push(name.slice(bar + 3).trim())
  for (const candidate of candidates) {
    if (dayUsage.has(candidate)) return candidate
    const wanted = normalizedModelId(candidate)
    const matches = [...dayUsage.keys()].filter(model => normalizedModelId(model) === wanted)
    if (matches.length === 1) return matches[0]
  }
  return undefined
}

// A Costs description can contain free text. Keep only a recognized token
// kind after the model name, never the description or an arbitrary suffix.
const TOKEN_KINDS = ['input', 'output', 'cached input', 'cache write', 'cache read'] as const
export function platformTokenKind(value: unknown) {
  if (typeof value !== 'string') return undefined
  const kind = value.trim().toLowerCase().replace(/ tokens?$/, '')
  return TOKEN_KINDS.find(candidate => candidate === kind)
}

export type PlatformCharge = {
  model: string
  cost: number
  source: 'token' | 'other'
  kind?: typeof TOKEN_KINDS[number]
  // Coverage belongs to the bill we received. An outage cannot settle a
  // partial bill, and a replacement storage line cannot inherit coverage.
  settled?: true
}

// Older caches lack the UTC bucket. Legacy estimate-only days can also
// lack the raw model id.
export type PlatformPrice = { row: string; utcDay?: string; isLocalSavings?: true } & (PlatformCharge | {
  model: string | null
  cost: number
  source: 'estimated'
  // Keep the Usage counters together before display aliases fold models.
  usage?: [calls: number, input: number, output: number, read: number, written: number]
})

/** Match one UTC bucket against actual Usage only. Keep the original lines
 * even when several resolve to one model, since later Usage can split them. */
export function joinPlatformPrices<T>(
  charges: PlatformCharge[], usage: ReadonlyMap<string, T>, estimate: (model: string, data: T) => number,
) {
  const settled = charges.some(c => c.source === 'token' && c.settled)
  const prices = new Map<string, { cost: number; charges: PlatformCharge[]; estimated: boolean }>()
  for (const charge of charges) {
    const model = charge.source === 'token' ? matchUsageModel(charge.model, usage) ?? charge.model : charge.model
    const price = prices.get(model) ?? { cost: 0, charges: [], estimated: false }
    price.charges.push(charge)
    price.cost += charge.cost
    prices.set(model, price)
  }
  for (const [model, data] of usage) {
    if (!prices.has(model)) prices.set(model, { cost: settled ? 0 : estimate(model, data), charges: [], estimated: !settled })
  }
  return { prices, settled }
}

function bucketCosts(prices: PlatformPrice[]) {
  const chargeRows = new Map<string, PlatformPrice>()
  const charges: PlatformCharge[] = []
  const usage = new Map<string, PlatformPrice>()
  for (const p of prices) {
    if (p.source !== 'estimated') {
      charges.push(p)
      chargeRows.set(p.model, p)
    } else if (p.model !== null) usage.set(p.model, p)
  }
  const { prices: joined, settled } = joinPlatformPrices(charges, usage, (_, price) => price.cost)
  const costs = [...joined].map(([model, { cost, estimated }]) => {
    const price = usage.get(model) ?? chargeRows.get(model)!
    return { row: price.row, cost: price.isLocalSavings ? 0 : cost, estimated }
  })
  if (settled) return costs
  // Legacy estimates only have a report row to match against.
  for (const p of prices) {
    if (p.model === null && !costs.some(c => c.row === p.row)) costs.push({ row: p.row, cost: p.cost, estimated: true })
  }
  return costs
}

/** Reprice before folding model ids or UTC buckets into local report rows. */
export function platformRowCosts(prices: PlatformPrice[]) {
  const buckets = new Map<string, PlatformPrice[]>()
  for (const price of prices) {
    // Keep matching legacy bills against newer Usage (or vice versa).
    // Splitting undated lines off would double count them.
    if (!price.utcDay) return bucketCosts(prices)
    const bucket = buckets.get(price.utcDay) ?? []
    bucket.push(price)
    buckets.set(price.utcDay, bucket)
  }
  return [...buckets.values()].flatMap(bucketCosts)
}
