import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from 'better-sqlite3'

import { createNullLogger } from '../src/main/logging'
import { databasePath, openDatabase } from '../src/main/store/db'
import {
  RESCUE_MAX_AGE_MS,
  RESCUE_MAX_ITEMS,
  RescueStore,
  type RescueInput,
} from '../src/main/store/rescue'
import { speechLike } from './helpers/pcm'

/**
 * The safety net under every dictation failure: what it keeps has to come back
 * out intact, and it must not grow without bound.
 */

const log = createNullLogger()
let directory: string
let db: Database
let now = Date.parse('2026-12-13T12:00:00Z')
let store: RescueStore

function input(overrides: Partial<RescueInput> = {}): RescueInput {
  return {
    ts: now,
    reason: 'timeout',
    message: 'That took too long — try again',
    text: 'ship it on',
    pcm: speechLike(2_000),
    appBundleId: 'com.tinyspeck.slackmacgap',
    appName: 'Slack',
    appCategory: 'work',
    sttModelId: 'parakeet',
    ...overrides,
  }
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'murmur-rescue-'))
  db = openDatabase(databasePath(directory), { log }).db
  store = new RescueStore({ db, directory: join(directory, 'rescued'), log, now: () => now })
})

afterEach(() => {
  db.close()
  rmSync(directory, { recursive: true, force: true })
})

describe('RescueStore', () => {
  it('keeps the audio and text of a failed dictation, and gives the audio back', () => {
    const pcm = speechLike(2_000)
    const id = store.save(input({ pcm }))!

    const [item] = store.list()
    expect(item).toMatchObject({
      id,
      reason: 'timeout',
      text: 'ship it on',
      hasAudio: true,
      durationMs: 2_000,
      appName: 'Slack',
    })
    const audio = store.audio(id)!
    expect(audio.length).toBe(pcm.length)
    // 16-bit round trip: within one quantisation step.
    expect(Math.abs(audio[100]! - pcm[100]!)).toBeLessThan(1 / 16_000)
  })

  it('keeps text alone when there is no audio, and nothing when there is neither', () => {
    expect(store.save(input({ pcm: null }))).not.toBeNull()
    expect(store.save(input({ pcm: null, text: '  ' }))).toBeNull()
    expect(store.list()).toHaveLength(1)
    expect(store.list()[0]!.hasAudio).toBe(false)
  })

  it('removes the row and its file together', () => {
    const id = store.save(input())!
    expect(readdirSync(join(directory, 'rescued'))).toHaveLength(1)
    store.remove(id)
    expect(store.list()).toHaveLength(0)
    expect(readdirSync(join(directory, 'rescued'))).toHaveLength(0)
  })

  it('prunes expired rescues and audio no row points at', () => {
    store.save(input({ ts: now - RESCUE_MAX_AGE_MS - 1 }))
    const keep = store.save(input())!
    writeFileSync(join(directory, 'rescued', 'orphan.wav'), 'x')

    store.prune()

    expect(store.list().map((item) => item.id)).toEqual([keep])
    expect(existsSync(join(directory, 'rescued', 'orphan.wav'))).toBe(false)
  })

  it('keeps at most a bounded number, dropping the oldest', () => {
    for (let index = 0; index < RESCUE_MAX_ITEMS + 3; index += 1) {
      store.save(input({ ts: now + index, pcm: null, text: `take ${index}` }))
    }
    const items = store.list()
    expect(items).toHaveLength(RESCUE_MAX_ITEMS)
    expect(items.at(-1)!.text).toBe('take 3')
  })

  it('tells listeners when the list changes', () => {
    let changes = 0
    store.onChanged(() => (changes += 1))
    const id = store.save(input())!
    store.remove(id)
    expect(changes).toBe(2)
    now += 0
  })
})
