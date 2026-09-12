# Dictation latency evaluation

This opt-in benchmark replays mono 16 kHz PCM16 WAVs at their recorded cadence
through the production dictation orchestrator and real local Whisper/llama
engines. It starts isolated sidecars and stops them afterward. It does not open
the microphone, paste into another app, or touch the user database.

For each case it compares the original batch sequence (STT and polish both
start after release) with preparation, incremental transcription, and exact
speculative reuse during recording. Both paths run with a cold polish server
and with a prepared server. Whisper's first inference is excluded. Results
include raw and polished text, release-to-ready duration, and the new timing
trace. The injector is a no-op: actual target rendering must be checked
separately. Review wording as well as timing; the built-in guard only catches
gross polish failures.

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
  "polish": {
    "modelId": "granite-4.1-3b-instruct-q4_k_m",
    "engine": "llama-cpp",
    "directory": "/absolute/path/to/granite-model",
    "files": ["granite-4.1-3b-Q4_K_M.gguf"]
  },
  "cases": [
    { "name": "continuous", "wav": "/absolute/path/to/continuous.wav" },
    { "name": "pause-before-release", "wav": "/absolute/path/to/short.wav", "pauseMs": 2000 }
  ]
}
```

Run from the repository root after `npm ci`:

```sh
MURMUR_LATENCY_CONFIG=/absolute/path/to/config.json \
  npx vitest run --config scripts/latency-eval/vitest.config.ts
```

The result file defaults to `.agent/latency-eval/results.json`; override with
`MURMUR_LATENCY_OUTPUT`. Keep recordings and results outside version control.
Use synthetic passages for shared evidence. Include corrections across pauses,
proper names, numbers, repetitions, and speech longer than the 12-second
segment limit. Repeat runs and compare distributions before drawing a general
performance conclusion. The harness is intentionally outside `npm test`.

`MURMUR_NGRAM=1` enables experimental n-gram decoding only for the measured
Granite model on Apple Silicon and a binary that advertises the required
flags. It is off by default: the initial long-passage gain did not generalize
to the broader corpus. These are local process environment variables, not
application settings.
