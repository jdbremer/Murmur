# Exporting Parakeet-TDT to ONNX, first-party

**Status: shipped.** `parakeet-tdt-0.6b-v3-int8` and `parakeet-ultra-int8` are in
`resources/catalog/models.json`, hosted on this repository's own
`models-parakeet-*` releases. The rest of this document is the plan as it was
written before the first one shipped, kept for its reasoning; the
[Parakeet Ultra](#parakeet-ultra) section at the end is current.

## Why Parakeet is not in the catalog

PLAN §6.2 lists **Parakeet-TDT 0.6B** as the recommended default STT model:
NVIDIA, US-origin, CC-BY-4.0, and the fastest high-accuracy option on the list.
PLAN §8 also says every catalog entry is pinned by SHA-256 to a URL we have
verified, and PLAN §10 stakes the product on a supply chain an IT team can
audit at a glance.

Those two commitments collide:

- NVIDIA publishes Parakeet as **`.nemo` checkpoints** (`nvidia/parakeet-tdt-0.6b-v3`
  and `-v2`), not as ONNX. The `.nemo` archive is a NeMo-specific bundle that
  `onnxruntime-node` cannot load.
- The ONNX exports that exist on Hugging Face are **community conversions**.
  They are usually fine. But "usually fine" is not a provenance story, and a
  catalog whose whole point is auditable origin cannot list a re-upload by an
  account with no relationship to NVIDIA and call it an NVIDIA model.

So the rule we applied: **we do the export ourselves, verify it against NVIDIA's
own reference transcripts, and host the result.** Until that has happened, the
entry stays out and Whisper large-v3-turbo is the recommended STT default.

Everything else is already in place. `apps/desktop/src/main/engines/stt/onnx/`
contains the log-mel featurizer with NeMo's constants, the TDT greedy decode
loop with its duration-skip semantics, and the SentencePiece detokeniser — all
unit-tested against synthetic logits. What is missing is the model files and the
fixture-based validation, not the code.

## The export — no longer needs NeMo

NVIDIA now publishes the same weights in `transformers` format
(`model.safetensors` plus a `ParakeetForTDT` architecture) alongside the
`.nemo` bundle, so the export runs from `transformers` and `torch` alone. Same
weights, same provenance, a fraction of the toolchain. **This has now been
run.**

```bash
python3.12 -m venv .venv-parakeet && source .venv-parakeet/bin/activate
pip install torch transformers onnx onnxruntime onnxscript librosa

python3 scripts/models/export_parakeet.py \
  --model nvidia/parakeet-tdt-0.6b-v3 \
  --out   build/parakeet-tdt-0.6b-v3-onnx
```

Two things bite, both recorded in the script:

- **Use the TorchScript exporter (`dynamo=False`).** The dynamo path cannot
  decompose the Conformer attention's `reshape(*input_shape, -1)` once the frame
  count is symbolic, and variable-length audio is the entire point.
- **fp32 exceeds protobuf's 2 GB limit**, so the encoder spills its weights into
  ~300 external tensor files. Before anything is hosted this needs consolidating
  (`all_tensors_to_one_file=True`) and quantising to int8, which is what the
  catalog entry claims and what gets the download down to a sane size.

### What the run confirmed

Everything the decode loop assumes is true of the shipped v3 checkpoint:
`durations = [0, 1, 2, 3, 4]` exactly as `PARAKEET_DURATIONS`,
`max_symbols_per_step = 10`, blank at id 8192, and a joint head of width
8198 = 8193 + 5, which is the `V + 1 + D` the loop expects.

That produces the three graphs a transducer needs:

| File                 | Shape                                                       |
| -------------------- | ----------------------------------------------------------- |
| `encoder-model.onnx` | `[B, 80, T]` log-mel → `[B, T', D]` encoder states          |
| `decoder-model.onnx` | prediction network: `(targets, lengths, state) → [B, 1, D]` |
| `joiner-model.onnx`  | `(enc_step, dec_step) → [B, V + 1 + len(durations)]` logits |

plus `vocab.txt` (one SentencePiece piece per line, id = line number) and a
small `config.json` recording `vocab_size`, the duration bins, and the mel
front-end parameters the featurizer must match.

## Validation — the part that actually matters

PLAN §16 names "in-house Parakeet decode loop subtly wrong" as a medium risk,
and the mitigation is golden fixtures against NVIDIA reference transcripts. A
wrong decode loop does not crash; it quietly drops the last word of every
utterance, or duplicates tokens on frames where the duration head predicts zero.

Before an entry goes in the catalog:

1. **Featurizer parity — done.** Verified against the shipped
   `ParakeetFeatureExtractor`: the filterbank matches to `3.7e-9` and full
   features to `6.6e-5`, against the `1e-3` bar. The fixture lives at
   `apps/desktop/test/__fixtures__/parakeet/featurizer.json` and the check at
   `apps/desktop/test/parakeet-featurizer-parity.test.ts`, so it runs without
   Python or the checkpoint.

   It found **five** defects, not the three predicted, and every one was silent:
   80 mel bands where v3 uses 128; the HTK formula behind a function named
   "Slaney"; reflect padding where the extractor zero-pads; the 400-sample
   window left-aligned in the 512-point FFT frame rather than centred; and one
   frame too many, whose log-mel is the padding floor and which drags the
   per-feature mean and standard deviation. Anyone repeating this on a future
   checkpoint should assume the same and re-run the parity test rather than
   trust the constants.

2. **Decode parity.** Transcribe the NeMo reference set with
   `nemo_asr.models.ASRModel.transcribe()`, then with our ONNX loop, and assert
   identical strings. Not "similar" — identical. Greedy decoding is
   deterministic, so any difference is a bug in the loop.
3. **Duration-bin sanity.** Assert the exported joiner's last dimension is
   `vocab_size + 1 + len(durations)` and that `durations` matches the training
   config. If a future release changes the bins, `PARAKEET_DURATIONS` in
   `tdt-decode.ts` has to change with it.
4. **Fixture capture.** Save 3–5 short utterances as
   `apps/desktop/test/__fixtures__/parakeet/*.json` — encoder output, joint
   outputs per step, expected token ids — so the decode loop keeps its
   regression test without the 650 MB model. The fake-session tests already in
   `test/tdt-decode.test.ts` are written against exactly this shape, so the
   fixtures drop straight in.

## Hosting

Once validated, the export is published to a Murmur-controlled Hugging Face repo
and the catalog entry points at it with a pinned revision and real SHA-256s, the
same as every other entry. `notes` must say plainly that Murmur performed the
conversion from NVIDIA's `.nemo` checkpoint, with the NeMo version and the
commit of `export_parakeet.py` that produced it — so "who converted this" has an
answer that is not "someone on the internet".

Suggested entry shape (fill in the hashes from the real upload):

```jsonc
{
  "id": "parakeet-tdt-0.6b-v3-int8",
  "kind": "stt",
  "engine": "onnx-runtime",
  "displayName": "Parakeet-TDT 0.6B v3",
  "org": "NVIDIA",
  "origin": "US",
  "license": "CC-BY-4.0",
  "ramTierGb": 8,
  "languages": ["en", "multi"],
  "quant": "int8",
  "recommended": true,
  "files": [
    /* encoder-model.onnx, decoder-model.onnx, joiner-model.onnx, vocab.txt, config.json */
  ],
  "notes": "Converted by the Murmur project from NVIDIA's nvidia/parakeet-tdt-0.6b-v3 .nemo checkpoint using NeMo <version> via scripts/models/export_parakeet.py (<commit>). Weights are NVIDIA's, unmodified; the ONNX packaging is ours. Verified against NVIDIA reference transcripts.",
}
```

## Parakeet Ultra

[`moondream/parakeet-ultra`](https://huggingface.co/moondream/parakeet-ultra) is a
post-training of v3 by Moondream (M87 Labs, Inc., 924A NW 52nd Street,
Seattle — from its own terms of service; the 2026-09-22 release post says
"built in the USA"). CC-BY-4.0, as v3. Its `config.json` matches v3's in every
field and its `tokenizer.json` is byte-identical, so it rides the same decode
path with no code change. Three differences matter to the export, all handled by
`export_parakeet.py`:

- **Weights only.** No `processor_config.json`, `tokenizer_config.json` or
  `generation_config.json`. `--processor nvidia/parakeet-tdt-0.6b-v3` borrows
  them, after comparing the two `tokenizer.json` files whole.
- **A voice-activity head** (`vad_head.*`, six tensors on the subsampler) that
  Moondream's own runtime uses to cut long audio. The transducer never reads it;
  it is listed as unexpected and left out.
- **fp16 weight matrices**, with norms and biases in fp32. Loading as fp32 is an
  exact upcast.

Pinned for the catalog entry: model revision
`73175eb7aeb0d82f1e2a6b53b3aabc10a90bcd0b`, processor revision
`541d1f99c6b0c3cd0b11a95167540bb8edefd82b`.

### The quantisation v3 first shipped with is lossy

`check_parakeet.py parity` puts ten `say` sentences, plus the real speech in
`apps/desktop/test/__fixtures__/granite-speech/speech-pcm.json`, through both
`transformers`' fp32 `generate()` and the ONNX graphs. Ultra agrees on every
clip under both int8 recipes, so that test cannot tell them apart. (v3's
first int8 release managed 9 of 10: it drops the point from "7.15".) Real speech
can. On 80 LibriSpeech test-other and Earnings-22 clips, against the same fp32
reference:

| Ultra export                                  | identical | WER     | 10 s on 2 threads |
| --------------------------------------------- | --------- | ------- | ----------------- |
| fp32 ONNX, 2.5 GB                             | 64/80     | 6.16 %  | 905 ms            |
| per-channel dynamic int8, 631 MB (v3's)       | 20/80     | 11.80 % | 397 ms            |
| same, without `reduce_range`                  | 27/80     | 9.44 %  | 398 ms            |
| block-wise int8, 959 MB (`MatMulNBits`, b=32) | 63/80     | 6.24 %  | 482 ms            |

Dynamic quantisation pushes every activation through one per-tensor uint8
range at runtime, and the Conformer's activations do not fit one. Block-wise
int8 gives every 32 weights their own scale and, at `accuracy_level=4`, every 32
activations too. It is now `--quantize`'s default, and
`--quantize per-channel` remains only to reproduce v3's first release. The 1x1
convolutions and the LSTM stay fp32, which is where the extra 330 MB comes from.
`onnxruntime-node` 1.27, the version the app ships, gives bit-identical output
to Python's 1.29 for all three block-wise graphs.

### Measured against v3

`check_parakeet.py wer`, 100 seeded clips from one shard of each of five Open
ASR Leaderboard sets (`hf-audio/open-asr-leaderboard@de79e57`), Whisper's
English normaliser, 45 minutes of audio. A spot check for comparing
checkpoints on identical clips, not a leaderboard number. The AMI and Earnings
shards in particular run higher than the full sets.

| set                    | v3, first release | v3, block-wise | Ultra, block-wise | Ultra, fp32 PyTorch |
| ---------------------- | ----------------- | -------------- | ----------------- | ------------------- |
| LibriSpeech test-clean | 2.83              | 1.80           | **1.59**          | 1.54                |
| LibriSpeech test-other | 7.79              | 3.73           | **3.39**          | 3.44                |
| AMI                    | 21.27             | 16.63          | **16.14**         | 15.65               |
| Earnings-22            | 17.78             | 10.35          | **8.86**          | 8.12                |
| GigaSpeech             | 12.24             | **9.99**       | 10.15             | 9.68                |
| mean of sets           | 12.38             | 8.50           | **8.03**          | 7.69                |

Two separate gains. Fixing the quantisation takes v3 from 12.4 % to 8.5 %.
Moving to Ultra takes it to 8.0 %, better on four sets of five, with GigaSpeech
within noise at 100 clips. Both int8 graphs run at about 31x realtime with
default threads. Ultra also still hears "Murmur" as "Murma", as v3 does.

### v3, re-released block-wise

The `parakeet-tdt-0.6b-v3-int8` entry now points at release tag
`models-parakeet-tdt-0.6b-v3-r2`, the same weights quantised block-wise, and
`models-parakeet-tdt-0.6b-v3` keeps the per-channel files it was cut with. Tags
are never re-cut: a new file gets a new tag. The id stays the same, so an
existing install no longer matches the catalog's file sizes, shows as not
installed, and downloads the new files into the same directory. `vocab.json` is
byte-identical and is skipped.

```bash
python3 scripts/models/export_parakeet.py \
  --model nvidia/parakeet-tdt-0.6b-v3 \
  --revision 541d1f99c6b0c3cd0b11a95167540bb8edefd82b \
  --out build/parakeet-tdt-0.6b-v3-onnx --quantize

python3 scripts/models/check_parakeet.py parity \
  --onnx build/parakeet-tdt-0.6b-v3-onnx-int8 \
  --model nvidia/parakeet-tdt-0.6b-v3 \
  --revision 541d1f99c6b0c3cd0b11a95167540bb8edefd82b \
  --say --audio apps/desktop/test/__fixtures__/granite-speech/speech-pcm.json \
  --fixture apps/desktop/test/__fixtures__/parakeet/decode.json \
  --fixture-clips speech-pcm.json utt1.wav utt2.wav utt3.wav utt8.wav utt10.wav
```

All 11 clips are identical to `generate()`, "7.15" included, and
`decode.json` was recaptured from the same six clips as Ultra's fixture. The
download grows from 631 MB to 959 MB.
