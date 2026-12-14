import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createNullLogger } from '../src/main/logging'
import { UtteranceJournal } from '../src/main/store/journal'
import type { RescueInput } from '../src/main/store/rescue'

/**
 * The write-ahead journal: a dictation's audio on disk while it is in flight,
 * so a process that dies mid-dictation leaves something to rescue.
 */
let dir: string
let journal: UtteranceJournal
const meta = {
  ts: 1_700_000_000_000,
  appBundleId: 'com.example.app',
  appName: 'Example',
  appCategory: 'work' as const,
  sttModelId: 'whisper',
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'murmur-journal-'))
  journal = new UtteranceJournal({ directory: dir, log: createNullLogger() })
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function tone(samples: number): Float32Array {
  const out = new Float32Array(samples)
  for (let i = 0; i < samples; i++) out[i] = 0.5 * Math.sin(i / 10)
  return out
}

describe('the utterance journal', () => {
  it('leaves nothing behind for a dictation that ended normally', () => {
    const entry = journal.open(meta)
    entry.append(tone(1600))
    entry.discard()
    entry.discard()
    expect(readdirSync(dir)).toEqual([])
  })

  it('hands a dead process’s spool to the rescue store at the next launch', () => {
    const entry = journal.open(meta)
    for (let i = 0; i < 20; i++) entry.append(tone(1600)) // 2 s
    // …and the process dies here: no discard.

    const rescued: RescueInput[] = []
    const next = new UtteranceJournal({ directory: dir, log: createNullLogger() })
    expect(next.recover((item) => rescued.push(item))).toBe(1)

    expect(rescued).toHaveLength(1)
    expect(rescued[0]!.pcm!.length).toBe(32_000)
    expect(rescued[0]!.pcm![10]).toBeCloseTo(0.5 * Math.sin(1), 3)
    expect(rescued[0]).toMatchObject({ ts: meta.ts, appName: 'Example', appCategory: 'work' })
    expect(readdirSync(dir)).toEqual([])
  })

  it('lets a stray press go rather than offering it back', () => {
    journal.open(meta).append(tone(1600))
    const rescue = vi.fn()
    expect(journal.recover(rescue)).toBe(0)
    expect(rescue).not.toHaveBeenCalled()
    expect(readdirSync(dir)).toEqual([])
  })

  it('degrades to no journal rather than failing the dictation', () => {
    const blocked = new UtteranceJournal({
      directory: join(dir, 'missing', '\0bad'),
      log: createNullLogger(),
    })
    const entry = blocked.open(meta)
    expect(() => entry.append(tone(10))).not.toThrow()
    expect(() => entry.discard()).not.toThrow()
    expect(existsSync(join(dir, 'missing'))).toBe(false)
  })
})
