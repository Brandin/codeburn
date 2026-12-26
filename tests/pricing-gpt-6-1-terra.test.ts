import { beforeAll, describe, expect, it } from 'vitest'

import { calculateCost, getModelCosts, loadPricing } from '../src/models.js'

// The bundled LiteLLM snapshot predates GPT-6.1 Terra, so an offline run
// (CODEBURN_PRICING_SNAPSHOT_ONLY, set for every test by env-isolation) prices
// it from the gap-fill fallback. Rates are LiteLLM's gpt-6.1-terra row.
describe('gpt-6.1-terra offline pricing', () => {
  beforeAll(async () => {
    expect(process.env['CODEBURN_PRICING_SNAPSHOT_ONLY']).toBe('1')
    await loadPricing()
  })

  it('resolves to the LiteLLM rates instead of $0', () => {
    expect(getModelCosts('gpt-6.1-terra')).toMatchObject({
      inputCostPerToken: 1e-6,
      outputCostPerToken: 5e-6,
      cacheReadCostPerToken: 5e-8,
      fastMultiplier: 2,
    })
    // 1M input + 100k output + 1M cache reads.
    expect(calculateCost('gpt-6.1-terra', 1_000_000, 100_000, 0, 1_000_000, 0)).toBeCloseTo(1.55, 9)
    expect(calculateCost('gpt-6.1-terra', 1_000_000, 100_000, 0, 1_000_000, 0, 'fast')).toBeCloseTo(3.1, 9)
  })

  it('bills Codex prompts past 272k at the long-context rate', () => {
    expect(calculateCost('gpt-6.1-terra', 300_000, 0, 0, 0, 0, 'standard', 0, 'codex')).toBeCloseTo(0.6, 9)
    expect(calculateCost('gpt-6.1-terra', 300_000, 0, 0, 0, 0, 'standard', 0, 'copilot')).toBeCloseTo(0.3, 9)
  })
})
