import type { MelConfig } from './featurizer'
import { argmax, type InferenceSessionLike, type TensorFactory, type TensorLike } from './session'
import { StreamingLogMel } from './streaming-mel'

/**
 * True streaming recognition with NVIDIA's cache-aware FastConformer
 * transducer (`nemotron-speech-streaming`), exported by
 * `scripts/models/export_nemotron_streaming.py`.
 *
 * Unlike every other model the host runs, nothing here is ever decoded twice.
 * The encoder is a *step*: each call takes one attention chunk of log-mel
 * frames plus the caches the previous call returned (attention keys and
 * values, convolution tails, the subsampling stem's left context), and returns
 * that chunk's encoder frames plus the caches for the next. The transducer's
 * greedy decode carries its prediction-network state across chunks too, so a
 * token, once emitted, is final: partial text only ever grows. That is the
 * property the pause-and-stitch path cannot have, and why this one needs no
 * stitching heuristics at all.
 *
 * Latency is chosen at run time by `lookahead` (encoder frames of right
 * context, 80 ms each): the chunk is `lookahead + 1` frames, so 1 → 160 ms,
 * 6 → 560 ms, 13 → 1120 ms of audio per step. Every value the checkpoint was
 * trained with runs through the same graph.
 */

export interface CacheAwareMeta {
  vocabSize: number
  blankTokenId: number
  maxSymbolsPerStep: number
  hiddenSize: number
  decoderLayers: number
  subsamplingFactor: number
  lookahead: readonly number[]
  /** Shapes of the encoder's state inputs on the first chunk. */
  state: Record<string, readonly number[]>
  mel: MelConfig
}

export interface CacheAwareSessions {
  encoder: InferenceSessionLike
  decoder: InferenceSessionLike
  joint: InferenceSessionLike
}

/** The encoder's state inputs, in the order the export names them. */
export const STATE_NAMES = [
  'sub_cache_0',
  'sub_cache_1',
  'sub_cache_2',
  'conv_cache',
  'key_cache',
  'value_cache',
  'cache_length',
] as const

/**
 * Mel frames per encoder call: the first chunk is one frame short of the rest
 * (the subsampling stem's causal padding), which is `transformers`'
 * `_required_stream_chunk_frames`.
 */
export function chunkFrames(meta: CacheAwareMeta, lookahead: number, first: boolean): number {
  return first ? 1 + meta.subsamplingFactor * lookahead : meta.subsamplingFactor * (lookahead + 1)
}

export class CacheAwareStream {
  readonly #sessions: CacheAwareSessions
  readonly #tensors: TensorFactory
  readonly #meta: CacheAwareMeta
  readonly #lookahead: number
  readonly #mel: StreamingLogMel
  /** Mel frames not yet given to the encoder, row-major. */
  #pending: Float32Array = new Float32Array(0)
  #state: Record<string, TensorLike>
  #first = true
  /** The prediction network's output for the last emitted label, and its state. */
  #decoderOut: TensorLike | null = null
  #h: TensorLike
  #c: TensorLike
  #hNext: TensorLike | null = null
  #cNext: TensorLike | null = null
  readonly tokens: number[] = []
  /** Time spent in the graphs, for the latency trace. */
  computeMs = 0
  #queue: Promise<unknown> = Promise.resolve()
  #finished = false

  constructor(
    sessions: CacheAwareSessions,
    tensors: TensorFactory,
    meta: CacheAwareMeta,
    lookahead: number,
  ) {
    if (!meta.lookahead.includes(lookahead)) {
      throw new Error(
        `This checkpoint streams with lookahead ${meta.lookahead.join(', ')}, not ${lookahead}`,
      )
    }
    this.#sessions = sessions
    this.#tensors = tensors
    this.#meta = meta
    this.#lookahead = lookahead
    this.#mel = new StreamingLogMel(meta.mel)
    this.#state = {}
    for (const name of STATE_NAMES) {
      const dims = meta.state[name]
      if (!dims) throw new Error(`config.json has no shape for ${name}`)
      const size = dims.reduce((product, dimension) => product * dimension, 1)
      this.#state[name] =
        name === 'cache_length'
          ? tensors.int64(new BigInt64Array(size), dims)
          : tensors.float32(new Float32Array(size), dims)
    }
    const zeros = (): TensorLike =>
      tensors.float32(new Float32Array(meta.decoderLayers * meta.hiddenSize), [
        meta.decoderLayers,
        1,
        meta.hiddenSize,
      ])
    this.#h = zeros()
    this.#c = zeros()
  }

  /** Audio per encoder call, after the first. */
  get chunkMs(): number {
    return (
      (chunkFrames(this.#meta, this.#lookahead, false) * this.#meta.mel.hopLength * 1000) /
      this.#meta.mel.sampleRate
    )
  }

  /**
   * Feed audio. Resolves once every whole chunk it completed has been encoded
   * and decoded, with whether any token was added. Calls are serialised, so
   * a caller may push without awaiting.
   */
  push(pcm: Float32Array): Promise<boolean> {
    if (this.#finished) return Promise.reject(new Error('Stream already finished'))
    const frames = this.#mel.push(pcm)
    return this.#enqueue(frames)
  }

  /**
   * End of audio: pad with silence so the last partial chunk — and the right
   * context the final real frames attend to — is encoded, then decode it.
   */
  finish(): Promise<boolean> {
    if (this.#finished) return Promise.resolve(false)
    this.#finished = true
    const { sampleRate } = this.#meta.mel
    const padMs = this.chunkMs + 20
    const silence = new Float32Array(Math.ceil((padMs * sampleRate) / 1000))
    const frames = this.#mel.push(silence)
    return this.#enqueue(frames)
  }

  #enqueue(frames: Float32Array): Promise<boolean> {
    const run = this.#queue.then(() => this.#consume(frames))
    this.#queue = run.catch(() => undefined)
    return run
  }

  async #consume(frames: Float32Array): Promise<boolean> {
    const nMels = this.#meta.mel.nMels
    if (frames.length > 0) {
      const joined = new Float32Array(this.#pending.length + frames.length)
      joined.set(this.#pending)
      joined.set(frames, this.#pending.length)
      this.#pending = joined
    }
    const before = this.tokens.length
    for (;;) {
      const need = chunkFrames(this.#meta, this.#lookahead, this.#first)
      if (this.#pending.length < need * nMels) break
      const chunk = this.#pending.slice(0, need * nMels)
      this.#pending = this.#pending.slice(need * nMels)
      await this.#step(chunk, need)
    }
    return this.tokens.length > before
  }

  async #step(chunk: Float32Array, frames: number): Promise<void> {
    const started = performance.now()
    const tensors = this.#tensors
    const out = await this.#sessions.encoder.run({
      mel: tensors.float32(chunk, [1, frames, this.#meta.mel.nMels]),
      ...this.#state,
    })
    this.#first = false
    for (const name of STATE_NAMES) {
      const next = out[`${name}_out`]
      if (!next) throw new Error(`Encoder step returned no ${name}_out`)
      this.#state[name] = next
    }
    const encoded = out['encoded']
    if (!encoded) throw new Error('Encoder step returned no frames')
    await this.#decode(encoded)
    this.computeMs += performance.now() - started
  }

  /**
   * Greedy RNN-T over this chunk's frames, carrying the prediction network
   * across chunks: up to `maxSymbolsPerStep` labels per frame, the network
   * stepped only when a label is emitted.
   */
  async #decode(encoded: TensorLike): Promise<void> {
    const tensors = this.#tensors
    const meta = this.#meta
    const [, frames = 0, width = 0] = encoded.dims
    const data = encoded.data as Float32Array
    if (!this.#decoderOut) await this.#predict(meta.blankTokenId)
    for (let t = 0; t < frames; t += 1) {
      const frame = tensors.float32(data.slice(t * width, (t + 1) * width), [1, 1, width])
      for (let symbol = 0; symbol < meta.maxSymbolsPerStep; symbol += 1) {
        const logits = await this.#sessions.joint.run({
          decoder_state: this.#decoderOut!,
          encoder_state: frame,
        })
        const values = logits['logits']?.data as Float32Array | undefined
        if (!values) throw new Error('Joint produced no logits')
        const token = argmax(values, 0, meta.vocabSize)
        if (token === meta.blankTokenId) break
        this.tokens.push(token)
        this.#h = this.#hNext!
        this.#c = this.#cNext!
        await this.#predict(token)
      }
    }
  }

  async #predict(label: number): Promise<void> {
    const out = await this.#sessions.decoder.run({
      token: this.#tensors.int64(BigInt64Array.from([BigInt(label)]), [1, 1]),
      h_in: this.#h,
      c_in: this.#c,
    })
    const state = out['decoder_state']
    const h = out['h_out']
    const c = out['c_out']
    if (!state || !h || !c) throw new Error('Decoder output is missing a tensor')
    this.#decoderOut = state
    this.#hNext = h
    this.#cNext = c
  }
}
