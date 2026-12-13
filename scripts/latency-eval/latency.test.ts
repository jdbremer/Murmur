import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import type { DictationRecord, StyleProfile } from '@murmur/shared'
import { DictationOrchestrator } from '../../apps/desktop/src/main/dictation/orchestrator'
import { DictationStateMachine } from '../../apps/desktop/src/main/dictation/state-machine'
import { WhisperCppEngine } from '../../apps/desktop/src/main/engines/stt/whisper-cpp'
import { OnnxRuntimeEngine } from '../../apps/desktop/src/main/engines/stt/onnx-runtime'
import { LlamaCppPolishEngine } from '../../apps/desktop/src/main/engines/polish/llama-cpp'
import { TranscribeQueue } from '../../apps/desktop/src/main/engines/stt-queue'
import {
  buildPolishPrompt,
  checkPolishOutput,
  maxOutputTokens,
} from '../../apps/desktop/src/main/engines/polish/prompt'
import { trimSilence } from '../../apps/desktop/src/main/audio/vad'
import { createNullLogger } from '../../apps/desktop/src/main/logging'
import type { ModelRef, SttEngine } from '../../apps/desktop/src/main/engines/types'
import { readPcm } from './wav'

// The ONNX engine runs its host in an Electron utility process. Here it runs
// the built host (`npm run build` → apps/desktop/out/main/onnx-host.js) as a
// plain Node child instead, which the host supports for exactly this; the
// `advanced` serialisation carries PCM ArrayBuffers as Electron's channel does.
vi.mock('electron', async () => {
  const { fork } = await import('node:child_process')
  return {
    utilityProcess: {
      fork: (path: string, args: string[]) => {
        const child = fork(path, args, {
          serialization: 'advanced',
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        })
        return {
          on: (event: string, listener: (...values: unknown[]) => void) =>
            child.on(event, listener),
          postMessage: (message: unknown) => child.send(message as object),
          kill: () => child.kill(),
        }
      },
    },
  }
})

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
    /**
     * `redecode` is `overlap` with the accuracy pass on: a streaming STT model
     * plus `offline` decoding the whole recording again at release.
     */
    modes?: ('batch' | 'overlap' | 'redecode')[]
    /** Where the built ONNX host is, for an `onnx-runtime` STT model. */
    onnxHostDirectory?: string
    /** The offline model for `redecode` (an `onnx-runtime` one). */
    offline?: ModelRef
    /** Default `rewrite`. */
    polishingLevel?: 'clean' | 'rewrite'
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
  const stt: SttEngine =
    config.stt.engine === 'onnx-runtime'
      ? new OnnxRuntimeEngine({
          hostDirectory: resolve(config.onnxHostDirectory ?? 'apps/desktop/out/main'),
          log: createNullLogger(),
        })
      : new WhisperCppEngine(options)
  const results: Record<string, unknown>[] = []
  const level = config.polishingLevel ?? 'rewrite'
  const offline = config.offline
    ? new OnnxRuntimeEngine({
        hostDirectory: resolve(config.onnxHostDirectory ?? 'apps/desktop/out/main'),
        log: createNullLogger(),
      })
    : null
  const request = (text: string) => ({
    ...buildPolishPrompt({
      level,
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
    if (offline && config.offline) {
      await offline.load(config.offline, { language: 'en', vocabulary: [] })
      expect(offline.status().state).toBe('ready')
      await offline.transcribe(readPcm(config.cases[0]!.wav), { language: 'en', vocabulary: [] })
    }
    // Pay the STT engine's first inference setup before either measured path.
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
              const transcribed = performance.now()
              const polished = await polish.polish(request(raw.text))
              expect(polished.truncated).not.toBe(true)
              expect(checkPolishOutput(raw.text, polished.text).ok).toBe(true)
              result = {
                releaseToReadyMs: performance.now() - released,
                releaseToTranscriptMs: transcribed - released,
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
                offlineStt: () => offline,
                runStt: (work, signal) => queue.submit('interactive', work, signal),
                audio: { start() {}, stop() {}, release() {} },
                injector: {
                  precheck: () => ({ ok: true }),
                  insert: () => ({ ok: true, method: 'paste' }),
                },
                settings: () => ({
                  language: 'en',
                  polishingLevel: level,
                  sttModelId: config.stt.modelId,
                  polishModelId: config.polish.modelId,
                  micDeviceId: null,
                  streamingRedecode: mode === 'redecode',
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
              const events = record.timings.events ?? []
              const releasedAt = events.find(
                (event) => event.stage === 'capture' && event.event === 'release',
              )?.atMs
              const transcribedAt = events
                .filter((event) => event.stage === 'stt' && event.event === 'completed')
                .at(-1)?.atMs
              result = {
                releaseToReadyMs: record.timings.releaseToPasteMs,
                releaseToTranscriptMs:
                  releasedAt !== undefined && transcribedAt !== undefined
                    ? Math.max(0, transcribedAt - releasedAt)
                    : null,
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
                releaseToTranscriptMs: result.releaseToTranscriptMs,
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
    await offline?.dispose()
  }
})
