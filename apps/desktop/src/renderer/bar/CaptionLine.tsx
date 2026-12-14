import { useLayoutEffect, useMemo, useRef, useState } from 'react'

import { settleTokens, splitTail, type CaptionToken } from './caption-text'
import { Spring } from './spring'
import { CAPTION, DORMANT_OPACITY, type CaptionPhase } from './visual'

export interface CaptionContent {
  phase: CaptionPhase
  /** The words so far, as the streaming model heard them. */
  text: string
  /** At release: the text being inserted, which the line settles into. */
  inserted: string | null
}

/**
 * The words inside the live-caption Island (settings: livePartials).
 *
 * Mounted for as long as captions are on, at {@link DORMANT_OPACITY} when the
 * capsule is not a caption strip, so its layer is rasterised before the first
 * word rather than on it. The box is a fixed width, laid out once: the
 * capsule springs open around it and clips it, and a new word re-lays out one
 * line of text in a strictly contained box, never the pill.
 *
 * The line is one row that never wraps. Until it is full it reads from the
 * left; once full it stays anchored to its newest word, and each new word
 * slides the line along on a spring (`CaptionScroll`) instead of jumping it.
 * The last word shimmers while it may still grow (see `splitTail`).
 *
 * At release the line settles into the inserted text: words the polish
 * removed fade, the polished line takes over the raw one with every kept
 * word drawn where it was, the kept words slide to their new places
 * (`slideKeptWords`), and the punctuation and words it added drop in
 * (bar.css, `pill-caption-*`).
 * Opacity and transform only: nothing here repaints per frame but the
 * shimmer, which is the same `background-clip: text` sweep the pill's step
 * label already uses.
 */
export function CaptionLine({
  content,
  on,
  reducedMotion,
}: {
  content: CaptionContent
  on: boolean
  reducedMotion: boolean
}): React.JSX.Element {
  const boxRef = useRef<HTMLSpanElement | null>(null)
  const trackRef = useRef<HTMLSpanElement | null>(null)
  const [scroll] = useState(() => new CaptionScroll())
  const { stable, tail } = splitTail(content.text)
  const settle = useMemo(
    () => (content.inserted === null ? null : settleTokens(content.text, content.inserted)),
    [content.text, content.inserted],
  )

  useLayoutEffect(() => {
    const box = boxRef.current
    const track = trackRef.current
    if (!box || !track) return
    scroll.attach(box, track)
    return () => scroll.detach()
  }, [scroll])

  // At release: the kept words slide into the polished line.
  useLayoutEffect(() => {
    if (settle && !reducedMotion && boxRef.current) slideKeptWords(boxRef.current)
  }, [settle, reducedMotion])

  // After every new word: how far the line has outgrown its box.
  useLayoutEffect(() => {
    scroll.measure(reducedMotion)
  }, [scroll, content.text, reducedMotion])

  return (
    <span
      ref={boxRef}
      aria-hidden="true"
      className="pill-caption"
      data-phase={content.phase}
      data-reduced={reducedMotion ? 'true' : undefined}
      style={{
        left: CAPTION.textLeft,
        width: CAPTION.width - CAPTION.textLeft - CAPTION.textRight,
        opacity: on ? 1 : DORMANT_OPACITY,
      }}
    >
      <span
        className="pill-caption-layer"
        data-layer="live"
        data-hidden={settle ? 'true' : undefined}
      >
        <span ref={trackRef} className="pill-caption-track">
          {stable}
          <span
            className="pill-caption-tail"
            data-shimmer={content.phase === 'live' && !reducedMotion ? 'true' : undefined}
          >
            {tail}
          </span>
        </span>
      </span>
      {settle ? (
        <>
          <Tokens layer="raw" tokens={settle.raw} />
          <Tokens layer="inserted" tokens={settle.inserted} />
        </>
      ) : null}
    </span>
  )
}

function Tokens({
  layer,
  tokens,
}: {
  layer: 'raw' | 'inserted'
  tokens: CaptionToken[]
}): React.JSX.Element {
  let fresh = 0
  return (
    <span className="pill-caption-layer" data-layer={layer}>
      <span className="pill-caption-track">
        {tokens.map((token, index) => {
          const order = token.mark === 'fresh' && token.from === -1 ? fresh++ : 0
          return (
            // A real space, not a margin, so the raw line lays out exactly
            // as the live line it replaces.
            <span key={index} className="pill-caption-word" data-from={token.from}>
              {token.space ? ' ' : ''}
              <span
                data-mark={token.mark}
                data-moves={token.from === -1 ? undefined : 'true'}
                // The drop-ins follow one another along the line, briefly.
                style={
                  token.mark === 'fresh'
                    ? ({ '--i': Math.min(order, 12) } as React.CSSProperties)
                    : undefined
                }
              >
                {token.text}
              </span>
            </span>
          )
        })}
      </span>
    </span>
  )
}

/** When the kept words slide from the raw line's places to the polished line's. */
const SETTLE_MOVE = { delay: 150, duration: 420, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }

/**
 * The settle's FLIP: every word the polish kept is drawn where it sat in the
 * raw line, then slides to its place in the polished one. Measured once, at
 * release — one layout of two short lines in a contained box — and played as
 * compositor transforms.
 */
function slideKeptWords(box: HTMLElement): void {
  const raw = box.querySelectorAll<HTMLElement>('[data-layer="raw"] .pill-caption-word > span')
  const words = box.querySelectorAll<HTMLElement>('[data-layer="inserted"] .pill-caption-word')
  const rawLeft = Array.from(raw, (span) => span.getBoundingClientRect().left)
  for (const word of words) {
    const from = Number(word.dataset.from)
    const text = word.lastElementChild
    if (from < 0 || !text || rawLeft[from] === undefined) continue
    const dx = rawLeft[from] - text.getBoundingClientRect().left
    if (Math.abs(dx) < 0.5) continue
    word.animate([{ transform: `translateX(${dx.toFixed(2)}px)` }, { transform: 'none' }], {
      ...SETTLE_MOVE,
      fill: 'backwards',
    })
  }
}

/**
 * The line's slide along its box, as a spring with a FLIP: when a word makes
 * the line overflow by `delta` more, the line is drawn `delta` to the right —
 * exactly where it was — and springs back to rest, so the new word slides in
 * from the right edge rather than everything jumping left.
 */
class CaptionScroll {
  readonly #spring = new Spring(0, CAPTION.scroll)
  #box: HTMLElement | null = null
  #track: HTMLElement | null = null
  #overflow = 0
  #frame = 0
  #last = 0

  attach(box: HTMLElement, track: HTMLElement): void {
    this.#box = box
    this.#track = track
  }

  detach(): void {
    if (this.#frame) cancelAnimationFrame(this.#frame)
    this.#frame = 0
    this.#box = null
    this.#track = null
  }

  measure(reduced: boolean): void {
    const box = this.#box
    const track = this.#track
    if (!box || !track) return
    // One layout read per new word, of a box nothing outside depends on.
    const overflow = Math.max(0, track.offsetWidth - box.clientWidth)
    const delta = overflow - this.#overflow
    this.#overflow = overflow
    if (delta === 0) return
    if (reduced || delta < 0) {
      // Reduce Motion, or a new dictation's empty line: no slide.
      this.#spring.snap(0)
      this.#write(0)
      return
    }
    this.#spring.snap(this.#spring.value + delta)
    this.#spring.to(0)
    this.#write(this.#spring.value)
    if (!this.#frame) this.#frame = requestAnimationFrame(this.#step)
  }

  readonly #step = (now: number): void => {
    this.#frame = 0
    const dt = this.#last === 0 ? 1 / 60 : Math.min(0.064, (now - this.#last) / 1000)
    this.#last = now
    this.#write(this.#spring.step(dt))
    if (this.#spring.settled) {
      this.#last = 0
      return
    }
    this.#frame = requestAnimationFrame(this.#step)
  }

  #write(offset: number): void {
    if (this.#track)
      this.#track.style.transform = offset === 0 ? '' : `translateX(${offset.toFixed(2)}px)`
  }
}
