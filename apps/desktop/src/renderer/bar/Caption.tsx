import { DORMANT_OPACITY } from './Pill'
import { PILL } from './visual'

/**
 * Where the caption sits: a fixed box above the pill and its light, so text
 * arriving can never move the pill. The box never resizes; words land in it.
 */
export const CAPTION = {
  width: 320,
  /** Three lines; older words scroll out of the top under a fade. */
  height: 66,
  /** From the window's bottom edge: the floor, the tallest pill, and air. */
  bottom: PILL.floor + 52,
} as const

/**
 * Live words above the pill while a streaming speech model hears them
 * (settings: livePartials).
 *
 * Built to the pill's motion rules (PLAN §2.1, and the Bar motion notes):
 *
 *  - **No layout effect on anything else.** Absolutely positioned at a fixed
 *    size with `contain: strict`, so a new word re-lays out the text inside
 *    this box and nothing outside it — the pill cannot jump because of a
 *    caption.
 *  - **Never fully transparent.** Hidden is {@link DORMANT_OPACITY}, not 0: a
 *    layer at 0 is not rasterised, and the first word of the first dictation
 *    would pay for it with a dropped frame.
 *  - **Only opacity animates**, the one property the compositor plays without
 *    repainting.
 *
 * Text is bottom-anchored and each line wrapped in its own background (the
 * inline-span caption style), so the newest words are always on the bottom
 * line, the background grows word by word with the text rather than as a box
 * resizing, and the oldest words leave through the top.
 */
export function Caption({
  text,
  shown,
  reducedMotion,
}: {
  text: string
  shown: boolean
  reducedMotion: boolean
}): React.JSX.Element {
  return (
    <div
      aria-live="off"
      aria-hidden={shown ? undefined : true}
      className="bar-caption"
      style={{
        width: CAPTION.width,
        height: CAPTION.height,
        bottom: CAPTION.bottom,
        opacity: shown ? 1 : DORMANT_OPACITY,
        transition: reducedMotion ? 'none' : 'opacity 140ms ease-out',
      }}
    >
      <p className="bar-caption-text">
        <span>{text}</span>
      </p>
    </div>
  )
}
