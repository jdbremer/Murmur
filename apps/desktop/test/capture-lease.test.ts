import { describe, expect, it, vi } from 'vitest'

import { CaptureController } from '../src/main/audio/controller'
import { createNullLogger } from '../src/main/logging'

/**
 * Who holds the microphone, and when it actually turns off.
 *
 * Two consumers want it: dictation, for a few seconds, and a meeting
 * recording, for an hour. The bugs worth pinning are all the same shape — the
 * long-lived holder losing the device to something the short-lived one did,
 * silently, with no error anywhere.
 *
 * The other half is that `stop` and `release` are not the same thing at the
 * far end. `stop` only stops *forwarding* frames; the device stays open and
 * the macOS recording indicator stays lit. Only `release` turns the microphone
 * off, which is what button-up is supposed to do.
 */

interface Sent {
  action: string
  deviceId: string | null
  requestId?: number
}

function build(): { controller: CaptureController; sent: Sent[] } {
  const sent: Sent[] = []
  const controller = new CaptureController({
    ipc: {
      emit: (_target: unknown, _channel: string, payload: Sent) => {
        sent.push(payload)
      },
    } as never,
    target: () => ({}) as never,
    log: createNullLogger(),
  })
  return { controller, sent }
}

const last = (sent: Sent[]): string | undefined => sent.at(-1)?.action
const actions = (sent: Sent[]): string[] => sent.map((entry) => entry.action)

describe('the microphone turns off on button-up', () => {
  it('waits for its own flush acknowledgment before closing the microphone', async () => {
    const { controller, sent } = build()
    controller.start(null)
    const finished = controller.finish()
    expect(controller.finish()).toBe(finished)
    expect(last(sent)).toBe('flush')
    const id = sent.at(-1)!.requestId!
    controller.flushed(id + 1)
    expect(controller.streaming).toBe(true)
    controller.flushed(id)
    await finished
    expect(controller.streaming).toBe(false)
    expect(last(sent)).toBe('release')
  })

  it('bounds an unanswered flush and leaves a meeting recording', async () => {
    vi.useFakeTimers()
    try {
      const { controller, sent } = build()
      controller.acquire('meeting')
      controller.start(null)
      const finished = controller.finish()
      await vi.advanceTimersByTimeAsync(251)
      await finished
      expect(controller.streaming).toBe(true)
      expect(last(sent)).toBe('flush')
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let a late acknowledgment stop a new recording', async () => {
    const { controller, sent } = build()
    controller.start(null)
    const finished = controller.finish()
    const id = sent.at(-1)!.requestId!
    controller.stop()
    await finished
    controller.start(null)
    controller.flushed(id)
    expect(controller.streaming).toBe(true)
    controller.stop()
  })
  it('releases the device when dictation stops', () => {
    // Not `stop`: that leaves the device open and the indicator lit. There is
    // no warm window any more, so this is the whole of the teardown.
    const { controller, sent } = build()
    controller.start(null)
    expect(last(sent)).toBe('start')

    controller.stop()
    expect(last(sent)).toBe('release')
    expect(controller.streaming).toBe(false)
  })

  it('does not open the microphone before anyone asks to dictate', () => {
    // Nothing warms it at launch. A stream open with no one speaking is a lit
    // recording indicator that means nothing, and on a Bluetooth headset it is
    // also playback stuck in a voice profile.
    const { controller, sent } = build()
    expect(sent).toHaveLength(0)
    expect(controller.streaming).toBe(false)
  })

  it('stops being a no-op only once, however many times it is called', () => {
    const { controller, sent } = build()
    controller.start(null)
    controller.stop()
    const count = sent.length
    controller.stop()
    expect(sent).toHaveLength(count)
  })
})

describe('CaptureController leases', () => {
  it('opens the stream when a lease is taken', () => {
    const { controller, sent } = build()
    controller.acquire('meeting')
    expect(last(sent)).toBe('start')
    expect(controller.streaming).toBe(true)
  })

  it('keeps streaming while any lease is held', () => {
    const { controller, sent } = build()
    const a = controller.acquire('meeting')
    controller.acquire('other')

    a.release()
    expect(controller.streaming).toBe(true)
    expect(last(sent)).not.toBe('release')
  })

  it('closes the device once the last lease goes', () => {
    const { controller, sent } = build()
    const lease = controller.acquire('meeting')
    lease.release()
    expect(last(sent)).toBe('release')
    expect(controller.streaming).toBe(false)
  })

  it('never releases the stream out from under a live meeting', () => {
    // The dictation path calls stop() and release() freely. Neither may end a
    // recording that another consumer is still holding — and now that stop()
    // releases rather than parking the stream, this matters more than it did.
    const { controller, sent } = build()
    controller.acquire('meeting')
    sent.length = 0

    controller.start(null)
    controller.stop()
    controller.release()

    expect(actions(sent)).not.toContain('release')
    expect(controller.streaming).toBe(true)
  })

  it('re-opens on start when the mic changes mid-meeting', () => {
    // The original bug: setDevice sent release+warm, and warm armed the idle
    // timer. Changing microphone five minutes into a forty-minute call would
    // have ended the recording with no error at all.
    const { controller, sent } = build()
    controller.acquire('meeting')
    sent.length = 0

    controller.setDevice('another-mic')

    expect(actions(sent)).toEqual(['release', 'start'])
    expect(controller.streaming).toBe(true)
  })

  it('leaves the device closed when the mic changes with nothing holding it', () => {
    // Nothing is listening, so there is nothing to re-open for: the next
    // hotkey-down opens the new device itself.
    const { controller, sent } = build()
    controller.setDevice('another-mic')
    expect(actions(sent)).toEqual(['release'])
    expect(controller.streaming).toBe(false)
  })

  it('releasing the same lease twice is harmless', () => {
    const { controller } = build()
    const lease = controller.acquire('meeting')
    lease.release()
    lease.release()
    expect(controller.streaming).toBe(false)
  })
})
