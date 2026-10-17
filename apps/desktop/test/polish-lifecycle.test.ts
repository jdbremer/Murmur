import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LlamaCppPolishEngine } from '../src/main/engines/polish/llama-cpp'
import { phraseReuseArgs } from '../src/main/engines/polish/capabilities'
import { createNullLogger } from '../src/main/logging'
import type { ModelRef } from '../src/main/engines/types'
import type * as Capabilities from '../src/main/engines/polish/capabilities'

const fake = vi.hoisted(() => ({
  starts: 0,
  stops: 0,
  calls: [] as Record<string, unknown>[],
  starting: Promise.resolve(),
  response: null as ((signal: AbortSignal) => Promise<Response>) | null,
}))

vi.mock('../src/main/engines/polish/capabilities', async (original) => ({
  ...(await original<typeof Capabilities>()),
  serverHelp: async () => '',
}))
vi.mock('../src/main/engines/sidecar', () => ({
  resolveSidecarBinary: () => ({ path: '/fake/llama-server', searched: [] }),
  SidecarProcess: class {
    baseUrl = 'http://127.0.0.1:9999'
    token = 'test-token'
    state = 'stopped'
    async start() {
      fake.starts++
      await fake.starting
      this.state = 'running'
    }
    async stop() {
      fake.stops++
      this.state = 'stopped'
    }
    info() {
      return { state: this.state }
    }
  },
}))
vi.mock('../src/main/net/fetch', () => ({
  isLoopbackHost: () => true,
  isPrivateHost: () => false,
  classifyEndpoint: () => 'loopback',
  endpointHost: (baseUrl: string) => baseUrl,
  loopbackFetch: async (_url: unknown, init: { body: string; signal: AbortSignal }) => {
    fake.calls.push(JSON.parse(init.body))
    if (fake.response) return fake.response(init.signal)
    return completion()
  },
}))

function completion(): Response {
  return new Response(
    'data: {"choices":[{"delta":{"content":"Ship it Wednesday."}}]}\n\n' +
      'data: {"choices":[{"finish_reason":"stop"}],"timings":{"cache_n":800,"prompt_n":20,"predicted_n":4,"prompt_ms":10,"predicted_ms":40}}\n\n' +
      'data: [DONE]\n\n',
  )
}
const model: ModelRef = {
  modelId: 'test-model',
  engine: 'llama-cpp',
  directory: '/fake',
  files: ['model.gguf'],
}
const request = {
  systemPrompt: 'edit',
  examples: [],
  userText: '<transcript>ship it Wednesday</transcript>',
  maxTokens: 64,
}
let engine: LlamaCppPolishEngine

beforeEach(() => {
  fake.starts = 0
  fake.stops = 0
  fake.calls = []
  fake.starting = Promise.resolve()
  fake.response = null
  engine = new LlamaCppPolishEngine({
    resourcesPath: '/fake',
    appPath: '/fake',
    idleUnloadMs: 100,
    log: createNullLogger(),
  })
})
afterEach(async () => {
  await engine.dispose()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('polish preparation lifecycle', () => {
  it('deduplicates identical preparation and preserves server timing metrics', async () => {
    await engine.load(model, { modelId: model.modelId })
    let finish!: (response: Response) => void
    fake.response = () =>
      new Promise((resolve) => {
        finish = resolve
      })
    const first = engine.prepare(request)
    const second = engine.prepare(request)
    expect(first).toBe(second)
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    expect(fake.calls[0]?.max_tokens).toBe(1)
    finish(completion())
    await first
    fake.response = null
    const events: string[] = []
    const result = await engine.polish({ ...request, onTiming: (event) => events.push(event) })
    expect(events).toEqual(['queued', 'started', 'ready', 'firstToken', 'completed'])
    expect(result.metrics).toEqual({
      cachedTokens: 800,
      inputTokens: 20,
      outputTokens: 4,
      promptMs: 10,
      generationMs: 40,
    })
    expect(fake.starts).toBe(1)
  })

  it('keeps a recording lease resident and unloads after release', async () => {
    vi.useFakeTimers()
    await engine.load(model, { modelId: model.modelId })
    const release = engine.hold()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fake.stops).toBe(0)
    release()
    release()
    await vi.advanceTimersByTimeAsync(101)
    expect(fake.stops).toBe(1)
    expect(engine.status().state).toBe('idle')
  })

  it('wakes only once when preparation and final polish arrive together', async () => {
    vi.useFakeTimers()
    await engine.load(model, { modelId: model.modelId })
    await vi.advanceTimersByTimeAsync(101)
    await Promise.all([engine.prepare(request), engine.polish(request)])
    expect(fake.starts).toBe(2)
    expect(fake.calls).toHaveLength(2)
    expect(engine.status().state).toBe('ready')
  })

  it('releases cancelled preparation immediately during a shared wake', async () => {
    vi.useFakeTimers()
    await engine.load(model, { modelId: model.modelId })
    await vi.advanceTimersByTimeAsync(101)
    let loaded!: () => void
    fake.starting = new Promise((resolve) => {
      loaded = resolve
    })
    const abort = new AbortController()
    const pending = engine.prepare({ ...request, signal: abort.signal })
    const rejected = expect(pending).rejects.toThrow('cancelled')
    await vi.advanceTimersByTimeAsync(1)
    abort.abort(new Error('cancelled'))
    await rejected
    const next = engine.polish(request)
    loaded()
    expect((await next).text).toBe('Ship it Wednesday.')
    expect(fake.starts).toBe(2)
    expect(fake.calls).toHaveLength(1)
  })

  it('aborts the old model request on a model change without resurrecting it', async () => {
    await engine.load(model, { modelId: model.modelId })
    fake.response = (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    const pending = engine.polish(request)
    const rejected = expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(fake.calls).toHaveLength(1))
    await engine.load({ ...model, modelId: 'new-model' }, { modelId: 'new-model' })
    await rejected
    fake.response = null
    await engine.polish(request)
    expect(engine.status().modelId).toBe('new-model')
  })

  it('does not resurrect a model whose wake completes after unload', async () => {
    vi.useFakeTimers()
    await engine.load(model, { modelId: model.modelId })
    await vi.advanceTimersByTimeAsync(101)
    let loaded!: () => void
    fake.starting = new Promise((resolve) => {
      loaded = resolve
    })
    const pending = engine.prepare(request)
    const rejected = expect(pending).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(1)
    const unloading = engine.unload()
    loaded()
    await unloading
    await rejected
    expect(engine.status().state).toBe('idle')
    expect(engine.status().modelId).toBeNull()
    expect(fake.calls).toHaveLength(0)
    expect(fake.stops).toBeGreaterThanOrEqual(2)
  })
})

it('only enables experimental phrase reuse with opt-in and supported binary/model/platform', () => {
  const help = '--spec-type ngram-simple --spec-ngram-simple-size-n --spec-ngram-simple-size-m'
  const id = 'granite-4.1-3b-instruct-q4_k_m'
  vi.stubEnv('MURMUR_NGRAM', '')
  expect(phraseReuseArgs(help, id, 'darwin', 'arm64')).toEqual([])
  vi.stubEnv('MURMUR_NGRAM', '1')
  expect(phraseReuseArgs(help, id, 'darwin', 'arm64')).toContain('ngram-simple')
  expect(phraseReuseArgs('--draft', id, 'darwin', 'arm64')).toEqual([])
  expect(phraseReuseArgs(help, 'other-model', 'darwin', 'arm64')).toEqual([])
  expect(phraseReuseArgs(help, id, 'win32', 'x64')).toEqual([])
})
