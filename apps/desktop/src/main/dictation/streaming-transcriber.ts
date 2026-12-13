import type { Transcript } from '@murmur/shared'
import { AUDIO, DICTATION_STREAM } from '../config'
import type { UtteranceBuffer } from '../audio/buffer'
import { SilenceTracker, trimSilence } from '../audio/vad'
import type { InferenceObserver, SttStream } from '../engines/types'
import { closeFinalSentence } from '../engines/stt/final-punctuation'

interface StreamingOptions {
  /** A session already opened on the engine; the caller forwards its partials to `update`. */
  stream: SttStream
  buffer: UtteranceBuffer
  signal: AbortSignal
  /** Whole-utterance batch STT, for when the stream fails. */
  fallback: (pcm: Float32Array, signal: AbortSignal) => Promise<Transcript>
  onSpeech: () => void
  /** The text so far, closed as a sentence, at each pause: a moment to polish speculatively. */
  onPause: (text: string) => void
  /** Timing for the tail decode at release; the fallback times itself. */
  observe?: InferenceObserver
}

/**
 * The same surface as {@link IncrementalTranscriber}, for a model that
 * transcribes while the user speaks (docs/streaming-stt-2026-12-13.md).
 *
 * There is no segmenting, stitching or re-decoding here: every frame goes
 * straight to the engine's streaming session, which keeps the encoder's
 * attention and convolution caches between chunks, so by the time the key is
 * released the transcript is complete up to the last chunk and only that tail
 * remains to decode. Pauses still matter, but only to the polisher: a pause is
 * when the speculative polish starts, as it does for the batch path.
 *
 * Anything that goes wrong with the session — the host restarting, a decode
 * error — returns to a whole-utterance batch decode at release, so streaming
 * can make dictation faster but never lose it.
 */
export class StreamingTranscriber {
  readonly #options: StreamingOptions
  readonly #silence = new SilenceTracker(AUDIO.sampleRate)
  #text = ''
  /** The text the last pause handed to the polisher. */
  #paused = ''
  #sealed = false

  constructor(options: StreamingOptions) {
    this.#options = options
    // The pre-roll and whatever was captured before the session opened.
    const { buffer } = options
    if (buffer.sampleCount > 0) options.stream.push(buffer.snapshot(0, buffer.sampleCount))
  }

  /** The latest partial from the engine. */
  update(text: string): void {
    if (!this.#sealed) this.#text = text
  }

  push(frame: Float32Array): void {
    if (this.#sealed || this.#options.signal.aborted) return
    this.#options.stream.push(frame)
    if (this.#silence.push(frame)) {
      this.#options.onSpeech()
      return
    }
    if (!this.#silence.shouldFinalise(DICTATION_STREAM.silenceMs)) return
    const text = this.#text.trim()
    if (!text || text === this.#paused) return
    this.#paused = text
    this.#options.onPause(closeFinalSentence(text))
  }

  async finish(pcm: Float32Array): Promise<Transcript> {
    this.#sealed = true
    const { signal, observe } = this.#options
    try {
      observe?.('started')
      const transcript = await this.#options.stream.finish(signal)
      observe?.('completed')
      return transcript
    } catch {
      observe?.(signal.aborted ? 'cancelled' : 'failed')
      signal.throwIfAborted()
      const trimmed = trimSilence(pcm, AUDIO.sampleRate)
      return this.#options.fallback(trimmed.pcm, signal)
    }
  }

  cancel(): void {
    this.#sealed = true
    this.#options.stream.cancel()
  }
}
