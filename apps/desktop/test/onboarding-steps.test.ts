import { describe, expect, it } from 'vitest'

import type { HardwareReport, ModelEntry } from '@murmur/shared'

import {
  buildSteps,
  isLastStep,
  isSkippable,
  nextStep,
  previousStep,
  progressLabel,
  starterOptions,
} from '../src/renderer/hub/onboarding/steps'

/** A minimal catalog entry; only the fields the starter logic reads. */
function entry(id: string, kind: 'stt' | 'polish', sizeBytes: number): ModelEntry {
  return {
    id,
    kind,
    engine: kind === 'stt' ? 'whisper-cpp' : 'llama-cpp',
    displayName: id,
    org: 'Test',
    origin: 'US',
    license: 'MIT',
    sizeBytes,
    ramTierGb: 8,
    languages: ['en'],
    quant: null,
    files: [],
    recommended: false,
    notes: null,
  } as unknown as ModelEntry
}

const CATALOG: ModelEntry[] = [
  entry('parakeet-ultra-int8', 'stt', 959_000_000),
  entry('whisper-small-en', 'stt', 487_000_000),
  entry('whisper-tiny-en', 'stt', 77_000_000),
  entry('gemma-4-e2b-it-qat-q4_0', 'polish', 3_350_000_000),
  entry('granite-3.3-2b-instruct-q4_k_m', 'polish', 1_545_000_000),
]

function hardware(fits: Record<string, 'runsWell' | 'tight' | 'notRecommended'>): HardwareReport {
  return { fits } as unknown as HardwareReport
}

describe('buildSteps', () => {
  it('adds the macOS dictation-conflict screen only for mac + fn', () => {
    expect(buildSteps({ platform: 'mac', hotkeyKey: 'fn' })).toContain('dictationConflict')
    expect(buildSteps({ platform: 'mac', hotkeyKey: 'rightCmd' })).not.toContain(
      'dictationConflict',
    )
    expect(buildSteps({ platform: 'linux', hotkeyKey: 'fn' })).not.toContain('dictationConflict')
  })

  it('always starts at welcome and ends at done', () => {
    const steps = buildSteps({ platform: 'mac', hotkeyKey: 'fn' })
    expect(steps[0]).toBe('welcome')
    expect(steps[steps.length - 1]).toBe('done')
  })
})

describe('navigation', () => {
  const steps = buildSteps({ platform: 'mac', hotkeyKey: 'fn' })

  it('walks forward and back without ever leaving the list', () => {
    expect(nextStep(steps, 'welcome')).toBe('microphone')
    expect(previousStep(steps, 'microphone')).toBe('welcome')
    expect(previousStep(steps, 'welcome')).toBe('welcome')
    expect(nextStep(steps, 'done')).toBe('done')
  })

  it('labels progress as counted by humans, and names the step', () => {
    // The count alone made every screen's header look identical; the name is
    // what tells you at a glance which of the three permissions you are on.
    expect(progressLabel(steps, 'welcome')).toBe(`Step 1 of ${steps.length} · Welcome`)
    expect(progressLabel(steps, 'inputMonitoring')).toContain('Input Monitoring')
    expect(isLastStep(steps, 'done')).toBe(true)
  })

  it('lets permissions and models be skipped, but not welcome or done', () => {
    expect(isSkippable('microphone')).toBe(true)
    expect(isSkippable('models')).toBe(true)
    expect(isSkippable('welcome')).toBe(false)
    expect(isSkippable('done')).toBe(false)
  })
})

describe('starterOptions', () => {
  it('offers the recommended pair when the hardware advisor approves it', () => {
    const options = starterOptions(hardware({}), CATALOG)
    expect(options[0]?.sttId).toBe('parakeet-ultra-int8')
    expect(options[0]?.polishId).toBe('gemma-4-e2b-it-qat-q4_0')
    expect(options[1]?.sttId).toBe('whisper-small-en')
  })

  it('steps the recommendation down when the advisor says the big pair is tight', () => {
    const options = starterOptions(hardware({ 'gemma-4-e2b-it-qat-q4_0': 'tight' }), CATALOG)
    expect(options[0]?.sttId).toBe('whisper-small-en')
    // The smaller option becomes the minimal pair, with polishing off.
    expect(options[1]?.sttId).toBe('whisper-tiny-en')
    expect(options[1]?.polishId).toBeNull()
  })

  it('falls back to the smallest model of a kind when a pinned id is missing', () => {
    const noUltra = CATALOG.filter((candidate) => candidate.id !== 'parakeet-ultra-int8')
    const options = starterOptions(hardware({}), noUltra)
    // The exact id is gone; something of the right kind is still offered.
    expect(options[0]?.sttId).toBe('whisper-tiny-en')
  })

  it('never falls back to a retired model, however small', () => {
    const retired = {
      ...entry('moonshine-tiny-onnx', 'stt', 30_000_000),
      supersededBy: 'whisper-tiny-en',
    }
    const noUltra = CATALOG.filter((candidate) => candidate.id !== 'parakeet-ultra-int8')
    const options = starterOptions(hardware({}), [retired, ...noUltra])
    expect(options[0]?.sttId).toBe('whisper-tiny-en')
  })

  it('offers nothing rather than throwing on an empty catalog', () => {
    expect(starterOptions(null, [])).toEqual([])
  })
})

describe('buildSteps: prerequisites', () => {
  const allGranted = {
    microphone: 'granted',
    accessibility: 'granted',
    inputMonitoring: 'granted',
  } as const

  it('offers the tutorial only when it could actually work', () => {
    const ready = buildSteps({
      platform: 'mac',
      hotkeyKey: 'fn',
      permissions: allGranted,
      hasSttModel: true,
    })
    expect(ready).toContain('tutorial')
  })

  it('drops the tutorial when a permission it needs was skipped', () => {
    // Each of the three is load-bearing: hearing you, seeing the key, and
    // typing the result. Miss any one and the screen can never react.
    for (const missing of ['microphone', 'accessibility', 'inputMonitoring'] as const) {
      const steps = buildSteps({
        platform: 'mac',
        hotkeyKey: 'fn',
        permissions: { ...allGranted, [missing]: 'denied' },
        hasSttModel: true,
      })
      expect(steps).not.toContain('tutorial')
    }
  })

  it('drops the tutorial when no speech model was chosen', () => {
    const steps = buildSteps({
      platform: 'mac',
      hotkeyKey: 'fn',
      permissions: allGranted,
      hasSttModel: false,
    })
    expect(steps).not.toContain('tutorial')
  })

  it('drops the macOS dictation warning when the key listener cannot run', () => {
    // Nothing to collide with: without Input Monitoring our own fn never fires.
    const steps = buildSteps({
      platform: 'mac',
      hotkeyKey: 'fn',
      permissions: { ...allGranted, inputMonitoring: 'denied' },
      hasSttModel: true,
    })
    expect(steps).not.toContain('dictationConflict')
  })

  it('treats an unavailable permission as satisfied, not as a refusal', () => {
    // Linux and Windows report `unavailable`; punishing a question the OS
    // never asks would strand every non-macOS user on a truncated setup.
    const steps = buildSteps({
      platform: 'mac',
      hotkeyKey: 'fn',
      permissions: {
        microphone: 'unavailable',
        accessibility: 'unavailable',
        inputMonitoring: 'unavailable',
      },
      hasSttModel: true,
    })
    expect(steps).toContain('tutorial')
  })

  it('keeps the full sequence before the first permission check returns', () => {
    // `null` is "not asked yet" — filtering on it would make the sequence
    // flicker while the user is still on the welcome screen.
    const steps = buildSteps({ platform: 'mac', hotkeyKey: 'fn', permissions: null })
    expect(steps).toContain('tutorial')
    expect(steps).toContain('dictationConflict')
  })

  it('always keeps welcome first and done last, however much is filtered', () => {
    const steps = buildSteps({
      platform: 'mac',
      hotkeyKey: 'fn',
      permissions: { microphone: 'denied', accessibility: 'denied', inputMonitoring: 'denied' },
      hasSttModel: false,
    })
    expect(steps[0]).toBe('welcome')
    expect(steps[steps.length - 1]).toBe('done')
  })
})
