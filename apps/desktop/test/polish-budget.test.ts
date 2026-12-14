import { describe, expect, it } from 'vitest'

import { TIMEOUTS } from '../src/main/config'
import { PolishRate, polishBudgetMs } from '../src/main/dictation/polish-budget'

/**
 * Audit #33: a flat 20 s polish timeout cut long takes off on slow machines and
 * was shared with the model's reload after its idle unload.
 */
describe('polish budget', () => {
  it('keeps the old floor for a short request', () => {
    expect(polishBudgetMs({ maxTokens: 64, tokensPerSec: 60, cold: false })).toBe(TIMEOUTS.polishMs)
  })

  it('grows with the output a long take may produce', () => {
    // A five-minute take: ~750 words, ~1000 tokens, capped at 2.5x.
    const long = polishBudgetMs({ maxTokens: 2_500, tokensPerSec: 40, cold: false })
    expect(long).toBeGreaterThan(TIMEOUTS.polishMs)
    // Half the measured rate: 2500 tokens at 20 tok/s is 125 s, past the ceiling.
    expect(long).toBe(TIMEOUTS.polishMaxMs)
  })

  it('assumes a slow machine until it has measured one', () => {
    const unmeasured = polishBudgetMs({ maxTokens: 400, tokensPerSec: null, cold: false })
    const fast = polishBudgetMs({ maxTokens: 400, tokensPerSec: 200, cold: false })
    expect(unmeasured).toBeGreaterThan(fast)
  })

  it('adds the load allowance when the model is not resident', () => {
    const warm = polishBudgetMs({ maxTokens: 64, tokensPerSec: 60, cold: false })
    const cold = polishBudgetMs({ maxTokens: 64, tokensPerSec: 60, cold: true })
    expect(cold - warm).toBe(TIMEOUTS.polishColdLoadMs)
  })
})

describe('polish rate', () => {
  it('ignores answers too short to measure', () => {
    const rate = new PolishRate()
    rate.observe({ outputTokens: 4, generationMs: 10 })
    expect(rate.tokensPerSec).toBeNull()
  })

  it('moves slowly toward new measurements', () => {
    const rate = new PolishRate()
    rate.observe({ outputTokens: 100, generationMs: 2_000 }) // 50 tok/s
    rate.observe({ outputTokens: 100, generationMs: 500 }) // 200 tok/s
    expect(rate.tokensPerSec).toBeCloseTo(0.7 * 50 + 0.3 * 200)
    rate.reset()
    expect(rate.tokensPerSec).toBeNull()
  })
})

describe('inference threads (audit #38)', () => {
  it('uses half the logical CPUs, between 2 and 8', async () => {
    const { inferenceThreads } = await import('../src/main/engines/threads')
    expect(inferenceThreads(2)).toBe(2)
    expect(inferenceThreads(8)).toBe(4)
    expect(inferenceThreads(16)).toBe(8)
    expect(inferenceThreads(64)).toBe(8)
  })
})
