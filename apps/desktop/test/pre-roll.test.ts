import { describe, expect, it } from 'vitest'

import { PreRollBuffer } from '../src/main/audio/buffer'

/** The rolling pre-roll ring, and its refusal to hand over stale audio (finding 31). */
describe('PreRollBuffer', () => {
  it('keeps only the newest window of samples', () => {
    const buffer = new PreRollBuffer(4, () => 0)
    buffer.push(new Float32Array([1, 2, 3]))
    buffer.push(new Float32Array([4, 5, 6]))
    expect([...buffer.snapshot()]).toEqual([3, 4, 5, 6])
  })

  it('hands over nothing from a stream that ended long ago', () => {
    let now = 0
    const buffer = new PreRollBuffer(16, () => now)
    buffer.push(new Float32Array([1, 2]))
    now = 3 * 60 * 60 * 1000
    expect(buffer.snapshot(1_000)).toHaveLength(0)
  })

  it('drops only the stale part when old and new audio share the ring', () => {
    let now = 0
    const buffer = new PreRollBuffer(16, () => now)
    buffer.push(new Float32Array([1, 2]))
    now = 10_000
    buffer.push(new Float32Array([3, 4]))
    expect([...buffer.snapshot(1_000)]).toEqual([3, 4])
  })
})
