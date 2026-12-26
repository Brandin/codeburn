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

export type PlatformCharge = {
  model: string
  cost: number
  source: 'token' | 'other'
}

// Only legacy estimate-only days lack the raw model id.
export type PlatformPrice = { row: string } & (PlatformCharge | {
  model: string | null
  cost: number
  source: 'estimated'
})

/** Match Costs against actual Usage only. Keep the original lines even
 * when several resolve to one model, since later Usage can split them. */
export function joinPlatformPrices<T>(
  charges: PlatformCharge[], usage: ReadonlyMap<string, T>, estimate: (model: string, data: T) => number,
) {
  const prices = new Map<string, { cost: number; charges: PlatformCharge[] }>()
  for (const charge of charges) {
    const model = charge.source === 'token' ? matchUsageModel(charge.model, usage) ?? charge.model : charge.model
    const price = prices.get(model) ?? { cost: 0, charges: [] }
    price.charges.push(charge)
    price.cost += charge.cost
    prices.set(model, price)
  }
  for (const [model, data] of usage) {
    if (!prices.has(model)) prices.set(model, { cost: estimate(model, data), charges: [] })
  }
  return prices
}

/** Reprice a cached day before folding raw model ids into report rows. */
export function platformRowCosts(prices: PlatformPrice[]) {
  const rows = new Map<string, string>()
  const charges: PlatformCharge[] = []
  const usage = new Map<string, number>()
  for (const p of prices) {
    if (p.model !== null) rows.set(p.model, p.row)
    if (p.source !== 'estimated') charges.push(p)
    else if (p.model !== null) usage.set(p.model, p.cost)
  }
  const joined = joinPlatformPrices(charges, usage, (_, cost) => cost)
  const costs = [...joined].map(([model, { cost, charges }]) => ({
    row: rows.get(model)!, cost, estimated: !charges.length,
  }))
  // Legacy estimates only have a report row to match against.
  for (const p of prices) {
    if (p.model === null && !costs.some(c => c.row === p.row)) costs.push({ row: p.row, cost: p.cost, estimated: true })
  }
  return costs
}
