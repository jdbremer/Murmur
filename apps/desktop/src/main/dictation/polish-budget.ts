import type { EngineStatus, InferenceMetrics } from '@murmur/shared'

import { TIMEOUTS } from '../config'

/**
 * How long a polish request may take before it is a hang (audit #33).
 *
 * A flat 20 s held for a sentence on a fast Mac and failed both ways
 * elsewhere: a five-minute hands-free take on a CPU-only machine needs far
 * longer to decode, and a model reloading after its idle unload spent most of
 * the 20 s loading — so the first dictation after a break went in raw.
 *
 * The budget is the worst case for *this* request at *this* machine's speed:
 * the output cap at half the decode rate seen so far, plus prefill, plus a
 * load allowance when the model is not resident. Clamped to
 * [`polishMs`, `polishMaxMs`] before the load allowance, so a tiny request
 * keeps the old floor and a stuck server still ends.
 */
export function polishBudgetMs(options: {
  maxTokens: number
  /** Measured decode speed, or null before the first measurement. */
  tokensPerSec: number | null
  /** The model has to be (re)loaded before it can answer. */
  cold: boolean
}): number {
  const rate =
    options.tokensPerSec !== null && options.tokensPerSec > 0
      ? Math.max(options.tokensPerSec / 2, 1)
      : TIMEOUTS.polishAssumedTokensPerSec
  const decodeMs = (options.maxTokens / rate) * 1000
  const scaled = Math.min(
    TIMEOUTS.polishMaxMs,
    Math.max(TIMEOUTS.polishMs, TIMEOUTS.polishPrefillMs + decodeMs),
  )
  return Math.round(scaled + (options.cold ? TIMEOUTS.polishColdLoadMs : 0))
}

/** Not resident: asleep after the idle unload, or still loading. */
export function isColdPolish(status: EngineStatus): boolean {
  return status.state !== 'ready'
}

/**
 * A running estimate of the polish engine's decode speed, fed from the
 * metrics llama-server reports with each answer. Slow to move (EWMA), so one
 * fast cached reply cannot shrink the next long request's budget.
 */
export class PolishRate {
  #tokensPerSec: number | null = null

  get tokensPerSec(): number | null {
    return this.#tokensPerSec
  }

  observe(metrics: InferenceMetrics | undefined): void {
    const tokens = metrics?.outputTokens
    const ms = metrics?.generationMs
    // Short answers are dominated by per-request overhead and would read fast.
    if (tokens === undefined || ms === undefined || tokens < 16 || ms <= 0) return
    const rate = tokens / (ms / 1000)
    if (!Number.isFinite(rate) || rate <= 0) return
    this.#tokensPerSec = this.#tokensPerSec === null ? rate : 0.7 * this.#tokensPerSec + 0.3 * rate
  }

  reset(): void {
    this.#tokensPerSec = null
  }
}
