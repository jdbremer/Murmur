import { describe, expect, it } from 'vitest'

import {
  CacheAwareStream,
  chunkFrames,
  STATE_NAMES,
  type CacheAwareMeta,
} from '../src/main/engines/stt/onnx/cache-aware-stream'
import {
  computeLogMel,
  PARAKEET_MEL,
  type MelConfig,
} from '../src/main/engines/stt/onnx/featurizer'
import { detectFamily } from '../src/main/engines/stt/onnx/protocol'
import {
  createPlainTensorFactory,
  type Fetches,
  type InferenceSessionLike,
  type TensorLike,
} from '../src/main/engines/stt/onnx/session'
import { StreamingLogMel } from '../src/main/engines/stt/onnx/streaming-mel'
import { closeFinalSentence } from '../src/main/engines/stt/final-punctuation'

/**
 * The streaming transducer's pieces (docs/streaming-stt-2026-12-13.md). The
 * graphs' own parity against `transformers` is checked by
 * `scripts/models/export_nemotron_streaming.py --verify`; what is pinned here
 * is everything around them: features computed as audio arrives, chunking,
 * state threading, and the greedy decode carried across chunks.
 */

const MEL: MelConfig = { ...PARAKEET_MEL, normalize: 'none' }
const tensors = createPlainTensorFactory()

function tone(samples: number, seed = 1): Float32Array {
  const out = new Float32Array(samples)
  let noise = seed
  for (let i = 0; i < samples; i += 1) {
    noise = (noise * 1_103_515_245 + 12_345) % 2_147_483_648
    out[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16_000) + 0.05 * (noise / 2_147_483_648 - 0.5)
  }
  return out
}

describe('StreamingLogMel', () => {
  it('produces computeLogMel’s frames however the audio is split', () => {
    const pcm = tone(16_000)
    const batch = computeLogMel(pcm, MEL)
    for (const sizes of [[16_000], [1600], [1, 159, 161, 400, 777], [5000, 11]]) {
      const stream = new StreamingLogMel(MEL)
      const parts: Float32Array[] = []
      let offset = 0
      let turn = 0
      while (offset < pcm.length) {
        const size = sizes[turn++ % sizes.length]!
        parts.push(stream.push(pcm.subarray(offset, offset + size)))
        offset += size
      }
      const frames = parts.reduce((total, part) => total + part.length, 0) / MEL.nMels
      // Only the frames whose window lies wholly inside the audio heard so
      // far — the batch's last few are centred on its zero padding.
      expect(frames).toBe(Math.floor((pcm.length - MEL.nFft / 2) / MEL.hopLength) + 1)
      const joined = new Float32Array(frames * MEL.nMels)
      let at = 0
      for (const part of parts) {
        joined.set(part, at)
        at += part.length
      }
      let worst = 0
      for (let i = 0; i < joined.length; i += 1) {
        worst = Math.max(worst, Math.abs(joined[i]! - batch.data[i]!))
      }
      expect(worst).toBeLessThan(1e-3)
    }
  })

  it('refuses a per-utterance normalised front end', () => {
    expect(() => new StreamingLogMel(PARAKEET_MEL)).toThrow(/normalise/)
  })
})

const META: CacheAwareMeta = {
  vocabSize: 9,
  blankTokenId: 8,
  maxSymbolsPerStep: 10,
  hiddenSize: 4,
  decoderLayers: 2,
  subsamplingFactor: 8,
  lookahead: [13, 6, 1, 0],
  state: {
    sub_cache_0: [1, 1, 2, 4],
    sub_cache_1: [1, 2, 2, 4],
    sub_cache_2: [1, 2, 2, 4],
    conv_cache: [2, 1, 4, 8],
    key_cache: [2, 1, 2, 70, 2],
    value_cache: [2, 1, 2, 70, 2],
    cache_length: [1],
  },
  mel: MEL,
}

/**
 * Stand-in graphs. The encoder numbers its output frames globally (so the
 * joint can tell them apart) and advances `cache_length` as the real one
 * does; the joint emits token 3 once on every even frame and blank otherwise.
 */
function fakeSessions() {
  const lengths: bigint[] = []
  let produced = 0
  const encoder: InferenceSessionLike = {
    inputNames: ['mel', ...STATE_NAMES],
    outputNames: [],
    run: async (feeds) => {
      const mel = feeds['mel'] as TensorLike
      const frames = Math.ceil((mel.dims[1] ?? 0) / META.subsamplingFactor)
      const length = (feeds['cache_length'] as TensorLike).data as BigInt64Array
      lengths.push(length[0]!)
      const out: Fetches = {}
      for (const name of STATE_NAMES) out[`${name}_out`] = feeds[name] as TensorLike
      out['cache_length_out'] = tensors.int64(
        BigInt64Array.from([BigInt(Math.min(70, Number(length[0]) + frames))]),
        [1],
      )
      const data = new Float32Array(frames * 2)
      for (let t = 0; t < frames; t += 1) data[t * 2] = produced++
      out['encoded'] = tensors.float32(data, [1, frames, 2])
      return out
    },
  }
  const decoder: InferenceSessionLike = {
    inputNames: ['token', 'h_in', 'c_in'],
    outputNames: [],
    run: async (feeds) => ({
      decoder_state: tensors.float32(new Float32Array(2), [1, 1, 2]),
      h_out: feeds['h_in'] as TensorLike,
      c_out: feeds['c_in'] as TensorLike,
    }),
  }
  let emittedAt = -1
  const joint: InferenceSessionLike = {
    inputNames: ['decoder_state', 'encoder_state'],
    outputNames: [],
    run: async (feeds) => {
      const frame = ((feeds['encoder_state'] as TensorLike).data as Float32Array)[0]!
      const logits = new Float32Array(META.vocabSize)
      const emit = frame % 2 === 0 && emittedAt !== frame
      if (emit) emittedAt = frame
      logits[emit ? 3 : META.blankTokenId] = 1
      return { logits: tensors.float32(logits, [1, 1, 1, META.vocabSize]) }
    },
  }
  return { sessions: { encoder, decoder, joint }, lengths, frames: () => produced }
}

describe('CacheAwareStream', () => {
  it('chunks as the checkpoint was trained: the first chunk one mel frame short', () => {
    expect(chunkFrames(META, 6, true)).toBe(49)
    expect(chunkFrames(META, 6, false)).toBe(56)
    expect(chunkFrames(META, 1, true)).toBe(9)
    expect(chunkFrames(META, 13, false)).toBe(112)
  })

  it('threads the caches and the decode across chunks, then drains the tail', async () => {
    const fake = fakeSessions()
    const stream = new CacheAwareStream(fake.sessions, tensors, META, 6)
    expect(stream.chunkMs).toBe(560)
    const pcm = tone(32_000)
    const grew: Promise<boolean>[] = []
    for (let i = 0; i < pcm.length; i += 1600) grew.push(stream.push(pcm.subarray(i, i + 1600)))
    await Promise.all(grew)
    // Two seconds is three whole chunks: 49 + 56 + 56 mel frames of 200.
    expect(fake.lengths).toEqual([0n, 7n, 14n])
    await stream.finish()
    expect(fake.lengths.length).toBeGreaterThan(3)
    // One token per even encoder frame, none lost or repeated at chunk edges.
    expect(stream.tokens).toEqual(Array(Math.ceil(fake.frames() / 2)).fill(3))
    await expect(stream.push(pcm)).rejects.toThrow(/finished/)
  })

  it('rejects a latency the checkpoint was not trained for', () => {
    expect(() => new CacheAwareStream(fakeSessions().sessions, tensors, META, 3)).toThrow(
      /lookahead/,
    )
  })

  it('is picked over the batch transducer by its streaming encoder', () => {
    expect(
      detectFamily(['encoder-streaming.onnx', 'decoder.onnx', 'joint.onnx', 'vocab.json']),
    ).toBe('cache-aware-rnnt')
    expect(detectFamily(['encoder-model.onnx', 'decoder_joint-model.onnx'])).toBe('parakeet-tdt')
  })
})

describe('closeFinalSentence', () => {
  it('closes a statement with a full stop', () => {
    expect(closeFinalSentence('Ship it on Tuesday')).toBe('Ship it on Tuesday.')
    expect(closeFinalSentence('Yes. I went home, did the dishes')).toBe(
      'Yes. I went home, did the dishes.',
    )
  })

  it('closes a question with a question mark', () => {
    expect(closeFinalSentence('Can you send it over')).toBe('Can you send it over?')
    expect(closeFinalSentence('Fine. What time works')).toBe('Fine. What time works?')
    expect(closeFinalSentence('If I hosted this myself, would I be able to scale it')).toBe(
      'If I hosted this myself, would I be able to scale it?',
    )
  })

  it('leaves text that already ends in punctuation alone', () => {
    expect(closeFinalSentence('Done.')).toBe('Done.')
    expect(closeFinalSentence('Really?')).toBe('Really?')
    expect(closeFinalSentence('')).toBe('')
  })
})
