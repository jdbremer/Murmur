import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'

import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'

import { createLogger, type Logger } from '../logging'
import { currentVersion, LATEST_SCHEMA_VERSION, migrate, NewerSchemaError } from './migrations'

/**
 * Opening the history database, safely (PLAN §9, §15.2).
 *
 * The requirement is specific and worth restating, because it is the difference
 * between "an app with a database" and "an app that will not crash-loop on a
 * user's machine at 9am":
 *
 *  - **WAL mode**, so a reader never blocks the dictation loop's write;
 *  - **integrity check at boot**; a corrupt file is moved aside with a
 *    timestamped name and re-initialised, never surfaced as a crash;
 *  - **pre-migration backup** taken before any schema change, so a migration
 *    bug is recoverable by copying one file back.
 *
 * Nothing here is clever. It is all "the boring thing, actually done".
 */

export interface OpenDatabaseResult {
  db: DatabaseType
  /** Path the database was opened from. */
  path: string
  /** Set when a corrupt file was moved aside; the path it was moved to. */
  recoveredFrom: string | null
  /** Set when a migration ran; the backup taken beforehand. */
  backupPath: string | null
  appliedMigrations: string[]
  /**
   * Set when the file on disk could not be used *and was left untouched*: a
   * newer schema, or a transient error (locked, busy, disk full, no access).
   * The returned database is then in memory for this session only, so the app
   * runs, nothing on disk is moved aside, and the next launch tries the real
   * file again. The reason is for the user.
   */
  unavailable: string | null
}

export const DATABASE_FILE_NAME = 'murmur.db'

export interface OpenDatabaseOptions {
  log?: Logger
  /** Injected for tests; defaults to `Date.now`. */
  now?: () => number
}

export function openDatabase(path: string, options: OpenDatabaseOptions = {}): OpenDatabaseResult {
  const log = options.log ?? createLogger('db')
  const now = options.now ?? Date.now

  mkdirSync(dirname(path), { recursive: true })

  let recoveredFrom: string | null = null

  // Two ways a file can be unusable, and both must end in a clean re-init
  // rather than a crash loop (PLAN §15.2):
  //
  //  1. it is not a SQLite database at all — `PRAGMA journal_mode` throws
  //     "file is not a database" before anything else can run; or
  //  2. it is a database, but a damaged one — only `quick_check` sees that.
  //
  // The first is the case a naive "open then check integrity" misses, because
  // the open itself is what fails.
  let db: DatabaseType
  let opened: DatabaseType | null = null
  try {
    opened = openWithPragmas(path)
    db = opened
    const problem = checkIntegrity(db)
    if (problem) throw new CorruptDatabaseError(`integrity check failed: ${problem}`)
  } catch (error) {
    closeQuietly(opened)
    // Only a database that is actually damaged is moved aside. A busy or
    // locked file, a full disk or a permissions problem used to take the same
    // path — and a user's whole history vanished behind a quarantine name over
    // something that would have cleared by the next launch.
    if (!isCorruption(error)) return inMemory(path, describeUnavailable(error), log)
    log.error(`history database at ${path} is unusable; re-initialising:`, error)
    // Close before moving the file. Windows refuses to rename or unlink a file
    // that still has an open handle, so quarantine threw EBUSY and the app
    // crash-looped on exactly the corruption this path exists to survive.
    // POSIX lets you unlink an open file, which is why it went unnoticed.
    recoveredFrom = quarantineDatabase(path, now())
    db = openWithPragmas(path)
  }

  // Newer than this build: leave it exactly as it is. Checked before the
  // backup and the migration, which would otherwise have treated it as a
  // failed migration and quarantined it.
  if (currentVersion(db) > LATEST_SCHEMA_VERSION) {
    const version = currentVersion(db)
    closeQuietly(db)
    return inMemory(
      path,
      `Your history was saved by a newer version of Murmur (schema ${version}). ` +
        'Update Murmur to see it — nothing has been changed.',
      log,
    )
  }

  // Pre-migration backup, but only when there is something to migrate *and*
  // something to lose (version 0 means the file was just created).
  const from = currentVersion(db)
  let backupPath: string | null = null
  if (from > 0 && from < LATEST_SCHEMA_VERSION) {
    const candidate = `${path}.v${from}.${new Date(now()).toISOString().replace(/[:.]/g, '-')}.bak`
    // `VACUUM INTO` produces a consistent copy even with the WAL non-empty,
    // which a plain file copy would not.
    try {
      db.exec(`VACUUM INTO '${candidate.replaceAll("'", "''")}'`)
      backupPath = candidate
      log.info(`backed up schema v${from} to ${candidate}`)
    } catch (error) {
      // A full disk used to make this throw on every launch. Each migration
      // runs in its own transaction, so going ahead without the copy cannot
      // half-apply one; it only loses the belt to the braces.
      log.warn('could not back up before migrating; continuing without a backup:', error)
    }
  }

  let appliedMigrations: string[]
  try {
    appliedMigrations = migrate(db).applied
  } catch (error) {
    if (error instanceof NewerSchemaError) {
      closeQuietly(db)
      return inMemory(path, error.message, log)
    }
    // A migration that throws leaves a database this build cannot use. Treat it
    // exactly like corruption: move aside, start clean, keep the old file.
    log.error('migration failed:', error)
    // Same Windows constraint as above: the handle goes before the file moves.
    closeQuietly(db)
    recoveredFrom = quarantineDatabase(path, now())
    db = openWithPragmas(path)
    appliedMigrations = migrate(db).applied
  }

  if (appliedMigrations.length > 0) log.info(`applied migrations: ${appliedMigrations.join(', ')}`)

  return { db, path, recoveredFrom, backupPath, appliedMigrations, unavailable: null }
}

class CorruptDatabaseError extends Error {
  override readonly name = 'CorruptDatabaseError'
}

/** SQLite's own word that the file is damaged, or not a database at all. */
function isCorruption(error: unknown): boolean {
  if (error instanceof CorruptDatabaseError) return true
  const code = (error as { code?: unknown } | null)?.code
  return code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB'
}

function describeUnavailable(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  const detail = typeof code === 'string' ? code : error instanceof Error ? error.message : ''
  return (
    `Murmur could not open your history${detail ? ` (${detail})` : ''}. ` +
    'It has not been changed; dictations this session will not be saved to it. Restart Murmur to try again.'
  )
}

/**
 * A working, empty, in-memory database for this session, standing in for a
 * file that must not be touched. The app keeps working; History is empty
 * until the next launch can open the real one.
 */
function inMemory(path: string, reason: string, log: Logger): OpenDatabaseResult {
  log.error(`history database left untouched: ${reason}`)
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  const appliedMigrations = migrate(db).applied
  return { db, path, recoveredFrom: null, backupPath: null, appliedMigrations, unavailable: reason }
}

function openWithPragmas(path: string): DatabaseType {
  const db = new Database(path)
  try {
    // WAL: concurrent reads during a write, and no reader/writer stalls in the
    // dictation loop (PLAN §15.2).
    // First, so the pragmas below wait out another connection's lock rather
    // than failing on it — a SQLITE_BUSY here used to look like corruption.
    db.pragma('busy_timeout = 5000')
    db.pragma('journal_mode = WAL')
    // NORMAL is the documented companion to WAL: durable across app crashes,
    // and only at risk from an OS-level power loss, which history rows survive
    // losing far better than the app survives an fsync per insert.
    db.pragma('synchronous = NORMAL')
    db.pragma('foreign_keys = ON')
    return db
  } catch (error) {
    // "file is not a database" surfaces here, at the first pragma, not from the
    // constructor — so the file is already open and the handle would leak. It
    // has to be closed or Windows cannot move the file aside afterwards.
    closeQuietly(db)
    throw error
  }
}

/** Close a handle we are about to abandon; a failure here changes nothing. */
function closeQuietly(db: DatabaseType | null): void {
  if (db === null) return
  try {
    db.close()
  } catch {
    /* already closed, or never fully opened */
  }
}

/** `null` when healthy, otherwise the first problem SQLite reported. */
/**
 * `quick` (the default, and what boot runs) is `PRAGMA quick_check`: it
 * verifies every page and the b-tree structure but skips cross-checking
 * indexes against their tables — O(N) rather than O(N log N), and the part
 * that matters for "can this file be opened and read". A full
 * `integrity_check` on every launch, synchronously before any window,
 * grew with the history and delayed every start (audit #39).
 */
export function checkIntegrity(db: DatabaseType, mode: 'quick' | 'full' = 'quick'): string | null {
  const pragma = mode === 'quick' ? 'quick_check' : 'integrity_check'
  try {
    const rows = db.pragma(pragma) as Record<string, string | undefined>[]
    const first = rows[0]?.[pragma]
    return first === 'ok' ? null : (first ?? 'unknown integrity failure')
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * Move a bad database (and its WAL sidecars) aside, returning the new path.
 *
 * The file is *kept*, not deleted: a user's dictation history is not ours to
 * throw away, and a support request can still recover rows from it.
 */
function quarantineDatabase(path: string, now: number): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const target = `${path}.corrupt-${stamp}`
  try {
    renameSync(path, target)
  } catch {
    // Rename can fail across devices; fall back to copy-then-remove.
    copyFileSync(path, target)
    rmSync(path, { force: true })
  }
  // The -wal/-shm files belong to the old database and would confuse the new one.
  for (const suffix of ['-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true })
  }
  return target
}

/** `<userData>/murmur.db`. */
export function databasePath(userDataPath: string): string {
  return join(userDataPath, DATABASE_FILE_NAME)
}

/** True when a database file already exists at `path`. */
export function databaseExists(path: string): boolean {
  return existsSync(path)
}
