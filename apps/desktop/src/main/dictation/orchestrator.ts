import { EventEmitter } from 'node:events'

import {
  expandSnippetsWithCount,
  type AppCategory,
  type DictationErrorCode,
  type DictationEvent,
  type DictationRecord,
  type DictionaryEntry,
  type InsightsFixes,
  type EngineStatus,
  type PolishingLevel,
  type Snippet,
  type StyleProfile,
  type Transcript,
} from '@murmur/shared'

import { AUDIO, DICTATION_STREAM, TIMEOUTS } from '../config'
import { createLogger, redact, type Logger } from '../logging'
import { SilenceTracker, trimSilence } from '../audio/vad'
import { PreRollBuffer, UtteranceBuffer } from '../audio/buffer'
import {
  buildCommandPrompt,
  buildPolishPrompt,
  checkCommandOutput,
  checkPolishOutput,
  dictionaryTerms,
  maxCommandOutputTokens,
  maxOutputTokens,
  shouldSkipPolish,
} from '../engines/polish/prompt'
import type { PolishEngine, PolishRequest, SttEngine } from '../engines/types'
import { buildEditLattice, type EditLattice } from '../engines/polish/lattice'
import type { FailureInput } from '../store/failures'
import type { JournalEntry, JournalMeta } from '../store/journal'
import type { RescueInput } from '../store/rescue'
import { wordsRemovedByPolish } from '../store/stats'
import { categoryForBundleId, isMessagingApp } from './app-category'
import { applyFileTags } from './code-context'
import { applySentenceCase } from './sentence-case'
import { padForCursor } from './spacing'
import { stripTrailingPeriod } from './trailing-period'
import type { InjectionResult, TextInjector } from './injector'
import type { DictationStateMachine } from './state-machine'
import { DictationLatency } from './latency'
import { IncrementalTranscriber } from './incremental-transcriber'
import { StreamingTranscriber } from './streaming-transcriber'
import { SpeculativePolisher } from './speculative-polisher'
import { PolishRate, isColdPolish, polishBudgetMs } from './polish-budget'

/**
 * The dictation loop (PLAN §3.2), and the thing PLAN §15.1 means by "the state
 * machine returns to a safe idle on every failure path — no dead ends".
 *
 * ```
 *  idle ──hotkey down──▶ listening ──hotkey up──▶ processing(transcribing)
 *    ▲                       │                          │
 *    │                       │ Esc / cancel             │ polish enabled
 *    │                       ▼                          ▼
 *    └──────────────────── error ◀──────────── processing(polishing)
 *    ▲                                                  │
 *    └──── inserted ◀──── inserting ◀───────────────────┘
 * ```
 *
 * Design rules this file exists to enforce:
 *
 *  - **Every stage has a timeout** ({@link TIMEOUTS}) and every timeout ends in
 *    a typed error state, never a hang.
 *  - **Every `catch` reaches `#fail`**, which emits an error event *and* returns
 *    to idle. There is deliberately no path that leaves the machine in
 *    `processing`.
 *  - **Cancellation is immediate and idempotent.** `cancel()` aborts the
 *    in-flight engine request, drops the audio, and resets — from any state,
 *    including when nothing is running.
 *  - **A polish failure is not a dictation failure.** If polishing throws, or
 *    the hallucination guard fires, the raw transcript is inserted and the
 *    history row records that (PLAN §7.4).
 *
 * Everything the loop depends on is injected, so the whole transition table is
 * unit-testable with fake engines and fake timers — no Electron, no audio, no
 * models.
 */

export interface OrchestratorDeps {
  machine: DictationStateMachine
  /** Resolves the currently-selected STT engine, or `null` when none is ready. */
  stt(): SttEngine | null
  /** Resolves the polish engine, or `null` when polishing is off/unavailable. */
  polish(): PolishEngine | null
  injector: Pick<TextInjector, 'precheck' | 'insert'> &
    Partial<Pick<TextInjector, 'keepOnClipboard'>>
  /** Starts/stops the hidden capture renderer. */
  audio: AudioController
  /** Current settings snapshot, read fresh at the start of each utterance. */
  settings(): OrchestratorSettings
  /**
   * The offline model kept beside a streaming one for the accuracy pass
   * (settings: streamingRedecode), when it is loaded and ready.
   */
  offlineStt?(): SttEngine | null
  /** Enabled dictionary entries, for biasing and the polish prompt. */
  dictionary(): readonly DictionaryEntry[]
  /**
   * Post-STT replacement rules (PLAN §6.4). Runs on the raw transcript before
   * polishing, so the polish prompt sees the corrected spelling.
   */
  applyDictionary(text: string): { text: string; replacements: number }
  /**
   * Enabled voice shortcuts. Expanded *after* polishing (domain/snippet.ts), so
   * unlike the dictionary this is a list rather than a transform — the
   * orchestrator owns where it runs.
   */
  snippets(): readonly Snippet[]
  /** Tone profile for an app category. */
  styleFor(category: AppCategory): StyleProfile
  /** Frontmost app at hotkey-down. `null` on non-macOS or when unknown. */
  frontmostApp(): { bundleId: string; name: string } | null
  /**
   * Identifiers and filenames from the editor in front, for vibe coding
   * (PLAN §18.3). Empty unless the user opted in *and* the frontmost app is one
   * of three allowlisted IDEs — `code-context.ts` owns every one of those gates.
   *
   * Optional so tests, and any build without the feature wired, simply get
   * nothing rather than having to stub it.
   */
  codeContext?(bundleId: string | null): { terms: readonly string[]; files: readonly string[] }
  /** Whether spoken filenames should be rewritten, and whether to `@`-tag them. */
  fileTagging?(bundleId: string | null): { enabled: boolean; at: boolean }
  /**
   * The focused element's selected text at hotkey-down, or `null` when there
   * is none (or command mode is disabled). A non-empty selection flips the
   * utterance into command mode (PLAN §18.1): the speech becomes an edit
   * instruction and the result replaces the selection.
   */
  selection?(): string | null
  /**
   * The few characters before the insertion point at hotkey-down, or `null`
   * when unreadable. Feeds sentence-case.ts, which decides whether the text is
   * continuing an existing sentence and should not arrive capitalised.
   */
  textBeforeCursor?(): string | null
  /**
   * Persists a finished dictation. Failures here must not break the loop.
   *
   * `fixes` is what the pipeline corrected on the way to this row, counted at
   * the two places it happens plus the raw-vs-polished word delta. It is passed
   * rather than derived by the store, because by the time a row exists the
   * evidence is gone: the dictionary ran before the text was stored, and the
   * store cannot tell a snippet expansion from something the user said.
   */
  persist(record: Omit<DictationRecord, 'id'>, fixes: InsightsFixes): void
  /**
   * Note a failure for the Reliability panel (store/failures.ts): where it
   * happened and why, never what was said. Must not throw.
   */
  recordFailure?(failure: FailureInput): void
  /**
   * The write-ahead journal (store/journal.ts): spools the audio to disk as
   * it arrives, so a crash mid-dictation leaves something to rescue.
   */
  journal?: { open(meta: JournalMeta): JournalEntry }
  /**
   * Keep a dictation that failed after the user had spoken — its audio and
   * whatever text existed — so the failure costs a retry, not the words
   * (store/rescue.ts). Must not throw. Optional so tests can leave it out.
   */
  rescue?(item: RescueInput): void
  /**
   * A press was refused because too many earlier takes are still on their way
   * ({@link MAX_PENDING_TAKES}), so nothing is recording it. Used for feedback.
   */
  onBusyPress?(): void
  /** High-rate mic level for the Bar's waveform. */
  onLevel?(level: number): void
  /**
   * Clear a stuck OS hotkey latch (e.g. Space after a failed begin on Windows).
   * Optional — tests omit it.
   */
  releaseHotkeyLatch?(): void
  log?: Logger
  /** Injected for tests. */
  now?(): number
  monotonicNow?(): number
  /** Shares the interactive STT queue with file and meeting transcription. */
  runStt?(work: () => Promise<Transcript>, signal: AbortSignal): Promise<Transcript>
}

export interface OrchestratorSettings {
  language: string
  polishingLevel: PolishingLevel
  /** Clean through the edit lattice rather than free generation (polish/lattice.ts). */
  editLattice?: boolean
  sttModelId: string | null
  polishModelId: string | null
  micDeviceId: string | null
  /**
   * With a streaming model, decode the whole recording again at release with
   * the offline model ({@link OrchestratorDeps.offlineStt}) and polish that
   * instead of the streamed text. Slower, more accurate; off by default.
   */
  streamingRedecode?: boolean
}

export interface AudioController {
  /** Open the mic and begin streaming frames. */
  start(deviceId: string | null): void
  /** Stop streaming and close the device. */
  stop(): void
  /** Deliver the worklet's partial final frame, then close capture. */
  finish?(): Promise<void>
  /** Close the stream entirely. */
  release(): void
}

export interface OrchestratorEvents {
  /** Emitted when a dictation completes successfully. */
  completed: [DictationRecord]
  /**
   * The words recognised so far, while the user is still speaking. Only a
   * streaming speech model produces these; the text only ever grows.
   */
  partial: [string]
  /**
   * The words about to be inserted, beside the raw transcript they came
   * from, so the Bar can settle its live caption into them. Emitted just
   * before insertion, every dictation.
   */
  final: [{ raw: string; text: string }]
}

type Phase = 'idle' | 'listening' | 'transcribing' | 'polishing' | 'inserting'

/**
 * Whether an utterance can be sent to the polish engine at all.
 *
 * `ready` is not the only state that can polish, and assuming it was is what
 * made polishing look intermittent. The bundled server unloads itself after
 * ten minutes of silence and reports `idle` while remembering the model it
 * means to bring back — its own status detail says "will reload on the next
 * dictation", and `polish()` does exactly that, respawning before it sends.
 *
 * Requiring `ready` meant that reload was never asked for. Worse, it never
 * recovered: nothing on the dictation path moves the engine out of `idle`, so
 * one quiet ten minutes silently switched polishing off for every utterance
 * afterwards, until something unrelated — an Ask question, a settings change,
 * a restart — happened to wake the sidecar. Measured on a real archive, 84% of
 * eligible utterances were going in unpolished with the model showing "Loaded".
 *
 * `idle` with no model is genuinely nothing to wake, and `loading` is a cold
 * start that will be ready shortly; neither is worth making a speaker wait.
 */
export function canPolish(status: EngineStatus | undefined): boolean {
  if (!status) return false
  if (status.state === 'ready') return true
  return status.state === 'idle' && status.modelId !== null
}

export class DictationOrchestrator extends EventEmitter<OrchestratorEvents> {
  readonly #deps: OrchestratorDeps
  readonly #log: Logger
  readonly #now: () => number

  readonly #preRoll = new PreRollBuffer()

  /**
   * The take the mic is recording, if any. At most one: a second press while
   * it is live is a stuck key or a race, never a new take.
   */
  #capture: Run | null = null
  /**
   * Takes past listening that have not yet pasted or failed, oldest first —
   * which is press order, because only one take records at a time. The head
   * is the one that pastes next, and the one the pill shows once nothing is
   * recording.
   */
  #queue: Run[] = []
  /** The newest take's {@link Run.turn}: what a take pressed now must wait for. */
  #lastTurn: Promise<void> = Promise.resolve()
  /**
   * A take that failed while others were still in flight. Not shown then — an
   * error would end the pill mid-capture — but marked on it, and shown in
   * place of the ✓ once everything has settled. The latest wins, so a message
   * that says "it's on your clipboard" is still true when it is read.
   */
  #held: { code: DictationErrorCode; message: string } | null = null
  #nextRunId = 0
  /** This machine's measured decode speed, for scaling the polish budget. */
  readonly #polishRate = new PolishRate()
  #polishRateModel: string | null = null

  constructor(deps: OrchestratorDeps) {
    super()
    this.#deps = deps
    this.#log = deps.log ?? createLogger('dictation')
    this.#now = deps.now ?? (() => Date.now())
  }

  /**
   * What the loop is doing, as the user sees it: `listening` while anything
   * records, else the stage of the take that pastes next.
   */
  get phase(): Phase {
    if (this.#capture) return 'listening'
    return this.#queue[0]?.phase ?? 'idle'
  }

  get handsFree(): boolean {
    return this.#capture?.handsFree ?? false
  }

  // -- entry points --------------------------------------------------------

  /** Hotkey pressed (or hands-free started). */
  begin(options: { handsFree?: boolean } = {}): void {
    if (this.#capture) {
      // A second down while recording is a stuck key or a race. Ignore it
      // rather than tearing down an utterance the user is in the middle of.
      this.#log.debug('ignoring begin() while listening')
      return
    }
    if (this.#queue.length >= MAX_PENDING_TAKES) {
      // Past this the takes are not keeping up with the speaker — an engine
      // that has stalled, most likely — and a fourth would only wait on it too.
      this.#log.info(`press with ${this.#queue.length} takes still pending; not recording it`)
      this.#deps.onBusyPress?.()
      return
    }
    // Earlier takes are still on their way: someone holding the key again to
    // carry on while the last sentence is being polished. Recorded now, pasted
    // after them (see `#finish`).
    const behind = this.#queue.length > 0
    if (behind) this.#log.info(`press while ${this.#queue.length} take(s) pending; recording it`)

    const settings = this.#deps.settings()

    // Capture the target *now* (PLAN §3.2 / §4): by the time text is ready the
    // frontmost app may have changed, and the tone must match where the user
    // was speaking into.
    const frontmost = this.#deps.frontmostApp()
    const category = categoryForBundleId(frontmost?.bundleId ?? null)

    // Refuse before recording rather than after transcribing.
    const precheck = this.#deps.injector.precheck()
    if (!precheck.ok && precheck.reason === 'secure-input') {
      this.#refuse('secure-input', precheck.message)
      return
    }
    if (!precheck.ok && precheck.reason === 'elevated-target') {
      // Surface as insert-failed with the UIPI next-action message (G9).
      this.#refuse('insert-failed', precheck.message)
      return
    }

    const stt = this.#deps.stt()
    if (!stt) {
      this.#refuse('stt-failed', 'No speech-to-text model is ready. Pick one in the Hub.')
      return
    }
    const status = stt.status()
    if (status.state !== 'ready') {
      this.#refuse('stt-failed', status.detail || 'The speech-to-text engine is not ready.')
      return
    }

    // Read the selection *now*, not at insert time: it is the thing the user
    // was pointing at when they pressed the key, and reading it later would
    // race their own click-away. Two gates before the AX read even happens:
    // hands-free never enters command mode (a latched session over a selection
    // would edit it on every silence-finalise), and command mode requires a
    // *ready* polish engine — with polishing off or no model, dictating over a
    // selection must stay plain dictation, which pastes over it exactly the
    // way typing would. Erroring there would turn a everyday habit into lost
    // speech.
    const handsFree = options.handsFree ?? false
    const polishReady = (() => {
      const engine = this.#deps.polish()
      // `canPolish`, not `state === 'ready'`: an engine that unloaded itself
      // after ten idle minutes can still take an edit, and treating it as
      // absent quietly turned "select, then talk over it" back into plain
      // dictation for the rest of the session.
      return engine !== null && canPolish(engine.status())
    })()
    // A take pressed behind others never edits a selection either: whatever is
    // selected now is likely to be replaced by an earlier take's paste before
    // this one is ready, and the instruction would land on the wrong text.
    const selection =
      handsFree || !polishReady || behind ? null : (this.#deps.selection?.() ?? null)

    const context: UtteranceContext = {
      startedAt: this.#now(),
      latency: new DictationLatency(this.#deps.monotonicNow),
      sttEngine: stt,
      frontmostBundleId: frontmost?.bundleId ?? null,
      frontmostAppName: frontmost?.name ?? null,
      category,
      settings,
      sttModelId: settings.sttModelId ?? status.modelId ?? 'unknown',
      mode: selection ? 'command' : 'dictate',
      selection,
      // Read at hotkey-down for the same reason as the frontmost app: by the
      // time text is ready the cursor may have moved, and the capitalisation
      // should match where the user was speaking into.
      textBefore: this.#deps.textBeforeCursor?.() ?? null,
      // Read here, not at insert time, and cached for a few seconds inside the
      // reader: this is a synchronous accessibility round trip on the JS thread.
      code: this.#deps.codeContext?.(frontmost?.bundleId ?? null) ?? { terms: [], files: [] },
      pcm: null,
      text: null,
      journal: null,
    }
    context.journal = this.#openJournal(context)

    let settle!: () => void
    const settled = new Promise<void>((resolve) => {
      settle = resolve
    })
    // Only a take pressed behind others has anything to wait for: with the
    // queue empty, every earlier take has already settled.
    const waitFor = behind ? this.#lastTurn : null
    const turn = waitFor ? Promise.all([waitFor, settled]).then(() => undefined) : settled
    this.#lastTurn = turn
    const run: Run = {
      id: ++this.#nextRunId,
      context,
      abort: new AbortController(),
      buffer: new UtteranceBuffer(),
      silence: new SilenceTracker(AUDIO.sampleRate),
      phase: 'listening',
      handsFree,
      finishing: false,
      ended: false,
      incremental: null,
      stageTimer: null,
      speculation: new SpeculativePolisher(),
      prepareAbort: null,
      preparedEngine: null,
      releasePolish: null,
      waitFor,
      turn,
      settle,
    }
    this.#capture = run

    // Prepend the warm pre-roll so the first syllables are not clipped.
    const preRoll = this.#preRoll.snapshot()
    if (preRoll.length > 0) {
      run.buffer.push(preRoll)
      context.journal?.append(preRoll)
    }
    this.#preRoll.clear()

    const signal = run.abort.signal
    const speculate = (text: string): void => {
      if (signal.aborted || run.phase !== 'listening') return
      const engine = this.#deps.polish()
      const raw = this.#deps.applyDictionary(text.trim()).text.trim()
      if (
        !engine?.prepare ||
        raw.length > DICTATION_STREAM.maxSpeculativeChars ||
        shouldSkipPolish(raw, context.settings.polishingLevel)
      )
        return
      const request = this.#polishRequest(context, raw)
      if (request)
        run.speculation.start(
          engine,
          {
            ...request,
            onTiming: context.latency.observer('speculative'),
          },
          signal,
          this.#polishBudget(engine, request.maxTokens),
        )
    }
    // A streaming model transcribes as the user speaks; anything else is
    // decoded a segment at a time, at the pauses.
    let streaming: StreamingTranscriber | null = null
    const stream = context.sttEngine.openStream?.({
      onPartial: (text) => {
        if (signal.aborted || !streaming) return
        streaming.update(text)
        this.emit('partial', text.trim())
      },
    })
    if (stream) {
      const offline = context.settings.streamingRedecode ? this.#deps.offlineStt?.() : null
      streaming = new StreamingTranscriber({
        stream,
        buffer: run.buffer,
        signal,
        fallback: (pcm, requestSignal) => this.#transcribe(context, pcm, requestSignal),
        ...(offline
          ? {
              redecode: (pcm: Float32Array, requestSignal: AbortSignal) =>
                this.#transcribeOffline(context, offline, pcm, requestSignal),
            }
          : {}),
        onSpeech: () => run.speculation.cancel(),
        onPause: speculate,
        observe: context.latency.observer('stt'),
      })
    }
    run.incremental =
      streaming ??
      new IncrementalTranscriber({
        buffer: run.buffer,
        signal,
        transcribe: (pcm, requestSignal, preceding) =>
          this.#transcribe(context, pcm, requestSignal, preceding),
        // ONNX decoders' cost grows with the audio, so they decode each segment once.
        windowMs: context.sttEngine.id === 'whisper-cpp' ? DICTATION_STREAM.windowMs : 0,
        // whisper-server walks long audio in its own windows; the rest cannot.
        ...(context.sttEngine.id === 'whisper-cpp' ? {} : { maxDecodeMs: 25_000 }),
        onSpeech: () => run.speculation.cancel(),
        onPartial: speculate,
      })
    context.latency.mark('capture', 'requested')
    this.#deps.audio.start(settings.micDeviceId)
    this.#render()
    this.#armStage(run, TIMEOUTS.captureStartMs + AUDIO.maxUtteranceMs, 'listening')
    this.#preparePolish(run)
  }

  /** Hotkey released. In hands-free mode this is a no-op (VAD finalises). */
  /**
   * Finish the current utterance.
   *
   * `fromTap` marks a lone tap — a press short enough that it could have
   * opened a double-tap, whose second half never came. It changes nothing
   * about how the audio is handled — the utterance is still transcribed,
   * because a short press can genuinely contain a word. It only suppresses the
   * *"Didn't catch that"* an empty one would otherwise produce: a tap is far
   * more often a gesture than an attempt to dictate.
   */
  end(options: { fromTap?: boolean } = {}): void {
    const run = this.#capture
    if (!run || run.handsFree) return
    void this.#finish(run, { quietNoSpeech: options.fromTap === true, postRoll: true })
  }

  /** Latch hands-free mode (double-tap). */
  startHandsFree(): void {
    const run = this.#capture
    if (run?.finishing) {
      // Already flushing toward a transcript. Latching here used to show the
      // hands-free pill on a session that the finish then tore down, which is
      // exactly how a double-tap "sometimes didn't stay on".
      this.#log.debug('ignoring startHandsFree() while the utterance is finishing')
      return
    }
    if (run) {
      run.handsFree = true
      // Hands-free never edits a selection: a latched session would fire the
      // edit on its first silence and then keep dictating over the result. If
      // this hold began in command mode, demote it to plain dictation.
      if (run.context.mode === 'command') {
        run.context.mode = 'dictate'
        run.context.selection = null
        run.speculation.cancel()
        this.#preparePolish(run)
      }
      this.#render()
      return
    }
    this.begin({ handsFree: true })
  }

  /** Leave hands-free mode, finalising whatever has been said so far. */
  stopHandsFree(): void {
    const run = this.#capture
    if (!run?.handsFree) return
    run.handsFree = false
    void this.#finish(run, { postRoll: true })
  }

  /**
   * Cancel. Idempotent, and safe from idle.
   *
   * `scope: 'capture'` (Esc, the cancel chord) discards only the take being
   * recorded. Earlier takes still on their way carry on and paste: Esc is
   * armed only while listening, so it can only ever have been aimed at the
   * take the user is speaking. Everything else — tray pause, quit — is
   * `'all'`, the default, and stops every take, each one rescued.
   *
   * `emitError` is false for a deliberate user cancel — the Bar should just
   * close, not flash "cancelled" at someone who pressed Escape on purpose.
   */
  cancel(options: { emitError?: boolean; message?: string; scope?: 'capture' | 'all' } = {}): void {
    const all = (options.scope ?? 'all') === 'all'
    if (!all && !this.#capture) return
    const runs = [...(this.#capture ? [this.#capture] : []), ...(all ? this.#queue : [])]
    for (const run of runs) {
      this.#rescueOnCancel(run)
      this.#endRun(run)
    }
    this.#preRoll.clear()
    if (all) {
      this.#held = null
      this.#deps.audio.stop()
      this.#releaseLatch()
    }

    if (runs.length === 0) {
      this.#deps.machine.reset()
      return
    }
    this.#show(
      options.emitError
        ? { kind: 'error', code: 'cancelled', message: options.message ?? 'Cancelled' }
        : { kind: 'quiet' },
    )
  }

  /**
   * One PCM frame from the capture renderer.
   *
   * Frames carry no metering duty: the Bar's waveform is fed by the capture
   * renderer's ~30 Hz `audio.meter` channel, because one RMS value per 100 ms
   * frame is a 10 Hz stutter, not a waveform (PLAN §2.1).
   */
  pushFrame(frame: Float32Array): void {
    const run = this.#capture
    if (!run) {
      // Between utterances the mic stays warm; keep the rolling pre-roll fresh.
      this.#preRoll.push(frame)
      return
    }

    const accepted = run.buffer.push(frame)
    if (accepted) run.context.journal?.append(frame)
    run.context.latency.frame()
    run.silence.push(frame)
    if (accepted && !run.finishing) run.incremental?.push(frame)

    if (!accepted && run.buffer.capped) {
      this.#log.info('utterance hit the length cap; finalising')
      void this.#finish(run)
      return
    }

    // Silence does **not** end a hands-free session.
    //
    // It used to: ~800 ms of quiet finalised the utterance and, because
    // finishing clears the latch, dropped the user out of the mode entirely
    // after a single sentence. Pausing to think is not a decision to stop
    // talking, and the pill's own tooltip — "tap your key to finish, Esc to
    // discard" — promises the user owns that decision. Now they do. The only
    // automatic end is AUDIO.maxUtteranceMs, handled by the cap above.
  }

  /**
   * The capture renderer could not open the mic, or lost it.
   *
   * Lost mid-utterance — AirPods dying, a USB mic unplugged — is not a reason
   * to throw away what was already captured: the utterance finishes with the
   * audio it has. And past listening the audio is already complete, so a mic
   * error then (a meeting's lease seeing the unplug) has nothing to do with
   * those takes at all.
   */
  reportAudioError(message: string): void {
    const run = this.#capture
    if (!run) {
      if (this.#queue.length > 0)
        this.#log.info(`mic error while ${this.phase} ignored; the audio was complete: ${message}`)
      return
    }
    if (run.finishing) return
    const capturedMs = (run.buffer.sampleCount * 1000) / AUDIO.sampleRate
    if (capturedMs >= AUDIO.minUtteranceMs) {
      this.#log.warn(`mic lost mid-utterance (${message}); finishing with what was captured`)
      void this.#finish(run)
      return
    }
    this.#failRun(run, 'mic-unavailable', message)
  }

  reportAudioReady(): void {
    this.#capture?.context.latency.mark('capture', 'ready')
  }

  /** Release timers and in-flight work. Called on quit. */
  dispose(): void {
    this.cancel()
    this.removeAllListeners()
  }

  // -- the pipeline --------------------------------------------------------

  /**
   * Take one run from release to paste.
   *
   * Every `await` is followed by a check of `run.ended`: that is how a late
   * engine rejection from a run that was cancelled, or already failed by a
   * timeout, is told apart from one that is still live. A timeout aborts the
   * run's controller before it rejects, so "the signal is aborted" alone
   * cannot mean "the user cancelled" — and treating those the same is
   * precisely how a loop ends up stuck in `processing` with no error, the dead
   * end PLAN §15.1 forbids.
   */
  async #finish(
    run: Run,
    options: { quietNoSpeech?: boolean; postRoll?: boolean } = {},
  ): Promise<void> {
    if (run.finishing || run.ended || run.phase !== 'listening') return
    run.finishing = true
    const context = run.context

    context.latency.mark('capture', 'release')
    this.#clearStage(run)
    // Still talking at the release: let the last word arrive.
    if (
      options.postRoll === true &&
      run.silence.sawSpeech &&
      run.silence.trailingSilenceMs < AUDIO.postRollMs
    ) {
      await new Promise((resolve) => setTimeout(resolve, AUDIO.postRollMs))
      if (run.ended) return
    }
    if (this.#deps.audio.finish) {
      try {
        await this.#deps.audio.finish()
      } catch {
        if (run.ended) return
        this.#deps.audio.stop()
      }
      if (run.ended) return
    } else this.#deps.audio.stop()
    context.latency.endCapture()

    const pcm = run.buffer.drain()
    context.pcm = pcm
    const durationMs = Math.round((pcm.length * 1000) / AUDIO.sampleRate)

    // Guard 1: nothing was recorded at all.
    if (durationMs < AUDIO.minUtteranceMs) {
      this.#log.debug(`utterance too short (${durationMs} ms)`)
      this.#noSpeech(run, options.quietNoSpeech === true)
      return
    }

    // Guard 2: VAD found no speech in what was recorded.
    const trimmed = trimSilence(pcm, AUDIO.sampleRate)
    if (trimmed.silent || trimmed.pcm.length === 0) {
      this.#log.debug('VAD found no speech')
      this.#noSpeech(run, options.quietNoSpeech === true)
      return
    }
    const speechMs = Math.round((trimmed.pcm.length * 1000) / AUDIO.sampleRate)
    if (speechMs < AUDIO.minUtteranceMs) {
      this.#noSpeech(run, options.quietNoSpeech === true)
      return
    }

    const { signal } = run.abort

    // The mic is free from here: the next press starts a new take while this
    // one transcribes, polishes and waits its turn to paste.
    this.#capture = null
    this.#queue.push(run)

    // -- STT ---------------------------------------------------------------
    run.phase = 'transcribing'
    this.#render()

    // The budget covers what is left to decode, not a flat 30 s: after a long
    // hands-free take, or once a partial failed and the whole utterance must
    // be decoded again, a fixed figure was a guaranteed timeout — and a
    // timeout cost the user everything they had said.
    const incremental = run.incremental
    const pendingSamples = incremental?.pendingSamples(pcm.length) ?? trimmed.pcm.length
    const sttBudgetMs =
      TIMEOUTS.sttMs + (pendingSamples / AUDIO.sampleRate) * TIMEOUTS.sttPerAudioSecondMs

    let transcript: Transcript
    try {
      transcript = await this.#withTimeout(
        sttBudgetMs,
        'transcribing',
        incremental?.finish(pcm) ?? this.#transcribe(context, trimmed.pcm, signal),
        run.abort,
      )
    } catch (error) {
      // Superseded by a cancel: that path already reset the machine.
      if (run.ended) return
      context.text = incremental?.text ?? null
      this.#failKeeping(
        run,
        error instanceof StageTimeoutError ? 'timeout' : 'stt-failed',
        describe(error, 'Transcription failed'),
      )
      return
    }
    if (run.ended) return

    // Dictionary replacements run here, before polishing (PLAN §6.4), so the
    // history row and the polish prompt both see the corrected spelling. The
    // count rides along to Insights: it is the only place that knows how many
    // rules actually fired, as opposed to how many exist.
    const replaced = this.#deps.applyDictionary(transcript.text.trim())
    const rawText = replaced.text.trim()
    if (rawText.length === 0) {
      if (speechMs >= RESCUE_EMPTY_TRANSCRIPT_MS)
        this.#failKeeping(run, 'no-speech', 'Didn’t catch that')
      else this.#failRun(run, 'no-speech', 'Didn’t catch that')
      return
    }
    context.text = rawText
    this.#log.debug(`transcript ${redact(rawText)} in ${transcript.durationMs} ms`)

    // -- command mode: the speech is an instruction, not content -------------
    if (context.mode === 'command' && context.selection) {
      await this.#finishCommand(run, rawText, transcript.durationMs, durationMs)
      return
    }

    // -- wait for the takes pressed before this one --------------------------
    // Pastes land in press order: a take never pastes before an earlier one
    // has pasted, failed or been cancelled. An earlier failure does not hold
    // this one back — its words are rescued on their own, and these are no
    // less wanted for it.
    //
    // Waited for here, before polishing rather than before pasting: the model
    // has one slot, so polishing alongside an earlier take only queues behind
    // it — with this take's polish timeout already running. Its transcription
    // has overlapped already, which is where the time is won.
    if (run.waitFor) {
      await run.waitFor
      if (run.ended) return
      // The cursor read at this press predates the earlier takes' pastes,
      // which have since moved it: read it again for the casing and spacing.
      context.textBefore = this.#deps.textBeforeCursor?.() ?? null
    }

    // -- polish (skippable) ------------------------------------------------
    let polishedText: string | null = null
    let polishMs = 0
    let polishModelId: string | null = null

    const level = context.settings.polishingLevel
    const polishEngine = this.#deps.polish()

    if (polishEngine && !shouldSkipPolish(rawText, level) && level !== 'off') {
      const status = polishEngine.status()
      if (!this.#canUsePolish(run, polishEngine)) {
        // Silence here is what let a permanent skip pass for a preference:
        // the model reads "Loaded" in the Hub, the text arrives unpolished,
        // and nothing anywhere says the two disagree.
        this.#log.warn(
          `polish skipped: engine is ${status.state}` +
            `${status.modelId ? '' : ' with no model'}` +
            `${status.detail ? ` (${status.detail})` : ''}`,
        )
      } else {
        run.phase = 'polishing'
        this.#render()
        polishModelId = context.settings.polishModelId ?? status.modelId

        const polishStarted = context.latency.elapsed()
        try {
          const request = this.#polishRequest(context, rawText)!
          const result = await this.#withTimeout(
            this.#polishBudget(polishEngine, request.maxTokens),
            'polishing',
            this.#finalPolish(run, polishEngine, request, signal),
            run.abort,
          )
          this.#polishRate.observe(result.metrics)
          polishMs = result.durationMs
          if (run.ended) return

          // The hallucination guard (PLAN §7.4): a wild length change means the
          // model did something other than edit. Keep the raw transcript.
          const verdict = checkPolishOutput(rawText, result.text)
          if (verdict.ok && !result.truncated) {
            polishedText = result.text.trim()
          } else {
            this.#log.warn('polish output rejected or truncated')
            polishedText = null
          }
        } catch (error) {
          if (run.ended) return
          polishMs = context.latency.elapsed() - polishStarted
          context.latency.mark('polish', 'failed')
          // A polish failure must not lose the transcript (PLAN §7.4).
          this.#log.warn('polish failed; inserting the raw transcript:', error)
          polishedText = null
        }
      }
    }

    if (run.ended) return

    // Applied to whichever text is about to be inserted, not just the polished
    // one: "ok." is two words, so it skips polishing entirely (POLISH
    // .skipWordCount) — and a bare "ok." is the single most common message
    // this rule exists for.
    // Snippets expand after polishing so the model never sees the expansion —
    // a URL or an address has a right answer and must arrive verbatim. Before
    // the trailing-period rule, so a snippet ending in a full stop is judged on
    // what actually lands in the message.
    const expansion = expandSnippetsWithCount(polishedText ?? rawText, this.#deps.snippets())

    // File tagging runs beside snippet expansion, and after polishing for the
    // same reason: a filename has a right answer, and a model asked to tidy
    // `useNotes.ts` will eventually decide it meant "use notes".
    const tagging = this.#deps.fileTagging?.(context.frontmostBundleId) ?? {
      enabled: false,
      at: false,
    }
    const tagged = tagging.enabled
      ? applyFileTags(expansion.text, context.code.files, { at: tagging.at })
      : { text: expansion.text, tagged: 0 }

    // Last, so it judges the text that actually lands — after a snippet may
    // have replaced the opening words entirely.
    // Text with capitals of its own — a snippet, a dictionary spelling, a
    // name in the code in view — is never lowercased (audit #34).
    const cased = applySentenceCase(tagged.text, context.textBefore, {
      keep: [
        ...this.#deps
          .snippets()
          .filter((snippet) => snippet.enabled)
          .map((snippet) => snippet.expansion),
        ...this.#deps
          .dictionary()
          .filter((entry) => entry.enabled)
          .map((entry) => entry.replacement ?? entry.term),
        ...context.code.terms,
      ],
    })

    const finalText = stripTrailingPeriod(cased, {
      messaging: isMessagingApp(context.frontmostBundleId),
      formality: this.#deps.styleFor(context.category).formality,
    })

    context.text = finalText
    const record = (): Omit<DictationRecord, 'id'> => ({
      ts: context.startedAt,
      rawText,
      polishedText,
      appBundleId: context.frontmostBundleId,
      appName: context.frontmostAppName,
      appCategory: context.category,
      durationMs,
      sttModelId: context.sttModelId,
      polishModelId,
      timings: context.latency.timings(transcript.durationMs, polishMs),
    })
    const fixes: InsightsFixes = {
      dictionaryFixes: replaced.replacements,
      snippetExpansions: expansion.expansions,
      wordsCleaned: wordsRemovedByPolish(rawText, polishedText),
    }
    // The Bar's live caption belongs to the newest take; an earlier take's
    // text would settle into the wrong words.
    if (run.turn === this.#lastTurn) this.emit('final', { raw: rawText, text: finalText })

    // -- insert ------------------------------------------------------------
    // The frontmost app was read at hotkey-down and never again, so a ⌘-Tab
    // during a two-second polish pasted the dictation into whatever was in
    // front by then — a browser's address bar, a different chat. Pasting
    // somewhere the user did not speak into is worse than not pasting.
    const switched = this.#switchedApp(context)
    if (switched !== null) {
      this.#undelivered(
        run,
        record(),
        fixes,
        finalText,
        'insert-failed',
        `You switched to ${switched} before it was ready, so it was not pasted there.`,
      )
      return
    }

    run.phase = 'inserting'
    this.#render()

    let injection: InjectionResult
    try {
      context.latency.mark('paste', 'started')
      injection = await this.#withTimeout(
        TIMEOUTS.insertMs,
        'inserting',
        // Spaced only here, so the history row keeps the sentence as said.
        Promise.resolve(this.#deps.injector.insert(padForCursor(finalText, context.textBefore))),
        run.abort,
      )
    } catch (error) {
      if (run.ended) return
      this.#undelivered(
        run,
        record(),
        fixes,
        finalText,
        error instanceof StageTimeoutError ? 'timeout' : 'insert-failed',
        describe(error, 'Could not insert the text'),
      )
      return
    }

    if (run.ended) return
    if (!injection.ok) {
      const code: DictationErrorCode =
        injection.reason === 'secure-input' ? 'secure-input' : 'insert-failed'
      this.#undelivered(
        run,
        record(),
        fixes,
        finalText,
        code,
        injection.error ?? 'Could not insert the text',
      )
      return
    }
    context.latency.mark('paste', 'completed')

    // -- persist -----------------------------------------------------------
    const saved = record()
    this.#persist(saved, fixes)

    this.#endRun(run, { landed: true })
    this.#show({
      kind: 'inserted',
      charCount: finalText.length,
      method: injection.method === 'accessibility' ? 'accessibility' : 'paste',
    })
    this.emit('completed', { ...saved, id: '' })
  }

  /**
   * Command mode's back half (PLAN §18.1). The transcript is an instruction;
   * the polishing model rewrites the *selection* per that instruction, and the
   * result replaces it through the normal injection path — a paste with a live
   * selection replaces it in every ordinary app, and the AX fallback writes
   * `kAXSelectedText` which does the same by definition.
   *
   * Failure discipline differs from dictation on purpose: there is no raw
   * fallback here. Inserting the spoken *instruction* over the user's selected
   * text would be destructive, so every failure path refuses and leaves the
   * selection alone.
   */
  async #finishCommand(
    run: Run,
    instruction: string,
    sttMs: number,
    durationMs: number,
  ): Promise<void> {
    const context = run.context
    const selection = context.selection
    if (!selection) {
      this.#failRun(run, 'unknown', 'The selection went away.')
      return
    }

    const polishEngine = this.#deps.polish()
    const status = polishEngine?.status()
    if (!polishEngine || !this.#canUsePolish(run, polishEngine)) {
      this.#failRun(
        run,
        'polish-failed',
        'Editing a selection needs a polishing model — pick one in the Hub.',
      )
      return
    }

    run.phase = 'polishing'
    this.#render()
    const polishModelId = context.settings.polishModelId ?? status?.modelId ?? null

    let edited: string
    let polishMs: number
    try {
      const prompt = buildCommandPrompt({
        instruction,
        selection,
        language: context.settings.language,
      })
      const abort = run.abort
      const maxTokens = maxCommandOutputTokens(selection)
      const result = await this.#withTimeout(
        this.#polishBudget(polishEngine, maxTokens),
        'polishing',
        this.#finalPolish(
          run,
          polishEngine,
          {
            systemPrompt: prompt.systemPrompt,
            examples: prompt.examples,
            userText: prompt.userText,
            maxTokens,
          },
          abort.signal,
        ),
        abort,
      )
      this.#polishRate.observe(result.metrics)
      polishMs = result.durationMs
      if (run.ended) return

      if (result.truncated) {
        this.#failRun(
          run,
          'polish-failed',
          'The edit came back incomplete — your selection is untouched. Try a shorter selection.',
        )
        return
      }
      const verdict = checkCommandOutput(result.text)
      if (!verdict.ok) {
        this.#failRun(
          run,
          'polish-failed',
          'The model returned nothing — your selection is untouched.',
        )
        return
      }
      edited = result.text.trim()
    } catch (error) {
      if (run.ended) return
      this.#failRun(
        run,
        error instanceof StageTimeoutError ? 'timeout' : 'polish-failed',
        describe(error, 'Could not edit the selection'),
      )
      return
    }
    if (run.ended) return

    // Never behind another take — command mode needs an empty queue at the
    // press — but a take pressed meanwhile may be; it waits on this one.
    if (run.waitFor) {
      await run.waitFor
      if (run.ended) return
    }

    // A selection in another app is not the one the instruction was about:
    // replacing it would edit text the user never pointed at.
    const switched = this.#switchedApp(context)
    if (switched !== null) {
      this.#failWithClipboard(
        run,
        edited,
        'insert-failed',
        `You switched to ${switched}, so the selection was left alone.`,
      )
      return
    }

    run.phase = 'inserting'
    this.#render()

    let injection: InjectionResult
    try {
      context.latency.mark('paste', 'started')
      injection = await this.#withTimeout(
        TIMEOUTS.insertMs,
        'inserting',
        Promise.resolve(this.#deps.injector.insert(edited)),
        run.abort,
      )
    } catch (error) {
      if (run.ended) return
      this.#failWithClipboard(
        run,
        edited,
        error instanceof StageTimeoutError ? 'timeout' : 'insert-failed',
        describe(error, 'Could not replace the selection'),
      )
      return
    }
    if (run.ended) return
    if (!injection.ok) {
      this.#failWithClipboard(
        run,
        edited,
        injection.reason === 'secure-input' ? 'secure-input' : 'insert-failed',
        injection.error ?? 'Could not replace the selection',
      )
      return
    }
    context.latency.mark('paste', 'completed')

    const record: Omit<DictationRecord, 'id'> = {
      ts: context.startedAt,
      rawText: instruction,
      polishedText: edited,
      appBundleId: context.frontmostBundleId,
      appName: context.frontmostAppName,
      appCategory: context.category,
      durationMs,
      sttModelId: context.sttModelId,
      polishModelId,
      timings: context.latency.timings(sttMs, polishMs),
    }
    try {
      // No fixes: command mode runs neither the dictionary nor snippets, and
      // its raw-vs-polished delta is instruction-vs-rewritten-selection, which
      // is not a measure of anything. Zero is the honest number.
      this.#deps.persist(record, { dictionaryFixes: 0, snippetExpansions: 0, wordsCleaned: 0 })
    } catch (error) {
      this.#log.error('could not persist the history row:', error)
    }

    this.#endRun(run, { landed: true })
    this.#show({
      kind: 'inserted',
      charCount: edited.length,
      method: injection.method === 'accessibility' ? 'accessibility' : 'paste',
    })
    this.emit('completed', { ...record, id: '' })
  }

  // -- helpers -------------------------------------------------------------

  #transcribe(
    context: UtteranceContext,
    pcm: Float32Array,
    signal: AbortSignal,
    preceding?: string,
  ): Promise<Transcript> {
    const observe = context.latency.observer('stt')
    observe('queued')
    const once = (): Promise<Transcript> =>
      context.sttEngine.transcribe(pcm, {
        language: context.settings.language,
        vocabulary: [...this.#deps.dictionary().map((entry) => entry.term), ...context.code.terms],
        ...(preceding ? { context: preceding } : {}),
        signal,
      })
    const run = async (): Promise<Transcript> => {
      signal.throwIfAborted()
      if (this.#deps.stt() !== context.sttEngine)
        throw new Error('The speech model changed during dictation')
      observe('started')
      let result: Transcript
      try {
        result = await once()
      } catch (error) {
        // An engine that crashed under the request restarts itself, but the
        // request is gone. Waiting for the restart and asking once more turns
        // a crash into a delay; before, it was a lost dictation.
        if (signal.aborted || !(await this.#awaitRestart(context.sttEngine, signal))) throw error
        this.#log.warn('speech engine restarted during the request; trying once more')
        result = await once()
      }
      observe('completed')
      return result
    }
    const work = this.#deps.runStt ? this.#deps.runStt(run, signal) : run()
    return work.catch((error: unknown) => {
      observe(signal.aborted ? 'cancelled' : 'failed')
      throw error
    })
  }

  /**
   * The accuracy pass: the whole recording through the offline model, beside
   * (not instead of) the stream's own tail. Not queued behind other STT work:
   * it runs in its own process, and the stream it replaces was not queued
   * either.
   */
  #transcribeOffline(
    context: UtteranceContext,
    engine: SttEngine,
    pcm: Float32Array,
    signal: AbortSignal,
  ): Promise<Transcript> {
    const observe = context.latency.observer('stt')
    observe('started')
    return engine
      .transcribe(pcm, {
        language: context.settings.language,
        vocabulary: [...this.#deps.dictionary().map((entry) => entry.term), ...context.code.terms],
        signal,
      })
      .then(
        (result) => {
          observe('completed')
          return result
        },
        (error: unknown) => {
          observe(signal.aborted ? 'cancelled' : 'failed')
          throw error
        },
      )
  }

  #polishRequest(context: UtteranceContext, text: string): PolishRequest | null {
    if (context.mode === 'command' && context.selection) {
      return {
        ...buildCommandPrompt({
          instruction: text,
          selection: context.selection,
          language: context.settings.language,
        }),
        maxTokens: maxCommandOutputTokens(context.selection),
      }
    }
    const level = context.settings.polishingLevel
    if (level === 'off') return null
    const lattice = this.#latticeFor(context.settings, level, text, context.code.terms)
    return {
      ...buildPolishPrompt({
        level,
        transcript: text,
        profile: this.#deps.styleFor(context.category),
        dictionary: this.#deps.dictionary(),
        extraSpellings: context.code.terms,
        language: context.settings.language,
      }),
      maxTokens: maxOutputTokens(text),
      ...(lattice ? { lattice } : {}),
    }
  }

  /**
   * The edit lattice for this utterance, when the setting asks for one.
   *
   * Clean only. Rewrite exists to tighten phrasing, which is the free
   * rephrasing the lattice rules out; it keeps free generation. An empty
   * transcript — the prompt-warming request — gets none: there is nothing to
   * constrain, and a grammar admitting only the empty string has no use.
   */
  #latticeFor(
    settings: OrchestratorSettings,
    level: PolishingLevel,
    text: string,
    extraSpellings: readonly string[],
  ): EditLattice | null {
    if (!settings.editLattice || level !== 'clean' || text.trim() === '') return null
    return buildEditLattice(text, {
      spellings: dictionaryTerms(this.#deps.dictionary(), 60, extraSpellings),
    })
  }

  #preparePolish(run: Run): void {
    const context = run.context
    run.prepareAbort?.abort()
    run.releasePolish?.()
    run.releasePolish = null
    run.preparedEngine = null
    const engine = this.#deps.polish()
    const request = this.#polishRequest(context, '')
    if (!engine?.prepare || !request || !canPolish(engine.status())) return
    run.preparedEngine = engine
    run.releasePolish = engine.hold?.() ?? null
    const abort = new AbortController()
    run.prepareAbort = abort
    const signal = AbortSignal.any([
      abort.signal,
      run.abort.signal,
      AbortSignal.timeout(TIMEOUTS.polishMs),
    ])
    void engine
      .prepare({ ...request, signal, onTiming: context.latency.observer('prepare') })
      .catch(() => {
        if (!signal.aborted) context.latency.mark('prepare', 'failed')
      })
  }

  #canUsePolish(run: Run, engine: PolishEngine): boolean {
    return (
      canPolish(engine.status()) ||
      (engine === run.preparedEngine && engine.status().state === 'loading')
    )
  }

  /**
   * The polish budget for this request on this engine (audit #33): scaled to
   * the output cap at the measured decode speed, plus a load allowance when
   * the model is not resident. The rate belongs to one model; a switch
   * starts over from the pessimistic default.
   */
  #polishBudget(engine: PolishEngine, maxTokens: number): number {
    const status = engine.status()
    if (status.modelId !== this.#polishRateModel) {
      this.#polishRate.reset()
      this.#polishRateModel = status.modelId
    }
    return polishBudgetMs({
      maxTokens,
      tokensPerSec: this.#polishRate.tokensPerSec,
      cold: isColdPolish(status),
    })
  }

  async #finalPolish(run: Run, engine: PolishEngine, request: PolishRequest, signal: AbortSignal) {
    const context = run.context
    const candidate = run.speculation.take(engine, request)
    if (candidate) {
      const result = await candidate
      signal.throwIfAborted()
      if (result) {
        context.latency.mark('polish', 'reused')
        return result
      }
    }
    signal.throwIfAborted()
    return engine.polish({ ...request, signal, onTiming: context.latency.observer('polish') })
  }

  #releaseWork(run: Run): void {
    run.prepareAbort?.abort()
    run.prepareAbort = null
    run.preparedEngine = null
    run.releasePolish?.()
    run.releasePolish = null
    run.speculation.cancel()
    if (run.incremental instanceof StreamingTranscriber) run.incremental.cancel()
    run.incremental = null
  }

  /**
   * Polish a transcript that was already dictated (PLAN §2.2.1).
   *
   * The one thing History could not do: a dictation inserted raw — because
   * polishing was off, or the model was still downloading, or the guard
   * rejected the output — was raw for ever, and the only way to get a clean
   * version was to say the whole thing again.
   *
   * Deliberately reuses the live pipeline's prompt, timeout and hallucination
   * guard rather than reimplementing a simpler version: a second polish path
   * that behaves differently from the first is a bug that only shows up in the
   * output, weeks later, as "sometimes it rewrites things".
   *
   * Throws rather than returning null on failure. This runs because the user
   * pressed a button, so silence is the wrong answer — unlike the live path,
   * where a polish failure must never cost them the transcript.
   */
  async repolish(rawText: string, category: AppCategory): Promise<string> {
    const engine = this.#deps.polish()
    if (!engine) throw new Error('No polishing model is selected.')

    // `canPolish`, not `state === 'ready'` — and this gate mattered more than
    // the others. Repolish exists to rescue a dictation that went in raw, and
    // an engine asleep after ten idle minutes is one of the ways they go in
    // raw, so the recovery path refused exactly when it was needed, saying the
    // engine was not running while the Hub said the model was loaded.
    const status = engine.status()
    if (!canPolish(status)) {
      throw new Error(status.detail || 'The polishing engine is not running.')
    }

    const settings = this.#deps.settings()
    const level = settings.polishingLevel === 'off' ? 'clean' : settings.polishingLevel

    const prompt = buildPolishPrompt({
      level,
      transcript: rawText,
      profile: this.#deps.styleFor(category),
      dictionary: this.#deps.dictionary(),
      extraSpellings: [],
      language: settings.language,
    })

    // Its own controller. The shared one belongs to whatever dictation is in
    // flight, and a repolish that timed out used to abort *that* — a History
    // click killing a live dictation mid-sentence.
    const abort = new AbortController()
    const maxTokens = maxOutputTokens(rawText)
    const lattice = this.#latticeFor(settings, level, rawText, [])
    const result = await this.#withTimeout(
      this.#polishBudget(engine, maxTokens),
      'polishing',
      engine.polish({
        systemPrompt: prompt.systemPrompt,
        examples: prompt.examples,
        userText: prompt.userText,
        maxTokens,
        signal: abort.signal,
        ...(lattice ? { lattice } : {}),
      }),
      abort,
    )
    this.#polishRate.observe(result.metrics)
    if (result.truncated) {
      throw new Error('The polished text came back incomplete, so the original was kept.')
    }

    const verdict = checkPolishOutput(rawText, result.text)
    if (!verdict.ok) {
      throw new Error(`The model rewrote that instead of tidying it (${verdict.reason}).`)
    }
    return result.text.trim()
  }

  /**
   * Finish a dictation that failed: transcribe its kept audio (or take its
   * kept text), polish it if the user polishes, and save it as an ordinary
   * history row. Returns the text, for the caller to put on the clipboard —
   * nothing is pasted, because the place the user spoke into is long gone.
   *
   * Runs outside the live pipeline with its own controller, through the same
   * STT queue (at interactive priority: the user is waiting on it), so a
   * dictation started meanwhile is neither blocked nor aborted by it.
   */
  async recover(item: {
    ts: number
    pcm: Float32Array | null
    text: string | null
    appBundleId: string | null
    appName: string | null
    appCategory: AppCategory
  }): Promise<{ text: string; record: Omit<DictationRecord, 'id'> }> {
    const settings = this.#deps.settings()
    const started = this.#deps.monotonicNow?.() ?? performance.now()
    let raw = item.text?.trim() ?? ''
    let sttModelId = settings.sttModelId ?? 'unknown'
    let durationMs = 0

    if (item.pcm && item.pcm.length > 0) {
      const engine = this.#deps.stt()
      if (!engine) throw new Error('No speech-to-text model is ready. Pick one in the Hub.')
      const status = engine.status()
      if (status.state !== 'ready') {
        throw new Error(status.detail || 'The speech-to-text engine is not ready.')
      }
      sttModelId = settings.sttModelId ?? status.modelId ?? 'unknown'
      durationMs = Math.round((item.pcm.length * 1000) / AUDIO.sampleRate)

      const abort = new AbortController()
      const signal = abort.signal
      const vocabulary = this.#deps.dictionary().map((entry) => entry.term)
      const run = (pcm: Float32Array, requestSignal: AbortSignal, preceding: string) => {
        const work = async (): Promise<Transcript> => {
          requestSignal.throwIfAborted()
          return engine.transcribe(pcm, {
            language: settings.language,
            vocabulary,
            ...(preceding ? { context: preceding } : {}),
            signal: requestSignal,
          })
        }
        return this.#deps.runStt ? this.#deps.runStt(work, requestSignal) : work()
      }
      // Nothing was decoded while "listening", so `finish` takes the
      // whole-utterance path — chunked for engines that cannot take it whole.
      const transcriber = new IncrementalTranscriber({
        buffer: new UtteranceBuffer(),
        signal,
        transcribe: run,
        windowMs: 0,
        ...(engine.id === 'whisper-cpp' ? {} : { maxDecodeMs: 25_000 }),
        onSpeech: () => {},
        onPartial: () => {},
      })
      const budget = TIMEOUTS.sttMs + (durationMs / 1000) * TIMEOUTS.sttPerAudioSecondMs
      const transcript = await this.#withTimeout(
        budget,
        'transcribing',
        transcriber.finish(item.pcm),
        abort,
      )
      // A fresh decode beats a partial one; but if the audio now yields
      // nothing, what was recognised before the failure is still the words.
      raw = transcript.text.trim() || raw
    }

    const replaced = this.#deps.applyDictionary(raw)
    raw = replaced.text.trim()
    if (raw.length === 0) throw new Error('No speech was found in that recording.')
    const sttMs = (this.#deps.monotonicNow?.() ?? performance.now()) - started

    let polishedText: string | null = null
    let polishModelId: string | null = null
    let polishMs = 0
    if (settings.polishingLevel !== 'off' && !shouldSkipPolish(raw, settings.polishingLevel)) {
      const polishStarted = this.#deps.monotonicNow?.() ?? performance.now()
      try {
        polishedText = await this.repolish(raw, item.appCategory)
        polishModelId = settings.polishModelId ?? this.#deps.polish()?.status().modelId ?? null
      } catch (error) {
        // The words matter more than the tidying: keep them raw, as a live
        // dictation does when polishing fails.
        this.#log.warn('could not polish a recovered dictation:', error)
      }
      polishMs = (this.#deps.monotonicNow?.() ?? performance.now()) - polishStarted
    }

    const record: Omit<DictationRecord, 'id'> = {
      ts: item.ts,
      rawText: raw,
      polishedText,
      appBundleId: item.appBundleId,
      appName: item.appName,
      appCategory: item.appCategory,
      durationMs,
      sttModelId,
      polishModelId,
      timings: { sttMs, polishMs, totalMs: sttMs + polishMs },
    }
    this.#persist(record, {
      dictionaryFixes: replaced.replacements,
      snippetExpansions: 0,
      wordsCleaned: wordsRemovedByPolish(raw, polishedText),
    })
    return { text: polishedText ?? raw, record }
  }

  /**
   * Race a stage against its timeout, aborting `abort` when it fires, so the
   * engine's in-flight request is cancelled rather than left to finish into a
   * void. Every caller
   * passes the controller of the work it is timing: a take's own, or a
   * repolish's or recovery's, so one timing out never aborts another.
   */
  async #withTimeout<T>(
    ms: number,
    stage: string,
    work: Promise<T>,
    abort: AbortController,
  ): Promise<T> {
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        abort.abort()
        reject(new StageTimeoutError(stage, Math.round(ms)))
        // A stage that timed out may have left its engine hung, or busy with
        // work nobody is waiting for; let the engine decide whether to restart.
        const engine =
          stage === 'transcribing'
            ? this.#deps.stt()
            : stage === 'polishing'
              ? this.#deps.polish()
              : null
        void engine?.checkHealth?.('timeout').catch((error: unknown) => {
          this.#log.warn(`health check after a ${stage} timeout failed:`, error)
        })
      }, ms)
      timer.unref?.()
    })

    try {
      return await Promise.race([work, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Watchdog for the listening phase, which has no promise to race. */
  #armStage(run: Run, ms: number, stage: string): void {
    this.#clearStage(run)
    // The timer belongs to its run: a late fire after that run ended must not
    // finish or fail whichever take came next.
    run.stageTimer = setTimeout(() => {
      if (run.ended) return
      this.#log.warn(`${stage} exceeded ${ms} ms; finalising`)
      if (run.phase === 'listening') void this.#finish(run)
      else this.#failRun(run, 'timeout', 'That took too long — try again')
    }, ms)
    run.stageTimer.unref?.()
  }

  #clearStage(run: Run): void {
    if (run.stageTimer) clearTimeout(run.stageTimer)
    run.stageTimer = null
  }

  // -- what the pill shows ---------------------------------------------------

  /**
   * The event the pill should show for the takes in flight, or `null` when
   * there are none. The take being recorded always owns the pill; with none,
   * it is the take that pastes next. The rest are a count beside it, and a
   * held failure a mark on it.
   */
  #view(): DictationEvent | null {
    const pending = this.#queue.length
    const marks = (queued: number): { queued?: number; queueFailed?: true } => ({
      ...(queued > 0 ? { queued } : {}),
      ...(this.#held ? { queueFailed: true as const } : {}),
    })
    const capture = this.#capture
    if (capture) {
      return {
        state: 'listening',
        handsFree: capture.handsFree,
        level: 0,
        command: capture.context.mode === 'command',
        ...marks(pending),
      }
    }
    const head = this.#queue[0]
    if (!head) return null
    if (head.phase === 'inserting') return { state: 'inserting', ...marks(pending - 1) }
    return {
      state: 'processing',
      stage: head.phase === 'polishing' ? 'polishing' : 'transcribing',
      command: head.context.mode === 'command',
      ...marks(pending - 1),
    }
  }

  /** Bring the machine up to date with {@link #view}, if it is not already. */
  #render(): void {
    const next = this.#view()
    if (!next || sameEvent(this.#deps.machine.getState(), next)) return
    this.#deps.machine.dispatch(next)
  }

  /**
   * A take has just ended — `inserted`, failed, or let go quietly. While
   * others are still in flight the pill moves on to them, and a failure is
   * held for later; once none are, the last word is the ✓ — or, if anything
   * failed along the way, the latest failure in its place.
   */
  #show(
    outcome:
      | { kind: 'inserted'; charCount: number; method: 'paste' | 'accessibility' }
      | { kind: 'error'; code: DictationErrorCode; message: string }
      | { kind: 'quiet' },
  ): void {
    if (outcome.kind === 'error') this.#held = { code: outcome.code, message: outcome.message }
    if (this.#capture || this.#queue.length > 0) {
      this.#render()
      return
    }
    const held = this.#held
    this.#held = null
    if (held) this.#deps.machine.fail(held.code, held.message)
    else if (outcome.kind === 'inserted')
      this.#deps.machine.finishInserted(outcome.charCount, outcome.method)
    else this.#deps.machine.reset()
  }

  // -- ending a take ---------------------------------------------------------

  /**
   * Nothing was said.
   *
   * Normally worth reporting — a hold that produced no text should say so
   * rather than look like the app ignored the key. But the first tap of a
   * double-tap is *always* an empty utterance, and reporting it flashes
   * "Didn't catch that" a fraction of a second before hands-free latches. The
   * user did nothing wrong and there is nothing to fix, so the pill just closes.
   */
  #noSpeech(run: Run, quiet: boolean): void {
    if (!quiet) {
      this.#failRun(run, 'no-speech', 'Didn’t catch that')
      return
    }
    this.#log.debug('no speech, but the press could be half a double-tap — closing quietly')
    this.#endRun(run)
    this.#show({ kind: 'quiet' })
  }

  /**
   * Release everything a take holds, and let the takes behind it go on.
   *
   * Every end comes through here — landed, failed, cancelled, heard nothing —
   * so none of them can forget to settle its turn: a take that never settled
   * would hold every later paste back for good. The journal's spool goes with
   * it; only a process that died mid-dictation leaves one behind.
   */
  #endRun(run: Run, options: { landed?: boolean } = {}): void {
    if (run.ended) return
    run.ended = true
    if (!options.landed) run.abort.abort()
    this.#releaseWork(run)
    this.#clearStage(run)
    run.buffer.clear()
    try {
      run.context.journal?.discard()
    } catch {
      /* the journal must never be the failure */
    }
    const index = this.#queue.indexOf(run)
    if (index >= 0) this.#queue.splice(index, 1)
    if (this.#capture === run) {
      this.#capture = null
      this.#deps.audio.stop()
      // If the user is still holding Space from Ctrl+Space, do not keep
      // swallowing Space key-ups (that sticks the key in other apps).
      this.#releaseLatch()
    }
    run.settle()
  }

  #releaseLatch(): void {
    try {
      this.#deps.releaseHotkeyLatch?.()
    } catch {
      /* ignore */
    }
  }

  #recordFailure(stage: Phase, engine: string | null, code: DictationErrorCode, message: string) {
    this.#log.warn(`failed: ${code} — ${message}`)
    try {
      this.#deps.recordFailure?.({ ts: Date.now(), stage, code, engine, detail: message })
    } catch {
      /* the failure log must never be the second failure */
    }
  }

  /**
   * The single exit for every failure path of a take.
   *
   * Ends the take and says so — now, or once the other takes in flight have
   * settled. If you are adding a `catch` to this file and it does not end
   * here, the state machine has a dead end.
   */
  #failRun(run: Run, code: DictationErrorCode, message: string): void {
    const engine =
      run.phase === 'polishing'
        ? (this.#deps.polish()?.id ?? null)
        : (run.context.sttEngine.id ?? null)
    this.#recordFailure(run.phase, engine, code, message)
    this.#endRun(run)
    this.#show({ kind: 'error', code, message })
  }

  /** A press refused before it became a take: nothing to end, only to say. */
  #refuse(code: DictationErrorCode, message: string): void {
    this.#recordFailure('idle', this.#deps.stt()?.id ?? null, code, message)
    this.#releaseLatch()
    this.#deps.audio.stop()
    this.#show({ kind: 'error', code, message })
  }

  #openJournal(context: UtteranceContext): JournalEntry | null {
    try {
      return (
        this.#deps.journal?.open({
          ts: context.startedAt,
          appBundleId: context.frontmostBundleId,
          appName: context.frontmostAppName,
          appCategory: context.category,
          sttModelId: context.sttModelId,
        }) ?? null
      )
    } catch {
      return null
    }
  }

  // -- keeping the user's words when something fails ------------------------

  /**
   * Fail, but keep the utterance's audio and any text first. Every failure
   * after the user has spoken should come through here rather than
   * `#failRun`: the buffer is cleared on the way out, and this is the last
   * moment the words exist.
   */
  #failKeeping(run: Run, code: DictationErrorCode, message: string): void {
    const kept = this.#rescue(run.context, run.context.pcm, code, message)
    this.#failRun(
      run,
      code,
      kept ? `${message} Your recording is saved — open History to transcribe it again.` : message,
    )
  }

  /**
   * The text is ready but could not be delivered where the user was typing.
   * It is still theirs: saved to history like any other dictation, and left
   * on the clipboard so one keystroke puts it where they want it.
   */
  #undelivered(
    run: Run,
    record: Omit<DictationRecord, 'id'>,
    fixes: InsightsFixes,
    text: string,
    code: DictationErrorCode,
    message: string,
  ): void {
    this.#persist(record, fixes)
    this.#failWithClipboard(run, text, code, message)
  }

  #failWithClipboard(run: Run, text: string, code: DictationErrorCode, message: string): void {
    let copied = false
    try {
      copied = this.#deps.injector.keepOnClipboard?.(text) ?? false
    } catch (error) {
      this.#log.warn('could not leave the text on the clipboard:', error)
    }
    this.#failRun(
      run,
      code,
      copied ? `${message} It’s on your clipboard — press ${PASTE_KEYS}.` : message,
    )
  }

  #persist(record: Omit<DictationRecord, 'id'>, fixes: InsightsFixes): void {
    try {
      this.#deps.persist(record, fixes)
    } catch (error) {
      // A history write must never cost the user their insertion.
      this.#log.error('could not persist the history row:', error)
    }
  }

  /**
   * What a cancel keeps. A short take discarded with Esc is let go — that is
   * what Esc is for. A long one is kept, because one reflexive Esc used to
   * throw away minutes of hands-free speech; and anything already past
   * listening (a quit or pause mid-pipeline) was never the user's choice.
   */
  #rescueOnCancel(run: Run): void {
    const context = run.context
    if (run.phase === 'listening') {
      const samples = run.buffer.sampleCount
      if ((samples * 1000) / AUDIO.sampleRate < RESCUE_ON_CANCEL_MS) return
      this.#rescue(
        context,
        run.buffer.snapshot(0, samples),
        'cancelled',
        'Discarded before it finished.',
      )
      return
    }
    this.#rescue(context, context.pcm, 'cancelled', 'Stopped before it was pasted.')
  }

  #rescue(
    context: UtteranceContext,
    pcm: Float32Array | null,
    reason: DictationErrorCode,
    message: string,
  ): boolean {
    if (!this.#deps.rescue) return false
    if (!pcm && !context.text) return false
    try {
      this.#deps.rescue({
        ts: context.startedAt,
        reason,
        message,
        text: context.text,
        pcm,
        appBundleId: context.frontmostBundleId,
        appName: context.frontmostAppName,
        appCategory: context.category,
        sttModelId: context.sttModelId,
      })
      return true
    } catch (error) {
      this.#log.error('could not keep the failed dictation:', error)
      return false
    }
  }

  /**
   * The name of the app now in front, when it is not the one the user was
   * speaking into; `null` when it is the same, or either side is unknown —
   * an unknown is not evidence of a switch, and refusing on it would refuse
   * every paste on platforms that cannot read the frontmost app.
   */
  #switchedApp(context: UtteranceContext): string | null {
    if (!context.frontmostBundleId) return null
    let now: { bundleId: string; name: string } | null
    try {
      now = this.#deps.frontmostApp()
    } catch {
      return null
    }
    if (!now?.bundleId || now.bundleId === context.frontmostBundleId) return null
    return now.name || 'another app'
  }

  /**
   * After a failed request: wait for an engine that is restarting to be ready
   * again. True only when it went away and came back — an engine that is
   * still `ready` failed for some other reason, and asking again would just
   * repeat it.
   */
  async #awaitRestart(engine: SttEngine, signal: AbortSignal): Promise<boolean> {
    const first = engine.status().state
    if (first === 'ready' || first === 'unavailable' || first === 'error') return false
    const deadline = Date.now() + TIMEOUTS.sttRestartWaitMs
    while (Date.now() < deadline) {
      if (signal.aborted) return false
      await new Promise((resolve) => setTimeout(resolve, 200))
      const state = engine.status().state
      if (state === 'ready') return true
      if (state === 'unavailable' || state === 'error') return false
    }
    return false
  }
}

interface UtteranceContext {
  startedAt: number
  latency: DictationLatency
  sttEngine: SttEngine
  frontmostBundleId: string | null
  /** The app's display name at hotkey-down; `null` when it could not be read. */
  frontmostAppName: string | null
  category: AppCategory
  settings: OrchestratorSettings
  sttModelId: string
  /** `command` when text was selected at hotkey-down (PLAN §18.1). */
  mode: 'dictate' | 'command'
  selection: string | null
  /** Text before the cursor at hotkey-down; `null` when it could not be read. */
  textBefore: string | null
  /**
   * Identifiers and filenames from the open editor (PLAN §18.3), read once at
   * hotkey-down for the same reason as everything else here: by the time text
   * is ready the user may have switched files.
   */
  code: { terms: readonly string[]; files: readonly string[] }
  /** The utterance's audio, once released. Kept so a failure can rescue it. */
  pcm: Float32Array | null
  /** This dictation's write-ahead spool, or null when journaling is off or failed. */
  journal: JournalEntry | null
  /** The best text so far: raw after STT, final once it is ready to insert. */
  text: string | null
}

/**
 * One take: everything that belongs to a single press, from the mic opening to
 * the paste. Takes overlap — one recording while earlier ones transcribe,
 * polish and wait their turn — so nothing here may live on the orchestrator.
 */
interface Run {
  readonly id: number
  readonly context: UtteranceContext
  /** Aborts this take's engine requests, and only this take's. */
  readonly abort: AbortController
  readonly buffer: UtteranceBuffer
  readonly silence: SilenceTracker
  phase: Exclude<Phase, 'idle'>
  handsFree: boolean
  /** Guards against a second `finish()` from a racing hotkey-up + auto-finalise. */
  finishing: boolean
  /**
   * Set once the take has ended, any way at all. `#finish` re-checks it after
   * every `await`: a take cancelled or timed out meanwhile must not go on.
   */
  ended: boolean
  incremental: IncrementalTranscriber | StreamingTranscriber | null
  stageTimer: NodeJS.Timeout | null
  readonly speculation: SpeculativePolisher
  prepareAbort: AbortController | null
  preparedEngine: PolishEngine | null
  releasePolish: (() => void) | null
  /**
   * The turn of the take pressed just before this one, when that was still in
   * flight at the press; `null` when nothing was. This take pastes only once
   * it resolves.
   */
  readonly waitFor: Promise<void> | null
  /** Resolves once this take and every take pressed before it have settled. */
  readonly turn: Promise<void>
  /** Marks this take settled. Called exactly once, by `#endRun`. */
  readonly settle: () => void
}

/**
 * How many takes may be past listening at once before a press is refused.
 * Past this the takes are not keeping up with the speaker, and a fourth would
 * only queue behind whatever has stalled.
 */
const MAX_PENDING_TAKES = 3

/** Whether two events would draw the same pill — keys in any order. */
function sameEvent(a: DictationEvent, b: DictationEvent): boolean {
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  for (const key of keys) if (left[key] !== right[key]) return false
  return true
}

/**
 * Below this, a listening session discarded with Esc is let go: it is far more
 * often a false start than a take the user would want back. Above it, the
 * audio is kept as a rescue, because one reflexive Esc used to discard up to
 * five minutes of hands-free speech.
 */
const RESCUE_ON_CANCEL_MS = 10_000

/**
 * An STT result with no words for at least this much speech is kept, audio and
 * all: it is likelier a quiet speaker or a struggling engine than nothing said.
 */
const RESCUE_EMPTY_TRANSCRIPT_MS = 3_000

const PASTE_KEYS = process.platform === 'darwin' ? '⌘V' : 'Ctrl+V'

export class StageTimeoutError extends Error {
  override readonly name = 'StageTimeoutError'
  readonly stage: string
  constructor(stage: string, ms: number) {
    super(`${stage} timed out after ${ms} ms`)
    this.stage = stage
  }
}

function describe(error: unknown, fallback: string): string {
  if (error instanceof StageTimeoutError) return 'That took too long — try again'
  if (error instanceof Error && error.message) return error.message
  return fallback
}
