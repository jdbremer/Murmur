# Reliability audit: the dictation flow, end to end (2026-12-13)

Scope: `main` at `884c9d2` (0.7.0). This was a read-only audit in six parallel passes: input, mic capture,
speech-to-text, orchestrator/polish/insert, app lifecycle, and real usage data plus test coverage.
Findings marked **✔** were re-checked against the code by a second reader. The rest are confirmed by
reading the code path once, unless they are marked _plausible_.

## Verdict

The happy path is good. Run ids, teardown, speculative-polish keying, sidecar process groups, the mac
tap thread and the guards around polish are all careful work. Polish never failed in the 94 recorded
dictations.

The app is not yet bulletproof, and the gaps share one shape. **Every failure path ends in
`#teardown` → `#buffer.clear()`, and history is written only after a successful paste.** A failure at
any stage therefore loses the user's words without a trace. We found at least twelve separate routes into
that one sink. The app also keeps no log file and records no failed dictations, so it cannot know how
often any of this happens.

Fixing the findings one at a time would work, but four structural changes close most of them at once.

### The four structural changes

1. **An utterance journal: never lose words.** At key-down, create a history row with state
   `capturing`. Spool PCM to `userData/utterances/<id>.pcm` as it arrives. Advance the state through
   `transcribed → polished → inserted`, or to `failed(stage, reason)`. Failures keep the audio and any
   partial text, and the Hub and pill offer **Retry** and **Copy**. Audio is deleted once the paste
   succeeds (or after N days for failures). This converts every data-loss finding below into a
   recoverable failure.
2. **Run contexts instead of one orchestrator-wide state.** Move `#abort`, `#buffer`, `#phase`
   and the transcriber into a per-run object. Then a press during processing starts a new capture (inserts
   are serialised in order), Repolish can't abort a live dictation, and timeouts belong to the run that
   armed them.
3. **One supervisor for every child process.** This covers whisper/llama sidecars, the ONNX
   utilityProcess, the audio capture renderer and the Bar renderer. Each gets crash detection
   (`render-process-gone` / `child-process-gone` / exit), a liveness probe (hang detection after a
   timeout, and on `powerMonitor.resume`), restart with backoff that resets on success, and a
   user-visible status. Today the sidecars get most of this, the ONNX host gets part, and the renderers
   get none.
4. **Observability.** Add a rotating log file in `app.getPath('logs')`, failure rows in the journal,
   a "Reliability" panel in Insights (failures by stage over 30 days), and a one-click diagnostic export
   with transcripts redacted. Without it, none of the fixes below can be measured in the field.

## What the usage data says (94 dictations, Sep 3 – Nov 12; 567 all-time)

- **Release → paste:** p50 1.25 s, p90 2.4 s, max 3.7 s. **Polish is the bottleneck**: 74% of the wait
  on Parakeet + Gemma-3-4B, where STT p50 is 221 ms. The wait grows with length, reaching about 2.3 s
  beyond 30 s of speech.
- **Key-down → first audio frame:** p50 426 ms, p90 1.49 s, max 1.86 s, and over 1 s in 14 of 58
  rows. The start chime and the "listening" pill fire before the mic is open.
- **Likely lost tail:** a 33 s dictation produced 7 words, because the voice detector called the last
  28 s silent and nothing was decoded. In 21 of 58 traced rows the post-release decode was skipped by
  the same gate.
- Two Whisper "Thank you." hallucinations were pasted raw, because polish skips text of 3 words or
  fewer.
- Polish: 0 failures, rejections or truncations, and 24 of 87 outputs were identical to the raw text.
- **Only successes are recorded, and there is no log file**, so the failure rate is unknown.
- Usage dropped from 473 dictations in August to 94 in Sep–Nov, and there are none since Nov 12.
- Tests: 1,664 tests in 83 files all pass on HEAD, in about 5 s. The **main checkout's `node_modules` is
  half-deleted**: `.bin` is empty and 249 of 520 packages have no `package.json`. Run `npm ci` there.

## Findings

Severity: **L** = loses the user's words or data · **B** = dictation broken until the user acts ·
**D** = degraded · **S** = security or release integrity.

### Tier 0: words lost

| #   | Sev | Finding                                                                                                                                                                                                                                                                                                                                                                                               | Where                                                                                  |
| --- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | L ✔ | **A failed insert discards the transcript.** History is written only after a successful paste. Reachable via secure input turning on mid-run, Accessibility missing (not prechecked), an elevated window on Windows, or Linux layouts without `v`.                                                                                                                                                    | `dictation/orchestrator.ts:717-731`, persist at `:749`                                 |
| 2   | L ✔ | **The STT budget is a fixed 30 s for up to 5 min of audio.** Inside it, the in-flight partial must finish, the uncapped tail must decode, and if any partial failed, the _entire_ utterance is re-decoded. On timeout, both the PCM and the already-decoded `#text` are discarded. Aborting does not stop whisper-server, so the next dictation queues behind the abandoned decode. This is issue #6. | `orchestrator.ts:583-596`, `config.ts:126`, `incremental-transcriber.ts:77-96`         |
| 3   | L ✔ | **One empty partial (a cough, a laugh) disables incremental decoding for the rest of the utterance** (`throw 'Empty partial transcription'` → `#failed`). This forces #2's whole-utterance fallback and feeds #6.                                                                                                                                                                                     | `incremental-transcriber.ts:154`                                                       |
| 4   | L ✔ | **Parakeet/ONNX reloads mid-dictation** whenever _any_ model download finishes, or the polish model, level, language or endpoint changes. `OnnxRuntimeEngine.load` has no same-model short-circuit (whisper does), and the host disposes the sessions under an in-flight `run()`. Every reload also leaks the `joint` session.                                                                        | `engines/stt/onnx-runtime.ts:83`, `engines/coordinator.ts:134`, `onnx/host.ts:512-518` |
| 5   | L   | **A sidecar or utility-process crash mid-request is not retried.** The restart takes seconds, the fallback hits "not ready", and the audio is cleared.                                                                                                                                                                                                                                                | `engines/stt/whisper-cpp.ts:183-200`, `onnx-runtime.ts:141,242`                        |
| 6   | L   | **Moonshine silently truncates at 194 tokens** (about 60 s); the host ignores `truncated`.                                                                                                                                                                                                                                                                                                            | `onnx/moonshine-decode.ts:56,183`, `onnx/host.ts:451-463`                              |
| 7   | L ✔ | **Repolish times out the live dictation.** `#withTimeout` aborts `this.#abort`, which belongs to whatever dictation is in flight.                                                                                                                                                                                                                                                                     | `orchestrator.ts:1092-1101`, `:1114`                                                   |
| 8   | L ✔ | **A press while the previous dictation is processing is silently ignored.** It gets a debug log, no cue and no error, and the whole second utterance is lost.                                                                                                                                                                                                                                         | `orchestrator.ts:256-261`, `hotkey.ts:320`                                             |
| 9   | L   | **A mic that disappears mid-utterance** (AirPods die, USB unplugged) fails the run and clears the buffer. A 3-minute hands-free take is gone. It also fails runs that are past listening, whose audio was already complete.                                                                                                                                                                           | `renderer/audio/capture.ts:226-232`, `orchestrator.ts:508-511`                         |
| 10  | L ✔ | **A settings file that fails validation on any one field resets _all_ settings**, and the reset is then written over the real file. Retention falls back to 90 days, so a user who chose "off" loses older history at the boot sweep. The trigger can be as small as downgrading after picking a new enum value.                                                                                      | `store/settings-store.ts:77-86`, `index.ts:210`                                        |
| 11  | L ✔ | **A newer schema, or any transient DB error, quarantines the whole history.** `migrate()` deliberately throws on a newer schema, but `openDatabase` treats that as corruption and starts empty. Dev and packaged builds share userData, so running one older branch is enough. Disk-full, EACCES and SQLITE_BUSY take the same path.                                                                  | `store/db.ts:64-104`, `migrations.ts:626`                                              |
| 12  | L   | **The clipboard restore keeps only text and HTML.** An image or file on the clipboard is wiped by every dictation. `dispose()` on quit cancels the restore.                                                                                                                                                                                                                                           | `dictation/injector.ts:164-199`                                                        |
| 13  | L   | **Quitting mid-pipeline** (including an auto-update restart) cancels without saving. Stopping a meeting and quitting quickly loses the meeting's tail.                                                                                                                                                                                                                                                | `index.ts:922-934`, `meeting/recorder.ts:237,292`                                      |
| 14  | L   | **One Esc discards up to 5 minutes of hands-free speech**, and the focused app never gets the key.                                                                                                                                                                                                                                                                                                    | `dictation/escape.ts:35`, `orchestrator.ts:440-462`                                    |

### Tier 1: broken until restart or user action

| #   | Sev | Finding                                                                                                                                                                                                                                                                                                                                                | Where                                                                     |
| --- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| 15  | B ✔ | **A crashed capture renderer or Bar renderer is never detected.** There is no `render-process-gone` / `unresponsive` handler anywhere in main. The dead webContents isn't destroyed, so it is never recreated. Every dictation says "Didn't catch that", meetings lose mic audio, and the red recording dot can vanish.                                | `windows/manager.ts:247-255`, `index.ts:263`                              |
| 16  | B ✔ | **macOS: after a lost key-up is recovered, the next press is swallowed.** The mac addon never exports `releaseHotkeyLatch`, so `index.js` adopts a no-op stub. The watchdog's recovery never resets native `gHotkeyDown`. If another tap (such as Wispr) keeps eating ups, it "works every other time".                                                | `packages/native/src/murmur_native.mm:1206-1228`, `:190`; `hotkey.ts:414` |
| 17  | B   | **macOS: releasing right ⌘/⌥ while the left twin is held is missed** (`ModifierHeld` checks the generic bit), which then leads to #16.                                                                                                                                                                                                                 | `murmur_native.mm:176-179`                                                |
| 18  | B   | **Windows: Esc, or any failure while the key is held, restarts recording on the next auto-repeat.** `releaseLatch` clears native state while the key is physically down. Failures at key-down loop at about 30/s.                                                                                                                                      | `win/murmur_native_win.cpp:873`, `hotkey.ts:221-232`                      |
| 19  | B   | **A dead hotkey listener is never noticed.** Revoked and re-granted permissions, or Windows silently removing a slow LL hook, leave the key dead while the Hub says "granted". The fn tap silently degrades to listen-only if Accessibility was missing at start, and never upgrades.                                                                  | `hotkey.ts:168`, `murmur_native.mm:416-463`                               |
| 20  | B   | **A hung engine is never restarted.** Only exits are watched, so every dictation waits 30 s and fails. There is no health probe after a timeout or on resume.                                                                                                                                                                                          | `engines/sidecar.ts:392`, `onnx-runtime.ts:282`                           |
| 21  | B   | **A stale sidecar's late `failed` event can poison the new engine's status** after a model switch, leaving `crash-loop` and refusing every dictation. ONNX `#restarts` never resets, so 4 crashes over the app's whole lifetime mean a permanent crash-loop.                                                                                           | `whisper-cpp.ts:162,230`, `onnx-runtime.ts:66,253`                        |
| 22  | B   | **A selected mic that is missing has no fallback.** `deviceId: {exact}` throws, and every dictation fails until Settings is changed.                                                                                                                                                                                                                   | `renderer/audio/capture.ts:149`                                           |
| 23  | B ✔ | **Windows: meeting system audio is always rejected.** Loopback sends `sampleCount: 0` against a `.positive()` schema. In production, main's `receive` throws about 10 times a second (error dialog storm).                                                                                                                                             | `renderer/audio/loopback.ts:77`, `shared/ipc/typed.ts:176`                |
| 24  | B   | **No global error handling.** `void bootstrap()` has no catch, and there are no `uncaughtException` / `unhandledRejection` handlers. A boot throw leaves a zombie holding the single-instance lock. `before-quit` is registered only after engines load (up to about 60 s), so quitting during boot orphans the sidecars. Windows never reaps orphans. | `index.ts:103`, `:849-914`                                                |
| 25  | B   | **The external STT endpoint is never re-probed** after it goes down, and its segments are decoded without context, which reintroduces the 0.6.10 false full stops.                                                                                                                                                                                     | `engines/stt/external.ts:58-121`                                          |
| 26  | B   | **Text goes to whatever app has focus at paste time.** The frontmost app is captured at key-down and never compared again. ⌘-Tab during polish pastes into the wrong window.                                                                                                                                                                           | `orchestrator.ts:268, 704-716`                                            |
| 27  | B   | **Linux: Command Mode acts on stale PRIMARY selections from any app**, and it is on by default.                                                                                                                                                                                                                                                        | `linux/murmur_native_linux.cpp:604-690`                                   |

### Tier 2: quality and latency

| #   | Sev | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                | Where                                                                    |
| --- | --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 28  | D ✔ | **The cold mic clips first words.** `getUserMedia`, a new AudioContext and `addModule` run on every press, the pre-roll is empty outside meetings, and the cue and pill say "talk" before the mic opens. The measured p50 is 426 ms. (Holding the mic open between dictations was removed on purpose because of AirPods and the orange dot, so **gate the cue on the first frame, keep the AudioContext and worklet alive, and stop only the track**.) | `audio/controller.ts:77-98`, `capture.ts:135-254`, `orchestrator.ts:379` |
| 29  | D   | **There is no post-roll at key-up.** Buffers in flight (100–200 ms on Bluetooth) and a last word spoken as the key is released are cut.                                                                                                                                                                                                                                                                                                                | `orchestrator.ts:396`, `controller.ts:101-131`                           |
| 30  | D ✔ | **The voice detector drops whispered or quiet speech.** A zero-crossing band of 0.005–0.35 excludes unvoiced speech, which leads to "Didn't catch that" with no retry. The 28 s gap above is this.                                                                                                                                                                                                                                                     | `audio/vad.ts:78-79`, `config.ts:204-222`                                |
| 31  | D   | **Stale pre-roll audio is glued onto the next dictation** (for example a meeting's last 300 ms, hours later). Frame `ts` is discarded.                                                                                                                                                                                                                                                                                                                 | `orchestrator.ts:480`, `ipc/register.ts:547`                             |
| 32  | D   | **Hotkey chords start dictations.** fn+Delete, right-⌘+C and AltGr accents start a session, and two of them quickly can latch hands-free.                                                                                                                                                                                                                                                                                                              | `murmur_native.mm:247-275`, `hotkey.ts`                                  |
| 33  | D   | **The polish timeout doesn't scale** with length or tokens/s, and the speculative wait and a cold model reload share the same 20 s.                                                                                                                                                                                                                                                                                                                    | `orchestrator.ts:644,1015`, `config.ts:128`                              |
| 34  | D   | **Mid-sentence lowercasing hits proper nouns and snippet expansions** ("…met with sarah").                                                                                                                                                                                                                                                                                                                                                             | `dictation/sentence-case.ts:68-82`                                       |
| 35  | D   | **Whisper tail decodes bypass the hallucination guard.** A one-segment "Thank you." can't be stripped; `suppress_nst` isn't sent.                                                                                                                                                                                                                                                                                                                      | `incremental-transcriber.ts:80-133`, `stt/transcript.ts:151`             |
| 36  | D   | **A paste is reported as successful when it went nowhere** (no editable focus, an app that drops synthetic keys), and the clipboard is then restored, so the text is only in History.                                                                                                                                                                                                                                                                  | `murmur_native.mm:584`, `injector.ts:142`                                |
| 37  | D   | **Transcripts land in clipboard managers and Win+V cloud history.** They have no transient/concealed pasteboard markers.                                                                                                                                                                                                                                                                                                                               | `injector.ts:40-176`                                                     |
| 38  | D   | **Whisper threads are hard-coded to 4** (Windows is CPU-only), which makes #2 far likelier.                                                                                                                                                                                                                                                                                                                                                            | `engines/stt/whisper-cpp.ts:149`                                         |
| 39  | D   | **Every launch runs a full `PRAGMA integrity_check`**, synchronously, before any window.                                                                                                                                                                                                                                                                                                                                                               | `store/db.ts:67`                                                         |

### Tier 3: security and release integrity

| #   | Sev | Finding                                                                                                                                                                                                                                              | Where                                              |
| --- | --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 40  | S   | **Packaged builds honour `ELECTRON_RENDERER_URL`** (which loads privileged windows from any URL) and `MURMUR_SIDECAR_DIR` (which runs any binary with mic and AX grants). No Electron fuses are set, so RunAsNode and NODE_OPTIONS are live.         | `windows/renderer.ts:16`, `engines/sidecar.ts:144` |
| 41  | S   | **`release.yml` deletes a release without checking that it is a draft**, only _warns_ on unsigned mac builds (an unsigned zip breaks auto-update for everyone), doesn't assert tag == version, and Windows sidecar downloads aren't checksum-pinned. | `.github/workflows/release.yml:254-339`            |
| 42  | S   | **CI and release ran on the retired `macos-14` image.** Fixed to `macos-15` in the working tree; not yet committed.                                                                                                                                  | `.github/workflows/*.yml`                          |
| 43  | D   | **Packaged builds keep no log**, and one meeting path logs transcript text unredacted.                                                                                                                                                               | `logging.ts:73-91`, `meeting/recorder.ts:380`      |
| 44  | D   | **The 6-hourly update check wipes a downloaded update's "Restart" state.**                                                                                                                                                                           | `updates.ts:234-274`                               |

## Fix plan

Ordered so each phase is shippable on its own.

**Phase 1: stop losing words (about 1 week).** Build the utterance journal (structural change 1), which
closes 1, 2, 5, 9, 13 and 14 as "recoverable". Also:

- Repolish gets its own AbortController (7).
- A busy press plays a refusal cue now; queued capture comes later with run contexts (8) — done 2026-12-14, see the status note under the fix plan.
- An empty partial is "nothing said", not a failure (3).
- ONNX same-model short-circuit, and defer STT reloads until idle (4).
- Retry once after an engine restart (5).
- Moonshine chunking (6).
- Field-level settings recovery, with no retention sweep after a recovery (10).
- A newer schema refuses rather than quarantines; quarantine only on CORRUPT/NOTADB; separate dev userData (11).
- Snapshot all clipboard formats (12).
- Re-check focus before pasting (26).

> **Phase 1 status (2026-12-13, branch `reliability/phase-1`).** Done, apart from three changes to
> the plan:
>
> - The journal became a _rescue_ store (`store/rescue.ts`, migration v10). It keeps a dictation
>   only when it fails, rather than journalling every dictation as it happens. Failures before
>   release are rescued too: a cancel of a take of 10 s or more, a mic loss with audio captured,
>   or a quit mid-pipeline. A crash of the main process itself still loses the take in flight; that
>   needs the write-ahead journal, which goes with run contexts.
> - The busy press gives a visual "not yet" shake of the pill instead of a cue. The cue envelopes
>   are fitted to a reference, and a third sound needs that same work.
> - "Defer STT reloads until idle" and "separate dev userData" are not done. Only the same-model
>   short-circuit landed. Dev keeps sharing userData because models are gigabytes. The newer-schema
>   refusal covers the main risk instead: a dev build no longer quarantines a newer database.
>
> Still open from the plan: the Finder file-copy clipboard case, which needs a native pasteboard
> snapshot (12 covers text, HTML, RTF and images only), and queued capture while busy (8).

**Phase 2: self-healing (about 1 week).**

- The supervisor (structural change 3), which closes 15, 20 and 21.
- Mac `ReleaseHotkeyLatch` plus native reset from the watchdog, and right-modifier bits (16, 17).
- "Ignore until physical up" on Windows (18).
- Listener liveness, and restart on permission change (19).
- Default-device fallback (22).
- The loopback `sampleCount` fix, with main-side validation that logs and drops instead of throwing (23).
- Global handlers and early lifecycle registration (24).

**Phase 3: feel (overlaps the streaming session).**

- Gate the cue on the first frame, keep the AudioContext warm, add a 250 ms post-roll (28, 29).
- Soft voice-detection gate (30); timestamped pre-roll (31); chord cancel (32).
- Scaled polish budget (33); sentence-case fix (34); tail guard (35); paste verification (36);
  transient pasteboard (37); thread count (38).

**Phase 4: observability and release safety.** Log file, Reliability panel and diagnostic export
(structural change 4, plus 43). Also: fuses and dev-variable gating (40), release.yml hardening (41),
the update-state fix (44), and `quick_check` at boot (39).

**Run contexts (structural change 2)** is the one real rewrite. It replaces the orchestrator's
singleton state with per-run objects. Do it after Phase 1, because the journal defines the run's
lifecycle, and coordinate with the streaming-STT session, which is changing
`incremental-transcriber.ts` and the ONNX host.

> **Phases 2–4 status (2026-12-13, same branch, uncommitted).** Done, with these notes:
>
> - **Phase 2.** Renderers are supervised (`windows/supervise.ts`): reload with backoff, give-up
>   after a crash loop, hang → kill → reload, and audio resync on recovery. Engines expose
>   `checkHealth` (a stage timeout recycles the engine; resume probes first). Stale-child events
>   are identity-guarded in whisper and ONNX. The hotkey gets a liveness poll, ignore-until-up after a
>   latch release (mac and Windows), and device-mask right modifiers. Also done: mic fallback to
>   the default device, the persistent capture graph, the loopback fixes, invalid IPC messages
>   dropped and logged, and global handlers. Findings 25 (the external endpoint re-probes and
>   recovers) and 27 (Linux selection gated on the active window's client) are done too.
> - **Phase 3.** All of 28–38. Chord cancel (32) is native on mac and Windows only; Linux reports
>   no chords. Paste verification (36) needs a readable text-before-cursor, so it is mac only and
>   silent elsewhere. The transient pasteboard (37) is native on mac and Windows.
> - **Phase 4.** Rotating `murmur.log` in the OS log folder. `dictation_failures` (migration v11) feeds a
>   Reliability card in Insights and a redacted diagnostic export. Also done: fuses (verified on a
>   packaged build), dev-variable gating, release.yml (tag == version, a draft-only delete,
>   Developer ID required on tags, ad hoc signing for rehearsals) with Windows sidecar digests
>   pinned in both the fetch scripts and the in-app installer, the update-state fix, and
>   `quick_check`.
> - **Write-ahead journal.** `store/journal.ts` spools each dictation's audio to
>   `userData/utterances/` as 16-bit PCM and discards it on any handled end. A spool left by a
>   process that died becomes a rescue at the next launch. The crash gap noted under Phase 1 is
>   closed.
> - **Run contexts: done (2026-12-14, `claude/queued-capture`, after the streaming-STT merge).**
>   Everything a press owns lives on a per-take `Run` in `orchestrator.ts`: controller, buffer,
>   silence tracker, phase, transcriber, speculation and prepare, stage timer, journal entry, and a
>   `turn` promise. The orchestrator holds at most one capturing take plus a queue of up to three
>   past listening (`MAX_PENDING_TAKES`; a fourth press is refused with the busy shake).
>   Queued capture while busy (8) is done:
>   - **Pastes land in press order.** A take awaits the `turn` of the take pressed before it, which
>     resolves only once that take and everything before it has pasted, failed or been cancelled.
>     **If an earlier take fails, later takes still paste**; its words are rescued as before. The
>     wait sits after transcription and before polish: the model has one slot, so polishing
>     alongside an earlier take would only queue in the gate with this take's polish timeout
>     already running. Capture and transcription overlap; polish and paste are serial. A
>     queued take reads the cursor again at its turn, so casing and spacing see the earlier paste.
>     A take pressed behind others never enters command mode: its selection would be stale.
>   - **The pill** shows the take being recorded; with none, the take that pastes next. The others
>     are `queued` / `queueFailed` marks on `listening`, `processing` and `inserting` (left out at
>     zero, so a lone dictation's events are unchanged): dots at the trailing edge, a red dot for a
>     failure. A failure while others are in flight is held and shown in place of the ✓ once all
>     have settled (the latest wins). The state machine gained `processing`/`inserting` →
>     `listening`, `listening` → `inserting`, `inserting` → `processing` and `inserting` →
>     `inserting`. `inserted` is sent once, for the last take. The live caption's `final` is sent
>     only for the newest take.
>   - **Esc and the cancel chord discard only the take being recorded**; earlier takes still paste.
>     The Bar's own Esc/cancel does the same while listening and cancels everything otherwise.
>     Tray pause and quit cancel every take, each rescued.
>   - Not yet watched in the real Bar, nor felt with two real holds back to back.

## Tests to add, in order of what they would have caught

1. STT process lifecycle: crash mid-request, restart while a dictation waits, hang, and crash-loop shown
   in the UI. `onnx-runtime.ts` and `onnx/host.ts` (about 900 lines) have no tests.
2. The incremental transcriber on quiet or noisy real speech, plus empty-partial and long-fallback
   paths versus the timeout.
3. Insertion races: clipboard changed during the restore window, focus change, non-text clipboard
   formats.
4. Renderer crash, then recovery.
5. Orchestrator: polish timeout, insert timeout, truncated polish, no first frame.
6. Settings with one invalid field; a DB with a newer schema version.

## Already solid (don't "fix" these)

- Run-id checks after every await.
- The flush handshake (generation-tagged, 250 ms bound).
- Mic leases.
- Speculative-polish keying.
- The polish fallback to raw text on every live-path failure.
- Sidecar process-group kills and POSIX orphan reaping.
- The STT queue priority.
- The mac tap thread and its teardown order.
- fn matched by key code 63.
- Synthetic-key tagging.
- The HID watchdog's two-miss rule.
- Tap-then-tap double-tap.
- Atomic settings writes.
- A pre-migration `VACUUM INTO` backup.
- Retention touches only `dictations`.
- No install-on-quit.
- Sandboxed, context-isolated renderers.
