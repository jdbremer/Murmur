import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AUDIO, TIMEOUTS } from '../src/main/config'
import { DictationOrchestrator } from '../src/main/dictation/orchestrator'
import type { DictationEvent } from '@murmur/shared'

import type { InjectionResult } from '../src/main/dictation/injector'
import type { PolishRequest } from '../src/main/engines/types'
import { createHarness, type OrchestratorHarness } from './helpers/fakes'
import { concat, roomTone, speechLike } from './helpers/pcm'

/**
 * The dictation loop's transition table (PLAN §3.2, §15.1).
 *
 * PLAN §15.1: "the state machine returns to a safe idle on every failure path —
 * no dead ends, asserted by unit tests over the full transition table". That is
 * what this file is. Every test ends with the same two assertions — the phase is
 * `idle` and the machine's resting state is `idle` — because a loop that
 * transcribes correctly but strands itself in `processing` is worse than one
 * that fails loudly.
 */

/** ~1.2 s of speech, comfortably over the 250 ms minimum. */
function utterance(): Float32Array {
  return concat(roomTone(200), speechLike(1200), roomTone(200))
}

/** Feed a buffer in as ~100 ms frames, the way the capture renderer does. */
function feed(orchestrator: DictationOrchestrator, pcm: Float32Array): void {
  const frameSamples = (AUDIO.frameMs / 1000) * AUDIO.sampleRate
  for (let offset = 0; offset < pcm.length; offset += frameSamples) {
    orchestrator.pushFrame(pcm.slice(offset, offset + frameSamples))
  }
}

let harness: OrchestratorHarness
let orchestrator: DictationOrchestrator

beforeEach(() => {
  harness = createHarness()
  orchestrator = new DictationOrchestrator(harness.deps)
})

afterEach(() => {
  orchestrator.dispose()
  vi.useRealTimers()
})

/** Every test's closing assertion. */
function expectSettledIdle(): void {
  expect(orchestrator.phase).toBe('idle')
  expect(harness.machine.state).toBe('idle')
}

describe('happy path', () => {
  it('runs idle → listening → processing → inserting → inserted → idle', async () => {
    orchestrator.begin()
    expect(orchestrator.phase).toBe('listening')
    expect(harness.machine.state).toBe('listening')
    expect(harness.audio.calls).toContain('start')

    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.map((event) => event.state)).toEqual([
      'listening',
      'processing', // transcribing
      'processing', // polishing
      'inserting',
      'inserted',
    ])
    expect(harness.insertedText).toEqual(['Hello world, this is a test.'])
    expectSettledIdle()
  })

  it('expands a snippet in the text it actually inserts', async () => {
    // Proves the wiring, not the matcher: expansion has to happen inside the
    // loop and after polishing, or the model gets to reword a URL.
    harness.snippets.push({
      id: 's1',
      trigger: 'this is a test',
      expansion: 'https://cal.example/jordan',
      enabled: true,
    })

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual(['Hello world, https://cal.example/jordan.'])
    expectSettledIdle()
  })

  it('lowercases the opening word when the cursor is mid-sentence', async () => {
    harness.deps.textBeforeCursor = () => 'I was saying '

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual(['hello world, this is a test.'])
    expectSettledIdle()
  })

  it('separates a burst of dictations instead of welding them together', async () => {
    // Stop, go, stop, go: the cursor sits hard against the previous sentence,
    // so the insertion has to bring its own space (spacing.ts).
    harness.deps.textBeforeCursor = () => 'Wednesday.'

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual([' Hello world, this is a test.'])
    expectSettledIdle()
  })

  it('keeps the capital when the cursor context cannot be read', async () => {
    // The unknown case must never change the *casing* — this is the guard that
    // keeps a platform without the API from mangling every dictation.
    //
    // It does gain a trailing space: with no way to see what precedes the
    // cursor, that is the one edit that keeps the next dictation from welding
    // itself onto this one (spacing.ts).
    harness.deps.textBeforeCursor = () => null

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual(['Hello world, this is a test. '])
    expectSettledIdle()
  })

  it('persists a history row with both texts and the timings', async () => {
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    const record = harness.persisted[0]!
    expect(record.rawText).toBe('hello world this is a test')
    expect(record.polishedText).toBe('Hello world, this is a test.')
    expect(record.sttModelId).toBe('fake-stt')
    expect(record.polishModelId).toBe('fake-polish')
    expect(record.appBundleId).toBe('com.tinyspeck.slackmacgap')
    // Slack maps to the work tone profile.
    expect(record.appCategory).toBe('work')
    expect(record.timings.sttMs).toBeGreaterThanOrEqual(0)
    expect(record.durationMs).toBeGreaterThan(AUDIO.minUtteranceMs)
    expectSettledIdle()
  })

  it('captures the frontmost app at hotkey-down, not at insert time', async () => {
    let bundleId = 'com.apple.mail'
    harness.deps.frontmostApp = () => ({ bundleId, name: 'Mail' })

    orchestrator.begin()
    // The user switches app mid-utterance; the tone must not follow them.
    bundleId = 'com.apple.Terminal'
    feed(orchestrator, utterance())
    orchestrator.end()

    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))
    expect(harness.persisted[0]!.appBundleId).toBe('com.apple.mail')
    expect(harness.persisted[0]!.appCategory).toBe('email')
  })

  it('applies dictionary replacements before polishing', async () => {
    harness.deps.applyDictionary = (text) => ({
      text: text.replace('murmer', 'Murmur'),
      replacements: 1,
    })
    harness.stt.transcript = {
      text: 'ship murmer on wednesday please',
      avgLogProb: null,
      durationMs: 5,
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.persisted[0]!.rawText).toBe('ship Murmur on wednesday please')
    // The polish prompt saw the corrected spelling. Asserted on content rather
    // than equality: the transcript reaches the model wrapped in <transcript>
    // tags, and this test is about the dictionary, not the framing.
    expect(harness.polish.requests[0]!.userText).toContain('ship Murmur on wednesday please')
    expect(harness.polish.requests[0]!.userText).not.toContain('murmer')
  })

  it('reports what it fixed, so Insights counts measurements rather than guesses', async () => {
    harness.deps.applyDictionary = (text) => ({
      text: text.replace('murmer', 'Murmur'),
      replacements: 1,
    })
    harness.snippets.push({
      id: 's1',
      trigger: 'my calendar link',
      expansion: 'https://cal.example/jay',
      enabled: true,
    })
    harness.stt.transcript = {
      text: 'ship murmer and send my calendar link',
      avgLogProb: null,
      durationMs: 5,
    }
    // 7 raw words in, 5 polished words out: two words cleaned. The trigger has
    // to survive polishing, because snippets expand against the polished text.
    harness.polish.result = { text: 'Ship Murmur my calendar link', durationMs: 8 }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.persistedFixes[0]).toEqual({
      dictionaryFixes: 1,
      snippetExpansions: 1,
      wordsCleaned: 2,
    })
  })

  it('records the app name alongside the bundle id', async () => {
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.persisted[0]!.appBundleId).toBe('com.tinyspeck.slackmacgap')
    // Without this the Insights breakdown could only ever show a bundle id.
    expect(harness.persisted[0]!.appName).toBe('Slack')
  })
})

describe('no-speech guards', () => {
  it('rejects an utterance shorter than the minimum', async () => {
    orchestrator.begin()
    feed(orchestrator, speechLike(120))
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'no-speech' })
    expect(harness.stt.transcribeCalls).toHaveLength(0)
    expectSettledIdle()
  })

  it('rejects a long recording that contains no speech', async () => {
    orchestrator.begin()
    feed(orchestrator, roomTone(2000))
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'no-speech' })
    expect(harness.stt.transcribeCalls).toHaveLength(0)
    expectSettledIdle()
  })

  it('stays quiet when the press could be the first half of a double-tap', async () => {
    // The gesture is: tap, tap. The first tap is *always* an empty utterance,
    // and the second arrives up to 350 ms later — so reporting the first one
    // flashes "Didn't catch that" at someone who is mid-gesture and did nothing
    // wrong. It still settles to idle; it just does not accuse them.
    orchestrator.begin()
    feed(orchestrator, speechLike(120))
    orchestrator.end({ fromTap: true })
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'idle' })
    expect(harness.events.some((event) => event.state === 'error')).toBe(false)
    expect(harness.stt.transcribeCalls).toHaveLength(0)
    expectSettledIdle()
  })

  it('still reports a hold that heard nothing, even with the tap flag absent', async () => {
    // The quiet path must be reachable only through the flag: an ordinary hold
    // that produced nothing is a real miss and has to say so.
    orchestrator.begin()
    feed(orchestrator, roomTone(2000))
    orchestrator.end({})
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'no-speech' })
    expectSettledIdle()
  })

  it('rejects an empty transcript from a model that heard nothing', async () => {
    harness.stt.transcript = { text: '   ', avgLogProb: null, durationMs: 3 }
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'no-speech' })
    expect(harness.persisted).toHaveLength(0)
    expectSettledIdle()
  })

  it('does nothing at all when end() arrives with no begin()', () => {
    orchestrator.end()
    expect(harness.events).toHaveLength(0)
    expectSettledIdle()
  })
})

describe('preconditions', () => {
  it('refuses to record into a secure field, before any audio is captured', () => {
    harness.precheckResult.current = {
      ok: false,
      reason: 'secure-input',
      message: 'Secure field — Murmur will not type here.',
    }

    orchestrator.begin()

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'secure-input' })
    expect(harness.audio.calls).not.toContain('start')
    expectSettledIdle()
  })

  it('refuses when no STT engine exists', () => {
    harness.deps.stt = () => null
    orchestrator.begin()
    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'stt-failed' })
    expectSettledIdle()
  })

  it('refuses when the STT engine is not ready, quoting its detail', () => {
    harness.stt.status_ = {
      engine: 'whisper-cpp',
      state: 'unavailable',
      modelId: null,
      reason: 'binary-missing',
      detail: 'whisper-server is not installed.',
      warnings: [],
    }

    orchestrator.begin()
    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'stt-failed' })
    expectSettledIdle()
  })

  it('ignores a second begin() while already listening', () => {
    orchestrator.begin()
    const before = harness.events.length
    orchestrator.begin()
    expect(harness.events).toHaveLength(before)
    expect(orchestrator.phase).toBe('listening')
  })
})

describe('failure paths', () => {
  it('surfaces an STT failure and returns to idle', async () => {
    harness.stt.transcribeImpl = async () => {
      throw new Error('whisper-server died')
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'stt-failed' })
    expect(harness.persisted).toHaveLength(0)
    expectSettledIdle()
  })

  it('inserts the raw transcript when polishing throws, and records that', async () => {
    harness.polish.polishImpl = async () => {
      throw new Error('llama-server died')
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    // The dictation succeeded — a polish failure is not a dictation failure.
    expect(harness.insertedText).toEqual(['hello world this is a test'])
    expect(harness.persisted[0]!.polishedText).toBeNull()
    expect(harness.events.at(-1)?.state).toBe('inserted')
    expectSettledIdle()
  })

  it('falls back to the raw transcript when the hallucination guard fires', async () => {
    harness.polish.result = {
      text: 'The standup is at 10am, and here is a summary of everything else that happened this week, plus my opinion about it, at considerable length indeed.',
      durationMs: 30,
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.insertedText).toEqual(['hello world this is a test'])
    expect(harness.persisted[0]!.polishedText).toBeNull()
    expectSettledIdle()
  })

  it('surfaces an insertion failure', async () => {
    harness.insertResult.current = {
      ok: false,
      method: 'none',
      reason: 'paste-failed',
      error: 'Could not insert text',
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'insert-failed' })
    // The words are not lost to a failed paste: saved to history, and left on
    // the clipboard for the user to paste themselves.
    expect(harness.persisted).toHaveLength(1)
    expect(harness.keptOnClipboard).toEqual([harness.insertedText[0]!.trim()])
    expectSettledIdle()
  })

  it('maps a secure-input insertion failure to its own error code', async () => {
    harness.insertResult.current = {
      ok: false,
      method: 'none',
      reason: 'secure-input',
      error: 'Secure field',
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'secure-input' })
    expectSettledIdle()
  })

  it('completes the dictation even when the history write throws', async () => {
    harness.persistThrows.current = true

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    // The text is already in the user's app; losing the row must not undo that.
    expect(harness.insertedText).toHaveLength(1)
    expect(harness.events.at(-1)?.state).toBe('inserted')
    expectSettledIdle()
  })

  it('reports a mic failure from the capture renderer', () => {
    orchestrator.begin()
    orchestrator.reportAudioError('Microphone is in use by another app')

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'mic-unavailable' })
    expectSettledIdle()
  })

  it('ignores a mic failure reported while idle', () => {
    orchestrator.reportAudioError('nothing to see here')
    expect(harness.events).toHaveLength(0)
    expectSettledIdle()
  })
})

describe('timeouts', () => {
  it('fails the STT stage when the engine never answers', async () => {
    vi.useFakeTimers()
    harness.stt.hang()

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()

    // Past the post-roll and the pre-STT guards, then past the stage timeout.
    await vi.advanceTimersByTimeAsync(AUDIO.postRollMs + 1)
    expect(orchestrator.phase).toBe('transcribing')

    // The budget is 30 s plus real time for the audio still to decode.
    await vi.advanceTimersByTimeAsync(TIMEOUTS.sttMs + 10)
    expect(orchestrator.phase).toBe('transcribing')
    await vi.advanceTimersByTimeAsync(TIMEOUTS.sttPerAudioSecondMs * 5)

    // A timeout gets its own code, distinct from "the engine returned an error".
    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'timeout' })
    // ...and the audio is kept rather than cleared with the buffer.
    expect(harness.rescued).toHaveLength(1)
    expect(harness.rescued[0]!.reason).toBe('timeout')
    expect(harness.rescued[0]!.pcm!.length).toBeGreaterThan(0)
    expectSettledIdle()
  })

  it('finalises an utterance that runs past the listening watchdog', async () => {
    vi.useFakeTimers()

    orchestrator.begin()
    feed(orchestrator, utterance())
    // Nobody released the key: the watchdog finalises rather than hanging.
    await vi.advanceTimersByTimeAsync(TIMEOUTS.captureStartMs + AUDIO.maxUtteranceMs + 10)
    await vi.advanceTimersByTimeAsync(50)

    expect(harness.stt.transcribeCalls).toHaveLength(1)
    expectSettledIdle()
  })
})

describe('cancellation', () => {
  it('cancels while listening without an error event', () => {
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.cancel()

    expect(harness.events.at(-1)).toEqual({ state: 'idle' })
    expect(harness.stt.transcribeCalls).toHaveLength(0)
    expect(harness.audio.calls).toContain('stop')
    expectSettledIdle()
  })

  it('emits a typed error when the caller asks for one', () => {
    orchestrator.begin()
    orchestrator.cancel({ emitError: true, message: 'Paused' })
    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'cancelled' })
    expectSettledIdle()
  })

  it('aborts an in-flight transcription', async () => {
    vi.useFakeTimers()
    harness.stt.hang()

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.advanceTimersByTimeAsync(AUDIO.postRollMs + 1)
    expect(orchestrator.phase).toBe('transcribing')

    orchestrator.cancel()
    await vi.advanceTimersByTimeAsync(10)

    // The abort rejects the engine promise; the loop must not then emit an
    // error on top of the cancel, nor insert anything.
    expect(harness.insertedText).toHaveLength(0)
    expect(harness.events.at(-1)).toEqual({ state: 'idle' })
    expectSettledIdle()
  })

  it('is idempotent and safe from idle', () => {
    orchestrator.cancel()
    orchestrator.cancel()
    expect(harness.events).toHaveLength(0)
    expectSettledIdle()
  })
})

describe('hands-free (PLAN §5)', () => {
  it('keeps listening through a pause — silence never ends the session', async () => {
    // It used to finalise after ~800 ms of quiet, and because finishing clears
    // the latch that dropped the user out of hands-free after one sentence.
    // Pausing to think is not a decision to stop talking.
    orchestrator.begin({ handsFree: true })
    expect(orchestrator.handsFree).toBe(true)

    feed(orchestrator, speechLike(1200))
    orchestrator.end() // a release must not stop hands-free
    expect(orchestrator.phase).toBe('listening')

    // Several seconds of quiet — far past the old threshold.
    feed(orchestrator, roomTone(4000))
    expect(orchestrator.phase).toBe('listening')
    expect(orchestrator.handsFree).toBe(true)
    expect(harness.stt.transcribeCalls).toHaveLength(1)
    expect(harness.insertedText).toHaveLength(0)

    // Speaking again after the pause continues the same utterance.
    feed(orchestrator, speechLike(1200))
    expect(orchestrator.phase).toBe('listening')

    // Only the user ends it.
    orchestrator.stopHandsFree()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.stt.transcribeCalls).toHaveLength(2)
    expectSettledIdle()
  })

  it('latches mid-utterance when the double-tap arrives while listening', () => {
    orchestrator.begin()
    expect(orchestrator.handsFree).toBe(false)
    orchestrator.startHandsFree()
    expect(orchestrator.handsFree).toBe(true)
    expect(orchestrator.phase).toBe('listening')
  })

  it('refuses to latch an utterance that is already finishing', async () => {
    // The capture renderer's flush is a round trip. A latch that landed inside
    // it used to put the hands-free pill up on a session the finish then tore
    // down — a double-tap that "didn't stay on". Refusing is the honest answer;
    // the hotkey bridge now holds a tap open so a double-tap never gets here.
    let flushed!: () => void
    harness.deps.audio.finish = () =>
      new Promise<void>((resolve) => {
        flushed = resolve
      })
    orchestrator.begin()
    feed(orchestrator, roomTone(300))
    orchestrator.end({ fromTap: true })
    orchestrator.startHandsFree()
    expect(orchestrator.handsFree).toBe(false)

    flushed()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.events.some((event) => event.state === 'error')).toBe(false)
    expectSettledIdle()
  })

  it('starts from idle when hands-free is latched with nothing running', () => {
    orchestrator.startHandsFree()
    expect(orchestrator.phase).toBe('listening')
    expect(orchestrator.handsFree).toBe(true)
  })

  it('stopHandsFree finalises the utterance in flight', async () => {
    orchestrator.begin({ handsFree: true })
    feed(orchestrator, utterance())
    orchestrator.stopHandsFree()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.stt.transcribeCalls).toHaveLength(1)
    expectSettledIdle()
  })

  it('stopHandsFree is a no-op when hands-free is not active', () => {
    orchestrator.begin()
    orchestrator.stopHandsFree()
    expect(orchestrator.phase).toBe('listening')
  })
})

describe('polish skipping (PLAN §3.2.4)', () => {
  it('skips polishing for a three-word utterance', async () => {
    harness.stt.transcript = { text: 'yes sounds good', avgLogProb: null, durationMs: 4 }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.polish.requests).toHaveLength(0)
    expect(harness.insertedText).toEqual(['yes sounds good'])
    expect(harness.persisted[0]!.polishedText).toBeNull()
    expectSettledIdle()
  })

  it('skips polishing entirely when the level is off', async () => {
    harness.settings.polishingLevel = 'off'

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.polish.requests).toHaveLength(0)
    expect(harness.persisted[0]!.polishModelId).toBeNull()
    expectSettledIdle()
  })

  it('holds Clean to the edit lattice only when the setting asks for it', async () => {
    const final = (): PolishRequest | undefined =>
      harness.polish.requests.filter((request) => !request.speculative).at(-1)

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))
    expect(final()?.lattice).toBeUndefined()

    harness.settings.editLattice = true
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(2))
    const words = final()?.lattice?.tokens.map((token) => token.norm)
    expect(words).toEqual(['hello', 'world', 'this', 'is', 'a', 'test'])

    // Rewrite tightens phrasing, which the lattice rules out: it stays free.
    harness.settings.polishingLevel = 'rewrite'
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(3))
    expect(final()?.lattice).toBeUndefined()
    expectSettledIdle()
  })

  it('skips polishing when the polish engine is not ready', async () => {
    harness.polish.status_ = {
      engine: 'llama-cpp',
      state: 'unavailable',
      modelId: null,
      reason: 'model-missing',
      detail: 'not downloaded',
      warnings: [],
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.polish.requests).toHaveLength(0)
    expect(harness.insertedText).toEqual(['hello world this is a test'])
    expectSettledIdle()
  })

  it('still polishes when the engine unloaded itself but remembers the model', async () => {
    // The bundled server frees its RAM after ten idle minutes and reports
    // `idle` while holding on to the model it means to bring back — its own
    // status detail says it will reload on the next dictation, and `polish()`
    // respawns before it sends. Skipping here asked for no reload and left
    // nothing to move the engine out of `idle`, so one quiet ten minutes
    // silently switched polishing off for every utterance that followed.
    Object.assign(harness.polish.status_, {
      state: 'idle',
      modelId: 'fake-polish',
      detail: 'Unloaded after idle; will reload on the next dictation.',
    })

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.polish.requests).toHaveLength(1)
    expect(harness.insertedText).toEqual(['Hello world, this is a test.'])
    expectSettledIdle()
  })

  it('skips polishing when idle with nothing to bring back', async () => {
    // The other `idle`: never loaded at all. There is no model to wake, so
    // waiting on a respawn that cannot happen would only delay the insert.
    Object.assign(harness.polish.status_, { state: 'idle', modelId: null })

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.polish.requests).toHaveLength(0)
    expect(harness.insertedText).toEqual(['hello world this is a test'])
    expectSettledIdle()
  })

  it('skips polishing when no polish engine exists at all', async () => {
    harness.deps.polish = () => null

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.insertedText).toEqual(['hello world this is a test'])
    expectSettledIdle()
  })
})

describe('repolish (PLAN §2.2.1)', () => {
  it('rescues a raw dictation after the engine has gone to sleep', async () => {
    // Repolish exists to fix a dictation that went in raw, and an engine
    // asleep after ten idle minutes is one of the ways they go in raw — so
    // this gate refused precisely when it was needed, reporting the engine as
    // not running while the Hub showed the model loaded.
    Object.assign(harness.polish.status_, {
      state: 'idle',
      modelId: 'fake-polish',
      detail: 'Unloaded after idle; will reload on the next dictation.',
    })
    harness.polish.result = { text: 'Ship it on Wednesday.', durationMs: 8 }

    await expect(orchestrator.repolish('ship it on wednesday', 'work')).resolves.toBe(
      'Ship it on Wednesday.',
    )
    expect(harness.polish.requests).toHaveLength(1)
  })

  it('still refuses when there is no model to wake', async () => {
    Object.assign(harness.polish.status_, {
      state: 'idle',
      modelId: null,
      detail: 'No polishing model is selected.',
    })
    await expect(orchestrator.repolish('ship it on wednesday', 'work')).rejects.toThrow(
      /no polishing model/i,
    )
    expect(harness.polish.requests).toHaveLength(0)
  })
})

describe('buffering', () => {
  it('caps a runaway utterance and transcribes what it has', async () => {
    orchestrator.begin()
    // Feed well past the 5-minute cap in big chunks.
    const chunk = speechLike(5000)
    for (let index = 0; index < 70; index += 1) orchestrator.pushFrame(chunk)

    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.stt.transcribeCalls.length).toBeGreaterThanOrEqual(1)
    for (const captured of harness.stt.transcribeCalls) {
      expect(captured.length).toBeLessThanOrEqual((AUDIO.maxUtteranceMs / 1000) * AUDIO.sampleRate)
    }
    expectSettledIdle()
  })

  it('drops frames that arrive while idle into the pre-roll, not the utterance', async () => {
    // Frames before the hotkey keep the ~300 ms pre-roll warm (PLAN §5).
    feed(orchestrator, speechLike(1000))
    expect(orchestrator.phase).toBe('idle')

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    // The utterance carries at most the pre-roll window of prior audio, not the
    // whole second that was fed while idle. (VAD trimming only ever shortens
    // it further, so this is an upper bound on what reached the engine.)
    const preRollSamples = (AUDIO.preRollMs / 1000) * AUDIO.sampleRate
    const captured = harness.stt.transcribeCalls[0]!
    expect(captured.length).toBeLessThan(utterance().length + preRollSamples * 2)
    expectSettledIdle()
  })
})

describe('command mode (PLAN §18.1)', () => {
  it('treats the utterance as an instruction and replaces the selection', async () => {
    harness.deps.selection = () => 'the quick brown fox'
    harness.polish.result = { text: 'THE QUICK BROWN FOX', durationMs: 5 }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    // The edited selection is what got inserted — never the instruction.
    expect(harness.insertedText).toEqual(['THE QUICK BROWN FOX'])
    const record = harness.persisted[0]!
    expect(record.rawText).toBe('hello world this is a test') // the instruction
    expect(record.polishedText).toBe('THE QUICK BROWN FOX')
    expectSettledIdle()
  })

  it('falls back to plain dictation when no polish model is ready', async () => {
    // With polishing off or no model, dictating over a selection must stay
    // plain dictation — the paste replaces the selection exactly the way
    // typing would. Erroring here would turn an everyday habit (select, then
    // talk over it) into lost speech.
    harness.deps.selection = () => 'precious selected words'
    Object.assign(harness.polish.status_, { state: 'idle', modelId: null })

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    // Plain dictation with polish unavailable inserts the raw transcript.
    expect(harness.insertedText).toEqual(['hello world this is a test'])
    expect(harness.persisted[0]?.polishedText).toBeNull()
    expectSettledIdle()
  })

  it('edits a selection after the engine unloaded itself', async () => {
    // Command mode gated on `ready` too, so ten quiet minutes turned "edit
    // this selection" into "pick a polishing model in the Hub" — advice that
    // is wrong when one is picked and merely asleep.
    harness.deps.selection = () => 'precious selected words'
    Object.assign(harness.polish.status_, {
      state: 'idle',
      modelId: 'fake-polish',
      detail: 'Unloaded after idle; will reload on the next dictation.',
    })
    harness.polish.result = { text: 'Precious edited words.', durationMs: 8 }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.polish.requests).toHaveLength(1)
    expect(harness.insertedText).toEqual(['Precious edited words.'])
    expectSettledIdle()
  })

  it('refuses mid-flight — selection untouched — if the model vanishes after start', async () => {
    // The race backstop in #finishCommand: the engine was ready at
    // hotkey-down (command mode engaged) but is gone by the time the
    // transcript arrives. No raw fallback: pasting the spoken instruction
    // over the user's selection would be destructive.
    harness.deps.selection = () => 'precious selected words'

    orchestrator.begin()
    Object.assign(harness.polish.status_, { state: 'idle', modelId: null })
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual([])
    expect(harness.events.at(-1)).toMatchObject({ state: 'error', code: 'polish-failed' })
    expectSettledIdle()
  })

  it('refuses when the model returns nothing', async () => {
    harness.deps.selection = () => 'do not lose me'
    harness.polish.result = { text: '   ', durationMs: 3 }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual([])
    expect(harness.events.at(-1)).toMatchObject({ state: 'error', code: 'polish-failed' })
    expectSettledIdle()
  })

  it('stays in plain dictation when there is no selection', async () => {
    harness.deps.selection = () => null

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual(['Hello world, this is a test.'])
    expectSettledIdle()
  })
})

describe('keeping the user’s words when something fails', () => {
  it('does not paste into an app the user switched to; saves it and leaves it on the clipboard', async () => {
    let calls = 0
    harness.deps.frontmostApp = () =>
      calls++ === 0
        ? { bundleId: 'com.tinyspeck.slackmacgap', name: 'Slack' }
        : { bundleId: 'com.apple.Safari', name: 'Safari' }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toHaveLength(0)
    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'insert-failed' })
    expect(harness.persisted).toHaveLength(1)
    expect(harness.keptOnClipboard).toEqual(['Hello world, this is a test.'])
    expectSettledIdle()
  })

  it('pastes as usual when the frontmost app cannot be read', async () => {
    harness.deps.frontmostApp = () => null

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.insertedText).toHaveLength(1)
    expectSettledIdle()
  })

  it('finishes with the captured audio when the mic disappears mid-utterance', async () => {
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.reportAudioError('The microphone was disconnected.')
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))

    expect(harness.insertedText).toHaveLength(1)
    expect(harness.rescued).toHaveLength(0)
    expectSettledIdle()
  })

  it('ignores a mic error once the audio is complete', async () => {
    harness.stt.hang()
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('transcribing'))

    orchestrator.reportAudioError('The microphone was disconnected.')
    expect(orchestrator.phase).toBe('transcribing')
  })

  it('keeps a long take discarded with Esc, but lets a short one go', () => {
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.cancel()
    expect(harness.rescued).toHaveLength(0)

    orchestrator.begin()
    feed(orchestrator, concat(speechLike(6_000), speechLike(6_000, 0.25, 3)))
    orchestrator.cancel()
    expect(harness.rescued).toHaveLength(1)
    expect(harness.rescued[0]!.reason).toBe('cancelled')
    expectSettledIdle()
  })

  it('keeps the audio when a quit or pause cancels mid-pipeline', async () => {
    harness.stt.hang()
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('transcribing'))

    orchestrator.cancel()
    expect(harness.rescued).toHaveLength(1)
    expect(harness.rescued[0]!.pcm!.length).toBeGreaterThan(0)
    expectSettledIdle()
  })

  it('keeps the audio and the partial text when transcription fails', async () => {
    harness.stt.transcribeImpl = async () => {
      throw new Error('whisper-server crashed')
    }
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.events.at(-1)).toEqual({ state: 'error', code: 'stt-failed' })
    expect(harness.rescued).toHaveLength(1)
    expect(harness.rescued[0]!.reason).toBe('stt-failed')
    expectSettledIdle()
  })

  it('retries once when the engine restarted under the request', async () => {
    let attempts = 0
    harness.stt.transcribeImpl = async () => {
      attempts += 1
      if (attempts === 1) {
        // The sidecar died: the watchdog is bringing it back.
        harness.stt.status_ = { ...harness.stt.status_, state: 'loading' }
        setTimeout(() => {
          harness.stt.status_ = { ...harness.stt.status_, state: 'ready' }
        }, 300)
        throw new Error('fetch failed')
      }
      return harness.stt.transcript
    }

    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1), { timeout: 3_000 })

    expect(attempts).toBe(2)
    expect(harness.rescued).toHaveLength(0)
    expectSettledIdle()
  })

  it('a repolish that times out does not abort a live dictation', async () => {
    vi.useFakeTimers()
    harness.polish.polishImpl = (request) =>
      new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        })
      })
    const repolish = orchestrator.repolish('ship it on wednesday', 'work').catch((error) => error)

    orchestrator.begin()
    feed(orchestrator, utterance())
    await vi.advanceTimersByTimeAsync(TIMEOUTS.polishMs + 10)

    expect(await repolish).toBeInstanceOf(Error)
    // The dictation is still listening, untouched by the repolish's timeout.
    expect(orchestrator.phase).toBe('listening')
    expect(harness.events.some((event) => event.state === 'error')).toBe(false)
  })
})

describe('recovering a rescued dictation', () => {
  const item = {
    ts: 1_700_000_000_000,
    text: null,
    appBundleId: 'com.tinyspeck.slackmacgap',
    appName: 'Slack',
    appCategory: 'work' as const,
  }

  it('transcribes the kept audio, polishes it and saves it under the original time', async () => {
    const result = await orchestrator.recover({ ...item, pcm: utterance() })

    expect(result.text).toBe('Hello world, this is a test.')
    expect(harness.persisted).toHaveLength(1)
    expect(harness.persisted[0]).toMatchObject({
      ts: item.ts,
      rawText: 'hello world this is a test',
      polishedText: 'Hello world, this is a test.',
      appName: 'Slack',
    })
    // Nothing is pasted: the place it was spoken into is long gone.
    expect(harness.insertedText).toHaveLength(0)
    expect(orchestrator.phase).toBe('idle')
  })

  it('falls back to the text recognised before the failure when there is no audio', async () => {
    harness.polish.result = { text: 'Ship it on Friday.', durationMs: 8 }
    const result = await orchestrator.recover({ ...item, pcm: null, text: 'ship it on friday' })

    expect(harness.persisted[0]!.rawText).toBe('ship it on friday')
    expect(result.text).toBe('Ship it on Friday.')
  })

  it('keeps the words raw when polishing fails', async () => {
    harness.polish.polishImpl = () => Promise.reject(new Error('sidecar gone'))
    const result = await orchestrator.recover({ ...item, pcm: utterance() })

    expect(result.text).toBe('hello world this is a test')
    expect(harness.persisted[0]!.polishedText).toBeNull()
  })

  it('refuses a recording with no speech in it, keeping nothing', async () => {
    harness.stt.transcript = { text: '', avgLogProb: null, durationMs: 5 }
    await expect(orchestrator.recover({ ...item, pcm: utterance() })).rejects.toThrow(/No speech/)
    expect(harness.persisted).toHaveLength(0)
  })

  it('does not disturb a dictation that is live at the same time', async () => {
    orchestrator.begin()
    feed(orchestrator, utterance())
    await orchestrator.recover({ ...item, pcm: utterance() })
    expect(orchestrator.phase).toBe('listening')

    orchestrator.end()
    await vi.waitFor(() => expect(harness.insertedText).toHaveLength(1))
    expect(harness.persisted).toHaveLength(2)
  })
})

describe('post-roll at release', () => {
  it('keeps listening briefly when the user was still talking as they let go', async () => {
    vi.useFakeTimers()
    orchestrator.begin()
    feed(orchestrator, concat(roomTone(200), speechLike(1_200)))
    orchestrator.end()

    await vi.advanceTimersByTimeAsync(AUDIO.postRollMs - 50)
    expect(orchestrator.phase).toBe('listening')
    // The last word arrives during the post-roll, and is kept.
    feed(orchestrator, speechLike(100))
    await vi.advanceTimersByTimeAsync(100)
    expect(orchestrator.phase).not.toBe('listening')
    vi.useRealTimers()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))
    expect(harness.persisted[0]!.durationMs).toBeGreaterThanOrEqual(1_500)
  })

  it('costs nothing when the audio already ends in silence', async () => {
    vi.useFakeTimers()
    orchestrator.begin()
    feed(orchestrator, concat(roomTone(200), speechLike(1_200), roomTone(600)))
    orchestrator.end()
    await vi.advanceTimersByTimeAsync(1)
    expect(orchestrator.phase).not.toBe('listening')
    vi.useRealTimers()
  })
})

describe('the write-ahead journal', () => {
  function journaled(): { opened: number; samples: number; discarded: number } {
    const counts = { opened: 0, samples: 0, discarded: 0 }
    orchestrator = new DictationOrchestrator({
      ...harness.deps,
      journal: {
        open: () => {
          counts.opened += 1
          return {
            append: (frame) => {
              counts.samples += frame.length
            },
            discard: () => {
              counts.discarded += 1
            },
          }
        },
      },
    })
    return counts
  }

  it('spools the audio while listening and forgets it once the text lands', async () => {
    const counts = journaled()
    orchestrator.begin()
    feed(orchestrator, concat(roomTone(200), speechLike(1_200), roomTone(600)))
    expect(counts.opened).toBe(1)
    expect(counts.samples).toBeGreaterThan(0)
    orchestrator.end()
    await vi.waitFor(() => expect(harness.persisted).toHaveLength(1))
    expect(counts.discarded).toBe(1)
  })

  it('forgets it on a cancel too', () => {
    const counts = journaled()
    orchestrator.begin()
    feed(orchestrator, speechLike(500))
    orchestrator.cancel()
    expect(counts.discarded).toBe(1)
  })
})

describe('queued capture: a press while an earlier take is still on its way', () => {
  /** Polishes that finish when the test says so, in whatever order it says. */
  function heldPolishes(): { resolve(text: string): void; reject(error: Error): void }[] {
    const pending: { resolve(text: string): void; reject(error: Error): void }[] = []
    harness.polish.polishImpl = () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve: (text) => resolve({ text, durationMs: 5 }), reject })
      })
    return pending
  }

  /** Every event the machine accepted, fields and all. */
  function recordEvents(): DictationEvent[] {
    const seen: DictationEvent[] = []
    harness.machine.on('event', (event) => seen.push(event))
    return seen
  }

  /** Record one take and release it. */
  function take(): void {
    orchestrator.begin()
    feed(orchestrator, utterance())
    orchestrator.end()
  }

  const ONE = 'Hello world, this is take one.'
  const TWO = 'Hello world, this is take two.'

  it('starts a new capture when pressed during polish', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))
    expect(orchestrator.phase).toBe('polishing')

    orchestrator.begin()

    expect(harness.busyPresses.count).toBe(0)
    expect(orchestrator.phase).toBe('listening')
    expect(harness.machine.state).toBe('listening')
    expect(seen.at(-1)).toMatchObject({ state: 'listening', queued: 1 })
    expect(harness.audio.calls.filter((call) => call === 'start')).toHaveLength(2)

    orchestrator.cancel()
    expectSettledIdle()
  })

  it('pastes in press order: the later take waits for the earlier one', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))
    take()
    // The second take is transcribed, and waits: the model has one slot and
    // the paste must come second anyway, so it polishes after the first lands.
    await vi.waitFor(() => expect(harness.stt.transcribeCalls.length).toBeGreaterThanOrEqual(2))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(polishes).toHaveLength(1)
    expect(harness.insertedText).toEqual([])
    // With nothing recording, the pill shows the take that pastes next.
    expect(seen.at(-1)).toMatchObject({ state: 'processing', stage: 'polishing', queued: 1 })

    polishes[0]!.resolve(ONE)
    await vi.waitFor(() => expect(polishes).toHaveLength(2))
    expect(harness.insertedText).toEqual([ONE])
    expect(orchestrator.phase).toBe('polishing')

    polishes[1]!.resolve(TWO)
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual([ONE, TWO])
    expect(harness.persisted).toHaveLength(2)
    // One ✓, at the very end: an earlier take landing only moves the pill on.
    expect(seen.filter((event) => event.state === 'inserted')).toHaveLength(1)
    expect(seen.at(-1)).toMatchObject({ state: 'inserted' })
    expectSettledIdle()
  })

  it('reads the cursor again for a queued take, after the earlier one has pasted', async () => {
    const polishes = heldPolishes()
    let before = ''
    harness.deps.textBeforeCursor = () => before
    harness.deps.injector.insert = vi.fn((text: string) => {
      harness.insertedText.push(text)
      before = text
      return { ok: true, method: 'paste' } as const
    })

    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))
    take()
    await vi.waitFor(() => expect(orchestrator.phase).toBe('polishing'))
    polishes[0]!.resolve(ONE)
    await vi.waitFor(() => expect(polishes).toHaveLength(2))
    polishes[1]!.resolve(TWO)
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    // Read at the press, the cursor was at an empty field and the second take
    // would have been welded onto the first. Read at its turn, it is spaced.
    expect(harness.insertedText).toEqual([ONE, ` ${TWO}`])
    expectSettledIdle()
  })

  it('never edits a selection from a take pressed behind another', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))

    harness.deps.selection = () => 'the selected words'
    orchestrator.begin()
    expect(seen.at(-1)).toMatchObject({ state: 'listening', command: false })

    orchestrator.cancel()
    expectSettledIdle()
  })

  it('still pastes the later take when the earlier one fails, then says so', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    let calls = 0
    harness.deps.injector.insert = vi.fn((text: string): InjectionResult => {
      calls += 1
      if (calls === 1) return { ok: false, method: 'paste', error: 'Nothing took the paste' }
      harness.insertedText.push(text)
      return { ok: true, method: 'paste' }
    })

    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))
    orchestrator.begin()
    feed(orchestrator, utterance())
    polishes[0]!.resolve(ONE)
    // The earlier take failed while this one records: marked, not shown.
    await vi.waitFor(() =>
      expect(seen.at(-1)).toMatchObject({ state: 'listening', queueFailed: true }),
    )
    expect(harness.machine.state).toBe('listening')
    expect(harness.keptOnClipboard).toEqual([ONE])

    orchestrator.end()
    await vi.waitFor(() => expect(polishes).toHaveLength(2))
    polishes[1]!.resolve(TWO)
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))

    expect(harness.insertedText).toEqual([TWO])
    // The failure is the last word, in place of the ✓.
    expect(seen.some((event) => event.state === 'inserted')).toBe(false)
    expect(seen.at(-1)).toMatchObject({ state: 'error', code: 'insert-failed' })
    expectSettledIdle()
  })

  it('still pastes the earlier take when the later one fails first', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))

    // The speech engine dies under the second take, while the first polishes.
    harness.stt.transcribeImpl = () => Promise.reject(new Error('engine died'))
    take()
    await vi.waitFor(() =>
      expect(seen.at(-1)).toMatchObject({
        state: 'processing',
        stage: 'polishing',
        queueFailed: true,
      }),
    )
    expect(seen.at(-1)).not.toHaveProperty('queued')
    expect(harness.rescued).toHaveLength(1)

    polishes[0]!.resolve(ONE)
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.insertedText).toEqual([ONE])
    expect(seen.at(-1)).toMatchObject({ state: 'error', code: 'stt-failed' })
    expectSettledIdle()
  })

  it('Esc discards only the take being recorded; the earlier one still pastes', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))
    orchestrator.begin()
    feed(orchestrator, utterance())

    orchestrator.cancel({ scope: 'capture' })

    expect(orchestrator.phase).toBe('polishing')
    expect(seen.at(-1)).toMatchObject({ state: 'processing', stage: 'polishing' })
    expect(seen.at(-1)).not.toHaveProperty('queued')

    polishes[0]!.resolve(ONE)
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.insertedText).toEqual([ONE])
    expect(polishes).toHaveLength(1)
    expect(seen.at(-1)).toMatchObject({ state: 'inserted' })
    expectSettledIdle()
  })

  it('Esc with nothing recording does nothing', async () => {
    const polishes = heldPolishes()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))

    orchestrator.cancel({ scope: 'capture' })
    expect(orchestrator.phase).toBe('polishing')

    polishes[0]!.resolve(ONE)
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.insertedText).toEqual([ONE])
    expectSettledIdle()
  })

  it('a full cancel stops every take and keeps the ones past listening', async () => {
    const polishes = heldPolishes()
    take()
    await vi.waitFor(() => expect(polishes).toHaveLength(1))
    orchestrator.begin()
    feed(orchestrator, utterance())

    orchestrator.cancel()

    expect(harness.rescued.map((item) => item.message)).toEqual(['Stopped before it was pasted.'])
    polishes[0]!.resolve(ONE)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(harness.insertedText).toEqual([])
    expect(harness.events.at(-1)).toEqual({ state: 'idle' })
    expectSettledIdle()
  })

  it('refuses a press that would leave four takes in flight', async () => {
    const polishes = heldPolishes()
    const seen = recordEvents()
    for (let count = 1; count <= 3; count++) {
      take()
      await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ state: 'processing' }))
    }
    await vi.waitFor(() => expect(seen.at(-1)).toMatchObject({ queued: 2 }))

    orchestrator.begin()
    expect(harness.busyPresses.count).toBe(1)
    expect(orchestrator.phase).toBe('polishing')

    for (let count = 1; count <= 3; count++) {
      await vi.waitFor(() => expect(polishes).toHaveLength(count))
      polishes[count - 1]!.resolve(ONE)
    }
    await vi.waitFor(() => expect(orchestrator.phase).toBe('idle'))
    expect(harness.insertedText).toHaveLength(3)
    expectSettledIdle()
  })
})
