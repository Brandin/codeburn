// @vitest-environment jsdom
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { accountBadges } from '../lib/accountBadge'
import { ProviderAccountGlyph } from './ProviderAccountGlyph'

describe('accountBadges', () => {
  it('gives each login the first letter of its label, uppercased', () => {
    expect(accountBadges([{ id: 'personal', label: 'Personal' }, { id: 'business', label: 'business' }])).toEqual({ personal: 'P', business: 'B' })
  })

  it('gives two letters to the logins that would share one, and only to them', () => {
    expect(accountBadges([
      { id: 'personal', label: 'Personal' },
      { id: 'partner', label: 'partner' },
      { id: 'business', label: 'Business' },
    ])).toEqual({ personal: 'PE', partner: 'PA', business: 'B' })
  })

  it('reads letters and digits only, and falls back to the id, then to a mark', () => {
    expect(accountBadges([{ id: 'old', label: '(old) work' }])).toEqual({ old: 'O' })
    expect(accountBadges([{ id: 'my org', label: 'My Org' }, { id: 'mobile', label: 'Mobile' }])).toEqual({ 'my org': 'MY', mobile: 'MO' })
    expect(accountBadges([{ id: 'team-2', label: '' }])).toEqual({ 'team-2': 'T' })
    expect(accountBadges([{ id: '--', label: '…' }])).toEqual({ '--': '?' })
  })

  it('badges a non-Latin label by its own first letter', () => {
    expect(accountBadges([{ id: 'a', label: 'éclair' }, { id: 'b', label: '個人' }])).toEqual({ a: 'É', b: '個' })
  })

  it('falls back to the id when a label holds no letter or digit, as the tray does', () => {
    expect(accountBadges([{ id: 'office', label: '#!' }, { id: 'personal', label: 'Personal' }])).toEqual({ office: 'O', personal: 'P' })
  })
})

describe('ProviderAccountGlyph', () => {
  it('draws the provider logo with the badge on a CSS-only corner, out of the text', () => {
    const { container } = render(<p>Personal <ProviderAccountGlyph provider="codex" badge="P" /></p>)
    const glyph = container.querySelector('.provider-glyph')!
    expect(glyph).toHaveAttribute('data-badge', 'P')
    expect(glyph).toHaveAttribute('aria-hidden')
    expect(glyph.querySelectorAll('img.provider-logo')).toHaveLength(2)
    // The letter is a pseudo-element: it never joins the row's text or a copy.
    expect(container.textContent).toBe('Personal ')
  })

  it('sizes the wrapper with the logo', () => {
    const { container } = render(<ProviderAccountGlyph provider="openai-platform" badge="B" size={14} />)
    const glyph = container.querySelector('.provider-glyph') as HTMLElement
    expect(glyph.style.width).toBe('14px')
    expect(glyph.querySelector('img')).toHaveAttribute('width', '14')
  })
})
