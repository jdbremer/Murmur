import type { Logger } from '../logging'

/**
 * Keep a renderer alive (reliability audit, finding 15).
 *
 * Nothing in main used to listen for a renderer dying. The capture page is
 * the microphone: when it crashed, its window object stayed alive with a dead
 * page inside, so it was never recreated, and every dictation after that said
 * "Didn't catch that" until the app was restarted. A crashed Bar left the
 * user with no pill and no recording indicator.
 *
 * Supervision here is deliberately small:
 *
 *  - **Gone** (`render-process-gone`, anything but a clean exit): reload the
 *    page, after a short backoff that grows with each crash.
 *  - **Hung** (`unresponsive` for longer than `hangMs`): crash it on purpose,
 *    which turns a hang into the case above. A page that answers again in
 *    time is left alone.
 *  - **Crash loop**: past `maxCrashes` within `windowMs`, stop reloading and
 *    say so once. A page that dies on load would otherwise spin a CPU forever.
 *
 * Callers hear about both edges: `onGone` so they can fail or rescue whatever
 * was in flight through the dead page, `onRecovered` once the new page has
 * loaded, so they can put back the state it needs (the mic stream a meeting
 * still holds, say).
 */

/** The slice of `BrowserWindow` this needs; a fake in tests. */
export interface SupervisedWindow {
  isDestroyed(): boolean
  webContents: {
    on(
      event: 'render-process-gone',
      listener: (event: unknown, details: { reason: string; exitCode?: number }) => void,
    ): unknown
    on(event: 'unresponsive' | 'responsive' | 'did-finish-load', listener: () => void): unknown
    reload(): void
    forcefullyCrashRenderer(): void
    isDestroyed(): boolean
  }
}

export interface SuperviseOptions {
  /** For logs: "capture", "bar". */
  name: string
  log: Logger
  onGone?: (reason: string) => void
  onRecovered?: () => void
  /** How long a page may stay unresponsive before it is crashed on purpose. */
  hangMs?: number
  maxCrashes?: number
  windowMs?: number
  now?: () => number
  setTimer?: (callback: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
}

/** Backoff before each reload, by how many crashes are in the window. */
const RELOAD_BACKOFF_MS = [0, 1_000, 4_000]

export function superviseRenderer(window: SupervisedWindow, options: SuperviseOptions): void {
  const hangMs = options.hangMs ?? 8_000
  const maxCrashes = options.maxCrashes ?? 4
  const windowMs = options.windowMs ?? 60_000
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const { log, name } = options

  let crashes: number[] = []
  let hang: unknown = null
  let recovering = false
  let gaveUp = false

  const alive = (): boolean => !window.isDestroyed() && !window.webContents.isDestroyed()

  window.webContents.on('render-process-gone', (_event, details) => {
    if (hang !== null) {
      clearTimer(hang)
      hang = null
    }
    if (details.reason === 'clean-exit') return
    log.error(`${name} renderer is gone (${details.reason}, exit ${details.exitCode ?? '?'})`)
    options.onGone?.(details.reason)

    const at = now()
    crashes = [...crashes.filter((ts) => at - ts < windowMs), at]
    if (crashes.length > maxCrashes) {
      if (!gaveUp) {
        log.error(
          `${name} renderer crashed ${crashes.length} times in a minute; not reloading it again`,
        )
      }
      gaveUp = true
      return
    }
    const delay = RELOAD_BACKOFF_MS[Math.min(crashes.length - 1, RELOAD_BACKOFF_MS.length - 1)] ?? 0
    recovering = true
    setTimer(() => {
      if (!alive()) return
      log.warn(`reloading the ${name} renderer`)
      window.webContents.reload()
    }, delay)
  })

  window.webContents.on('did-finish-load', () => {
    if (!recovering) return
    recovering = false
    log.info(`${name} renderer recovered`)
    options.onRecovered?.()
  })

  window.webContents.on('unresponsive', () => {
    if (hang !== null) return
    log.warn(`${name} renderer is not responding`)
    hang = setTimer(() => {
      hang = null
      if (!alive()) return
      log.error(`${name} renderer hung for ${hangMs} ms; restarting it`)
      window.webContents.forcefullyCrashRenderer()
    }, hangMs)
  })

  window.webContents.on('responsive', () => {
    if (hang === null) return
    clearTimer(hang)
    hang = null
    log.info(`${name} renderer is responding again`)
  })
}
