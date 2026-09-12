import { describe, expect, it } from 'vitest'
import { ChatClient } from '../src/main/engines/polish/client'
import { PriorityGate } from '../src/main/engines/gate'
import { TranscribeQueue } from '../src/main/engines/stt-queue'
import { abortable } from '../src/main/engines/abort'

const request = { systemPrompt: 'edit', examples: [], userText: 'raw', maxTokens: 64 }
function client(wire: string): ChatClient {
  return new ChatClient({
    baseUrl: 'http://127.0.0.1:1234',
    apiKey: null,
    model: 'test',
    streamCompletions: true,
    fetchImpl: async () => new Response(wire),
  })
}
const delta = 'data: {"choices":[{"delta":{"content":"Half a sentence"}}]}\n\n'

describe('collecting polish SSE for a final paste', () => {
  it('refuses a stream that drops before completion', async () => {
    await expect(client(delta).complete(request)).rejects.toThrow('before completion')
    await expect(client(delta + 'data: [DONE]\n\n').complete(request)).rejects.toThrow(
      'before completion',
    )
  })
  it('refuses malformed frames and surfaces the output cap', async () => {
    await expect(client(delta + 'data: {broken}\n\n').complete(request)).rejects.toThrow(
      'invalid frame',
    )
    const result = await client(
      delta + 'data: {"choices":[{"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
    ).complete(request)
    expect(result.truncated).toBe(true)
  })
})

it('removes an aborted polish waiter before it can acquire the model', async () => {
  const gate = new PriorityGate()
  const active = await gate.acquire('high')
  const abort = new AbortController()
  const waiting = gate.acquire('high', abort.signal)
  const rejected = expect(waiting).rejects.toThrow('cancelled')
  abort.abort(new Error('cancelled'))
  await rejected
  expect(gate.waiting).toBe(0)
  active.release()
  expect(gate.busy).toBe(false)
})

it('drains waiters even when the active lease releases synchronously on abort', async () => {
  const gate = new PriorityGate()
  const active = await gate.acquire('low')
  active.signal.addEventListener('abort', () => active.release(), { once: true })
  const waiting = gate.acquire('low')
  gate.drain()
  expect((await waiting).signal.aborted).toBe(true)
  expect(gate.busy).toBe(false)
  expect(gate.waiting).toBe(0)
})

it('observes an already-started rejection when the caller was synchronously cancelled', async () => {
  const abort = new AbortController()
  abort.abort(new Error('cancelled'))
  await expect(abortable(Promise.reject(new Error('late failure')), abort.signal)).rejects.toThrow(
    'cancelled',
  )
})

it('removes cancelled dictation from the shared STT queue', async () => {
  const queue = new TranscribeQueue({ isBusy: () => true })
  let finish!: () => void
  const transcript = { text: 'meeting', avgLogProb: null, durationMs: 1 }
  const active = queue.submit(
    'interactive',
    () =>
      new Promise((resolve) => {
        finish = () => resolve(transcript)
      }),
  )
  const abort = new AbortController()
  let called = false
  const waiting = queue.submit(
    'interactive',
    async () => {
      called = true
      return transcript
    },
    abort.signal,
  )
  const rejected = expect(waiting).rejects.toThrow('cancelled')
  abort.abort(new Error('cancelled'))
  await rejected
  finish()
  await active
  expect(called).toBe(false)
  expect(queue.depth).toBe(0)
})
