import type { DictationTimings, InferenceMetrics, LatencyEvent } from '@murmur/shared'
import type { InferenceObserver } from '../engines/types'

/** One bounded, content-free trace. All timestamps use the same monotonic clock. */
export class DictationLatency {
  readonly #now: () => number
  readonly #start: number
  readonly #events: LatencyEvent[] = []
  #nextRequest = 0
  #released: number | null = null
  #lastFrame: number | null = null

  constructor(now: () => number = () => performance.now()) {
    this.#now = now
    this.#start = now()
  }

  mark(stage: LatencyEvent['stage'], event: LatencyEvent['event']): void {
    const atMs = this.elapsed()
    if (event === 'release') {
      this.#released ??= atMs
    }
    this.#add({ stage, event, atMs })
  }

  frame(): void {
    if (this.#lastFrame === null) this.mark('capture', 'firstFrame')
    this.#lastFrame = this.elapsed()
  }

  endCapture(): void {
    if (this.#lastFrame !== null)
      this.#add({ stage: 'capture', event: 'lastFrame', atMs: this.#lastFrame })
  }

  observer(stage: LatencyEvent['stage']): InferenceObserver {
    const request = this.#nextRequest++
    return (event, metrics?: InferenceMetrics) => {
      this.#add({ stage, event, request, atMs: this.elapsed(), ...(metrics ? { metrics } : {}) })
    }
  }

  elapsed(): number {
    return Math.max(0, Math.round((this.#now() - this.#start) * 100) / 100)
  }

  timings(sttMs: number, polishMs: number): DictationTimings {
    const totalMs = this.elapsed()
    return {
      sttMs,
      polishMs,
      totalMs,
      ...(this.#released === null
        ? {}
        : { releaseToPasteMs: Math.max(0, totalMs - this.#released) }),
      events: this.#events.map((event) => ({ ...event })),
    }
  }

  #add(event: LatencyEvent): void {
    // Keep the initial events and reserve the tail for release/final processing.
    if (this.#events.length >= 512) this.#events.splice(256, 1)
    this.#events.push(event)
  }
}
