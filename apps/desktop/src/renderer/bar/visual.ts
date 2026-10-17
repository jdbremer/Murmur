import {
  DICTATION_ERROR_LABEL,
  MOMENTARY_HOLD_MS,
  type BarVisibility,
  type DictationEvent,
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
  /**
   * The resting sliver.
   *
   * Much smaller than the 64 x 22 the pill shipped with, and deliberately so:
   * at rest this is an *indicator*, not a control. It sits over whatever the
   * user is working in all day, and the less of their screen it occupies the
   * better. Everything it used to offer is now one hover away, at a size worth
   * clicking (see {@link CLUSTER}).
   */
  idleWidth: 44,
  idleHeight: 8,
  /**
   * Height once there is something to show — a waveform, a shimmer, a ✓.
   *
   * 12, against the resting sliver's 8. Half again as tall, no more: this is
   * still the same hairline capsule, and every pixel of growth is screen the
   * user is trying to work in.
   */
  activeHeight: 12,
  /**
   * The error pill is the exception, and has to be: it carries 11 px type, and
   * type needs vertical room a waveform does not. Sizing it to `activeHeight`
   * would crop the very message the state exists to deliver.
   */
  messageHeight: 20,
  /**
   * **One width for the whole of the working part of a dictation** —
   * listening, transcribing and inserting all measure this.
   *
   * The single biggest change to how this reads. Those three states used to be
   * 104, 92 and 84 px, so a two-second dictation resized the capsule four
   * times before it collapsed: grow, shrink, shrink, shrink, gone. Each step
   * was individually defensible ("less to show, so less capsule") and the sum
   * was a pill that fidgeted while you were trying to think. It now grows
   * once, holds absolutely still through the work, and collapses once.
   *
   * 84 px is sized from the waveform below plus even margins, and is under
   * twice the resting width.
   */
  activeWidth: 84,
  /**
   * The ✓ is the one state that *should* differ: the work is over, and a
   * smaller capsule is how the pill starts getting out of the way.
   */
  insertedWidth: 60,
  /** Error pills size to their message, within these bounds. */
  errorMinWidth: 180,
  errorMaxWidth: 300,
  /** The window is 360 px wide; nothing may exceed it (see windows/bar.ts). */
  maxWidth: 344,
  /**
   * Every state change morphs over this (PLAN §2.1).
   *
   * 180, up from 150. The old curve overshot and sprang back, which *reads*
   * fast however long it lasts; a pure decelerate needs a little longer to
   * land as a settle rather than a snap. Still well inside the window main
   * leaves before it retires the Bar.
   */
  morphMs: 180,
  /** How long the ✓ pulse holds — shared with main's window retirement. */
  insertedHoldMs: MOMENTARY_HOLD_MS.inserted,
  /** Error auto-dismiss (PLAN §2.1) — likewise shared. */
  errorHoldMs: MOMENTARY_HOLD_MS.error,
  /**
   * Discrete bar defaults for the corner orb's rays (which pass their own
   * min/max) and its waveform history. The pill draws its own spectrum — see
   * {@link PILL}.
   */
  waveformBars: 12,
  waveformMinHeight: 2,
  waveformMaxHeight: 7,
  /** One shimmer sweep across the pill while processing. */
  shimmerPeriodMs: 1100,
} as const

/**
 * Near-black, per PLAN §2.1 — but *translucent*, at 0.80 rather than the 0.94
 * this shipped with.
 *
 * The resting sliver is deliberately see-through (0.60): its whole statement
 * is a drawn ring with the wallpaper dim behind it. Going to 0.94 the instant
 * someone spoke turned that ring into a solid black slab, and no amount of
 * matching the *shape* hides a change of material. At 0.80 the capsule is
 * still dark enough to carry a white waveform over a bright desktop, and still
 * visibly the same glass it was a frame earlier.
 */
export const BAR_BACKGROUND = 'rgba(18,18,23,0.80)'
/** Warm red for the error state. */
export const BAR_ERROR_BACKGROUND = 'rgba(72,20,22,0.95)'
export const BAR_BORDER = 'rgba(255,255,255,0.10)'
/**
 * The resting sliver's outline — much brighter than the active border. At rest
 * the capsule is empty and tiny; the outline *is* the pill, exactly as in the
 * reference product, where the idle state reads as a drawn ring rather than a
 * filled blob.
 */
export const BAR_IDLE_BORDER = 'rgba(255,255,255,0.32)'
/**
 * The resting sliver's fill — noticeably more translucent than the active
 * capsule. In the reference the idle pill is a drawn ring with the wallpaper
 * dimly visible through it; a solid black blob reads as a hole in the screen.
 */
export const BAR_IDLE_BACKGROUND = 'rgba(18,18,23,0.60)'
/**
 * The capsule's edge while it is actually hearing something — brighter, and
 * *cooled* towards the listening glow's indigo rather than plain white, so the
 * rim and the halo read as one light source instead of two coincidences.
 */
export const BAR_LISTENING_BORDER = 'rgba(190,199,255,0.34)'
export const BAR_ERROR_BORDER = 'rgba(255,148,132,0.35)'
/**
 * The capsule's edge treatment — a contact shadow and two inset lights.
 *
 * There is deliberately **no ambient drop shadow left**. This started as five
 * layers, lost `0 18px 44px` for hanging a dark smear under the pill, and then
 * lost `0 4px 10px` for the same reason: measured on the running app, that one
 * layer *was* the haze visible around the capsule on a white background. A
 * blurred shadow over a transparent window is not depth — the window has
 * nothing to cast onto, so it lands directly on whatever the user is reading.
 *
 * What is left cannot smear: a hairline contact shadow that stops the capsule
 * looking pasted on, an inset top light (the glass highlight), and a
 * half-pixel inner ring that reads as the polished edge of the glass. Every
 * one is 1 px or less, so on white there is an edge and nothing more.
 */
export const BAR_SHADOW =
  '0 1px 1px rgba(0,0,0,0.22), ' +
  'inset 0 1px 0 rgba(255,255,255,0.09), inset 0 0 0 0.5px rgba(255,255,255,0.05)'

/**
 * The hover buttons' shadow. A real one, unlike the pill's: they float above
 * the screen edge for as long as the pointer is on them, and on a white window
 * an unshadowed black chip looks printed on. Kept tight — a wide blur over a
 * transparent window lands on whatever the user is reading.
 */
export const CLUSTER_SHADOW = '0 1px 2px rgba(0,0,0,0.28), 0 4px 12px rgba(0,0,0,0.18)'

/**
 * A soft state-coloured rim glow layered onto {@link BAR_SHADOW}: cool while
 * listening, green for the ✓, warm for an error. Transitioned by the renderer,
 * so states bleed into each other instead of snapping.
 */
export const BAR_GLOW = {
  listening: '0 0 20px rgba(129,140,248,0.24)',
  inserted: '0 0 20px rgba(110,231,168,0.26)',
  error: '0 0 24px rgba(248,113,113,0.28)',
} as const

/** The start / stop ring's stroke and glow — the listening indigo. */
export const BAR_FLOURISH_BORDER = 'rgba(129,140,248,0.7)'
export const BAR_FLOURISH_GLOW = '0 0 14px rgba(129,140,248,0.32)'

/**
 * The ambient halo *behind* the capsule — a blurred radial wash on the desktop
 * itself. {@link BAR_GLOW} hugs the rim; this one falls on the wallpaper
 * around the pill, which is what makes a state change read as light coming on
 * rather than as a div being recoloured. It breathes while listening, flashes
 * once for the ✓, and smoulders steadily for an error.
 */
export const BAR_HALO = {
  listening: 'rgba(105,110,245,0.40)',
  inserted: 'rgba(74,222,128,0.44)',
  error: 'rgba(248,113,113,0.45)',
} as const

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

/** What the pill is drawing right now. */
export type BarShape =
  /** Dim static dots — the idle hint that the mic is there. */
  | 'dots'
  /** The live waveform. */
  | 'waveform'
  /** Bars collapsed into a left→right shimmer sweep. */
  | 'shimmer'
  /** The ✓ pulse. */
  | 'check'
  /** A short message. */
  | 'message'

export interface BarVisual {
  shape: BarShape
  width: number
  height: number
  background: string
  border: string
  /** Message text for `shape: 'message'`, otherwise empty. */
  label: string
  /** Extra state-coloured halo layered onto the base shadow, or null. */
  glow: string | null
  /** The latched hands-free indicator dot (PLAN §2.1 "Hands-free"). */
  handsFree: boolean
  /** True while this utterance is editing a selection (command mode). */
  command: boolean
  /** What VoiceOver and the window title announce. */
  ariaLabel: string
  /** True while the state is one an assistive tech should be told about. */
  announce: boolean
  /**
   * A meeting is being recorded right now (PLAN §18.2).
   *
   * Rendered as a steady red dot rather than folded into `shape`, because it
   * is orthogonal to what the pill is doing: dictation still owns the pill and
   * cycles through its own states, while this stays lit underneath the whole
   * time. It is also the only always-visible sign that a recording is running,
   * which makes it a consent surface rather than decoration — the pill is
   * forced visible while it is set.
   */
  recording: boolean
}

/**
 * The state model both indicator styles share: what each dictation state
 * *means* — its shape, colours, words. The corner orb draws it directly
 * ({@link describeNub}); the pill draws its own Island grammar over the same
 * states ({@link describePill}) and borrows the words.
 */
function describeBase(event: DictationEvent): BarVisual {
  switch (event.state) {
    case 'idle':
      return {
        shape: 'dots',
        width: BAR.idleWidth,
        height: BAR.idleHeight,
        background: BAR_IDLE_BACKGROUND,
        border: BAR_IDLE_BORDER,
        label: '',
        glow: null,
        handsFree: false,
        command: false,
        ariaLabel: 'Murmur is idle. Hold your dictation key to speak.',
        announce: false,
        recording: false,
      }
    case 'listening':
      return {
        shape: 'waveform',
        width: BAR.activeWidth,
        height: BAR.activeHeight,
        background: BAR_BACKGROUND,
        border: BAR_LISTENING_BORDER,
        label: '',
        glow: BAR_GLOW.listening,
        handsFree: event.handsFree,
        command: event.command,
        ariaLabel: event.command
          ? 'Listening — speak how to edit your selection'
          : event.handsFree
            ? 'Listening, hands-free mode'
            : 'Listening',
        announce: true,
        recording: false,
      }
    case 'processing':
      return {
        shape: 'shimmer',
        width: BAR.activeWidth,
        height: BAR.activeHeight,
        background: BAR_BACKGROUND,
        border: BAR_BORDER,
        label: '',
        glow: null,
        handsFree: false,
        command: event.command,
        ariaLabel: event.command
          ? 'Editing your selection'
          : event.stage === 'polishing'
            ? 'Polishing your words'
            : 'Transcribing',
        announce: true,
        recording: false,
      }
    case 'inserting':
      return {
        shape: 'shimmer',
        width: BAR.activeWidth,
        height: BAR.activeHeight,
        background: BAR_BACKGROUND,
        border: BAR_BORDER,
        label: '',
        glow: null,
        handsFree: false,
        command: false,
        ariaLabel: 'Inserting text',
        announce: true,
        recording: false,
      }
    case 'inserted':
      return {
        shape: 'check',
        width: BAR.insertedWidth,
        height: BAR.activeHeight,
        background: BAR_BACKGROUND,
        border: BAR_BORDER,
        label: '',
        glow: BAR_GLOW.inserted,
        handsFree: false,
        command: false,
        ariaLabel: `Inserted ${event.charCount} characters`,
        announce: true,
        recording: false,
      }
    case 'error':
      // The short, code-keyed label — never the event's `message`. See
      // DICTATION_ERROR_LABEL: the message can be a full instruction or an
      // unbounded string from an engine, and putting either here grew the pill
      // until it truncated away the part that told the user what to do. The
      // long form still reaches the user, through the Hub toast and (below)
      // through the pill's own aria-label.
      return {
        shape: 'message',
        width: errorWidth(DICTATION_ERROR_LABEL[event.code]),
        height: BAR.messageHeight,
        background: BAR_ERROR_BACKGROUND,
        border: BAR_ERROR_BORDER,
        label: DICTATION_ERROR_LABEL[event.code],
        glow: BAR_GLOW.error,
        handsFree: false,
        command: false,
        ariaLabel: event.message,
        announce: true,
        recording: false,
      }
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
   * 144 is sized from the inside out: eleven 3 px bars on a 3 px gap span
   * 63 px, the hands-free badge needs 26 px on the left and the timer 40 on
   * the right, and the spectrum stays centred between them.
   */
  width: 144,
  height: 28,
  /** The ✓ pulls the capsule into a circle, a touch taller than the pill. */
  checkSize: 30,
  /** Error pills size to their label, within these bounds. */
  messageMinWidth: 120,
  messageMaxWidth: 300,
  /** Glyph (14) + gap (6) + side padding (16 each) around the label. */
  messagePadding: 52,
  /** ~6.9 px per character of 12.5 px semibold SF. */
  messageCharWidth: 6.9,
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
  bars: 11,
  barWidth: 3,
  barGap: 3,
  /** A silent bar is a dot. */
  barMin: 3,
  /** Five px of black above and below the tallest bar. */
  barMax: 18,
  /** The transcribing ripple: one pass a second, ~half a bar of lag per dot. */
  rippleHz: 0.95,
  ripplePhase: 0.48,
  rippleLift: 6,
  /** The canvas the bars are drawn on — fixed, centred, clipped by the pill. */
  canvasWidth: 72,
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
   * The rim's turning disc: just wider than the lit capsule's diagonal
   * (√(144² + 28²) ≈ 147), and no wider — every pixel of it is rasterised.
   */
  rimDisc: 156,
  /** Two slow, different turns, so rim and bloom never visibly lock step. */
  rimTurnMs: 4600,
  bloomTurnMs: 7000,
  /** Reduce Motion: the level still shows, a few times a second. */
  reducedMotionFrameMs: 200,
} as const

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
  shape: PillShape
  width: number
  height: number
  /** The iridescent rim and the desktop bloom are on. */
  lit: boolean
  /** A one-off wash of colour behind the pill. */
  tone: 'success' | 'error' | null
  /** The small mark at the pill's leading edge while listening. */
  badge: 'handsFree' | 'command' | null
  /** The glyph beside the label, for `step` and `message`. */
  glyph: 'sparkle' | 'pen' | 'warning' | null
  label: string
  /** Hands-free shows how long it has been listening. */
  timer: boolean
  recording: boolean
  ariaLabel: string
  announce: boolean
}

/**
 * Map one dictation event to the pill.
 *
 * The words for assistive tech come from the shared state model unchanged, so
 * VoiceOver says exactly what it said before the redesign.
 */
export function describePill(event: DictationEvent, recording = false): PillVisual {
  const base = describeBase(event)
  const common = {
    lit: false,
    tone: null,
    badge: null,
    glyph: null,
    label: '',
    timer: false,
    recording,
    ariaLabel: base.ariaLabel,
    announce: base.announce,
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
        shape: 'spectrum',
        width: PILL.width,
        height: PILL.height,
        lit: true,
        badge: event.command ? 'command' : event.handsFree ? 'handsFree' : null,
        timer: event.handsFree,
      }
    case 'processing':
      if (event.command) {
        return {
          ...common,
          shape: 'step',
          width: PILL.width,
          height: PILL.height,
          glyph: 'pen',
          label: 'Editing',
        }
      }
      if (event.stage === 'polishing') {
        return {
          ...common,
          shape: 'step',
          width: PILL.width,
          height: PILL.height,
          glyph: 'sparkle',
          label: 'Polishing',
        }
      }
      return { ...common, shape: 'ripple', width: PILL.width, height: PILL.height }
    case 'inserting':
      return { ...common, shape: 'ripple', width: PILL.width, height: PILL.height }
    case 'inserted':
      return {
        ...common,
        shape: 'check',
        width: PILL.checkSize,
        height: PILL.checkSize,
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
        height: PILL.height,
        tone: 'error',
        glyph: 'warning',
        label,
      }
    }
  }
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

/** ~6.2 px per character at 11 px type, plus padding and the warning glyph. */
export function errorWidth(message: string): number {
  const measured = Math.round(70 + message.length * 6.2)
  return Math.min(BAR.errorMaxWidth, Math.max(BAR.errorMinWidth, measured))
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

export const NUB = {
  /** The sliver that shows when nothing is happening. */
  idleRadius: 22,
  /**
   * Every state that is not idle, at one size.
   *
   * The pill sizes each state separately — it has a width to spend, and a
   * short "Inserting" deserves less of it than a live waveform. The orb has no
   * such argument to make: the states differ in what is *drawn* inside it, and
   * resizing the disc between them meant the corner of the screen breathed in
   * and out four times per utterance. One size, entered once and left once, so
   * the only motion during a dictation is the fan responding to your voice.
   *
   * Small on purpose, too. Earlier versions went to 70 and then 46, and both
   * made the growth itself the event — something lunged out of the corner on
   * every key press. Under twice the idle sliver is enough to read as *on* at
   * a glance while staying furniture rather than a performance; the fan,
   * `arcRadius` and `idleDotRadius` are all sized as fractions of these two
   * radii, so moving either means moving those with it.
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
   * The canvas is fixed at this size and clipped by the disc, exactly as the
   * pill's is — that is what makes the fan look like it *emerges* from behind
   * the corner as the orb grows, rather than being redrawn at a new scale 60
   * times a second during a 170 ms morph.
   */
  canvas: 56,
  /** Slightly slower than the pill's: a bigger travel needs a longer beat. */
  morphMs: 170,
  /** The listening fan: rays radiating from the corner. */
  /**
   * Ray count follows the fan's radius: the rays are spread over a fixed 72°,
   * so their spacing is `fanRadius × span / (rays − 1)`. Eighteen of them at
   * this radius would sit ~2 px apart — solid, not a fan — so the count came
   * down with the geometry to keep the ~3 px gap the pill's waveform has.
   */
  rays: 11,
  rayWidth: 2,
  /**
   * Where the rays start, and how far they reach at full volume.
   *
   * Deliberately close to the rim — about two thirds out. Sitting the fan
   * halfway made the orb read as a small dial inside a large empty disc; out
   * here it reads as the edge of the thing responding, which is what a
   * waveform hugging the end of a capsule does.
   */
  fanRadius: 27,
  rayMinLength: 2,
  rayMaxLength: 12,
  /**
   * The fan's angular span in degrees, measured from the screen edge the orb
   * sits against. Held off 0 and 90 so the outermost rays are not lying flat
   * along the bezel, which reads as a rendering fault rather than as a taper.
   */
  spanStartDegrees: 9,
  spanEndDegrees: 81,
  /** Where the processing arc sweeps, and the idle dots sit — each about two
   * thirds of the way out of its own state's disc, like the fan. */
  arcRadius: 26,
  idleDotRadius: 13,
  idleDots: 3,
} as const

/**
 * The corner orb's presentation (the `corner` Bar style).
 *
 * Everything but the geometry is the pill's — same shapes, same colours, same
 * aria labels — because they are two drawings of one state machine, and a user
 * who switches styles should not have to relearn what green means.
 */
export interface NubVisual extends Omit<BarVisual, 'width' | 'height'> {
  /** Radius of the quarter-disc, in CSS px, measured from the screen corner. */
  radius: number
}

export function describeNub(event: DictationEvent, hovered = false, recording = false): NubVisual {
  const base = describeBase(event)
  const radius = Math.min(NUB.maxRadius, nubRadius(event) + (hovered ? NUB.hoverGrowth : 0))
  const { width: _width, height: _height, ...rest } = base
  return { ...rest, radius, recording }
}

/** Out, or in. The orb has exactly two sizes — see {@link NUB.activeRadius}. */
function nubRadius(event: DictationEvent): number {
  return event.state === 'idle' ? NUB.idleRadius : NUB.activeRadius
}

// ---------------------------------------------------------------------------
// The start / stop flourish
// ---------------------------------------------------------------------------

/** A ring blooming outward as dictation starts, or collapsing as it stops. */
export type Flourish = 'start' | 'stop'

/**
 * Which flourish — if any — a state transition earns.
 *
 * Only the edges of `listening` count. Not `processing`, not `inserted`: those
 * already have their own signals (the shimmer, the ✓), and a ring on every
 * transition would turn a punctuation mark into wallpaper. This is the moment
 * the user's key press either took or did not, which is the one thing they
 * cannot otherwise confirm without looking away from what they are typing into.
 */
export function flourishFor(
  previous: DictationEvent['state'],
  next: DictationEvent['state'],
): Flourish | null {
  if (previous === next) return null
  if (next === 'listening') return 'start'
  if (previous === 'listening') return 'stop'
  return null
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

  receive(event: DictationEvent, now: number): void {
    const hold = holdMsFor(event)
    if (hold > 0) {
      this.#momentary = { event, until: now + hold }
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
