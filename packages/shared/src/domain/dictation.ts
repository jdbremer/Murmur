import { z } from 'zod'

/**
 * The dictation loop's domain types (PLAN §3.2) and the history row it persists
 * (PLAN §9 `dictations`).
 */

/** Tone bucket derived from the frontmost app's bundle id (PLAN §2.2 "Style"). */
export const AppCategorySchema = z.enum(['personal', 'work', 'email', 'other'])
export type AppCategory = z.infer<typeof AppCategorySchema>

export const InferenceMetricsSchema = z.object({
  cachedTokens: z.number().nonnegative().optional(),
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  promptMs: z.number().nonnegative().optional(),
  generationMs: z.number().nonnegative().optional(),
})
export type InferenceMetrics = z.infer<typeof InferenceMetricsSchema>

export const LatencyEventSchema = z.object({
  stage: z.enum(['capture', 'stt', 'prepare', 'speculative', 'polish', 'paste']),
  event: z.enum([
    'requested',
    'ready',
    'firstFrame',
    'lastFrame',
    'release',
    'queued',
    'started',
    'firstToken',
    'completed',
    'failed',
    'cancelled',
    'reused',
  ]),
  /** Monotonic milliseconds relative to dictation begin; never an epoch. */
  atMs: z.number().nonnegative(),
  /** Correlates overlapping requests without recording audio or text. */
  request: z.number().int().nonnegative().optional(),
  metrics: InferenceMetricsSchema.optional(),
})
export type LatencyEvent = z.infer<typeof LatencyEventSchema>

export const DictationTimingsSchema = z.object({
  sttMs: z.number().nonnegative(),
  /** 0 when polishing was skipped or disabled. */
  polishMs: z.number().nonnegative(),
  /** Dictation begin → paste posted. Includes speaking time, also in legacy rows. */
  totalMs: z.number().nonnegative(),
  /** Absent in legacy history. Posting paste does not acknowledge target rendering. */
  releaseToPasteMs: z.number().nonnegative().optional(),
  events: z.array(LatencyEventSchema).max(512).optional(),
})
export type DictationTimings = z.infer<typeof DictationTimingsSchema>

export const DictationRecordSchema = z.object({
  id: z.string().min(1),
  /** Epoch milliseconds. */
  ts: z.number().int().nonnegative(),
  rawText: z.string(),
  /** `null` when polishing level is `off` or the hallucination guard fired. */
  polishedText: z.string().nullable(),
  appBundleId: z.string().min(1).nullable(),
  /**
   * The app's display name at hotkey-down ("Slack", not
   * "com.tinyspeck.slackmacgap"). Nullable and defaulted because every row
   * written before schema v5 has none, and because a bundle id with no running
   * app behind it has no name to look up afterwards.
   */
  appName: z.string().min(1).nullable().default(null),
  appCategory: AppCategorySchema,
  durationMs: z.number().int().nonnegative(),
  sttModelId: z.string().min(1),
  polishModelId: z.string().min(1).nullable(),
  timings: DictationTimingsSchema,
})
export type DictationRecord = z.infer<typeof DictationRecordSchema>

// ---------------------------------------------------------------------------
// State machine + events
// ---------------------------------------------------------------------------

/**
 * States of the main-process `DictationStateMachine`.
 *
 * `inserted` and `error` are *events*, not resting states: both settle back to
 * `idle`. See {@link DictationEventSchema}.
 */
export const DictationStateSchema = z.enum(['idle', 'listening', 'processing', 'inserting'])
export type DictationState = z.infer<typeof DictationStateSchema>

/** Failure modes the Bar renders as a short message (PLAN §2.1 "Error"). */
export const DictationErrorCodeSchema = z.enum([
  'no-speech',
  'mic-unavailable',
  'secure-input',
  'stt-failed',
  'polish-failed',
  'insert-failed',
  'timeout',
  'cancelled',
  'unknown',
])
export type DictationErrorCode = z.infer<typeof DictationErrorCodeSchema>

/**
 * A dictation that did not make it into the user's app, kept so its words are
 * not lost: the audio, and whatever text had been recognised by then.
 *
 * Every failure after the user has spoken ends here rather than in a cleared
 * buffer — a timeout on a long dictation, an engine that crashed mid-request,
 * a quit mid-pipeline, a long hands-free take discarded with one Esc. The Hub
 * lists them with "Transcribe again", "Copy" and "Discard".
 */
export const RescuedDictationSchema = z.object({
  id: z.string(),
  ts: z.number().int(),
  reason: DictationErrorCodeSchema,
  /** What the user was told when it failed. */
  message: z.string(),
  /** Recognised before the failure; may be the whole thing or only its start. */
  text: z.string().nullable(),
  /** Audio is kept on disk; false when only text survived. */
  hasAudio: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  appName: z.string().nullable(),
  appCategory: AppCategorySchema,
})
export type RescuedDictation = z.infer<typeof RescuedDictationSchema>

/** What "Transcribe again" produced: saved to history, and copied for pasting. */
export const RescueRecoveredSchema = z.object({
  text: z.string(),
  copied: z.boolean(),
})
export type RescueRecovered = z.infer<typeof RescueRecoveredSchema>

/**
 * What the *pill* says for each failure — two or three words, never a sentence.
 *
 * The pill is a glance surface a few hundred pixels wide, and the `message` on
 * the event is not safe to put in it: some failures carry a whole instruction
 * ("No speech-to-text model is ready. Pick one in the Hub.") and others carry
 * whatever an engine or a sidecar put in `error.message`, which has no length
 * bound at all. Rendering that meant the pill grew until it hit its cap and
 * then truncated — reliably eliding the actionable half, since the instruction
 * is always at the end.
 *
 * So the pill renders this label, keyed off the code and therefore bounded by
 * construction, and the full `message` goes to the Hub toast, which has room
 * for a sentence and a follow-up hint. Screen readers still get the message:
 * the pill's aria-label is the long form (see `describeBar`).
 */
export const DICTATION_ERROR_LABEL: Record<DictationErrorCode, string> = {
  'no-speech': 'Didn’t catch that',
  'mic-unavailable': 'No microphone',
  'secure-input': 'Secure field',
  'stt-failed': 'No speech model',
  'polish-failed': 'Polishing failed',
  'insert-failed': 'Could not type',
  timeout: 'Took too long',
  cancelled: 'Cancelled',
  unknown: 'Something broke',
}

/**
 * What main broadcasts to the Bar (and Hub) on every state change.
 *
 * `listening` carries the current normalised mic amplitude so a Bar that
 * subscribes mid-utterance renders immediately; the high-rate updates in
 * between arrive on the dedicated `audio.level` event instead.
 */
/**
 * Takes in flight besides the one on the pill (orchestrator.ts). A press while
 * an earlier take is still on its way starts a new take rather than being
 * refused; the pill shows the take being recorded — or, once nothing records,
 * the take that pastes next — and these mark the rest. Both are left out, not
 * zero, when there is nothing to mark, so a lone dictation's events are
 * exactly what they always were.
 */
const QueueMarks = {
  /** Further takes not yet pasted: earlier ones while listening, later ones after. */
  queued: z.number().int().positive().optional(),
  /** A take failed while others were in flight; its error shows once all have settled. */
  queueFailed: z.literal(true).optional(),
}

export const DictationEventSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('idle') }),
  z.object({
    state: z.literal('listening'),
    /** True while the latched, double-tap hands-free mode is active. */
    handsFree: z.boolean().default(false),
    /** Normalised 0..1 mic amplitude. */
    level: z.number().min(0).max(1).default(0),
    /** True when this utterance is editing a selection (PLAN §18.1). */
    command: z.boolean().default(false),
    ...QueueMarks,
  }),
  z.object({
    state: z.literal('processing'),
    stage: z.enum(['transcribing', 'polishing']).default('transcribing'),
    /** True when this utterance is editing a selection (PLAN §18.1). */
    command: z.boolean().default(false),
    ...QueueMarks,
  }),
  z.object({ state: z.literal('inserting'), ...QueueMarks }),
  z.object({
    state: z.literal('inserted'),
    charCount: z.number().int().nonnegative(),
    /** Clipboard-paste is the fast path; AX insertion is the fallback (PLAN §3.2.5). */
    method: z.enum(['paste', 'accessibility']),
  }),
  z.object({
    state: z.literal('error'),
    code: DictationErrorCodeSchema,
    message: z.string().min(1),
  }),
])
export type DictationEvent = z.infer<typeof DictationEventSchema>

/** High-rate mic amplitude pushed to the Bar for the waveform (PLAN §2.1). */
export const AudioLevelEventSchema = z.object({
  level: z.number().min(0).max(1),
  /** Optional short-window peak, for the taller "peak" ticks. */
  peak: z.number().min(0).max(1).nullable().default(null),
})
export type AudioLevelEvent = z.infer<typeof AudioLevelEventSchema>

/**
 * One chunk of captured audio, hidden-capture-renderer → main (PLAN §5).
 * Always 16 kHz mono Float32; the buffer is the raw `Float32Array` bytes.
 */
export const AudioFrameSchema = z.object({
  pcm: z.custom<ArrayBuffer>(
    (value) =>
      value instanceof ArrayBuffer ||
      Object.prototype.toString.call(value) === '[object ArrayBuffer]',
    { error: 'Expected an ArrayBuffer of Float32 PCM samples' },
  ),
  /** Number of Float32 samples in `pcm` (i.e. `pcm.byteLength / 4`). */
  sampleCount: z.number().int().positive(),
  sampleRate: z.literal(16_000).default(16_000),
  /** Capture timestamp in epoch milliseconds. */
  ts: z.number().nonnegative(),
})
export type AudioFrame = z.infer<typeof AudioFrameSchema>

/**
 * How long the momentary `inserted` / `error` events stay on screen
 * (PLAN §2.1: "quick ✓ pulse", "auto-dismiss ~2.5 s").
 *
 * Shared because two processes honour the same hold: the Bar renderer keeps
 * drawing the momentary visual for this long, and main keeps the Bar *window*
 * alive for the same span before retiring it — the machine settles to idle
 * silently when it emits a momentary event, so no idle event will do it.
 */
export const MOMENTARY_HOLD_MS = Object.freeze({
  inserted: 900,
  error: 2_500,
  /**
   * A dictation that showed live captions settles its words into the inserted
   * text before the ✓, which then gets its full `inserted` hold.
   */
  captionSettle: 1_100,
})

/**
 * One selectable microphone, as the hidden capture renderer sees it.
 *
 * Enumerated in that renderer rather than in the Hub because `getUserMedia`
 * lives there: device *labels* are only exposed to a context that holds (or has
 * held) microphone permission, so any other window would render a list of
 * anonymous ids. Main caches the last list and serves it to the pickers.
 */
export const AudioDeviceSchema = z.object({
  /** `MediaDeviceInfo.deviceId`. */
  deviceId: z.string().min(1),
  /** Empty until microphone permission has been granted at least once. */
  label: z.string().default(''),
  /** True for the entry macOS reports as the system default input. */
  isDefault: z.boolean().default(false),
})
export type AudioDevice = z.infer<typeof AudioDeviceSchema>

export const AudioDeviceListSchema = z.object({
  devices: z.array(AudioDeviceSchema).default([]),
})
export type AudioDeviceList = z.infer<typeof AudioDeviceListSchema>

/** Lifecycle reports from the hidden capture renderer. */
export const AudioCaptureStatusSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('idle') }),
  z.object({
    status: z.literal('ready'),
    deviceId: z.string().nullable(),
    sampleRate: z.number(),
    /** The chosen mic was missing, so the system default is in use instead. */
    fallbackFrom: z.string().nullable().optional(),
  }),
  z.object({ status: z.literal('error'), message: z.string().min(1) }),
])
export type AudioCaptureStatus = z.infer<typeof AudioCaptureStatusSchema>

/**
 * Main → hidden capture renderer. The orchestrator decides when the mic is
 * open; the renderer never starts on its own.
 *
 *  - `warm`    — open the stream and start sending frames. Removes the
 *                cold-start delay before the first utterance, and fills main's
 *                rolling pre-roll ring (PLAN §5).
 *  - `start`   — begin an utterance; frames now accumulate instead.
 *  - `stop`    — stop sending frames; the stream stays open and warm.
 *  - `release` — close the stream entirely (idle timeout, mic changed).
 *
 * `warm` and `start` differ only in what **main** does with the frames, not in
 * whether they arrive. That is deliberate: `PreRollBuffer` is a rolling 300 ms
 * ring fed by frames received while idle, so a `warm` that withheld them would
 * leave it permanently empty and clip the first syllable of every utterance —
 * precisely what pre-roll exists to prevent.
 */
export const AudioCommandSchema = z.object({
  /**
   * `systemStart` / `systemStop` drive Windows loopback capture for meetings
   * (PLAN §18.2) — a second, independent stream in the same hidden window.
   * macOS captures system audio through a helper process instead and never
   * sends these.
   */
  action: z.enum(['warm', 'start', 'stop', 'release', 'flush', 'systemStart', 'systemStop']),
  requestId: z.number().int().nonnegative().optional(),
  /** `MediaDeviceInfo.deviceId`; `null` = system default input. */
  deviceId: z.string().min(1).nullable().default(null),
})
export type AudioCommand = z.infer<typeof AudioCommandSchema>

/** Aggregate numbers for the Hub's Home header (PLAN §2.2.1). */
export const HistoryStatsSchema = z.object({
  totalWords: z.number().int().nonnegative(),
  avgWpm: z.number().nonnegative(),
  streakDays: z.number().int().nonnegative(),
})
export type HistoryStats = z.infer<typeof HistoryStatsSchema>
