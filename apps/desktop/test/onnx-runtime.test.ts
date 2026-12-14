import { EventEmitter } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { utilityProcess } from 'electron'

import { createNullLogger } from '../src/main/logging'
import { OnnxRuntimeEngine } from '../src/main/engines/stt/onnx-runtime'
import type { OnnxRequest } from '../src/main/engines/stt/onnx/protocol'
import type { ModelRef } from '../src/main/engines/types'

/**
 * The ONNX STT engine's process lifecycle (reliability audit: "onnx-runtime.ts
 * has no tests"). The host itself is faked; what is under test is how main
 * treats it — reloads, crashes, a hang, and a replaced child's late events.
 */

class FakeChild extends EventEmitter {
  killed = false
  /** When set, transcribe requests are swallowed: a hung decoder. */
  hang = false
  readonly requests: OnnxRequest[] = []

  postMessage(request: OnnxRequest): void {
    this.requests.push(request)
    queueMicrotask(() => {
      if (this.killed) return
      if (request.type === 'transcribe') {
        if (this.hang) return
        this.emit('message', {
          type: 'transcribed',
          id: request.id,
          text: 'hello there',
          avgLogProb: null,
          durationMs: 5,
        })
        return
      }
      this.emit('message', { type: 'ok', id: request.id })
    })
  }

  kill(): void {
    if (this.killed) return
    this.killed = true
    queueMicrotask(() => this.emit('exit', 1))
  }

  crash(): void {
    this.killed = true
    this.emit('exit', 139)
  }
}

const model: ModelRef = {
  modelId: 'parakeet-tdt-v3',
  engine: 'onnx-runtime',
  directory: '/models/parakeet',
  files: ['encoder-model.onnx', 'decoder_joint-model.onnx', 'vocab.txt'],
}

let children: FakeChild[]
let engine: OnnxRuntimeEngine
const originalFork = utilityProcess.fork

beforeEach(() => {
  vi.useFakeTimers()
  children = []
  ;(utilityProcess as { fork: unknown }).fork = () => {
    const child = new FakeChild()
    children.push(child)
    queueMicrotask(() =>
      child.emit('message', { type: 'ready', runtimeAvailable: true, detail: 'ok' }),
    )
    return child
  }
  engine = new OnnxRuntimeEngine({ hostDirectory: '/app', log: createNullLogger() })
})

afterEach(async () => {
  await engine.dispose()
  ;(utilityProcess as { fork: unknown }).fork = originalFork
  vi.useRealTimers()
})

const loads = (): number =>
  children.flatMap((child) => child.requests).filter((request) => request.type === 'load').length

describe('OnnxRuntimeEngine', () => {
  it('does not reload a model that is already resident', async () => {
    await engine.load(model, { language: 'auto', vocabulary: [] })
    await engine.load(model, { language: 'auto', vocabulary: [] })

    expect(children).toHaveLength(1)
    expect(loads()).toBe(1)
    expect(engine.status().state).toBe('ready')
  })

  it('restarts the host and reloads the model after a crash', async () => {
    await engine.load(model, { language: 'auto', vocabulary: [] })
    children[0]!.crash()
    await vi.advanceTimersByTimeAsync(600)

    expect(children).toHaveLength(2)
    expect(loads()).toBe(2)
    expect(engine.status().state).toBe('ready')
  })

  it('forgives crashes once a load succeeds, so the count is "in a row"', async () => {
    await engine.load(model, { language: 'auto', vocabulary: [] })
    for (let round = 0; round < 5; round += 1) {
      children.at(-1)!.crash()
      await vi.advanceTimersByTimeAsync(600)
    }
    expect(engine.status().state).toBe('ready')
  })

  it('restarts a host whose decode timed out, instead of queueing behind it', async () => {
    await engine.load(model, { language: 'auto', vocabulary: [] })
    children[0]!.hang = true
    const abort = new AbortController()
    const pending = engine.transcribe(new Float32Array(16_000), {
      language: 'auto',
      vocabulary: [],
      signal: abort.signal,
    })
    abort.abort()
    await expect(pending).rejects.toThrow()

    await engine.checkHealth('timeout')
    await vi.advanceTimersByTimeAsync(600)

    expect(children[0]!.killed).toBe(true)
    expect(children).toHaveLength(2)
    const transcript = await engine.transcribe(new Float32Array(16_000), {
      language: 'auto',
      vocabulary: [],
    })
    expect(transcript.text).toBe('hello there')
  })

  it('ignores the late exit of a child that has already been replaced', async () => {
    await engine.load(model, { language: 'auto', vocabulary: [] })
    await engine.checkHealth('timeout')
    await vi.advanceTimersByTimeAsync(600)
    expect(children).toHaveLength(2)

    // The first child's exit arrived already; a second, stray one must not
    // reject the new child's work or null it out.
    children[0]!.emit('exit', 1)
    const transcript = await engine.transcribe(new Float32Array(16_000), {
      language: 'auto',
      vocabulary: [],
    })
    expect(transcript.text).toBe('hello there')
  })

  it('does nothing on wake: the host has no health probe and a sleep is not a hang', async () => {
    await engine.load(model, { language: 'auto', vocabulary: [] })
    await engine.checkHealth('resume')
    expect(children[0]!.killed).toBe(false)
  })
})
