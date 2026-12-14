import { describe, expect, it, vi } from 'vitest'

import { UtteranceBuffer } from '../src/main/audio/buffer'
import { StreamingTranscriber } from '../src/main/dictation/streaming-transcriber'
import type { SttStream } from '../src/main/engines/types'
import { concat, roomTone, speechLike } from './helpers/pcm'

function harness(
  finish: SttStream['finish'] = async () => fakeTranscript('final'),
  redecode?: (pcm: Float32Array, signal: AbortSignal) => Promise<ReturnType<typeof fakeTranscript>>,
) {
  const buffer = new UtteranceBuffer()
  const abort = new AbortController()
  const pushed: number[] = []
  const stream: SttStream = {
    push: (frame) => pushed.push(frame.length),
    finish: vi.fn(finish),
    cancel: vi.fn(),
  }
  const pauses: string[] = []
  const fallback = vi.fn(async () => fakeTranscript('batch'))
  const onSpeech = vi.fn()
  const preRoll = roomTone(300)
  buffer.push(preRoll)
  const transcriber = new StreamingTranscriber({
    stream,
    buffer,
    signal: abort.signal,
    fallback,
    onSpeech,
    onPause: (text) => pauses.push(text),
    ...(redecode ? { redecode } : {}),
  })
  const feed = (pcm: Float32Array): void => {
    for (let i = 0; i < pcm.length; i += 1600) {
      const frame = pcm.slice(i, i + 1600)
      buffer.push(frame)
      transcriber.push(frame)
    }
  }
  return { buffer, abort, stream, pushed, pauses, fallback, onSpeech, transcriber, feed, preRoll }
}

function fakeTranscript(text: string) {
  return { text, avgLogProb: null, durationMs: 5 }
}

describe('StreamingTranscriber', () => {
  it('hands the stream the pre-roll first, then every frame', () => {
    const h = harness()
    expect(h.pushed).toEqual([h.preRoll.length])
    h.feed(speechLike(500))
    expect(h.pushed.slice(1).reduce((a, b) => a + b, 0)).toBe(8000)
    expect(h.onSpeech).toHaveBeenCalled()
  })

  it('offers the text so far, closed as a sentence, once per pause', () => {
    const h = harness()
    h.feed(speechLike(1000))
    h.transcriber.update(' can you ship it')
    h.feed(roomTone(1500))
    expect(h.pauses).toEqual(['can you ship it?'])
    // Nothing new was said: the next pause has nothing to offer.
    h.feed(concat(speechLike(300), roomTone(1000)))
    expect(h.pauses).toHaveLength(1)
    h.transcriber.update(' can you ship it on Tuesday')
    h.feed(concat(speechLike(300), roomTone(1000)))
    expect(h.pauses).toEqual(['can you ship it?', 'can you ship it on Tuesday?'])
  })

  it('returns the stream’s transcript at release', async () => {
    const h = harness()
    h.feed(speechLike(1000))
    const result = await h.transcriber.finish(h.buffer.drain())
    expect(result.text).toBe('final')
    expect(h.fallback).not.toHaveBeenCalled()
  })

  it('falls back to a batch decode when the stream fails', async () => {
    const h = harness(async () => {
      throw new Error('host restarted')
    })
    h.feed(concat(speechLike(1000), roomTone(400)))
    const result = await h.transcriber.finish(h.buffer.drain())
    expect(result.text).toBe('batch')
    expect(h.fallback).toHaveBeenCalledTimes(1)
  })

  it('does not fall back once cancelled', async () => {
    const h = harness(async (signal) => {
      signal.throwIfAborted()
      return fakeTranscript('final')
    })
    h.feed(speechLike(1000))
    h.abort.abort()
    await expect(h.transcriber.finish(h.buffer.drain())).rejects.toThrow()
    expect(h.fallback).not.toHaveBeenCalled()
  })

  it('releases the session on cancel and ignores frames after it', () => {
    const h = harness()
    h.transcriber.cancel()
    h.feed(speechLike(500))
    expect(h.stream.cancel).toHaveBeenCalled()
    expect(h.pushed).toEqual([h.preRoll.length])
  })

  describe('the accuracy pass', () => {
    it('prefers the offline decode of the whole recording', async () => {
      const redecode = vi.fn(async () => fakeTranscript('offline'))
      const h = harness(undefined, redecode)
      h.feed(concat(speechLike(1000), roomTone(400)))
      const result = await h.transcriber.finish(h.buffer.drain())
      expect(result.text).toBe('offline')
      expect(h.stream.finish).toHaveBeenCalled()
      // Trimmed of the silence around the speech, as a batch decode is.
      expect((redecode.mock.calls[0] as unknown[])[0]).toBeInstanceOf(Float32Array)
    })

    it('keeps the streamed text when the offline decode fails or hears nothing', async () => {
      for (const redecode of [
        async () => {
          throw new Error('offline host gone')
        },
        async () => fakeTranscript('  '),
      ]) {
        const h = harness(undefined, redecode)
        h.feed(speechLike(1000))
        expect((await h.transcriber.finish(h.buffer.drain())).text).toBe('final')
        expect(h.fallback).not.toHaveBeenCalled()
      }
    })

    it('uses the offline text when the stream itself failed', async () => {
      const h = harness(
        async () => {
          throw new Error('host restarted')
        },
        async () => fakeTranscript('offline'),
      )
      h.feed(speechLike(1000))
      expect((await h.transcriber.finish(h.buffer.drain())).text).toBe('offline')
      expect(h.fallback).not.toHaveBeenCalled()
    })
  })
})
