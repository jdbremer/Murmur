# Exporting Nemotron Speech Streaming to ONNX, first-party

**Status: prototype.** The export runs and matches `transformers` token for
token; the app's host can run it as a streaming session
(`apps/desktop/src/main/engines/stt/onnx/cache-aware-stream.ts`). It is **not**
in `resources/catalog/models.json`: nothing is hosted on a `models-*` release
yet, and the default engine is unchanged. Why and what it measured:
[`docs/streaming-stt-2026-12-13.md`](../../docs/streaming-stt-2026-12-13.md).

## The model

`nvidia/nemotron-speech-streaming-en-0.6b`, pinned at revision
`ebe59e5a817142986528bbbee5dba8db7b38ed50`. NVIDIA (US), released under the
NVIDIA Open Model License (commercial use and derivatives allowed). A 24-layer
cache-aware FastConformer encoder (subsampling 8, 70 frames of left attention
context, causal convolutions) with an RNN-T decoder over a 1,024-piece
SentencePiece vocabulary. One checkpoint serves four latencies, chosen at run
time by the right context: 80, 160, 560 and 1120 ms chunks.

NVIDIA publishes it in `transformers` format as well as `.nemo`, and
`transformers` 5.13+ has `NemotronAsrStreamingForRNNT`, so the export needs
`torch` and `transformers` only, like Parakeet's.

## Why the encoder is written out again

`transformers`' streaming encoder keeps its caches in Python cache objects that
decide shapes in Python (`max(0, left_pad - T)`, "is this the first chunk").
The tracer freezes whichever branch the example took, so a graph traced on the
first chunk is wrong for the second and vice versa. `EncoderStep` in the
script is the same computation with every cache an explicit tensor and every
shape decision written as concatenate-then-keep-the-tail, which one graph can
do for every chunk:

| Input | Shape | What it carries |
| --- | --- | --- |
| `mel` | `[1, frames, 128]` | this chunk's log-mel frames (49 first, 56 after, at 560 ms) |
| `sub_cache_0..2` | `[1, 1, 2, 131]`, `[1, 256, 2, 68]`, `[1, 256, 2, 36]` | the causal subsampling stem's left context |
| `conv_cache` | `[24, 1, 1024, 8]` | each layer's depthwise convolution tail |
| `key_cache`, `value_cache` | `[24, 1, 8, 70, 128]` | each layer's attention keys and values |
| `cache_length` | `[1]` int64 | how many of the 70 cached frames are real |

and returns `encoded [1, frames/8, 640]` plus each state as `<name>_out`. The
attention mask lets a query see cached key `j` only once `j >= 70 -
cache_length`, which is how the first chunks ignore the zero-filled cache.

`decoder.onnx` and `joint.onnx` are the same shapes as Parakeet's, and the
host carries the LSTM state across chunks, so a token once emitted is final.

## Running it

```bash
uv venv --python 3.12 .venv-streaming && source .venv-streaming/bin/activate
uv pip install torch "transformers>=5.13" onnx onnxruntime onnxscript librosa soundfile

python3 scripts/models/export_nemotron_streaming.py \
  --out build/nemotron-streaming-onnx --quantize \
  --verify build/verify/*.wav --lookahead 1 6 13
```

`--quantize` writes `build/nemotron-streaming-onnx-int8` with the house
recipe (block-wise `MatMulNBits`, 8 bits, block 32, symmetric). Per-channel
dynamic int8 is not used for the same reason as Parakeet's: it was lossy on
real speech where synthetic parity hid it.

`--verify` feeds each WAV through `transformers`' streaming `generate()` and
through the ONNX graphs with the script's own chunker and greedy decoder, and
prints `ok` or `DIFF` per file and latency. `--skip-export` re-runs only that.

## Parity, as measured

Three synthetic clips × lookahead 1, 6, 13:

- **fp32: 9/9 token-identical** to `transformers`.
- **int8: 8/9 identical**; the ninth differs by one word at 1120 ms
  ("Murmur Support" vs "support").

`transformers`' reference drops the last partial chunk, so its transcripts
lose the final syllable ("laz" for "lazy"); the script and the app pad the
tail with silence instead, which is what the comparison discounts.

## Two behaviours to know

- **No full stop at the end of the stream.** The model punctuates every
  sentence boundary it has heard the next sentence begin after, but never
  closes the last one, even after two seconds of trailing silence (tested at
  0, 0.5, 1 and 2 s, lookahead 1 and 6). The host adds one
  (`engines/stt/final-punctuation.ts`): `?` when the sentence opens like a
  question, `.` otherwise.
- **No per-utterance normalisation.** The front end is NeMo's log-mel with
  `normalize: none`; `StreamingLogMel` computes the same frames as audio
  arrives and is pinned against `computeLogMel` in
  `apps/desktop/test/cache-aware-stream.test.ts`.

## Files

| File | Bytes (int8) |
| --- | ---: |
| `encoder-streaming.onnx` | 905,672,338 |
| `decoder.onnx` | 29,346,556 |
| `joint.onnx` | 742,776 |
| `vocab.json` | 8,004 |
| `config.json` | 1,120 |

A catalog entry needs these on a `models-nemotron-streaming` release with
their SHA-256s, and the origin/licence fields filled in as above.
