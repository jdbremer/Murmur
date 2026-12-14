import { join } from 'node:path'

import { EngineStatusSchema, type EngineStatus, type EngineUnavailableReason } from '@murmur/shared'

import { POLISH } from '../../config'
import { createLogger, type Logger } from '../../logging'
import { loopbackFetch } from '../../net/fetch'
import {
  resolveSidecarBinary,
  SidecarProcess,
  type SidecarInfo,
  type SidecarSpec,
} from '../sidecar'
import { PriorityGate } from '../gate'
import {
  StatusHolder,
  type EngineChatEnd,
  type EngineChatRequest,
  type ModelRef,
  type PolishEngine,
  type PolishRequest,
  type PolishResult,
} from '../types'
import { ChatClient, endpointWarnings } from './client'
import { unwrapModelOutput, unwrapTranscript } from './prompt'
import { compileGrammar } from './gbnf'
import { enforceLattice } from './lattice'
import { phraseReuseArgs, serverHelp } from './capabilities'
import { abortable } from '../abort'
import { inferenceThreads } from '../threads'

/**
 * The bundled `llama.cpp` server, used for local polishing (PLAN §7.1).
 *
 * Same sidecar pattern as whisper.cpp — loopback bind, ephemeral port,
 * per-launch bearer token, SIGTERM→SIGKILL teardown, watchdog restarts — with
 * one extra behaviour of its own: an **idle unload timer**. A 4B model at Q4
 * holds ~2.6 GB resident, and a dictation app is idle most of the day, so the
 * server is stopped after {@link POLISH.idleUnloadMs} without a request and
 * respawned on the next one. The re-load costs a second or two, which is the
 * right trade against permanently parking gigabytes (PLAN §14's RAM guardrail).
 */

export const LLAMA_SERVER_BINARY = 'llama-server'

export interface LlamaEngineOptions {
  resourcesPath: string
  appPath: string
  /** Context window passed to llama-server. Polishing needs very little. */
  contextSize?: number
  threads?: number
  /** Overrides the idle-unload delay; `0` disables it. */
  idleUnloadMs?: number
  log?: Logger
}

export class LlamaCppPolishEngine implements PolishEngine {
  readonly id = 'llama-cpp' as const

  readonly #status = new StatusHolder(
    EngineStatusSchema.parse({ state: 'idle', engine: 'llama-cpp' }),
  )
  readonly #options: LlamaEngineOptions
  readonly #log: Logger
  #sidecar: SidecarProcess | null = null
  #model: ModelRef | null = null
  #modelId: string | null = null
  #idleTimer: NodeJS.Timeout | null = null
  /**
   * Who gets the single `--parallel 1` slot. Dictation always outranks Ask;
   * see `gate.ts` for why that has to be preemption rather than a queue.
   */
  readonly #gate = new PriorityGate()
  #starting: Promise<void> | null = null
  #stopping: Promise<void> | null = null
  #lifetime = new AbortController()
  #epoch = 0
  #holds = 0
  #preparing: { key: string; promise: Promise<void>; signal: AbortSignal | undefined } | null = null

  constructor(options: LlamaEngineOptions) {
    this.#options = options
    this.#log = options.log ?? createLogger('polish:llama')
  }

  status(): EngineStatus {
    return this.#status.get()
  }

  onStatusChange(listener: (status: EngineStatus) => void): () => void {
    return this.#status.subscribe(listener)
  }

  async load(model: ModelRef | null, options: { modelId: string }): Promise<void> {
    if (!model) {
      this.#unavailable('model-missing', `Polish model "${options.modelId}" is not on disk.`)
      return
    }
    if (this.#modelId === model.modelId && this.#sidecar?.info().state === 'running') return

    await this.unload()
    this.#model = model
    this.#modelId = model.modelId
    await this.#ensureReady()
  }

  hold(): () => void {
    const epoch = this.#epoch
    this.#holds++
    this.#clearIdleTimer()
    let released = false
    return () => {
      if (released) return
      released = true
      if (epoch !== this.#epoch) return
      this.#holds--
      this.#armIdleTimer()
    }
  }

  prepare(request: PolishRequest): Promise<void> {
    const key = JSON.stringify([request.systemPrompt, request.examples, request.userText])
    if (this.#preparing?.key === key && !this.#preparing.signal?.aborted)
      return this.#preparing.promise
    // Recheck the real slot each recording: Ask, History, or a different profile
    // may have displaced its prefix. An already-cached prefix costs very little.
    const promise = this.polish({ ...request, maxTokens: 1 }).then(() => undefined)
    const preparing = { key, promise, signal: request.signal }
    this.#preparing = preparing
    void promise
      .finally(() => {
        if (this.#preparing === preparing) this.#preparing = null
      })
      .catch(() => undefined)
    return promise
  }

  async polish(request: PolishRequest): Promise<PolishResult> {
    // High priority: this aborts an Ask stream that holds the slot and waits
    // only for its socket to close, so a dictation never queues behind an
    // answer that may still have twenty seconds to run.
    const started = performance.now()
    const release = this.hold()
    const signal = AbortSignal.any([
      this.#lifetime.signal,
      request.signal ?? AbortSignal.timeout(60_000),
    ])
    request.onTiming?.('queued')
    try {
      return await this.#gate.run(
        request.speculative ? 'low' : 'high',
        async (leaseSignal) => {
          request.onTiming?.('started')
          await abortable(this.#ensureReady(), leaseSignal)
          leaseSignal.throwIfAborted()
          request.onTiming?.('ready')
          const result = await this.#polish({ ...request, signal: leaseSignal })
          leaseSignal.throwIfAborted()
          request.onTiming?.('completed', result.metrics)
          return { ...result, durationMs: performance.now() - started }
        },
        signal,
      )
    } catch (error) {
      request.onTiming?.(signal.aborted ? 'cancelled' : 'failed')
      throw error
    } finally {
      release()
    }
  }

  async #polish(request: PolishRequest): Promise<PolishResult> {
    const sidecar = this.#sidecar
    const baseUrl = sidecar?.baseUrl
    const token = sidecar?.token
    if (!sidecar || !baseUrl || !token || sidecar.info().state !== 'running') {
      throw new Error(`llama-server is not ready (${this.#status.get().detail || 'not started'})`)
    }

    const started = performance.now()
    const client = new ChatClient({
      baseUrl,
      apiKey: token,
      model: this.#modelId ?? 'local',
      // The bundled server is loopback by construction; enforcing it in the
      // transport means a corrupted base URL fails instead of leaking a prompt.
      fetchImpl: (url, init) => loopbackFetch(url, init),
      streamCompletions: true,
    })
    const lattice = request.lattice
    const completion = await client.complete(
      request,
      lattice ? { grammar: compileGrammar(lattice) } : {},
    )
    let text: string
    if (lattice) {
      // No unwrapping: tags, preambles and second thoughts are not paths, and
      // the cleanup that strips them could cut a legitimate paragraph. Checked
      // anyway, because a server that ignored the grammar would otherwise be
      // trusted with exactly the output it failed to constrain.
      const held = enforceLattice(lattice, completion.text)
      if (held.projected && !completion.truncated) {
        this.#log.warn('llama-server returned text outside the edit lattice; projected it back')
      }
      text = held.text
    } else {
      text = unwrapModelOutput(completion.text, unwrapTranscript(request.userText))
    }
    return {
      text,
      durationMs: performance.now() - started,
      truncated: completion.truncated,
      ...(completion.metrics ? { metrics: completion.metrics } : {}),
    }
  }

  /**
   * Stream a chat answer at low priority (PLAN §2.2.9).
   *
   * Two signals are merged, and the distinction between them survives into the
   * caller: `request.signal` is the user cancelling, which is final, while the
   * lease's signal is a dictation taking the slot, which Ask retries. Both look
   * like `AbortError` at the fetch layer, so `gate.ts` aborts with a
   * `PreemptedError` *reason* — that reason is the only thing that tells the
   * two apart, and losing it would turn every dictation into a cancelled chat.
   */
  async *streamChat(request: EngineChatRequest): AsyncGenerator<string, EngineChatEnd> {
    const release = this.hold()
    const signal = AbortSignal.any([request.signal, this.#lifetime.signal])
    let lease: Awaited<ReturnType<PriorityGate['acquire']>> | undefined
    try {
      lease = await this.#gate.acquire('low', signal)
      signal.throwIfAborted()
      if (lease.signal.aborted) throw lease.signal.reason ?? new Error('preempted')

      await abortable(this.#ensureReady(), AbortSignal.any([signal, lease.signal]))
      signal.throwIfAborted()
      lease.signal.throwIfAborted()

      const sidecar = this.#sidecar
      const baseUrl = sidecar?.baseUrl
      const token = sidecar?.token
      if (!sidecar || !baseUrl || !token || sidecar.info().state !== 'running') {
        throw new Error(`llama-server is not ready (${this.#status.get().detail || 'not started'})`)
      }

      const client = new ChatClient({
        baseUrl,
        apiKey: token,
        model: this.#modelId ?? 'local',
        fetchImpl: (url, init) => loopbackFetch(url, init),
      })

      return yield* client.stream({
        messages: request.messages,
        maxTokens: request.maxTokens,
        thinking: request.thinking ?? false,
        signal: AbortSignal.any([signal, lease.signal]),
      })
    } finally {
      lease?.release()
      // Ask counts as activity: unloading the model out from under an ongoing
      // conversation would make the next question pay the full reload.
      release()
    }
  }

  /**
   * llama-server stops generating when its client disconnects, so a timed-out
   * polish frees the slot by itself; only a server that no longer answers at
   * all needs restarting.
   */
  async checkHealth(): Promise<void> {
    const sidecar = this.#sidecar
    if (!sidecar || sidecar.info().state !== 'running') return
    if (!(await sidecar.probe())) sidecar.recycle('not answering its health check')
  }

  async unload(): Promise<void> {
    this.#epoch++
    this.#lifetime.abort()
    this.#lifetime = new AbortController()
    this.#gate.drain()
    this.#clearIdleTimer()
    this.#holds = 0
    this.#preparing = null
    this.#model = null
    this.#modelId = null
    await this.#stopSidecar()
    await this.#starting?.catch(() => undefined)
    this.#status.set({ state: 'idle', engine: 'llama-cpp', modelId: null })
  }

  async dispose(): Promise<void> {
    await this.unload()
    this.#status.clearListeners()
  }

  // -- internals -----------------------------------------------------------

  async #ensureReady(): Promise<void> {
    if (this.#starting) return this.#starting
    if (this.#sidecar?.info().state === 'running') return
    const epoch = this.#epoch
    const starting = (async () => {
      await this.#stopping
      if (epoch !== this.#epoch) return
      await this.#spawn()
    })()
    this.#starting = starting
    try {
      await starting
    } finally {
      if (this.#starting === starting) this.#starting = null
      this.#armIdleTimer()
    }
  }

  async #spawn(): Promise<void> {
    const epoch = this.#epoch
    const model = this.#model
    if (!model) {
      this.#unavailable('no-model-selected', 'No polish model selected.')
      return
    }

    const modelFile = model.files.find((file) => file.endsWith('.gguf'))
    if (!modelFile) {
      this.#unavailable('model-missing', `No .gguf file found in ${model.directory}`)
      return
    }

    const { path: binaryPath, searched } = resolveSidecarBinary(
      LLAMA_SERVER_BINARY,
      this.#options.resourcesPath,
      this.#options.appPath,
    )
    if (!binaryPath) {
      const how =
        process.platform === 'win32'
          ? `Install with: powershell -File scripts/sidecars/fetch-llama-win.ps1 (or turn Polishing off in Settings — dictation still inserts raw text).`
          : `Build with scripts/sidecars/build-llama.sh (or turn Polishing off — dictation still inserts raw text).`
      this.#unavailable(
        'binary-missing',
        `${LLAMA_SERVER_BINARY} is not installed. Looked in: ${searched.join(', ')}. ${how}`,
      )
      return
    }

    const reuseArgs =
      process.env['MURMUR_NGRAM'] === '1'
        ? phraseReuseArgs(await serverHelp(binaryPath), model.modelId)
        : []
    if (epoch !== this.#epoch) return

    this.#status.set({
      state: 'loading',
      engine: 'llama-cpp',
      modelId: model.modelId,
      detail: `Loading ${model.modelId}…`,
    })

    const spec: SidecarSpec = {
      name: LLAMA_SERVER_BINARY,
      binaryPath,
      healthPath: '/health',
      buildArgs: ({ port, token }) => [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--model',
        join(model.directory, modelFile),
        '--api-key',
        token,
        '--ctx-size',
        String(this.#options.contextSize ?? 4096),
        '--threads',
        String(this.#options.threads ?? inferenceThreads()),
        // Everything runs on Metal where available; harmless elsewhere.
        '--n-gpu-layers',
        '999',
        // One utterance at a time; parallel slots would only fragment KV cache.
        '--parallel',
        '1',
        // Retain the prompt on context overflow; cross-request caching is a server default.
        '--keep',
        '-1',
        '--no-webui',
        ...reuseArgs,
      ],
    }

    const sidecar = new SidecarProcess(
      spec,
      {
        onStateChange: (info) => {
          if (epoch === this.#epoch) this.#onSidecar(info)
        },
      },
      this.#log,
    )
    this.#sidecar = sidecar

    try {
      await sidecar.start()
      if (epoch !== this.#epoch || this.#sidecar !== sidecar) {
        await sidecar.stop()
        return
      }
      const baseUrl = this.#sidecar.baseUrl ?? ''
      this.#status.set({
        state: 'ready',
        engine: 'llama-cpp',
        modelId: model.modelId,
        detail: `${model.modelId} resident`,
        // Always loopback for the bundled server, but check anyway: it costs
        // nothing and it keeps one code path for both backends.
        warnings: endpointWarnings(baseUrl),
      })
      this.#armIdleTimer()
    } catch (error) {
      if (epoch !== this.#epoch) return
      this.#unavailable('unknown', error instanceof Error ? error.message : String(error))
    }
  }

  #armIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#holds > 0 || this.#gate.busy || this.#starting || !this.#sidecar) return
    const delay = this.#options.idleUnloadMs ?? POLISH.idleUnloadMs
    if (delay <= 0) return
    this.#idleTimer = setTimeout(() => {
      void this.#suspend()
    }, delay)
    this.#idleTimer.unref?.()
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer)
    this.#idleTimer = null
  }

  /** Release the model's RAM but remember which one to bring back. */
  async #suspend(): Promise<void> {
    if (!this.#sidecar || this.#holds > 0 || this.#gate.busy || this.#starting) return
    const epoch = this.#epoch
    this.#log.info(`idle for ${POLISH.idleUnloadMs} ms — unloading to free memory`)
    await this.#stopSidecar()
    if (epoch !== this.#epoch || this.#sidecar) return
    this.#status.set({
      state: 'idle',
      engine: 'llama-cpp',
      modelId: this.#modelId,
      detail: 'Unloaded after idle; will reload on the next dictation.',
    })
  }

  async #stopSidecar(): Promise<void> {
    const sidecar = this.#sidecar
    this.#sidecar = null
    if (!sidecar) {
      await this.#stopping
      return
    }
    const stopping = sidecar.stop()
    this.#stopping = stopping
    try {
      await stopping
    } finally {
      if (this.#stopping === stopping) this.#stopping = null
    }
  }

  #onSidecar(info: SidecarInfo): void {
    if (info.state === 'failed') {
      this.#status.set({
        state: 'unavailable',
        engine: 'llama-cpp',
        modelId: this.#modelId,
        reason: 'crash-loop',
        detail: info.error ?? 'llama-server stopped responding',
      })
    }
  }

  #unavailable(reason: EngineUnavailableReason, detail: string): void {
    this.#log.warn(detail)
    this.#status.set({
      state: 'unavailable',
      engine: 'llama-cpp',
      modelId: this.#modelId,
      reason,
      detail,
    })
  }
}
