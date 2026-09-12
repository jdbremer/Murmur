import { describe, expect, it, vi } from 'vitest'
import { UtteranceBuffer } from '../src/main/audio/buffer'
import {
  IncrementalTranscriber,
  reconcileOverlap,
} from '../src/main/dictation/incremental-transcriber'
import { concat, roomTone, speechLike } from './helpers/pcm'

function harness(outputs: string[]) {
  const buffer = new UtteranceBuffer()
  const abort = new AbortController()
  const partials: string[] = []
  const transcribe = vi.fn(async () => ({
    text: outputs.shift() ?? '',
    durationMs: 20,
    avgLogProb: null,
  }))
  const stream = new IncrementalTranscriber({
    buffer,
    signal: abort.signal,
    transcribe,
    onSpeech: () => undefined,
    onPartial: (text) => partials.push(text),
  })
  const feed = (pcm: Float32Array): void => {
    for (let i = 0; i < pcm.length; i += 1600) {
      const frame = pcm.slice(i, i + 1600)
      buffer.push(frame)
      stream.push(frame)
    }
  }
  return { buffer, abort, partials, transcribe, stream, feed }
}

describe('transcription during recording', () => {
  it('finishes a pause before release and reuses it when only silence follows', async () => {
    const h = harness(['Ship it on Tuesday.'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toEqual(['Ship it on Tuesday.']))
    h.feed(roomTone(500))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('Ship it on Tuesday.')
    expect(h.transcribe).toHaveBeenCalledTimes(1)
  })

  it('retains a correction after a previously recognized pause', async () => {
    const h = harness(['Ship it on Tuesday.', 'Actually, scratch that, Wednesday.'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(900))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('Ship it on Tuesday. Actually, scratch that, Wednesday.')
    expect(h.transcribe).toHaveBeenCalledTimes(2)
  })

  it('keeps intentional repetition across a silence boundary', async () => {
    const h = harness(['Go now.', 'Go now.'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(900))
    expect((await h.stream.finish(h.buffer.drain())).text).toBe('Go now. Go now.')
  })

  it('repairs a clipped word across a hard cut using the re-recognized overlap', async () => {
    const h = harness(['We should test the micro', 'test the microphone tomorrow.'])
    h.feed(speechLike(12_000))
    await vi.waitFor(() => expect(h.transcribe).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.feed(speechLike(1200))
    expect((await h.stream.finish(h.buffer.drain())).text).toBe(
      'We should test the microphone tomorrow.',
    )
    expect(h.transcribe).toHaveBeenCalledTimes(2)
  })

  it('falls back to the full recording if an overlap cannot be reconciled', async () => {
    const h = harness([
      'Something unrelated.',
      'A different phrase.',
      'The complete correct transcript.',
    ])
    h.feed(speechLike(12_000))
    await new Promise((resolve) => setTimeout(resolve, 0))
    h.feed(speechLike(1200))
    expect((await h.stream.finish(h.buffer.drain())).text).toBe('The complete correct transcript.')
    expect(h.transcribe).toHaveBeenCalledTimes(3)
  })

  it('observes failed partials and retries the complete audio at release', async () => {
    const h = harness(['Recovered entire recording.'])
    h.transcribe.mockRejectedValueOnce(new Error('server busy'))
    h.feed(concat(speechLike(1500), roomTone(900)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await h.stream.finish(h.buffer.drain())).text).toBe('Recovered entire recording.')
    expect(h.partials).toEqual([])
  })

  it('stops waiting for an uncooperative partial when cancelled', async () => {
    const h = harness([])
    h.transcribe.mockImplementation(() => new Promise(() => undefined))
    h.feed(concat(speechLike(1500), roomTone(900)))
    const final = h.stream.finish(h.buffer.drain())
    h.abort.abort(new Error('cancelled'))
    await expect(final).rejects.toThrow('cancelled')
    expect(h.partials).toEqual([])
  })

  it('does not queue hundreds of requests when capture outpaces inference', async () => {
    const h = harness([])
    h.transcribe.mockImplementation(() => new Promise(() => undefined))
    h.feed(speechLike(60_000))
    expect(h.transcribe).toHaveBeenCalledTimes(1)
    h.abort.abort()
  })
})

describe('overlap reconciliation', () => {
  it('preserves punctuation and casing from the new decode', () => {
    expect(reconcileOverlap('Ask Morgan about the DEPLOY', 'about the deploy, tomorrow.')).toBe(
      'Ask Morgan about the deploy, tomorrow.',
    )
  })
  it('refuses ambiguous repetition and unmatched languages', () => {
    expect(reconcileOverlap('go now go now', 'go now')).toBeNull()
    expect(reconcileOverlap('你好', '世界')).toBeNull()
    expect(reconcileOverlap('ship it Tuesday', 'Wednesday instead')).toBeNull()
  })
})
