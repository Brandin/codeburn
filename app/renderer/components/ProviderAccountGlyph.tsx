import { ProviderLogo } from './ProviderLogo'

/**
 * A provider's glyph with one login's letter in its bottom-right corner, the
 * way a model picker marks whose account a row is (lib/accountBadge.ts picks
 * the letters). The letter is drawn by CSS from `data-badge`, so it never joins
 * the row's text: the label beside it already says it in full.
 */
export function ProviderAccountGlyph({ provider, badge, size = 16 }: { provider: string; badge: string; size?: number }) {
  return (
    <span className="provider-glyph" data-badge={badge} aria-hidden style={{ width: size, height: size }}>
      <ProviderLogo provider={provider} size={size} />
    </span>
  )
}
