import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HotkeyConfig, MurmurNative } from '@murmur/shared'

import { HOTKEY } from '../src/main/config'
import { HotkeyBridge, type HotkeyIntents } from '../src/main/dictation/hotkey'

/**
 * The hotkey bridge (PLAN §2.1, §4) — the gesture table, the timing rules and
 * the physical-state watchdog.
 *
 * The gesture tests walk the table in hotkey.ts's header cell by cell. They
 * drive a small stand-in for the orchestrator rather than counting calls,
 * because the bridge's answers depend on what the dictation is doing: "is
 * hands-free latched?" decides whether a press stops or starts.
 *
 * The watchdog exists because of a field bug: on long dictations the release
 * edge sometimes never arrived (a tap disabled for slowness, another app's
 * active tap in the chain), and a hold that never ends is a dictation that
 * never stops. These tests replay that exact failure.
 */

function config(overrides: Partial<HotkeyConfig> = {}): HotkeyConfig {
  return {
    key: 'fn',
    customKeyCode: null,
    activation: 'hold',
    doubleTapHandsFree: true,
    ...overrides,
  }
}

/**
 * Just enough of the orchestrator to answer the bridge's questions: `end()` is
 * ignored while hands-free (the orchestrator's own rule), and finishing is
 * instant.
 */
interface Dictation {
  listening: boolean
  handsFree: boolean
  /** Every intent, in order: `begin`, `end`, `end(tap)`, `latch`, `stop`. */
  log: string[]
}

let physicallyDown: { current: boolean }
let dictation: Dictation
let bridge: HotkeyBridge

function makeNative(): MurmurNative {
  return {
    available: true,
    startHotkeyListener: () => true,
    stopHotkeyListener: () => undefined,
    releaseHotkeyLatch: () => undefined,
    hotkeyPhysicallyDown: () => physicallyDown.current,
    sendPasteShortcut: () => ({ ok: false, error: 'test' }),
    getTextBeforeCursor: () => ({ ok: false, error: 'test' }),
    insertTextViaAccessibility: () => ({ ok: false, error: 'test' }),
    getSelectedText: () => ({ ok: true, text: '' }),
    getFrontmostApp: () => null,
    isSecureInputActive: () => false,
    permissions: {
      check: () => ({
        microphone: 'unavailable',
        accessibility: 'unavailable',
        inputMonitoring: 'unavailable',
      }),
      request: async () => 'unavailable',
      openSettings: () => undefined,
    },
    platformInfo: () => 'test',
  }
}

function makeBridge(
  hotkeyConfig: HotkeyConfig = config(),
  native: () => MurmurNative = makeNative,
): HotkeyBridge {
  const intents: HotkeyIntents = {
    begin: () => {
      dictation.log.push('begin')
      dictation.listening = true
    },
    end: (options) => {
      dictation.log.push(options?.fromTap === true ? 'end(tap)' : 'end')
      if (!dictation.handsFree) dictation.listening = false
    },
    startHandsFree: () => {
      dictation.log.push('latch')
      dictation.listening = true
      dictation.handsFree = true
    },
    stopHandsFree: () => {
      dictation.log.push('stop')
      if (!dictation.handsFree) return
      dictation.handsFree = false
      dictation.listening = false
    },
    isHandsFree: () => dictation.handsFree,
    isListening: () => dictation.listening,
    cancelChord: () => {
      dictation.log.push('cancel')
      dictation.listening = false
    },
  }
  const silentLog = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return silentLog
    },
  }
  const built = new HotkeyBridge({
    native,
    intents,
    log: silentLog,
  })
  built.start(hotkeyConfig)
  return built
}

function restart(hotkeyConfig: HotkeyConfig): void {
  bridge.stop()
  bridge = makeBridge(hotkeyConfig)
}

beforeEach(() => {
  vi.useFakeTimers()
  physicallyDown = { current: false }
  dictation = { listening: false, handsFree: false, log: [] }
  bridge = makeBridge()
})

afterEach(() => {
  bridge.stop()
  vi.useRealTimers()
})

/** One raw edge, HID state untouched — the watchdog tests set that themselves. */
function press(type: 'down' | 'up' | 'doubleTap' | 'chord', synthetic = false): void {
  bridge.handle({ type, timestamp: Date.now(), ...(synthetic ? { synthetic: true } : {}) })
}

/** One physical edge: the HID state agrees with it, so the watchdog is live. */
function key(type: 'down' | 'up' | 'doubleTap'): void {
  physicallyDown.current = type !== 'up'
  press(type)
}

function count(intent: string): number {
  return dictation.log.filter((entry) => entry === intent).length
}

/** A quick tap: down, `ms` later up. */
function tap(ms = 80): void {
  key('down')
  vi.advanceTimersByTime(ms)
  key('up')
}

/** A double-tap as the macOS tap reports it: the second down arrives as `doubleTap`. */
function nativeDoubleTap(): void {
  tap()
  vi.advanceTimersByTime(120)
  key('doubleTap')
  vi.advanceTimersByTime(80)
  key('up')
}

/** A double-tap from a build whose tap reports only down/up. */
function plainDoubleTap(): void {
  tap()
  vi.advanceTimersByTime(120)
  tap()
}

/** Latch hands-free from idle, then let the gesture's windows pass. */
function latch(): void {
  nativeDoubleTap()
  vi.advanceTimersByTime(2_000)
  dictation.log.length = 0
}

describe('gesture table — idle', () => {
  it('hold: down begins, up ends, and the end is not flagged as a tap', () => {
    key('down')
    expect(dictation.log).toEqual(['begin'])
    vi.advanceTimersByTime(1_500)
    key('up')
    expect(dictation.log).toEqual(['begin', 'end'])
  })

  it('ignores a repeated down while already held', () => {
    key('down')
    vi.advanceTimersByTime(50)
    key('down') // auto-repeat / delivery noise
    expect(dictation.log).toEqual(['begin'])
  })

  it('lone tap: the session stays open until a second tap can no longer come, then ends quietly', () => {
    tap()
    expect(dictation.log).toEqual(['begin'])
    expect(dictation.listening).toBe(true)

    vi.advanceTimersByTime(HOTKEY.tapSettleMs - 1)
    expect(dictation.log).toEqual(['begin'])

    vi.advanceTimersByTime(1)
    expect(dictation.log).toEqual(['begin', 'end(tap)'])
    expect(dictation.listening).toBe(false)
  })

  it('double-tap (native): latches the session the first tap opened — no end in between', () => {
    // The root cause of "double-tap doesn't always stay on": the first tap
    // used to end its session at once, and the second tap raced that finish.
    nativeDoubleTap()
    expect(dictation.log).toEqual(['begin', 'latch'])

    // Nothing left over may end it: not the trailing up, not the settle timer,
    // not the watchdog.
    vi.advanceTimersByTime(HOTKEY.tapSettleMs + HOTKEY.physicalPollMs * 10)
    expect(dictation.log).toEqual(['begin', 'latch'])
    expect(dictation.handsFree).toBe(true)
  })

  it('double-tap (down/up-only builds): the bridge spots it itself, with the same result', () => {
    plainDoubleTap()
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['begin', 'latch'])
    expect(dictation.handsFree).toBe(true)
  })

  it('double-tap whose second press is a hold still latches, and its release does not stop it', () => {
    tap()
    vi.advanceTimersByTime(120)
    key('doubleTap')
    vi.advanceTimersByTime(3_000) // talking with the key down
    key('up')
    expect(dictation.log).toEqual(['begin', 'latch'])
    expect(dictation.handsFree).toBe(true)
  })

  it('a long hold followed by a quick new press is two dictations, not a double-tap', () => {
    // The field bug: dictate (long hold), release, immediately press again.
    key('down')
    vi.advanceTimersByTime(HOTKEY.tapMaxMs + 40) // longer than a tap
    key('up')
    vi.advanceTimersByTime(HOTKEY.doubleTapMs - 60) // inside the double-tap window
    key('down')
    expect(dictation.log).toEqual(['begin', 'end', 'begin'])
  })

  it('a tap, then a press too late to be a double-tap, carries on the open session as a hold', () => {
    tap(80)
    vi.advanceTimersByTime(HOTKEY.doubleTapMs) // second down lands past the window…
    key('down') // …but before the tap's session has settled
    expect(dictation.log).toEqual(['begin']) // not refused as a begin() while busy
    vi.advanceTimersByTime(1_500)
    key('up')
    expect(dictation.log).toEqual(['begin', 'end'])
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['begin', 'end'])
  })

  it('a tap, then a press after it has settled, are two separate sessions', () => {
    tap()
    vi.advanceTimersByTime(HOTKEY.tapSettleMs + 200)
    key('down')
    expect(dictation.log).toEqual(['begin', 'end(tap)', 'begin'])
  })

  it('double-tap switched off: a tap ends at once and unflagged — an empty one is a real miss', () => {
    restart(config({ doubleTapHandsFree: false }))
    tap(50)
    expect(dictation.log).toEqual(['begin', 'end'])
  })

  it('double-tap switched off: tap-then-tap is two ordinary presses, and a stray doubleTap edge means nothing', () => {
    restart(config({ doubleTapHandsFree: false }))
    key('doubleTap')
    key('up')
    expect(dictation.log).toEqual([])
    plainDoubleTap()
    expect(dictation.log).toEqual(['begin', 'end', 'begin', 'end'])
    expect(dictation.handsFree).toBe(false)
  })

  it('a press shorter than the minimum hold still ends — the orchestrator reports "no speech"', () => {
    restart(config({ doubleTapHandsFree: false }))
    tap(HOTKEY.minHoldMs / 4)
    expect(dictation.log).toEqual(['begin', 'end'])
  })
})

describe('gesture table — hands-free', () => {
  beforeEach(latch)

  it('a quick tap stops and inserts, on the down edge', () => {
    key('down')
    expect(dictation.log).toEqual(['stop'])
    expect(dictation.handsFree).toBe(false)
    vi.advanceTimersByTime(80)
    key('up')
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['stop'])
  })

  it('a slow tap — too long for a tap, too short to mean anything — still stops', () => {
    // Used to fall between the two: not a tap, so it did not exit hands-free,
    // and hands-free ignores end(), so the press did nothing at all.
    key('down')
    vi.advanceTimersByTime(HOTKEY.tapMaxMs + 150)
    key('up')
    expect(dictation.log).toEqual(['stop'])
  })

  it('a hold stops on the way down and starts nothing on the way up', () => {
    key('down')
    vi.advanceTimersByTime(3_000)
    key('up')
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['stop'])
    expect(dictation.listening).toBe(false)
  })

  it('double-tap (native) stops once; the second tap neither re-latches nor starts a session', () => {
    nativeDoubleTap()
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['stop'])
    expect(dictation.listening).toBe(false)
  })

  it('double-tap (down/up-only builds) stops once too', () => {
    plainDoubleTap()
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['stop'])
    expect(dictation.listening).toBe(false)
  })

  it('a press after the stop has had its window is an ordinary new dictation', () => {
    tap()
    vi.advanceTimersByTime(HOTKEY.doubleTapMs + 50)
    key('down')
    expect(dictation.log).toEqual(['stop', 'begin'])
  })

  it('a session latched without the key (the pill’s Dictate button) is stopped by a tap', () => {
    bridge.stop()
    dictation = { listening: true, handsFree: true, log: [] }
    bridge = makeBridge()
    tap()
    expect(dictation.log).toEqual(['stop'])
  })

  it('a session ended elsewhere (Esc, the length cap) leaves the key ready for push-to-talk', () => {
    dictation.handsFree = false
    dictation.listening = false
    bridge.releaseLatch() // the orchestrator's cancel path
    key('down')
    vi.advanceTimersByTime(1_000)
    key('up')
    expect(dictation.log).toEqual(['begin', 'end'])
  })
})

describe('gesture table — the double-tap gesture itself', () => {
  it('a third quick tap after latching is absorbed, not read as "stop"', () => {
    nativeDoubleTap()
    vi.advanceTimersByTime(40)
    key('doubleTap') // native: the latching press was a tap, inside 350 ms
    key('up')
    expect(dictation.log).toEqual(['begin', 'latch'])
    expect(dictation.handsFree).toBe(true)
  })

  it('Esc while the tap settles cancels; the settle timer then has nothing to end', () => {
    tap()
    // Esc → orchestrator.cancel() → releaseHotkeyLatch → bridge.releaseLatch()
    dictation.listening = false
    bridge.releaseLatch()
    vi.advanceTimersByTime(HOTKEY.tapSettleMs * 2)
    expect(dictation.log).toEqual(['begin'])
  })

  it('a synthetic doubleTap (Developer card, agent CLI) latches without wedging the next press', () => {
    press('doubleTap', true) // no up follows a synthetic doubleTap
    expect(dictation.log).toEqual(['latch'])
    vi.advanceTimersByTime(1_000)
    press('down', true)
    expect(dictation.log).toEqual(['latch', 'stop'])
  })
})

describe('gesture table — toggle activation', () => {
  beforeEach(() => restart(config({ activation: 'toggle' })))

  it('a press starts, ups are ignored, the next press stops', () => {
    tap()
    expect(dictation.log).toEqual(['begin'])
    vi.advanceTimersByTime(2_000)
    tap()
    expect(dictation.log).toEqual(['begin', 'end'])
  })

  it('a double-tap means "on" — the second press does not switch straight back off', () => {
    nativeDoubleTap()
    vi.advanceTimersByTime(2_000)
    expect(dictation.log).toEqual(['begin'])
    expect(dictation.listening).toBe(true)
    expect(dictation.handsFree).toBe(false) // never stranded in a hands-free end() ignores
    tap()
    expect(dictation.log).toEqual(['begin', 'end'])
  })

  it('a double-tap while on stops once', () => {
    tap()
    vi.advanceTimersByTime(2_000)
    plainDoubleTap()
    vi.advanceTimersByTime(2_000)
    expect(dictation.log).toEqual(['begin', 'end'])
    expect(dictation.listening).toBe(false)
  })

  it('a session that ended on its own (error, length cap) does not need an extra press to restart', () => {
    // The old bridge tracked on/off itself, so after an error its next press
    // was a stop with nothing to stop.
    tap()
    dictation.listening = false
    vi.advanceTimersByTime(2_000)
    tap()
    expect(dictation.log).toEqual(['begin', 'begin'])
  })

  it('a press while hands-free (the pill’s Dictate button) stops hands-free', () => {
    dictation.listening = true
    dictation.handsFree = true
    tap()
    expect(dictation.log).toEqual(['stop'])
  })
})

describe('releaseLatch', () => {
  /**
   * The orchestrator calls this after a cancel or a failure. Clearing the
   * native latch alone would leave the bridge believing the press is still in
   * progress, and the repeated-down guard above would then swallow the user's
   * next press — a dictation that silently never starts again.
   */
  it('forgets the in-progress press, so the next down still begins', () => {
    physicallyDown.current = true
    press('down')
    expect(count('begin')).toBe(1)

    // Mid-hold failure: orchestrator cancels and clears the latch. The
    // trailing physical `up` never arrives (it was swallowed or lost).
    bridge.releaseLatch()
    physicallyDown.current = false

    vi.advanceTimersByTime(50)
    physicallyDown.current = true
    press('down')
    expect(count('begin')).toBe(2)
  })

  it('tells the native layer too', () => {
    let released = 0
    const counting = makeBridge(config(), () => ({
      ...makeNative(),
      releaseHotkeyLatch: () => {
        released += 1
      },
    }))
    counting.releaseLatch()
    expect(released).toBe(1)
    counting.stop()
  })

  it('survives a native module that throws', () => {
    // Older native builds predate releaseHotkeyLatch entirely.
    const throwing = makeBridge(config(), () => ({
      ...makeNative(),
      releaseHotkeyLatch: () => {
        throw new Error('older native build')
      },
    }))
    expect(() => throwing.releaseLatch()).not.toThrow()
    throwing.stop()
  })
})

describe('the physical-state watchdog', () => {
  it('reconciles a lost release: the HID says up, so the utterance ends', () => {
    physicallyDown.current = true
    press('down')
    expect(count('begin')).toBe(1)

    // The user talks for a while, releases — and the up edge is lost.
    vi.advanceTimersByTime(5_000)
    physicallyDown.current = false

    // Two consecutive misses (one can race the release edge), then reconcile.
    vi.advanceTimersByTime(HOTKEY.physicalPollMs * 2 + 10)
    expect(count('end')).toBe(1)

    // The eventually-delivered real up (if any) has no press left to end.
    press('up')
    expect(count('end')).toBe(1)
  })

  it('disables itself when the HID disagrees at arm time — the stale-binary tell', () => {
    // A murmur_native.node older than hotkeyPhysicallyDown answers through the
    // stub: always false. The tap just said "down", so an immediate false is
    // that stub, not the window server — and a watchdog fed by it would end
    // every real hold 250 ms in. It must stand down instead.
    physicallyDown.current = false
    press('down') // real (non-synthetic) edge, HID says "not held"
    vi.advanceTimersByTime(HOTKEY.physicalPollMs * 20)
    expect(count('end')).toBe(0)
    press('up')
    expect(count('end')).toBe(1)
  })

  it('does not fire while the key is genuinely held', () => {
    physicallyDown.current = true
    press('down')
    vi.advanceTimersByTime(HOTKEY.physicalPollMs * 40) // a 10 s hold
    expect(count('end')).toBe(0)
  })

  it('never arms for synthetic edges — simulate and SIGUSR2 have no key down', () => {
    physicallyDown.current = false // nobody is touching the keyboard
    press('down', true)
    vi.advanceTimersByTime(HOTKEY.physicalPollMs * 10)
    expect(count('end')).toBe(0) // a watchdog here would have killed the run
    press('up', true)
    expect(count('end')).toBe(1)
  })

  it('reconciling the lost release of a latching press does not stop hands-free', () => {
    tap()
    vi.advanceTimersByTime(120)
    key('doubleTap')
    expect(dictation.handsFree).toBe(true)
    physicallyDown.current = false // released, but the up edge is lost
    vi.advanceTimersByTime(HOTKEY.physicalPollMs * 10)
    expect(dictation.log).toEqual(['begin', 'latch'])
    expect(dictation.handsFree).toBe(true)
  })
})

describe('start retry', () => {
  it('keeps retrying a refused tap and comes alive when the OS relents', () => {
    // The field case: booted before Input Monitoring was granted. The tap is
    // refused at start; the grant lands later. The key must recover without a
    // relaunch.
    let accepts = false
    const native = makeNative()
    native.startHotkeyListener = () => accepts

    bridge.stop()
    bridge = makeBridge(config(), () => native)
    expect(bridge.running).toBe(false)

    vi.advanceTimersByTime(HOTKEY.startRetryMs + 1)
    expect(bridge.running).toBe(false)

    accepts = true
    vi.advanceTimersByTime(HOTKEY.startRetryMs + 1)
    expect(bridge.running).toBe(true)
  })

  it('stop() cancels a pending retry', () => {
    let attempts = 0
    const native = makeNative()
    native.startHotkeyListener = () => {
      attempts += 1
      return false
    }

    bridge.stop()
    bridge = makeBridge(config(), () => native)
    const before = attempts
    bridge.stop()
    vi.advanceTimersByTime(HOTKEY.startRetryMs * 3)
    expect(attempts).toBe(before)
  })

  it('a rebind supersedes the retry of the older config', () => {
    let attempts: HotkeyConfig[] = []
    const native = makeNative()
    native.startHotkeyListener = (cfg: HotkeyConfig) => {
      attempts.push(cfg)
      return false
    }

    bridge.stop()
    attempts = []
    bridge = makeBridge(config(), () => native)
    bridge.rebind(config({ key: 'rightCmd' }))
    vi.advanceTimersByTime(HOTKEY.startRetryMs * 2 + 1)

    // Every attempt after the rebind must carry the new key.
    const afterRebind = attempts.slice(1)
    expect(afterRebind.length).toBeGreaterThan(0)
    expect(afterRebind.every((cfg) => cfg.key === 'rightCmd')).toBe(true)
  })
})

describe('keeping the listener alive', () => {
  function bridgeWith(health: { alive: boolean; canUpgrade: boolean }): {
    starts: number[]
    releases: { count: number }
    set: (next: { alive: boolean; canUpgrade: boolean }) => void
  } {
    bridge.stop()
    let current = health
    const starts: number[] = []
    const releases = { count: 0 }
    bridge = makeBridge(config(), () => ({
      ...makeNative(),
      startHotkeyListener: () => {
        starts.push(Date.now())
        current = { alive: true, canUpgrade: false }
        return true
      },
      releaseHotkeyLatch: () => {
        releases.count += 1
      },
      hotkeyListenerHealth: () => current,
    }))
    starts.length = 0
    current = health
    return { starts, releases, set: (next) => (current = next) }
  }

  it('restarts a listener that stopped hearing the key, after two failed checks', () => {
    const { starts } = bridgeWith({ alive: false, canUpgrade: false })
    vi.advanceTimersByTime(HOTKEY.livenessMs)
    expect(starts).toHaveLength(0)
    vi.advanceTimersByTime(HOTKEY.livenessMs)
    expect(starts).toHaveLength(1)
  })

  it('recreates a degraded listener once it can be upgraded', () => {
    const { starts } = bridgeWith({ alive: true, canUpgrade: true })
    vi.advanceTimersByTime(HOTKEY.livenessMs)
    expect(starts).toHaveLength(1)
  })

  it('never restarts mid-press', () => {
    const { starts } = bridgeWith({ alive: false, canUpgrade: false })
    physicallyDown.current = true
    press('down')
    vi.advanceTimersByTime(HOTKEY.livenessMs * 3)
    expect(starts).toHaveLength(0)
  })

  it('leaves a healthy listener alone', () => {
    const { starts } = bridgeWith({ alive: true, canUpgrade: false })
    vi.advanceTimersByTime(HOTKEY.livenessMs * 5)
    expect(starts).toHaveLength(0)
  })

  it('clears the native latch when it reconciles a lost release', () => {
    const { releases } = bridgeWith({ alive: true, canUpgrade: false })
    physicallyDown.current = true
    press('down')
    physicallyDown.current = false
    vi.advanceTimersByTime(HOTKEY.physicalPollMs * 2 + 10)
    expect(count('end')).toBe(1)
    expect(releases.count).toBe(1)
  })
})

describe('shortcut chords', () => {
  // fn+Delete, right-⌘+C, an AltGr accent: the hotkey used as a modifier.
  // Each used to start a dictation, and two quick ones latched hands-free.

  it('drops the dictation a fresh press started when another key joins it', () => {
    key('down')
    vi.advanceTimersByTime(60)
    press('chord')
    vi.advanceTimersByTime(40)
    key('up')
    vi.advanceTimersByTime(HOTKEY.tapSettleMs + 10)
    expect(dictation.log).toEqual(['begin', 'cancel'])
    expect(dictation.listening).toBe(false)
  })

  it('never lets two quick chords latch hands-free', () => {
    for (let i = 0; i < 2; i++) {
      key('down')
      vi.advanceTimersByTime(30)
      press('chord')
      vi.advanceTimersByTime(30)
      key('up')
      vi.advanceTimersByTime(60)
    }
    expect(count('latch')).toBe(0)
    expect(dictation.handsFree).toBe(false)
  })

  it('keeps a dictation the user has been talking through', () => {
    key('down')
    vi.advanceTimersByTime(HOTKEY.chordWindowMs + 100)
    press('chord')
    key('up')
    expect(dictation.log).toEqual(['begin', 'end'])
  })

  it('leaves hands-free alone', () => {
    nativeDoubleTap()
    expect(dictation.handsFree).toBe(true)
    vi.advanceTimersByTime(HOTKEY.doubleTapMs + 50)
    // A press while latched stops it; a chord on that press changes nothing.
    key('down')
    press('chord')
    key('up')
    expect(count('cancel')).toBe(0)
  })

  it('ignores a chord with no press in progress', () => {
    press('chord')
    expect(dictation.log).toEqual([])
  })
})
