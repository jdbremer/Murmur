import { NUB, PILL, type RibbonWave } from './visual'

/**
 * Turning a 30 Hz amplitude stream into a 60 fps waveform (PLAN §2.1).
 *
 * All pure and clock-injected, so it can be tested without a display or a
 * microphone:
 *
 *  - {@link LevelEnvelope} smooths between the levels that actually arrive.
 *    Attack is fast and decay is slow, which is how every VU meter since the
 *    1930s has behaved and the reason a waveform reads as "voice" rather than
 *    as "noise": a syllable should hit instantly and fall away.
 *  - {@link spectrumHeight} and {@link rippleRise} are the two drawings the
 *    pill and the corner orb share: the live bars (rays, in the orb) and the
 *    transcribing ripple.
 */

/** Time constant for a rising level — a syllable must land immediately. */
export const ATTACK_MS = 45
/** Time constant for a falling level — the tail is what makes it look alive. */
export const DECAY_MS = 260

/**
 * Exponential smoothing with separate attack and decay rates.
 *
 * `advance(dtMs)` is frame-rate independent: the same input produces the same
 * curve whether it is stepped at 60 fps, at 30 fps, or in one jump — which is
 * what makes it testable and what keeps the waveform honest on a busy machine.
 */
export class LevelEnvelope {
  #value: number
  #target: number

  constructor(initial = 0) {
    this.#value = clamp01(initial)
    this.#target = this.#value
  }

  get value(): number {
    return this.#value
  }

  get target(): number {
    return this.#target
  }

  /** A new measurement from `audio.level`. */
  push(level: number): void {
    this.#target = clamp01(level)
  }

  /** Advance by `dtMs` milliseconds and return the new value. */
  advance(dtMs: number): number {
    if (!(dtMs > 0)) return this.#value
    const rising = this.#target > this.#value
    const timeConstant = rising ? ATTACK_MS : DECAY_MS
    // 1 - e^(-dt/τ): the fraction of the remaining distance covered.
    const alpha = 1 - Math.exp(-dtMs / timeConstant)
    this.#value += (this.#target - this.#value) * alpha
    // Stop asymptoting forever; below a 60th of a pixel nobody can tell.
    if (Math.abs(this.#target - this.#value) < 0.0005) this.#value = this.#target
    return this.#value
  }

  reset(value = 0): void {
    this.#value = clamp01(value)
    this.#target = this.#value
  }
}

/**
 * The pill's live spectrum — a row of rounded bars, tallest in the middle
 * (PLAN §2.1 "Island").
 *
 * One bar's height for one frame. `jitter` (0.5..1, refreshed by the renderer
 * every ~100 ms per bar) is what makes the row read as a voice with texture
 * rather than one number drawn eleven times; the bell (`1 − 0.6·d²`) keeps the
 * shape a swell in the middle that tapers into the glass.
 *
 * **Silence is a still row of dots.** At `level` 0 every bar is exactly
 * {@link PILL}`.barMin`, whatever the jitter says, so a pause in speech is
 * perfectly motionless — nothing to catch the eye while you think.
 *
 * Pure. Heights are in pixels.
 */
export function spectrumHeight(
  level: number,
  index: number,
  count: number = PILL.bars,
  jitter = 1,
): number {
  const half = Math.max(1, (count - 1) / 2)
  const distance = Math.min(1, Math.abs(index - half) / half)
  const bell = 1 - 0.6 * distance * distance
  const drive = Math.pow(clamp01(level), 0.8) * bell * clamp01(jitter) * 1.3
  return PILL.barMin + (PILL.barMax - PILL.barMin) * clamp01(drive)
}

/**
 * Transcribing: the spectrum's bars have settled into dots, and a ripple runs
 * through them left to right (PLAN §2.1 "the light is continuous").
 *
 * The same objects as the spectrum, so listening → transcribing is the bars
 * *sitting down* rather than one drawing swapped for another. The result is
 * 0..1: how far the ripple is lifting this dot right now — the renderer turns
 * it into both height and brightness. The peak is sharp (`sin⁶`), so at any
 * moment only two or three dots are lit and the rest rest.
 *
 * Pure and clock-injected.
 */
export function rippleRise(elapsedMs: number, index: number): number {
  const phase = (elapsedMs / 1000) * 2 * Math.PI * PILL.rippleHz - index * PILL.ripplePhase
  return Math.pow(Math.max(0, Math.sin(phase)), 6)
}

/**
 * The corner orb's rays are the pill's bars laid along a radius: how far a ray
 * reaches past its dot for a bar `height` px tall. Silence (`PILL.barMin`) is
 * 0 — a dot, exactly as the pill's silent bar is.
 */
export function rayReach(height: number): number {
  return clamp01((height - PILL.barMin) / (PILL.barMax - PILL.barMin)) * NUB.rayMaxLength
}

/**
 * Ray `index`'s angle in radians, measured up from the bottom edge: the fan
 * spread evenly across `NUB.spanStartDegrees`..`spanEndDegrees`, first ray
 * nearest the bottom edge.
 */
export function rayAngle(index: number, count: number = NUB.rays): number {
  const t = count <= 1 ? 0.5 : index / (count - 1)
  const degrees = NUB.spanStartDegrees + (NUB.spanEndDegrees - NUB.spanStartDegrees) * t
  return (degrees * Math.PI) / 180
}

/**
 * One Ribbon wave's vertical offset at `u` (0..1 along the capsule), in px.
 *
 * A sine under a bell, `(4 / (4 + x⁴))⁴` over x ∈ [−2, 2]: full in the
 * middle, effectively zero at both ends, so the wave emerges from the glass
 * instead of being clipped by it. `amplitude` 0 is exactly flat. Pure and
 * clock-injected (`t` in seconds).
 */
export function ribbonOffset(wave: RibbonWave, u: number, t: number, amplitude: number): number {
  if (!(amplitude > 0)) return 0
  const x = -2 + 4 * Math.min(1, Math.max(0, u))
  const bell = (4 / (4 + x ** 4)) ** 4
  return (
    amplitude *
    wave.weight *
    bell *
    Math.sin(wave.frequency * x * Math.PI * 1.4 + t * wave.speed + wave.phase)
  )
}

/**
 * The Ribbon's thread bending into the ✓: three points, relative to the
 * capsule's centre, from a straight line `half` px either side (progress 0)
 * to a small tick (progress 1). The middle point is the tick's elbow.
 */
export function tickPoints(progress: number, half: number): Array<[number, number]> {
  const p = Math.min(1, Math.max(0, progress))
  const reach = half * (1 - p)
  return [
    [-reach - 5.5 * p, 0.5 * p],
    [-1.8 * p, 4.1 * p],
    [reach + 6.2 * p, -4.1 * p],
  ]
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}
