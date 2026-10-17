/**
 * A damped spring, parameterised the way SwiftUI's `.spring(response:
 * dampingFraction:)` is (PLAN §2.1 "the pill moves like an object").
 *
 * The pill used to morph on CSS transitions: a fixed curve over a fixed time,
 * restarted from zero whenever the target changed. That is exactly what made a
 * key-up mid-morph look like a hiccup — the capsule stopped dead and set off
 * again on a fresh curve. A spring keeps its velocity across a change of
 * target, so an interrupted morph *bends* towards the new size instead.
 *
 * Pure and clock-injected: `step(dt)` advances by `dt` seconds, sub-stepped so
 * the result does not depend on the frame rate (a 120 Hz display and a stalled
 * 15 fps frame land on the same curve). Unit mass, so
 *
 *   stiffness = (2π / response)²
 *   damping   = 4π · dampingFraction / response
 *
 * `response` is roughly the time to settle; `dampingFraction` below 1 overshoots
 * (1 is critically damped, the fastest with no overshoot).
 */
export interface SpringTuning {
  /** Seconds — the period of the undamped oscillation. */
  response: number
  /** 0..1 underdamped, 1 critical, >1 overdamped. */
  damping: number
}

/** Sub-step size. Small enough that a stiff shake spring stays stable. */
const STEP_S = 0.004
/**
 * How close counts as there: a fiftieth of a pixel (or of full opacity), and
 * barely moving. Tighter buys nothing anyone can see and keeps the frame loop
 * running for another quarter-second of invisible asymptote.
 */
const REST_DISTANCE = 0.02
const REST_VELOCITY = 0.05

export class Spring {
  #value: number
  #target: number
  #velocity = 0
  #stiffness = 0
  #friction = 0

  constructor(value: number, tuning: SpringTuning) {
    this.#value = value
    this.#target = value
    this.tune(tuning)
  }

  get value(): number {
    return this.#value
  }

  get target(): number {
    return this.#target
  }

  get velocity(): number {
    return this.#velocity
  }

  /** True once the spring has come to rest exactly on its target. */
  get settled(): boolean {
    return this.#value === this.#target && this.#velocity === 0
  }

  tune({ response, damping }: SpringTuning): void {
    const period = Math.max(0.01, response)
    this.#stiffness = ((2 * Math.PI) / period) ** 2
    this.#friction = (4 * Math.PI * Math.max(0, damping)) / period
  }

  /** Aim somewhere new. The current velocity is kept — that is the point. */
  to(target: number): void {
    if (Number.isFinite(target)) this.#target = target
  }

  /** Add velocity (units per second): a shake, a push. */
  kick(velocity: number): void {
    if (Number.isFinite(velocity)) this.#velocity += velocity
  }

  /** Jump straight to `value` and stop — for Reduce Motion and first paint. */
  snap(value: number = this.#target): void {
    this.#value = value
    this.#target = value
    this.#velocity = 0
  }

  /** Advance by `dt` seconds and return the new value. */
  step(dt: number): number {
    if (!(dt > 0) || this.settled) return this.#value
    const steps = Math.min(1_000, Math.ceil(dt / STEP_S))
    const h = dt / steps
    for (let index = 0; index < steps; index += 1) {
      // Semi-implicit Euler: velocity first, then position from the new
      // velocity. Plain Euler gains energy and a stiff spring blows up.
      const force =
        -this.#stiffness * (this.#value - this.#target) - this.#friction * this.#velocity
      this.#velocity += force * h
      this.#value += this.#velocity * h
    }
    if (
      Math.abs(this.#value - this.#target) < REST_DISTANCE &&
      Math.abs(this.#velocity) < REST_VELOCITY
    ) {
      this.#value = this.#target
      this.#velocity = 0
    }
    return this.#value
  }
}
