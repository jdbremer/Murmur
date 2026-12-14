import {
  EngineStatusSchema,
  type EngineStatus,
  type ExternalEndpoint,
  type Transcript,
} from '@murmur/shared'

import { AUDIO, TIMEOUTS } from '../../config'
import { createLogger, redact, type Logger } from '../../logging'
import { classifyEndpoint, endpointHost, type FetchLike } from '../../net/fetch'
import {
  StatusHolder,
  type ModelRef,
  type SttEngine,
  type SttOptions,
  type UtteranceOptions,
} from '../types'
import { averageLogProb, transcriptFromResponse, type TranscriptionResponse } from './transcript'
import { encodeWav } from './wav'
import { segmentPrompt } from './whisper-cpp'

/**
 * Transcription against a user-supplied OpenAI-compatible endpoint (PLAN §6.1,
 * §8 "Custom models").
 *
 * The bring-your-own-endpoint deal the polish slot already offers, for the
 * speech slot: `POST /v1/audio/transcriptions` with the utterance as a WAV part.
 * It exists because the speech models worth having no longer all come as ONNX
 * or ggml. Fermion's Phonon-2 holds Parakeet-class accuracy in 164 MB only
 * inside its own engine — converted to ONNX it is the same 600-odd MB as the
 * Parakeet already in the catalog — and `fermion serve phonon-2` puts that
 * engine behind exactly this API. Speaking HTTP to a server the user started
 * beats bundling a Python runtime to reach one model.
 *
 * Two deliberate differences from {@link ExternalPolishEngine}:
 *
 *  - **It probes the endpoint on load.** The polish engine does not, and is
 *    right not to: a failed polish falls back to the raw transcript, so a dead
 *    endpoint costs formatting. A dead *speech* endpoint costs the utterance —
 *    there is nothing to fall back to — so the Hub has to be able to say "that
 *    endpoint is not answering" before the key goes down, not after.
 *  - **Its warnings talk about audio.** What leaves the machine here is the
 *    recording itself, before any text exists, and the polish wording ("sends
 *    transcripts to…") would understate it.
 *
 * Fermion's server takes 30 seconds of audio per request. The dictation path
 * never sends it more: past 25 seconds the whole-utterance fallback decodes in
 * chunks cut at pauses (`IncrementalTranscriber`'s `maxDecodeMs`).
 *
 * An endpoint that is down is probed again every {@link REPROBE_MS} and on
 * wake from sleep, so starting the server after Murmur — or restarting it —
 * brings dictation back without re-picking the model in the Hub.
 */
/** How often an endpoint that was not answering is tried again. */
const REPROBE_MS = 15_000

export class ExternalSttEngine implements SttEngine {
  readonly id = 'external' as const
  #reprobe: NodeJS.Timeout | null = null
  #disposed = false

  readonly #status = new StatusHolder(EngineStatusSchema.parse({ state: 'idle', engine: null }))
  readonly #endpoint: ExternalEndpoint
  readonly #fetch: FetchLike
  readonly #log: Logger

  constructor(options: { endpoint: ExternalEndpoint; fetchImpl?: FetchLike; log?: Logger }) {
    this.#endpoint = options.endpoint
    // The plain global, not `loopbackFetch`: this endpoint is one the user
    // chose, and PLAN §7.1 allows a box on the LAN provided the app says so —
    // which the status warnings do, before a single utterance is sent.
    this.#fetch = options.fetchImpl ?? ((url, init) => globalThis.fetch(url, init))
    this.#log = options.log ?? createLogger('stt:external')
  }

  status(): EngineStatus {
    return this.#status.get()
  }

  onStatusChange(listener: (status: EngineStatus) => void): () => void {
    return this.#status.subscribe(listener)
  }

  async load(_model: ModelRef | null, _options: SttOptions): Promise<void> {
    // Language and dictionary ride on each request, as they do for
    // whisper-server, so there is nothing to cache from `options`.
    void _model
    void _options
    const { baseUrl, model } = this.#endpoint
    const host = endpointHost(baseUrl)

    this.#status.set({
      state: 'loading',
      engine: null,
      modelId: model,
      detail: `Checking ${host}…`,
    })

    const warnings = endpointAudioWarnings(baseUrl)
    const probe = await this.#probe()
    if (this.#disposed) return
    if (!probe.reachable) {
      this.#status.set({
        state: 'unavailable',
        engine: null,
        modelId: model,
        reason: 'unknown',
        detail: `${host} is not answering (${probe.detail}). Is the server running?`,
        warnings,
      })
      this.#scheduleReprobe()
      return
    }

    // A server that names what it serves, and does not name this, will refuse
    // every request — Fermion's checks the `model` field. Said now, as a
    // warning rather than a failure, because a server that lists nothing (or
    // lists aliases) may still accept the id.
    if (probe.served.length > 0 && !probe.served.includes(model)) {
      warnings.push(
        `${host} serves ${probe.served.map((id) => `"${id}"`).join(', ')}, not "${model}" — ` +
          `dictation will fail until the model id matches.`,
      )
    }

    this.#status.set({
      state: 'ready',
      engine: null,
      modelId: model,
      detail: `${model} at ${host}`,
      warnings,
    })
  }

  async transcribe(pcm: Float32Array, options: UtteranceOptions): Promise<Transcript> {
    const started = Date.now()

    const form = new FormData()
    form.append(
      'file',
      new Blob([encodeWav(pcm, AUDIO.sampleRate)], { type: 'audio/wav' }),
      'utterance.wav',
    )
    form.append('model', this.#endpoint.model)
    // `verbose_json` for the segments the invented-tail guard reads — the
    // reason the bundled whisper client asks for it too (see `inferenceForm`).
    form.append('response_format', 'verbose_json')
    if (options.language && options.language !== 'auto') form.append('language', options.language)
    // The OpenAI `prompt` field means what whisper-server's does — preceding
    // context the decoder conditions on — so the dictionary is biased the same
    // way. A server whose model has no such hook ignores it.
    // The preceding text goes in too, as whisper-server gets it: without it a
    // segment decoded at a pause is closed as a whole sentence, which is the
    // 0.6.10 "false full stop" all over again.
    const prompt = segmentPrompt(options.vocabulary, options.context)
    if (prompt) form.append('prompt', prompt)

    let response: Response
    try {
      response = await this.#fetch(
        `${endpointBase(this.#endpoint.baseUrl)}/v1/audio/transcriptions`,
        {
          method: 'POST',
          headers: this.#authorization(),
          body: form,
          signal: options.signal ?? AbortSignal.timeout(TIMEOUTS.sidecarRequestMs),
        },
      )
    } catch (error) {
      // No answer at all (refused, unreachable) — not a cancel: the server
      // went away. Say so in the status and start looking for it again, so
      // the next press is refused up front instead of failing after the user
      // has spoken.
      if (!options.signal?.aborted) void this.#lost()
      throw error
    }

    if (!response.ok) {
      const detail = await errorBody(response)
      throw new Error(
        `Transcription endpoint returned ${response.status}${detail ? `: ${detail}` : ''}`,
      )
    }

    const payload = (await response.json()) as TranscriptionResponse & {
      error?: { message?: string }
    }
    if (payload.error?.message) {
      throw new Error(`Transcription endpoint error: ${payload.error.message}`)
    }

    const { text, dropped } = transcriptFromResponse(payload)
    if (dropped) this.#log.debug(`dropped a hallucinated tail → ${redact(dropped)}`)
    const durationMs = Date.now() - started
    this.#log.debug(`transcribed in ${durationMs} ms →`, redact(text))

    return { text, avgLogProb: averageLogProb(payload), durationMs }
  }

  async unload(): Promise<void> {
    this.#cancelReprobe()
    this.#status.set({ state: 'idle', engine: null, modelId: null })
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    await this.unload()
    this.#status.clearListeners()
  }

  async checkHealth(reason: 'timeout' | 'resume'): Promise<void> {
    if (reason === 'resume' || this.#status.get().state === 'unavailable') {
      await this.load(null, { language: 'auto', vocabulary: [] })
    }
  }

  async #lost(): Promise<void> {
    if (this.#disposed || this.#status.get().state !== 'ready') return
    const probe = await this.#probe()
    if (probe.reachable || this.#disposed) return
    await this.load(null, { language: 'auto', vocabulary: [] })
  }

  #scheduleReprobe(): void {
    if (this.#reprobe !== null || this.#disposed) return
    this.#reprobe = setTimeout(() => {
      this.#reprobe = null
      if (this.#disposed || this.#status.get().state !== 'unavailable') return
      void this.load(null, { language: 'auto', vocabulary: [] }).catch((error: unknown) => {
        this.#log.warn('re-checking the transcription endpoint failed:', error)
      })
    }, REPROBE_MS)
    this.#reprobe.unref?.()
  }

  #cancelReprobe(): void {
    if (this.#reprobe !== null) clearTimeout(this.#reprobe)
    this.#reprobe = null
  }

  #authorization(): Record<string, string> {
    const key = this.#endpoint.apiKey
    return key ? { authorization: `Bearer ${key}` } : {}
  }

  /**
   * `GET /v1/models`: is anything listening, and what does it serve?
   *
   * Any HTTP answer counts as reachable, whatever its status. Not every
   * transcription server implements the model list, and a 404 there says
   * nothing about whether transcription works — only a request that never got
   * an answer (refused, timed out, no such host) means the server is not there.
   */
  async #probe(): Promise<
    { reachable: true; served: string[] } | { reachable: false; detail: string }
  > {
    try {
      const response = await this.#fetch(`${endpointBase(this.#endpoint.baseUrl)}/v1/models`, {
        method: 'GET',
        headers: this.#authorization(),
        signal: AbortSignal.timeout(TIMEOUTS.endpointProbeMs),
      })
      if (!response.ok) return { reachable: true, served: [] }
      const payload = (await response.json()) as { data?: { id?: unknown }[] }
      const served = (payload.data ?? [])
        .map((entry) => entry.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      return { reachable: true, served }
    } catch (error) {
      return { reachable: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }
}

/**
 * The endpoint's origin, tolerating the `/v1` every one of these servers prints
 * in its own quick-start.
 *
 * `baseUrl` is documented as the origin, and the clients append `/v1/…`
 * themselves — but Fermion's docs hand you `http://127.0.0.1:8000/v1`, and
 * pasting that would request `/v1/v1/audio/transcriptions`: a 404 whose cause
 * is invisible from the Hub. One trailing `/v1` is dropped. A server genuinely
 * mounted under a `/v1` path prefix would now need `…/v1/v1`, which is the rarer
 * accident by a long way.
 */
export function endpointBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/**
 * Warnings for a transcription endpoint, or none when it is plain loopback.
 *
 * The polish engine's `endpointWarnings` with the subject changed, and the
 * change is the point: here the recording leaves the device, before there is
 * any text to speak of.
 */
export function endpointAudioWarnings(baseUrl: string): string[] {
  switch (classifyEndpoint(baseUrl)) {
    case 'loopback':
      return []
    case 'private':
      return [
        `Dictation uploads your audio to ${endpointHost(baseUrl)}, which is on your local ` +
          `network rather than this machine. The recording leaves the device.`,
      ]
    case 'public':
      return [
        `Dictation uploads your audio to ${endpointHost(baseUrl)}, which is a public internet ` +
          `host. This breaks Murmur's local-only guarantee — use it only if you trust that endpoint.`,
      ]
  }
}

/** The first line or so of an error body, for the log. Never throws. */
async function errorBody(response: Response): Promise<string> {
  try {
    return (await response.text()).replace(/\s+/g, ' ').trim().slice(0, 200)
  } catch {
    return ''
  }
}
