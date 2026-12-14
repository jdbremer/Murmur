import { describe, expect, it, vi } from 'vitest'
import { UtteranceBuffer } from '../src/main/audio/buffer'
import {
  IncrementalTranscriber,
  contextFor,
  joinAtPause,
  reconcileOverlap,
} from '../src/main/dictation/incremental-transcriber'
import { concat, roomTone, speechLike } from './helpers/pcm'

type Output = string | { text: string; avgLogProb: number | null }

function harness(outputs: Output[], windowMs = 0) {
  const buffer = new UtteranceBuffer()
  const abort = new AbortController()
  const partials: string[] = []
  const transcribe = vi.fn(async (_pcm: Float32Array, _signal: AbortSignal, _context: string) => {
    const next = outputs.shift() ?? ''
    return typeof next === 'string'
      ? { text: next, durationMs: 20, avgLogProb: null }
      : { ...next, durationMs: 20 }
  })
  const stream = new IncrementalTranscriber({
    buffer,
    signal: abort.signal,
    transcribe,
    onSpeech: () => undefined,
    onPartial: (text) => partials.push(text),
    windowMs,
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

  it('decodes each segment with the text before it, without its closing stop', async () => {
    const h = harness(['If I hosted this myself.', 'in my own cluster, would it work?'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(900))
    const result = await h.stream.finish(h.buffer.drain())
    expect(h.transcribe.mock.calls.map((call) => call[2])).toEqual(['', 'If I hosted this myself'])
    expect(result.text).toBe('If I hosted this myself in my own cluster, would it work?')
  })

  it('decodes the whole window again at a pause, so a pause sits inside its sentence', async () => {
    const h = harness(
      ['If I hosted this myself.', 'If I hosted this myself in my own cluster.'],
      24_000,
    )
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toEqual(['If I hosted this myself.']))
    h.feed(concat(speechLike(1600), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(2))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('If I hosted this myself in my own cluster.')
    const [first, second] = h.transcribe.mock.calls
    expect(second![0].length).toBeGreaterThan(first![0].length + 16 * 1500)
    expect(second![2]).toBe('')
    expect(h.transcribe).toHaveBeenCalledTimes(2)
  })

  it('decodes only the tail after release, with the window as its context', async () => {
    const h = harness(['If I hosted this myself.', 'in my own cluster, would it work?'], 24_000)
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(1600))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('If I hosted this myself in my own cluster, would it work?')
    const [first, second] = h.transcribe.mock.calls
    expect(second![0].length).toBeLessThan(first![0].length)
    expect(second![2]).toBe('If I hosted this myself')
  })

  it('does not decode a window again when nothing was said since', async () => {
    const h = harness(['Ship it on Tuesday.'], 24_000)
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toEqual(['Ship it on Tuesday.']))
    h.feed(roomTone(2500))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((await h.stream.finish(h.buffer.drain())).text).toBe('Ship it on Tuesday.')
    expect(h.transcribe).toHaveBeenCalledTimes(1)
  })

  it('closes a full window at its last pause and carries its text as context', async () => {
    const h = harness(['Ship it on Tuesday.', 'and tell Morgan.'], 2_000)
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(1600))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('Ship it on Tuesday and tell Morgan.')
    const [first, second] = h.transcribe.mock.calls
    expect(second![0].length).toBeLessThan(first![0].length)
    expect(second![2]).toBe('Ship it on Tuesday')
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

describe('when a partial comes back empty or the fallback is long', () => {
  it('treats an empty decode of a voiced segment as nothing said, not a failure', async () => {
    // A cough between two sentences: VAD hears it, the model hears nothing.
    const h = harness(['Ship it on Tuesday.', '', 'and tell Morgan.'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(concat(speechLike(700), roomTone(900)))
    await vi.waitFor(() => expect(h.transcribe).toHaveBeenCalledTimes(2))
    h.feed(speechLike(1200))
    const result = await h.stream.finish(h.buffer.drain())
    // Incremental decoding carried on: three segment decodes, no whole-utterance redo.
    expect(h.transcribe).toHaveBeenCalledTimes(3)
    expect(result.text).toBe('Ship it on Tuesday and tell Morgan.')
  })

  it('reports how much audio is still undecoded, and keeps the text so far', async () => {
    const h = harness(['Ship it on Tuesday.'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(1000))
    const total = h.buffer.sampleCount
    expect(h.stream.text).toBe('Ship it on Tuesday.')
    const pending = h.stream.pendingSamples(total)
    expect(pending).toBeGreaterThan(0)
    expect(pending).toBeLessThan(total)
  })

  it('splits the whole-utterance fallback for engines that cannot take it whole', async () => {
    const buffer = new UtteranceBuffer()
    const abort = new AbortController()
    const lengths: number[] = []
    const transcribe = vi.fn(async (pcm: Float32Array) => {
      lengths.push(pcm.length)
      return { text: `piece ${lengths.length}`, durationMs: 5, avgLogProb: null }
    })
    const stream = new IncrementalTranscriber({
      buffer,
      signal: abort.signal,
      transcribe,
      onSpeech: () => undefined,
      onPartial: () => undefined,
      maxDecodeMs: 2_000,
    })
    // Released before any pause, so nothing was decoded during the hold.
    const result = await stream.finish(speechLike(5_000))
    expect(transcribe.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(Math.max(...lengths)).toBeLessThanOrEqual(16 * 2_000)
    expect(result.text).toBe(lengths.map((_, index) => `piece ${index + 1}`).join(' '))
  })
})

describe('an invented tail after release (audit #35)', () => {
  // The tail is decoded on its own, so the engine's guard — which needs the
  // segments before it — could never strip a "Thank you." from it.

  it('drops a filler Whisper invents in the trailing silence', async () => {
    const h = harness(['Ship it on Tuesday.', 'Thank you.'])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(600))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('Ship it on Tuesday.')
  })

  it('keeps one said as confidently as the rest', async () => {
    const h = harness([
      { text: 'Ship it on Tuesday.', avgLogProb: -0.2 },
      { text: 'Thank you.', avgLogProb: -0.21 },
    ])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(600))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('Ship it on Tuesday. Thank you.')
  })

  it('drops one far less confident than the speech before it', async () => {
    const h = harness([
      { text: 'Ship it on Tuesday.', avgLogProb: -0.2 },
      { text: 'Thank you.', avgLogProb: -0.9 },
    ])
    h.feed(concat(speechLike(1500), roomTone(900)))
    await vi.waitFor(() => expect(h.partials).toHaveLength(1))
    h.feed(speechLike(600))
    const result = await h.stream.finish(h.buffer.drain())
    expect(result.text).toBe('Ship it on Tuesday.')
  })
})

describe('joining at a pause', () => {
  it('drops a stop the next segment carries on through', () => {
    expect(joinAtPause('If I hosted this myself.', 'in my own cluster.')).toBe(
      'If I hosted this myself in my own cluster.',
    )
    expect(joinAtPause('It should...', 'stay on continuously.')).toBe(
      'It should stay on continuously.',
    )
  })

  it('drops a stop after a word no sentence ends on', () => {
    expect(joinAtPause('Can you explain the.', 'Feed forward layers?')).toBe(
      'Can you explain the Feed forward layers?',
    )
    expect(joinAtPause('This is going to be for our.', 'General manager.')).toBe(
      'This is going to be for our General manager.',
    )
  })

  it('lowers a capital only on a common word, never on a likely name', () => {
    expect(joinAtPause('I wonder if Mullen would...', 'Accept the claim.')).toBe(
      'I wonder if Mullen would... Accept the claim.',
    )
    expect(joinAtPause('So...', 'The request goes into prefill.')).toBe(
      'So the request goes into prefill.',
    )
    expect(joinAtPause('Deploy it to the.', 'Kubernetes cluster.')).toBe(
      'Deploy it to the Kubernetes cluster.',
    )
    expect(joinAtPause('Run it on the.', 'IT laptop.')).toBe('Run it on the IT laptop.')
    expect(joinAtPause('Then...', 'I left.')).toBe('Then... I left.')
  })

  it('keeps a stop before a new sentence the model capitalised', () => {
    expect(joinAtPause('I did it myself.', 'It works now.')).toBe('I did it myself. It works now.')
    expect(joinAtPause('Ship it on Tuesday.', 'Actually, Wednesday.')).toBe(
      'Ship it on Tuesday. Actually, Wednesday.',
    )
  })

  it('keeps questions, exclamations, quotes and abbreviations as they are', () => {
    expect(joinAtPause('Does that make sense?', 'just do an analysis.')).toBe(
      'Does that make sense? just do an analysis.',
    )
    expect(joinAtPause('Stop!', 'and wait.')).toBe('Stop! and wait.')
    expect(joinAtPause('She said "go."', 'and left.')).toBe('She said "go." and left.')
    expect(joinAtPause('It ships in the U.S.', 'and Canada.')).toBe(
      'It ships in the U.S. and Canada.',
    )
  })

  it('lowers a common word after a piece that ended no sentence', () => {
    expect(joinAtPause('If I hosted this myself', 'In my own cluster.')).toBe(
      'If I hosted this myself in my own cluster.',
    )
    expect(joinAtPause('I asked Morgan', 'Kubernetes questions.')).toBe(
      'I asked Morgan Kubernetes questions.',
    )
    expect(joinAtPause('When I double click', 'I see it.')).toBe('When I double click I see it.')
  })

  it('joins empty and unpunctuated pieces with a space', () => {
    expect(joinAtPause('', 'Hello.')).toBe('Hello.')
    expect(joinAtPause('Hello.', '')).toBe('Hello.')
    expect(joinAtPause('if I hosted this myself', 'in my own cluster')).toBe(
      'if I hosted this myself in my own cluster',
    )
  })
})

describe('segment context', () => {
  it('is the tail of the text from a word boundary, without a closing stop', () => {
    expect(contextFor('Ship it on Tuesday.')).toBe('Ship it on Tuesday')
    expect(contextFor('It should...')).toBe('It should')
    expect(contextFor('Does that make sense?')).toBe('Does that make sense?')
    expect(contextFor('alpha beta gamma delta', 12)).toBe('gamma delta')
    expect(contextFor('')).toBe('')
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
