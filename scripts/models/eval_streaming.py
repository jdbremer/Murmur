#!/usr/bin/env python3
"""Compare streaming speech-recognition candidates with Parakeet v3, on the same clips.

Accuracy (word error rate, Whisper's English normaliser), real-time factor on
this machine's CPU, and for the streaming model the compute left to do after the
last sample arrives — the part of release-to-text a user waits for. The method
and the numbers are in `docs/streaming-stt-2026-12-13.md`.

    source .venv-streaming/bin/activate   # see export_nemotron_streaming.py
    python3 scripts/models/eval_streaming.py \\
        --set build/asr/*/*.parquet --clips 40 --normalizer build/asr/normalizer.json \\
        --passages build/stitch-reed --cases scripts/stitch-eval/cases.json \\
        --parakeet v3=build/parakeet-tdt-0.6b-v3-blockwise-int8 \\
        --nemotron build/nemotron-streaming-onnx-int8 --lookahead 1 6 13 \\
        --moonshine moonshine-ai/moonshine-streaming-medium@57b843633a8c183cadf6699ffa761377a933a866 \\
        --out build/streaming-eval.json

Every system runs on two intra-op threads, as the app's utility process does.
`--threads` changes that for all of them.
"""

from __future__ import annotations

import argparse
import io
import json
import random
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))

from check_parakeet import OnnxParakeet, features_for, read_audio, word_errors  # noqa: E402
from export_nemotron_streaming import STATE_NAMES  # noqa: E402

SAMPLE_RATE = 16_000


class NemotronStreaming:
    """The exported step graphs, driven the way `host.ts` drives them."""

    def __init__(self, directory: Path, threads: int):
        import onnxruntime as ort  # noqa: PLC0415
        from transformers import AutoProcessor  # noqa: PLC0415

        self.meta = json.loads((directory / "config.json").read_text())
        options = ort.SessionOptions()
        options.log_severity_level = 3
        options.intra_op_num_threads = threads
        files = {"encoder": "encoder-streaming.onnx", "decoder": "decoder.onnx", "joint": "joint.onnx"}
        self.sessions = {
            name: ort.InferenceSession(str(directory / file), options, providers=["CPUExecutionProvider"])
            for name, file in files.items()
        }
        self.processor = AutoProcessor.from_pretrained(self.meta["model"], revision=self.meta["revision"])
        self.blank = int(self.meta["blankTokenId"])
        self.layers = int(self.meta["decoderLayers"])
        self.hidden = int(self.meta["hiddenSize"])
        self.max_symbols = int(self.meta["maxSymbolsPerStep"])

    def initial_state(self) -> dict[str, np.ndarray]:
        state = {}
        for name in STATE_NAMES:
            shape = self.meta["state"][name]
            state[name] = np.zeros(shape, np.int64 if name == "cache_length" else np.float32)
        return state

    def transcribe(self, audio: np.ndarray, lookahead: int) -> dict:
        """Stream `audio` through in chunks; time each chunk as it would run live.

        At release the app pads the last partial chunk with silence, so this
        does too: without it the final few hundred ms of speech never reach
        the encoder (which is what `transformers`' own streaming example does).
        """
        processor = self.processor
        processor.set_num_lookahead_tokens(lookahead)
        hop = processor.feature_extractor.hop_length
        per_chunk = processor.num_samples_per_audio_chunk
        padded = np.concatenate([audio, np.zeros(per_chunk + 2 * hop, np.float32)])

        from export_nemotron_streaming import chunk_mel  # noqa: PLC0415

        chunks = chunk_mel(processor, padded, lookahead)
        state = self.initial_state()
        h = np.zeros((self.layers, 1, self.hidden), np.float32)
        c = np.zeros_like(h)
        decoder, joint = self.sessions["decoder"], self.sessions["joint"]
        out, h_next, c_next = decoder.run(None, {"token": np.array([[self.blank]], np.int64), "h_in": h, "c_in": c})
        tokens: list[int] = []
        timeline = []
        first_samples = processor.num_samples_first_audio_chunk
        # Successive chunks overlap by the STFT window, so they advance by the
        # hop times the chunk's mel frames, not by their own length.
        advance = processor.num_mel_frames_per_audio_chunk * hop
        for index, chunk in enumerate(chunks):
            started = time.perf_counter()
            outputs = self.sessions["encoder"].run(None, {"mel": chunk.astype(np.float32), **state})
            encoded = outputs[0]
            state = dict(zip(STATE_NAMES, outputs[1:]))
            encoded_at = time.perf_counter()
            for t in range(encoded.shape[1]):
                frame = encoded[:, t : t + 1]
                for _ in range(self.max_symbols):
                    logits = joint.run(None, {"decoder_state": out, "encoder_state": frame})[0].reshape(-1)
                    token = int(np.argmax(logits))
                    if token == self.blank:
                        break
                    tokens.append(token)
                    h, c = h_next, c_next
                    out, h_next, c_next = decoder.run(
                        None, {"token": np.array([[token]], np.int64), "h_in": h, "c_in": c}
                    )
            done = time.perf_counter()
            # The sample this chunk waited for: its last one.
            available = first_samples + index * advance
            timeline.append({
                "audioMs": 1000 * min(available, len(audio)) / SAMPLE_RATE,
                "encoderMs": 1000 * (encoded_at - started),
                "decodeMs": 1000 * (done - encoded_at),
                "tokens": len(tokens),
            })
        text = processor.tokenizer.decode(tokens, skip_special_tokens=True).strip()
        compute = sum(step["encoderMs"] + step["decodeMs"] for step in timeline)
        # What is left after the last real sample: every chunk that needed audio
        # past the end of the recording, i.e. the padded tail.
        after_release = sum(
            step["encoderMs"] + step["decodeMs"]
            for i, step in enumerate(timeline)
            if first_samples + i * advance > len(audio)
        )
        partials = []
        for step in timeline:
            partial = processor.tokenizer.decode(tokens[: step["tokens"]], skip_special_tokens=True).strip()
            if not partials or partials[-1]["text"] != partial:
                partials.append({"audioMs": round(step["audioMs"]), "text": partial})
        return {
            "text": text,
            "computeMs": compute,
            "afterReleaseMs": after_release,
            "chunks": len(timeline),
            "chunkMs": 1000 * advance / SAMPLE_RATE,
            "maxChunkComputeMs": max(step["encoderMs"] + step["decodeMs"] for step in timeline),
            "partials": partials,
        }


class Parakeet:
    """Offline baseline: the whole utterance, decoded once — the app's path at release."""

    def __init__(self, directory: Path, threads: int):
        import onnxruntime as ort  # noqa: PLC0415
        from transformers import AutoProcessor  # noqa: PLC0415

        # OnnxParakeet builds its own sessions on ORT's default thread count;
        # rebuild them with the app's.
        self.inner = OnnxParakeet(directory)
        options = ort.SessionOptions()
        options.log_severity_level = 3
        options.intra_op_num_threads = threads
        for name in ("encoder", "decoder", "joint"):
            setattr(self.inner, name, ort.InferenceSession(str(directory / f"{name}.onnx"), options,
                                                         providers=["CPUExecutionProvider"]))
        self.processor = AutoProcessor.from_pretrained("nvidia/parakeet-tdt-0.6b-v3")

    def transcribe(self, audio: np.ndarray) -> dict:
        started = time.perf_counter()
        features = features_for(self.processor, audio)
        states = self.inner.encode(features)
        tokens, _, _ = self.inner.decode(states)
        text = self.processor.tokenizer.decode(tokens, skip_special_tokens=True).strip()
        return {"text": text, "computeMs": 1000 * (time.perf_counter() - started)}


class Moonshine:
    """Moonshine v2 Streaming through `transformers` (PyTorch fp32), whole utterance.

    Its encoder is the streaming one either way; what offline decoding cannot
    show is the cost of re-running the autoregressive decoder for every
    partial, which `decoderMsPerToken` is recorded to estimate.
    """

    def __init__(self, spec: str, threads: int):
        import torch  # noqa: PLC0415
        from transformers import AutoProcessor, MoonshineStreamingForConditionalGeneration  # noqa: PLC0415

        torch.set_num_threads(threads)
        repo, _, revision = spec.partition("@")
        self.processor = AutoProcessor.from_pretrained(repo, revision=revision or None)
        self.model = MoonshineStreamingForConditionalGeneration.from_pretrained(
            repo, revision=revision or None, dtype=torch.float32
        ).eval()

    def transcribe(self, audio: np.ndarray) -> dict:
        import torch  # noqa: PLC0415

        started = time.perf_counter()
        inputs = self.processor(audio, sampling_rate=SAMPLE_RATE, return_tensors="pt")
        # The model card's limit: ~6.5 tokens per second of audio.
        max_length = int(len(audio) / SAMPLE_RATE * 6.5) + 10
        with torch.inference_mode():
            encoded_at = time.perf_counter()
            ids = self.model.generate(**inputs, max_length=max_length)
        done = time.perf_counter()
        text = self.processor.decode(ids[0], skip_special_tokens=True).strip()
        return {
            "text": text,
            "computeMs": 1000 * (done - started),
            "decoderMsPerToken": 1000 * (done - encoded_at) / max(1, ids.shape[1]),
        }


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--set", type=Path, nargs="*", default=[])
    parser.add_argument("--clips", type=int, default=40)
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--normalizer", type=Path, required=True)
    parser.add_argument("--passages", type=Path, nargs="*", default=[], help="directories of stitch-eval wavs")
    parser.add_argument("--cases", type=Path, default=Path("scripts/stitch-eval/cases.json"))
    parser.add_argument("--parakeet", action="append", default=[], help="name=directory")
    parser.add_argument("--nemotron", type=Path)
    parser.add_argument("--lookahead", type=int, nargs="*", default=[6])
    parser.add_argument("--moonshine")
    parser.add_argument("--threads", type=int, default=2)
    parser.add_argument("--out", type=Path, required=True)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    from transformers.models.whisper.english_normalizer import EnglishTextNormalizer  # noqa: PLC0415

    normalise = EnglishTextNormalizer(json.loads(args.normalizer.read_text()))

    runners: dict[str, object] = {}
    for spec in args.parakeet:
        name, _, path = spec.partition("=")
        runners[name] = (Parakeet(Path(path), args.threads)).transcribe
    if args.nemotron:
        nemotron = NemotronStreaming(args.nemotron, args.threads)
        for lookahead in args.lookahead:
            ms = 80 * (lookahead + 1)
            runners[f"nemotron-{ms}ms"] = (lambda a, r=lookahead: nemotron.transcribe(a, r))
    if args.moonshine:
        runners["moonshine-medium"] = Moonshine(args.moonshine, args.threads).transcribe

    clips: list[tuple[str, str, np.ndarray, str]] = []
    import pyarrow.parquet as pq  # noqa: PLC0415

    for path in args.set:
        table = pq.read_table(path)
        picks = sorted(random.Random(args.seed).sample(range(table.num_rows), min(args.clips, table.num_rows)))
        label = path.parent.name
        for index in picks:
            row = table.slice(index, 1).to_pylist()[0]
            if not normalise(row["text"]).split():
                continue
            clips.append((label, str(row["id"]), read_audio(io.BytesIO(row["audio"]["bytes"])), row["text"]))
    if args.passages:
        import soundfile  # noqa: PLC0415

        cases = {case["name"]: case["text"].replace(" | ", " ").replace("|", " ") for case in json.loads(args.cases.read_text())}
        for directory in args.passages:
            for name, text in cases.items():
                wav = directory / f"{name}.wav"
                if wav.exists():
                    audio, _ = soundfile.read(str(wav), dtype="float32")
                    clips.append((f"passages/{directory.name}", name, audio, text))

    # Warm every runner once: the app keeps its sessions resident.
    for run in runners.values():
        run(clips[0][2])

    results = []
    for label, clip_id, audio, reference in clips:
        row = {"set": label, "id": clip_id, "seconds": len(audio) / SAMPLE_RATE, "reference": reference}
        for name, run in runners.items():
            out = run(audio)
            out["errors"] = word_errors(normalise(reference).split(), normalise(out["text"]).split())
            row[name] = out
        row["words"] = len(normalise(reference).split())
        results.append(row)
        print(json.dumps({"set": label, "id": clip_id, **{n: row[n]["text"] for n in runners}}, ensure_ascii=False),
              flush=True)

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps({"systems": list(runners), "threads": args.threads, "clips": results}, indent=1))
    summarise(results, list(runners))
    return 0


def summarise(results: list[dict], names: list[str]) -> None:
    sets = sorted({row["set"] for row in results})
    print(f"\n{'set':<28} {'clips':>5} " + " ".join(f"{n:>16}" for n in names))
    macro = {n: [] for n in names}
    for label in sets:
        rows = [r for r in results if r["set"] == label]
        words = sum(r["words"] for r in rows)
        cells = []
        for n in names:
            wer = 100 * sum(r[n]["errors"] for r in rows) / max(words, 1)
            if not label.startswith("passages"):
                macro[n].append(wer)
            cells.append(f"{wer:>15.2f}%")
        print(f"{label:<28} {len(rows):>5} " + " ".join(cells))
    print(f"{'mean of leaderboard sets':<34} " + " ".join(f"{np.mean(macro[n]) if macro[n] else float('nan'):>15.2f}%" for n in names))
    audio = sum(r["seconds"] for r in results)
    print(f"{'realtime factor (compute/audio)':<34} "
          + " ".join(f"{sum(r[n]['computeMs'] for r in results) / 1000 / audio:>16.3f}" for n in names))
    for n in names:
        if "afterReleaseMs" in results[0][n]:
            after = [r[n]["afterReleaseMs"] for r in results]
            peak = [r[n]["maxChunkComputeMs"] for r in results]
            print(f"{n}: after-release compute p50 {np.median(after):.0f} ms, p90 {np.percentile(after, 90):.0f} ms; "
                  f"slowest chunk p90 {np.percentile(peak, 90):.0f} ms of {results[0][n]['chunkMs']:.0f} ms audio")


if __name__ == "__main__":
    sys.exit(main())
