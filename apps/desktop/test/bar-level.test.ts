import { describe, expect, it } from 'vitest'

import {
  ATTACK_MS,
  DECAY_MS,
  LevelEnvelope,
  rayAngle,
  rayReach,
  ribbonOffset,
  rippleRise,
  spectrumHeight,
  tickPoints,
} from '../src/renderer/bar/level'
import { NUB, PILL, PILL_LOOKS, RIBBON } from '../src/renderer/bar/visual'

describe('LevelEnvelope', () => {
  it('starts silent', () => {
    expect(new LevelEnvelope().value).toBe(0)
  })

  it('rises faster than it falls — attack fast, decay smooth (PLAN §2.1)', () => {
    const rising = new LevelEnvelope(0)
    rising.push(1)
    const gained = rising.advance(50)

    const falling = new LevelEnvelope(1)
    falling.push(0)
    const lost = 1 - falling.advance(50)

    expect(gained).toBeGreaterThan(lost)
    expect(ATTACK_MS).toBeLessThan(DECAY_MS)
  })

  it('reaches ~63% of the step in one time constant', () => {
    const envelope = new LevelEnvelope(0)
    envelope.push(1)
    expect(envelope.advance(ATTACK_MS)).toBeCloseTo(1 - Math.exp(-1), 3)
  })

  it('is frame-rate independent: many small steps match one big one', () => {
    const stepped = new LevelEnvelope(0)
    stepped.push(1)
    for (let index = 0; index < 10; index += 1) stepped.advance(10)

    const jumped = new LevelEnvelope(0)
    jumped.push(1)
    jumped.advance(100)

    expect(stepped.value).toBeCloseTo(jumped.value, 6)
  })

  it('settles exactly on the target instead of asymptoting forever', () => {
    const envelope = new LevelEnvelope(0)
    envelope.push(0.5)
    envelope.advance(10_000)
    expect(envelope.value).toBe(0.5)
  })

  it('clamps whatever the stream sends', () => {
    const envelope = new LevelEnvelope()
    envelope.push(9)
    expect(envelope.target).toBe(1)
    envelope.push(-3)
    expect(envelope.target).toBe(0)
    envelope.push(Number.NaN)
    expect(envelope.target).toBe(0)
  })

  it('ignores non-positive time steps', () => {
    const envelope = new LevelEnvelope(0.25)
    envelope.push(1)
    expect(envelope.advance(0)).toBe(0.25)
    expect(envelope.advance(-16)).toBe(0.25)
  })
})

describe("spectrumHeight — the pill's live bars", () => {
  it('is a still row of dots in silence, whatever the jitter says', () => {
    // A pause in speech must be perfectly motionless: every bar exactly the
    // minimum, so nothing catches the eye while you think.
    for (let index = 0; index < PILL.bars; index += 1) {
      for (const jitter of [0.5, 0.73, 1]) {
        expect(spectrumHeight(0, index, PILL.bars, jitter)).toBe(PILL.barMin)
      }
    }
  })

  it('stays inside the capsule at every level', () => {
    for (const level of [0, 0.3, 0.7, 1, 4, -2, Number.NaN]) {
      for (let index = 0; index < PILL.bars; index += 1) {
        const height = spectrumHeight(level, index, PILL.bars, 1)
        expect(height).toBeGreaterThanOrEqual(PILL.barMin)
        expect(height).toBeLessThanOrEqual(PILL.barMax)
      }
    }
  })

  it('swells with the voice', () => {
    const middle = (PILL.bars - 1) / 2
    expect(spectrumHeight(0.9, middle)).toBeGreaterThan(spectrumHeight(0.3, middle))
    expect(spectrumHeight(0.3, middle)).toBeGreaterThan(PILL.barMin)
  })

  it('is tallest in the middle and tapers into the glass', () => {
    const level = 0.5
    const middle = (PILL.bars - 1) / 2
    expect(spectrumHeight(level, middle)).toBeGreaterThan(spectrumHeight(level, 0))
    expect(spectrumHeight(level, 0)).toBeCloseTo(spectrumHeight(level, PILL.bars - 1), 9)
  })

  it('takes its texture from the jitter', () => {
    const middle = (PILL.bars - 1) / 2
    expect(spectrumHeight(0.5, middle, PILL.bars, 0.5)).toBeLessThan(
      spectrumHeight(0.5, middle, PILL.bars, 1),
    )
  })
})

describe('rippleRise — the transcribing ripple', () => {
  it('stays between rest and fully lifted', () => {
    for (let t = 0; t < 3_000; t += 37) {
      for (let index = 0; index < PILL.bars; index += 1) {
        const rise = rippleRise(t, index)
        expect(rise).toBeGreaterThanOrEqual(0)
        expect(rise).toBeLessThanOrEqual(1)
      }
    }
  })

  it('lifts only a few dots at a time', () => {
    // A sharp crest: a ripple, not the whole row breathing together.
    for (const t of [0, 250, 600, 900]) {
      const lifted = Array.from({ length: PILL.bars }, (_, index) => rippleRise(t, index)).filter(
        (rise) => rise > 0.5,
      )
      expect(lifted.length).toBeLessThanOrEqual(3)
    }
  })

  it('travels left to right', () => {
    // Find the crest's dot a moment apart: it must have moved right.
    const crest = (t: number): number => {
      const rises = Array.from({ length: PILL.bars }, (_, index) => rippleRise(t, index))
      return rises.indexOf(Math.max(...rises))
    }
    const start = 1000 / PILL.rippleHz / 4 + 1_000 / PILL.rippleHz
    expect(crest(start + 120)).toBeGreaterThan(crest(start))
  })
})

describe("ribbonOffset — the Ribbon look's waves", () => {
  it('is exactly flat with no amplitude, whatever the clock says', () => {
    for (const wave of RIBBON.waves) {
      for (const t of [0, 0.4, 7.7]) {
        for (let u = 0; u <= 1; u += 0.1) expect(ribbonOffset(wave, u, t, 0)).toBe(0)
      }
    }
  })

  it('stays inside its amplitude, and vanishes at both ends', () => {
    for (const wave of RIBBON.waves) {
      for (let u = 0; u <= 1; u += 0.02) {
        expect(Math.abs(ribbonOffset(wave, u, 1.3, 8))).toBeLessThanOrEqual(8 * wave.weight + 1e-9)
      }
      expect(Math.abs(ribbonOffset(wave, 0, 1.3, 8))).toBeLessThan(0.05)
      expect(Math.abs(ribbonOffset(wave, 1, 1.3, 8))).toBeLessThan(0.05)
    }
  })

  it('keeps every wave inside the capsule at full voice', () => {
    const peak = RIBBON.restAmplitude + RIBBON.voiceAmplitude
    for (const wave of RIBBON.waves)
      expect(peak * wave.weight).toBeLessThan(PILL_LOOKS.ribbon.height / 2)
  })

  it('moves: the same wave is somewhere else a moment later', () => {
    const wave = RIBBON.waves[0]!
    expect(ribbonOffset(wave, 0.5, 0, 6)).not.toBeCloseTo(ribbonOffset(wave, 0.5, 0.3, 6), 3)
  })
})

describe('tickPoints — the thread bending into the ✓', () => {
  it('starts as a straight thread `half` either side', () => {
    expect(tickPoints(0, 50)).toEqual([
      [-50, 0],
      [-0, 0],
      [50, -0],
    ])
  })

  it('ends as a small tick: down to the elbow, then up and further right', () => {
    const [start, elbow, end] = tickPoints(1, 50)
    expect(elbow![1]).toBeGreaterThan(start![1])
    expect(end![1]).toBeLessThan(start![1])
    expect(end![0] - elbow![0]).toBeGreaterThan(elbow![0] - start![0])
    // Small enough to sit in the 24 px capsule.
    for (const [, y] of [start!, elbow!, end!]) expect(Math.abs(y)).toBeLessThan(6)
  })

  it('clamps its progress', () => {
    expect(tickPoints(-1, 40)).toEqual(tickPoints(0, 40))
    expect(tickPoints(2, 40)).toEqual(tickPoints(1, 40))
  })
})

describe("rayReach — the corner orb's spectrum, as rays", () => {
  it('is a dot in silence, exactly as the pill bar is', () => {
    expect(rayReach(PILL.barMin)).toBe(0)
    for (let index = 0; index < NUB.rays; index += 1) {
      expect(rayReach(spectrumHeight(0, index, NUB.rays, 0.9))).toBe(0)
    }
  })

  it('reaches its full length at the pill bar’s full height, and no further', () => {
    expect(rayReach(PILL.barMax)).toBe(NUB.rayMaxLength)
    expect(rayReach(PILL.barMax * 4)).toBe(NUB.rayMaxLength)
    expect(rayReach(-10)).toBe(0)
  })

  it('swells in the middle of the fan, like the pill swells in the middle', () => {
    const middle = (NUB.rays - 1) / 2
    const reach = (index: number): number => rayReach(spectrumHeight(0.7, index, NUB.rays, 1))
    expect(reach(middle)).toBeGreaterThan(reach(0))
    expect(reach(middle)).toBeGreaterThan(reach(NUB.rays - 1))
  })
})

describe('rayAngle — the fan', () => {
  const degrees = (radians: number): number => (radians * 180) / Math.PI

  it('spans the fan from the bottom edge up the side', () => {
    expect(degrees(rayAngle(0))).toBeCloseTo(NUB.spanStartDegrees, 9)
    expect(degrees(rayAngle(NUB.rays - 1))).toBeCloseTo(NUB.spanEndDegrees, 9)
  })

  it('is symmetric about the diagonal, so mirroring it for the other corner is invisible', () => {
    for (let index = 0; index < NUB.rays; index += 1) {
      const mirrored = rayAngle(NUB.rays - 1 - index)
      expect(degrees(rayAngle(index)) + degrees(mirrored)).toBeCloseTo(90, 9)
    }
  })

  it('keeps the pill’s gap between neighbouring dots', () => {
    // Where the rays start is where they are closest: the arc between two
    // neighbouring dots' centres, less a dot, must leave a gap you can see.
    const step = rayAngle(1) - rayAngle(0)
    const gap = NUB.fanRadius * step - NUB.rayWidth
    expect(gap).toBeGreaterThanOrEqual(2)
  })
})
