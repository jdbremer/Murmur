import { useLayoutEffect, useRef, useState } from 'react'

import type { DictationEvent } from '@murmur/shared'

import { LevelEnvelope, rippleRise, spectrumHeight } from './level'
import { Spring } from './spring'
import { formatElapsed, PILL, PILL_COLOR, PILL_IRIDESCENCE, type PillVisual } from './visual'

/**
 * The pill itself — the Island (PLAN §2.1; geometry and reasoning in
 * {@link PILL}).
 *
 * React renders the *structure*: which glyph, which word, which tone. Every
 * per-frame value — the capsule's size, the shake, the bloom's brightness, the
 * spectrum — is written by {@link PillEngine} straight onto the DOM from one
 * `requestAnimationFrame` loop. Two reasons, both learned on this surface:
 *
 *  - A 30 Hz level through React state would re-render the tree for something
 *    only a canvas can see.
 *  - The size is a spring with velocity. If React owned `width`, every
 *    re-render would write the *target* back and snap the morph.
 *
 * The loop only runs while something is moving. At rest — springs settled,
 * nothing lit, no spectrum — no frame is scheduled at all, and the resting
 * sliver costs nothing.
 */
export interface CapsuleProps {
  visual: PillVisual
  /** The state being shown — mirrored onto `data-state` for tooling. */
  state: DictationEvent['state']
  /** Live 0..1 microphone level; read every frame, never rendered. */
  levelRef: React.RefObject<number>
  reducedMotion: boolean
  /** The capsule element, for Bar.tsx's hover hit-testing. */
  pillRef: React.RefObject<HTMLDivElement | null>
  /** Hidden under the hover buttons — still laid out, so the row keeps its place. */
  faded: boolean
  /** Brighten the light for a beat as listening starts (settings: barFlourish). */
  flourish: boolean
  /** The start-up rehearsal's ghost: no role, no test id, invisible to tooling. */
  rehearsal?: boolean
}

export function Capsule({
  visual,
  state,
  levelRef,
  reducedMotion,
  pillRef,
  faded,
  flourish,
  rehearsal = false,
}: CapsuleProps): React.JSX.Element {
  const [engine] = useState(() => new PillEngine(visual, levelRef))
  const bloomRef = useRef<HTMLSpanElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const timerRef = useRef<HTMLSpanElement | null>(null)
  const rimRef = useRef<HTMLSpanElement | null>(null)

  // The label and glyph outlive their state by a beat, so they fade and fold
  // away with the capsule instead of blanking on the frame the state changes.
  // Adopted during render (not in an effect) so the new word never paints a
  // frame late.
  const [shownLabel, setShownLabel] = useState(visual.label)
  if (visual.label && visual.label !== shownLabel) setShownLabel(visual.label)

  useLayoutEffect(() => {
    const pill = pillRef.current
    const bloom = bloomRef.current
    const canvas = canvasRef.current
    const rim = rimRef.current
    if (!pill || !bloom || !canvas || !rim) return
    engine.attach({ pill, bloom, canvas, rim, timer: timerRef.current })
    return () => engine.detach()
  }, [engine, pillRef])

  useLayoutEffect(() => {
    engine.update(visual, reducedMotion, flourish)
  }, [engine, visual, reducedMotion, flourish])

  const { shape } = visual
  return (
    <div className="pill-anchor" data-faded={faded ? 'true' : undefined}>
      {/* The bloom: the rim's light falling on the desktop behind the pill. */}
      <span
        ref={bloomRef}
        aria-hidden="true"
        className="pill-bloom"
        data-tone={visual.tone ?? undefined}
      >
        <span className="pill-bloom-iri" style={{ background: PILL_IRIDESCENCE }} />
        <span className="pill-bloom-tint" />
      </span>

      <div
        ref={pillRef}
        data-testid={rehearsal ? undefined : 'bar-pill'}
        data-state={state}
        data-shape={shape}
        data-lit={visual.lit ? 'true' : undefined}
        data-recording={visual.recording ? 'true' : undefined}
        data-timer={visual.timer ? 'true' : undefined}
        role={rehearsal ? undefined : 'status'}
        aria-live={rehearsal ? undefined : visual.announce ? 'polite' : 'off'}
        aria-label={rehearsal ? undefined : visual.ariaLabel}
        className="pill"
      >
        <span ref={rimRef} aria-hidden="true" className="pill-rim">
          <span className="pill-rim-iri" style={{ background: PILL_IRIDESCENCE }} />
        </span>

        <canvas ref={canvasRef} aria-hidden="true" className="pill-canvas" />

        <span aria-hidden="true" className="pill-badge">
          <Glyph kind="lock" on={visual.badge === 'handsFree'} colour={PILL_COLOR.handsFree} />
          <Glyph kind="pen" on={visual.badge === 'command'} colour={PILL_COLOR.command} />
        </span>

        <span
          ref={timerRef}
          aria-hidden="true"
          className="pill-timer"
          data-on={visual.timer ? 'true' : undefined}
        >
          0:00
        </span>

        <span aria-hidden="true" className="pill-row">
          <span className="pill-slot" data-empty={visual.glyph ? undefined : 'true'}>
            <Glyph kind="sparkle" on={visual.glyph === 'sparkle'} colour={PILL_COLOR.ink} />
            <Glyph kind="pen" on={visual.glyph === 'pen'} colour={PILL_COLOR.command} />
            <Glyph kind="warning" on={visual.glyph === 'warning'} colour={PILL_COLOR.error} />
          </span>
          <span
            className="pill-label"
            data-on={visual.label ? 'true' : undefined}
            data-shimmer={shape === 'step' && !reducedMotion ? 'true' : undefined}
          >
            {shownLabel}
          </span>
        </span>

        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className="pill-check"
          data-on={shape === 'check' ? 'true' : undefined}
        >
          {/* pathLength=1 lets the draw-on speak in fractions. */}
          <path d="M5.5 12.6l4.1 4.1L18.6 7.6" pathLength={1} />
        </svg>

        {visual.recording ? <span title="Recording this meeting" className="pill-rec" /> : null}
      </div>
    </div>
  )
}

export type GlyphKind = 'lock' | 'pen' | 'sparkle' | 'warning'

const GLYPH_PATHS: Record<GlyphKind, React.ReactNode> = {
  // Latched: the key is up and the mic stays open.
  lock: (
    <>
      <rect x="5.5" y="11" width="13" height="9" rx="2.2" />
      <path d="M8.5 11V8.3a3.5 3.5 0 0 1 7 0V11" />
    </>
  ),
  pen: (
    <>
      <path d="M4.5 19.5l3.8-.9L19 7.9 16.1 5 5.4 15.7z" />
      <path d="M14 7l3 3" />
    </>
  ),
  sparkle: (
    <path
      d="M12 3.2c.55 4.4 3.4 7.25 7.8 7.8-4.4.55-7.25 3.4-7.8 7.8-.55-4.4-3.4-7.25-7.8-7.8 4.4-.55 7.25-3.4 7.8-7.8z"
      fill="currentColor"
      stroke="none"
    />
  ),
  warning: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M12 7.6v5.2M12 16.3h.01" />
    </>
  ),
}

/** One of the pill's glyphs, shared with the corner orb. */
export function Glyph({
  kind,
  on,
  colour,
}: {
  kind: GlyphKind
  on: boolean
  colour: string
}): React.JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      className="pill-glyph"
      data-kind={kind}
      data-on={on ? 'true' : undefined}
      style={{ color: colour }}
    >
      {GLYPH_PATHS[kind]}
    </svg>
  )
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

interface EngineElements {
  pill: HTMLDivElement
  bloom: HTMLSpanElement
  canvas: HTMLCanvasElement
  rim: HTMLSpanElement
  timer: HTMLSpanElement | null
}

interface BarState {
  height: number
  alpha: number
  jitter: number
  /** When this bar next draws a new jitter, in rAF time. */
  next: number
}

/**
 * What "off" means for the rim and the bloom: faint enough that nobody can see
 * it over any wallpaper, and not zero. A fully transparent layer is skipped by
 * the compositor, its tiles are never rasterised, and the first listening frame
 * then pays for rasterising both discs — measured as one dropped frame on the
 * first dictation after launch, every other run. Kept dormant they are drawn
 * once and then cost nothing: nothing about them changes at rest, so nothing
 * is redrawn.
 */
export const DORMANT_OPACITY = 0.002

/** How long the light keeps turning after it goes out — its fade, plus a beat. */
export const LIGHT_LINGER_MS = 450

/**
 * Everything that moves, moved imperatively. One instance per mounted pill.
 *
 * Not a React component and not pure — it touches the DOM and the clock — so
 * the arithmetic it leans on lives in `spring.ts`, `level.ts` and `visual.ts`,
 * where the tests can reach it. This is the same split as `cues.ts` /
 * `cue-player.ts`.
 */
class PillEngine {
  readonly #width: Spring
  readonly #height: Spring
  readonly #shake = new Spring(0, PILL.shake)
  readonly #glow = new Spring(0, PILL.glow)
  readonly #envelope = new LevelEnvelope()
  readonly #levelRef: React.RefObject<number>
  readonly #bars: BarState[] = Array.from({ length: PILL.bars }, () => ({
    height: PILL.barMin,
    alpha: 0,
    jitter: 1,
    next: 0,
  }))

  #visual: PillVisual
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
  #listenStarted = 0
  #timerText = ''

  constructor(visual: PillVisual, levelRef: React.RefObject<number>) {
    this.#visual = visual
    this.#levelRef = levelRef
    this.#width = new Spring(visual.width, PILL.morph)
    this.#height = new Spring(visual.height, PILL.morph)
  }

  attach(elements: EngineElements): void {
    this.#elements = elements
    const { canvas } = elements
    const ratio = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
    canvas.width = Math.round(PILL.canvasWidth * ratio)
    canvas.height = Math.round(PILL.height * ratio)
    canvas.style.width = `${PILL.canvasWidth}px`
    canvas.style.height = `${PILL.height}px`
    canvas.style.margin = `${-PILL.height / 2}px 0 0 ${-PILL.canvasWidth / 2}px`
    this.#context = canvas.getContext('2d')
    this.#context?.scale(ratio, ratio)

    // The light turns on the compositor: a transform animation on a layer
    // that was rasterised once. Started paused; `#light` plays it.
    const turn = (element: Element | null, ms: number): Animation | null =>
      element?.animate([{ transform: 'rotate(0turn)' }, { transform: 'rotate(1turn)' }], {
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

  update(visual: PillVisual, reduced: boolean, flourish: boolean): void {
    const previous = this.#visual
    this.#visual = visual
    this.#reduced = reduced
    this.#width.to(visual.width)
    this.#height.to(visual.height)

    if (visual.shape !== previous.shape) this.#since = 0
    if (visual.shape === 'spectrum' && previous.shape !== 'spectrum') {
      this.#listenStarted = performance.now()
      this.#timerText = ''
      // The flourish: the light comes on a little brighter than it settles.
      if (flourish && !reduced) this.#glow.kick(3.2)
    }
    if (visual.shape === 'message' && previous.shape !== 'message' && !reduced) {
      this.#shake.kick(PILL.shakeKick)
    }
    if (reduced) {
      this.#width.snap()
      this.#height.snap()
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

    // Reduce Motion: geometry has already snapped; the drawing inside still
    // follows the voice, but only a few times a second.
    let draw = true
    if (this.#reduced) {
      this.#reducedClock += dt * 1000
      draw = this.#reducedClock >= PILL.reducedMotionFrameMs
      if (draw) this.#reducedClock = 0
    }

    const moving = this.#paint(draw, dt, now)
    if (moving) {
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

    const width = this.#width.step(dt)
    const height = this.#height.step(dt)
    const shake = this.#shake.step(dt)
    const { pill, bloom } = elements
    pill.style.width = `${width.toFixed(2)}px`
    pill.style.height = `${height.toFixed(2)}px`
    pill.style.transform = shake === 0 ? '' : `translateX(${shake.toFixed(2)}px)`

    this.#envelope.push(visual.shape === 'spectrum' ? (this.#levelRef.current ?? 0) : 0)
    const level = this.#envelope.advance(dt * 1000)

    // The light. Lit: a floor, and the voice on top. A ✓ or an error: the
    // tint layer runs its own curve in CSS, so the bloom just opens for it.
    const glowTarget = visual.lit
      ? this.#reduced
        ? 0.45
        : 0.3 + 0.55 * level
      : visual.tone
        ? 1
        : 0
    this.#glow.to(glowTarget)
    const glow = this.#reduced ? (this.#glow.snap(glowTarget), glowTarget) : this.#glow.step(dt)
    const sx = (width + PILL.bloomSpreadX) / PILL.bloomDisc
    const sy = ((height + PILL.bloomSpreadY) / PILL.bloomDisc) * (1 + 0.3 * level)
    bloom.style.opacity = Math.min(1, Math.max(DORMANT_OPACITY, glow)).toFixed(3)
    bloom.style.transform = `translate(${shake.toFixed(2)}px, ${(-height / 2).toFixed(2)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`

    if (visual.timer && elements.timer) {
      const text = formatElapsed(now - this.#listenStarted)
      if (text !== this.#timerText) {
        this.#timerText = text
        elements.timer.textContent = text
      }
    }

    const barsMoving = draw ? this.#drawBars(level, dt, now) : true
    const springsMoving = !(
      this.#width.settled &&
      this.#height.settled &&
      this.#shake.settled &&
      this.#glow.settled
    )
    const live = visual.shape === 'spectrum' || visual.shape === 'ripple' || visual.timer
    return springsMoving || barsMoving || live
  }

  /** The spectrum / ripple. Returns whether any bar is still on its way somewhere. */
  #drawBars(level: number, dt: number, now: number): boolean {
    const context = this.#context
    if (!context) return false
    const { shape } = this.#visual
    const count = this.#bars.length
    const span = count * PILL.barWidth + (count - 1) * PILL.barGap
    const left = (PILL.canvasWidth - span) / 2
    const middle = PILL.height / 2
    const ms = dt * 1000
    let moving = false

    context.clearRect(0, 0, PILL.canvasWidth, PILL.height)
    context.fillStyle = PILL_COLOR.ink
    this.#bars.forEach((bar, index) => {
      let target: number = PILL.barMin
      let alpha = 0
      if (shape === 'spectrum') {
        if (now >= bar.next) {
          bar.jitter = 0.5 + Math.random() * 0.5
          bar.next = now + 60 + Math.random() * 90
        }
        target = spectrumHeight(level, index, count, bar.jitter)
        alpha = 1
      } else if (shape === 'ripple') {
        const rise = this.#reduced ? 0 : rippleRise(now - this.#since, index)
        target = PILL.barMin + PILL.rippleLift * rise
        alpha = this.#reduced ? 0.7 : 0.38 + 0.62 * rise
      }

      if (this.#reduced) {
        bar.height = target
        bar.alpha = alpha
      } else {
        // Same attack/decay asymmetry as the level envelope, per bar.
        const tau = target > bar.height ? 40 : 120
        bar.height += (target - bar.height) * (1 - Math.exp(-ms / tau))
        bar.alpha += (alpha - bar.alpha) * (1 - Math.exp(-ms / 90))
        if (Math.abs(target - bar.height) < 0.05) bar.height = target
        if (Math.abs(alpha - bar.alpha) < 0.01) bar.alpha = alpha
        if (bar.height !== target || bar.alpha !== alpha) moving = true
      }

      if (bar.alpha <= 0) return
      context.globalAlpha = bar.alpha
      context.beginPath()
      context.roundRect(
        left + index * (PILL.barWidth + PILL.barGap),
        middle - bar.height / 2,
        PILL.barWidth,
        bar.height,
        PILL.barWidth / 2,
      )
      context.fill()
    })
    context.globalAlpha = 1
    return moving
  }
}
