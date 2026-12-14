import SQLite, { type Database } from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SettingsSchema } from '@murmur/shared'

import { buildDiagnosticReport, safeSettings } from '../src/main/diagnostics'
import { createNullLogger } from '../src/main/logging'
import { FailureLog } from '../src/main/store/failures'
import { migrate } from '../src/main/store/migrations'

/**
 * The failure log and the diagnostic report (audit Phase 4). Neither may ever
 * hold the user's words.
 */
const DAY = 24 * 60 * 60 * 1000
const NOW = 1_800_000_000_000
let db: Database
let failures: FailureLog

beforeEach(() => {
  db = new SQLite(':memory:')
  migrate(db)
  failures = new FailureLog(db, { log: createNullLogger(), now: () => NOW })
})

afterEach(() => db.close())

function dictation(ts: number): void {
  db.prepare(
    `INSERT INTO dictations (id, ts, raw_text, app_category, duration_ms, stt_model)
     VALUES (?, ?, 'x', 'other', 0, 'm')`,
  ).run(String(Math.random()), ts)
}

describe('the failure log', () => {
  it('summarises failures by stage and code over the window', () => {
    dictation(NOW - DAY)
    dictation(NOW - 2 * DAY)
    dictation(NOW - 40 * DAY) // outside the window
    failures.record({
      ts: NOW - DAY,
      stage: 'transcribing',
      code: 'timeout',
      engine: 'whisper-cpp',
      detail: 'Took too long',
    })
    failures.record({
      ts: NOW - DAY,
      stage: 'polishing',
      code: 'timeout',
      engine: 'llama-cpp',
      detail: 'Took too long',
    })
    failures.record({
      ts: NOW - DAY,
      stage: 'transcribing',
      code: 'no-speech',
      engine: null,
      detail: "Didn't catch that",
    })
    failures.record({
      ts: NOW - 40 * DAY,
      stage: 'inserting',
      code: 'insert-failed',
      engine: null,
      detail: '',
    })

    const summary = failures.summary()
    expect(summary.dictations).toBe(2)
    expect(summary.failures).toBe(2)
    expect(summary.noSpeech).toBe(1)
    expect(summary.byCode).toEqual([{ code: 'timeout', count: 2 }])
    expect(summary.byStage).toEqual(
      expect.arrayContaining([
        { stage: 'transcribing', count: 1 },
        { stage: 'polishing', count: 1 },
      ]),
    )
    expect(summary.recent.every((row) => row.code !== 'no-speech')).toBe(true)
  })

  it('never records a cancel, and scrubs and caps the detail', () => {
    failures.record({ ts: NOW, stage: 'listening', code: 'cancelled', engine: null, detail: '' })
    failures.record({
      ts: NOW,
      stage: 'transcribing',
      code: 'stt-failed',
      engine: 'external',
      detail: `Authorization: Bearer sk-secret ${'x'.repeat(500)}`,
    })
    const rows = failures.recent()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.detail).not.toContain('sk-secret')
    expect(rows[0]!.detail.length).toBeLessThanOrEqual(200)
  })

  it('prunes rows past ninety days', () => {
    failures.record({
      ts: NOW - 100 * DAY,
      stage: 'inserting',
      code: 'insert-failed',
      engine: null,
      detail: '',
    })
    failures.record({
      ts: NOW,
      stage: 'inserting',
      code: 'insert-failed',
      engine: null,
      detail: '',
    })
    expect(failures.recent()).toHaveLength(1)
  })
})

describe('the diagnostic report', () => {
  it('leaves out endpoints and anything that is not allowlisted', async () => {
    const settings = SettingsSchema.parse({
      sttEndpoint: { baseUrl: 'https://example.test/v1', apiKey: 'secret', model: 'm' },
    })
    const safe = safeSettings(settings)
    expect(safe['sttEndpointConfigured']).toBe(true)
    expect(JSON.stringify(safe)).not.toContain('example.test')

    const report = await buildDiagnosticReport({
      app: { version: '0.7.0', electron: '43', chrome: '1', node: '24' },
      os: { platform: 'darwin', arch: 'arm64', release: '27', cpus: 8, memoryGb: 16 },
      settings,
      engines: {} as never,
      reliability: failures.summary(),
      failures: failures.recent(),
      logDirectory: null,
    })
    expect(report).toContain('"version": "0.7.0"')
    expect(report).not.toContain('secret')
  })
})
