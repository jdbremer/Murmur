import type { Database } from 'better-sqlite3'

import {
  DictationErrorCodeSchema,
  FailureStageSchema,
  type DictationErrorCode,
  type FailureRow,
  type FailureStage,
  type Reliability,
} from '@murmur/shared'

import { createLogger, scrubSecrets, type Logger } from '../logging'

/**
 * The failure log behind the Reliability panel (audit Phase 4).
 *
 * One row per dictation that ended in an error, holding no words: the stage
 * it died in, the error code, the engine, and the short message the pill
 * showed (scrubbed, and capped — engine errors can be long). A cancel is the
 * user's choice, not a failure, and is never recorded.
 *
 * Like the rescue store, every method reachable from a failure path swallows
 * its own errors: recording a failure must never be the second failure.
 */

export const FAILURE_WINDOW_DAYS = 30
/** Rows older than this go; long enough to compare one release with the last. */
export const FAILURE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
const DETAIL_MAX_CHARS = 200
const DAY_MS = 24 * 60 * 60 * 1000

export interface FailureInput {
  ts: number
  stage: FailureStage
  code: DictationErrorCode
  engine: string | null
  detail: string
}

interface Row {
  ts: number
  stage: string
  code: string
  engine: string | null
  detail: string
}

export class FailureLog {
  readonly #db: Database
  readonly #log: Logger
  readonly #now: () => number

  constructor(db: Database, options: { log?: Logger; now?: () => number } = {}) {
    this.#db = db
    this.#log = options.log ?? createLogger('failures')
    this.#now = options.now ?? (() => Date.now())
  }

  record(failure: FailureInput): void {
    if (failure.code === 'cancelled') return
    try {
      this.#db
        .prepare(
          `INSERT INTO dictation_failures (ts, stage, code, engine, detail)
           VALUES (@ts, @stage, @code, @engine, @detail)`,
        )
        .run({
          ...failure,
          detail: scrubSecrets(failure.detail).slice(0, DETAIL_MAX_CHARS),
        })
      this.#db
        .prepare(`DELETE FROM dictation_failures WHERE ts < ?`)
        .run(this.#now() - FAILURE_MAX_AGE_MS)
    } catch (error) {
      this.#log.warn('could not record a failure:', error)
    }
  }

  /** The most recent failures, newest first. */
  recent(limit = 20): FailureRow[] {
    try {
      const rows = this.#db
        .prepare(
          `SELECT ts, stage, code, engine, detail FROM dictation_failures
           ORDER BY ts DESC, id DESC LIMIT ?`,
        )
        .all(limit) as Row[]
      return rows.flatMap((row) => {
        const stage = FailureStageSchema.safeParse(row.stage)
        const code = DictationErrorCodeSchema.safeParse(row.code)
        if (!stage.success || !code.success) return []
        return [
          {
            ts: row.ts,
            stage: stage.data,
            code: code.data,
            engine: row.engine,
            detail: row.detail,
          },
        ]
      })
    } catch (error) {
      this.#log.warn('could not read the failure log:', error)
      return []
    }
  }

  /** Failures, and dictations that landed, over the last `days`. */
  summary(days = FAILURE_WINDOW_DAYS): Reliability {
    const since = this.#now() - days * DAY_MS
    const empty: Reliability = {
      days,
      dictations: 0,
      failures: 0,
      noSpeech: 0,
      byStage: [],
      byCode: [],
      recent: [],
    }
    try {
      const dictations = (
        this.#db.prepare(`SELECT COUNT(*) AS n FROM dictations WHERE ts >= ?`).get(since) as {
          n: number
        }
      ).n
      const codes = this.#db
        .prepare(
          `SELECT code, COUNT(*) AS n FROM dictation_failures WHERE ts >= ?
           GROUP BY code ORDER BY n DESC`,
        )
        .all(since) as { code: string; n: number }[]
      const stages = this.#db
        .prepare(
          `SELECT stage, COUNT(*) AS n FROM dictation_failures
           WHERE ts >= ? AND code <> 'no-speech'
           GROUP BY stage ORDER BY n DESC`,
        )
        .all(since) as { stage: string; n: number }[]

      const byCode = codes.flatMap((row) => {
        const code = DictationErrorCodeSchema.safeParse(row.code)
        return code.success ? [{ code: code.data, count: row.n }] : []
      })
      const noSpeech = byCode.find((row) => row.code === 'no-speech')?.count ?? 0
      return {
        days,
        dictations,
        failures: byCode.reduce((sum, row) => sum + row.count, 0) - noSpeech,
        noSpeech,
        byStage: stages.flatMap((row) => {
          const stage = FailureStageSchema.safeParse(row.stage)
          return stage.success ? [{ stage: stage.data, count: row.n }] : []
        }),
        byCode: byCode.filter((row) => row.code !== 'no-speech'),
        recent: this.recent(10).filter((row) => row.ts >= since && row.code !== 'no-speech'),
      }
    } catch (error) {
      this.#log.warn('could not summarise the failure log:', error)
      return empty
    }
  }
}
