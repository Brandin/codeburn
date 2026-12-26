function normalizedModelId(model: string): string {
  return model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '')
}

// The usage model a cost line's model text names, if that day has one. Line
// items name models as usage does (`gpt-4o-2024-08-06, input`), but may lead
// with a product (`evals | gpt-4o-mini-2024-07-18, input`) or drop the date.
export function matchUsageModel(name: string, dayUsage: ReadonlyMap<string, unknown> | undefined): string | undefined {
  if (!dayUsage) return undefined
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

// Only legacy estimate-only days lack the raw model id. Several ids can
// share the same report row, so keep them distinct until after pricing.
export type PlatformPrice = {
  model: string | null
  row: string
  cost: number
  source: 'token' | 'other' | 'estimated'
}

/** Join partial Costs and Usage read at different times by the same rules
 * as a single fetch. Only token lines can name a dated or prefixed model. */
export function mergePlatformPrices(confirmed: PlatformPrice[], usage: PlatformPrice[]): PlatformPrice[] {
  const rows = new Map<string, string>()
  for (const p of usage) if (p.model !== null) rows.set(p.model, p.row)
  const charges = confirmed.map(p => {
    const model = p.source === 'token' && p.model !== null && matchUsageModel(p.model, rows)
    return model ? { ...p, model, row: rows.get(model)! } : p
  })
  const covered = new Set(charges.map(p => p.model))
  const estimates = usage.filter(p => p.source === 'estimated' && (p.model === null
    ? !charges.some(c => c.row === p.row)
    : !covered.has(p.model)))
  return [...charges, ...estimates]
}
