# Streaming speech-to-text — December 13, 2026

PLAN M5 asks for words to appear while the user speaks and for the transcript to be essentially final when the key comes up. Every model in the catalog decodes whole recordings, so the app fakes it: it cuts the recording at pauses, decodes each piece, and stitches. This compares three US-origin models built to stream, measures them against Parakeet v3, and prototypes the best one end to end behind a setting. The default engine is unchanged.

**Verdict.** NVIDIA's `nemotron-speech-streaming-en-0.6b` at 560 ms chunks is viable. It costs about 0.9 points of word error rate on the leaderboard sets against Parakeet v3 (9.1% vs 8.2%), the same on dictation-style passages (0.8% vs 0.7%). In return the speech-to-text wait after release drops from Parakeet's batch decode (p50 ≈ 0.9 s on 17 s passages) to one chunk (p50 68 ms, p90 84 ms, independent of length), and it almost never puts a full stop where the speaker only paused: 1–3 false stops over 11 passages, where Parakeet puts 23–28 even decoding each passage whole. Moonshine v2 Streaming is less accurate and its autoregressive decoder makes live partials expensive. Parakeet Unified could not be run here; NVIDIA's figures put it more accurate than Nemotron at the same latency, but with each chunk re-encoding 5.6 s of left context. In the app, through the production orchestrator with Granite 4.1 3B polishing, release-to-ready falls from a median 1.12 s on today's Parakeet path to 0.87 s, and the transcript is ready 96 ms after release instead of 161 ms; polishing is now nearly all of the wait.

Source: `884c9d2` (0.7.0) plus this change. Machine: Apple M2 Pro, 32 GB. ONNX Runtime 1.32 on CPU, 2 intra-op threads (the host's default). English.

## Candidates

| Model                                                   | Origin                                                | Licence                                                 | Architecture                                                     | How it streams                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `nvidia/nemotron-speech-streaming-en-0.6b` @ `ebe59e5a` | NVIDIA, US                                            | NVIDIA Open Model License (commercial use, derivatives) | Cache-aware FastConformer, RNN-T, 0.6 B                          | Encoder caches carried between chunks; nothing is re-encoded or re-decoded. One checkpoint, four chunk sizes: 80, 160, 560, 1120 ms. |
| `moonshine-ai/moonshine-streaming-medium` @ `57b84363`  | Moonshine AI (Useful Sensors Inc.), Mountain View, US | MIT                                                     | Streaming encoder, autoregressive decoder, 245 M                 | Encoder streams; the decoder must re-run from the start for each partial.                                                            |
| `nvidia/parakeet-unified-en-0.6b`                       | NVIDIA, US                                            | NVIDIA Open Model License                               | FastConformer RNN-T with chunked attention, "buffered" streaming | Every chunk re-encodes 5.6 s of left context. Published as `.nemo` only.                                                             |

Also looked at and set aside: `nvidia/nemotron-3.5-asr-streaming-0.6b` (OpenMDW-1.1, 40 locales behind a language-ID prompt; its own card recommends the English model for English) and `nvidia/nemotron-labs-unified-asr-0.6b` (multilingual, OpenMDW-1.1). Community ONNX conversions of these exist on Hugging Face and were not used; the export is first-party, as Parakeet's was (`scripts/models/export-nemotron-streaming.md`).

All three origins pass the catalog's US-only policy. Both NVIDIA licences permit what the catalog does (redistributing converted weights from our own release, commercially). Neither is CC-BY like Parakeet v3, so a catalog entry carries the licence name and link rather than an attribution string.

## Accuracy and compute

**Rig.** `scripts/models/eval_streaming.py`. Forty random clips (seed 1) from each of six Open ASR Leaderboard test sets (one parquet shard each from `hf-audio/open-asr-leaderboard`; TED-LIUM is not in that mirror), scored with the leaderboard's English normaliser. Plus the 11 stitch passages (`scripts/stitch-eval/cases.json`) rendered with `say` as Reed (750 ms pauses) and Samantha (900 ms). Parakeet v3 is the block-wise int8 build (`build/parakeet-tdt-0.6b-v3-blockwise-int8`), decoding each clip whole with its ONNX graphs. Nemotron is this repository's block-wise int8 export, fed in real chunks with its caches, exactly as the app's host does. Moonshine ran in `transformers` (fp32, PyTorch CPU) because there is no first-party ONNX export of the streaming model yet, so its compute figures are indicative only.

```bash
python3 scripts/models/eval_streaming.py --set build/asr/*/*.parquet --clips 40 \
  --normalizer build/asr/normalizer.json --passages build/stitch-reed build/stitch-samantha \
  --parakeet v3=build/parakeet-tdt-0.6b-v3-blockwise-int8 \
  --nemotron build/nemotron-streaming-onnx-int8 --lookahead 1 6 13 \
  --moonshine moonshine-ai/moonshine-streaming-medium@57b843633a8c183cadf6699ffa761377a933a866 \
  --out build/streaming-eval.json
```

Word error rate, normalised:

| Set                | Clips | Parakeet v3 | Nemotron 160 ms | Nemotron 560 ms | Nemotron 1120 ms | Moonshine medium |
| ------------------ | ----: | ----------: | --------------: | --------------: | ---------------: | ---------------: |
| AMI                |    40 |      21.08% |          33.73% |          21.08% |           16.87% |           25.30% |
| Earnings-22        |    39 |      12.44% |          15.44% |          12.90% |           12.90% |           16.82% |
| GigaSpeech         |    40 |      15.26% |          19.35% |          15.26% |           13.35% |           17.17% |
| LibriSpeech other  |    40 |       5.17% |           7.34% |           6.98% |            7.22% |            7.82% |
| SPGISpeech         |    40 |       2.34% |           5.59% |           3.60% |            5.23% |            2.16% |
| VoxPopuli          |    40 |       6.35% |           7.61% |           6.60% |            6.09% |            8.63% |
| **Mean of sets**   |       |  **10.44%** |          14.84% |      **11.07%** |           10.28% |           12.98% |
| All words pooled   |   239 |       8.23% |          11.50% |           9.14% |            8.96% |           10.52% |
| Passages, Reed     |    11 |       0.99% |           1.18% |           0.99% |            1.38% |            7.10% |
| Passages, Samantha |    11 |       0.39% |           0.59% |           0.59% |            0.59% |            2.56% |

Forty clips a set is a small sample: one bad AMI clip moves that row by several points. The pooled row is the steadier comparison. NVIDIA's own figures for the streaming model, on the full old-leaderboard sets: 6.93% at 1120 ms, 7.07% at 560 ms, 7.67% at 160 ms, 8.43% at 80 ms. Moonshine's for the medium model: 6.65%. Parakeet Unified's: 5.91% offline, 6.29% at 1.12 s, 6.52% at 0.56 s, 8.44% at 0.16 s.

**Punctuation at pauses.** The passages scored with the stitch rig's own scorer (`scripts/stitch-eval/score.ts`), on the same transcripts. Parakeet decodes each passage whole here, which is the best case for it; Nemotron's last sentence is closed by the host (below).

| Voice    | System             | False stops | False caps | Missed stops |  WER |
| -------- | ------------------ | ----------: | ---------: | -----------: | ---: |
| Reed     | Parakeet v3, whole |          28 |         27 |            0 | 1.8% |
| Reed     | Nemotron 160 ms    |           3 |          2 |            3 | 1.2% |
| Reed     | Nemotron 560 ms    |           1 |          0 |            2 | 1.0% |
| Reed     | Nemotron 1120 ms   |           2 |          2 |            2 | 1.4% |
| Reed     | Moonshine medium   |          20 |         20 |            0 | 6.8% |
| Samantha | Parakeet v3, whole |          23 |         23 |            1 | 0.8% |
| Samantha | Nemotron 160 ms    |           4 |          3 |            2 | 0.6% |
| Samantha | Nemotron 560 ms    |           3 |          2 |            1 | 0.6% |
| Samantha | Nemotron 1120 ms   |           1 |          1 |            4 | 0.6% |
| Samantha | Moonshine medium   |          20 |         19 |            1 | 2.2% |

This is the most important result here and was not expected. Parakeet, like Whisper, treats a 750 ms pause as a sentence end even with the rest of the sentence in the same decode. The Reed `pilot` passage, decoded whole:

> Parakeet v3: Inside of this repo there is a pilot project. And in that pilot we wanted to make the documentation easier to read for humans. I got some really good feedback from it. So I want to bring that concept over to this repo.
>
> Nemotron 560 ms: Inside of this repo there is a pilot project, and in that pilot we wanted to make the documentation easier to read for humans. I got some really good feedback from it, so I want to bring that concept over to this repo

The streaming model was trained on chunked audio with only left context, and does not: it decides punctuation from words, not from silence. The stitching work of October fought exactly this artifact.

**Compute.** Real-time factor is total compute over audio length. "After release" is the compute left once the last real audio arrives: for Parakeet and Moonshine the whole decode, for Nemotron the final partial chunk plus its silence pad.

| System                     |   RTF | After release, clips p50 / p90 | After release, passages p50 / p90 / max |  Slowest chunk p90 |
| -------------------------- | ----: | -----------------------------: | --------------------------------------: | -----------------: |
| Parakeet v3                | 0.070 |                   252 / 480 ms |                    926 / 1226 / 3355 ms |                  — |
| Nemotron 160 ms            | 0.396 |                    60 / 120 ms |                       54 / 107 / 121 ms |  128 ms per 160 ms |
| Nemotron 560 ms            | 0.160 |                    76 / 105 ms |                        68 / 84 / 145 ms |  117 ms per 560 ms |
| Nemotron 1120 ms           | 0.110 |                    99 / 136 ms |                        91 / 96 / 122 ms | 146 ms per 1120 ms |
| Moonshine medium (PyTorch) | 0.103 |                   338 / 672 ms |                   1205 / 2296 / 3325 ms |                  — |

Two leaderboard clips took several times their usual compute in every system at once, while a build was running on the same machine; they are in the clip percentiles and excluded from nothing, but they are why the clip maxima are not quoted.

Nemotron spends more compute in total than Parakeet: it runs a 0.6 B encoder on every 560 ms of audio instead of once. But that compute happens while the user is talking, and at 560 ms it uses a fifth of each chunk's time, so it keeps up with room to spare on two threads. At 160 ms the slowest chunks come close to their own duration; it keeps up, with less margin, and loses three points of accuracy for it. 1120 ms is the most accurate but shows words a second late and needs a longer wait at release. 560 ms is the balance, and what the prototype uses (`STREAM_LOOKAHEAD` in `onnx-runtime.ts`).

**Moonshine.** Accurate enough on the leaderboard clips, worse on the passages (it mishears more, "I want that Lewis" for "I want to do this", and closes sentences at pauses as Parakeet does), and the decoder is the problem for live text: 22 ms a token on this machine, and a partial means decoding every token again from the start. A 17-second dictation is about 60 tokens, so each refresh costs ≈ 1.3 s and the final decode at release costs the same. It would need a cached-decoder export before it could compete; not pursued.

**Parakeet Unified.** Not measured: it is `.nemo` only, and the `transformers` release has no converter for it (no NeMo toolchain is used here). Its streaming re-encodes 5.6 s of left context plus the chunk and look-ahead for every chunk. At Parakeet v3's measured rate (RTF 0.07), about 7 s of audio a chunk is ≈ 0.5 s of compute for every 0.56 s of speech: an RTF near 0.9 on two threads: it would fall behind on slower Macs, and the battery cost of streaming would be five times Nemotron's. At 2.08 s chunks (6.14% by NVIDIA's figure) it would keep up but show words two seconds late. Worth revisiting if NVIDIA publishes a `transformers` checkpoint.

## Release to ready, in the app

**Rig.** `scripts/latency-eval`, which now drives ONNX engines too: it runs the built host (`apps/desktop/out/main/onnx-host.js`) as a plain Node child in place of Electron's utility process. Seven Reed passages, trimmed to 150 ms of trailing silence (`say` leaves ~420 ms, which flatters every streaming path), replayed at their own cadence through the production orchestrator. Polish: Granite 4.1 3B Q4_K_M, prepared (warm), Rewrite level, the installed 0.7.0 app's `llama-server`. Parakeet v3 is the shipped int8 build. One run per case, so read the medians, not single rows.

- **Parakeet, batch** — nothing happens before release: the old critical path, for reference.
- **Parakeet, overlap** — today's app: pause-and-segment during recording (`IncrementalTranscriber`, one decode per segment for ONNX), speculative polish at pauses.
- **Nemotron, streaming** — this prototype: `StreamingTranscriber`, 560 ms chunks, speculative polish at pauses as before.

| Passage                            |  Audio | Parakeet batch: STT / ready | Parakeet overlap: STT / ready | Nemotron streaming: STT / ready |
| ---------------------------------- | -----: | --------------------------: | ----------------------------: | ------------------------------: |
| kubernetes                         |  7.0 s |                434 / 970 ms |                  336 / 842 ms |                     82 / 649 ms |
| pricing                            | 12.5 s |               793 / 1551 ms |                 220 / 1120 ms |                     99 / 871 ms |
| warranty                           | 13.2 s |               834 / 1737 ms |                  161 / 940 ms |                     97 / 844 ms |
| slides                             | 16.0 s |               985 / 1881 ms |                  143 / 944 ms |                    78 / 1008 ms |
| toggle                             | 18.1 s |              1247 / 2377 ms |                 214 / 1206 ms |                     86 / 809 ms |
| continuous                         | 19.9 s |              1252 / 2528 ms |                 136 / 1251 ms |                    96 / 1290 ms |
| phases                             | 20.8 s |              1251 / 2430 ms |                 129 / 1203 ms |                   123 / 1270 ms |
| **Median**                         |        |           **985 / 1881 ms** |             **161 / 1120 ms** |                 **96 / 871 ms** |
| False stops / caps (stitch scorer) |        |                     13 / 13 |                       16 / 17 |                           0 / 0 |

"STT" is release to transcript (the last `stt completed` in the trace); "ready" is release to paste posted (`releaseToPasteMs`), the number the user waits for. The paste itself is a no-op here.

The STT wait is now under 125 ms on every passage and does not grow with length, where today's path ranges 129–336 ms depending on how much speech followed the last pause. The whole wait improves less, a median 249 ms, because polishing is most of what is left. With the key released 150 ms after the last word there is no final pause, so no speculative polish was reusable in any run on either path, and the full polish took 0.5–1.2 s, growing with the passage, on both. Streaming makes the transcript final at release; making the polish final at release is a separate problem (polishing the stream's text as it grows). The streaming path's transcripts also carry no false stops into the polisher, where today's path passes 16.

**Caught by this rig, fixed.** The first streaming run returned empty transcripts. The export's `config.json` had no mel band edges, and an undefined edge makes every filter NaN, so every frame decoded to blank, with no error anywhere. The export now writes `fMin`/`fMax` and the host defaults them to NeMo's full band.

## The prototype

- **Export** — `scripts/models/export_nemotron_streaming.py`: the encoder as an explicit-state step graph, decoder and joint as Parakeet's, block-wise int8. fp32 is token-identical to `transformers`' streaming `generate()` on 9/9 checks (3 clips × 3 latencies); int8 on 8/9, one word different at 1120 ms. Details in `scripts/models/export-nemotron-streaming.md`.
- **Host** — `engines/stt/onnx/cache-aware-stream.ts` keeps the caches and the RNN-T state between chunks; `streaming-mel.ts` computes log-mel frames as audio arrives (pinned against the batch featurizer to 1e-3). The ONNX host gains four protocol messages, `stream-start`, `stream-push` (no reply), `stream-finish` and `stream-cancel`, and pushes `partial` messages when the text grows. A model whose files include `encoder-streaming` is the new `cache-aware-rnnt` family; it also transcribes whole recordings the ordinary way (at 1120 ms chunks), so the file-transcription and Ask paths work unchanged.
- **Orchestrator** — when the loaded engine can open a stream, `StreamingTranscriber` replaces `IncrementalTranscriber`: every captured frame (and the pre-roll) goes to the stream, pauses still start the speculative polish, and release waits only for the tail. If the stream fails for any reason, the recording is transcribed whole, so streaming can make dictation faster but never lose it.
- **Bar** — Settings → _Live captions_ (`livePartials`, off by default) shows the words above the pill as they are recognised. A fixed-size box with `contain: strict` and absolute position, so a new word cannot move the pill; hidden at the pill's dormant opacity rather than 0, so its layer stays rasterised; only opacity animates. Text is bottom-anchored with one background per line, so the newest words are always on the last line and the oldest leave under a fade. Pill style only; the corner orb has no room for text.
- **Final punctuation** — the model never closes the last sentence of a stream, even after two seconds of silence; it punctuates a sentence end only once it hears the next sentence begin. `engines/stt/final-punctuation.ts` closes it with `?` when the sentence opens like a question (including an inverted clause after a comma: "If I hosted this myself, would I…"), `.` otherwise.

## Not done

- **No catalog entry.** The int8 files (892 MB, about Parakeet v3's size) are not on a `models-nemotron-streaming` release, so nothing can download them. Adding one is the step that makes this usable outside a development build: release the five files, record their SHA-256s, licence "NVIDIA Open Model License", origin NVIDIA / US.
- **Stream and queue.** The stream bypasses the STT queue that serialises interactive and background transcription. While a dictation streams, a background file transcription on the same host interleaves with it. Fine for a prototype; a shipped version should hold the queue for the stream's life.
- **Not tried live.** The Bar caption is type-checked and its geometry is fixed by construction, but it has not been watched on a real dictation; the Bar motion rules (shader-compile stalls on new drawings) are reasoned about, not measured.
- **Captions with a polishing model.** The caption shows raw recognition, then the pill's processing state while polish runs; the inserted text can differ from what was shown.
