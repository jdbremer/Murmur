/**
 * Types for `@murmur/native`.
 *
 * Kept self-contained (no import from `@murmur/shared`) so this package stays
 * installable and typeable on its own. The same interface is declared as
 * `MurmurNative` in `@murmur/shared/src/native/interface.ts`, which is what the
 * desktop app types against — on a non-macOS dev box npm skips this package
 * entirely, so these declarations are not always present.
 */

export type PermissionKind = 'microphone' | 'accessibility' | 'inputMonitoring'
export type PermissionState = 'granted' | 'denied' | 'unknown' | 'unavailable'

export interface PermissionsStatus {
  microphone: PermissionState
  accessibility: PermissionState
  inputMonitoring: PermissionState
}

export interface HotkeyConfig {
  key:
    'fn' | 'rightCmd' | 'rightOpt' | 'rightCtrl' | 'ctrlSpace' | 'altSpace' | 'capsLock' | 'custom'
  customKeyCode: number | null
  activation: 'hold' | 'toggle'
  doubleTapHandsFree: boolean
}

export interface HotkeyEvent {
  type: 'down' | 'up' | 'doubleTap'
  timestamp: number
  /** True for edges not produced by the physical keyboard. */
  synthetic?: boolean
}

export type HotkeyListener = (event: HotkeyEvent) => void

/** What one native side effect reports back. Never throws across the boundary. */
export interface NativeActionResult {
  ok: boolean
  /** Present when `ok` is false. Safe to show the user; never contains text. */
  error?: string
}

export interface FrontmostApp {
  bundleId: string
  name: string
}

export interface NativePermissions {
  check(): PermissionsStatus
  request(kind: PermissionKind): Promise<PermissionState>
  openSettings(kind: PermissionKind): void
}

export interface MurmurNative {
  /** `false` when this is the stub — every call below is then a no-op. */
  readonly available: boolean
  /**
   * Install the listen-only CGEventTap. Returns `false` from the binding when
   * the tap could not be created (almost always missing Input Monitoring).
   */
  startHotkeyListener(config: HotkeyConfig, listener: HotkeyListener): void
  stopHotkeyListener(): void
  /** Clear a stuck chord latch after a failed dictation begin. */
  releaseHotkeyLatch(): void
  /** Synthesize ⌘V. The clipboard save/set/restore dance lives in main. */
  sendPasteShortcut(): NativeActionResult
  /** HID-truth: is the configured hotkey physically held right now? */
  hotkeyPhysicallyDown(): boolean
  /** Can the listener still hear the key, and could it be upgraded? */
  hotkeyListenerHealth(): { alive: boolean; canUpgrade: boolean }
  /** Clipboard write marked transient/concealed for clipboard managers and history. */
  writeTransientText(text: string): boolean
  /** AX fallback for apps that drop synthetic keystrokes. */
  insertTextViaAccessibility(text: string): NativeActionResult
  /** The focused element's selection; ok:true with empty text = no selection. */
  getSelectedText(): { ok: boolean; text?: string; error?: string }
  /**
   * Up to `maxChars` of text immediately before the insertion point, for
   * matching the capitalisation of what the cursor sits in. `ok:false` means
   * "unknown" — a control with no text, or a platform without the API — and
   * callers must change nothing rather than guess.
   */
  getTextBeforeCursor(maxChars?: number): { ok: boolean; text?: string; error?: string }
  /** Frontmost window title of a given pid; macOS-only, meeting detection. */
  getWindowTitle?(pid: number): { ok: boolean; title?: string; error?: string }
  getFrontmostApp(): FrontmostApp | null
  isSecureInputActive(): boolean
  /** Windows UIPI: frontmost app elevated while Murmur is not. */
  isForegroundElevated?(): boolean
  readonly permissions: NativePermissions
  platformInfo(): string
}

/**
 * The module's default export. It is a CommonJS `module.exports = <object>`,
 * so consumers need `esModuleInterop` (or `require()`) to reach it.
 */
declare const native: MurmurNative & {
  /** Exposed for tests and for callers that want an explicit inert instance. */
  createStub(reason: string): MurmurNative
}

export default native
