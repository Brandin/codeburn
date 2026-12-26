/**
 * The letters a login's glyph wears in its corner, keyed by account id: the
 * first letter of its label, uppercased. Two logins of one provider that share
 * it wear their first two instead, so "Personal" and "Partner" read PE and PA.
 * Letters and digits only: "(old) work" badges as O, and a label with neither
 * falls back to the id. The same rule, step for step, as the Windows tray's
 * account tabs (windows/src/lib/accounts.ts), so one login reads the same in
 * both. Pass the label the CLI sent, never a translated one: a bucket's
 * translation would letter it differently per language and per surface.
 */
export function accountBadges(accounts: ReadonlyArray<{ id: string; label: string }>): Record<string, string> {
  const chars = accounts.map(badgeChars)
  const firsts = chars.map(letters => (letters[0] ?? '?').toUpperCase())
  return Object.fromEntries(accounts.map((account, index) => {
    const first = firsts[index]!
    const shared = firsts.some((other, at) => at !== index && other === first)
    return [account.id, shared ? chars[index]!.slice(0, 2).join('').toUpperCase() || first : first]
  }))
}

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/gu

function badgeChars(account: { id: string; label: string }): string[] {
  const fromLabel = account.label.match(LETTER_OR_DIGIT) ?? []
  return fromLabel.length > 0 ? fromLabel : account.id.match(LETTER_OR_DIGIT) ?? []
}
