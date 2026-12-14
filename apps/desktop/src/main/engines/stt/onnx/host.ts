import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { analyse } from '../../../audio/vad'

import { closeFinalSentence } from '../final-punctuation'
import { CacheAwareStream, type CacheAwareMeta } from './cache-aware-stream'
import { ctcAverageLogProb, decodeByteLevelTokens, decodeCtcGreedy } from './ctc-decode'
import { computeLogMel, PARAKEET_MEL } from './featurizer'
import { computeGraniteFeatures } from './granite-features'
import { decodeMoonshineGreedy, encodeMoonshine, MOONSHINE_DEFAULTS } from './moonshine-decode'
import type { OnnxFamily, OnnxRequest, OnnxResponse } from './protocol'
import { loadOnnxRuntime, type SessionFactory } from './runtime'
import type { InferenceSessionLike, TensorFactory, TensorLike } from './session'
import { decodeTdtGreedy, type PredictorState } from './tdt-decode'
import { decodeTokens, loadTokenizer, type Tokenizer } from './tokenizer'

/**
 * Entry point for the **STT utility process** (PLAN §3.1).
 *
 * `utilityProcess.fork`s this file; it owns ONNX Runtime, keeps sessions
 * resident between utterances, and answers the request/response protocol in
 * `protocol.ts`. Crash isolation is the point: an ONNX Runtime segfault takes
 * this process down and the main-process engine restarts it, rather than
 * killing the app mid-dictation.
 *
 * It talks over `process.parentPort` (Electron's utility-process channel) and
 * falls back to `process.send` when run as a plain Node child, which is what
 * makes it startable outside Electron for debugging.
 *
 * Nothing here touches the network, the filesystem outside the model directory,
 * or anything user-visible: it receives PCM and returns text.
 */

interface LoadedModel {
  modelId: string
  family: OnnxFamily
  encoder: InferenceSessionLike
  /** Null for a single-graph CTC model, which has nothing to decode with. */
  decoder: InferenceSessionLike | null
  /** Transducers only: the joint network, run once per (frame, label) step. */
  joint: InferenceSessionLike | null
  tokenizer: Tokenizer
  config: { decoderStartTokenId: number; eosTokenId: number; padTokenId: number; maxLength: number }
  /** Transducers only, from the export's `config.json`. */
  tdt: {
    vocabSize: number
    blankTokenId: number
    durations: readonly number[]
    maxSymbolsPerStep: number
    hiddenSize: number
    decoderLayers: number
  } | null
  /** Cache-aware streaming models only, from the export's `config.json`. */
  streaming: CacheAwareMeta | null
}

/** The dictation being streamed, if any. One at a time. */
interface ActiveStream {
  streamId: number
  stream: CacheAwareStream
  model: LoadedModel
  /** Text last sent as a partial, so a push that added nothing sends nothing. */
  sent: string
  /** The first failure, held for the `stream-finish` that will ask. */
  error: string | null
}

interface ParentPortLike {
  on(event: 'message', listener: (event: { data: OnnxRequest }) => void): void
  postMessage(message: OnnxResponse): void
}

let model: LoadedModel | null = null
let active: ActiveStream | null = null

function reply(message: OnnxResponse): void {
  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort
  if (parentPort) {
    parentPort.postMessage(message)
    return
  }
  process.send?.(message)
}

/**
 * Load a Parakeet-TDT export: three graphs rather than two.
 *
 * A transducer runs its parts at different rates — the encoder once per
 * utterance, the prediction network once per emitted label, the joint once per
 * (frame, label) step — so they are exported separately and the loop that
 * drives them lives in `tdt-decode.ts`. Everything the loop needs that is a
 * property of the *checkpoint* rather than of the architecture (vocabulary
 * size, blank id, duration bins, the symbol budget) is read from the export's
 * own `config.json` instead of being hardcoded, so a future NVIDIA release that
 * moves any of them fails loudly at load rather than decoding subtly wrong.
 */
async function loadParakeet(
  request: Extract<OnnxRequest, { type: 'load' }>,
  createSession: SessionFactory,
): Promise<void> {
  const find = (needle: string): string | undefined =>
    request.files.find((file) => file === needle || file.endsWith(`/${needle}`))

  const encoderFile = find('encoder.onnx')
  const decoderFile = find('decoder.onnx')
  const jointFile = find('joint.onnx')
  const vocabFile = find('vocab.json')
  const configFile = find('config.json')

  if (!encoderFile || !decoderFile || !jointFile || !vocabFile || !configFile) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'model-missing',
      message:
        `Model "${request.modelId}" is incomplete: a transducer needs encoder.onnx, ` +
        `decoder.onnx, joint.onnx, vocab.json and config.json, found ` +
        `[${request.files.join(', ')}].`,
    })
    return
  }

  let meta: {
    vocabSize: number
    blankTokenId: number
    durations: number[]
    maxSymbolsPerStep: number
    hiddenSize: number
    decoderLayers: number
  }
  try {
    meta = JSON.parse(readFileSync(join(request.directory, configFile), 'utf8')) as typeof meta
  } catch (error) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'model-missing',
      message: `Could not read ${configFile}: ${error instanceof Error ? error.message : String(error)}`,
    })
    return
  }

  // The blank sits at the end of the token block, so the loop's arithmetic —
  // `vocabSize` token logits then the duration bins — only holds if the export
  // agrees. Checking beats decoding gibberish.
  if (meta.blankTokenId !== meta.vocabSize - 1) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'unknown',
      message:
        `Export declares blankTokenId ${meta.blankTokenId} with vocabSize ${meta.vocabSize}; ` +
        `the decode loop assumes blank is the last token id.`,
    })
    return
  }

  const [encoder, decoder, joint] = await Promise.all([
    createSession(join(request.directory, encoderFile)),
    createSession(join(request.directory, decoderFile)),
    createSession(join(request.directory, jointFile)),
  ])

  model = {
    modelId: request.modelId,
    family: 'parakeet-tdt',
    encoder,
    decoder,
    joint,
    tokenizer: loadTokenizer(
      'vocab.json',
      readFileSync(join(request.directory, vocabFile), 'utf8'),
    ),
    config: { decoderStartTokenId: 0, eosTokenId: 0, padTokenId: 0, maxLength: 0 },
    tdt: {
      // `vocabSize` here counts the blank; the decode loop wants it excluded.
      vocabSize: meta.vocabSize - 1,
      blankTokenId: meta.blankTokenId,
      durations: meta.durations,
      maxSymbolsPerStep: meta.maxSymbolsPerStep,
      hiddenSize: meta.hiddenSize,
      decoderLayers: meta.decoderLayers,
    },
    streaming: null,
  }

  reply({ type: 'ok', id: request.id })
}

/**
 * Load a single-graph CTC model.
 *
 * Two files and no config: the graph and its vocabulary. Prefers the int8 build
 * when both are present, which is what the catalog ships — the fp32 graph is
 * 1.9 GB against 544 MB and, on the reference clip, transcribes identically.
 */
async function loadGraniteCtc(
  request: Extract<OnnxRequest, { type: 'load' }>,
  createSession: SessionFactory,
): Promise<void> {
  const graph =
    request.files.find((file) => file === 'model.int8.onnx') ??
    request.files.find((file) => file === 'model.onnx')
  const vocabFile = request.files.find((file) => file === 'tokenizer.json')

  if (!graph || !vocabFile) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'model-missing',
      message:
        `Model "${request.modelId}" is incomplete: need model.onnx and tokenizer.json, ` +
        `found [${request.files.join(', ')}].`,
    })
    return
  }

  model = {
    modelId: request.modelId,
    family: 'granite-ctc',
    encoder: await createSession(join(request.directory, graph)),
    decoder: null,
    joint: null,
    tokenizer: loadTokenizer(
      'tokenizer.json',
      readFileSync(join(request.directory, vocabFile), 'utf8'),
    ),
    config: { decoderStartTokenId: 0, eosTokenId: 0, padTokenId: 0, maxLength: 0 },
    tdt: null,
    streaming: null,
  }

  reply({ type: 'ok', id: request.id })
}

/**
 * Load a cache-aware streaming transducer (`export_nemotron_streaming.py`).
 *
 * Three graphs like Parakeet's, but the encoder is a step over one chunk
 * with its caches as inputs and outputs, so it can run while the user is
 * still speaking. Everything the step and the decode loop need to know about
 * the checkpoint — the cache shapes, the chunk arithmetic, the mel front end —
 * comes from the export's own `config.json`.
 */
async function loadCacheAware(
  request: Extract<OnnxRequest, { type: 'load' }>,
  createSession: SessionFactory,
): Promise<void> {
  const find = (needle: string): string | undefined =>
    request.files.find((file) => file === needle || file.endsWith(`/${needle}`))
  const encoderFile = find('encoder-streaming.onnx')
  const decoderFile = find('decoder.onnx')
  const jointFile = find('joint.onnx')
  const vocabFile = find('vocab.json')
  const configFile = find('config.json')
  if (!encoderFile || !decoderFile || !jointFile || !vocabFile || !configFile) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'model-missing',
      message:
        `Model "${request.modelId}" is incomplete: a streaming transducer needs ` +
        `encoder-streaming.onnx, decoder.onnx, joint.onnx, vocab.json and config.json, found ` +
        `[${request.files.join(', ')}].`,
    })
    return
  }

  let meta: CacheAwareMeta & { kind?: string }
  try {
    meta = JSON.parse(readFileSync(join(request.directory, configFile), 'utf8')) as typeof meta
  } catch (error) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'model-missing',
      message: `Could not read ${configFile}: ${error instanceof Error ? error.message : String(error)}`,
    })
    return
  }
  if (meta.kind !== 'cache-aware-rnnt' || meta.blankTokenId !== meta.vocabSize - 1) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'unknown',
      message: `${configFile} does not describe a cache-aware RNN-T export this host can run.`,
    })
    return
  }

  const [encoder, decoder, joint] = await Promise.all([
    createSession(join(request.directory, encoderFile)),
    createSession(join(request.directory, decoderFile)),
    createSession(join(request.directory, jointFile)),
  ])

  model = {
    modelId: request.modelId,
    family: 'cache-aware-rnnt',
    encoder,
    decoder,
    joint,
    tokenizer: loadTokenizer(
      'vocab.json',
      readFileSync(join(request.directory, vocabFile), 'utf8'),
    ),
    config: { decoderStartTokenId: 0, eosTokenId: 0, padTokenId: 0, maxLength: 0 },
    tdt: null,
    // Older exports wrote no band edges, and an undefined edge makes every
    // filter NaN — silently, as an empty transcript. NeMo's span the band.
    streaming: {
      ...meta,
      mel: {
        ...meta.mel,
        fMin: meta.mel.fMin ?? 0,
        fMax: meta.mel.fMax ?? meta.mel.sampleRate / 2,
      },
    },
  }

  reply({ type: 'ok', id: request.id, streaming: true })
}

function openStream(current: LoadedModel, lookahead: number): CacheAwareStream {
  const meta = current.streaming
  const { decoder, joint } = current
  if (!meta || !decoder || !joint) throw new Error('The loaded model cannot stream')
  return new CacheAwareStream(
    { encoder: current.encoder, decoder, joint },
    tensorFactory(),
    meta,
    lookahead,
  )
}

/** The text a stream has decoded so far. */
function streamText(current: LoadedModel, stream: CacheAwareStream): string {
  return decodeTokens(current.tokenizer, stream.tokens).trim()
}

/**
 * A whole recording through the streaming model, for the callers that are not
 * dictation (file transcription, a stream that failed and fell back). It uses
 * the longest chunk the checkpoint offers, which is also its most accurate.
 */
async function transcribeCacheAware(
  current: LoadedModel,
  pcm: Float32Array,
  started: number,
  id: number,
): Promise<void> {
  const lookahead = Math.max(...(current.streaming?.lookahead ?? [0]))
  const stream = openStream(current, lookahead)
  await stream.push(pcm)
  await stream.finish()
  reply({
    type: 'transcribed',
    id,
    text: closeFinalSentence(streamText(current, stream)),
    avgLogProb: null,
    durationMs: Date.now() - started,
  })
}

async function handleStream(
  request: Extract<
    OnnxRequest,
    { type: 'stream-start' | 'stream-push' | 'stream-finish' | 'stream-cancel' }
  >,
): Promise<void> {
  switch (request.type) {
    case 'stream-start': {
      const current = model
      if (!current?.streaming) {
        reply({
          type: 'error',
          id: request.id,
          reason: 'model-missing',
          message: 'The loaded model cannot stream',
        })
        return
      }
      active = {
        streamId: request.streamId,
        stream: openStream(current, request.lookahead),
        model: current,
        sent: '',
        error: null,
      }
      reply({ type: 'ok', id: request.id })
      return
    }
    case 'stream-push': {
      const session = active
      if (!session || session.streamId !== request.streamId || session.error) return
      const pcm = new Float32Array(request.pcm, 0, request.sampleCount)
      try {
        const grew = await session.stream.push(pcm)
        if (!grew || active !== session) return
        const text = streamText(session.model, session.stream)
        if (text === session.sent) return
        session.sent = text
        reply({ type: 'partial', streamId: session.streamId, text })
      } catch (error) {
        session.error = error instanceof Error ? error.message : String(error)
      }
      return
    }
    case 'stream-finish': {
      const session = active
      if (!session || session.streamId !== request.streamId) {
        reply({ type: 'error', id: request.id, reason: 'unknown', message: 'No such stream' })
        return
      }
      const started = Date.now()
      try {
        if (session.error) throw new Error(session.error)
        await session.stream.finish()
        reply({
          type: 'transcribed',
          id: request.id,
          text: closeFinalSentence(streamText(session.model, session.stream)),
          avgLogProb: null,
          // What the caller waited for: the tail after release, not the whole stream.
          durationMs: Date.now() - started,
        })
      } catch (error) {
        reply({
          type: 'error',
          id: request.id,
          reason: 'unknown',
          message: error instanceof Error ? error.message : String(error),
        })
      } finally {
        if (active === session) active = null
      }
      return
    }
    case 'stream-cancel':
      if (active?.streamId === request.streamId) active = null
      return
  }
}

async function handleLoad(
  request: Extract<OnnxRequest, { type: 'load' }>,
  createSession: SessionFactory,
): Promise<void> {
  await disposeModel()

  if (request.family === 'parakeet-tdt') {
    await loadParakeet(request, createSession)
    return
  }

  if (request.family === 'granite-ctc') {
    await loadGraniteCtc(request, createSession)
    return
  }

  if (request.family === 'cache-aware-rnnt') {
    await loadCacheAware(request, createSession)
    return
  }

  const encoderFile = request.files.find((file) => file.includes('encoder_model'))
  const decoderFile = request.files.find((file) => file.includes('decoder_model'))
  const tokenizerFile = request.files.find(
    (file) => file === 'tokenizer.json' || file === 'vocab.txt',
  )

  if (!encoderFile || !decoderFile || !tokenizerFile) {
    reply({
      type: 'error',
      id: request.id,
      reason: 'model-missing',
      message:
        `Model "${request.modelId}" is incomplete: need an encoder, a decoder and a tokenizer, ` +
        `found [${request.files.join(', ')}].`,
    })
    return
  }

  const encoder = await createSession(join(request.directory, encoderFile))
  const decoder = await createSession(join(request.directory, decoderFile))
  const tokenizer = loadTokenizer(
    tokenizerFile,
    readFileSync(join(request.directory, tokenizerFile), 'utf8'),
  )

  model = {
    modelId: request.modelId,
    family: request.family,
    encoder,
    decoder,
    joint: null,
    tokenizer,
    config: readGenerationConfig(request.directory, request.files),
    tdt: null,
    streaming: null,
  }

  reply({ type: 'ok', id: request.id })
}

/**
 * Prefer the model's own `generation_config.json` / `config.json` over our
 * defaults, so a future Moonshine release that moves a special-token id keeps
 * working without a code change.
 */
function readGenerationConfig(directory: string, files: readonly string[]): LoadedModel['config'] {
  const config = { ...MOONSHINE_DEFAULTS }
  for (const name of ['generation_config.json', 'config.json']) {
    if (!files.includes(name)) continue
    try {
      const parsed = JSON.parse(readFileSync(join(directory, name), 'utf8')) as Record<
        string,
        unknown
      >
      if (typeof parsed['decoder_start_token_id'] === 'number') {
        config.decoderStartTokenId = parsed['decoder_start_token_id']
      }
      if (typeof parsed['eos_token_id'] === 'number') config.eosTokenId = parsed['eos_token_id']
      if (typeof parsed['pad_token_id'] === 'number') config.padTokenId = parsed['pad_token_id']
      if (typeof parsed['max_length'] === 'number') config.maxLength = parsed['max_length']
    } catch {
      // A malformed side-car config must not stop the model loading; the
      // defaults above come from the same released files.
    }
  }
  return config
}

/**
 * Transcribe with a Parakeet transducer.
 *
 * Unlike Moonshine, this needs a mel front-end — and that front-end has to
 * match NVIDIA's byte for byte, which is what
 * `test/parakeet-featurizer-parity.test.ts` pins.
 *
 * The decode loop itself lives in `tdt-decode.ts`; all this does is give it two
 * closures over the ONNX sessions. The prediction network's LSTM state is
 * threaded through opaquely — the loop never inspects it, which is what lets
 * the same loop serve a future export with a different state shape.
 */
async function transcribeParakeet(
  current: LoadedModel,
  pcm: Float32Array,
  tensors: TensorFactory,
  started: number,
  id: number,
): Promise<void> {
  const tdt = current.tdt
  const joint = current.joint
  const decoder = current.decoder
  if (!tdt || !joint || !decoder) {
    reply({ type: 'error', id, reason: 'model-missing', message: 'Parakeet model is not loaded' })
    return
  }

  const mel = computeLogMel(pcm, PARAKEET_MEL)
  const encoded = await current.encoder.run({
    input_features: tensors.float32(mel.data, [1, mel.frames, mel.nMels]),
  })
  const encoderStates = encoded[current.encoder.outputNames[0] ?? 'encoder_states']
  if (!encoderStates) {
    reply({ type: 'error', id, reason: 'unknown', message: 'Encoder produced no output' })
    return
  }

  const zeros = (): TensorLike =>
    tensors.float32(new Float32Array(tdt.decoderLayers * tdt.hiddenSize), [
      tdt.decoderLayers,
      1,
      tdt.hiddenSize,
    ])

  const decoded = await decodeTdtGreedy(
    encoderStates,
    {
      predictor: async (label, state) => {
        // `null` means start-of-sequence, which for a transducer is the blank.
        const token = BigInt(label ?? tdt.blankTokenId)
        const out = await decoder.run({
          token: tensors.int64(BigInt64Array.from([token]), [1, 1]),
          h_in: state?.['h'] ?? zeros(),
          c_in: state?.['c'] ?? zeros(),
        })
        const output = out['decoder_state']
        const h = out['h_out']
        const c = out['c_out']
        if (!output || !h || !c) throw new Error('Decoder output is missing a tensor')
        return { output, state: { h, c } satisfies PredictorState }
      },
      joint: async (encoderFrame, predictorOutput) => {
        const out = await joint.run({
          decoder_state: predictorOutput,
          encoder_state: tensors.float32(encoderFrame, [1, 1, encoderFrame.length]),
        })
        const logits = out['logits']
        if (!logits) throw new Error('Joint produced no logits')
        return logits
      },
    },
    {
      vocabSize: tdt.vocabSize,
      durations: tdt.durations,
      maxSymbolsPerStep: tdt.maxSymbolsPerStep,
    },
  )

  reply({
    type: 'transcribed',
    id,
    text: decodeTokens(current.tokenizer, decoded.tokens).trim(),
    avgLogProb: decoded.avgLogProb,
    durationMs: Date.now() - started,
  })
}

async function handleTranscribe(
  request: Extract<OnnxRequest, { type: 'transcribe' }>,
  tensors: TensorFactory,
): Promise<void> {
  const current = model
  if (!current) {
    reply({ type: 'error', id: request.id, reason: 'model-missing', message: 'No model loaded' })
    return
  }

  const started = Date.now()
  const pcm = new Float32Array(request.pcm, 0, request.sampleCount)

  // Do not ask the model to transcribe silence.
  //
  // Every ONNX model here invents words when handed audio with no speech in
  // it — measured on Granite Speech 5.0, pure digital silence decodes to
  // "thank", quiet noise to "thank you", and room noise to "okay". whisper.cpp
  // has the same habit, which is what `transcript.ts` exists to clean up after.
  //
  // That guard cannot be reused here, and it is worth saying why rather than
  // leaving the asymmetry looking like an oversight. It leans on two things
  // this path does not have: per-segment boundaries, and a per-segment
  // confidence to compare against its neighbours. A single `avgLogProb` for the
  // whole utterance looks like a substitute and is not — measured, correctly
  // transcribed speech that was quiet *and* noisy scored -0.359, worse than
  // every hallucination measured (-0.10 to -0.30). Thresholding on it would
  // throw away good transcriptions in exactly the rooms people complain about.
  //
  // The voice-activity gate is the honest signal: it answers "was anyone
  // speaking" from energy and zero-crossings, without the model's opinion, and
  // it separates the two cases completely. Real speech is still detected at a
  // twentieth of normal volume and when buried in noise; silence and noise at
  // every level report no speech at all.
  const voice = analyse(pcm)
  if (voice.speechStart === null) {
    reply({
      type: 'transcribed',
      id: request.id,
      text: '',
      avgLogProb: null,
      durationMs: Date.now() - started,
    })
    return
  }

  if (current.family === 'parakeet-tdt') {
    await transcribeParakeet(current, pcm, tensors, started, request.id)
    return
  }

  if (current.family === 'granite-ctc') {
    await transcribeGraniteCtc(current, pcm, tensors, started, request.id)
    return
  }

  if (current.family === 'cache-aware-rnnt') {
    await transcribeCacheAware(current, pcm, started, request.id)
    return
  }

  // Moonshine takes the raw waveform — no mel front-end (see moonshine-decode.ts).
  const moonshineDecoder = current.decoder
  if (!moonshineDecoder) {
    reply({ type: 'error', id: request.id, reason: 'model-missing', message: 'No decoder loaded' })
    return
  }
  const encoderStates = await encodeMoonshine(current.encoder, pcm, tensors)
  const decoded = await decodeMoonshineGreedy(moonshineDecoder, encoderStates, {
    tensors,
    config: current.config,
  })

  reply({
    type: 'transcribed',
    id: request.id,
    text: decodeTokens(current.tokenizer, decoded.tokens).trim(),
    avgLogProb: decoded.avgLogProb,
    durationMs: Date.now() - started,
  })
}

/**
 * Transcribe with a single-graph CTC model (Granite Speech 5.0).
 *
 * The whole path is three steps with no loop: stacked log-mel + delta features
 * in, one encoder pass, greedy collapse out. There is no prediction network to
 * step, no state to carry and no second graph to run per symbol, which is why
 * this is a fraction of the size of `transcribeParakeet`.
 *
 * The front end has to match IBM's extractor exactly — see
 * `granite-features.ts` and the parity test that pins it — because getting it
 * wrong costs accuracy silently rather than failing.
 */
async function transcribeGraniteCtc(
  current: LoadedModel,
  pcm: Float32Array,
  tensors: TensorFactory,
  started: number,
  id: number,
): Promise<void> {
  const features = computeGraniteFeatures(pcm)
  const output = await current.encoder.run({
    input_features: tensors.float32(features.data, [1, features.frames, features.dim]),
  })
  const logits = output[current.encoder.outputNames[0] ?? 'logits']
  if (!logits) {
    reply({ type: 'error', id, reason: 'unknown', message: 'CTC graph produced no logits' })
    return
  }

  // `[1, frames, vocab]` — the vocabulary width is read from the tensor rather
  // than assumed, so a re-export with a different head does not decode as noise.
  const dims = logits.dims
  const frames = Number(dims[dims.length - 2] ?? 0)
  const vocabSize = Number(dims[dims.length - 1] ?? 0)
  const data = logits.data as Float32Array

  const tokens = decodeCtcGreedy(data, frames, vocabSize)
  reply({
    type: 'transcribed',
    id,
    text: decodeByteLevelTokens(tokens, current.tokenizer),
    avgLogProb: ctcAverageLogProb(data, frames, vocabSize),
    durationMs: Date.now() - started,
  })
}

async function disposeModel(): Promise<void> {
  const current = model
  model = null
  active = null
  if (!current) return
  await current.encoder.release?.()
  await current.decoder?.release?.()
  // The transducer's third session. Left out, every reload leaked one.
  await current.joint?.release?.()
}

function tensorFactory(): TensorFactory {
  const runtime = loadOnnxRuntime()
  if (!runtime.ok) throw new Error(runtime.detail)
  return runtime.tensors
}

function main(): void {
  const runtime = loadOnnxRuntime()

  reply({
    type: 'ready',
    runtimeAvailable: runtime.ok,
    detail: runtime.ok ? `onnxruntime-node ${runtime.version}` : runtime.detail,
  })

  const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort
  const onRequest = (request: OnnxRequest): void => {
    void dispatch(request).catch((error: unknown) => {
      reply({
        type: 'error',
        id: request.id,
        reason: 'unknown',
        message: error instanceof Error ? error.message : String(error),
      })
    })
  }

  async function dispatch(request: OnnxRequest): Promise<void> {
    if (!runtime.ok) {
      reply({
        type: 'error',
        id: request.id,
        reason: 'runtime-missing',
        message: runtime.detail,
      })
      return
    }

    switch (request.type) {
      case 'load':
        await handleLoad(request, runtime.createSession)
        return
      case 'transcribe':
        await handleTranscribe(request, runtime.tensors)
        return
      case 'unload':
        await disposeModel()
        reply({ type: 'ok', id: request.id })
        return
      case 'stream-start':
      case 'stream-push':
      case 'stream-finish':
      case 'stream-cancel':
        await handleStream(request)
        return
    }
  }

  if (parentPort) {
    parentPort.on('message', (event) => onRequest(event.data))
  } else {
    process.on('message', (message) => onRequest(message as OnnxRequest))
  }
}

main()
