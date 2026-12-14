import type { PolishEngine, PolishRequest, PolishResult } from '../engines/types'
import { TIMEOUTS } from '../config'

function key(request: PolishRequest): string {
  return JSON.stringify([
    request.systemPrompt,
    request.examples,
    request.userText,
    request.maxTokens,
    request.lattice ? 'lattice' : 'free',
  ])
}

/** At most one candidate, reusable only for the exact final request and engine/model. */
export class SpeculativePolisher {
  #candidate: {
    engine: PolishEngine
    modelId: string | null
    key: string
    abort: AbortController
    progress: { started: boolean; settled: boolean }
    result: Promise<PolishResult | null>
  } | null = null

  start(
    engine: PolishEngine,
    request: PolishRequest,
    signal: AbortSignal,
    /** The same scaled budget the final polish would get (audit #33). */
    timeoutMs: number = TIMEOUTS.polishMs,
  ): void {
    if (!engine.prepare || signal.aborted) return // only local engines opt in
    if (this.#matches(engine, request)) return
    this.cancel()
    const abort = new AbortController()
    const progress = { started: false, settled: false }
    const combined = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(timeoutMs)])
    const result = Promise.resolve()
      .then(() => {
        combined.throwIfAborted()
        return engine.polish({
          ...request,
          speculative: true,
          signal: combined,
          onTiming: (event, metrics) => {
            if (event === 'started') progress.started = true
            request.onTiming?.(event, metrics)
          },
        })
      })
      .then((value) => (combined.aborted || value.truncated ? null : value))
      .catch(() => null)
      .then((value) => {
        progress.settled = true
        return value
      })
    this.#candidate = {
      engine,
      modelId: engine.status().modelId,
      key: key(request),
      abort,
      progress,
      result,
    }
  }

  take(engine: PolishEngine, request: PolishRequest): Promise<PolishResult | null> | null {
    if (!this.#matches(engine, request)) {
      this.cancel()
      return null
    }
    // A low-priority candidate still queued behind Ask must not make final
    // dictation wait. Cancel it so the caller can acquire at high priority.
    const progress = this.#candidate!.progress
    if (!progress.started && !progress.settled) {
      this.cancel()
      return null
    }
    return this.#candidate!.result
  }

  cancel(): void {
    this.#candidate?.abort.abort()
    this.#candidate = null
  }

  #matches(engine: PolishEngine, request: PolishRequest): boolean {
    const c = this.#candidate
    return (
      c !== null &&
      !c.abort.signal.aborted &&
      c.engine === engine &&
      c.modelId === engine.status().modelId &&
      c.key === key(request)
    )
  }
}
