import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ExternalEndpoint } from '@murmur/shared'

import {
  endpointAudioWarnings,
  endpointBase,
  ExternalSttEngine,
} from '../src/main/engines/stt/external'
import type { FetchLike } from '../src/main/net/fetch'

/**
 * Dictating through a user-supplied transcription endpoint — `fermion serve
 * phonon-2`, or any server speaking OpenAI's `/v1/audio/transcriptions`.
 *
 * Every test runs against a scripted fake server, so what is asserted is the
 * request Murmur sends and what it makes of the answer, not anybody's model.
 */

const endpoint = (overrides: Partial<ExternalEndpoint> = {}): ExternalEndpoint => ({
  baseUrl: 'http://127.0.0.1:8000',
  apiKey: null,
  model: 'phonon-2',
  ...overrides,
})

interface Call {
  url: string
  init: RequestInit | undefined
}

/** A fake transport that records every request and answers from a script. */
function server(answer: (url: string) => Response | Promise<Response>): {
  calls: Call[]
  fetchImpl: FetchLike
} {
  const calls: Call[] = []
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return answer(url)
    },
  }
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const serves = (...ids: string[]) => json({ object: 'list', data: ids.map((id) => ({ id })) })

/** The audio is the server's business; a tenth of a second is plenty to send. */
const audio = new Float32Array(1_600)
const utterance = { language: 'en', vocabulary: [] as string[] }

const sentForm = (call: Call | undefined): FormData => call?.init?.body as FormData
const sentHeaders = (call: Call | undefined): Record<string, string> =>
  (call?.init?.headers ?? {}) as Record<string, string>

describe('endpointBase', () => {
  it('takes an origin as given, and forgives the /v1 the quick-starts print', () => {
    expect(endpointBase('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000')
    expect(endpointBase('http://127.0.0.1:8000/')).toBe('http://127.0.0.1:8000')
    // Fermion's docs give `base_url=http://127.0.0.1:8000/v1`. Pasted as is,
    // it would otherwise request /v1/v1/audio/transcriptions and 404.
    expect(endpointBase('http://127.0.0.1:8000/v1')).toBe('http://127.0.0.1:8000')
    expect(endpointBase('http://127.0.0.1:8000/v1/')).toBe('http://127.0.0.1:8000')
    expect(endpointBase('http://speech.local/asr')).toBe('http://speech.local/asr')
  })
})

describe('endpointAudioWarnings', () => {
  it('says nothing about loopback', () => {
    expect(endpointAudioWarnings('http://127.0.0.1:8000')).toEqual([])
    expect(endpointAudioWarnings('http://localhost:8000')).toEqual([])
  })

  it('says the recording leaves the device for a box on the network', () => {
    const [warning, ...rest] = endpointAudioWarnings('http://10.0.0.5:8000')
    expect(rest).toEqual([])
    expect(warning).toContain('audio')
    expect(warning).toContain('http://10.0.0.5:8000')
  })

  it('says the local-only promise is broken for a public host', () => {
    const [warning] = endpointAudioWarnings('https://asr.example.com')
    expect(warning).toContain('local-only')
  })
})

describe('ExternalSttEngine.load', () => {
  it('is ready when the server answers and serves the configured model', async () => {
    const fake = server(() => serves('phonon-2'))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.load(null, utterance)

    expect(fake.calls[0]?.url).toBe('http://127.0.0.1:8000/v1/models')
    expect(engine.status()).toMatchObject({
      state: 'ready',
      engine: null,
      modelId: 'phonon-2',
      warnings: [],
    })
  })

  it('reports an endpoint nobody is listening on, without throwing', async () => {
    // A dead speech endpoint costs the whole utterance, so the Hub has to know
    // before the key goes down — and `load` never throws for a foreseeable
    // problem (types.ts, rule 1).
    const fake = server(() => {
      throw new TypeError('fetch failed')
    })
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await expect(engine.load(null, utterance)).resolves.toBeUndefined()

    const status = engine.status()
    expect(status).toMatchObject({ state: 'unavailable', reason: 'unknown', modelId: 'phonon-2' })
    expect(status.detail).toContain('not answering')
    expect(status.detail).toContain('http://127.0.0.1:8000')
  })

  it('counts any answer as reachable, model list or not', async () => {
    // Not every transcription server implements /v1/models. A 404 there says
    // nothing about whether /v1/audio/transcriptions works.
    const fake = server(() => new Response('not found', { status: 404 }))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.load(null, utterance)
    expect(engine.status()).toMatchObject({ state: 'ready', warnings: [] })
  })

  it('warns when the server serves a different model', async () => {
    // Fermion's server checks the `model` field, so this would fail every
    // dictation. Said up front, as a warning, since aliases may still match.
    const fake = server(() => serves('phonon-1'))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.load(null, utterance)

    const status = engine.status()
    expect(status.state).toBe('ready')
    expect(status.warnings).toHaveLength(1)
    expect(status.warnings[0]).toContain('"phonon-1"')
    expect(status.warnings[0]).toContain('"phonon-2"')
  })

  it('carries the network warning for an endpoint off this machine', async () => {
    const fake = server(() => serves('phonon-2'))
    const engine = new ExternalSttEngine({
      endpoint: endpoint({ baseUrl: 'http://192.168.1.20:8000' }),
      fetchImpl: fake.fetchImpl,
    })
    await engine.load(null, utterance)
    expect(engine.status().warnings[0]).toContain('audio')
  })

  it('probes with the key when one is configured', async () => {
    const fake = server(() => serves('phonon-2'))
    const engine = new ExternalSttEngine({
      endpoint: endpoint({ apiKey: 'secret' }),
      fetchImpl: fake.fetchImpl,
    })
    await engine.load(null, utterance)
    expect(sentHeaders(fake.calls[0])['authorization']).toBe('Bearer secret')
  })
})

describe('ExternalSttEngine.transcribe', () => {
  it('posts the utterance the way the OpenAI transcription API expects', async () => {
    const fake = server(() => json({ text: 'Is the build green?' }))
    const engine = new ExternalSttEngine({
      endpoint: endpoint({ baseUrl: 'http://127.0.0.1:8000/v1' }),
      fetchImpl: fake.fetchImpl,
    })
    await engine.transcribe(audio, { language: 'en', vocabulary: ['Murmur', 'Phonon'] })

    const call = fake.calls[0]
    expect(call?.url).toBe('http://127.0.0.1:8000/v1/audio/transcriptions')
    expect(call?.init?.method).toBe('POST')

    const form = sentForm(call)
    expect(form.get('model')).toBe('phonon-2')
    expect(form.get('response_format')).toBe('verbose_json')
    expect(form.get('language')).toBe('en')
    expect(form.get('prompt')).toBe('Murmur, Phonon')
    const file = form.get('file')
    expect(file).toBeInstanceOf(Blob)
    expect((file as Blob).type).toBe('audio/wav')

    // No key configured, so none sent.
    expect(sentHeaders(call)['authorization']).toBeUndefined()
  })

  it('leaves the language to the server when it is set to detect', async () => {
    const fake = server(() => json({ text: 'Hi.' }))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.transcribe(audio, { language: 'auto', vocabulary: [] })

    const form = sentForm(fake.calls[0])
    expect(form.get('language')).toBeNull()
    expect(form.get('prompt')).toBeNull()
  })

  it('returns the text, normalised, from a plain answer', async () => {
    const fake = server(() => json({ text: ' Does that make sense?\n' }))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    const transcript = await engine.transcribe(audio, utterance)

    expect(transcript.text).toBe('Does that make sense?')
    expect(transcript.avgLogProb).toBeNull()
  })

  it('drops an invented reply when the server reports segments', async () => {
    // The same guard the bundled whisper client runs, because the endpoint may
    // well be a Whisper: a final segment of "Yeah." far less confident than
    // the speech before it is the model talking, not the speaker.
    const fake = server(() =>
      json({
        text: ' Does that make sense? Yeah.',
        segments: [
          { text: ' Does that make sense?', avg_logprob: -0.05 },
          { text: ' Yeah.', avg_logprob: -1.1 },
        ],
      }),
    )
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    const transcript = await engine.transcribe(audio, utterance)
    expect(transcript.text).toBe('Does that make sense?')
  })

  it("fails with the server's own words when it refuses", async () => {
    // Fermion's server takes 30 seconds per request. A longer dictation must
    // fail visibly rather than come back silently truncated.
    const fake = server(() => new Response('audio is longer than 30 seconds', { status: 413 }))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await expect(engine.transcribe(audio, utterance)).rejects.toThrow(
      /413: audio is longer than 30 seconds/,
    )
  })

  it('fails on an error payload even with a 200', async () => {
    const fake = server(() => json({ error: { message: 'model "phonon-9" is not served' } }))
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await expect(engine.transcribe(audio, utterance)).rejects.toThrow(/phonon-9/)
  })

  it('sends the key as a bearer token', async () => {
    const fake = server(() => json({ text: 'Hi.' }))
    const engine = new ExternalSttEngine({
      endpoint: endpoint({ apiKey: 'secret' }),
      fetchImpl: fake.fetchImpl,
    })
    await engine.transcribe(audio, utterance)
    expect(sentHeaders(fake.calls[0])['authorization']).toBe('Bearer secret')
  })
})

describe('ExternalSttEngine recovery', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('comes back by itself when a server that was down starts answering', async () => {
    vi.useFakeTimers()
    let up = false
    const fake = server(() => {
      if (!up) throw new TypeError('fetch failed')
      return serves('phonon-2')
    })
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.load(null, utterance)
    expect(engine.status().state).toBe('unavailable')

    up = true
    await vi.advanceTimersByTimeAsync(15_000)
    expect(engine.status().state).toBe('ready')
    await engine.dispose()
  })

  it('notices a server that went away mid-session', async () => {
    let up = true
    const fake = server((url) => {
      if (!up) throw new TypeError('fetch failed')
      return url.endsWith('/models') ? serves('phonon-2') : json({ text: 'hi' })
    })
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.load(null, utterance)
    expect(engine.status().state).toBe('ready')

    up = false
    await expect(engine.transcribe(audio, utterance)).rejects.toThrow()
    await vi.waitFor(() => expect(engine.status().state).toBe('unavailable'))
    await engine.dispose()
  })

  it('sends the text before a segment, so a pause is not decoded as a sentence end', async () => {
    const fake = server((url) =>
      url.endsWith('/models') ? serves('phonon-2') : json({ text: 'ok' }),
    )
    const engine = new ExternalSttEngine({ endpoint: endpoint(), fetchImpl: fake.fetchImpl })
    await engine.transcribe(audio, { ...utterance, context: 'If I hosted this myself' })

    expect(sentForm(fake.calls.at(-1)).get('prompt')).toBe('If I hosted this myself')
  })
})
