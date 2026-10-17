import { describe, expect, it } from 'vitest'

import { Spring } from '../src/renderer/bar/spring'
import { PILL } from '../src/renderer/bar/visual'

/** Step a spring at a fixed frame rate for `seconds`; return every value. */
function run(spring: Spring, seconds: number, fps = 60): number[] {
  const values: number[] = []
  const frames = Math.round(seconds * fps)
  for (let frame = 0; frame < frames; frame += 1) values.push(spring.step(1 / fps))
  return values
}

describe('Spring', () => {
  it('starts at rest on its own value', () => {
    const spring = new Spring(40, PILL.morph)
    expect(spring.value).toBe(40)
    expect(spring.settled).toBe(true)
    expect(spring.step(1 / 60)).toBe(40)
  })

  it('settles exactly on its target, and says so', () => {
    const spring = new Spring(40, PILL.morph)
    spring.to(144)
    run(spring, 2)
    expect(spring.value).toBe(144)
    expect(spring.velocity).toBe(0)
    expect(spring.settled).toBe(true)
  })

  it('settles in about its response time', () => {
    const spring = new Spring(0, PILL.morph)
    spring.to(100)
    const values = run(spring, 2)
    // Within a pixel of a 100 px move by ~1.5 × response: quick, not a snap.
    const firstClose = values.findIndex((value) => Math.abs(value - 100) < 1)
    expect(firstClose / 60).toBeLessThan(PILL.morph.response * 1.6)
    expect(firstClose / 60).toBeGreaterThan(PILL.morph.response * 0.4)
  })

  it('overshoots softly when underdamped, and never when critically damped', () => {
    const soft = new Spring(0, PILL.morph)
    soft.to(100)
    const peak = Math.max(...run(soft, 2))
    expect(peak).toBeGreaterThan(100)
    expect(peak).toBeLessThan(108)

    const critical = new Spring(0, PILL.glow)
    critical.to(1)
    expect(Math.max(...run(critical, 2))).toBeLessThanOrEqual(1)
  })

  it('keeps its velocity when the target moves mid-flight — the reason it exists', () => {
    const spring = new Spring(0, PILL.morph)
    spring.to(100)
    run(spring, 0.1)
    const before = spring.velocity
    expect(before).toBeGreaterThan(0)
    spring.to(50)
    // No restart from rest: the motion bends, it does not stop dead.
    expect(spring.velocity).toBe(before)
    run(spring, 2)
    expect(spring.value).toBe(50)
  })

  it('lands on the same curve whatever the frame rate', () => {
    const at60 = new Spring(0, PILL.morph)
    const at120 = new Spring(0, PILL.morph)
    const at15 = new Spring(0, PILL.morph)
    for (const spring of [at60, at120, at15]) spring.to(100)
    run(at60, 0.2, 60)
    run(at120, 0.2, 120)
    run(at15, 0.2, 15)
    expect(at120.value).toBeCloseTo(at60.value, 0)
    expect(at15.value).toBeCloseTo(at60.value, 0)
  })

  it('shakes and comes back to centre when kicked', () => {
    const shake = new Spring(0, PILL.shake)
    shake.kick(PILL.shakeKick)
    const values = run(shake, 2)
    // A visible first swing, but never a lunge.
    expect(Math.max(...values)).toBeGreaterThan(5)
    expect(Math.max(...values)).toBeLessThan(20)
    // It swings back past centre at least once: a shake, not a nudge.
    expect(Math.min(...values)).toBeLessThan(0)
    expect(shake.value).toBe(0)
    expect(shake.settled).toBe(true)
  })

  it('snaps for Reduce Motion', () => {
    const spring = new Spring(0, PILL.morph)
    spring.to(80)
    spring.step(1 / 60)
    spring.snap()
    expect(spring.value).toBe(80)
    expect(spring.settled).toBe(true)
  })

  it('ignores nonsense', () => {
    const spring = new Spring(10, PILL.morph)
    spring.to(Number.NaN)
    spring.kick(Number.POSITIVE_INFINITY)
    expect(spring.step(-1)).toBe(10)
    expect(spring.step(Number.NaN)).toBe(10)
    expect(spring.target).toBe(10)
    expect(spring.settled).toBe(true)
  })

  it('survives a long stall without blowing up', () => {
    const spring = new Spring(0, PILL.shake)
    spring.to(100)
    const value = spring.step(5)
    expect(Number.isFinite(value)).toBe(true)
    expect(value).toBeCloseTo(100, 0)
  })
})
