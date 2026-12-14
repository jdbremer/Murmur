import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { Database } from 'better-sqlite3'

import {
  AppCategorySchema,
  DictationErrorCodeSchema,
  type AppCategory,
  type DictationErrorCode,
  type RescuedDictation,
} from '@murmur/shared'

import { AUDIO } from '../config'
import { encodeWav, WAV_HEADER_BYTES } from '../engines/stt/wav'
import { createLogger, type Logger } from '../logging'

/**
 * Dictations that failed after the user had spoken (PLAN §15.1, "no dead
 * ends", extended to the user's words).
 *
 * Before this, every failure path in the dictation loop ended in
 * `#buffer.clear()`, and history was written only once text had landed. A
 * timeout on a long dictation, a sidecar that crashed mid-request, a quit
 * while polishing, a paste refused by a secure field: each threw away the
 * audio and anything recognised so far, and left no trace that it had.
 *
 * What is kept: the audio as a 16-bit WAV beside the database, and whatever
 * text existed. The Hub offers "Transcribe again", which runs the audio
 * through the file transcriber and saves the result as an ordinary history
 * row. Rescues expire after {@link RESCUE_MAX_AGE_MS}; they are a safety net,
 * not a second history.
 *
 * Every method that can be reached from a failure path swallows its own
 * errors. Rescuing must never be the second failure.
 */

export const RESCUE_DIRECTORY = 'rescued'
export const RESCUE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
/** Beyond this many, the oldest go first; a crash loop must not fill the disk. */
export const RESCUE_MAX_ITEMS = 50

export interface RescueInput {
  ts: number
  reason: DictationErrorCode
  message: string
  text: string | null
  pcm: Float32Array | null
  appBundleId: string | null
  appName: string | null
  appCategory: AppCategory
  sttModelId: string | null
}

interface Row {
  id: string
  ts: number
  reason: string
  message: string
  text: string | null
  audio_file: string | null
  duration_ms: number
  app_bundle_id: string | null
  app_name: string | null
  app_category: string
  stt_model: string | null
}

export interface RescueStoreOptions {
  db: Database
  /** Where audio files go: `<userData>/rescued`. */
  directory: string
  log?: Logger
  now?: () => number
}

export class RescueStore {
  readonly #db: Database
  readonly #directory: string
  readonly #log: Logger
  readonly #now: () => number
  readonly #listeners = new Set<() => void>()

  constructor(options: RescueStoreOptions) {
    this.#db = options.db
    this.#directory = options.directory
    this.#log = options.log ?? createLogger('rescue')
    this.#now = options.now ?? Date.now
  }

  /** Called after every change, so the Hub's list follows without polling. */
  onChanged(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Keep a failed dictation. Returns its id, or `null` when there was nothing
   * worth keeping or the write itself failed — which is logged, never thrown.
   */
  save(input: RescueInput): string | null {
    const text = input.text?.trim() ? input.text.trim() : null
    const pcm = input.pcm && input.pcm.length >= minSamples() ? input.pcm : null
    if (!text && !pcm) return null

    const id = randomUUID()
    let audioFile: string | null = null
    try {
      if (pcm) {
        mkdirSync(this.#directory, { recursive: true })
        audioFile = `${id}.wav`
        writeFileSync(join(this.#directory, audioFile), encodeWav(pcm, AUDIO.sampleRate))
      }
      this.#db
        .prepare(
          `INSERT INTO rescued_dictations
             (id, ts, reason, message, text, audio_file, duration_ms,
              app_bundle_id, app_name, app_category, stt_model)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.ts,
          input.reason,
          input.message,
          text,
          audioFile,
          pcm ? Math.round((pcm.length * 1000) / AUDIO.sampleRate) : 0,
          input.appBundleId,
          input.appName,
          input.appCategory,
          input.sttModelId,
        )
    } catch (error) {
      this.#log.error('could not keep the failed dictation:', error)
      if (audioFile) rmSync(join(this.#directory, audioFile), { force: true })
      return null
    }
    this.#log.info(
      `kept a failed dictation (${input.reason}): ${pcm ? `${pcm.length} samples` : 'no audio'}` +
        `${text ? ', with text' : ''}`,
    )
    this.#enforceLimit()
    this.#emit()
    return id
  }

  list(): RescuedDictation[] {
    try {
      const rows = this.#db
        .prepare(`SELECT * FROM rescued_dictations ORDER BY ts DESC`)
        .all() as Row[]
      return rows.map(toRescued)
    } catch (error) {
      this.#log.error('could not list failed dictations:', error)
      return []
    }
  }

  get(id: string): (RescuedDictation & { appBundleId: string | null }) | null {
    const row = this.#row(id)
    return row ? { ...toRescued(row), appBundleId: row.app_bundle_id } : null
  }

  /** The kept audio as Float32 PCM at 16 kHz, or `null` when there is none. */
  audio(id: string): Float32Array | null {
    const row = this.#row(id)
    if (!row?.audio_file) return null
    try {
      return decodeWav16(readFileSync(join(this.#directory, row.audio_file)))
    } catch (error) {
      this.#log.warn('could not read the kept audio:', error)
      return null
    }
  }

  remove(id: string): void {
    const row = this.#row(id)
    if (!row) return
    this.#db.prepare(`DELETE FROM rescued_dictations WHERE id = ?`).run(id)
    if (row.audio_file) rmSync(join(this.#directory, row.audio_file), { force: true })
    this.#emit()
  }

  /**
   * Drop rescues past their age, and audio files no row points at (a crash
   * between the file write and the insert). Run at boot.
   */
  prune(): void {
    try {
      const cutoff = this.#now() - RESCUE_MAX_AGE_MS
      const expired = this.#db
        .prepare(`SELECT * FROM rescued_dictations WHERE ts < ?`)
        .all(cutoff) as Row[]
      for (const row of expired) this.remove(row.id)

      const known = new Set(
        (
          this.#db
            .prepare(`SELECT audio_file FROM rescued_dictations WHERE audio_file IS NOT NULL`)
            .all() as { audio_file: string }[]
        ).map((row) => row.audio_file),
      )
      let files: string[] = []
      try {
        files = readdirSync(this.#directory)
      } catch {
        return // no directory yet
      }
      for (const file of files) {
        if (!known.has(basename(file))) rmSync(join(this.#directory, file), { force: true })
      }
    } catch (error) {
      this.#log.warn('could not prune failed dictations:', error)
    }
  }

  #row(id: string): Row | null {
    try {
      return (
        (this.#db.prepare(`SELECT * FROM rescued_dictations WHERE id = ?`).get(id) as
          Row | undefined) ?? null
      )
    } catch {
      return null
    }
  }

  #enforceLimit(): void {
    try {
      const surplus = this.#db
        .prepare(`SELECT id FROM rescued_dictations ORDER BY ts DESC LIMIT -1 OFFSET ?`)
        .all(RESCUE_MAX_ITEMS) as { id: string }[]
      for (const row of surplus) this.remove(row.id)
    } catch (error) {
      this.#log.warn('could not trim failed dictations:', error)
    }
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try {
        listener()
      } catch {
        /* a listener's failure is its own */
      }
    }
  }
}

function minSamples(): number {
  return Math.round((AUDIO.minUtteranceMs * AUDIO.sampleRate) / 1000)
}

function toRescued(row: Row): RescuedDictation {
  const reason = DictationErrorCodeSchema.safeParse(row.reason)
  const category = AppCategorySchema.safeParse(row.app_category)
  return {
    id: row.id,
    ts: row.ts,
    reason: reason.success ? reason.data : 'unknown',
    message: row.message,
    text: row.text,
    hasAudio: row.audio_file !== null,
    durationMs: row.duration_ms,
    appName: row.app_name,
    appCategory: category.success ? category.data : 'other',
  }
}

/** The inverse of `encodeWav`, for the files this module wrote. */
export function decodeWav16(buffer: Buffer): Float32Array {
  const samples = Math.max(0, Math.floor((buffer.length - WAV_HEADER_BYTES) / 2))
  const pcm = new Float32Array(samples)
  for (let index = 0; index < samples; index += 1) {
    const value = buffer.readInt16LE(WAV_HEADER_BYTES + index * 2)
    pcm[index] = value < 0 ? value / 0x8000 : value / 0x7fff
  }
  return pcm
}
