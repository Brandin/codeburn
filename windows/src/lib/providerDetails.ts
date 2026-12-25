import type { MenubarPayload } from './payload'

type Details = MenubarPayload['current']['providerDetails']

/// Aggregate providers such as Vercel AI Gateway keep their own tab even when the
/// CLI leaves them out of the total to avoid double counting.
export function countedDetails(details: Details) {
  return (details ?? []).filter(d => !d.excludedFromTotal)
}

export function headlineEstimatedUSD(details: Details): number {
  return countedDetails(details).reduce((sum, d) => sum + (d.estimatedCostUSD ?? 0), 0)
}
