import { afterEach, describe, expect, it, vi } from 'vitest'
import { DictationTimingsSchema } from '@murmur/shared'
import { DictationOrchestrator } from '../src/main/dictation/orchestrator'
import { DictationLatency } from '../src/main/dictation/latency'
import { SpeculativePolisher } from '../src/main/dictation/speculative-polisher'
import { createHarness, FakePolishEngine } from './helpers/fakes'
import { concat, roomTone, speechLike } from './helpers/pcm'

afterEach(() => vi.useRealTimers())

function feed(orchestrator: DictationOrchestrator, pcm: Float32Array): void {
  for (let i = 0; i < pcm.length; i += 1600) orchestrator.pushFrame(pcm.slice(i, i + 1600))
}

it('measures release separately from capture startup and speaking time', () => {
  let now = 0
  const trace = new DictationLatency(() => now)
  trace.mark('capture', 'requested')
  now = 200
  trace.mark('capture', 'ready')
  now = 300
  trace.frame()
  now = 5000
  trace.mark('capture', 'release')
  now = 5010
  trace.frame()
  trace.endCapture()
  now = 5300
  trace.mark('paste', 'completed')
  const timing = DictationTimingsSchema.parse(trace.timings(100, 150))
  expect(timing.releaseToPasteMs).toBe(300)
  expect(timing.totalMs).toBe(5300)
  expect(timing.events?.find((e) => e.event === 'lastFrame')?.atMs).toBe(5010)
  expect(DictationTimingsSchema.parse({ sttMs: 1, polishMs: 2, totalMs: 3 }).events).toBeUndefined()
})

describe('early preparation and reuse', () => {
  it('starts preparation before release and keeps the engine held until insertion', async () => {
    const h = createHarness()
    const released = vi.fn()
    Object.assign(h.polish, { prepare: vi.fn(async () => undefined), hold: () => released })
    const o = new DictationOrchestrator(h.deps)
    try {
      o.begin()
      expect(
        (h.polish as FakePolishEngine & { prepare: ReturnType<typeof vi.fn> }).prepare,
      ).toHaveBeenCalledTimes(1)
      expect(released).not.toHaveBeenCalled()
      feed(o, speechLike(1500))
      o.end()
      await vi.waitFor(() => expect(h.persisted).toHaveLength(1))
      expect(released).toHaveBeenCalledTimes(1)
      expect(h.persisted[0]?.timings.releaseToPasteMs).toBeGreaterThanOrEqual(0)
    } finally {
      o.dispose()
    }
  })

  it('does no preparation when polishing is off', () => {
    const h = createHarness({ polishingLevel: 'off' })
    const prepare = vi.fn(async () => undefined)
    Object.assign(h.polish, { prepare })
    const o = new DictationOrchestrator(h.deps)
    o.begin()
    expect(prepare).not.toHaveBeenCalled()
    o.dispose()
  })

  it('reuses polish from a completed pause only once the user releases', async () => {
    const h = createHarness()
    Object.assign(h.polish, { prepare: async () => undefined })
    const o = new DictationOrchestrator(h.deps)
    try {
      o.begin()
      feed(o, concat(speechLike(1500), roomTone(1000)))
      await vi.waitFor(() => expect(h.polish.requests).toHaveLength(1))
      expect(h.insertedText).toEqual([])
      o.end()
      await vi.waitFor(() => expect(h.persisted).toHaveLength(1))
      expect(h.polish.requests).toHaveLength(1)
      expect(h.persisted[0]?.timings.events?.some((e) => e.event === 'reused')).toBe(true)
    } finally {
      o.dispose()
    }
  })

  it('waits for the final partial audio frame before transcription', async () => {
    const h = createHarness()
    let flush!: () => void
    Object.assign(h.audio, {
      finish: () =>
        new Promise<void>((resolve) => {
          flush = resolve
        }),
    })
    const o = new DictationOrchestrator(h.deps)
    try {
      o.begin()
      feed(o, speechLike(1000))
      o.end()
      expect(h.stt.transcribeCalls).toHaveLength(0)
      // Speech ran right up to the release, so the post-roll holds the flush
      // back for AUDIO.postRollMs first; the frame below arrives during the flush.
      await vi.waitFor(() => expect(flush).toBeTypeOf('function'))
      o.pushFrame(speechLike(80))
      flush()
      await vi.waitFor(() => expect(h.persisted).toHaveLength(1))
      expect(h.persisted[0]?.durationMs).toBe(1080)
    } finally {
      o.dispose()
    }
  })

  it('never pastes a successful late polish after cancellation', async () => {
    const h = createHarness()
    let finish!: () => void
    h.polish.polishImpl = () =>
      new Promise((resolve) => {
        finish = () => resolve(h.polish.result)
      })
    const o = new DictationOrchestrator(h.deps)
    try {
      o.begin()
      feed(o, speechLike(1200))
      o.end()
      await vi.waitFor(() => expect(h.polish.requests).toHaveLength(1))
      o.cancel()
      finish()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(h.insertedText).toEqual([])
    } finally {
      o.dispose()
    }
  })
})

it('invalidates speculation for changed text, style, model, or cancellation', async () => {
  const engine = new FakePolishEngine()
  Object.assign(engine, { prepare: async () => undefined })
  const spec = new SpeculativePolisher()
  const request = { systemPrompt: 'edit', examples: [], userText: 'Tuesday', maxTokens: 64 }
  const abort = new AbortController()
  spec.start(engine, request, abort.signal)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(await spec.take(engine, request)).toEqual(engine.result)
  expect(spec.take(engine, { ...request, userText: 'Wednesday' })).toBeNull()
  spec.start(engine, request, abort.signal)
  expect(spec.take(engine, { ...request, systemPrompt: 'different style' })).toBeNull()
  spec.start(engine, request, abort.signal)
  engine.status_ = { ...engine.status_, modelId: 'other-model' }
  expect(spec.take(engine, request)).toBeNull()
  spec.start(engine, request, abort.signal)
  abort.abort()
  expect(await spec.take(engine, request)).toBeNull()
  spec.cancel()
})

it('abandons a speculative request still queued behind Ask at release', async () => {
  const engine = new FakePolishEngine()
  Object.assign(engine, { prepare: async () => undefined })
  engine.polishImpl = () => new Promise(() => undefined)
  const spec = new SpeculativePolisher()
  const request = {
    systemPrompt: 'edit',
    examples: [],
    userText: 'Ship it Wednesday',
    maxTokens: 64,
  }
  spec.start(engine, request, new AbortController().signal)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(engine.requests).toHaveLength(1)
  expect(spec.take(engine, request)).toBeNull()
  expect(engine.requests[0]?.signal?.aborted).toBe(true)
})
