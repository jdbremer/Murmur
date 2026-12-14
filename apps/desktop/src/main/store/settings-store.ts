import { EventEmitter } from 'node:events'
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  applySettingsPatch,
  createDefaultSettings,
  SettingsSchema,
  type Settings,
  type SettingsPatch,
} from '@murmur/shared'

/**
 * Settings persistence.
 *
 * Stage 1 keeps this in a single JSON file under `userData`, which is enough to
 * prove the get/set/subscribe IPC flow end to end. PLAN §9 moves settings into
 * SQLite alongside history and the dictionary in Stage 2 — when that happens,
 * only this class needs replacing: everything upstream talks to the
 * `SettingsStore` interface, not to the file.
 *
 * The class takes an explicit path rather than calling `app.getPath()` itself so
 * it can be unit-tested without Electron.
 */

export const SETTINGS_FILE_NAME = 'settings.json'

export interface SettingsStoreEvents {
  changed: [Settings]
}

export class SettingsStore extends EventEmitter<SettingsStoreEvents> {
  readonly filePath: string
  #settings: Settings
  /**
   * Set when the file on disk could not be used as it was: the stored fields
   * that were dropped (or `['*']` when nothing could be read), and where the
   * original was copied. Boot reads this to skip anything destructive that
   * would act on a default the user never chose — the history retention sweep
   * above all.
   */
  recovery: { dropped: string[]; backupPath: string | null } | null = null

  constructor(filePath: string) {
    super()
    this.filePath = filePath
    this.#settings = this.#read()
  }

  /** Convenience constructor for the app: `<userData>/settings.json`. */
  static inUserData(userDataPath: string): SettingsStore {
    return new SettingsStore(join(userDataPath, SETTINGS_FILE_NAME))
  }

  get(): Settings {
    return structuredClone(this.#settings)
  }

  /** Merge a sparse patch, persist, and notify subscribers. */
  set(patch: SettingsPatch): Settings {
    const next = applySettingsPatch(this.#settings, patch)
    this.#settings = next
    this.#write(next)
    this.emit('changed', structuredClone(next))
    return structuredClone(next)
  }

  /** Discard everything and go back to the shipped defaults. */
  reset(): Settings {
    this.#settings = createDefaultSettings()
    this.#write(this.#settings)
    this.emit('changed', structuredClone(this.#settings))
    return this.get()
  }

  #read(): Settings {
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch {
      // No file yet — first run.
      return createDefaultSettings()
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      this.#recovered(['*'], error)
      return createDefaultSettings()
    }

    // `parse` fills in any key this version added since the file was written.
    const whole = SettingsSchema.safeParse(parsed)
    if (whole.success) return whole.data

    // One field this build cannot accept — a value chosen in a newer version,
    // an option since removed, a hand edit — used to reset *everything* to
    // defaults, and the next change then wrote those defaults over the file.
    // The model choice, the endpoints and history retention went with it, and
    // a retention of "off" became 90 days, so the boot sweep deleted older
    // history for good. Keep every stored field that is still valid instead.
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.#recovered(['*'], whole.error)
      return createDefaultSettings()
    }
    let candidate: Record<string, unknown> = { ...createDefaultSettings() }
    const dropped: string[] = []
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const trial = { ...candidate, [key]: value }
      if (SettingsSchema.safeParse(trial).success) candidate = trial
      else dropped.push(key)
    }
    const recovered = SettingsSchema.safeParse(candidate)
    if (!recovered.success) {
      this.#recovered(['*'], recovered.error)
      return createDefaultSettings()
    }
    this.#recovered(dropped, whole.error)
    return recovered.data
  }

  /** Keep the unreadable original beside the real file before anything rewrites it. */
  #recovered(dropped: string[], error: unknown): void {
    let backupPath: string | null = `${this.filePath}.bad-${Date.now()}`
    try {
      copyFileSync(this.filePath, backupPath)
    } catch {
      backupPath = null
    }
    this.recovery = { dropped, backupPath }
    console.warn(
      `[settings] ${this.filePath} could not be used as stored; ` +
        `${dropped.includes('*') ? 'fell back to defaults' : `reset ${dropped.join(', ')}`}` +
        `${backupPath ? ` (original kept at ${backupPath})` : ''}:`,
      error instanceof Error ? error.message : error,
    )
  }

  #write(settings: Settings): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      // Write-then-rename so a crash mid-write cannot truncate the real file.
      const temporary = `${this.filePath}.tmp`
      writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
      renameSync(temporary, this.filePath)
    } catch (error) {
      console.error(
        `[settings] failed to persist ${this.filePath}:`,
        error instanceof Error ? error.message : error,
      )
    }
  }
}
