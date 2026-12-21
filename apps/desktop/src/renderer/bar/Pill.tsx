import { useLayoutEffect, useRef, useState } from 'react'

import type { DictationEvent, PillLook } from '@murmur/shared'

import { CaptionLine, type CaptionContent } from './CaptionLine'
import { LevelEnvelope, ribbonOffset, rippleRise, spectrumHeight, tickPoints } from './level'
import { Spring } from './spring'
import {
  DORMANT_OPACITY,
  formatElapsed,
  LOOK_LIGHT,
  PILL,
  PILL_COLOR,
  PILL_LOOKS,
  RIBBON,
  type PillVisual,
  type QueueMark,
} from './visual'

/**
 * The pill itself, in whichever look the user picked (PLAN §2.1; geometry
 * and reasoning in {@link PILL} and {@link PILL_LOOKS}).
 *
 * React renders the *structure*: which glyph, which word, which tone, which
 * layers a look needs. Every per-frame value — the capsule's size, the shake,
 * the bloom's brightness, the bars or the ribbons — is written by
 * {@link PillEngine} straight onto the DOM from one `requestAnimationFrame`
 * loop. Two reasons, both learned on this surface:
 *
 *  - A 30 Hz level through React state would re-render the tree for something
 *    only a canvas can see.
 *  - The size is a spring with velocity. If React owned `width`, every
 *    re-render would write the *target* back and snap the morph.
 *
 * The loop only runs while something is moving. At rest — springs settled,
 * nothing lit, nothing drawn — no frame is scheduled at all, in any look.
 *
 * Switching looks remounts this component (Bar.tsx keys it by look), so an
 * engine only ever draws one look and its canvas is sized for it once.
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
  /**
   * The live caption's words (settings: livePartials), or `null` with
   * captions off. Drawn only while `visual.caption` says the capsule is the
   * strip; kept mounted, dormant, otherwise.
   */
  caption?: CaptionContent | null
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
  caption = null,
}: CapsuleProps): React.JSX.Element {
  const [engine] = useState(() => new PillEngine(visual, levelRef))
  const bloomRef = useRef<HTMLSpanElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const timerRef = useRef<HTMLSpanElement | null>(null)
  const rimRef = useRef<HTMLSpanElement | null>(null)
  const coreRef = useRef<HTMLSpanElement | null>(null)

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
    engine.attach({ pill, bloom, canvas, rim, timer: timerRef.current, core: coreRef.current })
    return () => engine.detach()
  }, [engine, pillRef])

  useLayoutEffect(() => {
    engine.update(visual, reducedMotion, flourish)
  }, [engine, visual, reducedMotion, flourish])

  const { shape, look } = visual
  const light = LOOK_LIGHT[look]
  return (
    <div className="pill-anchor" data-look={look} data-faded={faded ? 'true' : undefined}>
      {/* The bloom: the rim's light falling on the desktop behind the pill. */}
      <span
        ref={bloomRef}
        aria-hidden="true"
        className="pill-bloom"
        data-tone={visual.tone ?? undefined}
      >
        <span className="pill-bloom-iri" style={light ? { background: light } : undefined} />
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
        data-caption={visual.caption ?? undefined}
        data-captions={caption ? 'true' : undefined}
        data-badge={visual.badge ?? undefined}
        role={rehearsal ? undefined : 'status'}
        aria-live={rehearsal ? undefined : visual.announce ? 'polite' : 'off'}
        aria-label={rehearsal ? undefined : visual.ariaLabel}
        className="pill"
      >
        {/* Glow: a soft wash of the light *inside* the glass, swelling with
            the voice, and a sheen that runs through it while polishing. */}
        {look === 'glow' ? (
          <>
            <span
              ref={coreRef}
              aria-hidden="true"
              className="pill-core"
              style={{ background: GLOW_CORE }}
            />
            <span aria-hidden="true" className="pill-sweep" />
          </>
        ) : null}

        <span ref={rimRef} aria-hidden="true" className="pill-rim">
          <span className="pill-rim-iri" style={light ? { background: light } : undefined} />
          {look === 'glow' ? <span className="pill-rim-comet" /> : null}
        </span>

        <canvas ref={canvasRef} aria-hidden="true" className="pill-canvas" />

        {/* The Lantern at rest: two eyes in the dark. Still — the resting
            pill never moves, in any look. */}
        {look === 'lantern' ? (
          <span aria-hidden="true" className="pill-eyes">
            <span />
            <span />
          </span>
        ) : null}

        <span aria-hidden="true" className="pill-badge">
          <Glyph kind="lock" on={visual.badge === 'handsFree'} colour={PILL_COLOR.handsFree} />
          <Glyph kind="pen" on={visual.badge === 'command'} colour={PILL_COLOR.command} />
        </span>

        <QueueDots queue={visual.queue} className="pill-queue" />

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
            <Glyph kind="sparkle" on={visual.glyph === 'sparkle'} colour="var(--pill-ink, #fff)" />
            <Glyph kind="moon" on={visual.glyph === 'moon'} colour={LANTERN_MOON} />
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

        {caption ? (
          <CaptionLine
            content={caption}
            on={visual.caption !== null}
            reducedMotion={reducedMotion}
          />
        ) : null}

        {visual.recording ? <span title="Recording this meeting" className="pill-rec" /> : null}
      </div>
    </div>
  )
}

/** The Glow's interior wash — the rim's colours, laid flat and masked soft. */
const GLOW_CORE = 'linear-gradient(90deg, #4f8cff, #9a6bff 40%, #ff5fb0 70%, #ffb34f)'
/** The Lantern's moon: candle-yellow against the black. */
const LANTERN_MOON = '#ffc46b'

export type GlyphKind = 'lock' | 'pen' | 'sparkle' | 'moon' | 'warning'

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
  // A crescent: the Lantern's polishing step happens by moonlight.
  moon: (
    <path
      d="M15.8 3.6a8.6 8.6 0 1 0 4.6 13.9A7 7 0 0 1 15.8 3.6z"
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

/**
 * The other takes in flight, as dots (visual.ts `describeQueue`), shared with
 * the corner orb. Always mounted, so a dot fades in and out rather than
 * popping; at most three, because no more than three takes may wait.
 */
export function QueueDots({
  queue,
  className,
  style,
}: {
  queue: QueueMark | null
  className: string
  style?: React.CSSProperties
}): React.JSX.Element {
  const count = Math.min(3, queue?.count ?? 0)
  return (
    <span
      aria-hidden="true"
      className={`queue-dots ${className}`}
      data-on={queue ? 'true' : undefined}
      style={style}
    >
      {[0, 1, 2].map((index) => (
        <span key={index} className="queue-dot" data-on={index < count ? 'true' : undefined} />
      ))}
      <span className="queue-dot" data-failed="true" data-on={queue?.failed ? 'true' : undefined} />
    </span>
  )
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
  /** The Glow's interior wash; null in the other looks. */
  core: HTMLSpanElement | null
}

interface BarState {
  height: number
  alpha: number
  jitter: number
  /** When this bar next draws a new jitter, in rAF time. */
  next: number
}

/** Re-exported for the corner orb, which imported it from here first. */
export { DORMANT_OPACITY }

/** How long the light keeps turning after it goes out — its fade, plus a beat. */
export const LIGHT_LINGER_MS = 450

/** The Glow's comet: one bright band round the rim, once a second-odd. */
const COMET_TURN_MS = 1150

/** The Lantern's bars: candle-yellow at the centre, pumpkin at the ends. */
const LANTERN_BAR_INNER = '#ffc46b'
const LANTERN_BAR_OUTER = '#ff7a1a'
/** The Lantern's ripple: witch-purple dots. */
const LANTERN_RIPPLE = '#b98cff'

/**
 * A candle's flicker, 0.8..1: three incommensurate sines, so it never visibly
 * repeats. Pure and clock-injected (`t` in seconds).
 */
function candle(t: number): number {
  const wobble =
    Math.sin(t * 7.3) * 0.5 + Math.sin(t * 13.1 + 1.7) * 0.3 + Math.sin(t * 3.7 + 0.4) * 0.2
  return 0.9 + 0.1 * wobble
}

/**
 * Everything that moves, moved imperatively. One instance per mounted pill,
 * and so per look.
 *
 * Not a React component and not pure — it touches the DOM and the clock — so
 * the arithmetic it leans on lives in `spring.ts`, `level.ts` and `visual.ts`,
 * where the tests can reach it. This is the same split as `cues.ts` /
 * `cue-player.ts`.
 */
class PillEngine {
  readonly #look: PillLook
  readonly #width: Spring
  readonly #height: Spring
  readonly #shake = new Spring(0, PILL.shake)
  readonly #glow = new Spring(0, PILL.glow)
  /** Ribbon: how tall the waves stand, how far the thread has gathered, how far it has bent into the ✓. */
  readonly #amplitude = new Spring(0, RIBBON.amplitudeSpring)
  readonly #tick = new Spring(0, RIBBON.tickSpring)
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
  #canvasWidth: number
  #spins: Animation[] = []
  #comet: Animation | null = null
  #spinTimer: ReturnType<typeof setTimeout> | null = null
  #frame = 0
  #last = 0
  #reducedClock = 0
  /** When the current shape began, in rAF time (0 = not yet). */
  #since = 0
  #listenStarted = 0
  #timerText = ''
  /** Ribbon: the canvas has nothing on it, so a still frame needs no redraw. */
  #ribbonBlank = true

  constructor(visual: PillVisual, levelRef: React.RefObject<number>) {
    this.#visual = visual
    this.#look = visual.look
    this.#levelRef = levelRef
    this.#width = new Spring(visual.width, PILL.morph)
    this.#height = new Spring(visual.height, PILL.morph)
    this.#canvasWidth = visual.look === 'ribbon' ? PILL_LOOKS.ribbon.width : PILL.canvasWidth
  }

  attach(elements: EngineElements): void {
    this.#elements = elements
    const { canvas } = elements
    const width = this.#canvasWidth
    const height = PILL_LOOKS[this.#look].height
    const ratio = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`
    canvas.style.margin = `${-height / 2}px 0 0 ${-width / 2}px`
    this.#context = canvas.getContext('2d')
    this.#context?.scale(ratio, ratio)

    // The light turns on the compositor: a transform animation on a layer
    // that was rasterised once. Started paused; `#light` plays it.
    const turn = (element: Element | null | undefined, ms: number): Animation | null =>
      element?.animate([{ transform: 'rotate(0turn)' }, { transform: 'rotate(1turn)' }], {
        duration: ms,
        iterations: Infinity,
      }) ?? null
    this.#spins = [
      turn(elements.rim.querySelector('.pill-rim-iri'), PILL.rimTurnMs),
      turn(elements.bloom.firstElementChild, PILL.bloomTurnMs),
    ].filter((animation): animation is Animation => animation !== null)
    this.#comet = turn(elements.rim.querySelector('.pill-rim-comet'), COMET_TURN_MS)
    for (const spin of this.#spins) spin.pause()
    this.#comet?.pause()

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
    this.#comet?.cancel()
    this.#spins = []
    this.#comet = null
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
    this.#tick.to(visual.shape === 'check' ? 1 : 0)
    if (reduced) {
      this.#width.snap()
      this.#height.snap()
      this.#shake.snap(0)
      this.#tick.snap()
    }
    this.#light()
    this.#wake()
  }

  /** Whether the edge light is on: the listening light, or the Glow's working light. */
  #rimOn(): boolean {
    const { shape, lit } = this.#visual
    if (LOOK_LIGHT[this.#look] === null) return false
    if (this.#look === 'glow') return shape === 'spectrum' || shape === 'ripple' || shape === 'step'
    return lit
  }

  /** Play the rim and bloom while lit; stop them once their fade has finished. */
  #light(): void {
    if (this.#spinTimer) clearTimeout(this.#spinTimer)
    this.#spinTimer = null
    const elements = this.#elements
    if (!elements) return
    const on = this.#rimOn()
    const { shape } = this.#visual
    elements.rim.style.opacity = on ? '1' : String(DORMANT_OPACITY)

    if (this.#look === 'glow') {
      // Transcribing: the colour dims, and one comet runs round the rim.
      // Polishing: the colour turns faster, and the sheen runs (bar.css).
      const iri = elements.rim.querySelector<HTMLElement>('.pill-rim-iri')
      const comet = elements.rim.querySelector<HTMLElement>('.pill-rim-comet')
      if (iri) iri.style.opacity = shape === 'ripple' ? '0.32' : '1'
      if (comet) comet.style.opacity = shape === 'ripple' ? '1' : String(DORMANT_OPACITY)
      this.#spins[0]?.updatePlaybackRate(shape === 'step' ? 2.6 : 1)
      if (shape === 'ripple' && !this.#reduced) this.#comet?.play()
      else this.#comet?.pause()
    }

    if (on && !this.#reduced) {
      for (const spin of this.#spins) spin.play()
      return
    }
    // Keep turning through the fade-out, then park: nothing animates at rest.
    this.#spinTimer = setTimeout(
      () => {
        for (const spin of this.#spins) spin.pause()
        this.#comet?.pause()
      },
      on ? 0 : LIGHT_LINGER_MS,
    )
  }

  #wake(): void {
    if (!this.#frame && this.#elements) this.#frame = requestAnimationFrame(this.#step)
  }

  readonly #step = (now: number): void => {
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
      this.#frame = requestAnimationFrame(this.#step)
    } else {
      // At rest. The next state change wakes the loop again.
      this.#last = 0
    }
  }

  /** The bloom's brightness target for this look and state. */
  #glowTarget(level: number, now: number): number {
    const { shape, tone, lit } = this.#visual
    if (tone) return 1
    switch (this.#look) {
      case 'ribbon':
        return 0
      case 'glow':
        if (shape === 'spectrum') return this.#reduced ? 0.5 : 0.32 + 0.68 * level
        if (shape === 'step') return 0.5
        if (shape === 'ripple') return 0.22
        return 0
      case 'lantern':
        if (!lit) return 0
        return this.#reduced ? 0.5 : (0.36 + 0.55 * level) * candle(now / 1000)
      case 'island':
        if (!lit) return 0
        return this.#reduced ? 0.45 : 0.3 + 0.55 * level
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
    const glowTarget = this.#glowTarget(level, now)
    this.#glow.to(glowTarget)
    const glow = this.#reduced ? (this.#glow.snap(glowTarget), glowTarget) : this.#glow.step(dt)
    const sx = (width + PILL.bloomSpreadX) / PILL.bloomDisc
    const sy = ((height + PILL.bloomSpreadY) / PILL.bloomDisc) * (1 + 0.3 * level)
    bloom.style.opacity = Math.min(1, Math.max(DORMANT_OPACITY, glow)).toFixed(3)
    bloom.style.transform = `translate(${shake.toFixed(2)}px, ${(-height / 2).toFixed(2)}px) scale(${sx.toFixed(4)}, ${sy.toFixed(4)})`

    if (elements.core) {
      const on = visual.shape === 'spectrum'
      const core = on ? (this.#reduced ? 0.6 : 0.25 + 0.75 * level) : DORMANT_OPACITY
      elements.core.style.opacity = core.toFixed(3)
      elements.core.style.transform = `scaleX(${(0.45 + 0.55 * (on ? level : 0)).toFixed(3)})`
    }

    if (visual.timer && elements.timer) {
      const text = formatElapsed(now - this.#listenStarted)
      if (text !== this.#timerText) {
        this.#timerText = text
        elements.timer.textContent = text
      }
    }

    let drawingMoving = false
    if (draw) {
      if (this.#look === 'island' || this.#look === 'lantern') {
        drawingMoving = this.#drawBars(level, dt, now)
      } else if (this.#look === 'ribbon') {
        drawingMoving = this.#drawRibbon(level, dt, now)
      }
    } else {
      drawingMoving = true
    }

    const springsMoving = !(
      this.#width.settled &&
      this.#height.settled &&
      this.#shake.settled &&
      this.#glow.settled
    )
    const live =
      visual.shape === 'spectrum' ||
      visual.shape === 'ripple' ||
      visual.timer ||
      (this.#look === 'ribbon' && visual.shape === 'step')
    return springsMoving || drawingMoving || live
  }

  /** The Island's and the Lantern's bars. Returns whether any is still on its way. */
  #drawBars(level: number, dt: number, now: number): boolean {
    const context = this.#context
    if (!context) return false
    const { shape } = this.#visual
    const count = this.#bars.length
    const span = count * PILL.barWidth + (count - 1) * PILL.barGap
    const left = (this.#canvasWidth - span) / 2
    const middle = PILL.height / 2
    const ms = dt * 1000
    const lantern = this.#look === 'lantern'
    let moving = false

    context.clearRect(0, 0, this.#canvasWidth, PILL.height)
    if (lantern && shape === 'spectrum') {
      const flame = context.createLinearGradient(left, 0, left + span, 0)
      flame.addColorStop(0, LANTERN_BAR_OUTER)
      flame.addColorStop(0.5, LANTERN_BAR_INNER)
      flame.addColorStop(1, LANTERN_BAR_OUTER)
      context.fillStyle = flame
    } else {
      context.fillStyle = lantern ? LANTERN_RIPPLE : PILL_COLOR.ink
    }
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

  /**
   * The Ribbon: three coloured waves that swell with the voice, gathered into
   * one thread while transcribing (a bead of light running along it), low and
   * pastel while polishing, and the thread bent into the ✓. Returns whether
   * anything on it is still moving.
   */
  #drawRibbon(level: number, dt: number, now: number): boolean {
    const context = this.#context
    if (!context) return false
    const { shape } = this.#visual
    const width = this.#canvasWidth
    const height = PILL_LOOKS.ribbon.height
    const middle = height / 2
    // The scheme Bar.tsx resolved from the Appearance setting (useScheme).
    const light = document.documentElement.dataset['scheme'] === 'light'

    const amplitudeTarget =
      shape === 'spectrum'
        ? RIBBON.restAmplitude + RIBBON.voiceAmplitude * Math.pow(level, 0.8)
        : shape === 'step'
          ? RIBBON.polishAmplitude
          : 0
    this.#amplitude.to(amplitudeTarget)
    if (this.#reduced) this.#amplitude.snap(amplitudeTarget)
    const amplitude = this.#amplitude.step(dt)
    const tick = this.#tick.step(dt)
    // No thread behind a word: polishing and errors are read, not watched.
    const threadOn = shape === 'spectrum' || shape === 'ripple' || shape === 'check'
    const t = this.#reduced ? 0 : now / 1000
    // A badge or a timer takes the capsule's ends, so the waves and the
    // thread draw in from them rather than running underneath.
    const crowded = this.#visual.badge !== null || this.#visual.timer || this.#visual.queue !== null
    const inset = crowded ? RIBBON.crowdedInset : RIBBON.inset
    const threadHalf = crowded ? RIBBON.crowdedThreadHalf : RIBBON.threadHalf

    if (!threadOn && amplitude < 0.05 && this.#ribbonBlank) return false
    context.clearRect(0, 0, width, height)
    this.#ribbonBlank = !threadOn && amplitude < 0.05

    if (amplitude > 0.05) {
      context.globalCompositeOperation = light ? 'source-over' : 'lighter'
      const pastel = shape === 'step'
      const span = width - inset * 2
      for (const ribbon of RIBBON.waves) {
        const colour = light ? ribbon.light : ribbon.dark
        const alpha = (light ? 0.42 : 0.62) * (pastel ? 0.7 : 1)
        const gradient = context.createLinearGradient(inset, 0, inset + span, 0)
        gradient.addColorStop(0, `rgba(${colour},0)`)
        gradient.addColorStop(0.5, `rgba(${colour},${alpha})`)
        gradient.addColorStop(1, `rgba(${colour},0)`)
        context.fillStyle = gradient
        context.beginPath()
        context.moveTo(inset, middle)
        for (let k = 0; k <= RIBBON.samples; k += 1) {
          const u = k / RIBBON.samples
          const y = ribbonOffset(ribbon, u, t * (pastel ? 0.5 : 1), amplitude)
          context.lineTo(inset + span * u, middle + y)
        }
        context.lineTo(inset + span, middle)
        context.closePath()
        context.fill()
      }
      context.globalCompositeOperation = 'source-over'
    }

    if (threadOn) {
      const ink = light ? '28,26,23' : '255,255,255'
      const green = '48,209,88'
      const done = tick > 0.5
      const colour = done ? green : ink
      const points = tickPoints(tick, threadHalf)
      const centre = width / 2
      const gradient = context.createLinearGradient(centre - threadHalf, 0, centre + threadHalf, 0)
      const alpha = shape === 'spectrum' ? 0.75 : 0.9
      gradient.addColorStop(0, `rgba(${colour},${done ? 1 : 0})`)
      gradient.addColorStop(0.2, `rgba(${colour},${alpha})`)
      gradient.addColorStop(0.8, `rgba(${colour},${alpha})`)
      gradient.addColorStop(1, `rgba(${colour},${done ? 1 : 0})`)
      context.strokeStyle = gradient
      context.lineWidth = 1.3 + 1.1 * tick
      context.lineCap = 'round'
      context.lineJoin = 'round'
      context.beginPath()
      points.forEach(([x, y], index) => {
        if (index === 0) context.moveTo(centre + x, middle + y)
        else context.lineTo(centre + x, middle + y)
      })
      context.stroke()

      // Transcribing: a bead of light runs along the thread.
      if (shape === 'ripple' && !this.#reduced) {
        const p = ((now - this.#since) / RIBBON.beadMs) % 1
        const eased = p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2
        const x = centre - threadHalf + 2 * threadHalf * eased
        const bead = context.createRadialGradient(x, middle, 0, x, middle, 14)
        const beadColour = light ? '63,134,255' : '160,225,255'
        bead.addColorStop(0, `rgba(${beadColour},.95)`)
        bead.addColorStop(1, `rgba(${beadColour},0)`)
        context.fillStyle = bead
        context.fillRect(x - 14, middle - 7, 28, 14)
      }
    }

    return !this.#amplitude.settled || !this.#tick.settled
  }
}
