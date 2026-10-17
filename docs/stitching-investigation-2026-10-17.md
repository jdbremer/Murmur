# Segment stitching investigation — October 17, 2026

0.6.10's incremental transcriber put full stops and ellipses in the middle of sentences. It cut a dictation at every 700 ms pause and decoded each piece on its own, with only the Dictionary as Whisper's prompt, then joined the pieces with a space. Whisper treated every piece as a whole utterance and closed it: "If I hosted this myself. in my own Kubernetes cluster", "the manufacturer would... except the warranty claim". The fix re-decodes the whole utterance so far at each pause during recording. Only the audio after the last pause is decoded separately at release, so the wait after release does not grow. With the voice that reproduced the defect, false stops fell from 37 to 5 over 11 passages and word error rate from 2.4% to 0.6%, the same as decoding each recording whole. Release-to-paste stayed within run-to-run noise, apart from about +0.1 s when the user pauses just before releasing.

Source: `fb33787` (0.6.10 merged). Machine: Apple M2 Pro, 32 GB. Models: Whisper large-v3-turbo Q5_0 and Gemma 4 E2B, as the installed 0.6.10 app's sidecars run them. English, Rewrite.

**Evidence from history.** Read-only query of `dictations` in the user's database: of Whisper dictations longer than 5 s, 4% (13/305) had a mid-sentence `. lowercase` or `...` before September 12 and 78% (14/18) after. Audio retention is off, so nothing could be replayed. Granite Speech turbo-CTC transcripts (67 rows, August) are lower case with no punctuation at all, so that model cannot produce this artifact.

**Rig.** `scripts/stitch-eval` renders 11 passages with macOS `say`, with a pause at each `|`. It replays them at recorded cadence through the production `IncrementalTranscriber` and an owned whisper-server, and scores the transcript against the passage: false stops and ellipses, false capitals, missed sentence ends, and word error rate. The same audio is also decoded whole. Replays are deterministic: repeated runs gave identical text. Voice matters more than anything else. With Samantha at 900 ms pauses, even the whole-recording decode put a stop at most pauses. Reed at 750 ms reproduced the real artifacts word for word.

**Candidates.** All on the same audio, incremental path (Reed: 10 passages before the 45 s passage was added; Samantha: 10):

| Variant                                                   | Reed false stops / caps / missed / WER | Samantha false stops / caps / missed |
| --------------------------------------------------------- | -------------------------------------: | -----------------------------------: |
| 0.6.10                                                    |                     30 / 17 / 3 / 2.8% |                           10 / 4 / 7 |
| (a) previous text as Whisper's prompt                     |                                      — |                            4 / 0 / 8 |
| (b) join heuristic only                                   |                                      — |                            2 / 4 / 8 |
| (a) + (b)                                                 |                       3 / 2 / 8 / 1.8% |                           1 / 0 / 10 |
| Re-decode the window at every pause, including at release |                       4 / 4 / 0 / 0.8% |                          11 / 11 / 2 |
| Whole recording in one request (reference)                |                       4 / 4 / 0 / 0.8% |                          11 / 11 / 2 |

The context prompt lowered false stops by removing punctuation altogether. Whisper copies the prompt's style, and a short piece often comes back unpunctuated, so later pieces lost sentence ends and capitals ("i got some really good feedback from it so i want"). It did not fix misrecognitions either ("This is going to be fun a general manager"). Re-decoding the window gave the whole-recording transcript exactly. That is affordable because Whisper's cost barely depends on length below 30 s: a 2 s piece and a 15 s utterance both took about 1.4–1.5 s.

Re-decoding at release as well, option (c), cost +34 to +165 ms median release-to-ready when speech ran up to the release. Whisper has to emit the whole window's tokens again. The adopted version decodes only the tail at release, conditioned on the text before it and joined by the heuristic, so one boundary per dictation is still stitched.

**Adopted.** Whisper re-decodes everything since the window start at each pause, up to `DICTATION_STREAM.windowMs` (24 s). It skips the decode when nothing was said since the last one: the first version re-decoded during the final pause and pushed back the speculative polish, 229 → 1540 ms. Past 24 s, and for the tail after release, the window closes and the rest is decoded with the last 200 characters as context. The context goes after the Dictionary terms, because whisper.cpp keeps the end of a long prompt. The trailing stop is removed from the context so the model makes its own sentence decision. `joinAtPause` drops a stop when the next piece starts in lower case, when the left piece ends on a word no sentence ends on ("the", "of", "and"…), or when an ellipsis is followed by a common word. It lowers a capital only on a common word, so names keep their spelling. ONNX engines keep one decode per segment: their cost grows with length, and none could be measured here. They get the join heuristic but no context.

**Results, adopted version.** Stitch rig, 11 passages including one of 45 s:

| Voice    | Variant | False stops | False caps | Missed stops |  WER |
| -------- | ------- | ----------: | ---------: | -----------: | ---: |
| Reed     | 0.6.10  |          37 |         20 |            4 | 2.4% |
| Reed     | Adopted |           5 |          5 |            1 | 0.6% |
| Reed     | Whole   |           7 |          7 |            0 | 0.6% |
| Samantha | 0.6.10  |          14 |          6 |            9 | 0.4% |
| Samantha | Adopted |          10 |         10 |            4 | 0.4% |
| Samantha | Whole   |          22 |         22 |            2 | 0.4% |

Release-to-ready from `scripts/latency-eval` (production orchestrator, Gemma 4 E2B prepared, Reed audio, median of six runs before and two after):

| Case                  | 0.6.10 | Adopted | Change |
| --------------------- | -----: | ------: | -----: |
| 7 s, no pause         | 1.94 s |  1.94 s |   0.00 |
| 15 s, no pause        | 2.24 s |  2.19 s |  −0.05 |
| 15 s, 2 s final pause | 0.25 s |  0.35 s |  +0.11 |
| 18 s, no pause        | 2.44 s |  2.45 s |  +0.01 |
| 45 s, no pause        | 3.50 s |  3.33 s |  −0.17 |
| 45 s, 2 s final pause | 1.83 s |  1.85 s |  +0.02 |

The pause-before-release cost comes from the last window decode, which covers more audio and so finishes about 0.1 s later, delaying the speculative polish behind it. With a longer final pause it disappears. Scored against the passages, the raw text from these runs went from 3.0 to 1.7 false stops per dictation, from 0.7 to 0 missed sentence ends, and from 1.4% to 0.3% word error rate.

**Limits.** Synthetic voices do not reproduce real hesitation prosody, accents or microphone noise. The archive rate (78% of long dictations) should be rechecked on real dictations after release. Parakeet was not installed, so the ONNX path (segment decodes plus the heuristic) is unmeasured; a capitalised new piece after an ordinary word keeps its stop there. Whisper can still put a stop at a long pause in a whole-recording decode, as the Samantha row shows; this change does not try to beat that.

**Reproduction.** See `scripts/stitch-eval/README.md`. Render with `make-cases.sh <dir> Reed 750`, run once in a worktree of the commit before and once after, and compare the summaries. For latency, point `scripts/latency-eval` at the same WAVs with `"temperatures": ["warm"], "modes": ["overlap"]`.
