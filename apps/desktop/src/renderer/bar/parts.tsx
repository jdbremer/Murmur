import { BAR_HALO } from './visual'

/**
 * The chrome both indicator styles share.
 *
 * The status dots, and the ambient halo. The dots stay here because the pill
 * puts them at its two ends and the orb tucks them into its corner, and what
 * they *mean* must never drift between the two drawings; the halo because it
 * is the same three lights bent around two shapes, and the rules for how a
 * light arrives and leaves (bar.css) must be the same for both.
 */

/** Which of the halo's three lights is up, if any. */
export type HaloState = keyof typeof BAR_HALO

/**
 * The ambient wash — the desktop-light behind the capsule, or around the
 * screen corner. See `.bar-halo-stack` in bar.css for the mechanics: three
 * blurred layers, one per colour, mounted for as long as the capsule is;
 * lighting a state is an opacity transition on that state's layer. The
 * listening layer's brightness rides the voice through `--bar-voice`, which
 * the owner writes per frame on an ancestor.
 *
 * `geometry` is the box the wash fills — the pill centres it on the capsule,
 * the orb centres it on the corner — and `anchor` says which of the two.
 */
export function HaloStack({
  state,
  anchor,
  geometry,
  reducedMotion,
}: {
  state: HaloState | null
  anchor: 'centre' | 'corner'
  geometry: React.CSSProperties
  reducedMotion: boolean
}): React.JSX.Element {
  const wash = (tone: HaloState): React.CSSProperties => ({
    // Fully transparent well inside the box, so the edge of the blur never
    // shows as a rectangle over the desktop.
    background: `radial-gradient(closest-side, ${BAR_HALO[tone]}, transparent 66%)`,
  })
  const on = (tone: HaloState): 'true' | undefined => (state === tone ? 'true' : undefined)
  return (
    <span
      aria-hidden="true"
      className="bar-halo-stack"
      data-anchor={anchor}
      data-reduced={reducedMotion ? 'true' : undefined}
      style={geometry}
    >
      <span className="bar-halo" data-tone="listening" data-on={on('listening')}>
        <span className="bar-halo-voice" style={wash('listening')} />
      </span>
      <span
        className="bar-halo"
        data-tone="inserted"
        data-on={on('inserted')}
        style={wash('inserted')}
      />
      <span className="bar-halo" data-tone="error" data-on={on('error')} style={wash('error')} />
    </span>
  )
}

/**
 * The small state lights: hands-free, command mode, meeting recording.
 *
 * Each style places them itself — the pill puts them at its two ends, the orb
 * tucks them into the corner — but what they mean and how they are drawn is
 * fixed here so the two can never drift apart.
 */
export const STATUS_DOTS = {
  /** Latched hands-free dictation (PLAN §2.1). */
  handsFree: {
    title: 'Hands-free — tap your key again or press Esc to stop',
    colour: '#6ee7a8',
    glow: 'rgba(110,231,168,0.8)',
    pulse: true,
  },
  /** This utterance edits the selection instead of typing over it. */
  command: {
    title: 'Editing your selection — speak the instruction',
    colour: '#7aa2ff',
    glow: 'rgba(122,162,255,0.85)',
    pulse: true,
  },
  /**
   * A meeting is being recorded.
   *
   * Red and steady rather than pulsing: this is the universal "recording"
   * signal, and a blinking light is easier to mistake for an animation than for
   * a state. It is the only always-visible sign that other people are being
   * recorded, so `isBarVisible` forces the indicator on screen whenever it is
   * lit — including when the user has set the Bar to Hidden.
   */
  recording: {
    title: 'Recording this meeting',
    colour: '#f87171',
    glow: 'rgba(248,113,113,0.85)',
    pulse: false,
  },
} as const

export function StatusDot({
  kind,
  className = '',
  style,
}: {
  kind: keyof typeof STATUS_DOTS
  className?: string
  style?: React.CSSProperties
}): React.JSX.Element {
  const dot = STATUS_DOTS[kind]
  return (
    <span
      title={dot.title}
      className={`absolute size-[5px] rounded-full ${dot.pulse ? 'bar-dot-pulse' : ''} ${className}`.trim()}
      style={{ background: dot.colour, boxShadow: `0 0 6px ${dot.glow}`, ...style }}
    />
  )
}
