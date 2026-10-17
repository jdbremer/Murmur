import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import { UtteranceBuffer } from '../../apps/desktop/src/main/audio/buffer'
import { trimSilence } from '../../apps/desktop/src/main/audio/vad'
import { DICTATION_STREAM } from '../../apps/desktop/src/main/config'
import { IncrementalTranscriber } from '../../apps/desktop/src/main/dictation/incremental-transcriber'
import { WhisperCppEngine } from '../../apps/desktop/src/main/engines/stt/whisper-cpp'
import type { ModelRef } from '../../apps/desktop/src/main/engines/types'
import { createNullLogger } from '../../apps/desktop/src/main/logging'
import { readPcm } from '../latency-eval/wav'
import { scoreStitching, type StitchScore } from './score'

/**
 * Opt-in real-model check of how the incremental transcriber stitches segments.
 * Replays each rendered passage at recorded cadence through the production
 * IncrementalTranscriber and an owned whisper-server, then decodes the whole
 * utterance in one request as the reference for what stitching should match.
 */
it('replays paused speech through the incremental transcriber and scores the joins', async () => {
  const required = (key: string): string => {
    const value = process.env[key]
    if (!value) throw new Error(`Set ${key}; see scripts/stitch-eval/README.md`)
    return value
  }
  const config = JSON.parse(readFileSync(required('MURMUR_STITCH_CONFIG'), 'utf8')) as {
    resourcesPath: string
    stt: ModelRef
    wavDirectory: string
    vocabulary?: string[]
    only?: string[]
  }
  const cases = (
    JSON.parse(readFileSync(resolve(__dirname, 'cases.json'), 'utf8')) as {
      name: string
      text: string
    }[]
  ).filter((entry) => !config.only || config.only.includes(entry.name))
  const output = resolve(process.env['MURMUR_STITCH_OUTPUT'] ?? '.agent/stitch-eval/results.json')
  const label = process.env['MURMUR_STITCH_LABEL'] ?? 'run'
  const vocabulary = config.vocabulary ?? []
  const stt = new WhisperCppEngine({
    resourcesPath: config.resourcesPath,
    appPath: process.cwd(),
    log: createNullLogger(),
  })
  const rows: Record<string, unknown>[] = []
  const totals: Record<string, StitchScore & { cases: number; releaseMs: number }> = {}
  const add = (mode: string, score: StitchScore, releaseMs: number): void => {
    const total = (totals[mode] ??= {
      cases: 0,
      words: 0,
      wer: 0,
      falseStops: 0,
      ellipses: 0,
      falseCaps: 0,
      missedStops: 0,
      releaseMs: 0,
    })
    total.cases++
    total.wer += score.wer * score.words
    total.words += score.words
    total.falseStops += score.falseStops
    total.ellipses += score.ellipses
    total.falseCaps += score.falseCaps
    total.missedStops += score.missedStops
    total.releaseMs += releaseMs
  }
  try {
    await stt.load(config.stt, { language: 'en', vocabulary })
    expect(stt.status().state, stt.status().detail).toBe('ready')
    console.log(`${config.stt.modelId} ready; ${cases.length} cases`)
    for (const entry of cases) {
      const reference = entry.text.replace(/\s*\|\s*/gu, ' ')
      // Room tone under the whole recording: `say` writes digital silence, which no microphone does.
      const pcm = withRoomTone(readPcm(join(config.wavDirectory, `${entry.name}.wav`)), 300)
      // Pays first-inference setup outside the measurements on the first case.
      if (rows.length === 0)
        await stt.transcribe(trimSilence(pcm, 16000).pcm, { language: 'en', vocabulary })

      const buffer = new UtteranceBuffer()
      const abort = new AbortController()
      const segments: { ms: number; context: string | undefined; text: string }[] = []
      const stream = new IncrementalTranscriber({
        buffer,
        signal: abort.signal,
        transcribe: async (segment, signal, context) => {
          const result = await stt.transcribe(segment, {
            language: 'en',
            vocabulary,
            signal,
            ...(context ? { context } : {}),
          })
          segments.push({ ms: Math.round(segment.length / 16), context, text: result.text })
          return result
        },
        onSpeech: () => undefined,
        onPartial: () => undefined,
        // As the orchestrator sets it for Whisper.
        windowMs: DICTATION_STREAM.windowMs,
      })
      const start = performance.now()
      for (let at = 0; at < pcm.length; at += 1600) {
        const end = Math.min(at + 1600, pcm.length)
        await delay(Math.max(0, start + end / 16 - performance.now()))
        const frame = pcm.slice(at, end)
        buffer.push(frame)
        stream.push(frame)
      }
      const released = performance.now()
      const incremental = await stream.finish(buffer.drain())
      const incrementalMs = performance.now() - released

      const batchStart = performance.now()
      const batch = await stt.transcribe(trimSilence(pcm, 16000).pcm, {
        language: 'en',
        vocabulary,
      })
      const batchMs = performance.now() - batchStart

      for (const [mode, text, ms] of [
        ['incremental', incremental.text, incrementalMs],
        ['batch', batch.text, batchMs],
      ] as const) {
        const score = scoreStitching(reference, text)
        add(mode, score, ms)
        rows.push({
          label,
          name: entry.name,
          mode,
          requests: mode === 'batch' ? 1 : segments.length,
          releaseMs: Math.round(ms),
          ...score,
          text,
          ...(mode === 'incremental' ? { segments } : {}),
        })
        console.log(
          `${entry.name} ${mode} stops=${score.falseStops} … =${score.ellipses} caps=${score.falseCaps} ${Math.round(ms)} ms: ${text}`,
        )
      }
    }
  } finally {
    await stt.dispose()
  }
  const summary = Object.fromEntries(
    Object.entries(totals).map(([mode, total]) => [
      mode,
      {
        cases: total.cases,
        words: total.words,
        wer: Number((total.wer / Math.max(1, total.words)).toFixed(4)),
        falseStops: total.falseStops,
        ellipses: total.ellipses,
        falseCaps: total.falseCaps,
        missedStops: total.missedStops,
        meanReleaseMs: Math.round(total.releaseMs / Math.max(1, total.cases)),
      },
    ]),
  )
  console.log(JSON.stringify({ label, summary }, null, 2))
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, JSON.stringify({ label, summary, rows }, null, 2))
})

/** Seeded low-level noise, below the VAD's absolute floor, plus a short tail before release. */
function withRoomTone(pcm: Float32Array, tailMs: number): Float32Array {
  const out = new Float32Array(pcm.length + tailMs * 16)
  out.set(pcm)
  let state = 0x9e3779b9
  for (let i = 0; i < out.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out[i]! += ((state / 4294967296) * 2 - 1) * 0.0012
  }
  return out
}
