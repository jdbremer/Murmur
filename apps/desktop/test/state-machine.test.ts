import { describe, expect, it, vi } from 'vitest'

import type { DictationEvent } from '@murmur/shared'

import { DictationStateMachine } from '../src/main/dictation/state-machine'

const silent = { log: () => undefined }

function collect(machine: DictationStateMachine): DictationEvent[] {
  const events: DictationEvent[] = []
  machine.on('event', (event) => events.push(event))
  return events
}

describe('DictationStateMachine', () => {
  it('starts idle', () => {
    const machine = new DictationStateMachine(silent)
    expect(machine.state).toBe('idle')
    expect(machine.getState()).toEqual({ state: 'idle' })
  })

  it('runs the happy path and settles back to idle', () => {
    const machine = new DictationStateMachine(silent)
    const events = collect(machine)

    expect(machine.startListening()).toBe(true)
    expect(machine.state).toBe('listening')
    expect(machine.startProcessing('transcribing')).toBe(true)
    expect(machine.startProcessing('polishing')).toBe(true)
    expect(machine.startInserting()).toBe(true)
    expect(machine.finishInserted(31, 'paste')).toBe(true)

    // `inserted` is momentary: the machine rests at idle straight away.
    expect(machine.state).toBe('idle')
    expect(events.map((event) => event.state)).toEqual([
      'listening',
      'processing',
      'processing',
      'inserting',
      'inserted',
    ])
  })

  it('allows the sub-state moves that happen in place', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening(false)
    // Hands-free latches mid-utterance.
    expect(machine.startListening(true)).toBe(true)
    machine.startProcessing('transcribing')
    // The transcribing → polishing hand-off stays inside `processing`.
    expect(machine.startProcessing('polishing')).toBe(true)
    expect(machine.state).toBe('processing')
  })

  it('refuses illegal transitions instead of throwing', () => {
    const machine = new DictationStateMachine(silent)
    const invalid = vi.fn()
    machine.on('invalidTransition', invalid)

    // Nothing to insert while idle.
    expect(machine.startInserting()).toBe(false)
    expect(machine.state).toBe('idle')
    expect(invalid).toHaveBeenCalledTimes(1)
    expect(invalid.mock.calls[0]?.[0]).toMatchObject({ from: 'idle', to: 'inserting' })

    // Nor can listening jump straight to inserted.
    machine.startListening()
    expect(machine.finishInserted(3)).toBe(false)
    expect(machine.state).toBe('listening')

    // And an insertion cannot be reported twice.
    machine.startProcessing()
    machine.startInserting()
    expect(machine.finishInserted(3)).toBe(true)
    expect(machine.finishInserted(3)).toBe(false)
  })

  it('shows overlapping takes one at a time, moving back as well as forward', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening()
    machine.startProcessing('polishing')
    // A new press while the first take polishes: listening again, marked.
    expect(
      machine.dispatch({
        state: 'listening',
        handsFree: false,
        level: 0,
        command: false,
        queued: 1,
      }),
    ).toBe(true)
    // The recording ends while the first take is pasting.
    expect(machine.dispatch({ state: 'inserting', queued: 1 })).toBe(true)
    // The first lands; the second is still polishing.
    expect(machine.dispatch({ state: 'processing', stage: 'polishing', command: false })).toBe(true)
    machine.startInserting()
    expect(machine.finishInserted(3)).toBe(true)
    expect(machine.state).toBe('idle')
  })

  it('emits state pairs only when the resting state moves', () => {
    const machine = new DictationStateMachine(silent)
    const transitions: [string, string][] = []
    machine.on('state', (next, previous) => transitions.push([previous, next]))

    machine.startListening()
    machine.startProcessing('transcribing')
    machine.startProcessing('polishing') // same resting state — no `state` event
    machine.startInserting()

    expect(transitions).toEqual([
      ['idle', 'listening'],
      ['listening', 'processing'],
      ['processing', 'inserting'],
    ])
  })

  it('cancels from any state', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening()
    machine.startProcessing()

    const events = collect(machine)
    expect(machine.reset()).toBe(true)
    expect(machine.state).toBe('idle')
    expect(events).toEqual([{ state: 'idle' }])

    // Already idle: nothing to do, no spurious event.
    expect(machine.reset()).toBe(false)
  })

  it('surfaces errors from any working state and returns to idle', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening()
    expect(machine.fail('secure-input', 'Secure field — can’t type here')).toBe(true)
    expect(machine.state).toBe('idle')
    expect(machine.getState()).toMatchObject({ state: 'error', code: 'secure-input' })
  })

  it('validates dispatched events', () => {
    const machine = new DictationStateMachine(silent)
    expect(() => machine.dispatch({ state: 'nonsense' } as never)).toThrowError()
  })

  it('hands out copies, not internal state', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening(true)
    const snapshot = machine.getState()
    expect(snapshot).toMatchObject({ state: 'listening', handsFree: true })
    expect(machine.getState()).not.toBe(snapshot)
  })
})

describe('`state` versus `getState()` — the trap that shipped a bug', () => {
  /**
   * These two answer different questions and are one character apart at the
   * call site. `state` is where the machine is resting; `getState()` is the
   * last event it emitted, including the momentary `inserted` / `error` ones
   * that no trailing idle event ever follows.
   *
   * Guarding a background task on `getState().state === 'idle'` therefore works
   * until the first successful dictation and never again — which is exactly
   * how the Bar stopped following the user between displays in 0.4.10.
   */
  it('rests at idle after an insertion while the last event stays `inserted`', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening()
    machine.startProcessing('transcribing')
    machine.startInserting()
    machine.finishInserted(12, 'paste')

    expect(machine.state).toBe('idle')
    // The momentary event is still what a late subscriber is served.
    expect(machine.getState().state).toBe('inserted')
  })

  it('rests at idle after an error while the last event stays `error`', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening()
    machine.fail('no-speech', "Didn't catch that")

    expect(machine.state).toBe('idle')
    expect(machine.getState().state).toBe('error')
  })

  it('agrees with the event for the states that are not momentary', () => {
    const machine = new DictationStateMachine(silent)
    machine.startListening()
    expect(machine.state).toBe('listening')
    expect(machine.getState().state).toBe('listening')

    machine.startProcessing('transcribing')
    expect(machine.state).toBe('processing')
    expect(machine.getState().state).toBe('processing')
  })
})
