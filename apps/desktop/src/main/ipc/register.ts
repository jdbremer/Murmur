import { mkdirSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { app, clipboard, dialog, shell } from 'electron'

import type {
  DictationRecord,
  HistoryExportFormat,
  MainIpc,
  SettingsPatch,
  TranscriptionExportFormat,
} from '@murmur/shared'
import {
  backupFileName,
  buildBackup,
  historyExportFileName,
  noteFileName,
  noteToMarkdown,
  readBackup,
  serializeHistory,
  summarizeBackup,
  transcriptionExportName,
  transcriptionMarkdown,
  transcriptionSrt,
  transcriptionText,
  uniqueFileNames,
} from '@murmur/shared'

import type { DictationOrchestrator } from '../dictation/orchestrator'
import type { DictationStateMachine } from '../dictation/state-machine'
import type { EngineCoordinator } from '../engines/coordinator'
import type { HotkeyBridge } from '../dictation/hotkey'
import type { ModelManager } from '../models/manager'
import type { SettingsStore } from '../store/settings-store'
import type {
  DictationsRepository,
  DictionaryRepository,
  NotesRepository,
  SnippetsRepository,
  MeetingsRepository,
  StyleRepository,
} from '../store/repositories'
import type { MeetingRecorder } from '../meeting/recorder'
import type { FileTranscriber } from '../transcription/file-transcriber'
import type { AskService } from '../ask/service'
import type { SystemAudioSource } from '../audio/system-capture'
import type { LoopbackSystemAudio } from '../audio/loopback-capture'
import type { FrameBus } from '../audio/frame-bus'
import type { CodeContextReader } from '../dictation/code-context'
import type { TextInjector } from '../dictation/injector'
import type { WindowManager } from '../windows/manager'
import type { CaptureController } from '../audio/controller'
import type { RescueStore } from '../store/rescue'
import type { FailureLog } from '../store/failures'
import { buildDiagnosticReport } from '../diagnostics'
import type { AudioCaptureStatus, AudioDeviceList } from '@murmur/shared'
import { AUDIO } from '../config'
import { framePcm } from '../audio/buffer'
import { describeNative, native } from '../native'
import { createLogger, logFilePath } from '../logging'
import { checkPermissions, requestPermission } from '../permissions'
import {
  checkForUpdate,
  downloadUpdate,
  initUpdates,
  installUpdate,
  isUpdateReleaseUrl,
  updateState,
} from '../updates'
import { simulateDictation } from '../dictation/simulator'
import { installSidecarBinary } from '../engines/install-sidecar'
import { setBarInteractive } from '../windows/bar'

/**
 * Every `ipcMain` handler the app registers.
 *
 * By Stage 2 there are no placeholders left: every channel in the contract is
 * backed by real state. The only conditional handlers are the `debug.*` pair,
 * registered in unpackaged builds only, and `models.import`, which refuses
 * Hugging-Face-repo imports explicitly rather than pretending.
 *
 * To add a channel: declare it in `@murmur/shared/src/ipc/contract.ts`, register
 * it here, expose it in the preload. The payload types follow automatically and
 * zod validates both directions at the boundary.
 */

export interface IpcContext {
  /** Created by the composition root so subsystems can emit before this runs. */
  ipc: MainIpc
  windows: WindowManager
  settings: SettingsStore
  machine: DictationStateMachine
  orchestrator: DictationOrchestrator
  engines: EngineCoordinator
  models: ModelManager
  hotkeys: HotkeyBridge
  /** Mic stream controller — Dev tools re-warm through this. */
  audio: CaptureController
  /** Real paste path — exposed to Dev/agent for G5 insert proof. */
  injector: Pick<TextInjector, 'insert'>
  /** Vibe coding's editor read (PLAN §18.3) — only the probe is exposed. */
  codeContext: CodeContextReader
  dictations: DictationsRepository
  dictionary: DictionaryRepository
  notes: NotesRepository
  snippets: SnippetsRepository
  style: StyleRepository
  /** Mic frame fan-out — dictation and a meeting can both be listening. */
  frames: FrameBus
  meetings: MeetingRecorder
  meetingStore: MeetingsRepository
  systemAudio: SystemAudioSource
  /** Non-null on Windows only; receives `audio.systemFrame`. */
  loopbackAudio: LoopbackSystemAudio | null
  /** Where transcripts go unless the user picked a folder. */
  meetingsFolder: string
  /** File transcription (PLAN §18.4). */
  transcriber: FileTranscriber
  /** Grounded chat over the user's own history (PLAN §2.2.9). */
  ask: AskService
  /** Dictations that failed after the user spoke. */
  rescue: RescueStore
  /** Where and why dictations failed, with no words (Reliability panel). */
  failures: FailureLog
  /**
   * The Bar renderer has finished its start-up rehearsal — main decides
   * whether the window it lent for it stays up (see `WindowManager.beginBarWarmup`).
   */
  barWarmedUp: () => void
  isDev: boolean
  quit: () => void
}

const log = createLogger('ipc')

/** Save-dialog filters per export format, named as a person would say them. */
const EXPORT_FILTERS: Record<TranscriptionExportFormat, { name: string; extensions: string[] }> = {
  txt: { name: 'Plain text', extensions: ['txt'] },
  srt: { name: 'SubRip subtitles', extensions: ['srt'] },
  md: { name: 'Markdown', extensions: ['md'] },
}

const HISTORY_EXPORT_FILTERS: Record<HistoryExportFormat, { name: string; extensions: string[] }> =
  {
    json: { name: 'JSON', extensions: ['json'] },
    csv: { name: 'Comma-separated values', extensions: ['csv'] },
    md: { name: 'Markdown', extensions: ['md'] },
    txt: { name: 'Plain text', extensions: ['txt'] },
  }

export function registerIpcHandlers(context: IpcContext): MainIpc {
  const { ipc, windows, settings, machine, orchestrator, engines, models } = context
  /** Last capture lifecycle, for `debug.snapshot` and Hub Dev tools. */
  let lastCapture: AudioCaptureStatus | null = null

  // -- app -----------------------------------------------------------------
  ipc.handle('app.version', () => app.getVersion())
  ipc.handle('app.info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    isDev: context.isDev,
    // Explicit opt-in — never ship the Developer panel to end users.
    showDevTools: context.isDev && process.env['MURMUR_DEV_TOOLS'] === '1',
    native: describeNative(),
  }))
  ipc.handle('app.checkForUpdate', () => checkForUpdate())
  ipc.handle('app.updateState', () => updateState())
  ipc.handle('app.downloadUpdate', () => downloadUpdate())
  ipc.handle('app.installUpdate', () => {
    installUpdate()
  })
  ipc.handle('app.openReleasePage', async ({ url }) => {
    // Only ever the URL this app's own update check produced, and only after
    // re-checking the host: `shell.openExternal` hands a string to the OS, so
    // an unvalidated one is an arbitrary-URL-open primitive reachable from the
    // renderer.
    if (!isUpdateReleaseUrl(url)) {
      log.warn(`refusing to open a non-release URL: ${url}`)
      return
    }
    await shell.openExternal(url)
  })
  ipc.handle('app.relaunch', () => {
    // `relaunch` only schedules; `quit` is what makes it happen. Deferred a
    // tick so this IPC call can return before the app goes away, otherwise the
    // renderer sees a rejected promise on a button that worked perfectly.
    app.relaunch()
    setImmediate(() => {
      context.quit()
    })
  })
  ipc.handle('app.devMode', () => context.isDev)
  ipc.handle('app.quit', () => {
    context.quit()
  })
  ipc.handle('app.openHub', () => {
    windows.showHub()
  })
  ipc.handle('app.copyText', ({ text }) => {
    clipboard.writeText(text)
  })

  // Download progress arrives continuously; pushing it beats having the Hub
  // poll just to animate a bar.
  initUpdates((next) => {
    ipc.broadcast(windows.uiWebContents(), 'app.updateChanged', next)
  })

  // -- settings ------------------------------------------------------------
  ipc.handle('settings.get', () => settings.get())
  ipc.handle('settings.set', (patch) => settings.set(patch))

  // -- dictation -----------------------------------------------------------
  ipc.handle('dictation.getState', () => machine.getState())
  ipc.handle('dictation.cancel', () => {
    // Esc from the Bar is a deliberate user action, so the pill just closes
    // rather than flashing an error at someone who meant to stop (PLAN §2.1).
    // It cancels what the pill shows: the take being recorded when there is
    // one — earlier takes still on their way paste — and otherwise all of them.
    orchestrator.cancel({ scope: orchestrator.phase === 'listening' ? 'capture' : 'all' })
  })
  ipc.handle('dictation.startHandsFree', () => {
    orchestrator.startHandsFree()
  })
  ipc.handle('dictation.stopHandsFree', () => {
    orchestrator.stopHandsFree()
  })

  // -- models --------------------------------------------------------------
  ipc.handle('models.list', () => models.list())
  ipc.handle('models.downloadStart', ({ modelId }) => ({
    downloadId: models.startDownload(modelId),
  }))
  ipc.handle('models.downloadCancel', ({ downloadId }) => {
    models.cancelDownload(downloadId)
  })
  ipc.handle('models.select', ({ kind, modelId }) =>
    settings.set(kind === 'stt' ? { sttModelId: modelId } : { polishModelId: modelId }),
  )
  ipc.handle('models.delete', ({ modelId }) => {
    models.delete(modelId)
    // A deleted model must not leave a dangling selection pointing at it.
    const current = settings.get()
    if (current.sttModelId === modelId) settings.set({ sttModelId: null })
    if (current.polishModelId === modelId) settings.set({ polishModelId: null })
  })
  ipc.handle('models.import', (request) => models.import(request))
  ipc.handle('models.chooseFile', async () => {
    // The three weight formats Murmur's engines can actually load: GGUF for the
    // llama.cpp / whisper.cpp sidecars, `.bin` for whisper's older dumps, and
    // ONNX for the utility-process runtime.
    const result = await dialog.showOpenDialog({
      title: 'Choose a model file',
      properties: ['openFile'],
      filters: [
        { name: 'Model weights', extensions: ['gguf', 'bin', 'onnx'] },
        { name: 'All files', extensions: ['*'] },
      ],
    })
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  // -- engines -------------------------------------------------------------
  ipc.handle('engines.status', () => engines.status())
  ipc.handle('engines.installSidecar', async ({ which }) => {
    // Consent is gathered in the renderer (Models UI). Main only downloads.
    const result = await installSidecarBinary(which, app.getAppPath(), app.getPath('userData'))
    if (result.ok) {
      // Reload engines so polish/STT pick up the new binary without restart.
      engines.invalidateSidecarCache()
      await engines.apply(settings.get())
    }
    return result
  })

  // -- history -------------------------------------------------------------
  ipc.handle('history.query', (query) => context.dictations.query(query))
  ipc.handle('history.stats', () => context.dictations.stats())
  ipc.handle('history.delete', ({ id }) => {
    context.dictations.delete(id)
  })
  ipc.handle('history.restore', (record) => {
    context.dictations.restore(record)
  })
  ipc.handle('history.repolish', async ({ id }) => {
    const record = context.dictations.get(id)
    if (!record) throw new Error('That dictation no longer exists.')

    const polished = await orchestrator.repolish(record.rawText, record.appCategory)
    const updated = context.dictations.setPolishedText(id, polished)
    // Deleted between the polish starting and finishing — rare, but a two-second
    // window is long enough for someone to press Delete.
    if (!updated) throw new Error('That dictation was deleted while it was being polished.')
    return updated
  })
  ipc.handle('history.clear', () => {
    context.dictations.clear()
  })

  // -- rescued dictations --------------------------------------------------
  ipc.handle('rescue.list', () => context.rescue.list())
  ipc.handle('rescue.retry', async ({ id }) => {
    const item = context.rescue.get(id)
    if (!item) throw new Error('That recording is no longer kept.')
    const { text } = await orchestrator.recover({
      ts: item.ts,
      pcm: item.hasAudio ? context.rescue.audio(id) : null,
      text: item.text,
      appBundleId: item.appBundleId,
      appName: item.appName,
      appCategory: item.appCategory,
    })
    // Saved to history first, so a failed clipboard write costs nothing.
    context.rescue.remove(id)
    ipc.broadcast(windows.uiWebContents(), 'history.changed', context.dictations.stats())
    let copied = false
    try {
      clipboard.writeText(text)
      copied = true
    } catch (error) {
      log.warn('could not copy a recovered dictation:', error)
    }
    return { text, copied }
  })
  ipc.handle('rescue.copy', ({ id }) => {
    const text = context.rescue.get(id)?.text?.trim()
    if (!text) return false
    clipboard.writeText(text)
    return true
  })
  ipc.handle('rescue.discard', ({ id }) => {
    context.rescue.remove(id)
  })

  // -- export / backup (PLAN §10.5) ----------------------------------------
  ipc.handle('data.exportHistory', async ({ format, ids, search }) => {
    // "Everything" has to mean everything, including the rows the renderer
    // never fetched, which is why the reading happens here.
    const records =
      ids.length > 0
        ? ids
            .map((id) => context.dictations.get(id))
            .filter((record): record is DictationRecord => record !== null)
        : context.dictations.query({ search, limit: 500, offset: 0 }).records

    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Export dictations',
      defaultPath: join(app.getPath('downloads'), historyExportFileName(Date.now(), format)),
      filters: [HISTORY_EXPORT_FILTERS[format]],
    })
    if (canceled || !filePath) return { path: null, count: 0 }

    await writeFile(filePath, serializeHistory(records, format), 'utf8')
    return { path: filePath, count: records.length }
  })

  ipc.handle('data.exportNotes', async () => {
    const { notes } = context.notes.list({ search: '', limit: 5_000 })
    if (notes.length === 0) return { path: null, count: 0 }

    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Choose a folder for your notes',
      buttonLabel: 'Export here',
      properties: ['openDirectory', 'createDirectory'],
    })
    const directory = filePaths[0]
    if (canceled || !directory) return { path: null, count: 0 }

    // Names are made unique across the whole set before anything is written:
    // two notes called "Ideas" would otherwise silently become one file.
    const names = uniqueFileNames(notes.map((note, index) => noteFileName(note, index)))
    await Promise.all(
      notes.map((note, index) =>
        writeFile(join(directory, names[index] as string), noteToMarkdown(note), 'utf8'),
      ),
    )
    return { path: directory, count: notes.length }
  })

  ipc.handle('data.backup', async ({ includeHistory }) => {
    const backup = buildBackup({
      createdAt: Date.now(),
      appVersion: app.getVersion(),
      dictionary: context.dictionary.list(),
      snippets: context.snippets.list(),
      notes: context.notes.list({ search: '', limit: 5_000 }).notes,
      history: includeHistory
        ? context.dictations.query({ search: '', limit: 500, offset: 0 }).records
        : [],
      settings: settings.get() as unknown as Record<string, unknown>,
    })

    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Save a Murmur backup',
      defaultPath: join(app.getPath('downloads'), backupFileName(Date.now())),
      filters: [{ name: 'Murmur backup', extensions: ['json'] }],
    })
    if (canceled || !filePath) return { path: null, count: 0 }

    await writeFile(filePath, JSON.stringify(backup, null, 2) + '\n', 'utf8')
    return {
      path: filePath,
      count:
        backup.dictionary.length +
        backup.snippets.length +
        backup.notes.length +
        backup.history.length,
    }
  })

  ipc.handle('data.restorePreview', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: 'Choose a Murmur backup',
      properties: ['openFile'],
      filters: [{ name: 'Murmur backup', extensions: ['json'] }],
    })
    const path = filePaths[0]
    if (canceled || !path) return null

    const result = readBackup(JSON.parse(await readFile(path, 'utf8')))
    // Refusing here rather than at restore time: the user should find out the
    // file is wrong while they are still choosing it.
    if (!result.ok) throw new Error(result.detail)
    return { path, summary: summarizeBackup(result.backup) }
  })

  ipc.handle('data.restore', async ({ path }) => {
    const result = readBackup(JSON.parse(await readFile(path, 'utf8')))
    if (!result.ok) throw new Error(result.detail)
    const backup = result.backup

    // Every restore preserves the original ids, so applying the same backup
    // twice is the same database — and anything the user has edited since is
    // left as they edited it rather than being reverted by an older file.
    let dictionaryCount = 0
    for (const entry of backup.dictionary)
      if (context.dictionary.restore(entry)) dictionaryCount += 1
    let snippetCount = 0
    for (const snippet of backup.snippets) if (context.snippets.restore(snippet)) snippetCount += 1
    let noteCount = 0
    for (const note of backup.notes) if (context.notes.restore(note)) noteCount += 1
    let historyCount = 0
    for (const record of backup.history) if (context.dictations.restore(record)) historyCount += 1

    if (backup.settings) settings.set(backup.settings as SettingsPatch)

    return {
      dictionary: dictionaryCount,
      snippets: snippetCount,
      notes: noteCount,
      history: historyCount,
      settings: backup.settings !== null,
    }
  })

  // -- insights ------------------------------------------------------------
  // `collecting` is read fresh on every call rather than cached: the toggle
  // lives in Settings and the section has to reflect it the moment it flips,
  // not the next time the app starts.
  const readInsights = (): ReturnType<DictationsRepository['insights']> =>
    context.dictations.insights({ collecting: settings.get().insightsEnabled })

  ipc.handle('insights.get', () => readInsights())
  ipc.handle('insights.reset', () => {
    context.dictations.resetInsights()
    return readInsights()
  })
  ipc.handle('insights.reliability', () => context.failures.summary())

  // -- diagnostics ---------------------------------------------------------
  ipc.handle('diagnostics.export', async () => {
    const stamp = new Date().toISOString().slice(0, 10)
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Save a diagnostic report',
      defaultPath: join(app.getPath('downloads'), `murmur-diagnostics-${stamp}.txt`),
      filters: [{ name: 'Text', extensions: ['txt'] }],
    })
    if (canceled || !filePath) return { path: null }

    const { arch, platform, release, cpus, totalmem } = await import('node:os')
    const report = await buildDiagnosticReport({
      app: {
        version: app.getVersion(),
        electron: process.versions.electron ?? '',
        chrome: process.versions.chrome ?? '',
        node: process.versions.node,
      },
      os: {
        platform: platform(),
        arch: arch(),
        release: release(),
        cpus: cpus().length,
        memoryGb: Math.round(totalmem() / 1024 ** 3),
      },
      settings: settings.get(),
      engines: context.engines.status(),
      reliability: context.failures.summary(),
      failures: context.failures.recent(50),
      logDirectory: logFilePath() ? app.getPath('logs') : null,
    })
    await writeFile(filePath, report, 'utf8')
    shell.showItemInFolder(filePath)
    return { path: filePath }
  })
  ipc.handle('diagnostics.openLogs', async () => {
    const error = await shell.openPath(app.getPath('logs'))
    if (error) throw new Error(error)
  })

  // -- dictionary ----------------------------------------------------------
  ipc.handle('dictionary.list', () => context.dictionary.list())
  ipc.handle('dictionary.create', (draft) => context.dictionary.create(draft))
  ipc.handle('dictionary.update', ({ id, patch }) => context.dictionary.update(id, patch))
  ipc.handle('dictionary.delete', ({ id }) => {
    context.dictionary.delete(id)
  })

  // -- snippets ------------------------------------------------------------
  ipc.handle('snippets.list', () => context.snippets.list())
  ipc.handle('snippets.create', (draft) => context.snippets.create(draft))
  ipc.handle('snippets.update', ({ id, patch }) => context.snippets.update(id, patch))
  ipc.handle('snippets.delete', ({ id }) => {
    context.snippets.delete(id)
  })

  // -- notes / scratchpad (PLAN §2.2.7) ------------------------------------
  // Every mutation broadcasts, because the Scratchpad window and the Hub's
  // Notes section can be open over the same rows at the same time.
  const notesChanged = (id: string | null): void => {
    ipc.broadcast(windows.allWebContents(), 'notes.changed', { id })
  }

  ipc.handle('notes.list', (query) => context.notes.list(query))
  ipc.handle('notes.get', ({ id }) => context.notes.get(id))
  ipc.handle('notes.create', (draft) => {
    const note = context.notes.create(draft)
    notesChanged(note.id)
    return note
  })
  ipc.handle('notes.update', ({ id, patch }) => {
    const note = context.notes.update(id, patch)
    notesChanged(note.id)
    return note
  })
  ipc.handle('notes.delete', ({ id }) => {
    context.notes.delete(id)
    notesChanged(null)
  })
  ipc.handle('notes.openWindow', ({ noteId }) => {
    // Main creates the note rather than the renderer, so the window opens onto
    // a row that already exists. Letting the new window create its own would
    // race its first autosave against its own mount.
    const note = noteId ? context.notes.get(noteId) : null
    const target = note ?? context.notes.create({ title: '', body: '' })
    if (!note) notesChanged(target.id)

    const window = windows.showNotes()
    // Told explicitly which note to show. The window cannot work it out: its
    // own fallback is "whichever sorts first", which is the newest note and
    // therefore never the older one the user just clicked in the Hub.
    //
    // Sent after `did-finish-load` when the window is still loading — a message
    // to a renderer that has not run its preload yet reaches nobody, and this
    // is the exact path that creates the window in the first place.
    const select = (): void => {
      if (!window.isDestroyed()) ipc.emit(window.webContents, 'notes.select', { id: target.id })
    }
    if (window.webContents.isLoading()) window.webContents.once('did-finish-load', select)
    else select()

    return target
  })

  // -- ask (PLAN §2.2.9) ----------------------------------------------------

  ipc.handle('ask.state', () => context.ask.state())
  ipc.handle('ask.open', ({ conversationId }) => context.ask.open(conversationId))
  ipc.handle('ask.search', ({ query }) => context.ask.search(query))
  ipc.handle('ask.rename', ({ id, title }) => context.ask.rename(id, title))
  ipc.handle('ask.deleteConversation', ({ id }) => context.ask.delete(id))
  ipc.handle('ask.clear', () => context.ask.clear())
  ipc.handle('ask.cancel', () => {
    context.ask.cancel()
  })
  /**
   * Awaited, so the renderer's promise resolves when the answer is *finished*
   * rather than when it was accepted — that is what re-enables the composer.
   *
   * Failures are reported by the service on `ask.event` and deliberately do not
   * also reject here. Rejecting would surface an IPC failure toast on top of
   * the error already rendered in the thread, for one underlying problem.
   */
  ipc.handle('ask.send', async (request) => {
    await context.ask.ask(request)
  })

  // -- style ---------------------------------------------------------------
  ipc.handle('style.get', () => context.style.get())
  ipc.handle('style.set', (patch) => context.style.set(patch))

  // -- vibe coding (PLAN §18.3) --------------------------------------------
  ipc.handle('coding.probe', () => {
    const frontmost = native().getFrontmostApp()
    const result = context.codeContext.probe(frontmost?.bundleId ?? null)
    // Deliberately not `...result`: the probe's own shape is internal, and
    // spreading it would let a future field carrying anything read from the
    // editor reach the renderer by accident. Named fields only.
    return {
      ide: result.ide,
      readable: result.readable,
      symbolCount: result.symbolCount,
      detail: result.detail,
      frontmostApp: frontmost?.name ?? null,
    }
  })

  // -- permissions ---------------------------------------------------------
  ipc.handle('permissions.status', () => checkPermissions())
  ipc.handle('permissions.request', ({ kind }) => requestPermission(kind))
  ipc.handle('permissions.openSystemSettings', ({ kind }) => {
    native().permissions.openSettings(kind)
  })

  // -- audio: frames from the hidden capture renderer ------------------------
  // Fanned out rather than handed straight to the orchestrator: dictation and
  // a meeting recording can be live at the same time. One copy per frame, and
  // every subscriber shares it — nothing downstream mutates a frame in place.
  context.frames.subscribe((pcm) => orchestrator.pushFrame(pcm))
  ipc.receive('audio.frame', (frame) => {
    context.frames.publish(framePcm(frame.pcm, frame.sampleCount))
  })
  ipc.receive('audio.flushed', ({ requestId }) => context.audio.flushed(requestId))
  // Windows loopback: the far side of a call, from the same hidden window.
  // Deliberately not fanned out to the frame bus — this is not the microphone,
  // and the dictation loop must never see it.
  ipc.receive('audio.systemFrame', (frame) => {
    context.loopbackAudio?.push(framePcm(frame.pcm, frame.sampleCount))
  })
  // The orchestrator only cares about errors mid-dictation (an idle error has
  // no dictation to fail). The Hub cares about *every* report — a permission
  // denied at the startup warm used to vanish here (HANDOFF item #4) — so the
  // last one is cached for `audio.captureStatus` and broadcast as
  // `audio.captureChanged`.
  let captureStatus: AudioCaptureStatus = { status: 'idle' }
  ipc.receive('audio.status', (status) => {
    // An error is sticky until the mic *proves itself* with a 'ready': the
    // warm-idle timer releases the stream a few minutes after startup, and the
    // resulting 'idle' must not wash away a "permission denied" the user has
    // never seen. Only working hardware clears the banner.
    const keepError = captureStatus.status === 'error' && status.status === 'idle'
    if (!keepError) {
      captureStatus = status
      lastCapture = status
      ipc.broadcast(windows.uiWebContents(), 'audio.captureChanged', status)
    }
    if (status.status === 'error') orchestrator.reportAudioError(status.message)
    if (status.status === 'ready') {
      if (status.fallbackFrom) {
        log.warn('the chosen microphone is missing; using the system default for now')
      }
      orchestrator.reportAudioReady()
    }
  })
  ipc.handle('audio.captureStatus', () => captureStatus)
  // The capture renderer meters at ~30 Hz; main is only the relay to the Bar,
  // which interpolates it up to 60 fps (PLAN §2.1).
  ipc.receive('audio.meter', (level) => {
    ipc.broadcast(windows.uiWebContents(), 'audio.level', level)
  })

  // -- audio devices: enumerated by the capture renderer, cached here --------
  let devices: AudioDeviceList = { devices: [] }
  ipc.receive('audio.devices', (next) => {
    devices = next
    ipc.broadcast(windows.uiWebContents(), 'audio.devicesChanged', next)
  })
  ipc.handle('audio.listDevices', () => devices)

  // -- meetings (PLAN §18.2) -------------------------------------------------
  const { meetings, meetingStore, systemAudio } = context

  ipc.handle('meeting.start', ({ title, appBundleId }) => meetings.start(title, appBundleId))
  ipc.handle('meeting.stop', () => meetings.stop())
  ipc.handle('meeting.state', () => meetings.state())
  ipc.handle('meeting.respondToOffer', async ({ accept, remember }) => {
    const offer = meetings.state()
    const bundleId = offer.state === 'offered' ? offer.appBundleId : null
    const title = offer.state === 'offered' ? offer.title : ''

    if (remember && bundleId) {
      const current = context.settings.get().meetings
      context.settings.set({
        meetings: {
          ...current,
          autoRecord: { ...current.autoRecord, [bundleId]: accept ? 'always' : 'never' },
        },
      })
    }

    if (!accept) {
      meetings.clearOffer()
      return meetings.state()
    }
    return meetings.start(title, bundleId)
  })

  ipc.handle('meeting.list', () => ({ meetings: meetingStore.list() }))
  ipc.handle('meeting.delete', ({ id }) => {
    const record = meetingStore.get(id)
    if (!record) return false
    // Remove the transcript too: leaving the file behind after the user asked
    // for the meeting to be deleted would be the wrong kind of surprise.
    try {
      rmSync(record.path, { force: true })
    } catch (error) {
      log.warn(`could not delete ${record.path}: ${String(error)}`)
    }
    return meetingStore.delete(id)
  })
  ipc.handle('meeting.reveal', ({ id }) => {
    const record = meetingStore.get(id)
    if (record) shell.showItemInFolder(record.path)
  })
  ipc.handle('meeting.openFolder', async () => {
    const folder = context.settings.get().meetings.folder ?? context.meetingsFolder
    mkdirSync(folder, { recursive: true })
    await shell.openPath(folder)
  })

  ipc.handle('meeting.systemAudioAccess', () => systemAudio.access())
  ipc.handle('meeting.requestSystemAudio', () => systemAudio.probe())

  // -- file transcription (PLAN §18.4) ---------------------------------------
  const { transcriber } = context

  ipc.handle('transcribe.begin', ({ fileName, totalMs }) => transcriber.begin(fileName, totalMs))
  ipc.handle('transcribe.push', ({ jobId, pcm, sampleCount, last }) =>
    // A view, not a copy: the contract has already verified the byte length.
    transcriber.push(jobId, new Float32Array(pcm, 0, sampleCount), last),
  )
  ipc.handle('transcribe.cancel', ({ jobId }) => transcriber.cancel(jobId))
  ipc.handle('transcribe.list', () => transcriber.list())
  ipc.handle('transcribe.result', ({ jobId }) => transcriber.result(jobId))
  ipc.handle('transcribe.clear', ({ jobId }) => {
    transcriber.clear(jobId)
  })
  ipc.handle('transcribe.export', async ({ jobId, format }) => {
    const result = transcriber.result(jobId)
    if (!result) throw new Error('That transcription no longer exists.')

    const { canceled, filePath } = await dialog.showSaveDialog({
      title: 'Save transcript',
      defaultPath: join(
        app.getPath('downloads'),
        transcriptionExportName(result.job.fileName, format),
      ),
      filters: [EXPORT_FILTERS[format]],
    })
    if (canceled || !filePath) return { path: null }

    const content =
      format === 'srt'
        ? transcriptionSrt(result.segments)
        : format === 'md'
          ? transcriptionMarkdown(result.segments, {
              fileName: result.job.fileName,
              totalMs: result.job.totalMs,
            })
          : transcriptionText(result.segments)

    await writeFile(filePath, content, 'utf8')
    return { path: filePath }
  })

  // -- bar: click-through everywhere except the pill (PLAN §2.1) -------------
  ipc.receive('bar.pointerRegion', ({ interactive }) => {
    setBarInteractive(windows.bar(), interactive)
  })
  ipc.receive('bar.warmedUp', () => {
    context.barWarmedUp()
  })

  // -- debug: unpackaged builds only ---------------------------------------
  if (context.isDev) {
    ipc.handle('debug.simulateDictation', async () => {
      await simulateDictation(machine)
    })
    // Purely a display state: broadcast and nothing else. The updater is never
    // touched, so this cannot start a download or install anything.
    ipc.handle('debug.pushUpdateState', (state) => {
      ipc.broadcast(windows.uiWebContents(), 'app.updateChanged', state)
    })
    ipc.handle('debug.pushLevel', ({ level }) => {
      ipc.broadcast(windows.uiWebContents(), 'audio.level', { level })
    })
    ipc.handle('debug.simulateHotkey', ({ action }) => {
      // Drives the *real* pipeline, so a dev machine with no event tap can
      // still exercise capture → VAD → STT → polish → insert end to end.
      // `synthetic` keeps the bridge's physical-state watchdog disarmed — the
      // HID system rightly reports "not held" for a key nobody pressed.
      context.hotkeys.handle({ type: action, timestamp: Date.now(), synthetic: true })
    })

    // `kill -USR2 <pid>` is the terminal-driven twin of debug.simulateHotkey:
    // each signal alternates a synthetic hotkey down/up through the real
    // pipeline. It exists so a shell can run a whole dictation hands-off —
    // signal, `say` a sentence at the microphone, signal again — which is how
    // the loop is exercised on a machine nobody is sitting at. Unpackaged
    // builds only, like everything else in this block.
    let signalHeld = false
    process.on('SIGUSR2', () => {
      signalHeld = !signalHeld
      context.hotkeys.handle({
        type: signalHeld ? 'down' : 'up',
        timestamp: Date.now(),
        synthetic: true,
      })
    })
    ipc.handle('debug.barWindow', () => {
      const window = windows.bar()
      return {
        visible: window.isVisible(),
        bounds: window.getBounds(),
        alwaysOnTop: window.isAlwaysOnTop(),
        visibleOnAllWorkspaces: window.isVisibleOnAllWorkspaces(),
      }
    })
    ipc.handle('debug.injectPcm', ({ durationMs, amplitude, frequencyHz, samples }) => {
      const samplesPerFrame = Math.round((AUDIO.sampleRate * AUDIO.frameMs) / 1000)
      let produced = 0
      let frames = 0

      // Prefer raw samples when the agent injects a real speech file (G7).
      if (samples && samples.length > 0) {
        while (produced < samples.length) {
          const n = Math.min(samplesPerFrame, samples.length - produced)
          const frame = new Float32Array(n)
          for (let i = 0; i < n; i++) {
            const v = samples[produced + i] ?? 0
            frame[i] = Math.max(-1, Math.min(1, v))
          }
          context.frames.publish(frame)
          produced += n
          frames += 1
        }
        return { frames, sampleCount: produced }
      }

      const totalSamples = Math.max(1, Math.round((AUDIO.sampleRate * durationMs) / 1000))
      let phase = 0
      const twoPiF = (2 * Math.PI * frequencyHz) / AUDIO.sampleRate

      while (produced < totalSamples) {
        const n = Math.min(samplesPerFrame, totalSamples - produced)
        const frame = new Float32Array(n)
        for (let i = 0; i < n; i++) {
          // Soft envelope so levels are non-zero and VAD sees energy.
          const t = (produced + i) / totalSamples
          const env = Math.sin(Math.PI * Math.min(1, Math.max(0, t * 1.05)))
          frame[i] = amplitude * env * Math.sin(phase)
          phase += twoPiF
        }
        context.frames.publish(frame)
        produced += n
        frames += 1
      }

      return { frames, sampleCount: produced }
    })
    ipc.handle('debug.injectSystemPcm', ({ durationMs, amplitude, frequencyHz, samples }) => {
      const samplesPerFrame = Math.round((AUDIO.sampleRate * AUDIO.frameMs) / 1000)
      let produced = 0
      let frames = 0

      const push = (frame: Float32Array): void => {
        context.meetings.pushSystemFrame(frame)
        frames += 1
      }

      if (samples && samples.length > 0) {
        while (produced < samples.length) {
          const n = Math.min(samplesPerFrame, samples.length - produced)
          const frame = new Float32Array(n)
          for (let i = 0; i < n; i++) {
            frame[i] = Math.max(-1, Math.min(1, samples[produced + i] ?? 0))
          }
          push(frame)
          produced += n
        }
        return { frames, sampleCount: produced }
      }

      const totalSamples = Math.max(1, Math.round((AUDIO.sampleRate * durationMs) / 1000))
      const twoPiF = (2 * Math.PI * frequencyHz) / AUDIO.sampleRate
      while (produced < totalSamples) {
        const n = Math.min(samplesPerFrame, totalSamples - produced)
        const frame = new Float32Array(n)
        for (let i = 0; i < n; i++) {
          const t = (produced + i) / totalSamples
          frame[i] = Math.sin(twoPiF * (produced + i)) * amplitude * Math.sin(Math.PI * t)
        }
        push(frame)
        produced += n
      }
      return { frames, sampleCount: produced }
    })

    ipc.handle('debug.snapshot', () => ({
      app: {
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        isDev: context.isDev,
        native: describeNative(),
      },
      dictation: machine.getState(),
      engines: engines.status(),
      capture: lastCapture,
    }))
    ipc.handle('debug.insertText', ({ text }) => {
      const result = context.injector.insert(text)
      return {
        ok: result.ok,
        method: result.method,
        ...(result.error ? { error: result.error } : {}),
      }
    })
  }

  return ipc
}
