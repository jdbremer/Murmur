import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'
import type { DictationRecord, StyleProfile } from '@murmur/shared'
import { DictationOrchestrator } from '../../apps/desktop/src/main/dictation/orchestrator'
import { DictationStateMachine } from '../../apps/desktop/src/main/dictation/state-machine'
import { WhisperCppEngine } from '../../apps/desktop/src/main/engines/stt/whisper-cpp'
import { LlamaCppPolishEngine } from '../../apps/desktop/src/main/engines/polish/llama-cpp'
import { TranscribeQueue } from '../../apps/desktop/src/main/engines/stt-queue'
import {
  buildPolishPrompt,
  checkPolishOutput,
  maxOutputTokens,
} from '../../apps/desktop/src/main/engines/polish/prompt'
import { trimSilence } from '../../apps/desktop/src/main/audio/vad'
import { createNullLogger } from '../../apps/desktop/src/main/logging'
import type { ModelRef } from '../../apps/desktop/src/main/engines/types'

/** Opt-in real-model benchmark. Uses owned sidecars, no microphone, paste, or user database. */
it('replays speech at real cadence and compares release-to-ready with batch processing', async () => {
  const required = (key: string): string => {
    const value = process.env[key]
    if (!value) throw new Error(`Set ${key}; see scripts/latency-eval/README.md`)
    return value
  }
  const config = JSON.parse(readFileSync(required('MURMUR_LATENCY_CONFIG'), 'utf8')) as {
    resourcesPath: string
    stt: ModelRef
    polish: ModelRef
    cases: { name: string; wav: string; pauseMs?: number }[]
    temperatures?: ('cold' | 'warm')[]
    modes?: ('batch' | 'overlap')[]
  }
  const output = resolve(process.env['MURMUR_LATENCY_OUTPUT'] ?? '.agent/latency-eval/results.json')
  const profile: StyleProfile = {
    category: 'work',
    formality: 'casual',
    fillerHandling: 'trim',
    emoji: 'never',
    customInstructions: '',
  }
  const options = {
    resourcesPath: config.resourcesPath,
    appPath: process.cwd(),
    log: createNullLogger(),
  }
  const stt = new WhisperCppEngine(options)
  const results: Record<string, unknown>[] = []
  const request = (text: string) => ({
    ...buildPolishPrompt({
      level: 'rewrite',
      transcript: text,
      profile,
      dictionary: [],
      extraSpellings: [],
      language: 'en',
    }),
    maxTokens: maxOutputTokens(text),
  })
  try {
    await stt.load(config.stt, { language: 'en', vocabulary: [] })
    expect(stt.status().state).toBe('ready')
    // Pay Whisper's first inference setup before either measured path.
    await stt.transcribe(readPcm(config.cases[0]!.wav), { language: 'en', vocabulary: [] })
    for (const entry of config.cases) {
      const pcm = readPcm(entry.wav)
      for (const temperature of config.temperatures ?? ['cold', 'warm']) {
        for (const mode of config.modes ?? ['batch', 'overlap']) {
          const polish = new LlamaCppPolishEngine({ ...options, idleUnloadMs: 100 })
          let orchestrator: DictationOrchestrator | undefined
          let release: (() => void) | undefined
          try {
            await polish.load(config.polish, { modelId: config.polish.modelId })
            expect(polish.status().state).toBe('ready')
            if (temperature === 'cold') {
              for (let n = 0; n < 100 && polish.status().state !== 'idle'; n++) await delay(50)
              expect(polish.status().state).toBe('idle')
            }
            release = polish.hold()
            if (temperature === 'warm') await polish.prepare(request(''))
            let result: Record<string, unknown>
            const pauseMs = entry.pauseMs ?? 0
            if (mode === 'batch') {
              // The old critical path: neither model works on this recording before release.
              await delay(pcm.length / 16 + pauseMs)
              const released = performance.now()
              const raw = await stt.transcribe(trimSilence(pcm, 16000).pcm, {
                language: 'en',
                vocabulary: [],
              })
              const polished = await polish.polish(request(raw.text))
              expect(polished.truncated).not.toBe(true)
              expect(checkPolishOutput(raw.text, polished.text).ok).toBe(true)
              result = {
                releaseToReadyMs: performance.now() - released,
                rawText: raw.text,
                polishedText: polished.text,
                metrics: polished.metrics,
              }
            } else {
              const machine = new DictationStateMachine({ log: () => undefined })
              const queue = new TranscribeQueue({ isBusy: () => machine.state !== 'idle' })
              let resolveRecord!: (record: Omit<DictationRecord, 'id'>) => void
              let rejectRecord!: (error: Error) => void
              const completed = new Promise<Omit<DictationRecord, 'id'>>((resolve, reject) => {
                resolveRecord = resolve
                rejectRecord = reject
              })
              void completed.catch(() => undefined)
              machine.on('event', (event) => {
                if (event.state === 'error') rejectRecord(new Error(event.message))
              })
              orchestrator = new DictationOrchestrator({
                machine,
                stt: () => stt,
                polish: () => polish,
                runStt: (work, signal) => queue.submit('interactive', work, signal),
                audio: { start() {}, stop() {}, release() {} },
                injector: {
                  precheck: () => ({ ok: true }),
                  insert: () => ({ ok: true, method: 'paste' }),
                },
                settings: () => ({
                  language: 'en',
                  polishingLevel: 'rewrite',
                  sttModelId: config.stt.modelId,
                  polishModelId: config.polish.modelId,
                  micDeviceId: null,
                }),
                dictionary: () => [],
                applyDictionary: (text) => ({ text, replacements: 0 }),
                snippets: () => [],
                styleFor: () => profile,
                frontmostApp: () => null,
                persist: (record) => resolveRecord(record),
                log: createNullLogger(),
              })
              orchestrator.begin()
              const start = performance.now()
              const full = new Float32Array(pcm.length + pauseMs * 16)
              full.set(pcm)
              for (let at = 0; at < full.length; at += 1600) {
                const end = Math.min(at + 1600, full.length)
                await delay(Math.max(0, start + end / 16 - performance.now()))
                orchestrator.pushFrame(full.slice(at, end))
              }
              orchestrator.end()
              const record = await completed
              expect(record.polishedText).toBeTruthy()
              result = {
                releaseToReadyMs: record.timings.releaseToPasteMs,
                rawText: record.rawText,
                polishedText: record.polishedText,
                timings: record.timings,
              }
            }
            const row = { name: entry.name, temperature, mode, ...result }
            results.push(row)
            mkdirSync(dirname(output), { recursive: true })
            writeFileSync(output, JSON.stringify(results, null, 2))
            console.log(
              JSON.stringify({
                name: entry.name,
                temperature,
                mode,
                releaseToReadyMs: result.releaseToReadyMs,
              }),
            )
          } finally {
            orchestrator?.dispose()
            release?.()
            await polish.dispose()
          }
        }
      }
    }
  } finally {
    await stt.dispose()
  }
})

function readPcm(path: string): Float32Array {
  const wav = readFileSync(path)
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE')
    throw new Error('Expected WAV')
  let valid = false
  for (let at = 12; at + 8 <= wav.length;) {
    const tag = wav.toString('ascii', at, at + 4)
    const size = wav.readUInt32LE(at + 4)
    const start = at + 8
    if (start + size > wav.length) throw new Error('Truncated WAV')
    if (tag === 'fmt ')
      valid =
        size >= 16 &&
        wav.readUInt16LE(start) === 1 &&
        wav.readUInt16LE(start + 2) === 1 &&
        wav.readUInt32LE(start + 4) === 16000 &&
        wav.readUInt16LE(start + 14) === 16
    if (tag === 'data') {
      if (!valid || size % 2) throw new Error('Use mono 16 kHz PCM16 WAV')
      return Float32Array.from(
        { length: size / 2 },
        (_, i) => wav.readInt16LE(start + i * 2) / 32768,
      )
    }
    at = start + size + (size % 2)
  }
  throw new Error('WAV has no data')
}
