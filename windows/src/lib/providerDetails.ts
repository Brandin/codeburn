/// Reading `current.providerDetails` the way the CLI's headline does. Nothing here fetches or
/// formats, so every rule can be checked against a payload literal.

import type { MenubarPayload, ProviderAccountRow, ProviderDetail } from './payload'

/// The rows `current.cost` is the sum of. A row flagged `excludedFromTotal` keeps its real
/// cost for its own tab, but a total built from these rows must leave it out to match the
/// CLI's headline.
export function countedDetails(details: ProviderDetail[] | undefined): ProviderDetail[] {
  return (details ?? []).filter(d => !d.excludedFromTotal)
}

/// The estimated share of the headline, for the `~` beside it.
export function headlineEstimatedUSD(details: ProviderDetail[] | undefined): number {
  return countedDetails(details).reduce((sum, d) => sum + (d.estimatedCostUSD ?? 0), 0)
}

/// A provider's split by login or key, or null unless the CLI named at least two. The CLI
/// already holds back a lone account; the length check keeps an older or hand-built payload
/// from drawing a breakdown of one.
export function accountRowsOf(detail: ProviderDetail | undefined): ProviderAccountRow[] | null {
  const rows = detail?.accounts
  return rows && rows.length > 1 ? rows : null
}

export function accountRowsFor(details: ProviderDetail[] | undefined, providerId: string): ProviderAccountRow[] | null {
  return accountRowsOf(details?.find(d => d.id === providerId))
}

/// One provider's row in a payload, if the payload has one.
export function detailFor(payload: MenubarPayload | null | undefined, providerId: string): ProviderDetail | undefined {
  return payload?.current?.providerDetails?.find(d => d.id === providerId)
}
