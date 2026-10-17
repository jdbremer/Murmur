import { describe, expect, it } from 'vitest'

import { DICTATION_ERROR_LABEL, type DictationEvent } from '@murmur/shared'

import {
  BAR,
  BarPresenter,
  CLUSTER,
  describeCluster,
  describeNub,
  describePill,
  errorWidth,
  flourishFor,
  formatElapsed,
  holdMsFor,
  HOVER_ZONE,
  isBarVisible,
  messageWidth,
  NUB,
  PILL,
  WARMUP,
  warmupSequence,
} from '../src/renderer/bar/visual'

/**
 * The Bar is built on a machine with no display, so its geometry is asserted
 * rather than eyeballed. Every number below traces to PLAN §2.1.
 */

const listening: DictationEvent = {
  state: 'listening',
  handsFree: false,
  level: 0.5,
  command: false,
}
const processing: DictationEvent = {
  state: 'processing',
  stage: 'transcribing',
  command: false,
}
const polishing: DictationEvent = {
  state: 'processing',
  stage: 'polishing',
  command: false,
}
const inserted: DictationEvent = { state: 'inserted', charCount: 27, method: 'paste' }
const failed: DictationEvent = { state: 'error', code: 'no-speech', message: "Didn't catch that" }

describe('describePill', () => {
  it('rests as a small, still, black sliver', () => {
    const visual = describePill({ state: 'idle' })
    expect(visual.shape).toBe('rest')
    expect(visual.width).toBe(PILL.restWidth)
    expect(visual.height).toBe(PILL.restHeight)
    expect(visual.lit).toBe(false)
    expect(visual.tone).toBeNull()
    expect(visual.label).toBe('')
  })

  it('draws the live spectrum, lit, while listening', () => {
    const visual = describePill(listening)
    expect(visual.shape).toBe('spectrum')
    expect(visual.width).toBe(PILL.width)
    expect(visual.height).toBe(PILL.height)
    expect(visual.lit).toBe(true)
    expect(visual.badge).toBeNull()
    expect(visual.timer).toBe(false)
  })

  it('marks hands-free with the latch and a running timer', () => {
    const visual = describePill({ ...listening, handsFree: true })
    expect(visual.badge).toBe('handsFree')
    expect(visual.timer).toBe(true)
    expect(visual.ariaLabel).toContain('hands-free')
  })

  it('marks command mode with the pen, and says so', () => {
    const visual = describePill({ ...listening, command: true })
    expect(visual.badge).toBe('command')
    expect(visual.ariaLabel).toContain('edit your selection')
  })

  it('lights up only while it can hear you', () => {
    // The rim and bloom are the listening light, not decoration: the moment
    // the key comes up they go out.
    for (const event of [{ state: 'idle' } as const, processing, polishing, inserted, failed]) {
      expect(describePill(event).lit).toBe(false)
    }
    expect(describePill({ state: 'inserting' }).lit).toBe(false)
  })

  it('sits the bars down into a ripple while transcribing and inserting', () => {
    expect(describePill(processing).shape).toBe('ripple')
    expect(describePill({ state: 'inserting' }).shape).toBe('ripple')
  })

  it('names polishing, so it can be told apart from transcribing', () => {
    // The old pill drew the same hairline for both — the redesign's first
    // complaint. Polishing is now a named step with its own glyph.
    const visual = describePill(polishing)
    expect(visual.shape).toBe('step')
    expect(visual.label).toBe('Polishing')
    expect(visual.glyph).toBe('sparkle')
    expect(visual.ariaLabel).toContain('Polishing')
    expect(describePill(processing).label).toBe('')
  })

  it('names an edit as an edit, whichever stage it is in', () => {
    for (const stage of ['transcribing', 'polishing'] as const) {
      const visual = describePill({ state: 'processing', stage, command: true })
      expect(visual.label).toBe('Editing')
      expect(visual.glyph).toBe('pen')
    }
  })

  it('closes into a circle around the ✓, with a green wash', () => {
    const visual = describePill(inserted)
    expect(visual.shape).toBe('check')
    expect(visual.width).toBe(visual.height)
    expect(visual.tone).toBe('success')
    expect(visual.ariaLabel).toBe('Inserted 27 characters')
  })

  it('shows the short label on failure, and reads out the long one', () => {
    const visual = describePill(failed)
    expect(visual.shape).toBe('message')
    expect(visual.glyph).toBe('warning')
    expect(visual.tone).toBe('error')
    expect(visual.label).toBe(DICTATION_ERROR_LABEL['no-speech'])
    expect(visual.width).toBe(messageWidth(visual.label))
    // The long form is not lost — it is what assistive tech reads out.
    expect(visual.ariaLabel).toBe(failed.message)
  })

  it('never sizes an error to its message, whatever its source', () => {
    // Regression: the pill used to render `event.message`, so a failure that
    // carried an instruction or an unbounded engine string grew the capsule
    // until it truncated away the actionable half.
    const unbounded: DictationEvent = {
      state: 'error',
      code: 'unknown',
      message: `sidecar refused the request: ${'x'.repeat(400)}`,
    }
    expect(describePill(unbounded).label).toBe(DICTATION_ERROR_LABEL.unknown)
    expect(describePill(unbounded).width).toBeLessThanOrEqual(PILL.messageMaxWidth)
  })

  it('fits every error label in the window, with room for its glyph', () => {
    for (const label of Object.values(DICTATION_ERROR_LABEL)) {
      const width = messageWidth(label)
      expect(width).toBeGreaterThanOrEqual(PILL.messageMinWidth)
      expect(width).toBeLessThanOrEqual(PILL.messageMaxWidth)
      expect(width).toBeLessThanOrEqual(BAR.maxWidth)
    }
  })

  it('grows the resting pill just enough to hold the recording light', () => {
    const resting = describePill({ state: 'idle' }, true)
    expect(resting.recording).toBe(true)
    expect(resting.width).toBe(PILL.restRecordingWidth)
    expect(resting.height).toBe(PILL.restRecordingHeight)
    // …and carries it through a dictation, at the working size.
    expect(describePill(listening, true).recording).toBe(true)
    expect(describePill(listening, true).width).toBe(PILL.width)
  })

  it('keeps the idle state silent for screen readers, and announces the rest', () => {
    expect(describePill({ state: 'idle' }).announce).toBe(false)
    for (const event of [listening, processing, polishing, inserted, failed]) {
      expect(describePill(event).announce).toBe(true)
    }
  })

  it('says exactly what the shared state model says', () => {
    // VoiceOver must not notice the redesign: the words come from the same
    // place the corner orb's do.
    for (const event of [
      { state: 'idle' } as const,
      listening,
      processing,
      polishing,
      inserted,
      failed,
    ]) {
      expect(describePill(event).ariaLabel).toBe(describeNub(event).ariaLabel)
    }
  })
})

describe('messageWidth', () => {
  it('grows with the label, within bounds', () => {
    expect(messageWidth('')).toBe(PILL.messageMinWidth)
    expect(messageWidth('x'.repeat(500))).toBe(PILL.messageMaxWidth)
    let previous = 0
    for (let length = 0; length < 60; length += 1) {
      const width = messageWidth('x'.repeat(length))
      expect(width).toBeGreaterThanOrEqual(previous)
      previous = width
    }
  })
})

describe('formatElapsed', () => {
  it('reads like a clock', () => {
    expect(formatElapsed(0)).toBe('0:00')
    expect(formatElapsed(7_900)).toBe('0:07')
    expect(formatElapsed(102_000)).toBe('1:42')
    expect(formatElapsed(725_000)).toBe('12:05')
  })

  it('never goes negative', () => {
    expect(formatElapsed(-50)).toBe('0:00')
  })
})

describe('warmupSequence', () => {
  it('rehearses every shape the pill can draw, and ends at rest', () => {
    const shapes = new Set(warmupSequence().map(({ event }) => describePill(event).shape))
    for (const shape of ['spectrum', 'ripple', 'step', 'check', 'message', 'rest'] as const) {
      expect(shapes.has(shape)).toBe(true)
    }
    expect(warmupSequence().at(-1)?.event.state).toBe('idle')
  })

  it('rehearses both listening badges and the timer', () => {
    const visuals = warmupSequence().map(({ event }) => describePill(event))
    expect(visuals.some((visual) => visual.badge === 'handsFree' && visual.timer)).toBe(true)
    expect(visuals.some((visual) => visual.badge === 'command')).toBe(true)
  })

  it('is invisible, and not so invisible that nothing is drawn', () => {
    // Opacity 0 is skipped by the compositor — nothing rasterised, nothing
    // compiled — which would make the rehearsal a no-op.
    expect(WARMUP.opacity).toBeGreaterThan(0)
    expect(WARMUP.opacity).toBeLessThanOrEqual(0.03)
  })

  it('finishes well inside the window main lends it', () => {
    // WindowManager.beginBarWarmup times out at 4 s.
    const total = WARMUP.delayMs + warmupSequence().reduce((sum, step) => sum + step.ms, 0)
    expect(total).toBeLessThan(4_000)
  })
})

describe('errorWidth', () => {
  it('sizes to the message within bounds', () => {
    expect(errorWidth('')).toBe(BAR.errorMinWidth)
    expect(errorWidth('Mic in use')).toBe(BAR.errorMinWidth)
    expect(errorWidth('x'.repeat(60))).toBe(BAR.errorMaxWidth)
  })

  it('grows monotonically with the message', () => {
    const short = errorWidth('Mic in use')
    const medium = errorWidth('Secure field — Murmur cannot type here')
    expect(medium).toBeGreaterThanOrEqual(short)
  })
})

describe('BarPresenter', () => {
  it('holds an insertion long enough for the check to be seen', () => {
    const presenter = new BarPresenter()
    presenter.receive(inserted, 1000)
    presenter.receive({ state: 'idle' }, 1010)

    expect(presenter.present(1200).state).toBe('inserted')
    expect(presenter.present(1000 + BAR.insertedHoldMs + 1).state).toBe('idle')
  })

  it('holds an error for ~2.5 s even though main settles to idle at once', () => {
    const presenter = new BarPresenter()
    presenter.receive(failed, 0)
    presenter.receive({ state: 'idle' }, 5)

    expect(presenter.present(2000)).toEqual(failed)
    expect(presenter.present(BAR.errorHoldMs).state).toBe('idle')
  })

  it('lets a new utterance interrupt a lingering error', () => {
    const presenter = new BarPresenter()
    presenter.receive(failed, 0)
    presenter.receive(listening, 100)
    expect(presenter.present(120)).toEqual(listening)
  })

  it('settles to idle after the hold even though main never emits the idle', () => {
    // Regression: the machine's RESTING_STATE moves to idle silently when it
    // emits `inserted`/`error` — no trailing idle event arrives. The presenter
    // must not fall back to the stale pre-momentary event, or the pill reads
    // "Inserting…" forever after every successful dictation.
    const presenter = new BarPresenter()
    presenter.receive(listening, 0)
    presenter.receive({ state: 'processing', stage: 'transcribing', command: false }, 100)
    presenter.receive({ state: 'inserting' }, 200)
    presenter.receive(inserted, 300)

    expect(presenter.present(400).state).toBe('inserted')
    expect(presenter.present(300 + BAR.insertedHoldMs + 1).state).toBe('idle')
  })

  it('reports when it will next change on its own', () => {
    const presenter = new BarPresenter()
    expect(presenter.expiresAt()).toBeNull()
    presenter.receive(failed, 500)
    expect(presenter.expiresAt()).toBe(500 + BAR.errorHoldMs)
  })

  it('passes ordinary states straight through', () => {
    const presenter = new BarPresenter()
    presenter.receive(listening, 0)
    expect(presenter.present(0)).toEqual(listening)
    presenter.receive(processing, 10)
    expect(presenter.present(10)).toEqual(processing)
  })
})

describe('holdMsFor', () => {
  it('only holds the two momentary states', () => {
    expect(holdMsFor(inserted)).toBe(BAR.insertedHoldMs)
    expect(holdMsFor(failed)).toBe(BAR.errorHoldMs)
    expect(holdMsFor(listening)).toBe(0)
    expect(holdMsFor({ state: 'idle' })).toBe(0)
  })
})

describe('isBarVisible', () => {
  it('follows the three visibility modes', () => {
    expect(isBarVisible('showWhileDictating', { state: 'idle' })).toBe(false)
    expect(isBarVisible('showWhileDictating', listening)).toBe(true)
    expect(isBarVisible('always', { state: 'idle' })).toBe(true)
    expect(isBarVisible('hidden', listening)).toBe(false)
  })
})

describe('the spec numbers themselves', () => {
  it('dismisses errors in ~2.5 s', () => {
    expect(BAR.errorHoldMs).toBe(2500)
  })

  it('morphs on a spring that settles in about half a second, with a soft overshoot', () => {
    // Under ~0.3 s reads as a snap, over ~0.6 s as sluggish; a damping
    // fraction under ~0.6 bounces, which drew the eye to the container
    // rather than the voice in the last design.
    expect(PILL.morph.response).toBeGreaterThanOrEqual(0.3)
    expect(PILL.morph.response).toBeLessThanOrEqual(0.6)
    expect(PILL.morph.damping).toBeGreaterThanOrEqual(0.6)
    expect(PILL.morph.damping).toBeLessThan(1)
    // The light only ever fades; it must never flash past its target.
    expect(PILL.glow.damping).toBeGreaterThanOrEqual(1)
  })

  it('holds one size through the working states', () => {
    // Four widths per utterance read as fidgeting. It grows once, holds
    // still, and collapses once; only the ✓ and an error differ.
    const working = [
      listening,
      { ...listening, handsFree: true },
      { ...listening, command: true },
      processing,
      polishing,
      { state: 'inserting' } as const,
    ]
    const sizes = new Set(
      working.map((event) => {
        const visual = describePill(event)
        return `${visual.width}x${visual.height}`
      }),
    )
    expect(sizes).toEqual(new Set([`${PILL.width}x${PILL.height}`]))
  })

  it('fits the spectrum between the badge and the timer', () => {
    // Badge: 11 px inset + 14 px glyph. Timer: 12 px inset + ~28 px of
    // "0:00". The spectrum (shifted 6 px towards the badge while the timer
    // shows, see bar.css) must clear both with a gap.
    const span = PILL.bars * PILL.barWidth + (PILL.bars - 1) * PILL.barGap
    const half = PILL.width / 2
    expect(half - 6 - span / 2).toBeGreaterThan(11 + 14 + 4)
    expect(half + 6 - span / 2).toBeGreaterThan(12 + 28 + 4)
    expect(span).toBeLessThanOrEqual(PILL.canvasWidth)
  })

  it('keeps the tallest bar clear of the rim', () => {
    expect(PILL.barMax).toBeLessThanOrEqual(PILL.height - 8)
    expect(PILL.barMin).toBe(PILL.barWidth)
  })

  it('keeps the ripple a ripple, not the spectrum again', () => {
    // A crest lifts a dot to at most half the spectrum's height.
    expect(PILL.barMin + PILL.rippleLift).toBeLessThanOrEqual(PILL.barMax / 2)
  })

  it('stays an indicator at rest, and a modest one when it grows', () => {
    expect(PILL.restWidth).toBeLessThanOrEqual(44)
    expect(PILL.restHeight).toBeLessThanOrEqual(8)
    // Smaller than the Dynamic Island it borrows from (~126 × 37).
    expect(PILL.height).toBeLessThan(37)
  })

  it('throws the bloom wider than the capsule, and keeps it inside the window', () => {
    expect(PILL.bloomSpreadX).toBeGreaterThan(0)
    // Below the capsule's centre the bloom reaches half its height; the
    // floor plus half the capsule must cover that, or the window's edge cuts
    // the light off in a line.
    const reachBelowCentre = (PILL.height + PILL.bloomSpreadY) / 2
    expect(PILL.floor + PILL.height / 2).toBeGreaterThanOrEqual(reachBelowCentre * 0.85)
  })

  it('turns the rim disc wide enough to cover the lit capsule', () => {
    expect(PILL.rimDisc).toBeGreaterThanOrEqual(Math.hypot(PILL.width, PILL.height))
  })

  it('fits the ✓ circle and the working pill inside the hover row', () => {
    expect(PILL.checkSize).toBeLessThanOrEqual(CLUSTER.chipSize)
    expect(PILL.height).toBeLessThanOrEqual(CLUSTER.chipSize)
  })

  it('gives the cluster buttons a real click target', () => {
    // The old design put 18px glyphs inside the capsule, under every platform's
    // minimum target size. Nothing in the cluster may go back below ~32px —
    // 34 is the tuned value, sized against the reference by eye.
    expect(CLUSTER.chipSize).toBeGreaterThanOrEqual(32)
  })

  it('keeps the swap choreography inside a blink', () => {
    // Hover UI that makes the pointer wait reads as broken, not premium — and
    // the exit must never outlast the entrance: dismissals are always faster.
    expect(CLUSTER.fadeMs).toBeLessThanOrEqual(200)
    expect(CLUSTER.leaveMs).toBeLessThanOrEqual(CLUSTER.fadeMs)
  })

  it('waits for hover intent, and forgives more than it demands', () => {
    // Instant-open reads as touchy: every pointer crossing the screen bottom
    // played the swap. The open delay filters pass-throughs; the close grace
    // must be at least as long, because losing UI you were using is worse
    // than briefly keeping UI you are done with.
    expect(CLUSTER.openDelayMs).toBeGreaterThanOrEqual(100)
    expect(CLUSTER.openDelayMs).toBeLessThanOrEqual(200)
    expect(CLUSTER.closeGraceMs).toBeGreaterThanOrEqual(CLUSTER.openDelayMs)
  })

  it('keeps the hover zone bigger than anything drawn inside it', () => {
    // The zone is what stops the swap flickering; if the row or its tooltip
    // could reach past it, moving along the buttons would drop the hover.
    for (const event of [
      { state: 'idle' } as const,
      listening,
      { ...listening, handsFree: true },
    ]) {
      const spec = describeCluster(event)
      expect(spec.width).toBeLessThanOrEqual(HOVER_ZONE.width)
      expect(spec.height + CLUSTER.tooltipGap + CLUSTER.tooltipHeight).toBeLessThan(
        HOVER_ZONE.height,
      )
    }
  })
})

describe('describeCluster', () => {
  const actions = (spec: ReturnType<typeof describeCluster>): string[] =>
    spec.chips.map((chip) => chip.action)

  it('offers the launcher set at rest', () => {
    expect(actions(describeCluster({ state: 'idle' }))).toEqual([
      'dictate',
      'scratchpad',
      'mic',
      'hub',
    ])
  })

  it('offers Stop only for hands-free, where a click can honestly end it', () => {
    const spec = describeCluster({ ...listening, handsFree: true })
    expect(actions(spec)).toEqual(['stop', 'cancel', 'mic'])
    expect(spec.chips[0]!.label).toBe('Stop')
  })

  it('offers Cancel — never Stop — while a held key is the thing listening', () => {
    // There is no "stop and keep" for a key the user is physically holding:
    // the way to end that is to let go. A Stop button that quietly meant
    // Cancel would misdescribe what the click does.
    const spec = describeCluster(listening)
    expect(actions(spec)).toEqual(['cancel', 'mic'])
    expect(spec.chips[0]!.tone).toBe('destructive')
  })

  it('offers Cancel while transcribing and inserting', () => {
    for (const event of [processing, { state: 'inserting' } as const]) {
      expect(actions(describeCluster(event))).toEqual(['cancel', 'mic'])
    }
  })

  it('falls back to the launcher for the momentary states — they are already over', () => {
    for (const event of [inserted, failed]) {
      expect(describeCluster(event).chips[0]!.action).toBe('dictate')
    }
  })

  it('measures itself from its own buttons', () => {
    const spec = describeCluster({ state: 'idle' })
    expect(spec.width).toBe(4 * CLUSTER.chipSize + 3 * CLUSTER.gap)
    expect(spec.height).toBe(CLUSTER.chipSize)
  })

  it('names every button — the tooltip is the only place the words appear', () => {
    for (const event of [{ state: 'idle' } as const, listening, processing]) {
      for (const chip of describeCluster(event).chips) {
        expect(chip.label.length).toBeGreaterThan(0)
      }
    }
  })
})

describe('describeNub', () => {
  it("speaks the pill's words and carries its labels", () => {
    // Two drawings of one state machine: whatever the shapes, a user switching
    // styles hears the same thing and reads the same error.
    for (const event of [{ state: 'idle' } as const, listening, processing, inserted, failed]) {
      const pill = describePill(event)
      const orb = describeNub(event)
      expect(orb.ariaLabel).toBe(pill.ariaLabel)
      expect(orb.announce).toBe(pill.announce)
    }
    expect(describeNub(failed).label).toBe(describePill(failed).label)
  })

  it('grows enough to read as listening, and not enough to be an event', () => {
    const idle = describeNub({ state: 'idle' }).radius
    const heard = describeNub(listening).radius
    expect(idle).toBe(NUB.idleRadius)
    expect(heard).toBe(NUB.activeRadius)
    // Both bounds are the design, and the upper one is the harder-won half:
    // earlier versions nearly tripled, and the growth itself became the event
    // — something lunged out of the corner on every key press. Big enough to
    // be unmistakable at a glance, small enough to stay furniture.
    expect(heard).toBeGreaterThan(idle * 1.5)
    expect(heard).toBeLessThan(idle * 2.1)
  })

  it('holds one size for every state but idle', () => {
    // The disc is entered once and left once. Sizing each state separately —
    // as the pill does, because it has a width to spend — made the corner of
    // the screen breathe in and out four times per utterance.
    const active = [listening, processing, { state: 'inserting' } as const, inserted, failed]
    for (const event of active) {
      expect(describeNub(event).radius).toBe(NUB.activeRadius)
      expect(describeNub(event, true).radius).toBe(NUB.activeRadius + NUB.hoverGrowth)
    }
    expect(describeNub({ state: 'idle' }).radius).toBe(NUB.idleRadius)
  })

  it('never grows past the window it is drawn in', () => {
    // The window is 320 × 300 (main/windows/bar-layout.ts) and the orb grows
    // out of a corner of it, so a radius near either dimension would clip.
    for (const event of [{ state: 'idle' } as const, listening, processing, inserted, failed]) {
      for (const hovered of [false, true]) {
        expect(describeNub(event, hovered).radius).toBeLessThanOrEqual(NUB.maxRadius)
      }
    }
    expect(NUB.maxRadius).toBeLessThan(300)
  })

  it('grows on hover, like the pill widens', () => {
    expect(describeNub(listening, true).radius).toBe(NUB.activeRadius + NUB.hoverGrowth)
    expect(describeNub(listening, true).shape).toBe(describeNub(listening).shape)
  })

  it('keeps the fan hidden until the orb is big enough to reveal it', () => {
    // The canvas is fixed-size and clipped by the disc, so the idle orb must be
    // smaller than the fan's inner radius or the rays peek out while nothing is
    // happening — and larger than the idle dots, or there is nothing to see.
    expect(NUB.idleRadius).toBeLessThan(NUB.fanRadius)
    expect(NUB.idleRadius).toBeGreaterThan(NUB.idleDotRadius + 2)
    // …and the active orb must clear the longest ray, or the fan is cropped.
    expect(NUB.activeRadius).toBeGreaterThan(NUB.fanRadius + NUB.rayMaxLength)
    // The canvas has to cover the largest disc it is ever clipped by.
    expect(NUB.canvas).toBeGreaterThanOrEqual(NUB.activeRadius + NUB.hoverGrowth)
  })

  it('keeps the corner state lights inside the smallest disc they can appear on', () => {
    // The dots sit 4 px and 11 px from the corner (Nub.tsx) and are 5 px across.
    // An idle orb is the smallest they ever have to fit inside.
    const furthest = Math.hypot(11 + 5, 4 + 5)
    expect(furthest).toBeLessThan(NUB.idleRadius)
  })

  it('carries the meeting-recording light, exactly as the pill does', () => {
    expect(describeNub(listening, false, true).recording).toBe(true)
    expect(describeNub(listening).recording).toBe(false)
  })
})

describe('flourishFor', () => {
  it('rings once on the way into listening and once on the way out', () => {
    expect(flourishFor('idle', 'listening')).toBe('start')
    expect(flourishFor('listening', 'processing')).toBe('stop')
    expect(flourishFor('listening', 'idle')).toBe('stop')
  })

  it('stays silent for every transition the user already has a signal for', () => {
    expect(flourishFor('processing', 'inserting')).toBeNull()
    expect(flourishFor('inserting', 'inserted')).toBeNull()
    expect(flourishFor('inserted', 'idle')).toBeNull()
    expect(flourishFor('processing', 'error')).toBeNull()
  })

  it('does not re-ring while listening carries on', () => {
    // `listening` re-fires with every level update; a ring per frame would be
    // a strobe rather than a flourish.
    expect(flourishFor('listening', 'listening')).toBeNull()
  })
})
