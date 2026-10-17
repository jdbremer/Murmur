import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createDefaultSettings, type ExternalEndpoint, type Settings } from '@murmur/shared'

import { EngineCoordinator } from '../src/main/engines/coordinator'
import type { ModelManager } from '../src/main/models/manager'

/**
 * Which engine fills each slot when the user brings their own endpoint.
 *
 * No model is ever on disk here and no sidecar is ever spawned: the paths
 * under test are the ones that choose and swap the *external* engines, which
 * is all HTTP — answered below by a stubbed `fetch`.
 */

let folder: string

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'murmur-coordinator-'))
  // The transcription engine probes `/v1/models` on load.
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: [{ id: 'phonon-2' }] })))
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(folder, { recursive: true, force: true })
})

function coordinator(): EngineCoordinator {
  return new EngineCoordinator({
    models: { resolve: () => null } as unknown as ModelManager,
    resourcesPath: folder,
    appPath: folder,
    hostDirectory: folder,
    dictionary: () => [],
  })
}

const settings = (patch: Partial<Settings>): Settings => ({ ...createDefaultSettings(), ...patch })

const phonon: ExternalEndpoint = {
  baseUrl: 'http://127.0.0.1:8000',
  apiKey: null,
  model: 'phonon-2',
}

describe('EngineCoordinator — a transcription endpoint', () => {
  it('dictates through it in preference to a local model', async () => {
    const engines = coordinator()
    await engines.apply(
      settings({ sttModelId: 'whisper-large-v3-turbo-q5_0', sttEndpoint: phonon }),
    )

    expect(engines.stt()?.id).toBe('external')
    expect(engines.status().stt).toMatchObject({ state: 'ready', modelId: 'phonon-2' })
    await engines.dispose()
  })

  it('keeps the engine when nothing about the endpoint changed', async () => {
    const engines = coordinator()
    await engines.apply(settings({ sttEndpoint: phonon }))
    const first = engines.stt()
    await engines.apply(settings({ sttEndpoint: { ...phonon } }))

    expect(engines.stt()).toBe(first)
    await engines.dispose()
  })

  it('builds a new engine when the endpoint changes, not only when the slot does', async () => {
    const engines = coordinator()
    await engines.apply(settings({ sttEndpoint: phonon }))
    const first = engines.stt()
    await engines.apply(settings({ sttEndpoint: { ...phonon, baseUrl: 'http://127.0.0.1:8001' } }))

    expect(engines.stt()).not.toBe(first)
    expect(engines.stt()?.id).toBe('external')
    await engines.dispose()
  })

  it('falls back to the local-model path when the endpoint is cleared', async () => {
    const engines = coordinator()
    await engines.apply(settings({ sttEndpoint: phonon }))
    await engines.apply(settings({ sttEndpoint: null }))

    expect(engines.stt()).toBeNull()
    expect(engines.status().stt).toMatchObject({
      state: 'unavailable',
      reason: 'no-model-selected',
    })
    await engines.dispose()
  })
})

describe('EngineCoordinator — a polish endpoint', () => {
  it('builds a new engine when the endpoint changes', async () => {
    // The bug the endpoint key fixes. Comparing engine ids alone kept the first
    // engine, which holds the endpoint it was built with, so an edited URL did
    // nothing until the app restarted.
    const local: ExternalEndpoint = { baseUrl: 'http://127.0.0.1:1234', apiKey: null, model: 'm' }
    const engines = coordinator()
    await engines.apply(settings({ externalEndpoint: local }))
    const first = engines.polish()
    await engines.apply(
      settings({ externalEndpoint: { ...local, baseUrl: 'http://127.0.0.1:1235' } }),
    )

    expect(engines.polish()).not.toBe(first)
    expect(engines.polish()?.id).toBe('external')
    await engines.dispose()
  })
})
