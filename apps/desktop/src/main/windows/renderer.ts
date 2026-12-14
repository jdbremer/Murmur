import { join } from 'node:path'
import { app, type BrowserWindow } from 'electron'

/** The four renderer entry points declared in electron.vite.config.ts. */
export type RendererName = 'hub' | 'bar' | 'audio' | 'notes'

/** Absolute path to the compiled preload bundle (CJS, sandbox-compatible). */
export const PRELOAD_PATH = join(__dirname, '../preload/index.js')

/**
 * In `electron-vite dev` the renderers are served by Vite and the dev server
 * URL arrives in `ELECTRON_RENDERER_URL`; in a built app they are static files
 * under `out/renderer/<name>/`.
 */
export function loadRenderer(window: BrowserWindow, name: RendererName): Promise<void> {
  // Dev only (audit #40). A packaged build that honoured this would load its
  // privileged windows — preload bridge and all — from any URL that a login
  // item or `launchctl setenv` put in the environment.
  const devServerUrl = app.isPackaged ? undefined : process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    return window.loadURL(`${devServerUrl}/${name}/index.html`)
  }
  return window.loadFile(join(__dirname, `../renderer/${name}/index.html`))
}
