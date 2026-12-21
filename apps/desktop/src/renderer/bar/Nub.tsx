import { useLayoutEffect, useRef, useState } from 'react'

import type { BarCorner, DictationEvent } from '@murmur/shared'

import { LevelEnvelope, rayAngle, rayReach, rippleRise, spectrumHeight } from './level'
import { DORMANT_OPACITY, Glyph, LIGHT_LINGER_MS, QueueDots } from './Pill'
import { Spring } from './spring'
import { NUB, PILL, PILL_COLOR, PILL_IRIDESCENCE, type NubVisual } from './visual'

/**
 * The corner orb — the alternative to the bottom-centre pill, in the pill's
 * Island language (PLAN §2.1; geometry and reasoning in {@link NUB}).
 *
 * A true-black quarter-disc pinned into a bottom corner of the screen, reading
 * as a small round object sitting *behind* the panel with only its edge
 * showing. It runs the pill's states with the pill's drawings, bent around the
 * corner: the spectrum fans out as rays, the ripple runs along them, a named
 * step shows its glyph, the ✓ draws itself, an error shakes its label. The
 * iridescent light lights the arc and blooms on the desktop round the corner,
 * only while it can hear you.
 *
 * The shape is one CSS declaration. `border-radius: 0 100% 0 0` on a square
 * rounds its top-right corner by the full width and height, which carves the
 * square down to exactly the quarter-disc centred on its bottom-left corner —
 * and that corner is the corner of the screen. The mirror image
 * (`100% 0 0 0`) does the other side.
 *
 * As in the pill, React renders the structure and {@link NubEngine} writes
 * every per-frame value — the radius spring, the light, the rays — straight
 * onto the DOM from one `requestAnimationFrame` loop that stops at rest.
 * Everything interactive (the hover cluster, the mic menu) lives in Bar.tsx
 * and is shared between the two shapes.
 */
export interface NubProps {
  visual: NubVisual
  /** The state being shown — mirrored onto `data-state` for tooling. */
  state: DictationEvent['state']
  corner: BarCorner
  /** Live 0..1 microphone level; read every frame, never rendered. */
  levelRef: React.RefObject<number>
  reducedMotion: boolean
  /** The orb element — Bar.tsx hit-tests the pointer against it. */
  orbRef: React.RefObject<HTMLDivElement | null>
  /** Hide the error label while the cluster is up; the buttons win the space. */
  clusterUp: boolean
  /** Brighten the light for a beat as listening starts (settings: barFlourish). */
  flourish: boolean
  /** The start-up rehearsal's ghost: no role, no test id, invisible to tooling. */
  rehearsal?: boolean
}

export function Nub({
  visual,
  state,
  corner,
  levelRef,
  reducedMotion,
  orbRef,
  clusterUp,
  flourish,
  rehearsal = false,
}: NubProps): React.JSX.Element {
  const [engine] = useState(() => new NubEngine(visual, levelRef))
  const bloomRef = useRef<HTMLSpanElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rimRef = useRef<HTMLSpanElement | null>(null)
  const trayRef = useRef<HTMLDivElement | null>(null)

  // The error label outlives its state by a beat, so it fades with the light
  // instead of blanking on the frame the state changes (as the pill's does).
  const [shownLabel, setShownLabel] = useState(visual.label)
  if (visual.label && visual.label !== shownLabel) setShownLabel(visual.label)

  useLayoutEffect(() => {
    const orb = orbRef.current
    const bloom = bloomRef.current
    const canvas = canvasRef.current
    const rim = rimRef.current
    const tray = trayRef.current
    if (!orb || !bloom || !canvas || !rim || !tray) return
    engine.attach({ orb, bloom, canvas, rim, tray }, corner)
    return () => engine.detach()
  }, [engine, orbRef, corner])

  useLayoutEffect(() => {
    engine.update(visual, reducedMotion, flourish)
  }, [engine, visual, reducedMotion, flourish])

  const left = corner === 'bottomLeft'
  /** Pin `distance` px in from the screen edge this corner is on. */
  const side = (distance: number | string): React.CSSProperties =>
    left ? { left: distance } : { right: distance }
  const square = (box: { size: number }): React.CSSProperties => ({
    width: box.size,
    height: box.size,
  })
  // The corner the disc is centred on is the one it must *not* round.
  const radius = left ? '0 100% 0 0' : '100% 0 0 0'
  // The rim's turning disc sits off-centre, near the disc's centroid: see
  // NUB.rimCentre. The rim span is a circle centred on the screen corner, so
  // its centre is that corner, at 50% / 50%.
  const rimOffset = NUB.rimCentre - (left ? 0 : 2 * NUB.rimCentre)
  const { shape } = visual

  return (
    <>
      {/* The bloom: the rim's light falling on the desktop round the corner.
          Centred on the screen corner; the three quarters that fall off the
          screen are clipped where nobody can see the cut. */}
      <span
        ref={bloomRef}
        aria-hidden="true"
        className="nub-bloom"
        data-tone={visual.tone ?? undefined}
        style={{ bottom: -NUB.bloomDisc / 2, ...side(-NUB.bloomDisc / 2) }}
      >
        <span className="pill-bloom-iri" style={{ background: PILL_IRIDESCENCE }} />
        <span className="pill-bloom-tint" />
      </span>

      {/* The error label. Text does not fit inside a quarter-disc, so it rides
          in a capsule of the pill's black above the orb, and shakes as the
          pill does. It yields to the cluster: a user reaching for Cancel
          mid-error wants the button, not to be told again what went wrong. */}
      <div
        ref={trayRef}
        aria-hidden="true"
        className="nub-tray-anchor"
        style={{ bottom: NUB.activeRadius + NUB.trayGap, ...side(10) }}
      >
        <div className="nub-tray" data-on={shape === 'message' && !clusterUp ? 'true' : undefined}>
          {shownLabel}
        </div>
      </div>

      <div
        ref={orbRef}
        data-testid={rehearsal ? undefined : 'bar-nub'}
        data-state={state}
        data-shape={shape}
        data-corner={corner}
        data-lit={visual.lit ? 'true' : undefined}
        data-recording={visual.recording ? 'true' : undefined}
        role={rehearsal ? undefined : 'status'}
        aria-live={rehearsal ? undefined : visual.announce ? 'polite' : 'off'}
        aria-label={rehearsal ? undefined : visual.ariaLabel}
        className="nub-orb"
        style={{ bottom: 0, ...side(0), borderRadius: radius }}
      >
        {/* The hairline and the rim are circles centred on the screen corner,
            twice the orb's size and clipped by it, so they trace the arc and
            never the two straight edges lying along the bezel. */}
        <span aria-hidden="true" className="nub-edge" style={side('-100%')} />
        <span ref={rimRef} aria-hidden="true" className="nub-rim" style={side('-100%')}>
          <span
            className="nub-rim-iri"
            style={{
              background: PILL_IRIDESCENCE,
              left: `calc(50% + ${rimOffset - NUB.rimDisc / 2}px)`,
              top: `calc(50% - ${NUB.rimCentre + NUB.rimDisc / 2}px)`,
            }}
          />
        </span>

        {/* The canvas only ever draws the bottom-left case, its origin the
            canvas's own bottom-left pixel. For the other corner it is pinned
            right and flipped about its own centre, which carries that origin
            across to its right edge — the screen corner. (Flipped about the
            pinned edge instead, the whole fan lands outside the orb.) The
            rays are symmetric about the diagonal, so the mirror is invisible
            but for the ripple, which still runs up from the bottom edge. */}
        <canvas
          ref={canvasRef}
          aria-hidden="true"
          className="nub-canvas"
          style={{ ...side(0), transform: left ? undefined : 'scaleX(-1)' }}
        />

        <span
          aria-hidden="true"
          className="nub-badge"
          style={{ bottom: NUB.badge.y, ...side(NUB.badge.x), ...square(NUB.badge) }}
        >
          <Glyph kind="lock" on={visual.badge === 'handsFree'} colour={PILL_COLOR.handsFree} />
          <Glyph kind="pen" on={visual.badge === 'command'} colour={PILL_COLOR.command} />
        </span>

        <QueueDots
          queue={visual.queue}
          className="nub-queue"
          style={{ bottom: NUB.queue.y, height: NUB.queue.height, ...side(NUB.queue.x) }}
        />

        <span
          aria-hidden="true"
          className="nub-mark"
          style={{ bottom: NUB.mark.inset, ...side(NUB.mark.inset), ...square(NUB.mark) }}
        >
          <Glyph kind="sparkle" on={visual.glyph === 'sparkle'} colour={PILL_COLOR.ink} />
          <Glyph kind="pen" on={visual.glyph === 'pen'} colour={PILL_COLOR.command} />
          <Glyph kind="warning" on={visual.glyph === 'warning'} colour={PILL_COLOR.error} />
          <svg
            viewBox="0 0 24 24"
            className="pill-check"
            data-on={shape === 'check' ? 'true' : undefined}
          >
            <path d="M5.5 12.6l4.1 4.1L18.6 7.6" pathLength={1} />
          </svg>
        </span>

        {visual.recording ? (
          <span
            title="Recording this meeting"
            className="nub-rec"
            style={{
              bottom: NUB.recordingLight.y,
              ...side(NUB.recordingLight.x),
              ...square(NUB.recordingLight),
            }}
          />
        ) : null}
      </div>
    </>
  )
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

interface EngineElements {
  orb: HTMLDivElement
  bloom: HTMLSpanElement
  canvas: HTMLCanvasElement
  rim: HTMLSpanElement
  tray: HTMLDivElement
}

interface RayState {
  /** How far past its dot the ray reaches, in px (0 = a dot). */
  reach: number
  alpha: number
  jitter: number
  /** When this ray next draws a new jitter, in rAF time. */
  next: number
}

/**
 * Everything that moves, moved imperatively — the pill's `PillEngine`, bent
 * round a corner. One instance per mounted orb.
 */
class NubEngine {
  readonly #radius: Spring
  readonly #shake = new Spring(0, PILL.shake)
  readonly #glow = new Spring(0, PILL.glow)
  readonly #envelope = new LevelEnvelope()
  readonly #levelRef: React.RefObject<number>
  readonly #rays: RayState[] = Array.from({ length: NUB.rays }, () => ({
    reach: 0,
    alpha: 0,
    jitter: 1,
    next: 0,
  }))

  #visual: NubVisual
  #reduced = false
  #elements: EngineElements | null = null
  #context: CanvasRenderingContext2D | null = null
  #spins: Animation[] = []
  #spinTimer: ReturnType<typeof setTimeout> | null = null
  #frame = 0
  #last = 0
  #reducedClock = 0
  /** When the current spectrum / ripple began, in rAF time (0 = not yet). */
  #since = 0

  constructor(visual: NubVisual, levelRef: React.RefObject<number>) {
    this.#visual = visual
    this.#levelRef = levelRef
    this.#radius = new Spring(visual.radius, PILL.morph)
  }

  attach(elements: EngineElements, corner: BarCorner): void {
    this.#elements = elements
    const { canvas } = elements
    const ratio = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
    canvas.width = Math.round(NUB.canvas * ratio)
    canvas.height = Math.round(NUB.canvas * ratio)
    canvas.style.width = `${NUB.canvas}px`
    canvas.style.height = `${NUB.canvas}px`
    this.#context = canvas.getContext('2d')
    this.#context?.scale(ratio, ratio)

    // The light turns on the compositor, as the pill's does. The right-hand
    // corner turns the other way, so the two corners are true mirror images.
    const turns = corner === 'bottomLeft' ? 1 : -1
    const turn = (element: Element | null, ms: number): Animation | null =>
      element?.animate([{ transform: 'rotate(0turn)' }, { transform: `rotate(${turns}turn)` }], {
        duration: ms,
        iterations: Infinity,
      }) ?? null
    this.#spins = [
      turn(elements.rim.firstElementChild, PILL.rimTurnMs),
      turn(elements.bloom.firstElementChild, PILL.bloomTurnMs),
    ].filter((animation): animation is Animation => animation !== null)
    for (const spin of this.#spins) spin.pause()

    this.#paint(true)
    this.#light()
    this.#wake()
  }

  detach(): void {
    if (this.#frame) cancelAnimationFrame(this.#frame)
    this.#frame = 0
    this.#last = 0
    if (this.#spinTimer) clearTimeout(this.#spinTimer)
    for (const spin of this.#spins) spin.cancel()
    this.#spins = []
    this.#elements = null
    this.#context = null
  }

  update(visual: NubVisual, reduced: boolean, flourish: boolean): void {
    const previous = this.#visual
    this.#visual = visual
    this.#reduced = reduced
    this.#radius.to(visual.radius)

    if (visual.shape !== previous.shape) this.#since = 0
    // The flourish: the light comes on a little brighter than it settles.
    if (visual.shape === 'spectrum' && previous.shape !== 'spectrum' && flourish && !reduced) {
      this.#glow.kick(3.2)
    }
    if (visual.shape === 'message' && previous.shape !== 'message' && !reduced) {
      this.#shake.kick(PILL.shakeKick)
    }
    if (reduced) {
      this.#radius.snap()
      this.#shake.snap(0)
    }
    this.#light()
    this.#wake()
  }

  /** Play the rim and bloom while lit; stop them once their fade has finished. */
  #light(): void {
    if (this.#spinTimer) clearTimeout(this.#spinTimer)
    this.#spinTimer = null
    const elements = this.#elements
    if (!elements) return
    const lit = this.#visual.lit
    elements.rim.style.opacity = lit ? '1' : String(DORMANT_OPACITY)
    if (lit && !this.#reduced) {
      for (const spin of this.#spins) spin.play()
      return
    }
    // Keep turning through the fade-out, then park: nothing animates at rest.
    this.#spinTimer = setTimeout(
      () => {
        for (const spin of this.#spins) spin.pause()
      },
      lit ? 0 : LIGHT_LINGER_MS,
    )
  }

  #wake(): void {
    if (!this.#frame && this.#elements) this.#frame = requestAnimationFrame(this.#tick)
  }

  readonly #tick = (now: number): void => {
    this.#frame = 0
    const dt = this.#last === 0 ? 1 / 60 : Math.min(0.064, (now - this.#last) / 1000)
    this.#last = now
    if (this.#since === 0) this.#since = now

    // Reduce Motion: the radius has already snapped; the rays still follow
    // the voice, but only a few times a second.
    let draw = true
    if (this.#reduced) {
      this.#reducedClock += dt * 1000
      draw = this.#reducedClock >= PILL.reducedMotionFrameMs
      if (draw) this.#reducedClock = 0
    }

    if (this.#paint(draw, dt, now)) {
      this.#frame = requestAnimationFrame(this.#tick)
    } else {
      // At rest. The next state change wakes the loop again.
      this.#last = 0
    }
  }

  /** Write one frame. Returns whether anything is still moving. */
  #paint(draw: boolean, dt = 0, now = performance.now()): boolean {
    const elements = this.#elements
    if (!elements) return false
    const visual = this.#visual

    const radius = this.#radius.step(dt)
    const shake = this.#shake.step(dt)
    const { orb, bloom, tray } = elements
    orb.style.width = `${radius.toFixed(2)}px`
    orb.style.height = `${radius.toFixed(2)}px`
    tray.style.transform = shake === 0 ? '' : `translateX(${shake.toFixed(2)}px)`

    this.#envelope.push(visual.shape === 'spectrum' ? (this.#levelRef.current ?? 0) : 0)
    const level = this.#envelope.advance(dt * 1000)

    // The light, exactly as the pill's: lit, a floor and the voice on top; a
    // ✓ or an error, the tint layer runs its own curve in CSS.
    const glowTarget = visual.lit
      ? this.#reduced
        ? 0.45
        : 0.3 + 0.55 * level
      : visual.tone
        ? 1
        : 0
    this.#glow.to(glowTarget)
    const glow = this.#reduced ? (this.#glow.snap(glowTarget), glowTarget) : this.#glow.step(dt)
    const scale = ((radius + NUB.bloomSpread) / (NUB.bloomDisc / 2)) * (1 + 0.25 * level)
    bloom.style.opacity = Math.min(1, Math.max(DORMANT_OPACITY, glow)).toFixed(3)
    bloom.style.transform = `scale(${scale.toFixed(4)})`

    const raysMoving = draw ? this.#drawRays(level, dt, now) : true
    const springsMoving = !(this.#radius.settled && this.#shake.settled && this.#glow.settled)
    const live = visual.shape === 'spectrum' || visual.shape === 'ripple'
    return springsMoving || raysMoving || live
  }

  /** The spectrum / ripple, as rays. Returns whether any ray is still on its way. */
  #drawRays(level: number, dt: number, now: number): boolean {
    const context = this.#context
    if (!context) return false
    const { shape } = this.#visual
    const count = this.#rays.length
    const width = NUB.rayWidth
    const ms = dt * 1000
    let moving = false

    context.clearRect(0, 0, NUB.canvas, NUB.canvas)
    context.fillStyle = PILL_COLOR.ink
    this.#rays.forEach((ray, index) => {
      let target = 0
      let alpha = 0
      if (shape === 'spectrum') {
        if (now >= ray.next) {
          ray.jitter = 0.5 + Math.random() * 0.5
          ray.next = now + 60 + Math.random() * 90
        }
        target = rayReach(spectrumHeight(level, index, count, ray.jitter))
        alpha = 1
      } else if (shape === 'ripple') {
        const rise = this.#reduced ? 0 : rippleRise(now - this.#since, index)
        target = NUB.rippleLift * rise
        alpha = this.#reduced ? 0.7 : 0.38 + 0.62 * rise
      }

      if (this.#reduced) {
        ray.reach = target
        ray.alpha = alpha
      } else {
        // The pill's attack/decay asymmetry, per ray.
        const tau = target > ray.reach ? 40 : 120
        ray.reach += (target - ray.reach) * (1 - Math.exp(-ms / tau))
        ray.alpha += (alpha - ray.alpha) * (1 - Math.exp(-ms / 90))
        if (Math.abs(target - ray.reach) < 0.05) ray.reach = target
        if (Math.abs(alpha - ray.alpha) < 0.01) ray.alpha = alpha
        if (ray.reach !== target || ray.alpha !== alpha) moving = true
      }

      if (ray.alpha <= 0) return
      // Polar: the origin is the screen corner, the canvas's bottom-left
      // pixel, and a ray is a rounded bar lying along its angle.
      context.globalAlpha = ray.alpha
      context.save()
      context.translate(0, NUB.canvas)
      context.rotate(-rayAngle(index, count))
      context.beginPath()
      context.roundRect(NUB.fanRadius - width / 2, -width / 2, ray.reach + width, width, width / 2)
      context.fill()
      context.restore()
    })
    context.globalAlpha = 1
    return moving
  }
}
