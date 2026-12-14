import type { AudioCaptureStatus, AudioCommand, AudioDevice } from '@murmur/shared'

import processorUrl from './capture-processor.js?url'
import { normaliseLevel } from './meter'
import { describeMicError } from './mic-errors'

/**
 * The microphone, as a small state machine (PLAN §3.1, §5).
 *
 * Framework-free on purpose: React owns none of this state, because none of it
 * survives a re-render meaningfully — the graph is a singleton tied to the
 * page's lifetime, and the only thing the component does is forward commands.
 *
 * Four commands, and the distinction between the first two is *entirely* a
 * main-process concern:
 *
 *  - `warm`    — open the stream and stream frames. Main routes them into its
 *                rolling 300 ms pre-roll ring and throws the rest away.
 *  - `start`   — open if needed and stream frames. Main accumulates them.
 *  - `stop`    — stop emitting; the stream, the context and the worklet all
 *                stay alive so the next `start` costs nothing.
 *  - `release` — drop the mic. The graph stays, suspended, so the next
 *                `start` only has to open a track (see `#open`).
 *
 * `warm` therefore *does* stream: the pre-roll ring can only be full at
 * hotkey-down if frames were already arriving before it. A `warm` that dropped
 * frames would leave `PreRollBuffer` permanently empty and quietly clip the
 * first syllable of every utterance — the exact bug pre-roll exists to prevent.
 *
 * Every command is funnelled through a promise chain so an overlapping
 * `release` → `warm` (which is what a mic-device change sends) cannot interleave
 * a teardown with a half-finished `getUserMedia`.
 */

/** 100 ms at 16 kHz — matches `AUDIO.frameMs` in the main process. */
const TARGET_SAMPLE_RATE = 16_000
const FRAME_SAMPLES = 1_600

export interface CaptureCallbacks {
  /** One 16 kHz mono Float32 frame, as a transferable `ArrayBuffer`. */
  onFrame(pcm: ArrayBuffer, sampleCount: number): void
  onFlushed?(requestId: number): void
  onStatus(status: AudioCaptureStatus): void
  /** ~30 Hz mic meter, already normalised to the 0..1 the Bar draws. */
  onMeter(level: number, peak: number): void
  /** The microphone list, on demand and on `devicechange`. */
  onDevices(devices: AudioDevice[]): void
}

export class MicrophoneCapture {
  readonly #callbacks: CaptureCallbacks

  /** Context, worklet and sink: built once, kept across dictations. */
  #graph: Graph | null = null
  /** The mic itself: opened per dictation, stopped at `release`. */
  #stream: MediaStream | null = null
  #source: MediaStreamAudioSourceNode | null = null

  /** Device the *open* graph is using, so a change can be detected. */
  #openDeviceId: string | null = null
  #streaming = false
  #disposed = false

  /** Serialises commands; see the class comment. */
  #queue: Promise<void> = Promise.resolve()

  constructor(callbacks: CaptureCallbacks) {
    this.#callbacks = callbacks
  }

  /** Queue one command from main. Never rejects — failures become a status. */
  apply(command: AudioCommand): Promise<void> {
    this.#queue = this.#queue.then(() => this.#run(command)).catch(() => undefined)
    return this.#queue
  }

  /**
   * Enumerate the microphones and report them (PLAN §2.2.5).
   *
   * This renderer is the one place labels are available: `enumerateDevices`
   * only exposes them to a context that holds (or has held) mic permission,
   * which is this page and no other window. Labels stay empty before the first
   * grant — the pickers substitute a position-based name rather than a UUID.
   */
  async refreshDevices(): Promise<void> {
    if (this.#disposed) return
    if (!navigator.mediaDevices?.enumerateDevices) {
      this.#callbacks.onDevices([])
      return
    }
    try {
      const all = await navigator.mediaDevices.enumerateDevices()
      const devices = all
        .filter((device) => device.kind === 'audioinput')
        .map((device, index) => ({
          deviceId: device.deviceId || `input-${index}`,
          label: device.label,
          isDefault: device.deviceId === 'default',
        }))
      this.#callbacks.onDevices(devices)
    } catch {
      this.#callbacks.onDevices([])
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#teardown()
  }

  async #run(command: AudioCommand): Promise<void> {
    if (this.#disposed) return

    switch (command.action) {
      case 'flush':
        if (command.requestId === undefined) return
        if (this.#graph && this.#stream)
          this.#graph.worklet.port.postMessage({ type: 'flush', requestId: command.requestId })
        else this.#callbacks.onFlushed?.(command.requestId)
        return
      case 'warm':
      case 'start':
        await this.#open(command.deviceId)
        this.#setStreaming(true)
        return
      case 'stop':
        this.#setStreaming(false)
        return
      case 'release':
        this.#detachStream()
        this.#callbacks.onStatus({ status: 'idle' })
        return
    }
  }

  /**
   * Make sure a stream from `deviceId` is feeding the worklet.
   *
   * The graph (context, worklet, sink) and the stream (the mic track and its
   * source node) have different lifetimes. The graph is built once and kept:
   * `addModule` and a new AudioContext were most of the 426 ms p50 between
   * key-down and the first frame. The stream is opened per dictation and
   * stopped at `release`, because holding the mic open between dictations
   * keeps the orange dot lit and AirPods in their call profile.
   */
  async #open(deviceId: string | null): Promise<void> {
    // A different device than the one already running means a new stream —
    // there is no way to retarget a live MediaStream.
    if (this.#stream && this.#openDeviceId !== deviceId) this.#detachStream()

    try {
      const graph = await this.#ensureGraph()
      if (!graph || this.#disposed) return
      // Chromium suspends the context when every window is hidden, and
      // `release` suspends it on purpose; the capture window is always hidden.
      if (graph.context.state === 'suspended') await graph.context.resume()
      if (this.#stream) return

      const { stream, fellBack } = await openMicrophone(deviceId)

      // A second command may have torn us down while getUserMedia was in
      // flight. Dropping the stream here is what stops an orphaned mic (and a
      // lit recording indicator) outliving a `release`.
      if (this.#disposed || this.#graph !== graph) {
        stopTracks(stream)
        return
      }

      const source = graph.context.createMediaStreamSource(stream)
      source.connect(graph.worklet)

      // Losing the device (unplugged headset, revoked permission) ends the
      // track. Without this the graph stays up and silently produces zeroes.
      const [track] = stream.getAudioTracks()
      track?.addEventListener('ended', () => {
        if (this.#stream !== stream) return
        this.#detachStream()
        this.#callbacks.onStatus({
          status: 'error',
          message: 'The microphone was disconnected.',
        })
      })

      this.#stream = stream
      this.#source = source
      this.#openDeviceId = deviceId

      this.#callbacks.onStatus({
        status: 'ready',
        deviceId: track?.getSettings().deviceId ?? deviceId,
        sampleRate: graph.context.sampleRate,
        ...(fellBack ? { fallbackFrom: deviceId } : {}),
      })
    } catch (error) {
      this.#detachStream()
      this.#callbacks.onStatus({ status: 'error', message: describeMicError(error) })
      throw error
    }
  }

  /** The persistent half of the graph; built on first use. */
  async #ensureGraph(): Promise<Graph | null> {
    if (this.#graph && this.#graph.context.state !== 'closed') return this.#graph
    this.#graph = null

    const context = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE })
    try {
      await context.audioWorklet.addModule(processorUrl)
    } catch (error) {
      void context.close().catch(() => undefined)
      throw error
    }
    if (this.#disposed) {
      void context.close().catch(() => undefined)
      return null
    }

    const worklet = new AudioWorkletNode(context, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: {
        targetSampleRate: TARGET_SAMPLE_RATE,
        frameSamples: FRAME_SAMPLES,
      },
    })

    worklet.port.onmessage = (event: MessageEvent) => {
      const message = event.data as {
        type?: string
        pcm?: ArrayBuffer
        rms?: number
        peak?: number
        requestId?: number
      } | null
      if (message?.type === 'flushed' && message.requestId !== undefined) {
        this.#callbacks.onFlushed?.(message.requestId)
        return
      }
      if (message?.type === 'meter') {
        // A graph with no stream attached meters silence; that is not the mic.
        if (!this.#stream) return
        this.#callbacks.onMeter(normaliseLevel(message.rms ?? 0), normaliseLevel(message.peak ?? 0))
        return
      }
      if (message?.type !== 'frame' || !message.pcm) return
      this.#callbacks.onFrame(message.pcm, message.pcm.byteLength / 4)
    }

    // A worklet is only pulled if it reaches the destination, so the graph
    // ends in a muted gain node rather than nowhere. Silent, but scheduled.
    const sink = context.createGain()
    sink.gain.value = 0
    worklet.connect(sink)
    sink.connect(context.destination)

    this.#graph = { context, worklet, sink }
    this.#streaming = false
    return this.#graph
  }

  #setStreaming(streaming: boolean): void {
    if (this.#streaming === streaming) return
    this.#streaming = streaming
    this.#graph?.worklet.port.postMessage({ type: 'streaming', value: streaming })
  }

  /**
   * Turn the microphone off and keep the graph. Leaving streaming also drops
   * the worklet's half-filled frame, so none of this stream leaks into the
   * next one. (Not `stop`: that ends the worklet for good.)
   */
  #detachStream(): void {
    this.#setStreaming(false)
    try {
      this.#source?.disconnect()
    } catch {
      // Disconnecting an already-torn-down node is not worth reporting.
    }
    if (this.#stream) stopTracks(this.#stream)
    this.#stream = null
    this.#source = null
    this.#openDeviceId = null
    // Suspended rather than closed: a suspended context costs no CPU and
    // resumes in a few milliseconds.
    if (this.#graph && this.#graph.context.state === 'running') {
      void this.#graph.context.suspend().catch(() => undefined)
    }
  }

  #teardown(): void {
    this.#detachStream()
    const graph = this.#graph
    this.#graph = null
    if (!graph) return
    graph.worklet.port.postMessage({ type: 'stop' })
    graph.worklet.port.onmessage = null
    try {
      graph.worklet.disconnect()
      graph.sink.disconnect()
    } catch {
      // As above.
    }
    void graph.context.close().catch(() => undefined)
  }
}

interface Graph {
  context: AudioContext
  worklet: AudioWorkletNode
  sink: GainNode
}

const MIC_CONSTRAINTS = {
  channelCount: 1,
  // Murmur wants the processed signal: these are the same filters a video
  // call uses, and speech models are trained on that kind of audio far more
  // than on a raw capsule feed.
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
} as const

/**
 * Open the chosen microphone, or the system default when it is gone.
 *
 * `deviceId: { exact }` throws when the device is unplugged, and every
 * dictation used to fail until the user found the setting. A missing mic is
 * not a reason to refuse to listen — the default one is almost always what
 * the user would pick. Any other failure (permission, a busy device) is real
 * and is not papered over.
 */
async function openMicrophone(
  deviceId: string | null,
): Promise<{ stream: MediaStream; fellBack: boolean }> {
  if (!deviceId) {
    return {
      stream: await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS, video: false }),
      fellBack: false,
    }
  }
  try {
    return {
      stream: await navigator.mediaDevices.getUserMedia({
        audio: { ...MIC_CONSTRAINTS, deviceId: { exact: deviceId } },
        video: false,
      }),
      fellBack: false,
    }
  } catch (error) {
    if (!isMissingDevice(error)) throw error
    return {
      stream: await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS, video: false }),
      fellBack: true,
    }
  }
}

function isMissingDevice(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name
  return name === 'OverconstrainedError' || name === 'NotFoundError'
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop()
}
