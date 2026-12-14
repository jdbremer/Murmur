import { AUDIO } from '../config'

/**
 * Accumulates the Float32 frames the capture renderer streams in (PLAN §5).
 *
 * Two responsibilities and nothing else:
 *
 *  - **Bounded growth.** A stuck hotkey must not grow the heap without limit,
 *    so the buffer stops accepting once {@link maxSamples} is reached and
 *    reports `capped`, which the orchestrator turns into an auto-finalise.
 *  - **One copy at the end.** Frames are kept as-is and concatenated once, in
 *    {@link drain}. Appending into a growing `Float32Array` would copy the
 *    whole utterance on every 100 ms frame.
 *
 * Audio never leaves this object except through `drain()`, and the orchestrator
 * drops the result as soon as STT returns — that is PLAN §10.4's "memory only"
 * in code.
 */
export class UtteranceBuffer {
  readonly #frames: Float32Array[] = []
  readonly maxSamples: number
  #sampleCount = 0
  #capped = false

  constructor(maxSamples: number = Math.ceil((AUDIO.maxUtteranceMs / 1000) * AUDIO.sampleRate)) {
    this.maxSamples = maxSamples
  }

  get sampleCount(): number {
    return this.#sampleCount
  }

  get durationMs(): number {
    return (this.#sampleCount * 1000) / AUDIO.sampleRate
  }

  /** True once the hard per-utterance cap was hit (PLAN §5). */
  get capped(): boolean {
    return this.#capped
  }

  /**
   * Append one frame.
   *
   * @returns `false` when the cap was already reached and the frame was
   *   dropped, so the caller can stop capture rather than keep pushing.
   */
  push(frame: Float32Array): boolean {
    if (this.#capped) return false

    const remaining = this.maxSamples - this.#sampleCount
    if (remaining <= 0) {
      this.#capped = true
      return false
    }

    if (frame.length > remaining) {
      this.#frames.push(frame.slice(0, remaining))
      this.#sampleCount += remaining
      this.#capped = true
      return false
    }

    this.#frames.push(frame)
    this.#sampleCount += frame.length
    return true
  }

  /** Concatenate everything into one buffer and empty this one. */
  drain(): Float32Array {
    const out = this.snapshot()
    this.clear()
    return out
  }

  /** Copy only a requested window for inference while capture keeps appending. */
  snapshot(start = 0, end = this.#sampleCount): Float32Array {
    start = Math.max(0, Math.min(start, this.#sampleCount))
    end = Math.max(start, Math.min(end, this.#sampleCount))
    const out = new Float32Array(end - start)
    let at = 0
    for (const frame of this.#frames) {
      const from = Math.max(0, start - at)
      const to = Math.min(frame.length, end - at)
      if (to > from) out.set(frame.subarray(from, to), Math.max(0, at - start))
      at += frame.length
      if (at >= end) break
    }
    return out
  }

  clear(): void {
    this.#frames.length = 0
    this.#sampleCount = 0
    this.#capped = false
  }
}

/**
 * A fixed-length rolling pre-buffer (PLAN §5).
 *
 * Frames arriving before the hotkey-down are kept and prepended to the
 * utterance, which is what stops "send it Tuesday" arriving as "end it
 * Tuesday".
 *
 * It has less to work with than it once did. The microphone used to stay open
 * for a minute between utterances, so this window was already full of the
 * speaker drawing breath by the time they pressed anything; now the device
 * opens on button-down and the first frames are however much of that window
 * the device managed to fill.
 */
export class PreRollBuffer {
  readonly #frames: { pcm: Float32Array; at: number }[] = []
  readonly maxSamples: number
  readonly #now: () => number
  #sampleCount = 0

  constructor(
    maxSamples: number = Math.ceil((AUDIO.preRollMs / 1000) * AUDIO.sampleRate),
    now: () => number = Date.now,
  ) {
    this.maxSamples = maxSamples
    this.#now = now
  }

  get sampleCount(): number {
    return this.#sampleCount
  }

  push(frame: Float32Array): void {
    if (this.maxSamples <= 0) return
    this.#frames.push({ pcm: frame, at: this.#now() })
    this.#sampleCount += frame.length
    while (this.#sampleCount > this.maxSamples && this.#frames.length > 0) {
      const oldest = this.#frames[0]
      if (!oldest) break
      const excess = this.#sampleCount - this.maxSamples
      if (oldest.pcm.length <= excess) {
        this.#frames.shift()
        this.#sampleCount -= oldest.pcm.length
      } else {
        this.#frames[0] = { pcm: oldest.pcm.subarray(excess), at: oldest.at }
        this.#sampleCount -= excess
      }
    }
  }

  /**
   * Copy the retained window out; the buffer keeps rolling.
   *
   * Only frames that arrived within `maxAgeMs`. The ring stops being fed when
   * the stream closes, so without this its last 300 ms — the end of a meeting,
   * hours ago — were glued onto the front of the next dictation.
   */
  snapshot(maxAgeMs: number = AUDIO.preRollMaxAgeMs): Float32Array {
    const cutoff = this.#now() - maxAgeMs
    const fresh = this.#frames.filter((frame) => frame.at >= cutoff)
    const out = new Float32Array(fresh.reduce((sum, frame) => sum + frame.pcm.length, 0))
    let offset = 0
    for (const frame of fresh) {
      out.set(frame.pcm, offset)
      offset += frame.pcm.length
    }
    return out
  }

  clear(): void {
    this.#frames.length = 0
    this.#sampleCount = 0
  }
}

/** Reinterpret an IPC `ArrayBuffer` payload as Float32 samples. */
export function framePcm(buffer: ArrayBuffer, sampleCount: number): Float32Array {
  // Copy: the IPC buffer is transferred and its backing store is not ours to keep.
  return new Float32Array(buffer.slice(0, sampleCount * Float32Array.BYTES_PER_ELEMENT))
}
