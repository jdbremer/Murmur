import type { Transcript } from '@murmur/shared'
import { AUDIO, DICTATION_STREAM, TIMEOUTS } from '../config'
import type { UtteranceBuffer } from '../audio/buffer'
import { SilenceTracker, trimSilence } from '../audio/vad'
import { abortable } from '../engines/abort'

interface IncrementalOptions {
  buffer: UtteranceBuffer
  signal: AbortSignal
  transcribe: (pcm: Float32Array, signal: AbortSignal) => Promise<Transcript>
  onSpeech: () => void
  onPartial: (text: string) => void
}

/**
 * A single in-flight request, never a growing queue. Silence is the preferred
 * boundary. Hard cuts retain two seconds for re-recognition and reconcile at
 * a unique word anchor, replacing the old, possibly clipped tail. An uncertain
 * boundary or failed partial returns to whole-utterance STT at release.
 * Nothing from this class is inserted before the user finishes.
 */
export class IncrementalTranscriber {
  readonly #options: IncrementalOptions
  readonly #silence = new SilenceTracker(AUDIO.sampleRate)
  #covered = 0
  #hardBoundary = false
  #text = ''
  #durationMs = 0
  #work: Promise<void> | null = null
  #failed = false
  #sealed = false
  #lastSpeech = 0
  #finalPcm: Float32Array | null = null

  constructor(options: IncrementalOptions) {
    this.#options = options
  }

  push(frame: Float32Array): void {
    if (this.#sealed || this.#options.signal.aborted) return
    if (this.#silence.push(frame)) {
      this.#lastSpeech = this.#options.buffer.sampleCount
      this.#options.onSpeech()
    }
    this.#pump()
  }

  async finish(pcm: Float32Array): Promise<Transcript> {
    this.#sealed = true
    this.#finalPcm = pcm
    try {
      if (this.#work) await abortable(this.#work, this.#options.signal)
      this.#options.signal.throwIfAborted()
      if (!this.#failed && this.#covered > 0) {
        // A voiced tail must be processed even if it is shorter than a regular segment.
        const tail = pcm.subarray(this.#covered)
        if (
          tail.length > 0 &&
          (this.#hardBoundary ||
            this.#lastSpeech > this.#covered ||
            !trimSilence(tail, AUDIO.sampleRate).silent)
        ) {
          await this.#process(pcm.length, false)
        }
        if (!this.#failed && this.#text.trim()) {
          return { text: this.#text, durationMs: this.#durationMs, avgLogProb: null }
        }
      }
      const trimmed = trimSilence(pcm, AUDIO.sampleRate)
      const result = await this.#options.transcribe(trimmed.pcm, this.#options.signal)
      return { ...result, durationMs: this.#durationMs + result.durationMs }
    } finally {
      this.#finalPcm = null
    }
  }

  #pump(): void {
    if (this.#sealed || this.#failed || this.#work || this.#options.signal.aborted) return
    const available = this.#options.buffer.sampleCount
    const end = Math.min(
      available,
      this.#covered + (DICTATION_STREAM.maxSegmentMs * AUDIO.sampleRate) / 1000,
    )
    const pendingMs = ((end - this.#covered) * 1000) / AUDIO.sampleRate
    const quiet = end === available && this.#silence.shouldFinalise(DICTATION_STREAM.silenceMs)
    if (pendingMs < DICTATION_STREAM.minSegmentMs) return
    if (!quiet && pendingMs < DICTATION_STREAM.maxSegmentMs) return
    const work = this.#process(end, !quiet)
    this.#work = work
    void work
      .finally(() => {
        if (this.#work === work) this.#work = null
        this.#pump()
      })
      .catch(() => undefined)
  }

  async #process(end: number, hard: boolean): Promise<void> {
    const previousHard = this.#hardBoundary
    const overlapMs = previousHard ? DICTATION_STREAM.overlapMs : 100
    const start = Math.max(0, this.#covered - (overlapMs * AUDIO.sampleRate) / 1000)
    const pcm = this.#finalPcm?.slice(start, end) ?? this.#options.buffer.snapshot(start, end)
    const trimmed = trimSilence(pcm, AUDIO.sampleRate)
    try {
      if (!trimmed.silent) {
        const signal = AbortSignal.any([this.#options.signal, AbortSignal.timeout(TIMEOUTS.sttMs)])
        const result = await abortable(this.#options.transcribe(trimmed.pcm, signal), signal)
        this.#options.signal.throwIfAborted()
        this.#durationMs += result.durationMs
        if (!result.text.trim()) throw new Error('Empty partial transcription')
        const joined =
          previousHard && this.#text
            ? reconcileOverlap(this.#text, result.text)
            : [this.#text, result.text.trim()].filter(Boolean).join(' ')
        if (joined === null) throw new Error('Uncertain transcript overlap')
        this.#text = joined
      }
      this.#covered = end
      this.#hardBoundary = hard && !trimmed.silent
      if (!hard && !this.#sealed && this.#lastSpeech <= end && this.#text) {
        this.#options.onPartial(this.#text)
      }
    } catch {
      // A late error after cancellation is observed here, never unhandled.
      this.#failed = true
    }
  }
}

interface Word {
  key: string
  start: number
}
function words(text: string): Word[] {
  return [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)].map((match) => ({
    key: match[0].toLocaleLowerCase().replaceAll('’', "'"),
    start: match.index,
  }))
}

/** Replace the previous overlapping tail, preserving the new decode's punctuation. */
export function reconcileOverlap(previous: string, next: string): string | null {
  const left = words(previous)
  const right = words(next)
  // CJK without word boundaries and repetitive/ambiguous passages use the batch fallback.
  const matches: { left: number; right: number; length: number }[] = []
  for (let i = Math.max(0, left.length - 20); i < left.length; i++) {
    for (let j = 0; j < Math.min(12, right.length); j++) {
      let length = 0
      while (
        left[i + length] &&
        right[j + length] &&
        left[i + length]!.key === right[j + length]!.key
      )
        length++
      if (length >= 2) matches.push({ left: i, right: j, length })
    }
  }
  matches.sort((a, b) => b.length - a.length)
  const best = matches[0]
  if (!best || matches[1]?.length === best.length) return null
  // The anchor must reach the old tail, except for at most two clipped/misheard words.
  if (left.length - best.left - best.length > 2) return null
  return previous.slice(0, left[best.left]!.start) + next.slice(right[best.right]!.start)
}
