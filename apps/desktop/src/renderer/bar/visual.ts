import {
  DICTATION_ERROR_LABEL,
  MOMENTARY_HOLD_MS,
  type BarVisibility,
  type DictationEvent,
  type PillLook,
} from '@murmur/shared'

/**
 * The Bar's state → pixels mapping (PLAN §2.1) — pure, so it can be tested.
 *
 * Every number in this file is from the spec: the 64 × 22 idle capsule, the
 * ~160 px listening expansion, the ~150 ms ease-out morph, the ~2.5 s error
 * dismissal. The renderer reads them; it never invents them. Getting the
 * geometry wrong is the single most visible way this stage can fail, and it is
 * the one thing a machine with no display can still check.
 */

// ---------------------------------------------------------------------------
// Geometry & timing constants (PLAN §2.1)
// ---------------------------------------------------------------------------

export const BAR = {
  /** How long the ✓ holds — shared with main's window retirement. */
  insertedHoldMs: MOMENTARY_HOLD_MS.inserted,
  /** Error auto-dismiss (PLAN §2.1) — likewise shared. */
  errorHoldMs: MOMENTARY_HOLD_MS.error,
  /** The pill window is 360 px wide; nothing may exceed it (see windows/bar.ts). */
  maxWidth: 344,
} as const

/**
 * The hover buttons' shadow. A real one, unlike the pill's: they float above
 * the screen edge for as long as the pointer is on them, and on a white window
 * an unshadowed black chip looks printed on. Kept tight — a wide blur over a
 * transparent window lands on whatever the user is reading.
 */
export const CLUSTER_SHADOW = '0 1px 2px rgba(0,0,0,0.28), 0 4px 12px rgba(0,0,0,0.18)'

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

/**
 * What each dictation state says to assistive tech — the one part of the
 * state model both indicator styles share word for word. The pill draws the
 * Island grammar over the states ({@link describePill}) and the corner orb
 * borrows that ({@link describeNub}); VoiceOver hears exactly the same in
 * either, and exactly what it heard before the redesign.
 */
function describeWords(event: DictationEvent): { ariaLabel: string; announce: boolean } {
  switch (event.state) {
    case 'idle':
      return { ariaLabel: 'Murmur is idle. Hold your dictation key to speak.', announce: false }
    case 'listening':
      return {
        ariaLabel: event.command
          ? 'Listening — speak how to edit your selection'
          : event.handsFree
            ? 'Listening, hands-free mode'
            : 'Listening',
        announce: true,
      }
    case 'processing':
      return {
        ariaLabel: event.command
          ? 'Editing your selection'
          : event.stage === 'polishing'
            ? 'Polishing your words'
            : 'Transcribing',
        announce: true,
      }
    case 'inserting':
      return { ariaLabel: 'Inserting text', announce: true }
    case 'inserted':
      return { ariaLabel: `Inserted ${event.charCount} characters`, announce: true }
    case 'error':
      // The long form. The pill's own label is the short, code-keyed one —
      // see DICTATION_ERROR_LABEL.
      return { ariaLabel: event.message, announce: true }
  }
}

// ---------------------------------------------------------------------------
// The pill: Island (PLAN §2.1, the October redesign)
// ---------------------------------------------------------------------------

/**
 * The pill's geometry and motion, in one place so the tests can pin it.
 *
 * The redesign in one sentence: **a true-black capsule that moves like an
 * object and says what it is doing.** The previous pill was a translucent
 * 84 × 12 hairline whose working states all drew the same white line, so
 * "transcribing" and "polishing" were indistinguishable and nothing about it
 * changed with the Mac's appearance. This one borrows the Dynamic Island's
 * grammar instead:
 *
 *  - **Black in both appearances.** It reads as part of the machine, not as a
 *    window, and black is the one fill that holds its contrast over any
 *    wallpaper and any document. Light mode earns it a small contact shadow;
 *    dark mode a hairline rim. Nothing else changes.
 *  - **Springs, not curves.** Size and position are {@link Spring}s, so a
 *    morph interrupted by the next state bends instead of restarting.
 *  - **Content-led states.** A spectrum while you speak; the same bars sat
 *    down as a ripple while it transcribes; a named "Polishing" step; the
 *    capsule pulled into a circle around the ✓.
 *  - **One flourish, and only while it can hear you**: an iridescent rim and a
 *    bloom of the same light on the desktop behind it, brightening with your
 *    voice. The moment the key comes up the light goes out — it is the
 *    listening light, not decoration.
 */
export const PILL = {
  /**
   * The resting sliver — smaller than the 44 × 8 it replaces and still a
   * capsule, not a dot: the hover target stays the pill's own width plus
   * slack (see Bar.tsx `hits`).
   */
  restWidth: 40,
  restHeight: 8,
  /** Resting while a meeting records: just enough room for the red light. */
  restRecordingWidth: 48,
  restRecordingHeight: 14,
  /**
   * One size for the whole working part of a dictation — listening,
   * transcribing, polishing, inserting. The pill grows once, holds still while
   * you think, and collapses once; the old lesson (four widths per utterance
   * read as fidgeting) still holds.
   *
   * These are the Island's (and the Lantern's); the other looks size
   * themselves in {@link PILL_LOOKS}.
   *
   * 112 × 24, down from the first cut's 144 × 28, which read as too much
   * capsule while dictating. Sized from the inside out: nine 2.5 px bars on a
   * 2.5 px gap span 42.5 px, the hands-free badge needs 21 px on the left and
   * the timer 34 on the right, and the spectrum stays centred between them.
   */
  width: 112,
  height: 24,
  /** The ✓ pulls the capsule into a circle, a touch taller than the pill. */
  checkSize: 26,
  /** Error pills size to their label, within these bounds. */
  messageMinWidth: 110,
  messageMaxWidth: 300,
  /** Glyph (12) + gap (5) + side padding (14 each) around the label. */
  messagePadding: 45,
  /** ~6.6 px per character of 12 px semibold SF. */
  messageCharWidth: 6.6,
  /**
   * How far above the bottom of its window the pill sits.
   *
   * Room for the bloom to fade out on the desktop *below* the capsule. A
   * light clipped by the window's bottom edge would draw a hard horizontal
   * line across whatever the user is working in. The window drops by the same
   * amount, so the pill stays exactly where it was on screen: `BAR_FLOOR` in
   * `main/windows/bar-layout.ts` must equal this, and `bar-layout.test.ts`
   * asserts it.
   */
  floor: 24,
  /** The morph: settles in about half a second, one soft overshoot. */
  morph: { response: 0.46, damping: 0.74 },
  /**
   * The error shake — a stiff, barely damped spring kicked sideways, the way a
   * wrong password shakes the macOS login field. ~11 px of first swing.
   */
  shake: { response: 0.32, damping: 0.18 },
  shakeKick: 220,
  /** The listening light's brightness: smooth, never overshooting. */
  glow: { response: 0.42, damping: 1 },
  /** The spectrum. */
  bars: 9,
  barWidth: 2.5,
  barGap: 2.5,
  /** A silent bar is a dot. */
  barMin: 2.5,
  /** Five px of black above and below the tallest bar. */
  barMax: 14,
  /** The transcribing ripple: one pass a second, ~half a bar of lag per dot. */
  rippleHz: 0.95,
  ripplePhase: 0.55,
  rippleLift: 4.5,
  /** The canvas the bars are drawn on — fixed, centred, clipped by the pill. */
  canvasWidth: 56,
  /**
   * Hands-free: how far the spectrum steps towards the badge, so it sits
   * centred between badge and timer rather than on the capsule (bar.css).
   */
  timerShift: 5,
  /**
   * The bloom behind the pill: a soft disc of the rim's colours, this much
   * larger than the capsule, rasterised once and only ever scaled, turned and
   * faded by the compositor.
   *
   * The disc is drawn *small* — 120 px, scaled up to the ~200 × 70 it covers.
   * It is all soft gradient, so upscaling it is invisible, and rasterising a
   * quarter of the pixels is what keeps the first frame after the window
   * reappears inside its budget.
   */
  bloomSpreadX: 56,
  bloomSpreadY: 40,
  bloomDisc: 120,
  /**
   * The rim's turning disc: wider than the widest lit capsule's diagonal
   * (the Ribbon's √(124² + 24²) ≈ 126), and not much wider — every pixel of
   * it is rasterised.
   */
  rimDisc: 140,
  /** Two slow, different turns, so rim and bloom never visibly lock step. */
  rimTurnMs: 4600,
  bloomTurnMs: 7000,
  /** Reduce Motion: the level still shows, a few times a second. */
  reducedMotionFrameMs: 200,
} as const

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

/**
 * The live-caption Island (settings: livePartials, with a streaming speech
 * model): while words arrive the capsule grows, once, into a strip with the
 * spectrum at its leading end and the words after it.
 *
 * One size for the whole caption phase, for the same reason as the working
 * pill: the capsule grows when the first words land and holds still until the
 * text settles, never re-sizing per word. The text box inside is a fixed
 * width too, laid out once, so a capsule mid-spring clips it rather than
 * re-laying it out every frame.
 */
export const CAPTION = {
  width: 320,
  height: 28,
  /** Where the words start: clear of the badge and the spectrum. */
  textLeft: 80,
  textRight: 14,
  /** The spectrum's centre, from the capsule's centre, without and with the hands-free badge. */
  barsShift: -119,
  barsShiftBadge: -106,
  /** The words' slide when a new one pushes the line along. */
  scroll: { response: 0.34, damping: 0.92 },
  /**
   * The settle at release: removed words fade (0–160 ms), the polished line
   * takes over with the kept words sliding to their new places (150–570 ms),
   * its new punctuation and words drop in (from 320 ms), and it is held to be
   * read. Then the ✓.
   */
  settleMs: MOMENTARY_HOLD_MS.captionSettle,
  /**
   * The rim's turning disc while captions are on: wider than the strip's
   * diagonal, √(320² + 28²) ≈ 321 (PILL.rimDisc only covers the small
   * capsule). Sized whenever captions are on, not when the strip opens, so
   * the bigger disc is rasterised by the start-up rehearsal, not the first
   * word.
   */
  rimDisc: 330,
} as const

/** The looks whose capsule can become the caption strip: the bars-and-badge ones. */
export function supportsCaption(look: PillLook): boolean {
  return look === 'island' || look === 'lantern'
}

/**
 * What the caption strip is doing: words arriving, the text being finished
 * (transcribing, polishing), or settling into the inserted text.
 */
export type CaptionPhase = 'live' | 'working' | 'settle'

/**
 * Every look's working size, and the word its polishing step uses.
 *
 * The states, springs and timings are shared; what changes is how much
 * capsule each drawing needs. The Island and the Lantern hold a row of bars
 * and a badge and a timer. The Glow is nearly empty inside — its light is on
 * the rim — so it can be the smallest. The Ribbon's waves need length more
 * than height. Each look's ✓ is its own shape: the Island's circle, the
 * Glow's short lozenge with the light still on its edge, the Ribbon's thread
 * bent into a tick.
 */
export const PILL_LOOKS = {
  island: {
    width: PILL.width,
    height: PILL.height,
    checkWidth: PILL.checkSize,
    checkHeight: PILL.checkSize,
    polishGlyph: 'sparkle',
    polishLabel: 'Polishing',
  },
  glow: {
    width: 100,
    height: 22,
    checkWidth: 40,
    checkHeight: 22,
    polishGlyph: 'sparkle',
    polishLabel: 'Polishing',
  },
  ribbon: {
    width: 124,
    height: 24,
    checkWidth: 44,
    checkHeight: 24,
    polishGlyph: 'sparkle',
    polishLabel: 'Polishing',
  },
  /** October: the Island's shape; the cauldron's word. */
  lantern: {
    width: PILL.width,
    height: PILL.height,
    checkWidth: PILL.checkSize,
    checkHeight: PILL.checkSize,
    polishGlyph: 'moon',
    polishLabel: 'Brewing',
  },
} as const satisfies Record<
  PillLook,
  {
    width: number
    height: number
    checkWidth: number
    checkHeight: number
    polishGlyph: 'sparkle' | 'moon'
    polishLabel: string
  }
>

/**
 * The Ribbon look's waves (Siri's, inside a capsule).
 *
 * Three translucent waves, each a sine under a bell (`(4 / (4 + x⁴))⁴` over
 * x ∈ [−2, 2]), so they swell in the middle and vanish at both ends rather
 * than being clipped by the glass. Different frequencies, speeds and phases,
 * so the crests braid and never visibly repeat. In dark mode they add
 * (`lighter`), which is what makes the overlaps glow; on light glass adding
 * goes to white, so they are drawn with plain alpha in deeper colours.
 */
export const RIBBON = {
  waves: [
    { dark: '92,225,255', light: '0,150,210', frequency: 1.15, speed: 2.1, weight: 1, phase: 0 },
    {
      dark: '255,80,180',
      light: '220,40,140',
      frequency: 1.7,
      speed: -1.7,
      weight: 0.78,
      phase: 2.1,
    },
    {
      dark: '124,108,255',
      light: '90,70,230',
      frequency: 0.82,
      speed: 1.35,
      weight: 0.9,
      phase: 4.2,
    },
  ],
  /** Points per wave. */
  samples: 64,
  /** Clear of the capsule's rounded ends. */
  inset: 8,
  /** Silence still breathes a little: the waves never quite lie flat while listening. */
  restAmplitude: 2,
  /** Full voice adds this much: 10 px of peak in a 24 px capsule. */
  voiceAmplitude: 8,
  /** Polishing: low and pastel, behind the word. */
  polishAmplitude: 2.6,
  /** Half the thread's length before it bends into the ✓. */
  threadHalf: 50,
  /**
   * With a hands-free badge on the left or a timer on the right, the waves
   * and the thread start clear of them instead of running underneath.
   */
  crowdedInset: 32,
  crowdedThreadHalf: 27,
  /** One pass of the transcribing bead. */
  beadMs: 1100,
  amplitudeSpring: { response: 0.3, damping: 0.9 },
  tickSpring: { response: 0.34, damping: 0.9 },
} as const

export type RibbonWave = (typeof RIBBON.waves)[number]

/** The pill's colours. The body is the same in both appearances. */
export const PILL_COLOR = {
  body: '#000000',
  /** The hairline that keeps black legible on a dark wallpaper. */
  edge: 'rgba(255,255,255,0.16)',
  ink: '#ffffff',
  inkSoft: 'rgba(255,255,255,0.62)',
  handsFree: '#30d158',
  command: '#64a6ff',
  success: '#30d158',
  error: '#ff6b5e',
  recording: '#ff453a',
} as const

/**
 * The listening light: Apple-Intelligence iridescence, cyan through violet
 * and rose to amber and back. A conic gradient, so turning it moves the colour
 * round the rim without repainting a thing.
 */
export const PILL_IRIDESCENCE =
  'conic-gradient(from 0deg, #5ce1ff, #4f8cff, #9a6bff, #ff5fb0, #ffb34f, #ffe45c, #5ce1ff)'

/**
 * The Lantern's light: pumpkin, ember and witch-purple, with one sour slime
 * green to keep it from reading as plain autumn. Turned exactly like the
 * Island's, so it costs exactly the same.
 */
export const LANTERN_IRIDESCENCE =
  'conic-gradient(from 0deg, #ff7a1a, #ffb347, #ff5a1f, #8b3dff, #5b21b6, #7cff4f, #ff7a1a)'

/** Each look's edge light. The Ribbon has none: its waves are its light. */
export const LOOK_LIGHT: Record<PillLook, string | null> = {
  island: PILL_IRIDESCENCE,
  glow: PILL_IRIDESCENCE,
  ribbon: null,
  lantern: LANTERN_IRIDESCENCE,
}

/** What the pill draws inside itself. */
export type PillShape =
  /** Nothing — the resting sliver is the statement. */
  | 'rest'
  /** The live spectrum. */
  | 'spectrum'
  /** The bars sat down as dots, a ripple running through them. */
  | 'ripple'
  /** A named step: a glyph and a word ("Polishing", "Editing"). */
  | 'step'
  /** The ✓, in a circle. */
  | 'check'
  /** An error: warning glyph and a short label. */
  | 'message'

export interface PillVisual {
  /** Which drawing (settings: pillLook). */
  look: PillLook
  shape: PillShape
  width: number
  height: number
  /** The iridescent rim and the desktop bloom are on. */
  lit: boolean
  /** A one-off wash of colour behind the pill. */
  tone: 'success' | 'error' | null
  /** The small mark at the pill's leading edge while listening. */
  badge: 'handsFree' | 'command' | null
  /**
   * Other takes in flight (see {@link describeQueue}): a dot for each take
   * still on its way, and a red one when one of them failed. At the trailing
   * edge; `null` when there are none, which is every lone dictation.
   */
  queue: QueueMark | null
  /** The glyph beside the label, for `step` and `message`. */
  glyph: 'sparkle' | 'moon' | 'pen' | 'warning' | null
  label: string
  /** Hands-free shows how long it has been listening. */
  timer: boolean
  recording: boolean
  ariaLabel: string
  announce: boolean
  /** The capsule is the caption strip (see {@link CAPTION}). */
  caption: CaptionPhase | null
}

/**
 * Map one dictation event to the pill.
 *
 * The words for assistive tech come from the shared state model unchanged, so
 * VoiceOver says exactly what it said before the redesign.
 */
export function describePill(
  event: DictationEvent,
  recording = false,
  look: PillLook = 'island',
  caption: CaptionPhase | null = null,
): PillVisual {
  const base = describeState(event, recording, look)
  if (!caption || !supportsCaption(look)) return base
  const strip = { width: CAPTION.width, height: CAPTION.height, caption, timer: false }
  // Settling, the words are the whole statement: no bars, no light, no label.
  if (caption === 'settle') {
    return { ...base, ...strip, shape: 'step', lit: false, tone: null, glyph: null, label: '' }
  }
  // Transcribing and polishing alike: the ripple where the bars were, and the
  // line dimmed (bar.css). The step's word would have nowhere to go.
  if (caption === 'working') return { ...base, ...strip, shape: 'ripple', glyph: null, label: '' }
  return { ...base, ...strip }
}

function describeState(event: DictationEvent, recording: boolean, look: PillLook): PillVisual {
  const words = describeWords(event)
  const queue = describeQueue(event)
  const size = PILL_LOOKS[look]
  const working = { width: size.width, height: size.height }
  const common = {
    look,
    lit: false,
    tone: null,
    badge: null,
    glyph: null,
    label: '',
    timer: false,
    recording,
    ariaLabel: words.ariaLabel + queueWords(queue),
    announce: words.announce,
    caption: null,
    queue,
  } satisfies Partial<PillVisual>

  switch (event.state) {
    case 'idle':
      return {
        ...common,
        shape: 'rest',
        width: recording ? PILL.restRecordingWidth : PILL.restWidth,
        height: recording ? PILL.restRecordingHeight : PILL.restHeight,
      }
    case 'listening':
      return {
        ...common,
        ...working,
        shape: 'spectrum',
        lit: true,
        badge: event.command ? 'command' : event.handsFree ? 'handsFree' : null,
        timer: event.handsFree,
      }
    case 'processing':
      if (event.command) {
        return { ...common, ...working, shape: 'step', glyph: 'pen', label: 'Editing' }
      }
      if (event.stage === 'polishing') {
        return {
          ...common,
          ...working,
          shape: 'step',
          glyph: size.polishGlyph,
          label: size.polishLabel,
        }
      }
      return { ...common, ...working, shape: 'ripple' }
    case 'inserting':
      return { ...common, ...working, shape: 'ripple' }
    case 'inserted':
      return {
        ...common,
        shape: 'check',
        width: size.checkWidth,
        height: size.checkHeight,
        tone: 'success',
      }
    case 'error': {
      // The short, code-keyed label, never the event's `message` — see
      // DICTATION_ERROR_LABEL. The long form is the aria-label.
      const label = DICTATION_ERROR_LABEL[event.code]
      return {
        ...common,
        shape: 'message',
        width: messageWidth(label),
        height: size.height,
        tone: 'error',
        glyph: 'warning',
        label,
      }
    }
  }
}

export interface QueueMark {
  /** Takes still on their way besides the one shown: one dot each. */
  count: number
  /** One of them failed; its error is shown once they have all settled. */
  failed: boolean
}

/**
 * The marks for takes in flight besides the one on the pill.
 *
 * A press while an earlier take is still being transcribed or polished starts
 * a new take (orchestrator.ts). The take being recorded owns the pill — its
 * waveform, its badge, its timer — and the earlier ones are only this: small
 * dots at the trailing edge, one per take, breathing while they work. A take
 * that lands simply removes its dot; the text arriving in the app is the
 * feedback, and the ✓ is kept for the last. One that fails turns into a red
 * dot rather than an error over the top of someone still speaking.
 */
export function describeQueue(event: DictationEvent): QueueMark | null {
  if (event.state !== 'listening' && event.state !== 'processing' && event.state !== 'inserting')
    return null
  const count = event.queued ?? 0
  const failed = event.queueFailed === true
  return count > 0 || failed ? { count, failed } : null
}

/** The queue marks, said: appended to the state's own words. */
function queueWords(queue: QueueMark | null): string {
  if (!queue) return ''
  const parts: string[] = []
  if (queue.count > 0)
    parts.push(`${queue.count} more ${queue.count === 1 ? 'dictation' : 'dictations'} on the way`)
  if (queue.failed) parts.push('one did not make it')
  return ` — ${parts.join(', ')}`
}

/** The error pill's width: its label, its glyph and padding, within bounds. */
export function messageWidth(label: string): number {
  const measured = Math.round(PILL.messagePadding + label.length * PILL.messageCharWidth)
  return Math.min(PILL.messageMaxWidth, Math.max(PILL.messageMinWidth, measured))
}

/**
 * The hands-free timer's text: `0:07`, `1:42`, `12:05`. Tabular figures in
 * the renderer keep it from jittering as the seconds tick.
 */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}

// ---------------------------------------------------------------------------
// The start-up rehearsal
// ---------------------------------------------------------------------------

/**
 * The pill's invisible rehearsal at start-up (PLAN §2.1 "warm start").
 *
 * Measured, not supposed (September): the first dictation after an install, an
 * Electron upgrade or a macOS update dropped 150–600 ms of frames several
 * times over, because every drawing the pill makes needs a GPU pipeline
 * compiled on first use and the compile lands on the GPU process's main thread
 * mid-morph. Compiled pipelines are cached machine-wide, so it is strictly a
 * first-impression problem — exactly the dictation a new user judges the app
 * by, and exactly what a redesign full of new drawings brings back.
 *
 * So as soon as the Bar mounts it plays every state once, over the resting
 * pill, at an opacity nobody can see.
 */
export const WARMUP = {
  /** After mount, so the resting pill's own first paint is never delayed. */
  delayMs: 400,
  /**
   * Faint enough to be invisible over any wallpaper, and not zero: the
   * compositor skips a fully transparent layer entirely, so nothing would be
   * rasterised and nothing compiled.
   */
  opacity: 0.02,
  /** Long enough for each drawing to be rasterised a few times; no longer. */
  stepMs: 220,
} as const

/** The states the rehearsal plays, in order, each held for `WARMUP.stepMs`. */
export function warmupSequence(): ReadonlyArray<{ event: DictationEvent; ms: number }> {
  const ms = WARMUP.stepMs
  return [
    // Hands-free, so the badge and the timer are rehearsed with the spectrum
    // and the lit rim.
    { event: { state: 'listening', handsFree: true, level: 0.6, command: false }, ms },
    { event: { state: 'listening', handsFree: false, level: 0.6, command: true }, ms },
    { event: { state: 'processing', stage: 'transcribing', command: false }, ms },
    { event: { state: 'processing', stage: 'polishing', command: false }, ms },
    { event: { state: 'inserted', charCount: 1, method: 'paste' }, ms },
    { event: { state: 'error', code: 'no-speech', message: 'rehearsal' }, ms },
    // Back to rest, so the departures — the ✓ and the light fading — are
    // rehearsed too.
    { event: { state: 'idle' }, ms },
  ]
}

function clampWidth(width: number): number {
  return Math.min(BAR.maxWidth, Math.round(width))
}

// ---------------------------------------------------------------------------
// The hover cluster
// ---------------------------------------------------------------------------

/**
 * Geometry of the floating buttons that replace the pill on hover.
 *
 * A labelled primary button at a real click target size, plus round chips for
 * the rest. The old design put three 18 px glyphs *inside* a 22 px capsule,
 * which is smaller than any platform's minimum touch target and gave the most
 * common action — start dictating — no button at all.
 */
export const CLUSTER = {
  /** The round buttons. */
  chipSize: 34,
  gap: 8,
  /** The floating label above the hovered button ("Dictate fn"). */
  tooltipHeight: 28,
  tooltipGap: 8,
  /**
   * How long the pointer must rest on the pill before the buttons open.
   *
   * Hover *intent*, and it is what separates "responsive" from "touchy": with
   * zero delay the row fired for every pointer that merely crossed the bottom
   * of the screen, and the swap played dozens of times an hour uninvited.
   * ~100 ms is imperceptible when you meant it and still filters most
   * pass-throughs when you did not.
   */
  openDelayMs: 100,
  /**
   * How long the row survives the pointer stepping outside before it closes.
   *
   * The forgiveness window: slipping 2 px past the edge mid-reach no longer
   * yanks the buttons away. Deliberately longer than the open delay — losing
   * UI you were using is worse than briefly seeing UI you are done with.
   */
  closeGraceMs: 300,
  /** The pill's cross-fade under the morphing row. */
  fadeMs: 160,
  /**
   * How long the row lingers after the close fires, animating out. Before
   * this existed the cluster unmounted on the frame the hover ended, which
   * was the single cheapest-looking moment on the whole surface.
   *
   * There is deliberately no per-button stagger. The row morphs in as ONE
   * unit, scaling up out of the pill's silhouette and shrinking back into it
   * on the way out — continuity of shape is what makes it read as the pill
   * *becoming* the buttons rather than being replaced by them.
   */
  leaveMs: 140,
} as const

export type ClusterAction = 'dictate' | 'stop' | 'cancel' | 'scratchpad' | 'mic' | 'hub'

export interface ClusterButton {
  action: ClusterAction
  /** The tooltip text and the accessible name. */
  label: string
  tone: 'default' | 'accent' | 'destructive'
}

export interface ClusterSpec {
  /** The round buttons, left to right. */
  chips: ClusterButton[]
  width: number
  height: number
}

/**
 * Which buttons the cluster shows for the current state.
 *
 * One row of round buttons, exactly as the reference product draws it; the
 * label is not printed on the button but floats above the hovered one as a
 * tooltip ("Dictate fn"). Three layouts, and the reasoning behind the split is
 * about what the mouse can honestly do:
 *
 *  - **At rest** the cluster is a launcher: dictate, jot a note, pick a mic,
 *    open the Hub.
 *  - **Hands-free** was started by a click (or a double-tap), so it can be
 *    ended by one: Stop finishes the utterance and inserts it. Discard sits
 *    beside it for throwing the utterance away instead.
 *  - **Anything else in flight** — a physically-held key, transcription,
 *    insertion — offers Cancel only. There is no "stop and keep" for a held
 *    key: the way to end that is to let go, and a Stop button that silently
 *    meant Cancel would be a lie about what the click does.
 *
 * The momentary `inserted` and `error` states fall through to the resting
 * layout: they are already over, and a Cancel button for a finished dictation
 * cancels nothing.
 */
export function describeCluster(event: DictationEvent): ClusterSpec {
  const chips = clusterButtons(event)
  return {
    chips,
    width: clampWidth(chips.length * CLUSTER.chipSize + (chips.length - 1) * CLUSTER.gap),
    height: CLUSTER.chipSize,
  }
}

function clusterButtons(event: DictationEvent): ClusterButton[] {
  if (event.state === 'listening' && event.handsFree) {
    return [
      { action: 'stop', label: 'Stop', tone: 'accent' },
      { action: 'cancel', label: 'Discard', tone: 'destructive' },
      { action: 'mic', label: 'Microphone', tone: 'default' },
    ]
  }

  if (event.state === 'listening' || event.state === 'processing' || event.state === 'inserting') {
    return [
      { action: 'cancel', label: 'Cancel', tone: 'destructive' },
      { action: 'mic', label: 'Microphone', tone: 'default' },
    ]
  }

  return [
    { action: 'dictate', label: 'Dictate', tone: 'accent' },
    { action: 'scratchpad', label: 'New note', tone: 'default' },
    { action: 'mic', label: 'Microphone', tone: 'default' },
    { action: 'hub', label: 'Open Murmur', tone: 'default' },
  ]
}

// ---------------------------------------------------------------------------
// The corner orb ("nub")
// ---------------------------------------------------------------------------

/**
 * The corner orb's geometry — the Island bent around a screen corner.
 *
 * Everything the pill is, the orb is too: the same true black, the same
 * springs, the same states and glyphs, the same iridescent light lit only
 * while it can hear you. What changes is the shape: a quarter-disc centred on
 * the screen corner, so every drawing inside it is polar. All positions below
 * are measured from that corner (x along the bottom edge, y up the side), for
 * the bottom-left case; the bottom-right one is its mirror image.
 */
/** Clear of the active disc and of hovering's growth, with a hair to spare. */
const NUB_QUEUE_X = 42 + 6 + 4

export const NUB = {
  /** The sliver that shows when nothing is happening. */
  idleRadius: 22,
  /**
   * Every state that is not idle, at one size.
   *
   * The pill has a width to spend and spends it (the ✓ closes into a circle,
   * an error fits its label). The orb has no such argument to make: resizing
   * the disc between states made the corner of the screen breathe in and out
   * four times per utterance. One size, entered once and left once, so the
   * only motion during a dictation is the light and the rays answering your
   * voice.
   *
   * Small on purpose, too. Earlier versions went to 70 and then 46, and both
   * made the growth itself the event — something lunged out of the corner on
   * every key press. The rays, the glyphs and the lights are all placed
   * against these two radii, so moving either means moving them with it.
   */
  activeRadius: 42,
  /** Hovering grows it, the way hovering widens the pill. */
  hoverGrowth: 6,
  /** Nothing may reach the window edge (320 × 300). */
  maxRadius: 120,
  /**
   * How far the window hangs *below* the screen, so macOS's window-corner
   * rounding is off-panel and cannot clip the orb's point. The screen's bottom
   * edge is therefore this far up from the bottom of the page, and everything
   * the corner style draws is positioned against that line rather than against
   * the page.
   *
   * Must equal `NUB_OVERHANG` in `main/windows/bar-layout.ts` — the two are a
   * pair, and `bar-layout.test.ts` asserts they have not drifted.
   */
  overhang: 24,
  /**
   * The canvas the rays are drawn on: fixed, pinned into the corner and
   * clipped by the disc, exactly as the pill's is clipped by the capsule. That
   * is what makes the rays look like they *emerge* from behind the screen edge
   * as the orb grows, and nothing is re-measured during the morph.
   */
  canvas: 56,
  /**
   * The spectrum, fanned around the corner: the pill's bars as rays. Seven,
   * not eleven — they are spread over 70° at a 26 px radius, and seven keeps
   * the pill's ~3 px of black between neighbours where they start.
   */
  rays: 7,
  /** As wide as the pill's bars; a silent ray is a dot this size. */
  rayWidth: 3,
  /** Where each ray's dot sits, from the corner. */
  fanRadius: 26,
  /** How far a ray reaches past its dot at full voice. */
  rayMaxLength: 12,
  /**
   * The fan's span in degrees, up from the bottom edge. Held off 0 and 90 so
   * the outermost rays do not lie flat along the bezel, which reads as a
   * rendering fault rather than as a taper.
   */
  spanStartDegrees: 10,
  spanEndDegrees: 80,
  /** The transcribing ripple's lift — a little less than the pill's 6 px. */
  rippleLift: 5,
  /**
   * The glyph in the body of the disc — the ✓, the warning, the sparkle and
   * the pen of a named step. A 14 px box this far in from both edges, so it
   * sits on the diagonal where the disc is deepest.
   */
  mark: { inset: 9, size: 14 },
  /**
   * The hands-free / command badge, along the bottom edge inside the fan —
   * where the pill puts it at its leading edge.
   */
  badge: { x: 10, y: 3, size: 10 },
  /**
   * The queue's dots (see {@link describeQueue}), on a black chip just outside
   * the disc along the bottom edge. Inside, every spot is spoken for — the
   * fan runs from 10° to 80° and out to its full reach, the badge and the
   * mark take the rest — and the dots must not be mistaken for a ray.
   */
  queue: { x: NUB_QUEUE_X, y: 3, height: 11 },
  /** The meeting-recording light, up the side, inside even the idle sliver. */
  recordingLight: { x: 3, y: 14, size: 5 },
  /**
   * The rim's turning disc. It is centred not on the corner but this far into
   * the disc, near its centroid: seen from there the lit arc spans ~150° of
   * the gradient, so the light moves through several colours at once, as it
   * does round the pill. Wide enough to cover the arc at the hovered radius.
   */
  rimCentre: 16,
  rimDisc: 80,
  /** The bloom: a disc of the light centred on the corner, this much wider than the orb. */
  bloomSpread: 52,
  bloomDisc: 120,
  /** The error label's capsule stands this far above the orb. */
  trayGap: 10,
} as const

/**
 * The corner orb's presentation (the `corner` Bar style).
 *
 * The pill's own description with a radius in place of a width and height:
 * they are two drawings of one state machine, and a user who switches styles
 * should not have to relearn what the light, the glyphs or green mean. The
 * hands-free timer is the one thing left out — there is no room for it in a
 * quarter-disc, and the lock badge and the aria label still say hands-free.
 */
export interface NubVisual extends Omit<PillVisual, 'width' | 'height' | 'timer'> {
  /** Radius of the quarter-disc, in CSS px, measured from the screen corner. */
  radius: number
}

export function describeNub(event: DictationEvent, hovered = false, recording = false): NubVisual {
  const { width: _width, height: _height, timer: _timer, ...rest } = describePill(event, recording)
  const radius = Math.min(NUB.maxRadius, nubRadius(event) + (hovered ? NUB.hoverGrowth : 0))
  return { ...rest, radius }
}

/** Out, or in. The orb has exactly two sizes — see {@link NUB.activeRadius}. */
function nubRadius(event: DictationEvent): number {
  return event.state === 'idle' ? NUB.idleRadius : NUB.activeRadius
}

/**
 * The pointer region the Bar window claims while the cluster is up.
 *
 * Fixed, and larger than any cluster, on purpose. The pill is a 10 px sliver;
 * hovering it collapses it to nothing and replaces it with a 30 px row, so
 * hit-testing against the *live* geometry moves the boundary out from under the
 * pointer and the two states flicker against each other. Testing against a
 * stable rectangle instead means the hover you started can only be ended by
 * actually leaving it.
 */
export const HOVER_ZONE = {
  width: BAR.maxWidth,
  // Buttons + the tooltip floating above them, plus slack.
  height: 100,
} as const

// ---------------------------------------------------------------------------
// Momentary states
// ---------------------------------------------------------------------------

/**
 * `inserted` and `error` are momentary: main emits them and immediately settles
 * the machine back to `idle`. The Bar has to hold them anyway — a ✓ that
 * vanishes in 40 ms is not a confirmation, and PLAN §2.1 gives the error pill
 * ~2.5 s. So the renderer keeps showing the momentary event until its hold
 * expires, then shows whatever the machine has moved on to.
 *
 * Pure and clock-injected: `now` is always passed in, never read here.
 */
export class BarPresenter {
  #latest: DictationEvent = { state: 'idle' }
  #momentary: { event: DictationEvent; until: number } | null = null

  /**
   * `heldFrom` delays the start of a momentary hold: the ✓ waits for a live
   * caption to finish settling, and is then held for its full time.
   */
  receive(event: DictationEvent, now: number, heldFrom = now): void {
    const hold = holdMsFor(event)
    if (hold > 0) {
      this.#momentary = { event, until: Math.max(now, heldFrom) + hold }
      // The machine settles to idle when it emits a momentary event, but it
      // does NOT emit that idle — `RESTING_STATE` moves silently. Without this
      // line the presenter would fall back to the stale pre-momentary event
      // (`inserting`, usually) when the hold expires, and the pill would say
      // "Inserting…" forever after every successful dictation.
      this.#latest = { state: 'idle' }
      return
    }
    this.#latest = event
    // A new utterance beginning cancels a lingering ✓ or error immediately.
    if (event.state !== 'idle') this.#momentary = null
  }

  /** What the pill should be showing at `now`. */
  present(now: number): DictationEvent {
    const momentary = this.#momentary
    if (momentary && momentary.until > now) return momentary.event
    if (momentary) this.#momentary = null
    return this.#latest
  }

  /** When the next change happens with no further input, or `null`. */
  expiresAt(): number | null {
    return this.#momentary?.until ?? null
  }
}

export function holdMsFor(event: DictationEvent): number {
  if (event.state === 'inserted') return BAR.insertedHoldMs
  if (event.state === 'error') return BAR.errorHoldMs
  return 0
}

/**
 * Whether the pill should be on screen at all (PLAN §2.1 visibility modes).
 *
 * Main also hides and shows the *window*; this is the renderer agreeing with it,
 * so a Bar that is visible for any other reason (a stale window, a dev build
 * with the window forced open) still respects the user's choice.
 */
export function isBarVisible(
  mode: BarVisibility,
  event: DictationEvent,
  recording = false,
): boolean {
  // A recording in progress overrides every visibility preference, including
  // Hidden. Someone else is being recorded, and the person who started it must
  // be able to see that at a glance without opening anything — a silent
  // recorder with no indicator is the behaviour this feature must never have.
  if (recording) return true
  switch (mode) {
    case 'always':
      return true
    case 'hidden':
      return false
    case 'showWhileDictating':
      return event.state !== 'idle'
  }
}
