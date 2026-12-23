import { EventEmitter } from 'node:events'

import {
  createEnginesStatus,
  type EnginesStatus,
  type EngineStatus,
  type Settings,
} from '@murmur/shared'

import { createLogger, type Logger } from '../logging'
import type { ModelManager } from '../models/manager'
import { allSidecarPresence } from './install-sidecar'
import { LlamaCppPolishEngine } from './polish/llama-cpp'
import { ExternalPolishEngine } from './polish/external'
import { ExternalSttEngine } from './stt/external'
import { OnnxRuntimeEngine } from './stt/onnx-runtime'
import { WhisperCppEngine } from './stt/whisper-cpp'
import type { PolishEngine, SttEngine } from './types'

/**
 * Picks and swaps engines as settings change (PLAN §6.1, §7.1, §13 M2).
 *
 * "Model switching without an app restart" is an acceptance criterion, and the
 * awkward part is that switching models can also switch *engines* — Whisper
 * large-v3-turbo runs in the whisper.cpp sidecar and Moonshine runs in the ONNX
 * utility process. This class owns that: given the settings and the model
 * manager, it makes sure exactly the right engine is loaded with exactly the
 * right model, tears down the one that is no longer needed, and publishes a
 * combined status.
 *
 * `apply()` is the whole API and it is idempotent — call it on boot, on every
 * settings change, and after a download finishes. It resolves once the engines
 * have settled, and it never throws: everything that can go wrong is already
 * expressible as an `EngineStatus`.
 */

export interface EngineCoordinatorEvents {
  status: [EnginesStatus]
}

export interface EngineCoordinatorOptions {
  models: ModelManager
  resourcesPath: string
  appPath: string
  /** Writable install root — where the in-app sidecar installer can land. */
  userDataPath?: string
  /** Directory holding the built main bundles, for the ONNX utility process. */
  hostDirectory: string
  dictionary(): readonly string[]
  log?: Logger
}

/**
 * The offline models the accuracy pass can decode with (settings:
 * streamingRedecode), best first; the first one installed is used. Ultra is the
 * catalog's most accurate, and v3 — retired, but still on people's disks — is
 * the one docs/streaming-stt-2026-12-13.md measured against the streaming model.
 */
export const REDECODE_MODEL_IDS: readonly string[] = [
  'parakeet-ultra-int8',
  'parakeet-tdt-0.6b-v3-int8',
]

export class EngineCoordinator extends EventEmitter<EngineCoordinatorEvents> {
  readonly #options: EngineCoordinatorOptions
  readonly #log: Logger

  #stt: SttEngine | null = null
  #polish: PolishEngine | null = null
  /** The accuracy pass's offline model, in its own ONNX host process. */
  #offline: OnnxRuntimeEngine | null = null
  #sttStatus: EngineStatus = createEnginesStatus().stt
  #polishStatus: EngineStatus = createEnginesStatus().polish
  #unsubscribeStt: (() => void) | null = null
  #unsubscribePolish: (() => void) | null = null
  /**
   * The endpoint each external engine was built around, serialised.
   *
   * An external engine is constructed for one endpoint, so a changed URL, key
   * or model id needs a new engine rather than a reload. Comparing engine ids
   * alone kept the old one — which is how editing the polish endpoint used to
   * do nothing until the app restarted.
   */
  #sttEndpointKey: string | null = null
  #polishEndpointKey: string | null = null
  /** Serialises `apply()` calls so two settings changes cannot interleave. */
  #applying: Promise<void> = Promise.resolve()
  /**
   * `status()` is called on Hub mount, by every `engines.changed` subscriber
   * and by `debug.snapshot`; probing the filesystem each time put up to six
   * synchronous `accessSync` calls on the main thread — a stall long enough to
   * freeze the Bar when `MURMUR_SIDECAR_DIR` points at a slow or network path.
   * Invalidated whenever engines are re-applied or a sidecar is installed.
   */
  #sidecarCache: ReturnType<typeof allSidecarPresence> | null = null

  constructor(options: EngineCoordinatorOptions) {
    super()
    this.#options = options
    this.#log = options.log ?? createLogger('engines')
  }

  /** Drop the cached sidecar probe — call after anything that installs one. */
  invalidateSidecarCache(): void {
    this.#sidecarCache = null
  }

  status(): EnginesStatus {
    const sidecars = (this.#sidecarCache ??= allSidecarPresence(
      this.#options.resourcesPath,
      this.#options.appPath,
      this.#options.userDataPath,
    ))
    return {
      stt: this.#sttStatus,
      polish: this.#polishStatus,
      sidecars: {
        whisper: { installed: sidecars.whisper.installed },
        llama: { installed: sidecars.llama.installed },
      },
    }
  }

  /** The STT engine, if one is loaded. The orchestrator asks per utterance. */
  stt(): SttEngine | null {
    return this.#stt
  }

  /**
   * The accuracy pass's offline model, when the setting is on and it is
   * loaded. The orchestrator uses it only while the main model is streaming.
   */
  offlineStt(): SttEngine | null {
    return this.#offline?.status().state === 'ready' ? this.#offline : null
  }

  /** The polish engine, or `null` when polishing is off. */
  polish(): PolishEngine | null {
    return this.#polish
  }

  /** Reconcile the loaded engines with `settings`. Never throws. */
  apply(settings: Settings): Promise<void> {
    this.#applying = this.#applying
      .then(() => this.#applyNow(settings))
      .catch((error: unknown) => {
        this.#log.error('engine reconciliation failed:', error)
      })
    return this.#applying
  }

  async #applyNow(settings: Settings): Promise<void> {
    // A re-apply is the one moment a binary may have appeared since the probe.
    this.#sidecarCache = null
    await this.#applyStt(settings)
    await this.#applyPolish(settings)
    await this.#applyOffline(settings)
  }

  /**
   * Keep the offline model resident beside a streaming one, only while the
   * accuracy pass is on. A second host process: the streaming session holds
   * the first one's model, and two 0.6 B models fit in memory where reloading
   * one at every release would not fit in the wait.
   */
  async #applyOffline(settings: Settings): Promise<void> {
    const wanted =
      settings.streamingRedecode &&
      !settings.sttEndpoint &&
      !REDECODE_MODEL_IDS.includes(settings.sttModelId ?? '')
    const ref = wanted
      ? (REDECODE_MODEL_IDS.map((id) => this.#options.models.resolve(id)).find(Boolean) ?? null)
      : null
    if (!ref || ref.engine !== 'onnx-runtime') {
      const engine = this.#offline
      this.#offline = null
      if (engine) await engine.dispose()
      return
    }
    this.#offline ??= new OnnxRuntimeEngine({ hostDirectory: this.#options.hostDirectory })
    try {
      await this.#offline.load(ref, {
        language: settings.language,
        vocabulary: this.#options.dictionary(),
      })
    } catch (error) {
      this.#log.warn('the accuracy pass model did not load:', error)
    }
  }

  // -- STT -----------------------------------------------------------------

  async #applyStt(settings: Settings): Promise<void> {
    // A transcription endpoint wins over a local model when configured — the
    // precedence the polish slot already gives its endpoint (PLAN §6.1, §7.1).
    if (settings.sttEndpoint) {
      const key = JSON.stringify(settings.sttEndpoint)
      if (this.#stt?.id !== 'external' || this.#sttEndpointKey !== key) {
        await this.#disposeStt()
        this.#stt = new ExternalSttEngine({ endpoint: settings.sttEndpoint })
        this.#sttEndpointKey = key
        this.#unsubscribeStt = this.#stt.onStatusChange((status) => this.#setStt(status))
      }
      await this.#stt.load(null, {
        language: settings.language,
        vocabulary: this.#options.dictionary(),
      })
      this.#setStt(this.#stt.status())
      return
    }

    const modelId = settings.sttModelId
    if (!modelId) {
      await this.#disposeStt()
      this.#setStt({
        engine: null,
        state: 'unavailable',
        modelId: null,
        reason: 'no-model-selected',
        detail: 'No speech-to-text model is selected.',
        warnings: [],
      })
      return
    }

    const ref = this.#options.models.resolve(modelId)
    if (!ref) {
      await this.#disposeStt()
      this.#setStt({
        engine: null,
        state: 'unavailable',
        modelId,
        reason: 'model-missing',
        detail: `"${modelId}" is selected but not downloaded yet.`,
        warnings: [],
      })
      return
    }

    // A different engine means the old one has to go entirely; the same engine
    // can swap models in place, which is the fast path.
    if (this.#stt && this.#stt.id !== ref.engine) await this.#disposeStt()

    if (!this.#stt) {
      this.#stt =
        ref.engine === 'onnx-runtime'
          ? new OnnxRuntimeEngine({ hostDirectory: this.#options.hostDirectory })
          : new WhisperCppEngine({
              resourcesPath: this.#options.resourcesPath,
              appPath: this.#options.appPath,
            })
      this.#unsubscribeStt = this.#stt.onStatusChange((status) => this.#setStt(status))
    }

    await this.#stt.load(ref, {
      language: settings.language,
      vocabulary: this.#options.dictionary(),
    })
    this.#setStt(this.#stt.status())
  }

  // -- polish --------------------------------------------------------------

  async #applyPolish(settings: Settings): Promise<void> {
    // An external endpoint wins over a local model when configured (PLAN §7.1).
    if (settings.externalEndpoint && settings.polishingLevel !== 'off') {
      const key = JSON.stringify(settings.externalEndpoint)
      if (this.#polish?.id !== 'external' || this.#polishEndpointKey !== key) {
        await this.#disposePolish()
        this.#polish = new ExternalPolishEngine({ endpoint: settings.externalEndpoint })
        this.#polishEndpointKey = key
        this.#unsubscribePolish = this.#polish.onStatusChange((status) => this.#setPolish(status))
      }
      await this.#polish.load(null, { modelId: settings.externalEndpoint.model })
      this.#setPolish(this.#polish.status())
      return
    }

    if (settings.polishingLevel === 'off' || !settings.polishModelId) {
      await this.#disposePolish()
      this.#setPolish({
        engine: null,
        state: 'idle',
        modelId: null,
        reason: null,
        detail:
          settings.polishingLevel === 'off'
            ? 'Polishing is off — the raw transcript is inserted.'
            : 'No polishing model is selected.',
        warnings: [],
      })
      return
    }

    const ref = this.#options.models.resolve(settings.polishModelId)
    if (!ref) {
      await this.#disposePolish()
      this.#setPolish({
        engine: 'llama-cpp',
        state: 'unavailable',
        modelId: settings.polishModelId,
        reason: 'model-missing',
        detail: `"${settings.polishModelId}" is selected but not downloaded yet.`,
        warnings: [],
      })
      return
    }

    if (this.#polish && this.#polish.id !== 'llama-cpp') await this.#disposePolish()

    if (!this.#polish) {
      this.#polish = new LlamaCppPolishEngine({
        resourcesPath: this.#options.resourcesPath,
        appPath: this.#options.appPath,
      })
      this.#unsubscribePolish = this.#polish.onStatusChange((status) => this.#setPolish(status))
    }

    await this.#polish.load(ref, { modelId: settings.polishModelId })
    this.#setPolish(this.#polish.status())
  }

  // -- teardown ------------------------------------------------------------

  async dispose(): Promise<void> {
    await this.#disposeStt()
    await this.#disposePolish()
    const offline = this.#offline
    this.#offline = null
    if (offline) await offline.dispose()
    this.removeAllListeners()
  }

  async #disposeStt(): Promise<void> {
    this.#unsubscribeStt?.()
    this.#unsubscribeStt = null
    this.#sttEndpointKey = null
    const engine = this.#stt
    this.#stt = null
    if (engine) await engine.dispose()
  }

  async #disposePolish(): Promise<void> {
    this.#unsubscribePolish?.()
    this.#unsubscribePolish = null
    this.#polishEndpointKey = null
    const engine = this.#polish
    this.#polish = null
    if (engine) await engine.dispose()
  }

  #setStt(status: EngineStatus): void {
    this.#sttStatus = status
    this.emit('status', this.status())
  }

  #setPolish(status: EngineStatus): void {
    this.#polishStatus = status
    this.emit('status', this.status())
  }
}
