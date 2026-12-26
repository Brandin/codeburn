/// How one provider's logins or keys are told apart on screen: the letter badge on the
/// provider glyph (T3 Code's model picker), and which payload issue belongs to which account
/// tab. Pure, so every rule can be checked against literals.

import type { ProviderIssue } from './payload'

type Named = { id: string; label: string; exportKey?: string }

function letters(account: Named): string[] {
  const fromLabel = [...account.label.matchAll(/[\p{L}\p{N}]/gu)].map(m => m[0])
  if (fromLabel.length > 0) return fromLabel
  return [...account.id.matchAll(/[\p{L}\p{N}]/gu)].map(m => m[0])
}

/// The badge for each account of one provider, keyed by account id: the first letter of the
/// label, uppercased ("P" Personal, "B" Business). Preserve a label's numeric suffix ("P2"
/// Personal 2). Unnumbered names that share an initial use two letters ("BU" Business, "BE" Berlin).
export function accountBadges(accounts: Named[]): Record<string, string> {
  const parts = accounts.map(account => ({
    letters: letters(account),
    suffix: account.label.trim().match(/\s+(\d+)$/)?.[1],
  }))
  const firsts = parts.map(part => (part.letters[0] ?? '?').toUpperCase())
  const out: Record<string, string> = {}
  accounts.forEach((account, index) => {
    const first = firsts[index]
    const { letters, suffix } = parts[index]
    // An unidentified profile still gets its own ring and longer badge, but
    // cannot rename a confirmed Codex workspace and break its dock slot.
    const shared = firsts.some((other, at) =>
      at !== index && other === first && parts[at].suffix === suffix
      && (!account.exportKey || !!accounts[at].exportKey),
    )
    const prefix = shared ? letters.slice(0, 2).join('').toUpperCase() || first : first
    out[account.id] = prefix + (suffix ?? '')
  })
  return out
}

/// The issues one tab shows. A provider tab shows all of them. An account tab shows its own,
/// and the first account tab also carries any issue whose key has no tab of its own (a key
/// that failed outright spent nothing, so it never made it into the split).
export function issuesForTab(
  issues: ProviderIssue[] | undefined,
  accountId: string | null,
  tabAccountIds: string[],
): ProviderIssue[] {
  if (!issues || issues.length === 0) return []
  if (accountId === null) return issues
  const own = issues.filter(issue => issue.accountId === accountId)
  if (tabAccountIds[0] !== accountId) return own
  const orphans = issues.filter(issue => !tabAccountIds.includes(issue.accountId))
  return [...own, ...orphans]
}

/// The issues the hero shows for a selection, the same set its tab carries. `selected` is the
/// selected payload's own list, or undefined while that payload has no row for the provider
/// yet; `today` is today's unscoped row, which the tabs are built from. A row that has loaded
/// is this run's word on its scope: an account payload carries that key's issues only, and
/// the CLI leaves the field out when there are none, so a missing list means none rather
/// than a cue to borrow today's. Today's row stands in until then, and is the only place a
/// key with no tab of its own can come from, since no account payload names another key.
export function issuesForSelection(
  selected: ProviderIssue[] | undefined,
  today: ProviderIssue[] | undefined,
  accountId: string | null,
  tabAccountIds: string[],
): ProviderIssue[] {
  const current = selected ?? today ?? []
  if (accountId === null) return current
  const own = current.filter(issue => issue.accountId === accountId)
  if (tabAccountIds[0] !== accountId) return own
  const orphans = (today ?? []).filter(issue => !tabAccountIds.includes(issue.accountId))
  return [...own, ...orphans]
}

/// One line per issue. On an account tab (`accountId` set) the tab's own key goes unnamed,
/// since the tab already says whose it is, and any other key's issue is named, so a key that
/// failed outright never reads as the healthy one it is shown beside. A provider tab names
/// every key.
export function issueLines(issues: ProviderIssue[], accountId: string | null): string[] {
  return issues.map(issue => (accountId === issue.accountId ? issue.message : `${issue.label}: ${issue.message}`))
}
