import type { Transcript } from '@murmur/shared'
import { AUDIO, DICTATION_STREAM, TIMEOUTS } from '../config'
import type { UtteranceBuffer } from '../audio/buffer'
import { SilenceTracker, trimSilence } from '../audio/vad'
import { abortable } from '../engines/abort'

interface IncrementalOptions {
  buffer: UtteranceBuffer
  signal: AbortSignal
  /** `context` is the text already recognised, for engines that condition on it. */
  transcribe: (pcm: Float32Array, signal: AbortSignal, context: string) => Promise<Transcript>
  onSpeech: () => void
  onPartial: (text: string) => void
  /**
   * The longest stretch of audio re-decoded whole at each pause. 0 decodes
   * each segment once, for engines whose cost grows with the audio's length.
   */
  windowMs?: number
}

/**
 * A single in-flight request, never a growing queue. Silence is the preferred
 * boundary. Hard cuts retain two seconds for re-recognition and reconcile at
 * a unique word anchor, replacing the old, possibly clipped tail. An uncertain
 * boundary or failed partial returns to whole-utterance STT at release.
 *
 * At each pause while the user speaks, the whole window so far is decoded
 * again, not just the audio since the last pause, so the model hears a pause
 * inside the sentence it is part of. Decoding segments on their own, as 0.6.10
 * did, made Whisper close each one as a whole utterance: "If I hosted this
 * myself. in my own cluster" in 78% of longer dictations. Whisper's cost
 * hardly depends on the length up to its 30-second window, so this costs about
 * what a segment did. Past `windowMs`, and for the tail after release (where
 * re-emitting the window's text would add 100–300 ms to the wait), the window
 * closes and the rest is decoded with the end of the text before it as
 * context and joined by {@link joinAtPause}. Nothing from this class is
 * inserted before the user finishes.
 */
export class IncrementalTranscriber {
  readonly #options: IncrementalOptions
  readonly #silence = new SilenceTracker(AUDIO.sampleRate)
  /** Audio up to here has been decoded. */
  #covered = 0
  #hardBoundary = false
  /** Where the window being re-decoded begins. */
  #windowStart = 0
  /** The window began at a hard cut, so its first words overlap `#closed`. */
  #windowHard = false
  /** Text of the windows already closed. */
  #closed = ''
  /** `#closed` joined with the current window's latest decode. */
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
          await this.#process(pcm.length, false, true)
        }
        if (!this.#failed && this.#text.trim()) {
          return { text: this.#text, durationMs: this.#durationMs, avgLogProb: null }
        }
      }
      const trimmed = trimSilence(pcm, AUDIO.sampleRate)
      const result = await this.#options.transcribe(trimmed.pcm, this.#options.signal, '')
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

  /** `final` is the decode after release, which the user waits for. */
  async #process(end: number, hard: boolean, final = false): Promise<void> {
    const windowSamples = ((this.#options.windowMs ?? 0) * AUDIO.sampleRate) / 1000
    // Close the window where decoding it again would run past the limit, or
    // would make the user wait on more than the tail. Without a window that
    // is every time, and each segment is decoded once.
    if (this.#covered > this.#windowStart && (final || end - this.#windowStart > windowSamples)) {
      this.#closed = this.#text
      this.#windowStart = this.#covered
      this.#windowHard = this.#hardBoundary
    }
    const overlapMs = this.#windowHard ? DICTATION_STREAM.overlapMs : 100
    const start = Math.max(0, this.#windowStart - (overlapMs * AUDIO.sampleRate) / 1000)
    const pcm = this.#slice(start, end)
    const trimmed = trimSilence(pcm, AUDIO.sampleRate)
    // A window holds speech from before the last pause, so it is never silent:
    // what decides whether to decode it again is whether anything was said since.
    const unchanged =
      !this.#hardBoundary &&
      this.#covered > start &&
      trimSilence(this.#slice(this.#covered, end), AUDIO.sampleRate).silent
    const silent = trimmed.silent || unchanged
    try {
      if (!silent) {
        const signal = AbortSignal.any([this.#options.signal, AbortSignal.timeout(TIMEOUTS.sttMs)])
        const result = await abortable(
          this.#options.transcribe(trimmed.pcm, signal, contextFor(this.#closed)),
          signal,
        )
        this.#options.signal.throwIfAborted()
        this.#durationMs += result.durationMs
        if (!result.text.trim()) throw new Error('Empty partial transcription')
        const joined =
          this.#windowHard && this.#closed
            ? reconcileOverlap(this.#closed, result.text)
            : joinAtPause(this.#closed, result.text)
        if (joined === null) throw new Error('Uncertain transcript overlap')
        this.#text = joined
      }
      this.#covered = end
      this.#hardBoundary = hard && !silent
      if (!hard && !this.#sealed && this.#lastSpeech <= end && this.#text) {
        this.#options.onPartial(this.#text)
      }
    } catch {
      // A late error after cancellation is observed here, never unhandled.
      this.#failed = true
    }
  }

  #slice(start: number, end: number): Float32Array {
    return this.#finalPcm?.slice(start, end) ?? this.#options.buffer.snapshot(start, end)
  }
}

/** A closing full stop or ellipsis, not "?" or "!", which a pause rarely invents. */
const TRAILING_STOP = /(?:\.\.\.|…|\.)["'”’)\]]*$/u

/** Roughly two sentences: enough to carry the thought, short beside the vocabulary. */
const CONTEXT_CHARS = 200

/**
 * The tail of the recognised text, from a word boundary, without a closing
 * full stop or ellipsis. The stop is removed so it does not tell the model a
 * sentence has ended: what the model does next (a lower-case continuation or a
 * capitalised new sentence) is then its own judgement, which `joinAtPause` reads.
 */
export function contextFor(text: string, maxChars = CONTEXT_CHARS): string {
  let tail = text.trim()
  if (tail.length > maxChars) {
    tail = tail.slice(-maxChars)
    const space = tail.search(/\s/u)
    tail = space === -1 ? '' : tail.slice(space + 1)
  }
  return tail.replace(TRAILING_STOP, '').trimEnd()
}

/**
 * Words a sentence does not end on: after one of these, a full stop at a pause
 * is the segment boundary talking, not the speaker.
 */
// prettier-ignore
const CONTINUING = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'if', 'because', 'of', 'to', 'for', 'with',
  'from', 'into', 'onto', 'at', 'by', 'than', 'my', 'your', 'our', 'their', 'its', 'whose',
  'which', 'whether',
])

/**
 * Sentence-initial words that are lower case mid-sentence. A capital is only
 * removed from these, so a name or product that starts the next segment keeps
 * its spelling.
 */
// prettier-ignore
const COMMON_START = new Set([
  ...CONTINUING,
  'it', 'he', 'she', 'we', 'they', 'you', 'this', 'that', 'these', 'those', 'there', 'here',
  'what', 'when', 'where', 'how', 'why', 'who', 'then', 'so', 'also', 'just', 'maybe', 'like',
  'in', 'on', 'about', 'not', 'all', 'some', 'any', 'more', 'most', 'other', 'every', 'each',
  'do', 'does', 'did', 'have', 'has', 'had', 'can', 'could', 'would', 'should', 'will', 'might',
  'make', 'get', 'go', 'see', 'use', 'let', 'even', 'only', 'still', 'really', 'very', 'now',
])

/**
 * Join two segments recognised either side of a pause.
 *
 * The left segment's closing full stop or ellipsis is dropped when the right
 * one carries on the sentence: it starts in lower case (the model, given the
 * left as context, heard a continuation), the left ends on a word no sentence
 * ends on, or an ellipsis is followed by a common word. When the left has no
 * closing punctuation at all, the sentence is still going. A capital is
 * lowered only on a common word, never on what may be a name. A "?" or "!",
 * and a full stop before a capitalised word after an ordinary one, are kept:
 * "I did it myself. It works." is as likely as a pause, and only the model
 * can tell.
 */
export function joinAtPause(left: string, right: string): string {
  const before = left.trimEnd()
  const after = right.trim()
  if (!before || !after) return before || after
  const first = /^[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/u.exec(after)?.[0]
  if (!first) return `${before} ${after}`
  // Lowered only when the rest of the word is: "It" yes, "IT" or "iOS" no.
  const common =
    COMMON_START.has(first.toLocaleLowerCase()) &&
    first.slice(1) === first.slice(1).toLocaleLowerCase()
  const lowered = common ? first.toLocaleLowerCase() + after.slice(first.length) : after
  // No sentence ended on the left, so a capital on the right is the segment's.
  if (/[\p{L}\p{N}]$/u.test(before)) return `${before} ${lowered}`
  const stop = TRAILING_STOP.exec(before)
  if (!stop || /["'”’)\]]$/u.test(stop[0])) return `${before} ${after}`
  const stem = before.slice(0, stop.index)
  const last = /([\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*)$/u.exec(stem)?.[1]
  // "U.S." and "e.g." end on a stop that is part of the word.
  if (!last || /\.\p{L}+$/u.test(stem)) return `${before} ${after}`
  if (/^\p{Ll}/u.test(first)) return `${stem} ${after}`
  if (CONTINUING.has(last.toLocaleLowerCase())) return `${stem} ${lowered}`
  if (stop[0] !== '.' && common) return `${stem} ${lowered}`
  return `${before} ${after}`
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
