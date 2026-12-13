import { hannWindow, melFilterbank, powerSpectrum, type MelConfig } from './featurizer'

/**
 * Log-mel frames computed as audio arrives, for the streaming transducer.
 *
 * Produces, frame for frame, what {@link computeLogMel} produces over the whole
 * recording with `normalize: 'none'`: the same pre-emphasis (carried across
 * pushes, so a chunk boundary is not a discontinuity), the same centring (the
 * `nFft / 2` zeros `torch.stft(center=True)` puts in front), the same window
 * and filterbank. Frame `k` needs samples up to `k * hop + nFft / 2`, so it is
 * emitted as soon as those exist and never revised.
 *
 * Per-utterance normalisation is the one thing a stream cannot have — it needs
 * the whole utterance's statistics — which is why only models trained without
 * it (NVIDIA's cache-aware streaming checkpoints) are run through this.
 */
export class StreamingLogMel {
  readonly #config: MelConfig
  readonly #window: Float32Array
  readonly #filters: Float32Array
  readonly #bins: number
  readonly #windowOffset: number
  /** Pre-emphasised, centre-padded signal from `#base` on. */
  #signal: Float32Array
  #length: number
  /** Index, in the padded signal, of `#signal[0]`. */
  #base = 0
  #nextFrame = 0
  #previous: number | null = null
  readonly #frame: Float32Array

  constructor(config: MelConfig) {
    if (config.normalize !== 'none') {
      throw new Error('A streaming front end cannot normalise per utterance')
    }
    this.#config = config
    this.#window = hannWindow(config.winLength, config.window)
    this.#filters = melFilterbank(config)
    this.#bins = Math.floor(config.nFft / 2) + 1
    this.#windowOffset = Math.floor((config.nFft - config.winLength) / 2)
    this.#frame = new Float32Array(config.nFft)
    // The leading half-window of zeros (`padMode: 'constant'`).
    this.#signal = new Float32Array(Math.max(4096, config.nFft * 4))
    this.#length = Math.floor(config.nFft / 2)
  }

  get nMels(): number {
    return this.#config.nMels
  }

  /** Frames produced so far. */
  get frames(): number {
    return this.#nextFrame
  }

  /** Append audio; returns the frames it completed, row-major `[frames][nMels]`. */
  push(pcm: Float32Array): Float32Array {
    this.#append(pcm)
    return this.#drain()
  }

  /**
   * The trailing half-window of zeros `torch.stft(center=True)` adds, and the
   * frames it completes. Only the frames up to `floor(samples / hop)` count as
   * valid in the reference extractor; a caller that pads with silence anyway
   * (as the streaming session does at release) can ignore the difference.
   */
  flush(): Float32Array {
    this.#reserve(Math.floor(this.#config.nFft / 2))
    this.#length += Math.floor(this.#config.nFft / 2)
    return this.#drain()
  }

  #append(pcm: Float32Array): void {
    const coefficient = this.#config.preEmphasis
    this.#reserve(pcm.length)
    for (let index = 0; index < pcm.length; index += 1) {
      const sample = pcm[index] ?? 0
      this.#signal[this.#length + index] =
        this.#previous === null ? sample : sample - coefficient * this.#previous
      this.#previous = sample
    }
    this.#length += pcm.length
  }

  #reserve(extra: number): void {
    // Drop what no future frame reads before growing.
    const keepFrom = this.#nextFrame * this.#config.hopLength - this.#base
    if (keepFrom > 0) {
      this.#signal.copyWithin(0, keepFrom, this.#length)
      this.#length -= keepFrom
      this.#base += keepFrom
    }
    if (this.#length + extra <= this.#signal.length) return
    const grown = new Float32Array(Math.max(this.#signal.length * 2, this.#length + extra))
    grown.set(this.#signal.subarray(0, this.#length))
    this.#signal = grown
  }

  #drain(): Float32Array {
    const { hopLength, nFft, nMels, winLength, logZeroGuard } = this.#config
    const end = this.#base + this.#length
    let count = 0
    while ((this.#nextFrame + count) * hopLength + nFft <= end) count += 1
    const out = new Float32Array(count * nMels)
    for (let index = 0; index < count; index += 1) {
      const start = (this.#nextFrame + index) * hopLength - this.#base
      this.#frame.fill(0)
      for (let sample = 0; sample < winLength; sample += 1) {
        this.#frame[this.#windowOffset + sample] =
          (this.#signal[start + this.#windowOffset + sample] ?? 0) * (this.#window[sample] ?? 0)
      }
      const power = powerSpectrum(this.#frame, nFft)
      for (let mel = 0; mel < nMels; mel += 1) {
        let sum = 0
        const offset = mel * this.#bins
        for (let bin = 0; bin < this.#bins; bin += 1) {
          sum += (this.#filters[offset + bin] ?? 0) * (power[bin] ?? 0)
        }
        out[index * nMels + mel] = Math.log(sum + logZeroGuard)
      }
    }
    this.#nextFrame += count
    return out
  }
}
