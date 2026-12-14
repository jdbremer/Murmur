import type { MainIpc, WebContentsLike } from '@murmur/shared'

import { createLogger, type Logger } from '../logging'
import type { AudioController } from '../dictation/orchestrator'

/**
 * Drives the hidden capture renderer over IPC (PLAN §3.1, §5).
 *
 * Two consumers now want the microphone: the dictation orchestrator, which
 * needs it for a few seconds at a time, and the meeting recorder, which needs
 * it for an hour. So the mic is held by **leases** rather than by whoever
 * called `start()` last — the stream stays open while any lease is held, and
 * closes as soon as the last one goes.
 *
 * ### The microphone is open only while something is using it
 *
 * There used to be a warm window: the stream was left open for a minute after
 * an utterance so the next hotkey-down did not pay `getUserMedia`'s cold start
 * (~210 ms on a built-in mic). It bought real latency, and it cost more than
 * it bought.
 *
 * On a Bluetooth headset the open stream is not idle. The link cannot carry
 * high-quality playback and a microphone at once, so for the whole minute the
 * headset stays in a voice profile — measured on AirPods Pro 3, output drops
 * from 48 kHz to 24 kHz and music turns to phone-call quality. And on any
 * device, macOS lights its orange recording indicator for as long as a stream
 * is open, so the window was also a minute of telling the user it was
 * listening after they had stopped.
 *
 * Releasing on button-up makes the indicator mean exactly what it says. The
 * price is paid where it is visible and understood: the first moments of an
 * utterance now come from a cold device, so {@link AUDIO.preRollMs} has less
 * to work with than it used to.
 */

export interface CaptureLease {
  /** Re-open on a different device without disturbing other holders. */
  setDevice(deviceId: string | null): void
  release(): void
}

export class CaptureController implements AudioController {
  readonly #ipc: MainIpc
  readonly #target: () => WebContentsLike | null
  readonly #log: Logger
  #deviceId: string | null = null
  /** Held by anything that needs frames right now. */
  readonly #leases = new Set<symbol>()
  /** True while the dictation path has the mic open, via the legacy calls. */
  #dictating = false
  #generation = 0
  #nextFlush = 0
  #flush: { id: number; complete: () => void; promise: Promise<void> } | null = null

  constructor(options: {
    ipc: MainIpc
    /** The capture window's web contents, or `null` if it is gone. */
    target: () => WebContentsLike | null
    log?: Logger
  }) {
    this.#ipc = options.ipc
    this.#target = options.target
    this.#log = options.log ?? createLogger('audio')
  }

  /** True while any consumer wants frames. */
  get streaming(): boolean {
    return this.#dictating || this.#leases.size > 0
  }

  // -- AudioController: the dictation orchestrator's view -------------------
  //
  // Unchanged in shape on purpose. The orchestrator holds this interface and
  // its tests stub it; teaching it about leases would have meant touching the
  // one part of the app with the least room for error.

  start(deviceId: string | null): void {
    this.#generation++
    this.#flush?.complete()
    this.#deviceId = deviceId
    this.#dictating = true
    this.#send('start', deviceId)
  }

  stop(): void {
    if (!this.#dictating) return
    this.#dictating = false
    this.#generation++
    this.#flush?.complete()
    // A meeting may still be recording, and it outranks this: releasing here
    // would take the microphone out from under an hour-long recording because
    // a three-second dictation finished.
    if (this.#leases.size > 0) return
    // `release`, not `stop`. They are not the same thing at the far end:
    // `stop` only stops *forwarding* frames, leaving the device open and the
    // macOS recording indicator lit. Button-up should turn the microphone off.
    this.#send('release', this.#deviceId)
  }

  /** Flush the final partial worklet frame before draining dictation's audio. */
  finish(): Promise<void> {
    if (this.#flush) return this.#flush.promise
    const target = this.#target()
    if (!this.#dictating || !target) {
      this.stop()
      return Promise.resolve()
    }
    const generation = this.#generation
    const id = ++this.#nextFlush
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    // A dead renderer must not hold the microphone or finalization indefinitely.
    const timer = setTimeout(() => this.flushed(id), 250)
    this.#flush = {
      id,
      promise,
      complete: () => {
        clearTimeout(timer)
        this.#flush = null
        if (generation === this.#generation) this.stop()
        resolve()
      },
    }
    this.#ipc.emit(target, 'audio.command', {
      action: 'flush',
      deviceId: this.#deviceId,
      requestId: id,
    })
    return promise
  }

  flushed(requestId: number): void {
    if (this.#flush?.id === requestId) this.#flush.complete()
  }

  release(): void {
    this.#generation++
    this.#flush?.complete()
    this.#dictating = false
    if (this.#leases.size > 0) {
      this.#log.debug('release ignored — a meeting still holds the mic')
      return
    }
    this.#send('release', this.#deviceId)
  }

  /** Re-open on the new device — called when the mic setting changes. */
  setDevice(deviceId: string | null): void {
    if (deviceId === this.#deviceId) return
    this.#deviceId = deviceId
    this.#log.info('microphone changed; re-opening the stream')
    this.#send('release', null)
    // Re-open at the level the current holders need: sending anything less
    // while a meeting is recording would drop its frames on the floor.
    // Only re-open if something is actually listening. With nothing holding
    // the microphone there is nothing to re-open *for*: the next hotkey-down
    // opens the new device itself.
    if (this.streaming) this.#send('start', deviceId)
  }

  // -- Leases: long-lived consumers ----------------------------------------

  /**
   * Claim the microphone until the returned lease is released.
   *
   * @param owner a label, for logs when a lease outlives what created it
   */
  acquire(owner: string): CaptureLease {
    const key = Symbol(owner)
    this.#leases.add(key)
    this.#log.debug(`mic leased by ${owner} (${this.#leases.size} held)`)
    this.#send('start', this.#deviceId)

    let released = false
    return {
      setDevice: (deviceId) => {
        if (released) return
        this.setDevice(deviceId)
      },
      release: () => {
        if (released) return
        released = true
        this.#leases.delete(key)
        this.#log.debug(`mic lease released by ${owner} (${this.#leases.size} held)`)
        if (this.streaming) return
        this.#send('release', this.#deviceId)
      },
    }
  }

  /**
   * The capture page died. Whatever flush was waiting on it never will be
   * answered; complete it now rather than after its timeout, so the
   * orchestrator finishes with the audio it already has.
   */
  rendererGone(): void {
    this.#flush?.complete()
  }

  /**
   * The capture page was reloaded and knows nothing. Put back the stream the
   * current holders need — a meeting an hour in must not go silent because
   * the page under it was replaced.
   */
  resync(): void {
    if (this.streaming) this.#send('start', this.#deviceId)
  }

  dispose(): void {
    this.#generation++
    this.#flush?.complete()
    this.#leases.clear()
  }

  #send(action: 'start' | 'stop' | 'release', deviceId: string | null): void {
    const target = this.#target()
    if (!target) {
      this.#log.warn(`capture renderer is not available; dropped "${action}"`)
      return
    }
    this.#ipc.emit(target, 'audio.command', { action, deviceId })
  }
}
