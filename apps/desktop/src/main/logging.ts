/**
 * The main process's logger (PLAN §10.1, §15.3).
 *
 * Two rules, both enforced here rather than remembered at call sites:
 *
 *  1. **Transcript content never reaches a log.** Anything that might be user
 *     speech goes through {@link redact}, which reports a length and a hash
 *     prefix instead of the words. Verbose logging is opt-in via
 *     `MURMUR_LOG_TRANSCRIPTS=1` and is documented as a debugging aid only.
 *  2. **Secrets never reach a log.** Sidecar bearer tokens and any
 *     `Authorization` header value are scrubbed from every string we print,
 *     including the ones that arrive inside an error message from `fetch`.
 *
 * Deliberately tiny and dependency-free: it is imported by the sidecar
 * managers, the downloader and the orchestrator, all of which run before
 * anything else is up.
 */

import { createHash } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  type WriteStream,
} from 'node:fs'
import { join } from 'node:path'
import { inspect } from 'node:util'

const TRANSCRIPTS_ALLOWED = process.env['MURMUR_LOG_TRANSCRIPTS'] === '1'

/** Patterns that must never survive into a log line. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi,
  /(authorization["'\s:=]+)[^\s"',}]+/gi,
  /([?&](?:api_?key|token|access_token)=)[^&\s"']+/gi,
]

/**
 * Replace user speech with a non-reversible descriptor.
 *
 * The hash prefix is enough to tell "the same transcript came back twice" apart
 * from "two different transcripts" while debugging, without storing the words.
 */
export function redact(text: string | null | undefined): string {
  if (text === null || text === undefined) return '<none>'
  if (TRANSCRIPTS_ALLOWED) return JSON.stringify(text)
  if (text.length === 0) return '<empty>'
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 8)
  return `<${text.length} chars, sha256:${digest}>`
}

/** Strip anything secret-shaped from an arbitrary string. */
export function scrubSecrets(value: string): string {
  let out = value
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, prefix: string) => `${prefix}<redacted>`)
  }
  return out
}

function format(value: unknown): unknown {
  if (typeof value === 'string') return scrubSecrets(value)
  if (value instanceof Error) return scrubSecrets(`${value.name}: ${value.message}`)
  return value
}

export interface Logger {
  debug(message: string, ...rest: unknown[]): void
  info(message: string, ...rest: unknown[]): void
  warn(message: string, ...rest: unknown[]): void
  error(message: string, ...rest: unknown[]): void
  /** A sub-logger with an extra tag, e.g. `createLogger('stt').child('whisper')`. */
  child(tag: string): Logger
}

const DEBUG_ENABLED = process.env['MURMUR_DEBUG'] === '1'

// ---------------------------------------------------------------------------
// The log file
// ---------------------------------------------------------------------------

/**
 * A rotating file under the OS log directory (audit, Phase 4).
 *
 * Packaged builds used to log to stdout only — which nobody launching from the
 * Dock or Start menu ever sees — so a field report came with no evidence at
 * all. Every line the logger prints is now also appended here, after the same
 * scrubbing, so the file holds no more than the console would.
 *
 * Asynchronous on purpose (a WriteStream, never appendFileSync): a log line
 * must never stall the main process, which also drives the hotkey and paste.
 */
export interface LogFileOptions {
  /** Rotate past this size. */
  maxBytes?: number
  /** Rotated files kept besides the live one. */
  keep?: number
  now?: () => Date
}

export const LOG_FILE_NAME = 'murmur.log'

class LogFile {
  readonly #dir: string
  readonly #maxBytes: number
  readonly #keep: number
  readonly #now: () => Date
  #stream: WriteStream | null = null
  #bytes = 0

  constructor(dir: string, options: LogFileOptions) {
    this.#dir = dir
    this.#maxBytes = options.maxBytes ?? 5 * 1024 * 1024
    this.#keep = options.keep ?? 3
    this.#now = options.now ?? (() => new Date())
    mkdirSync(dir, { recursive: true })
    const live = this.path
    this.#bytes = existsSync(live) ? statSync(live).size : 0
    if (this.#bytes >= this.#maxBytes) this.#rotate()
    this.#open()
  }

  get path(): string {
    return join(this.#dir, LOG_FILE_NAME)
  }

  write(level: string, prefix: string, message: string, rest: readonly unknown[]): void {
    if (!this.#stream) return
    const tail = rest.map((value) =>
      typeof value === 'string'
        ? value
        : scrubSecrets(inspect(value, { depth: 3, breakLength: Infinity })),
    )
    const line = [this.#now().toISOString(), level, prefix, message, ...tail].join(' ') + '\n'
    this.#bytes += Buffer.byteLength(line)
    this.#stream.write(line)
    if (this.#bytes >= this.#maxBytes) {
      this.#stream.end()
      this.#stream = null
      this.#rotate()
      this.#open()
    }
  }

  close(): Promise<void> {
    const stream = this.#stream
    this.#stream = null
    if (!stream) return Promise.resolve()
    return new Promise((resolve) => stream.end(resolve))
  }

  #open(): void {
    // The descriptor is opened here, synchronously — once at start and once
    // per rotation. Left to the stream it opens a tick later, and a rotation
    // in between renamed a file that did not exist yet. Pending writes on a
    // rotated stream follow its inode into murmur.1.log, which is right.
    this.#stream = createWriteStream('', { fd: openSync(this.path, 'a') })
    // A full disk or a revoked folder must not take the app down with it.
    this.#stream.on('error', () => {
      this.#stream = null
    })
  }

  /** murmur.log → murmur.1.log → … → murmur.<keep>.log, oldest dropped. */
  #rotate(): void {
    try {
      const rotated = (index: number): string => join(this.#dir, `murmur.${index}.log`)
      rmSync(rotated(this.#keep), { force: true })
      for (let index = this.#keep - 1; index >= 1; index--) {
        if (existsSync(rotated(index))) renameSync(rotated(index), rotated(index + 1))
      }
      if (existsSync(this.path)) renameSync(this.path, rotated(1))
    } catch {
      /* keep appending to what is there rather than lose logging */
    }
    this.#bytes = 0
  }
}

let logFile: LogFile | null = null

/** Start mirroring every log line into `dir`. Returns the live file's path. */
export function attachLogFile(dir: string, options: LogFileOptions = {}): string {
  void logFile?.close()
  logFile = new LogFile(dir, options)
  return logFile.path
}

/** Stop writing to the log file, flushing what is buffered. */
export function detachLogFile(): Promise<void> {
  const current = logFile
  logFile = null
  return current?.close() ?? Promise.resolve()
}

/** The live log file's path, or null when none is attached. */
export function logFilePath(): string | null {
  return logFile?.path ?? null
}

function toFile(level: string, prefix: string, message: string, rest: readonly unknown[]): void {
  if (!logFile) return
  try {
    logFile.write(level, prefix, message, rest)
  } catch {
    /* never let logging throw */
  }
}

/**
 * @param tag Short subsystem name; shows up as `[murmur:tag]`.
 */
export function createLogger(tag: string): Logger {
  const prefix = `[murmur:${tag}]`
  return {
    debug(message, ...rest) {
      if (!DEBUG_ENABLED) return
      const formatted = rest.map(format)
      console.debug(prefix, scrubSecrets(message), ...formatted)
      toFile('DEBUG', prefix, scrubSecrets(message), formatted)
    },
    info(message, ...rest) {
      const formatted = rest.map(format)
      console.log(prefix, scrubSecrets(message), ...formatted)
      toFile('INFO', prefix, scrubSecrets(message), formatted)
    },
    warn(message, ...rest) {
      const formatted = rest.map(format)
      console.warn(prefix, scrubSecrets(message), ...formatted)
      toFile('WARN', prefix, scrubSecrets(message), formatted)
    },
    error(message, ...rest) {
      const formatted = rest.map(format)
      console.error(prefix, scrubSecrets(message), ...formatted)
      toFile('ERROR', prefix, scrubSecrets(message), formatted)
    },
    child(childTag) {
      return createLogger(`${tag}:${childTag}`)
    },
  }
}

/** A logger that drops everything — the default in unit tests. */
export function createNullLogger(): Logger {
  const noop = (): void => undefined
  const logger: Logger = {
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
  }
  return logger
}
