import { useEffect, useRef } from 'react'

import { checkPulseScale, LevelEnvelope, settle, shimmerPosition, waveOffsets } from './level'
import { BAR, HANDOFF, type BarShape } from './visual'

/**
 * The pill's interior, drawn on a canvas at 60 fps (PLAN §2.1).
 *
 * One canvas covers three of the five shapes — the idle dots, the listening
 * wave and the processing shimmer — because they are the same object in
 * different states and drawing them in one place is what lets them morph into
 * each other instead of swapping. Since the hand-offs (HANDOFF in visual.ts)
 * it also stays mounted into the ✓, for long enough to draw the hairline
 * into the point the ✓ grows out of.
 *
 * Deliberate design choices worth knowing:
 *
 *  - The canvas is a fixed 120 × 12 CSS px, centred, while the *pill* animates
 *    its width around it under `overflow: hidden`. That is what makes the
 *    waveform look like it grows out of the capsule, and it means no
 *    `ResizeObserver` fires 60 times a second during a 180 ms morph.
 *  - The level arrives through a ref, not through props: a 30 Hz prop update
 *    would re-render React for something only the canvas can see.
 *  - Nothing here switches. The wave *settles* into the hairline over
 *    `HANDOFF.collapseMs`, keeping its phase, while the hairline condenses
 *    underneath it; the hairline draws itself into the centre as the ✓ grows
 *    out of that point. Both are drawn by this one instance, which is why
 *    BarInterior keeps it in the same slot across those shapes.
 *  - The idle dots are static — painted once, no scheduled frames. An idle
 *    pill must be perfectly still (and cost nothing while it is).
 *  - Under Reduce Motion nothing animates. The component is not even mounted
 *    then — see `StaticLevel` in Bar.tsx.
 */

export const CANVAS_WIDTH = 120
export const CANVAS_HEIGHT = BAR.activeHeight

/** Idle: a few dim dots hinting at the mic (PLAN §2.1). */
const IDLE_DOTS = 5
const IDLE_DOT_GAP = 7

/**
 * The processing hairline's span. Narrower than the capsule (84) with room to
 * spare, so its faded ends stay inside the glass and the sweep condenses out
 * of it rather than starting and stopping at a hard clipped edge.
 */
const SHIMMER_WIDTH = 52
const SHIMMER_HEIGHT = 2

/**
 * The wave's own light: the path is stroked twice, first wide and faint, then
 * crisp. A single hairline in a dark capsule reads as drawn on; with a soft
 * halo of its own it reads as lit, and the cost is one extra stroke.
 */
const WAVE_GLOW_ALPHA = 0.16
const WAVE_GLOW_SPREAD = 3

/** One drawing becoming the next — see HANDOFF. `start` is set on the first frame. */
interface Handoff {
  kind: 'collapse' | 'checkIn'
  start: number
}

export interface BarCanvasProps {
  shape: BarShape
  /** Live 0..1 amplitude; read every frame, never rendered through React. */
  levelRef: React.RefObject<number>
  /** Restarts the wave's phase when the state changes. */
  epoch: number
}

export function BarCanvas({ shape, levelRef, epoch }: BarCanvasProps): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const envelopeRef = useRef(new LevelEnvelope())
  const shapeRef = useRef<BarShape>(shape)
  const handoffRef = useRef<Handoff | null>(null)
  /** The wave's clock — kept running through the collapse so its phase holds. */
  const waveStartRef = useRef(0)
  /** The shimmer's clock, from the moment the shape arrives. */
  const shimmerStartRef = useRef(0)

  useEffect(() => {
    const previous = shapeRef.current
    shapeRef.current = shape
    // The hand-offs: the wave settling into the hairline, the hairline drawing
    // into the ✓. Every other change is a fresh start.
    if (previous === 'waveform' && shape === 'shimmer') {
      handoffRef.current = { kind: 'collapse', start: 0 }
    } else if (previous === 'shimmer' && shape === 'check') {
      handoffRef.current = { kind: 'checkIn', start: 0 }
    } else {
      handoffRef.current = null
    }
    if (shape === 'waveform') waveStartRef.current = 0
    shimmerStartRef.current = 0
    // The wave keeps its level through the collapse — it is settling, not
    // being cut off — and starts from silence otherwise.
    if (shape !== 'waveform' && handoffRef.current?.kind !== 'collapse') {
      envelopeRef.current.reset(0)
    }
  }, [shape, epoch])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const context = canvas.getContext('2d')
    if (!context) return

    const ratio = Math.min(3, Math.max(1, window.devicePixelRatio || 1))
    canvas.width = Math.round(CANVAS_WIDTH * ratio)
    canvas.height = Math.round(CANVAS_HEIGHT * ratio)
    context.scale(ratio, ratio)

    let frame = 0
    let previous = 0

    const draw = (timestamp: number): void => {
      const current = shapeRef.current
      const handoff = handoffRef.current

      // Idle dots are static: paint them once and stop scheduling. A loop
      // repainting an unchanging frame is pure battery drain, and the
      // shape-change effect above re-arms this loop when animation resumes.
      if (current === 'dots') {
        context.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
        paintDots(context)
        previous = 0
        return
      }
      // The ✓ itself is DOM. Once the hairline has drawn itself into it there
      // is nothing left here to animate, so this loop goes quiet too.
      if (current === 'check' && !handoff) {
        context.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
        previous = 0
        return
      }

      frame = requestAnimationFrame(draw)
      const dt = previous === 0 ? 16 : Math.min(100, timestamp - previous)
      previous = timestamp
      if (waveStartRef.current === 0) waveStartRef.current = timestamp
      if (shimmerStartRef.current === 0) shimmerStartRef.current = timestamp
      const waveElapsed = timestamp - waveStartRef.current
      const shimmerElapsed = timestamp - shimmerStartRef.current

      let progress = 1
      if (handoff) {
        if (handoff.start === 0) handoff.start = timestamp
        progress = settle(
          timestamp - handoff.start,
          handoff.kind === 'collapse' ? HANDOFF.collapseMs : HANDOFF.checkInMs,
        )
        if (progress >= 1) handoffRef.current = null
      }

      const envelope = envelopeRef.current
      envelope.push(levelRef.current ?? 0)
      const level = envelope.advance(dt)

      context.clearRect(0, 0, CANVAS_WIDTH, CANVAS_HEIGHT)
      switch (current) {
        case 'waveform':
          // Lights up over the capsule's own morph, so the line emerges as
          // the glass opens rather than being clipped by its growing ends.
          paintWaveform(context, level, waveElapsed, {
            alpha: Math.min(1, waveElapsed / BAR.morphMs),
            amplitude: BAR.waveAmplitude,
          })
          break
        case 'shimmer':
          if (handoff?.kind === 'collapse') {
            // The wave settles flat, keeping its phase, and dims as it does,
            // while the hairline condenses underneath it. Both at once: a
            // bright line that only flattened would still drop to the dim
            // hairline in one frame when the hand-off ended.
            paintWaveform(context, level, waveElapsed, {
              alpha: 1 - progress,
              amplitude: BAR.waveAmplitude * (1 - progress),
            })
            paintShimmer(context, 0, { alpha: progress, width: SHIMMER_WIDTH, sweep: false })
          } else {
            // The sweep begins once the line has settled: a highlight running
            // along a line that is still bending reads as two things at once.
            paintShimmer(context, Math.max(0, shimmerElapsed - HANDOFF.collapseMs), {
              alpha: 1,
              width: SHIMMER_WIDTH,
              sweep: true,
            })
          }
          break
        case 'check':
          // The hairline draws itself into the centre; the ✓ grows out of
          // that point (CheckPulse starts at 0.6 scale for exactly this).
          paintShimmer(context, 0, {
            alpha: 1 - progress,
            width: SHIMMER_WIDTH * (1 - progress),
            sweep: false,
          })
          break
        default:
          break
      }
    }

    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [levelRef, shape])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{ width: CANVAS_WIDTH, height: CANVAS_HEIGHT, display: 'block' }}
    />
  )
}

function paintWaveform(
  context: CanvasRenderingContext2D,
  level: number,
  elapsedMs: number,
  options: { alpha: number; amplitude: number },
): void {
  if (options.alpha <= 0) return
  const offsets = waveOffsets(level, elapsedMs, BAR.waveSamples, { amplitude: options.amplitude })
  const left = (CANVAS_WIDTH - BAR.waveWidth) / 2
  const middle = CANVAS_HEIGHT / 2
  const step = BAR.waveWidth / (offsets.length - 1)

  // Fades to nothing at both ends, so the line has no visible start or stop —
  // the envelope in `waveOffsets` flattens it there and this makes it vanish.
  const gradient = context.createLinearGradient(left, 0, left + BAR.waveWidth, 0)
  gradient.addColorStop(0, 'rgba(255,255,255,0)')
  gradient.addColorStop(0.18, 'rgba(226,231,255,0.92)')
  gradient.addColorStop(0.5, 'rgba(255,255,255,1)')
  gradient.addColorStop(0.82, 'rgba(226,231,255,0.92)')
  gradient.addColorStop(1, 'rgba(255,255,255,0)')

  context.strokeStyle = gradient
  context.lineCap = 'round'
  context.lineJoin = 'round'

  context.beginPath()
  for (let index = 0; index < offsets.length; index += 1) {
    const x = left + index * step
    const y = middle + (offsets[index] ?? 0)
    if (index === 0) context.moveTo(x, y)
    else context.lineTo(x, y)
  }
  // The soft light under the line, then the line.
  context.globalAlpha = options.alpha * WAVE_GLOW_ALPHA
  context.lineWidth = BAR.waveLineWidth + WAVE_GLOW_SPREAD
  context.stroke()
  context.globalAlpha = options.alpha
  context.lineWidth = BAR.waveLineWidth
  context.stroke()
  context.globalAlpha = 1
}

/**
 * Processing: the wave has settled into a single hairline, and a highlight
 * sweeps along it left → right (PLAN §2.1). The baseline fades out at its ends
 * so it appears to condense out of the capsule rather than being clipped by
 * it. The highlight is two passes — a wide soft glow and a bright core — so
 * it reads as light travelling through glass rather than a scanner line.
 */
function paintShimmer(
  context: CanvasRenderingContext2D,
  elapsedMs: number,
  options: { alpha: number; width: number; sweep: boolean },
): void {
  if (options.alpha <= 0 || options.width <= 0) return
  const width = options.width
  const left = (CANVAS_WIDTH - width) / 2
  const top = (CANVAS_HEIGHT - SHIMMER_HEIGHT) / 2
  context.globalAlpha = options.alpha

  const base = context.createLinearGradient(left, 0, left + width, 0)
  base.addColorStop(0, 'rgba(255,255,255,0)')
  base.addColorStop(0.12, 'rgba(255,255,255,0.26)')
  base.addColorStop(0.88, 'rgba(255,255,255,0.26)')
  base.addColorStop(1, 'rgba(255,255,255,0)')
  context.fillStyle = base
  roundedBar(context, left, top, width, SHIMMER_HEIGHT)

  if (options.sweep) {
    const centre = left + shimmerPosition(elapsedMs) * width
    for (const [reach, peak] of [
      [26, 0.35],
      [14, 0.95],
    ] as const) {
      const highlight = context.createLinearGradient(centre - reach, 0, centre + reach, 0)
      highlight.addColorStop(0, 'rgba(255,255,255,0)')
      highlight.addColorStop(0.5, `rgba(255,255,255,${peak})`)
      highlight.addColorStop(1, 'rgba(255,255,255,0)')
      context.fillStyle = highlight
      roundedBar(context, left, top, width, SHIMMER_HEIGHT)
    }
  }
  context.globalAlpha = 1
}

function paintDots(context: CanvasRenderingContext2D): void {
  const totalWidth = (IDLE_DOTS - 1) * IDLE_DOT_GAP
  const left = (CANVAS_WIDTH - totalWidth) / 2
  const middle = CANVAS_HEIGHT / 2
  context.fillStyle = 'rgba(255,255,255,0.38)'
  for (let index = 0; index < IDLE_DOTS; index += 1) {
    context.beginPath()
    context.arc(left + index * IDLE_DOT_GAP, middle, 1.2, 0, Math.PI * 2)
    context.fill()
  }
}

function roundedBar(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const radius = Math.min(width, height) / 2
  context.beginPath()
  context.roundRect(x, y, width, height, radius)
  context.fill()
}

/**
 * The ✓ pulse (PLAN §2.1 "Inserted"). Small enough to be an SVG with an
 * animated transform rather than another canvas. Tinted the same green as the
 * capsule's success glow, with a soft halo of its own.
 *
 * `leaving` is the ✓ folding away when its hold ends — the capsule is
 * shrinking to rest around it and the glyph goes with it (bar.css) instead of
 * vanishing on the frame the state changes.
 */
export function CheckPulse({
  reducedMotion,
  leaving = false,
}: {
  reducedMotion: boolean
  leaving?: boolean
}): React.JSX.Element {
  const ref = useRef<SVGSVGElement | null>(null)

  useEffect(() => {
    const element = ref.current
    if (!element || reducedMotion || leaving) return
    let frame = 0
    let start = 0
    const step = (timestamp: number): void => {
      if (start === 0) start = timestamp
      const scale = checkPulseScale(timestamp - start)
      element.style.transform = `scale(${scale.toFixed(3)})`
      if (timestamp - start < 340) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [reducedMotion, leaving])

  return (
    <svg
      ref={ref}
      viewBox="0 0 24 24"
      aria-hidden="true"
      width={14}
      height={14}
      fill="none"
      stroke="currentColor"
      strokeWidth="3"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={leaving ? 'bar-check-leave' : undefined}
      style={{
        transformOrigin: 'center',
        color: '#86efac',
        filter: 'drop-shadow(0 0 5px rgba(110,231,168,0.55))',
      }}
    >
      {/* pathLength=1 normalises the dash space so the draw-on keyframes in
          bar.css can speak in fractions instead of measured pixels. A leaving
          ✓ is already drawn: no replaying the stroke on the way out. */}
      <path
        d="m5 12.5 4.5 4.5L19 7"
        pathLength={1}
        className={leaving ? undefined : 'bar-check-draw'}
      />
    </svg>
  )
}
