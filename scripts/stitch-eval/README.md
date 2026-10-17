# Segment stitching evaluation

This opt-in check replays speech with mid-sentence pauses through the
production `IncrementalTranscriber` and a real, owned whisper-server, at the
recording's own cadence, so the transcriber cuts where it would in the app.
Each passage is also decoded whole, as the reference stitching should match.
It does not open the microphone, paste, or touch the user database.

It scores what bad stitching produces rather than recognition accuracy: a
full stop or ellipsis where the speaker only paused (`falseStops`,
`ellipses`), a capital that only follows from one (`falseCaps`), and a real
sentence end the transcript runs through (`missedStops`). Word error rate is
reported so a change cannot trade stops for misrecognitions unseen. Look at
`missedStops` next to `falseStops`: a transcript with no punctuation at all
has no false stops.

Render the passages in `cases.json` (each `|` becomes a pause) with macOS
`say`. A pause has to be longer than `DICTATION_STREAM.silenceMs` to cut:

```sh
scripts/stitch-eval/make-cases.sh /absolute/path/to/wav Reed 750
```

Create a local JSON configuration, with absolute paths:

```json
{
  "resourcesPath": "/Applications/Murmur.app/Contents/Resources",
  "stt": {
    "modelId": "whisper-large-v3-turbo-q5_0",
    "engine": "whisper-cpp",
    "directory": "/absolute/path/to/whisper-model",
    "files": ["ggml-large-v3-turbo-q5_0.bin"]
  },
  "wavDirectory": "/absolute/path/to/wav",
  "only": ["warranty"]
}
```

`only` is optional. Run from the repository root after `npm ci`:

```sh
MURMUR_STITCH_CONFIG=/absolute/path/to/config.json MURMUR_STITCH_LABEL=after \
  npx vitest run --config scripts/stitch-eval/vitest.config.ts
```

The result file defaults to `.agent/stitch-eval/results.json` (override with
`MURMUR_STITCH_OUTPUT`). It holds a summary per mode, and per case the text,
score, release-to-transcript time, and every partial request with its context.
To measure a change, run it in a second worktree of the commit before and
compare the summaries; replay is deterministic at a given cadence, so one run
per side is enough. `releaseMs` here is speech recognition only; release to
paste with polishing is `scripts/latency-eval`.

Voices differ more than runs do. With Samantha, even the whole-utterance
decode puts a stop at most 900 ms pauses, and Whisper often returns short
clips with no punctuation at all; Reed at 750 ms reproduced the artifacts in
real 0.6.10 dictations ("the manufacturer would... except the warranty
claim"). Check both before drawing a conclusion.
