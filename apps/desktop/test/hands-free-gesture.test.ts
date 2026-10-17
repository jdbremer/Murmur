import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { MurmurNative } from '@murmur/shared'

import { AUDIO, HOTKEY } from '../src/main/config'
import { HotkeyBridge } from '../src/main/dictation/hotkey'
import { DictationOrchestrator } from '../src/main/dictation/orchestrator'
import { createHarness, type OrchestratorHarness } from './helpers/fakes'
import { roomTone, speechLike } from './helpers/pcm'

/**
 * The double-tap latch, end to end: the real hotkey bridge driving the real
 * orchestrator, with an audio flush that takes as long as the capture
 * renderer's does.
 *
 * This is the field bug — "double-tap doesn't always stay on". The first tap
 * of a double-tap used to finish its own session, and the second tap raced
 * that finish: inside the flush it latched a session about to be torn down;
 * after it, it was ignored while the first tap's breath was transcribed and
 * typed. The orchestrator unit tests never saw it because their fake audio
 * has no flush, so finishing was synchronous.
 */

/** The capture renderer's flush round trip, and a local model's transcription. */
const FLUSH_MS = 120
const STT_MS = 400

let harness: OrchestratorHarness
let orchestrator: DictationOrchestrator
let bridge: HotkeyBridge

function feed(pcm: Float32Array): void {
  const frameSamples = (AUDIO.frameMs / 1000) * AUDIO.sampleRate
  for (let offset = 0; offset < pcm.length; offset += frameSamples) {
    orchestrator.pushFrame(pcm.slice(offset, offset + frameSamples))
  }
}

/** One edge, then `ms` of wall time — microtasks included, so flushes resolve. */
async function edge(type: 'down' | 'up' | 'doubleTap', ms = 0): Promise<void> {
  bridge.handle({ type, timestamp: Date.now() })
  await vi.advanceTimersByTimeAsync(ms)
}

beforeEach(() => {
  vi.useFakeTimers()
  harness = createHarness()
  // The capture renderer's flush round trip.
  harness.deps.audio.finish = () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, FLUSH_MS)
    })
  const transcribe = harness.stt.transcribe.bind(harness.stt)
  harness.stt.transcribeImpl = null
  harness.stt.transcribe = async (pcm, options) => {
    await new Promise((resolve) => setTimeout(resolve, STT_MS))
    return transcribe(pcm, options)
  }
  orchestrator = new DictationOrchestrator(harness.deps)
  const native = {
    available: true,
    startHotkeyListener: () => true,
    stopHotkeyListener: () => undefined,
    releaseHotkeyLatch: () => undefined,
    // Disarms the watchdog: these edges carry no real key.
    hotkeyPhysicallyDown: () => false,
  } as unknown as MurmurNative
  bridge = new HotkeyBridge({
    native: () => native,
    intents: {
      begin: () => orchestrator.begin(),
      end: (options) => orchestrator.end(options),
      startHandsFree: () => orchestrator.startHandsFree(),
      stopHandsFree: () => orchestrator.stopHandsFree(),
      isHandsFree: () => orchestrator.handsFree,
      isListening: () => orchestrator.phase === 'listening',
    },
  })
  bridge.start({ key: 'fn', customKeyCode: null, activation: 'hold', doubleTapHandsFree: true })
})

afterEach(() => {
  bridge.stop()
  orchestrator.dispose()
  vi.useRealTimers()
})

describe('double-tap → hands-free, with a real flush in the way', () => {
  it('stays latched when the first tap heard only room tone', async () => {
    await edge('down')
    feed(roomTone(300))
    await edge('up', 90) // tap 1; tap 2 lands inside the flush
    await edge('doubleTap', 80)
    await edge('up')

    await vi.advanceTimersByTimeAsync(HOTKEY.tapSettleMs + FLUSH_MS + 500)
    expect(orchestrator.phase).toBe('listening')
    expect(orchestrator.handsFree).toBe(true)
    expect(harness.events.map((event) => event.state)).not.toContain('idle')
  })

  it('stays latched when the first tap caught a breath that sounds like speech', async () => {
    await edge('down')
    feed(speechLike(300))
    await edge('up', 200) // tap 2 lands after the flush, during transcription
    await edge('doubleTap', 80)
    await edge('up')

    await vi.advanceTimersByTimeAsync(HOTKEY.tapSettleMs + FLUSH_MS + 500)
    expect(orchestrator.phase).toBe('listening')
    expect(orchestrator.handsFree).toBe(true)
    // Nothing was typed on the way in.
    expect(harness.insertedText).toHaveLength(0)
  })

  it('a tap then stops and inserts everything, once', async () => {
    await edge('down')
    await edge('up', 100)
    await edge('doubleTap', 80)
    await edge('up', 500)
    feed(speechLike(1500))

    await edge('down', 80) // any press stops
    await edge('up')
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    await vi.advanceTimersByTimeAsync(HOTKEY.tapSettleMs * 2)

    expect(harness.insertedText).toHaveLength(1)
    expect(orchestrator.phase).toBe('idle')
    expect(orchestrator.handsFree).toBe(false)
  })

  it('a double-tap while latched stops once and does not start another session', async () => {
    await edge('down')
    await edge('up', 100)
    await edge('doubleTap', 80)
    await edge('up', 500)
    feed(speechLike(1500))

    await edge('down', 80)
    await edge('up', 100)
    await edge('doubleTap', 80) // lands while the stop is still flushing
    await edge('up')
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    await vi.advanceTimersByTimeAsync(HOTKEY.tapSettleMs * 2 + FLUSH_MS)

    expect(harness.insertedText).toHaveLength(1)
    // Tap 1 opened the session and the latch promoted it: two. The old bridge
    // re-latched the finishing session here and flashed the pill a third time.
    expect(harness.events.filter((event) => event.state === 'listening')).toHaveLength(2)
    expect(orchestrator.phase).toBe('idle')
    expect(harness.machine.state).toBe('idle')
  })
})
