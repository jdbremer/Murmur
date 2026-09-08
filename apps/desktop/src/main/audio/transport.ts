import native, { type AudioInputDevice } from '@murmur/native'

/**
 * Whether opening a microphone will spoil what the user is listening to.
 *
 * A Bluetooth headset cannot carry high-quality playback and a microphone at
 * the same time: opening its mic drops the link to a bidirectional voice
 * profile. Measured on AirPods Pro 3, the *output* sample rate halves from
 * 48 kHz to 24 kHz for exactly as long as the input stream is open, and
 * recovers the moment it closes. Music turns to phone-call quality.
 *
 * It is the microphone alone that does this, not any processing choice — the
 * measurement used an input-only CoreAudio stream with no echo cancellation
 * and no output node, and pinning the same test to the built-in microphone
 * left playback untouched at 48 kHz.
 *
 * Only Bluetooth qualifies. A USB headset's microphone is an independent
 * stream, built-in microphones share nothing with the speakers, and a virtual
 * device is not a radio link.
 */
export type InputTransport = AudioInputDevice['transport']

export function degradesPlayback(transport: InputTransport): boolean {
  return transport === 'bluetooth'
}

export interface TransportLookupDeps {
  /** Injected for tests; defaults to the native CoreAudio query. */
  inputs?: () => AudioInputDevice[]
  /**
   * The label the capture renderer reported for a device id, when it knows one.
   *
   * Chromium's device ids are salted per origin and have no relationship to a
   * CoreAudio UID, so an explicitly chosen microphone can only be matched back
   * by the name the user sees. `null` — the common case, meaning "system
   * default" — needs no matching at all and is answered exactly.
   */
  labelOf?: (deviceId: string) => string | null
}

/**
 * Resolve a capture device id to its transport.
 *
 * Returns `unknown` when the device cannot be identified, and every caller
 * treats `unknown` as "change nothing": a wrong guess here either releases a
 * microphone that was fine to hold, costing latency, or holds one that is
 * spoiling someone's music.
 */
export function createTransportLookup(
  deps: TransportLookupDeps = {},
): (deviceId: string | null) => InputTransport {
  const inputs = deps.inputs ?? (() => native.audioInputs())

  return (deviceId) => {
    let devices: AudioInputDevice[]
    try {
      devices = inputs()
    } catch {
      return 'unknown'
    }

    if (deviceId === null || deviceId === 'default' || deviceId === '') {
      return devices.find((device) => device.isDefault)?.transport ?? 'unknown'
    }

    const label = deps.labelOf?.(deviceId)
    if (!label) return 'unknown'
    return devices.find((device) => device.name === label)?.transport ?? 'unknown'
  }
}
