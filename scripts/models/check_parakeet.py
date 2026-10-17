#!/usr/bin/env python3
"""Check a Parakeet-TDT ONNX export against the PyTorch model it came from.

Two jobs, both about whether `export_parakeet.py`'s output deserves a catalog
entry. Read `export-parakeet.md` first.

``parity``
    Transcribe clips with `transformers`' own `generate()` and with the exported
    graphs driven by a Python copy of `tdt-decode.ts`, and require identical
    strings. Greedy decoding is deterministic, so any difference is a defect in
    the export, the quantisation or the loop. ``--fixture`` also records every
    joint decision the ONNX run made, in the shape
    `test/parakeet-decode-parity.test.ts` replays, so CI keeps the check without
    the model.

``wer``
    Word error rate of one or more exports (and optionally the PyTorch
    reference) on a seeded sample of Open ASR Leaderboard parquet shards, scored
    with Whisper's English normaliser the way the leaderboard does. A spot check
    for comparing checkpoints on the same clips, not a leaderboard number.

    python3 -m venv .venv-parakeet && source .venv-parakeet/bin/activate
    pip install torch transformers onnx onnxruntime librosa soundfile pyarrow

    python3 scripts/models/check_parakeet.py parity \\
        --onnx build/parakeet-ultra-onnx-int8 \\
        --model moondream/parakeet-ultra --revision <sha> \\
        --processor nvidia/parakeet-tdt-0.6b-v3 \\
        --say --fixture apps/desktop/test/__fixtures__/parakeet/decode-ultra.json

    python3 scripts/models/check_parakeet.py wer \\
        --system v3=build/parakeet-tdt-0.6b-v3-onnx-int8 \\
        --system ultra=build/parakeet-ultra-onnx-int8 \\
        --set build/asr/librispeech/test.other-00000-of-00001.parquet \\
        --normalizer build/asr/normalizer.json --clips 100
"""

from __future__ import annotations

import argparse
import io
import json
import random
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16_000

# Spoken by macOS `say` for `parity --say`: the four utterances the first v3 fixture
# was captured from, plus the rest of the original ten. "Murmur" is in three of
# them on purpose — v3 hears it as "Murma".
SAY_SENTENCES = [
    "The quick brown fox jumps over the lazy dog.",
    "Please add murmur to the meeting notes for tomorrow.",
    "We should ship the release on Wednesday afternoon.",
    "Can you send me the quarterly numbers before Friday?",
    "The temperature dropped to twelve degrees overnight.",
    "I'll call you back after the design review.",
    "Remind me to renew the passport in March.",
    "Our flight lands at seven fifteen in Seattle.",
    "She paid forty two dollars and fifty cents for the tickets.",
    "Murmur records audio locally and never uploads anything.",
]


# -- the ONNX side ------------------------------------------------------------


class OnnxParakeet:
    """The three exported graphs plus a line-for-line copy of `decodeTdtGreedy`.

    Kept as a copy rather than an approximation: the fixtures this writes are
    replayed against the TypeScript loop, so the two must make the same decision
    at every step or the fixture describes a decode the app never performs.
    """

    def __init__(self, directory: Path):
        import onnxruntime as ort  # noqa: PLC0415

        self.directory = directory
        self.meta = json.loads((directory / "config.json").read_text())
        options = ort.SessionOptions()
        options.log_severity_level = 3

        def session(name: str):
            return ort.InferenceSession(str(directory / name), options, providers=["CPUExecutionProvider"])

        self.encoder = session("encoder.onnx")
        self.decoder = session("decoder.onnx")
        self.joint = session("joint.onnx")
        # As host.ts reads it: config.json's vocabSize counts the blank, the loop's does not.
        self.vocab_size = int(self.meta["vocabSize"]) - 1
        self.blank = int(self.meta["blankTokenId"])
        assert self.blank == self.vocab_size, "the loop assumes blank is the last token id"
        self.durations = list(self.meta["durations"])
        self.max_symbols = int(self.meta["maxSymbolsPerStep"])
        self.hidden = int(self.meta["hiddenSize"])
        self.layers = int(self.meta["decoderLayers"])

    def encode(self, features: np.ndarray) -> np.ndarray:
        (states,) = self.encoder.run(None, {"input_features": features.astype(np.float32)})
        return states[0]

    def decode(self, states: np.ndarray) -> tuple[list[int], list[dict], int]:
        frames = states.shape[0]
        max_tokens = max(64, frames * 4)
        token_logits = self.vocab_size + 1

        tokens: list[int] = []
        steps: list[dict] = []
        t = 0
        symbols = 0
        last: int | None = None
        h = np.zeros((self.layers, 1, self.hidden), np.float32)
        c = np.zeros_like(h)

        while t < frames and len(tokens) < max_tokens:
            label = self.blank if last is None else last
            out, h_next, c_next = self.decoder.run(
                None, {"token": np.array([[label]], np.int64), "h_in": h, "c_in": c}
            )
            (logits,) = self.joint.run(
                None, {"decoder_state": out, "encoder_state": states[t][None, None, :]}
            )
            logits = logits.reshape(-1)
            token = int(np.argmax(logits[:token_logits]))
            index = int(np.argmax(logits[token_logits : token_logits + len(self.durations)]))
            duration = self.durations[index]
            steps.append({"token": token, "durationIndex": index})

            if token != self.blank:
                tokens.append(token)
                last = token
                h, c = h_next, c_next
                symbols += 1

            if duration > 0:
                t += duration
                symbols = 0
            elif token == self.blank:
                t += 1
                symbols = 0
            elif symbols >= self.max_symbols:
                t += 1
                symbols = 0

        return tokens, steps, min(t, frames)


# -- the PyTorch side -----------------------------------------------------------


def load_reference(model: str, revision: str | None, processor: str | None, processor_revision: str | None):
    import torch  # noqa: PLC0415
    from transformers import AutoModel, AutoProcessor  # noqa: PLC0415

    from transformers import GenerationConfig  # noqa: PLC0415

    weights = AutoModel.from_pretrained(model, revision=revision, dtype=torch.float32).eval()
    proc = AutoProcessor.from_pretrained(
        processor or model, revision=processor_revision if processor else revision
    )
    if processor and weights.generation_config.decoder_start_token_id is None:
        # Weights-only repos (Parakeet Ultra) ship no generation_config.json,
        # and generate() refuses to start without a decoder start token. The
        # architecture's own repo has one: blank as start, durations suppressed.
        weights.generation_config = GenerationConfig.from_pretrained(processor, revision=processor_revision)
    return weights, proc


def features_for(processor, audio: np.ndarray) -> np.ndarray:
    return processor.feature_extractor(audio, sampling_rate=SAMPLE_RATE, return_tensors="np")["input_features"]


def reference_text(weights, processor, audio: np.ndarray) -> str:
    import torch  # noqa: PLC0415

    inputs = processor(audio, sampling_rate=SAMPLE_RATE, return_tensors="pt")
    with torch.inference_mode():
        out = weights.generate(**inputs)
    sequences = out.sequences if hasattr(out, "sequences") else out
    return processor.batch_decode(sequences, skip_special_tokens=True)[0].strip()


def onnx_text(onnx: OnnxParakeet, processor, audio: np.ndarray) -> tuple[str, list[int], list[dict], int, int]:
    states = onnx.encode(features_for(processor, audio))
    tokens, steps, consumed = onnx.decode(states)
    text = processor.tokenizer.decode(tokens, skip_special_tokens=True).strip()
    return text, tokens, steps, consumed, states.shape[0]


# -- audio ----------------------------------------------------------------------


def read_audio(source) -> np.ndarray:
    import librosa  # noqa: PLC0415
    import soundfile as sf  # noqa: PLC0415

    if isinstance(source, str) and source.endswith(".json"):
        # The repo's own PCM fixtures (`{sampleRate, pcm}`), so parity can run
        # on real speech that CI also has, not only on synthesised sentences.
        fixture = json.loads(Path(source).read_text())
        assert fixture["sampleRate"] == SAMPLE_RATE
        return np.asarray(fixture["pcm"], dtype=np.float32)

    data, rate = sf.read(source, dtype="float32", always_2d=True)
    data = data.mean(axis=1)
    if rate != SAMPLE_RATE:
        data = librosa.resample(data, orig_sr=rate, target_sr=SAMPLE_RATE)
    return data.astype(np.float32)


def say_clips(directory: Path) -> list[tuple[str, np.ndarray]]:
    clips = []
    for i, sentence in enumerate(SAY_SENTENCES, start=1):
        path = directory / f"utt{i}.wav"
        subprocess.run(
            ["say", "-o", str(path), "--data-format=LEI16@16000", sentence], check=True
        )
        clips.append((path.name, read_audio(path)))
    return clips


# -- parity ---------------------------------------------------------------------


def run_parity(args: argparse.Namespace) -> int:
    weights, processor = load_reference(args.model, args.revision, args.processor, args.processor_revision)
    onnx = OnnxParakeet(args.onnx)

    clips: list[tuple[str, np.ndarray]] = [(Path(p).name, read_audio(p)) for p in args.audio]
    scratch = tempfile.TemporaryDirectory()
    if args.say:
        clips += say_clips(Path(scratch.name))
    if not clips:
        print("no audio: pass --audio files or --say", file=sys.stderr)
        return 1

    utterances = []
    agreed: set[str] = set()
    failures = 0
    for name, audio in clips:
        expected = reference_text(weights, processor, audio)
        got, tokens, steps, consumed, frames = onnx_text(onnx, processor, audio)
        ok = got == expected and consumed == frames
        failures += not ok
        if ok:
            agreed.add(name)
        print(f"{'ok  ' if ok else 'DIFF'} {name}: {expected!r}" + ("" if ok else f"\n     onnx: {got!r}"))
        utterances.append(
            {
                "audio": name,
                "encoderFrames": frames,
                "steps": steps,
                "expectedTokens": tokens,
                "expectedText": expected,
            }
        )

    print(f"\n{len(clips) - failures}/{len(clips)} identical to transformers' generate()")

    if args.fixture:
        chosen = [u for u in utterances if not args.fixture_clips or u["audio"] in args.fixture_clips]
        # A fixture records what the ONNX run decided and asserts it decodes to
        # the reference text, so a clip where the two disagree cannot be one.
        disagreeing = [u["audio"] for u in chosen if u["audio"] not in agreed]
        if disagreeing:
            print(f"not writing a fixture: {disagreeing} disagree with the reference", file=sys.stderr)
            return 1
        fixture = {
            "source": f"{args.model}@{args.revision or 'main'}, exported and quantised by "
            f"scripts/models/export_parakeet.py; captured by scripts/models/check_parakeet.py",
            "vocabSize": onnx.vocab_size,
            "blankTokenId": onnx.blank,
            "durations": onnx.durations,
            "maxSymbolsPerStep": onnx.max_symbols,
            "utterances": chosen,
        }
        args.fixture.write_text(json.dumps(fixture, indent=None, ensure_ascii=False) + "\n")
        print(f"wrote {len(chosen)} utterances to {args.fixture}")

    return 1 if failures else 0


# -- wer ------------------------------------------------------------------------


def word_errors(reference: list[str], hypothesis: list[str]) -> int:
    previous = list(range(len(hypothesis) + 1))
    for i, ref in enumerate(reference, start=1):
        current = [i] + [0] * len(hypothesis)
        for j, hyp in enumerate(hypothesis, start=1):
            current[j] = min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (ref != hyp))
        previous = current
    return previous[-1]


def run_wer(args: argparse.Namespace) -> int:
    import pyarrow.parquet as pq  # noqa: PLC0415
    from transformers.models.whisper.english_normalizer import EnglishTextNormalizer  # noqa: PLC0415

    normalise = EnglishTextNormalizer(json.loads(args.normalizer.read_text()))

    # The feature extractor is a property of the architecture, not the
    # checkpoint, so one processor serves every system on the list.
    from transformers import AutoProcessor  # noqa: PLC0415

    processor = AutoProcessor.from_pretrained(args.processor, revision=args.processor_revision)

    systems: dict[str, object] = {}
    for spec in args.system:
        name, _, path = spec.partition("=")
        systems[name] = OnnxParakeet(Path(path))
    reference = None
    if args.torch:
        name, _, repo = args.torch.partition("=")
        model, _, revision = repo.partition("@")
        reference = (name, load_reference(model, revision or None, args.processor, args.processor_revision)[0])

    names = list(systems) + ([reference[0]] if reference else [])
    totals = {name: [0, 0] for name in names}
    seconds = {name: 0.0 for name in names}
    audio_seconds = 0.0
    agreement = {name: [0, 0] for name in systems}
    rows = []

    for path in args.set:
        table = pq.read_table(path)
        count = table.num_rows
        picks = sorted(random.Random(args.seed).sample(range(count), min(args.clips, count)))
        per_set = {name: [0, 0] for name in names}
        label = Path(path).parent.name + "/" + Path(path).name.split("-")[0]
        for index in picks:
            row = table.slice(index, 1).to_pylist()[0]
            ref = normalise(row["text"]).split()
            if not ref:
                continue
            audio = read_audio(io.BytesIO(row["audio"]["bytes"]))
            audio_seconds += len(audio) / SAMPLE_RATE
            hyps = {}
            for name, onnx in systems.items():
                started = time.perf_counter()
                hyps[name] = onnx_text(onnx, processor, audio)[0]
                seconds[name] += time.perf_counter() - started
            if reference:
                started = time.perf_counter()
                hyps[reference[0]] = reference_text(reference[1], processor, audio)
                seconds[reference[0]] += time.perf_counter() - started
                for name in systems:
                    agreement[name][0] += hyps[name] == hyps[reference[0]]
                    agreement[name][1] += 1
            for name, text in hyps.items():
                errors = word_errors(ref, normalise(text).split())
                per_set[name][0] += errors
                per_set[name][1] += len(ref)
                totals[name][0] += errors
                totals[name][1] += len(ref)
            if args.verbose:
                print(json.dumps({"set": label, "id": row["id"], "ref": row["text"], **hyps}, ensure_ascii=False))
        rows.append((label, len(picks), per_set))

    print(f"\n{'set':<32} {'clips':>5} " + " ".join(f"{n:>9}" for n in names))
    for label, n, per_set in rows:
        print(f"{label:<32} {n:>5} " + " ".join(f"{100 * e / max(w, 1):>8.2f}%" for e, w in per_set.values()))
    print(f"{'pooled':<32} {'':>5} " + " ".join(f"{100 * e / max(w, 1):>8.2f}%" for e, w in totals.values()))
    macro = {name: np.mean([100 * s[name][0] / max(s[name][1], 1) for _, _, s in rows]) for name in names}
    print(f"{'mean of sets':<32} {'':>5} " + " ".join(f"{macro[n]:>8.2f}%" for n in names))
    print(f"\n{audio_seconds / 60:.1f} min of audio; realtime factor: "
          + ", ".join(f"{n} {audio_seconds / max(s, 1e-9):.1f}x" for n, s in seconds.items()))
    if reference:
        for name, (same, total) in agreement.items():
            print(f"{name} identical to {reference[0]} on {same}/{total} clips")
    return 0


# -- cli ------------------------------------------------------------------------


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)

    parity = commands.add_parser("parity", help="ONNX vs transformers, exact transcripts")
    parity.add_argument("--onnx", required=True, type=Path)
    parity.add_argument("--model", required=True)
    parity.add_argument("--revision", default=None)
    parity.add_argument("--processor", default=None)
    parity.add_argument("--processor-revision", default=None)
    parity.add_argument("--audio", nargs="*", default=[], help="wav/flac files or {sampleRate, pcm} JSON fixtures")
    parity.add_argument("--say", action="store_true", help="also speak SAY_SENTENCES with macOS `say`")
    parity.add_argument("--fixture", type=Path, default=None)
    parity.add_argument("--fixture-clips", nargs="*", default=[], help="clip names to keep in the fixture")

    wer = commands.add_parser("wer", help="word error rate on leaderboard parquet shards")
    wer.add_argument("--system", action="append", default=[], help="name=onnx-export-dir; repeatable")
    wer.add_argument("--torch", default=None, help="name=repo@revision, scored alongside as the reference")
    wer.add_argument("--processor", default="nvidia/parakeet-tdt-0.6b-v3")
    wer.add_argument("--processor-revision", default=None)
    wer.add_argument("--set", action="append", required=True, help="parquet shard; repeatable")
    wer.add_argument("--normalizer", required=True, type=Path, help="Whisper's normalizer.json")
    wer.add_argument("--clips", type=int, default=100)
    wer.add_argument("--seed", type=int, default=0)
    wer.add_argument("--verbose", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    return run_parity(args) if args.command == "parity" else run_wer(args)


if __name__ == "__main__":
    raise SystemExit(main())
