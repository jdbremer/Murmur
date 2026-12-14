import { randomUUID } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

import { AppCategorySchema, type AppCategory } from '@murmur/shared'

import { createLogger, type Logger } from '../logging'
import type { RescueInput } from './rescue'

/**
 * The write-ahead journal for a dictation in progress (audit structural
 * change 1).
 *
 * The rescue store keeps the words of a dictation that *failed* — but only
 * when the process is alive to run the failure path. A crash, a force-quit, a
 * kernel panic or a power cut mid-dictation left nothing: the audio lived in
 * memory and went with the process. A long hands-free take is exactly the
 * kind of dictation that is mid-flight when that happens.
 *
 * So the audio is spooled to disk as it arrives, beside a small metadata
 * file. A dictation that ends in any handled way — landed, failed into the
 * rescue store, cancelled, heard nothing — discards its spool. Whatever is
 * still on disk at the next launch belonged to a process that died, and is
 * handed to the rescue store so the Hub offers "Transcribe again".
 *
 * Frames are written as 16-bit PCM (half the size of the float stream, the
 * same precision the rescue WAV keeps) with plain `writeSync` on a descriptor
 * held open for the dictation: about 3 KB per 100 ms frame, which costs
 * microseconds and survives the process dying between frames. Nothing here
 * may throw into the dictation loop — a full disk degrades to "no journal",
 * never to a failed dictation.
 */

export const JOURNAL_DIRECTORY = 'utterances'

export interface JournalMeta {
  ts: number
  appBundleId: string | null
  appName: string | null
  appCategory: AppCategory
  sttModelId: string | null
}

export interface JournalEntry {
  append(frame: Float32Array): void
  /** The dictation ended in a handled way; forget it. Idempotent. */
  discard(): void
}

const NOOP_ENTRY: JournalEntry = { append: () => undefined, discard: () => undefined }

/** Below this, a leftover spool is a stray press, not words worth offering back. */
const MIN_RECOVER_SAMPLES = 16_000 // one second at 16 kHz

export class UtteranceJournal {
  readonly #directory: string
  readonly #log: Logger

  constructor(options: { directory: string; log?: Logger }) {
    this.#directory = options.directory
    this.#log = options.log ?? createLogger('journal')
  }

  /** Start spooling a dictation. Never throws; a failure returns a no-op entry. */
  open(meta: JournalMeta): JournalEntry {
    const id = randomUUID()
    const pcmPath = join(this.#directory, `${id}.pcm`)
    const metaPath = join(this.#directory, `${id}.json`)
    let fd: number | null
    try {
      mkdirSync(this.#directory, { recursive: true })
      writeFileSync(metaPath, JSON.stringify(meta))
      fd = openSync(pcmPath, 'a')
    } catch (error) {
      this.#log.warn('could not open the dictation journal; continuing without it:', error)
      try {
        rmSync(metaPath, { force: true })
      } catch {
        /* nothing was written */
      }
      return NOOP_ENTRY
    }

    const log = this.#log
    let done = false
    return {
      append(frame) {
        if (done || fd === null) return
        try {
          writeSync(fd, toInt16(frame))
        } catch (error) {
          log.warn('journal write failed; no longer spooling this dictation:', error)
          try {
            closeSync(fd)
          } catch {
            /* already gone */
          }
          fd = null
        }
      },
      discard() {
        if (done) return
        done = true
        try {
          if (fd !== null) closeSync(fd)
        } catch {
          /* already gone */
        }
        fd = null
        try {
          rmSync(pcmPath, { force: true })
          rmSync(metaPath, { force: true })
        } catch (error) {
          log.warn('could not delete a finished journal entry:', error)
        }
      },
    }
  }

  /**
   * Hand every spool a dead process left behind to `rescue`, then delete it.
   * Run once at boot, before any dictation can open a new entry.
   */
  recover(rescue: (input: RescueInput) => unknown): number {
    let entries: string[]
    try {
      entries = readdirSync(this.#directory)
    } catch {
      return 0
    }
    let recovered = 0
    for (const name of entries) {
      if (!name.endsWith('.pcm')) continue
      const id = name.slice(0, -'.pcm'.length)
      const pcmPath = join(this.#directory, name)
      const metaPath = join(this.#directory, `${id}.json`)
      try {
        const bytes = readFileSync(pcmPath)
        const pcm = fromInt16(bytes)
        if (pcm.length >= MIN_RECOVER_SAMPLES) {
          const meta = readMeta(metaPath)
          rescue({
            ts: meta.ts,
            reason: 'unknown',
            message: 'Murmur closed before this dictation finished.',
            text: null,
            pcm,
            appBundleId: meta.appBundleId,
            appName: meta.appName,
            appCategory: meta.appCategory,
            sttModelId: meta.sttModelId,
          })
          recovered += 1
        }
      } catch (error) {
        this.#log.warn('could not recover a journaled dictation:', error)
      }
      rmSync(pcmPath, { force: true })
      rmSync(metaPath, { force: true })
    }
    // Metadata whose audio never got a frame.
    for (const name of entries) {
      if (name.endsWith('.json')) {
        const id = name.slice(0, -'.json'.length)
        if (!entries.includes(`${id}.pcm`)) rmSync(join(this.#directory, name), { force: true })
      }
    }
    if (recovered > 0) this.#log.info(`recovered ${recovered} dictation(s) interrupted by a quit`)
    return recovered
  }
}

function toInt16(frame: Float32Array): Buffer {
  const out = Buffer.alloc(frame.length * 2)
  for (let i = 0; i < frame.length; i++) {
    const s = Math.max(-1, Math.min(1, frame[i]!))
    out.writeInt16LE(Math.round(s < 0 ? s * 0x8000 : s * 0x7fff), i * 2)
  }
  return out
}

function fromInt16(bytes: Buffer): Float32Array {
  const samples = Math.floor(bytes.length / 2)
  const out = new Float32Array(samples)
  for (let i = 0; i < samples; i++) {
    const s = bytes.readInt16LE(i * 2)
    out[i] = s < 0 ? s / 0x8000 : s / 0x7fff
  }
  return out
}

function readMeta(path: string): JournalMeta {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<JournalMeta>
    const category = AppCategorySchema.safeParse(raw.appCategory)
    return {
      ts: typeof raw.ts === 'number' ? raw.ts : Date.now(),
      appBundleId: typeof raw.appBundleId === 'string' ? raw.appBundleId : null,
      appName: typeof raw.appName === 'string' ? raw.appName : null,
      appCategory: category.success ? category.data : 'other',
      sttModelId: typeof raw.sttModelId === 'string' ? raw.sttModelId : null,
    }
  } catch {
    return {
      ts: Date.now(),
      appBundleId: null,
      appName: null,
      appCategory: 'other',
      sttModelId: null,
    }
  }
}
