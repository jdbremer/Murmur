import { clipboard } from 'electron'

import type { InsertTextResult, MurmurNative } from '@murmur/shared'

import { createLogger, redact, type Logger } from '../logging'

/**
 * Getting text into the frontmost app (PLAN §3.2.5, §4).
 *
 * The sequence, and why each step is where it is:
 *
 *  1. **Refuse on secure input.** `IsSecureEventInputEnabled()` is true when a
 *     password field (or a password manager that left it on) owns the keyboard.
 *     Synthesising ⌘V there would either do nothing or paste a transcript into
 *     a password box. We refuse with a typed error the Bar names.
 *  2. **Save the clipboard.** Text *and* HTML, because pasting into a rich-text
 *     app and then restoring only `text/plain` silently destroys what the user
 *     had copied.
 *  3. **Write the transcript, then synthesise ⌘V.** This is the technique every
 *     Flow-class app uses; nothing else works across the whole app population.
 *  4. **AX fallback.** Some apps (Electron apps with unusual focus handling,
 *     VMs, remote desktops) drop synthetic keystrokes. When the paste reports
 *     failure we write straight into the focused `AXUIElement`.
 *  5. **Restore the clipboard, after a delay.** The paste is asynchronous from
 *     our point of view — the target app reads the pasteboard on its own
 *     schedule — so restoring immediately races it and pastes the *old*
 *     clipboard. ~150 ms is the usual compromise (PLAN §3.2.5).
 *
 * Non-macOS returns `{ ok: false, reason: 'unsupported-platform' }` cleanly:
 * the stub's `sendPasteShortcut` reports failure, and this module turns that
 * into a typed result rather than an exception.
 */

/**
 * Delay before the clipboard is put back (PLAN §3.2.5).
 * Windows needs a longer settle — Win11 Notepad / packaged apps often read the
 * pasteboard after the synthetic Ctrl+V returns, so 150 ms races the restore.
 */
export const CLIPBOARD_RESTORE_MS = process.platform === 'win32' ? 400 : 150

export type InjectionFailure =
  | 'secure-input'
  | 'elevated-target'
  | 'unsupported-platform'
  | 'no-focus'
  | 'paste-failed'
  | 'empty-text'

export interface InjectionResult extends InsertTextResult {
  reason?: InjectionFailure
}

export interface InjectorOptions {
  native: () => MurmurNative
  log?: Logger
  /** Injected for tests so a suite does not wait 150 ms per case. */
  restoreDelayMs?: number
  /** Injected for tests; defaults to Electron's clipboard. */
  clipboardImpl?: ClipboardLike
  /**
   * A paste reported as sent left the focused field exactly as it was (audit
   * #36): no editable focus, or an app that drops synthetic keys. The
   * transcript has been left on the clipboard instead of the restore, and the
   * user should be told to paste it themselves.
   */
  onPasteUnconfirmed?: (text: string) => void
}

/** Characters read either side of the paste to tell whether it landed. */
const VERIFY_CHARS = 64

/**
 * A second look after this long when the first saw no change: a busy app can
 * take more than the restore delay to process the keystroke.
 */
const VERIFY_RETRY_MS = 250

/** An image as the clipboard holds it; Electron's `NativeImage` satisfies this. */
export interface ClipboardImage {
  isEmpty(): boolean
}

/**
 * The slice of Electron's clipboard this module uses. RTF and images are
 * optional so a test double can leave them out.
 */
export interface ClipboardLike {
  readText(): string
  readHTML(): string
  readRTF?(): string
  readImage?(): ClipboardImage
  writeText(text: string): void
  write(data: { text?: string; html?: string; rtf?: string; image?: ClipboardImage }): void
  clear(): void
}

/**
 * What was on the clipboard before Murmur borrowed it.
 *
 * Text and HTML alone were not enough: an image-only clipboard saved as two
 * empty strings, and the restore then *cleared* it — so "copy a screenshot,
 * dictate a message, paste the screenshot" lost the screenshot. RTF and images
 * are kept now. Finder file copies and app-private types still are not; that
 * needs a native pasteboard snapshot.
 */
interface ClipboardSnapshot {
  text: string
  html: string
  rtf: string
  image: ClipboardImage | null
}

function isEmptySnapshot(saved: ClipboardSnapshot): boolean {
  return !saved.text && !saved.html && !saved.rtf && !saved.image
}

export class TextInjector {
  readonly #native: () => MurmurNative
  readonly #log: Logger
  readonly #restoreDelayMs: number
  readonly #clipboard: ClipboardLike
  readonly #onPasteUnconfirmed: ((text: string) => void) | undefined
  #restoreTimer: NodeJS.Timeout | null = null
  /**
   * The snapshot a pending restore will put back, the text it replaces, and
   * the text before the cursor just before the paste (null when unreadable).
   */
  #pending: { saved: ClipboardSnapshot; wrote: string; before: string | null } | null = null

  constructor(options: InjectorOptions) {
    this.#native = options.native
    this.#log = options.log ?? createLogger('inject')
    this.#restoreDelayMs = options.restoreDelayMs ?? CLIPBOARD_RESTORE_MS
    this.#clipboard = options.clipboardImpl ?? clipboard
    this.#onPasteUnconfirmed = options.onPasteUnconfirmed
  }

  /**
   * Check whether insertion is possible *before* running a model.
   *
   * Called at hotkey-down, not at insert time: telling the user "this is a
   * password field" the moment they start speaking is far better than
   * transcribing five seconds and then refusing.
   */
  precheck(): { ok: true } | { ok: false; reason: InjectionFailure; message: string } {
    const native = this.#native()
    if (!native.available) {
      return {
        ok: false,
        reason: 'unsupported-platform',
        message:
          'Text insertion needs the native helper, which is not available yet on this build.',
      }
    }
    if (native.isSecureInputActive()) {
      return {
        ok: false,
        reason: 'secure-input',
        message: 'Secure field — Murmur will not type here.',
      }
    }
    // Windows UIPI: non-elevated Murmur cannot SendInput into an elevated app.
    if (typeof native.isForegroundElevated === 'function' && native.isForegroundElevated()) {
      return {
        ok: false,
        reason: 'elevated-target',
        message:
          'That app is running as administrator — Murmur cannot type into it. Use a non-admin window, or run Murmur as admin too.',
      }
    }
    return { ok: true }
  }

  /** Run the full insertion sequence. Never throws. */
  insert(text: string): InjectionResult {
    if (text.trim().length === 0) {
      return { ok: false, method: 'none', reason: 'empty-text', error: 'Nothing to insert' }
    }

    const precheck = this.precheck()
    if (!precheck.ok) {
      return { ok: false, method: 'none', reason: precheck.reason, error: precheck.message }
    }

    const native = this.#native()
    const saved = this.#saveClipboard()
    const before = this.#textBeforeCursor()

    this.#writeTransient(text)
    const paste = native.sendPasteShortcut()

    if (paste.ok) {
      this.#log.debug(`pasted ${redact(text)}`)
      this.#scheduleRestore(saved, text, before)
      return { ok: true, method: 'paste' }
    }

    // The paste did not land. Put the clipboard back *now* — the fallback does
    // not use it, and leaving a transcript on the pasteboard is a small leak.
    this.#restore(saved)

    this.#log.warn(`paste failed (${paste.error ?? 'unknown'}); trying accessibility insertion`)
    const accessibility = native.insertTextViaAccessibility(text)
    if (accessibility.ok) return { ok: true, method: 'accessibility' }

    return {
      ok: false,
      method: 'none',
      reason: 'paste-failed',
      error:
        accessibility.error ??
        paste.error ??
        'Could not insert text into the frontmost app. Try clicking into the field first.',
    }
  }

  /**
   * Leave `text` on the clipboard for the user to paste themselves, after an
   * insert that could not land. Any restore still pending is dropped — it
   * would put the old clipboard back over the one thing the user now needs.
   * Returns whether the write happened.
   */
  keepOnClipboard(text: string): boolean {
    if (this.#restoreTimer) clearTimeout(this.#restoreTimer)
    this.#restoreTimer = null
    this.#pending = null
    try {
      this.#clipboard.writeText(text)
      return true
    } catch (error) {
      this.#log.warn('could not write the text to the clipboard:', error)
      return false
    }
  }

  /**
   * On quit: put the user's clipboard back *now*. Cancelling the restore, as
   * this used to, left the last transcript there and lost what they had copied.
   */
  dispose(): void {
    if (this.#restoreTimer) clearTimeout(this.#restoreTimer)
    this.#restoreTimer = null
    const pending = this.#pending
    this.#pending = null
    if (pending) this.#restoreIfUnchanged(pending)
  }

  #saveClipboard(): ClipboardSnapshot {
    // A second insert inside the restore window would otherwise snapshot the
    // *first transcript* as "the user's clipboard", and the original would be
    // gone for good. The snapshot the pending restore holds is still the real one.
    if (this.#pending) {
      if (this.#restoreTimer) clearTimeout(this.#restoreTimer)
      this.#restoreTimer = null
      const saved = this.#pending.saved
      this.#pending = null
      return saved
    }
    const snapshot: ClipboardSnapshot = { text: '', html: '', rtf: '', image: null }
    try {
      snapshot.text = this.#clipboard.readText()
      snapshot.html = this.#clipboard.readHTML()
      snapshot.rtf = this.#clipboard.readRTF?.() ?? ''
      const image = this.#clipboard.readImage?.()
      snapshot.image = image && !image.isEmpty() ? image : null
    } catch {
      /* keep whatever was read */
    }
    return snapshot
  }

  /**
   * Write the transcript for the paste, marked so clipboard managers and
   * Windows' clipboard history (and its cloud sync) skip it (audit #37). It
   * is on the clipboard for a fraction of a second as a transport, not as
   * something the user copied. Falls back to a plain write on builds whose
   * native helper cannot mark it.
   */
  #writeTransient(text: string): void {
    try {
      if (this.#native().writeTransientText?.(text) === true) return
    } catch (error) {
      this.#log.debug('transient clipboard write failed; using a plain one:', error)
    }
    this.#clipboard.writeText(text)
  }

  /** Text just before the insertion point, or null when it cannot be read. */
  #textBeforeCursor(): string | null {
    try {
      const read = this.#native().getTextBeforeCursor(VERIFY_CHARS)
      return read.ok ? (read.text ?? '') : null
    } catch {
      return null
    }
  }

  #scheduleRestore(saved: ClipboardSnapshot, wrote: string, before: string | null = null): void {
    if (this.#restoreTimer) clearTimeout(this.#restoreTimer)
    const pending = { saved, wrote, before }
    this.#pending = pending
    this.#restoreTimer = setTimeout(() => {
      this.#restoreTimer = null
      if (this.#pasteDidNothing(pending)) {
        // One more look before calling it: a busy app may simply be slow.
        this.#restoreTimer = setTimeout(() => {
          this.#restoreTimer = null
          this.#pending = null
          this.#settle(pending)
        }, VERIFY_RETRY_MS)
        this.#restoreTimer.unref?.()
        return
      }
      this.#pending = null
      this.#restoreIfUnchanged(pending)
    }, this.#restoreDelayMs)
    this.#restoreTimer.unref?.()
  }

  /**
   * The paste is confirmed missing only when the field could be read both
   * before and after and nothing moved: same text before the cursor. Anything
   * else — unreadable either time, a different field, any change at all —
   * counts as landed, because a false alarm that keeps the transcript on the
   * clipboard costs the user what they had copied.
   */
  #pasteDidNothing(pending: { before: string | null }): boolean {
    if (pending.before === null) return false
    const after = this.#textBeforeCursor()
    return after !== null && after === pending.before
  }

  #settle(pending: { saved: ClipboardSnapshot; wrote: string; before: string | null }): void {
    if (!this.#pasteDidNothing(pending)) {
      this.#restoreIfUnchanged(pending)
      return
    }
    this.#log.warn('the paste left the focused field unchanged; keeping the text on the clipboard')
    // A plain write this time: the user is about to paste it themselves, and
    // a clipboard manager keeping it is now a feature.
    this.keepOnClipboard(pending.wrote)
    this.#onPasteUnconfirmed?.(pending.wrote)
  }

  /**
   * Restore, unless the clipboard no longer holds what we wrote: then the
   * user copied something in the meantime, and putting the old contents back
   * would silently overwrite it.
   */
  #restoreIfUnchanged(pending: { saved: ClipboardSnapshot; wrote: string }): void {
    try {
      if (this.#clipboard.readText() !== pending.wrote) {
        this.#log.debug('clipboard changed since the paste; leaving it alone')
        return
      }
    } catch {
      /* unreadable — fall through and restore */
    }
    this.#restore(pending.saved)
  }

  #restore(saved: ClipboardSnapshot): void {
    try {
      if (isEmptySnapshot(saved)) {
        // The clipboard was empty before we touched it; leave it empty rather
        // than leaving the transcript sitting there.
        this.#clipboard.clear()
        return
      }
      const data: { text?: string; html?: string; rtf?: string; image?: ClipboardImage } = {}
      if (saved.text) data.text = saved.text
      if (saved.html) data.html = saved.html
      if (saved.rtf) data.rtf = saved.rtf
      if (saved.image) data.image = saved.image
      this.#clipboard.write(data)
    } catch (error) {
      this.#log.warn('could not restore the clipboard:', error)
    }
  }
}
