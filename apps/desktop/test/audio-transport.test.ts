import { describe, expect, it } from 'vitest'

import { createTransportLookup, degradesPlayback } from '../src/main/audio/transport'

/**
 * Deciding whether a microphone is one that costs the user their audio.
 *
 * The question exists because a Bluetooth headset cannot carry high-quality
 * playback and a microphone at the same time. Measured on AirPods Pro 3,
 * opening the mic halved the *output* rate from 48 kHz to 24 kHz for as long
 * as the stream stayed open — with an input-only stream and no processing, so
 * the microphone alone causes it.
 *
 * Getting it wrong in either direction costs something real, which is why
 * `unknown` exists and why every caller treats it as "change nothing".
 */

const devices = [
  {
    uid: 'BuiltInMicrophoneDevice',
    name: 'MacBook Pro Microphone',
    transport: 'builtIn',
    isDefault: false,
  },
  { uid: 'F4-33-B7:input', name: 'AirPods Pro', transport: 'bluetooth', isDefault: true },
  { uid: 'USB-1', name: 'Podcast Mic', transport: 'usb', isDefault: false },
] as never[]

describe('degradesPlayback', () => {
  it('is true only for Bluetooth', () => {
    expect(degradesPlayback('bluetooth')).toBe(true)
    // A USB headset's microphone is an independent stream; a built-in mic
    // shares nothing with the speakers; a virtual device is not a radio link.
    for (const transport of ['builtIn', 'usb', 'virtual', 'aggregate', 'continuity', 'unknown']) {
      expect(degradesPlayback(transport as never)).toBe(false)
    }
  })
})

describe('createTransportLookup', () => {
  it('answers the system default exactly', () => {
    // The common case, and the one that needs no name matching: the setting is
    // "default", so the device is whatever CoreAudio calls default.
    const lookup = createTransportLookup({ inputs: () => devices })
    expect(lookup(null)).toBe('bluetooth')
    expect(lookup('default')).toBe('bluetooth')
    expect(lookup('')).toBe('bluetooth')
  })

  it('matches an explicitly chosen device by the name the user sees', () => {
    // Chromium's device ids are salted per origin and have no relationship to
    // a CoreAudio UID, so the label is the only bridge back.
    const lookup = createTransportLookup({
      inputs: () => devices,
      labelOf: (id) => (id === 'chromium-id-1' ? 'Podcast Mic' : null),
    })
    expect(lookup('chromium-id-1')).toBe('usb')
  })

  it('reports unknown rather than guessing when a device cannot be matched', () => {
    const lookup = createTransportLookup({ inputs: () => devices })
    expect(lookup('chromium-id-1')).toBe('unknown')
    expect(createTransportLookup({ inputs: () => devices, labelOf: () => 'Gone' })('x')).toBe(
      'unknown',
    )
  })

  it('reports unknown when there is no default device', () => {
    const lookup = createTransportLookup({ inputs: () => [] })
    expect(lookup(null)).toBe('unknown')
  })

  it('survives the native query throwing', () => {
    // On a platform without the binding this is a stub; it should degrade to
    // "change nothing", never take the microphone down with it.
    const lookup = createTransportLookup({
      inputs: () => {
        throw new Error('no binding')
      },
    })
    expect(lookup(null)).toBe('unknown')
  })
})
