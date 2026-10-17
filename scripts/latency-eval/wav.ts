import { readFileSync } from 'node:fs'

/** Mono 16 kHz PCM16 WAV as float samples; other layouts are refused rather than resampled. */
export function readPcm(path: string): Float32Array {
  const wav = readFileSync(path)
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE')
    throw new Error('Expected WAV')
  let valid = false
  for (let at = 12; at + 8 <= wav.length;) {
    const tag = wav.toString('ascii', at, at + 4)
    const size = wav.readUInt32LE(at + 4)
    const start = at + 8
    if (start + size > wav.length) throw new Error('Truncated WAV')
    if (tag === 'fmt ')
      valid =
        size >= 16 &&
        wav.readUInt16LE(start) === 1 &&
        wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === 16000 &&
        wav.readUInt16LE(start + 14) === 16
    if (tag === 'data') {
      if (!valid || size % 2) throw new Error('Use mono 16 kHz PCM16 WAV')
      return Float32Array.from(
        { length: size / 2 },
        (_, i) => wav.readInt16LE(start + i * 2) / 32768,
      )
    }
    at = start + size + (size % 2)
  }
  throw new Error('WAV has no data')
}
