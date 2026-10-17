import { CheckPulse } from './BarCanvas'
import { NubCanvas } from './NubCanvas'
import { HaloStack, StatusDot, type HaloState } from './parts'
import type { BarCorner } from '@murmur/shared'

import { useEffect, useRef } from 'react'

import { LevelEnvelope } from './level'
import {
  BAR_FLOURISH_BORDER,
  BAR_FLOURISH_GLOW,
  BAR_SHADOW,
  HANDOFF,
  NUB,
  type Flourish,
  type NubVisual,
} from './visual'

/**
 * The corner orb — the alternative to the bottom-centre pill.
 *
 * A quarter-disc pinned into a bottom corner of the screen, reading as a small
 * round object sitting *behind* the panel with only its edge showing. It runs
 * the same five states as the pill, and grows out of the corner as it moves
 * through them: a sliver while idle, most of the way out while listening.
 *
 * The shape is one CSS declaration. `border-radius: 0 100% 0 0` on a square
 * rounds its top-right corner by the full width and height, which carves the
 * square down to exactly the quarter-disc centred on its bottom-left corner —
 * and that corner is the corner of the screen. The mirror image
 * (`100% 0 0 0`) does the other side.
 *
 * Since the pill's redesign this component is **drawing only** — the same
 * glass, ring and shadow constants as the pill, no backdrop-filter, no
 * animated blur. Everything interactive (the hover cluster, its tooltip, the
 * mic menu, the intent timers) lives in Bar.tsx and is shared between the two
 * shapes, so hovering the orb produces exactly the pill's buttons with
 * exactly the pill's timing. The one piece of text that still lives here is
 * the error label, which has nowhere else to sit in a corner.
 *
 * And the same rule as the pill for its lights: the halo, the aurora and the
 * rim are mounted for as long as the orb is, and a state lights or dims them
 * through opacity transitions (bar.css). Nothing around the disc appears or
 * disappears in a single frame.
 */

/** One revolution of the aurora while listening; processing coasts at half. */
const AURORA_SPIN_MS = 7_000

export interface NubProps {
  visual: NubVisual
  /** The previous drawing, folding away as the orb shrinks to rest. */
  departing: NubVisual | null
  corner: BarCorner
  levelRef: React.RefObject<number>
  reducedMotion: boolean
  /** The orb element — Bar.tsx hit-tests the pointer against it. */
  orbRef: React.RefObject<HTMLDivElement | null>
  /** Hide the error tray while the cluster is up; the buttons win the space. */
  clusterUp: boolean
  /** The ring to play, and a key that restarts it. `null` while none is due. */
  flourish: { kind: Flourish; key: number } | null
  /** The rehearsal's ghost: no test id, no role — invisible to tooling too. */
  rehearsal?: boolean
}

export function Nub({
  visual,
  departing,
  corner,
  levelRef,
  reducedMotion,
  orbRef,
  clusterUp,
  flourish,
  rehearsal = false,
}: NubProps): React.JSX.Element {
  const left = corner === 'bottomLeft'
  // The corner the disc is centred on is the one it must *not* round.
  const radius = left ? '0 100% 0 0' : '100% 0 0 0'
  const edge = { bottom: 0, ...(left ? { left: 0 } : { right: 0 }) }

  /**
   * The voice, as `--bar-voice` on a box around everything here, once per
   * frame while listening. The halo's wash, the aurora's core and the rim all
   * read it — one smoothing, one clock, three lights moving as one. Through
   * refs, never through React state: 30 Hz re-renders for something only
   * these elements can see would be the renderer's whole frame budget.
   */
  const voiceRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const box = voiceRef.current
    if (!box || reducedMotion || visual.shape !== 'waveform') return
    let frame = 0
    let previous = 0
    // Frame-rate independent and the same curve as the fan — see Capsule in
    // Bar.tsx for why both of those matter.
    const envelope = new LevelEnvelope()
    const tick = (timestamp: number): void => {
      frame = requestAnimationFrame(tick)
      const dt = previous === 0 ? 16 : Math.min(100, timestamp - previous)
      previous = timestamp
      envelope.push(levelRef.current ?? 0)
      box.style.setProperty('--bar-voice', envelope.advance(dt).toFixed(3))
    }
    frame = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(frame)
      box.style.removeProperty('--bar-voice')
    }
  }, [visual.shape, levelRef, reducedMotion])

  /**
   * The aurora's spin, through the Web Animations API rather than CSS.
   *
   * Listening revolves at full speed and processing coasts at half, and the
   * only way to change a running animation's speed without the light jumping
   * is `updatePlaybackRate`: halving a CSS `animation-duration` keeps the
   * elapsed time rather than the progress, so the band used to snap back
   * through 36° at every key-up. Paused whenever the light is out — an idle
   * orb schedules nothing at all — but never cancelled, so its phase carries
   * from one dictation to the next.
   */
  const auroraRef = useRef<HTMLSpanElement | null>(null)
  const spinRef = useRef<Animation | null>(null)
  useEffect(() => {
    const aurora = auroraRef.current
    if (!aurora || reducedMotion || typeof aurora.animate !== 'function') return
    const spin = aurora.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
      duration: AURORA_SPIN_MS,
      iterations: Infinity,
      // The revolution mirrors with the corner, so the light always rises
      // from the screen edge and sets into the panel.
      direction: left ? 'normal' : 'reverse',
    })
    spin.pause()
    spinRef.current = spin
    return () => {
      spin.cancel()
      spinRef.current = null
    }
  }, [left, reducedMotion])

  const auroraOn =
    visual.shape === 'waveform' ? 'listening' : visual.shape === 'shimmer' ? 'thinking' : null
  useEffect(() => {
    const spin = spinRef.current
    if (!spin) return
    if (auroraOn === null) {
      // Let the light fade (bar.css) before the compositor stops turning it.
      const timer = setTimeout(() => spin.pause(), HANDOFF.fadeMs + 40)
      return () => clearTimeout(timer)
    }
    if (spin.playState !== 'running') spin.play()
    spin.updatePlaybackRate(auroraOn === 'listening' ? 1 : 0.5)
    return undefined
  }, [auroraOn])

  /** The states that cast light on the desktop around the corner. */
  const haloState: HaloState | null =
    visual.shape === 'waveform'
      ? 'listening'
      : visual.shape === 'check'
        ? 'inserted'
        : visual.shape === 'message'
          ? 'error'
          : null
  const haloSize = NUB.activeRadius * 2 + 100
  const morph = reducedMotion
    ? 'opacity 120ms linear, background-color 120ms linear'
    : [
        `width ${NUB.morphMs}ms cubic-bezier(0.3,1.28,0.4,1)`,
        `height ${NUB.morphMs}ms cubic-bezier(0.3,1.28,0.4,1)`,
        `background-color ${NUB.morphMs}ms ease-out`,
        `border-color ${NUB.morphMs}ms ease-out`,
        `box-shadow ${NUB.morphMs * 2}ms ease-out`,
      ].join(', ')

  // The error label, or the one that is folding away.
  const tray =
    visual.shape === 'message' ? visual : departing?.shape === 'message' ? departing : null

  return (
    // `display: contents`: no box of its own, so nothing here is laid out any
    // differently — but a custom property set on it still reaches every
    // light inside.
    <div ref={voiceRef} className="contents">
      {/* The quarter halo — the pill's desktop-light language, bent around a
          corner: a blurred wash on the wallpaper itself, riding the voice
          while listening, one green flash for the ✓, a warm smoulder for an
          error. Centred ON the screen corner; the half that falls off-screen
          is clipped where nobody can see the cut. */}
      <HaloStack
        state={haloState}
        anchor="corner"
        reducedMotion={reducedMotion}
        geometry={{
          width: haloSize,
          height: haloSize,
          bottom: -haloSize / 2,
          ...(left ? { left: -haloSize / 2 } : { right: -haloSize / 2 }),
        }}
      />

      {/* The error label. Text does not fit inside a quarter-disc, so it rides
          in a capsule above the orb — the pill's material, like everything
          else. It yields to the cluster: a user reaching for Cancel mid-error
          wants the button, not to be told again what went wrong. */}
      {tray && !clusterUp ? (
        <div
          className={`nub-tray bar-label absolute flex items-center rounded-full px-3 py-1.5 ${
            left ? 'left-2.5' : 'right-2.5'
          }`}
          data-leaving={tray === departing ? 'true' : undefined}
          style={{
            bottom: tray.radius + 10,
            background: tray.background,
            border: `1px solid ${tray.border}`,
            boxShadow: BAR_SHADOW,
            color: 'rgba(255,255,255,0.94)',
          }}
        >
          <span className="max-w-[260px] truncate text-[11px] font-medium leading-[18px]">
            {tray.label}
          </span>
        </div>
      ) : null}

      {/* The start / stop ring. A sibling of the orb rather than a child: the
          orb clips its own overflow, and the whole point of the ring is that it
          leaves. */}
      {flourish ? (
        <NubFlourish
          key={flourish.key}
          kind={flourish.kind}
          orbRef={orbRef}
          left={left}
          radius={radius}
          edge={edge}
        />
      ) : null}

      <div
        ref={orbRef}
        data-testid={rehearsal ? undefined : 'bar-nub'}
        data-shape={visual.shape}
        data-corner={corner}
        role={rehearsal ? undefined : 'status'}
        aria-live={rehearsal ? undefined : visual.announce ? 'polite' : 'off'}
        aria-label={rehearsal ? undefined : visual.ariaLabel}
        className="nub-orb absolute overflow-hidden"
        style={{
          ...edge,
          width: visual.radius,
          height: visual.radius,
          borderRadius: radius,
          background: visual.background,
          border: `1px solid ${visual.border}`,
          boxShadow: visual.glow ? `${BAR_SHADOW}, ${visual.glow}` : BAR_SHADOW,
          // No backdrop-filter, same as the pill: on a transparent window it
          // samples nothing and costs the compositor every animated frame.
          color: 'rgba(255,255,255,0.94)',
          transition: morph,
        }}
      >
        {/* The aurora core: a conic band of indigo-violet light revolving
            around the screen corner, clipped by the disc. A square twice the
            orb's maximum radius, centred on the corner, spun by the compositor
            (transform only) — its size never changes, so the orb's own morph
            never forces it to relayout. Always mounted; `data-on` is what
            lights it (bar.css), and the inner span rides the voice. */}
        <span
          ref={auroraRef}
          aria-hidden="true"
          className="nub-aurora pointer-events-none absolute"
          data-on={auroraOn ?? undefined}
          style={{
            width: NUB.maxRadius * 2,
            height: NUB.maxRadius * 2,
            bottom: -NUB.maxRadius,
            ...(left ? { left: -NUB.maxRadius } : { right: -NUB.maxRadius }),
          }}
        >
          <span className="nub-aurora-light" />
        </span>

        {/* The pill's two glass coats, bent around the corner. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            borderRadius: radius,
            background:
              'linear-gradient(to bottom, rgba(255,255,255,0.11), rgba(255,255,255,0.02) 46%, rgba(0,0,0,0.10))',
          }}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
          style={{
            borderRadius: radius,
            background:
              'radial-gradient(120% 140% at 50% -30%, rgba(255,255,255,0.13), transparent 55%)',
          }}
        />

        <NubInterior
          visual={visual}
          departing={departing}
          levelRef={levelRef}
          reducedMotion={reducedMotion}
          left={left}
        />

        {/* The rim, lit by the voice: the disc's own edge as a level meter.
            Sat over the interior so the fan appears to glow through it.
            Always mounted; present only while listening (bar.css). */}
        <span
          aria-hidden="true"
          className="nub-rim pointer-events-none absolute inset-0"
          data-on={visual.shape === 'waveform' ? 'true' : undefined}
          style={{
            borderRadius: radius,
            border: '1.5px solid rgba(176,186,255,0.95)',
          }}
        />

        {/* The state lights tuck into the corner itself, where the orb is
            solid at every radius it ever takes: hands-free and command mode
            along the bottom edge, recording up the side, so a hands-free
            dictation during a recorded meeting shows both. */}
        {visual.handsFree ? (
          <StatusDot
            kind="handsFree"
            style={{ bottom: 4, ...(left ? { left: 11 } : { right: 11 }) }}
          />
        ) : null}
        {visual.command ? (
          <StatusDot
            kind="command"
            style={{ bottom: 4, ...(left ? { left: 11 } : { right: 11 }) }}
          />
        ) : null}
        {visual.recording ? (
          <StatusDot
            kind="recording"
            style={{ bottom: 11, ...(left ? { left: 4 } : { right: 4 }) }}
          />
        ) : null}
      </div>
    </div>
  )
}

/**
 * The orb's start / stop ring, following the disc's live radius for its
 * whole life — the same fix as the pill's ring (FlourishRing in Bar.tsx): a
 * ring drawn at the listening radius from its first frame sat outside a disc
 * that was still growing out of the corner.
 */
function NubFlourish({
  kind,
  orbRef,
  left,
  radius,
  edge,
}: {
  kind: Flourish
  orbRef: React.RefObject<HTMLDivElement | null>
  left: boolean
  radius: string
  edge: React.CSSProperties
}): React.JSX.Element {
  const ref = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    let frame = 0
    const follow = (): void => {
      frame = requestAnimationFrame(follow)
      const orb = orbRef.current
      const ring = ref.current
      if (!orb || !ring) return
      const style = getComputedStyle(orb)
      ring.style.width = style.width
      ring.style.height = style.height
    }
    follow()
    return () => cancelAnimationFrame(frame)
  }, [orbRef])

  return (
    <span
      ref={ref}
      aria-hidden="true"
      className="nub-flourish pointer-events-none absolute"
      data-kind={kind}
      style={{
        ...edge,
        borderRadius: radius,
        border: `1.5px solid ${BAR_FLOURISH_BORDER}`,
        boxShadow: BAR_FLOURISH_GLOW,
        transformOrigin: left ? 'bottom left' : 'bottom right',
      }}
    />
  )
}

/**
 * What is drawn inside the disc.
 *
 * The three animated shapes go to the canvas; the ✓ and the error glyph are
 * DOM, sat on the diagonal where the disc is deepest. Under Reduce Motion the
 * canvas is not mounted at all — a single static arc stands in, so the orb
 * still shows it can hear you without anything moving (PLAN §15.5).
 */
function NubInterior({
  visual,
  departing,
  levelRef,
  reducedMotion,
  left,
}: {
  visual: NubVisual
  departing: NubVisual | null
  levelRef: React.RefObject<number>
  reducedMotion: boolean
  left: boolean
}): React.JSX.Element | null {
  // Far enough from the corner to sit in the body of the disc, close enough
  // that a 14 px glyph still clears the arc at `activeRadius`.
  const diagonal = { bottom: 8, ...(left ? { left: 8 } : { right: 8 }) }

  // The resting sliver is empty glass, as the pill's is — the ring is the
  // whole idle statement, and an empty interior is also a free one: no canvas
  // is mounted, so an idle orb schedules nothing at all. A ✓ that was there a
  // moment ago gets its beat to leave.
  if (visual.shape === 'dots') {
    if (departing?.shape === 'check') {
      return (
        <span className="absolute" style={diagonal}>
          <CheckPulse reducedMotion={reducedMotion} leaving />
        </span>
      )
    }
    return null
  }

  if (visual.shape === 'message') {
    return (
      <svg
        viewBox="0 0 24 24"
        aria-hidden="true"
        className="absolute size-[14px]"
        style={diagonal}
        fill="none"
        stroke="rgba(255,178,160,0.95)"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 8v5M12 16.5h.01" />
        <circle cx="12" cy="12" r="9" />
      </svg>
    )
  }
  if (reducedMotion) {
    if (visual.shape === 'check') {
      return (
        <span className="absolute" style={diagonal}>
          <CheckPulse reducedMotion />
        </span>
      )
    }
    return <StaticArc shape={visual.shape} left={left} />
  }
  return (
    <>
      {/* The canvas keeps this slot across fan → arc → ✓, so the hand-offs
          inside it are drawn by one instance: the rays sink into the arc, and
          the arc fades as the ✓ grows. */}
      <span
        aria-hidden="true"
        className="absolute bottom-0"
        // The canvas only ever draws the bottom-left case; the other corner is
        // this one flip. The fan is near enough symmetric for it to be invisible,
        // and nothing mirrored here carries text.
        //
        // The anchoring has to move with it. The canvas is wider than the orb and
        // is clipped by it, and its polar origin is its own bottom-*left* pixel:
        // pinned `left: 0` and flipped about the left edge, that origin swings out
        // of the orb entirely and the whole fan is clipped away. Pin the edge the
        // corner is on, and mirror about that same edge.
        style={{
          ...(left ? { left: 0 } : { right: 0 }),
          transform: left ? undefined : 'scaleX(-1)',
          transformOrigin: left ? 'bottom left' : 'bottom right',
        }}
      >
        <NubCanvas
          shape={visual.shape}
          levelRef={levelRef}
          epoch={visual.shape === 'waveform' ? 1 : 0}
        />
      </span>
      {visual.shape === 'check' ? (
        <span className="absolute" style={diagonal}>
          <CheckPulse reducedMotion={reducedMotion} />
        </span>
      ) : null}
    </>
  )
}

/** Reduce Motion: one still arc instead of a dancing fan (PLAN §15.5). */
function StaticArc({
  shape,
  left,
}: {
  shape: 'dots' | 'waveform' | 'shimmer'
  left: boolean
}): React.JSX.Element {
  const size = shape === 'dots' ? NUB.idleDotRadius * 2 : NUB.fanRadius * 2
  return (
    <span
      aria-hidden="true"
      className="absolute bottom-0"
      style={{
        ...(left ? { left: 0 } : { right: 0 }),
        width: size,
        height: size,
        borderRadius: '50%',
        border: '1px solid rgba(255,255,255,0.9)',
        opacity: shape === 'waveform' ? 0.6 : 0.3,
        // Centred on the screen corner, so only its outer quarter shows.
        transform: `translate(${left ? '-50%' : '50%'}, 50%)`,
      }}
    />
  )
}
