import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AudioCaptureStatus } from '@murmur/shared'

import { MicrophoneCapture } from '../../src/renderer/audio/capture'

/**
 * The capture renderer's mic state machine, against stubbed Web Audio.
 *
 * What matters here is lifetimes: the graph (context + worklet) is built once
 * and kept, the mic track is opened per dictation and stopped at release, and
 * a missing device falls back to the default rather than failing every
 * dictation until someone finds the setting.
 */

class FakeTrack {
  stopped = false
  readonly listeners = new Map<string, () => void>()
  constructor(readonly deviceId: string) {}
  stop(): void {
    this.stopped = true
  }
  getSettings(): { deviceId: string } {
    return { deviceId: this.deviceId }
  }
  addEventListener(type: string, listener: () => void): void {
    this.listeners.set(type, listener)
  }
}

class FakeStream {
  readonly track: FakeTrack
  constructor(deviceId: string) {
    this.track = new FakeTrack(deviceId)
  }
  getTracks(): FakeTrack[] {
    return [this.track]
  }
  getAudioTracks(): FakeTrack[] {
    return [this.track]
  }
}

const posted: { type: string; value?: boolean }[] = []
let contexts: FakeContext[] = []
let modulesLoaded = 0

class FakeNode {
  connect<T>(target: T): T {
    return target
  }
  disconnect(): void {}
}

class FakeContext {
  state: 'running' | 'suspended' | 'closed' = 'running'
  sampleRate = 16_000
  destination = new FakeNode()
  audioWorklet = {
    addModule: async (): Promise<void> => {
      modulesLoaded += 1
    },
  }
  constructor() {
    contexts.push(this)
  }
  createMediaStreamSource(): FakeNode {
    return new FakeNode()
  }
  createGain(): FakeNode & { gain: { value: number } } {
    return Object.assign(new FakeNode(), { gain: { value: 1 } })
  }
  async resume(): Promise<void> {
    this.state = 'running'
  }
  async suspend(): Promise<void> {
    this.state = 'suspended'
  }
  async close(): Promise<void> {
    this.state = 'closed'
  }
}

class FakeWorkletNode extends FakeNode {
  port = {
    onmessage: null as ((event: MessageEvent) => void) | null,
    postMessage: (message: { type: string; value?: boolean }): void => {
      posted.push(message)
    },
  }
}

const available = new Set(['default', 'usb-mic'])
const opened: FakeStream[] = []
const getUserMedia = vi.fn(async (constraints: { audio: { deviceId?: { exact: string } } }) => {
  const wanted = constraints.audio.deviceId?.exact ?? 'default'
  if (!available.has(wanted)) {
    throw Object.assign(new Error('gone'), { name: 'OverconstrainedError' })
  }
  const stream = new FakeStream(wanted)
  opened.push(stream)
  return stream
})

let statuses: AudioCaptureStatus[]
let capture: MicrophoneCapture

beforeEach(() => {
  posted.length = 0
  opened.length = 0
  contexts = []
  modulesLoaded = 0
  available.clear()
  available.add('default').add('usb-mic')
  getUserMedia.mockClear()
  vi.stubGlobal('AudioContext', FakeContext)
  vi.stubGlobal('AudioWorkletNode', FakeWorkletNode)
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  statuses = []
  capture = new MicrophoneCapture({
    onFrame: () => {},
    onStatus: (status) => statuses.push(status),
    onMeter: () => {},
    onDevices: () => {},
  })
})

afterEach(() => {
  capture.dispose()
  vi.unstubAllGlobals()
})

describe('MicrophoneCapture', () => {
  it('keeps the graph across dictations and opens only a new track', async () => {
    await capture.apply({ action: 'start', deviceId: null })
    await capture.apply({ action: 'release', deviceId: null })
    await capture.apply({ action: 'start', deviceId: null })

    expect(contexts).toHaveLength(1)
    expect(modulesLoaded).toBe(1)
    expect(opened).toHaveLength(2)
    // The first dictation's mic really is off.
    expect(opened[0]!.track.stopped).toBe(true)
    expect(opened[1]!.track.stopped).toBe(false)
  })

  it('never sends the worklet `stop` on release — that ends it for good', async () => {
    await capture.apply({ action: 'start', deviceId: null })
    await capture.apply({ action: 'release', deviceId: null })

    expect(posted.map((message) => message.type)).not.toContain('stop')
    expect(posted.at(-1)).toEqual({ type: 'streaming', value: false })
    expect(contexts[0]!.state).toBe('suspended')
  })

  it('falls back to the default mic when the chosen one is gone', async () => {
    await capture.apply({ action: 'start', deviceId: 'airpods' })

    expect(opened.map((stream) => stream.track.deviceId)).toEqual(['default'])
    expect(statuses.at(-1)).toMatchObject({ status: 'ready', fallbackFrom: 'airpods' })
  })

  it('does not paper over a refused permission', async () => {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('no'), { name: 'NotAllowedError' }))
    await capture.apply({ action: 'start', deviceId: 'usb-mic' })

    expect(statuses.at(-1)?.status).toBe('error')
    expect(getUserMedia).toHaveBeenCalledTimes(1)
  })

  it('opens a new track when the device changes, keeping the graph', async () => {
    await capture.apply({ action: 'start', deviceId: null })
    await capture.apply({ action: 'start', deviceId: 'usb-mic' })

    expect(opened.map((stream) => stream.track.deviceId)).toEqual(['default', 'usb-mic'])
    expect(opened[0]!.track.stopped).toBe(true)
    expect(contexts).toHaveLength(1)
  })

  it('reports an unplugged mic and opens it again on the next start', async () => {
    await capture.apply({ action: 'start', deviceId: null })
    opened[0]!.track.listeners.get('ended')?.()
    expect(statuses.at(-1)).toMatchObject({ status: 'error' })

    await capture.apply({ action: 'start', deviceId: null })
    expect(opened).toHaveLength(2)
    expect(statuses.at(-1)?.status).toBe('ready')
  })
})
