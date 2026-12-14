/**
 * Messages between the main process and the STT utility process (PLAN §3.1).
 *
 * Kept in its own file so both sides import the same definitions and a change
 * to one end is a type error at the other. Deliberately tiny — the utility
 * process exists to isolate ONNX Runtime crashes, not to become a second
 * application.
 *
 * Audio crosses as a transferred `ArrayBuffer` (structured clone), so a
 * five-minute utterance is not serialised to JSON. Nothing else on this channel
 * carries user content: `transcribed` returns text, which is the *point*, and
 * the request/response ids are numbers.
 */

export interface OnnxLoadRequest {
  type: 'load'
  id: number
  modelId: string
  family: OnnxFamily
  directory: string
  files: readonly string[]
}

export interface OnnxTranscribeRequest {
  type: 'transcribe'
  id: number
  /** 16 kHz mono Float32 samples. */
  pcm: ArrayBuffer
  sampleCount: number
}

export interface OnnxUnloadRequest {
  type: 'unload'
  id: number
}

/**
 * Open a streaming session (a `cache-aware-rnnt` model only). Replaces any
 * session still open: there is one dictation at a time.
 *
 * `lookahead` is the right context in encoder frames, which sets the chunk:
 * `(lookahead + 1) × 80 ms` of audio per encoder call.
 */
export interface OnnxStreamStartRequest {
  type: 'stream-start'
  id: number
  streamId: number
  lookahead: number
}

/**
 * Audio for the open session. Fire-and-forget: no reply, so a dictation's
 * frames never wait on a round trip. Text comes back as `partial` messages
 * whenever it grows; a failure comes back on the `stream-finish` that follows.
 */
export interface OnnxStreamPushRequest {
  type: 'stream-push'
  /** Unused, present so every request carries one. */
  id: number
  streamId: number
  pcm: ArrayBuffer
  sampleCount: number
}

/** End of audio: answered with `transcribed`, the whole utterance's text. */
export interface OnnxStreamFinishRequest {
  type: 'stream-finish'
  id: number
  streamId: number
}

/** Drop the session without decoding the rest. No reply. */
export interface OnnxStreamCancelRequest {
  type: 'stream-cancel'
  id: number
  streamId: number
}

export type OnnxRequest =
  | OnnxLoadRequest
  | OnnxTranscribeRequest
  | OnnxUnloadRequest
  | OnnxStreamStartRequest
  | OnnxStreamPushRequest
  | OnnxStreamFinishRequest
  | OnnxStreamCancelRequest

export interface OnnxReadyMessage {
  type: 'ready'
  /** False when `onnxruntime-node` could not be required. */
  runtimeAvailable: boolean
  detail: string
}

export interface OnnxOkMessage {
  type: 'ok'
  id: number
  /** On `load`: whether the model can stream (see `stream-start`). */
  streaming?: boolean
}

/**
 * The open session's text so far. Only sent when it grew, and only ever by
 * appending: a transducer does not revise a token once it has emitted it.
 */
export interface OnnxPartialMessage {
  type: 'partial'
  streamId: number
  text: string
}

export interface OnnxTranscribedMessage {
  type: 'transcribed'
  id: number
  text: string
  avgLogProb: number | null
  durationMs: number
}

export interface OnnxErrorMessage {
  type: 'error'
  id: number
  message: string
  /** Maps onto `EngineUnavailableReason` where the cause is structural. */
  reason: 'runtime-missing' | 'model-missing' | 'unknown'
}

export type OnnxResponse =
  OnnxReadyMessage | OnnxOkMessage | OnnxTranscribedMessage | OnnxErrorMessage | OnnxPartialMessage

/**
 * Which decode path a model needs.
 *
 * Not the same question as which architecture it is: `granite-ctc` names a
 * single-graph CTC model, and any future CTC export would join it rather than
 * bring a fourth branch.
 */
export type OnnxFamily = 'moonshine' | 'parakeet-tdt' | 'granite-ctc' | 'cache-aware-rnnt'

export function detectFamily(files: readonly string[]): OnnxFamily | null {
  const names = files.map((file) => file.toLowerCase())
  // Before the transducer check below: it has a joint too.
  if (names.some((name) => name.includes('encoder-streaming'))) return 'cache-aware-rnnt'
  if (names.some((name) => name.includes('decoder_model_merged'))) return 'moonshine'
  if (names.some((name) => name.includes('joint') || name.includes('encoder-model'))) {
    return 'parakeet-tdt'
  }
  // A CTC model is one graph and a vocabulary — no decoder, no joint. Checked
  // last and by exclusion, because "has a model.onnx" is the weakest signal
  // here and would otherwise swallow the two above.
  if (
    names.some((name) => name === 'model.onnx' || name === 'model.int8.onnx') &&
    names.some((name) => name === 'tokenizer.json')
  ) {
    return 'granite-ctc'
  }
  return null
}
