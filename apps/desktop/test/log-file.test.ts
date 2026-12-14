import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { attachLogFile, createLogger, detachLogFile, redact } from '../src/main/logging'

/**
 * Packaged builds logged to stdout only, which nobody launching from the Dock
 * sees — a field report arrived with no evidence. The file must hold exactly
 * what the console would: scrubbed, never a transcript.
 */
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'murmur-log-'))
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

afterEach(async () => {
  await detachLogFile()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

describe('the log file', () => {
  it('mirrors log lines, scrubbed of secrets and speech', async () => {
    const path = attachLogFile(dir)
    const log = createLogger('test')
    log.info('Authorization: Bearer abc.def.ghi')
    log.warn(`polished ${redact('my private words')}`)
    await detachLogFile()

    const text = readFileSync(path, 'utf8')
    expect(text).toContain('INFO [murmur:test]')
    expect(text).toContain('WARN [murmur:test]')
    expect(text).not.toContain('abc.def.ghi')
    expect(text).not.toContain('my private words')
  })

  it('rotates past its size limit and keeps a bounded number of files', async () => {
    attachLogFile(dir, { maxBytes: 200, keep: 2 })
    const log = createLogger('rot')
    for (let i = 0; i < 40; i++) log.info(`line ${i} ${'x'.repeat(40)}`)
    await detachLogFile()

    expect(existsSync(join(dir, 'murmur.log'))).toBe(true)
    expect(existsSync(join(dir, 'murmur.1.log'))).toBe(true)
    expect(existsSync(join(dir, 'murmur.2.log'))).toBe(true)
    expect(existsSync(join(dir, 'murmur.3.log'))).toBe(false)
  })
})
