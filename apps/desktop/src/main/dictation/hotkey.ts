import type { HotkeyConfig, HotkeyEvent, MurmurNative } from '@murmur/shared'

import { HOTKEY } from '../config'
import { createLogger, type Logger } from '../logging'

/**
 * Turns raw hotkey edges from the native event tap into dictation intents
 * (PLAN §2.1, §4).
 *
 * The native module reports `down`, `up` and `doubleTap`; this class decides
 * what each means given the user's activation mode and what the dictation is
 * doing right now. It is where the gesture rules live, so they can be tested
 * without an event tap. With **hold** activation (the default):
 *
 *  | state                  | gesture                     | result                              |
 *  |------------------------|-----------------------------|-------------------------------------|
 *  | idle                   | hold                        | push-to-talk: down begins, up ends  |
 *  | idle                   | tap                         | the session stays open for          |
 *  |                        |                             | {@link HOTKEY.tapSettleMs}, then    |
 *  |                        |                             | ends quietly                        |
 *  | idle                   | double-tap                  | latch hands-free                    |
 *  | tap still settling     | a press that is not a       | joins the open session as a hold    |
 *  |                        | double-tap                  |                                     |
 *  | hands-free             | any press (tap or hold)     | stop and insert, on the down edge   |
 *  | hands-free             | double-tap                  | stop and insert once; the 2nd tap   |
 *  |                        |                             | does nothing                        |
 *
 * Esc (escape.ts) discards in any listening state.
 *
 * With **toggle** activation every press flips listening on or off, and a
 * double-tap reads as a single "on".
 *
 * Two rules carry most of the weight:
 *
 *  - **A tap does not end its session straight away.** It used to: the first
 *    tap of a double-tap ran a whole begin → finish, and the second tap then
 *    raced that finish. Landing while the audio was still flushing, it latched
 *    a session that was already being torn down; landing a little later, it was
 *    ignored while the first tap's breath was transcribed and typed. Holding
 *    the tap's session open until the second press can no longer arrive means
 *    a double-tap latches the very session the first tap opened.
 *  - **A press that decides something absorbs the presses right behind it.**
 *    Within {@link HOTKEY.doubleTapMs} of a press that latched, stopped or
 *    toggled, further presses are swallowed — so a double-tap while latched
 *    stops once instead of stopping and then starting a fresh session.
 *
 * Nothing here reads key *content*: the tap is listen-only for the configured
 * hotkey, and no other key event is seen, logged or buffered (PLAN §10.5).
 */

export interface HotkeyIntents {
  /** Start a push-to-talk (or toggle-on) utterance. */
  begin(): void
  /**
   * Finish the current utterance (push-to-talk up, or toggle-off).
   *
   * `fromTap` means the press was a lone tap that could have opened a
   * double-tap, so an empty result is expected rather than worth reporting.
   */
  end(options?: { fromTap?: boolean }): void
  /** Latch hands-free: from idle, or by promoting the utterance in progress. */
  startHandsFree(): void
  /** Leave hands-free, finalising and inserting what has been said. */
  stopHandsFree(): void
  /**
   * Is hands-free latched? Asked rather than tracked: a session can also be
   * latched from the pill's Dictate button and ended by Esc, the length cap or
   * an error, none of which pass through this bridge.
   */
  isHandsFree(): boolean
  /** Is an utterance currently listening? Toggle activation asks, for the same reason. */
  isListening(): boolean
  /**
   * Drop the utterance a press just started, without inserting anything: the
   * press turned out to be a shortcut chord (fn+Delete), not dictation.
   */
  cancelChord?(): void
}

export interface HotkeyBridgeOptions {
  native: () => MurmurNative
  intents: HotkeyIntents
  log?: Logger
  now?: () => number
}

export class HotkeyBridge {
  readonly #native: () => MurmurNative
  readonly #intents: HotkeyIntents
  readonly #log: Logger
  readonly #now: () => number

  #config: HotkeyConfig | null = null
  #running = false
  /** When the press in progress went down; `null` between presses. */
  #pressAt: number | null = null
  /** Whether that press is a push-to-talk hold its `up` should end. */
  #holding = false
  /** The previous press's down, for the fallback double-tap rule. */
  #lastDownAt: number | null = null
  /** Whether the previous press ended as a quick tap (for tap-then-tap). */
  #lastPressWasTap = false
  /**
   * When the last press that latched, stopped or toggled went down. Presses
   * inside {@link HOTKEY.doubleTapMs} of it belong to the same gesture.
   */
  #decidedAt: number | null = null
  /** A released tap whose session is held open in case a second tap follows. */
  #settlingTap: NodeJS.Timeout | null = null
  /**
   * While a *physical* hold is live, polls the HID system for the key's true
   * state. Event delivery can lose the up edge — the OS disables a slow tap,
   * another app's active tap swallows the event — and a lost up used to mean
   * the dictation never stopped. Never armed for synthetic edges: the HID
   * system rightly says "not held" for a key nobody pressed.
   */
  #watchdog: NodeJS.Timeout | null = null
  /**
   * Pending re-attempt after the OS refused to install the tap/hook. Booting
   * before Input Monitoring is granted must leave a key that comes alive when
   * the grant lands, not one that is dead until the next relaunch.
   */
  #startRetry: NodeJS.Timeout | null = null
  /** Log the refusal once per outage, not once per retry. */
  #startRetryLogged = false
  /**
   * Polls the listener's health while it runs. A key that went dead — Input
   * Monitoring revoked and granted again, a hook thread that died — used to
   * stay dead while the Hub said everything was granted.
   */
  #liveness: NodeJS.Timeout | null = null

  constructor(options: HotkeyBridgeOptions) {
    this.#native = options.native
    this.#intents = options.intents
    this.#log = options.log ?? createLogger('hotkey')
    this.#now = options.now ?? (() => Date.now())
  }

  get running(): boolean {
    return this.#running
  }

  /** Start (or restart) the listener with `config`. Safe to call repeatedly. Never throws. */
  start(config: HotkeyConfig): void {
    this.stop()
    this.#config = config

    const native = this.#native()
    if (!native.available) {
      this.#log.warn('native module unavailable — the global hotkey will not work')
      return
    }

    // Incomplete custom bindings would throw from the native addon — refuse here
    // so bootstrap never dies with UnhandledPromiseRejection.
    if (config.key === 'custom' && (config.customKeyCode === null || config.customKeyCode < 0)) {
      this.#running = false
      this.#log.warn('custom hotkey has no customKeyCode — listener not started')
      return
    }

    try {
      // Native returns `false` when the OS hook/tap could not be installed
      // (e.g. missing Input Monitoring on macOS, or WH_KEYBOARD_LL failure on Windows).
      const started = native.startHotkeyListener(config, (event) => this.handle(event))
      if (started === false) {
        this.#running = false
        if (!this.#startRetryLogged) {
          this.#startRetryLogged = true
          this.#log.warn(
            `native hotkey listener failed to start for ${describeKey(config)} — ` +
              `retrying every ${HOTKEY.startRetryMs} ms until the OS accepts it`,
          )
        }
        this.#scheduleStartRetry(config)
        return
      }
      this.#running = true
      if (this.#startRetryLogged) this.#log.info('hotkey listener recovered')
      this.#startRetryLogged = false
      this.#log.info(`listening for ${describeKey(config)}`)
      this.#armLiveness(config)
    } catch (error) {
      this.#running = false
      this.#log.warn('native hotkey listener threw:', error)
      this.#scheduleStartRetry(config)
    }
  }

  #scheduleStartRetry(config: HotkeyConfig): void {
    if (this.#startRetry !== null) return
    this.#startRetry = setTimeout(() => {
      this.#startRetry = null
      // Settings may have moved on while we waited; the newest config wins.
      if (this.#config === config) this.start(config)
    }, HOTKEY.startRetryMs)
    this.#startRetry.unref?.()
  }

  stop(): void {
    if (this.#running) {
      try {
        this.#native().stopHotkeyListener()
      } catch (error) {
        this.#log.warn('stopping the hotkey listener failed:', error)
      }
    }
    this.#running = false
    if (this.#startRetry !== null) {
      clearTimeout(this.#startRetry)
      this.#startRetry = null
    }
    if (this.#liveness !== null) clearInterval(this.#liveness)
    this.#liveness = null
    this.#stopWatchdog()
    this.#cancelSettlingTap()
    this.#pressAt = null
    this.#holding = false
    this.#lastDownAt = null
    this.#lastPressWasTap = false
    this.#decidedAt = null
  }

  /**
   * Clear a stuck press, in the native layer *and* here.
   *
   * The orchestrator calls this after a cancel or a failure. Clearing only the
   * native side leaves this bridge believing a hold is still in progress:
   * `#pressAt` stays set, and the guard in `handle('down')` then swallows the
   * user's next press as auto-repeat. The watchdog recovers a real hold after
   * two misses, but it is never armed for synthetic edges — so in the dev and
   * agent paths the hotkey would simply stop responding.
   */
  releaseLatch(): void {
    try {
      this.#native().releaseHotkeyLatch()
    } catch (error) {
      this.#log.warn('releasing the hotkey latch failed:', error)
    }
    this.#stopWatchdog()
    // A cancelled session has nothing left for a settling tap to end.
    this.#cancelSettlingTap()
    this.#pressAt = null
    this.#holding = false
  }

  /** Rebind without losing the current state (settings change). */
  rebind(config: HotkeyConfig): void {
    if (this.#config && sameConfig(this.#config, config)) return
    this.#log.info('rebinding the hotkey')
    this.start(config)
  }

  /**
   * Handle one edge. Public so `debug.simulateHotkey` can drive the real
   * pipeline on a machine with no event tap.
   */
  handle(event: HotkeyEvent): void {
    const activation = this.#config?.activation ?? 'hold'
    const now = this.#now()

    if (event.type === 'up') {
      if (activation === 'toggle') return
      this.#release(now)
      return
    }

    if (event.type === 'chord') {
      this.#chord(now)
      return
    }

    if (activation === 'toggle') this.#togglePress(now)
    else this.#holdPress(event, now)
  }

  /** A press (`down` or `doubleTap`) under hold activation. */
  #holdPress(event: HotkeyEvent, now: number): void {
    // A repeated down while already held is auto-repeat or delivery noise,
    // never a new press — counting it as one is how a single long hold
    // used to read as a double-tap.
    if (event.type === 'down' && this.#pressAt !== null) return
    // The native layer only classifies double-taps while the setting is on; a
    // stray one from a listener started under the old config means nothing.
    const doubleTapEnabled = this.#config?.doubleTapHandsFree !== false
    if (event.type === 'doubleTap' && !doubleTapEnabled) return

    const previousDownAt = this.#lastDownAt
    const previousWasTap = this.#lastPressWasTap
    this.#lastDownAt = now
    this.#lastPressWasTap = false
    this.#holding = false
    // A synthetic `doubleTap` (the Developer card, the agent CLI) is a whole
    // gesture: nothing sends an up after it, and tracking it as a live press
    // would swallow every simulated down that follows as auto-repeat.
    if (!(event.type === 'doubleTap' && event.synthetic === true)) {
      this.#pressAt = now
      if (event.synthetic !== true) this.#armWatchdog()
    }

    // The tail of a gesture already acted on: a double-tap that stopped
    // hands-free, or a third tap after one that latched it.
    if (this.#decidedAt !== null && now - this.#decidedAt <= HOTKEY.doubleTapMs) return

    // Hands-free: any press, tap or hold, stops and inserts. On the down edge,
    // so a slow tap cannot fall between "tap" and "hold" and do nothing.
    if (this.#intents.isHandsFree()) {
      this.#cancelSettlingTap()
      this.#decidedAt = now
      this.#intents.stopHandsFree()
      return
    }

    // The native module classifies double-taps itself (it has the precise
    // timestamps); the same tap-then-tap rule is applied here for builds whose
    // tap reports only down/up. The previous press must have *ended*, quickly
    // — a long dictation hold followed by a fast new press is two intents.
    const isDoubleTap =
      doubleTapEnabled &&
      (event.type === 'doubleTap' ||
        (previousWasTap && previousDownAt !== null && now - previousDownAt <= HOTKEY.doubleTapMs))
    if (isDoubleTap) {
      // The first tap's session is still open, so this promotes it in place.
      this.#cancelSettlingTap()
      this.#decidedAt = now
      this.#intents.startHandsFree()
      return
    }

    this.#holding = true
    // Pressed again after a tap, too late for a double-tap: the tap's session
    // is still listening, so this press carries on with it as a hold rather
    // than being refused as a begin() while busy.
    if (this.#settlingTap !== null) {
      this.#cancelSettlingTap()
      return
    }
    this.#intents.begin()
  }

  /**
   * Another key went down while the hotkey was held. Under hold activation a
   * fresh press that turns out to be a shortcut drops the session it began;
   * either way the press can no longer be a tap, so two quick fn+Delete
   * presses never latch hands-free.
   */
  #chord(now: number): void {
    const pressAt = this.#pressAt
    if (pressAt === null) return
    this.#lastPressWasTap = false
    // Only a press that began the session owns it. A press that latched,
    // stopped or continued a settling tap is left alone, as is one the user
    // has been talking through for a while.
    if (!this.#holding || now - pressAt > HOTKEY.chordWindowMs) return
    if (this.#config?.activation === 'toggle') return
    this.#holding = false
    // The up that follows must not read as a quick tap that opens a double-tap.
    this.#pressAt = pressAt - HOTKEY.tapMaxMs - 1
    this.#log.info('hotkey used in a shortcut — dropping the dictation it started')
    this.#intents.cancelChord?.()
  }

  /** An `up` under hold activation. */
  #release(now: number): void {
    this.#stopWatchdog()
    const pressAt = this.#pressAt
    // No press on record: a doubled up, or one released by `releaseLatch()`.
    if (pressAt === null) return
    this.#pressAt = null

    const heldMs = now - pressAt
    const wasTap = heldMs <= HOTKEY.tapMaxMs
    this.#lastPressWasTap = wasTap

    // A press that latched, stopped or was absorbed has nothing to end.
    if (!this.#holding) return
    this.#holding = false

    if (wasTap && this.#config?.doubleTapHandsFree !== false) {
      // Possibly the first half of a double-tap. Keep listening until a second
      // tap can no longer arrive; only then is this a lone tap. The audio is
      // still transcribed — a short press can hold a real word — but an empty
      // one closes quietly rather than flashing "Didn't catch that".
      this.#settlingTap = setTimeout(() => {
        this.#settlingTap = null
        this.#intents.end({ fromTap: true })
      }, HOTKEY.tapSettleMs)
      this.#settlingTap.unref?.()
      return
    }

    if (heldMs < HOTKEY.minHoldMs) {
      // Too short to be a deliberate hold. End the utterance anyway — the
      // orchestrator's min-duration guard turns it into "no speech", which
      // is a clearer outcome than silently swallowing the key.
      this.#log.debug(`tap shorter than ${HOTKEY.minHoldMs} ms`)
    }
    this.#intents.end()
  }

  /**
   * A press under toggle activation: on if idle, off if listening. Ups are
   * ignored. A double-tap is two presses inside the absorb window, so it reads
   * as a single "on" — the second press must not switch straight back off.
   */
  #togglePress(now: number): void {
    if (this.#decidedAt !== null && now - this.#decidedAt <= HOTKEY.doubleTapMs) return
    this.#decidedAt = now
    if (this.#intents.isHandsFree()) this.#intents.stopHandsFree()
    else if (this.#intents.isListening()) this.#intents.end()
    else this.#intents.begin()
  }

  #cancelSettlingTap(): void {
    if (this.#settlingTap !== null) clearTimeout(this.#settlingTap)
    this.#settlingTap = null
  }

  #armWatchdog(): void {
    this.#stopWatchdog()
    const native = this.#native()
    if (!native.available) return

    // Trust probe. The tap just delivered a physical down, so the HID system
    // must agree the key is held *right now*. If it says "not held" at this
    // instant, the answer is not coming from the window server — it is the
    // stub behind a stale native binary that predates hotkeyPhysicallyDown —
    // and a watchdog fed by that stub would end every real hold 250 ms in.
    // Disable reconciliation rather than become the bug it exists to fix.
    if (!native.hotkeyPhysicallyDown()) {
      this.#log.warn(
        'HID state disagrees immediately after a physical down — stale native build? ' +
          'Release reconciliation is disabled; run `npm run native:build`.',
      )
      return
    }

    let misses = 0
    this.#watchdog = setInterval(() => {
      if (this.#pressAt === null) {
        this.#stopWatchdog()
        return
      }
      if (native.hotkeyPhysicallyDown()) {
        misses = 0
        return
      }
      // Two consecutive misses before reconciling: one read can race the
      // window server's own flag update on the release edge.
      misses += 1
      if (misses < 2) return
      this.#log.warn('hotkey release was lost in delivery; reconciling from HID state')
      this.#stopWatchdog()
      // The native layer never saw the up either and still thinks the key is
      // held; without this, the user's next real press is swallowed there as
      // auto-repeat.
      try {
        native.releaseHotkeyLatch()
      } catch (error) {
        this.#log.warn('releasing the native latch failed:', error)
      }
      this.handle({ type: 'up', timestamp: this.#now(), synthetic: true })
    }, HOTKEY.physicalPollMs)
    this.#watchdog.unref?.()
  }

  #armLiveness(config: HotkeyConfig): void {
    const native = this.#native()
    if (!native.hotkeyListenerHealth) return
    let misses = 0
    this.#liveness = setInterval(() => {
      // Never mid-press: restarting the listener drops the hold in progress.
      if (!this.#running || this.#pressAt !== null) return
      let health: { alive: boolean; canUpgrade: boolean }
      try {
        health = native.hotkeyListenerHealth!()
      } catch {
        return
      }
      if (health.canUpgrade) {
        this.#log.info('Accessibility is now granted; recreating the hotkey listener')
        this.start(config)
        return
      }
      if (health.alive) {
        misses = 0
        return
      }
      // Two in a row: the native side re-enables a tap the OS disabled every
      // five seconds, and a check can land just before it does.
      misses += 1
      if (misses < 2) return
      this.#log.warn('the hotkey listener stopped hearing the key; restarting it')
      this.start(config)
    }, HOTKEY.livenessMs)
    this.#liveness.unref?.()
  }

  #stopWatchdog(): void {
    if (this.#watchdog !== null) clearInterval(this.#watchdog)
    this.#watchdog = null
  }
}

function sameConfig(a: HotkeyConfig, b: HotkeyConfig): boolean {
  return (
    a.key === b.key &&
    a.customKeyCode === b.customKeyCode &&
    a.activation === b.activation &&
    a.doubleTapHandsFree === b.doubleTapHandsFree
  )
}

function describeKey(config: HotkeyConfig): string {
  switch (config.key) {
    case 'fn':
      return 'fn (hold)'
    case 'rightCmd':
      return 'right ⌘'
    case 'rightOpt':
      return 'right ⌥'
    case 'rightCtrl':
      return 'Right Ctrl'
    case 'ctrlSpace':
      return 'Ctrl+Space'
    case 'altSpace':
      return 'Alt+Space'
    case 'capsLock':
      return 'Caps Lock'
    case 'custom':
      return `key code ${config.customKeyCode ?? '?'}`
  }
}
