#!/usr/bin/env python3
"""Export NVIDIA Parakeet-TDT to ONNX, first-party.

Read `export-parakeet.md` first. It explains why this exists — NVIDIA ships
`.nemo`, not ONNX, and Murmur's provenance policy does not list community
conversions — and, more importantly, what has to be *verified* before the output
may enter the catalog.

## This no longer needs NeMo

The original plan installed `nemo_toolkit[asr]`: a very large dependency, a GPU,
and a `.nemo` bundle that only NeMo can open. NVIDIA has since published the
same weights in Hugging Face `transformers` format — `model.safetensors` plus a
`ParakeetForTDT` architecture — so the export runs from `transformers` and
`torch` alone. Same weights, same provenance, a fraction of the toolchain:

    python3.12 -m venv .venv-parakeet && source .venv-parakeet/bin/activate
    pip install torch transformers onnx onnx-ir onnxruntime librosa
    python3 scripts/models/export_parakeet.py \\
        --model nvidia/parakeet-tdt-0.6b-v3 \\
        --out   build/parakeet-tdt-0.6b-v3-onnx --quantize

Post-trained checkpoints that ship weights only — Moondream's Parakeet Ultra —
borrow the feature extractor and tokenizer from the architecture's own repo,
after the script checks the tokenizer files are identical:

    python3 scripts/models/export_parakeet.py \\
        --model moondream/parakeet-ultra --revision <sha> \\
        --processor nvidia/parakeet-tdt-0.6b-v3 --processor-revision <sha> \\
        --out build/parakeet-ultra-onnx --quantize

Then run `check_parakeet.py` on the `-int8` directory before cataloguing it.

## What comes out

A transducer is three graphs, because they run at different rates: the encoder
once per utterance, the decoder once per emitted token, the joint once per
(frame, token) step. Exporting them as one graph would force the whole decode
loop into ONNX control flow; keeping them separate is what lets `tdt-decode.ts`
own the loop, which is where the duration-skip semantics live.

    encoder.onnx   [B, T, 128] log-mel  -> [B, T', 640] encoder states
    decoder.onnx   token + LSTM state   -> [B, 1, 640] prediction state
    joint.onnx     (enc_t, dec_u)       -> [B, 8198] logits

plus `vocab.json` and `config.json` recording the vocabulary, blank id, duration
bins and the mel front-end the featurizer has to match.

Note the encoder graph folds in `encoder_projector` (1024 -> 640): the joint
expects projected states, and leaving the projection out of the graph is an easy
way to produce an export that runs and transcribes nonsense.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

MEL_BINS = 128


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default="nvidia/parakeet-tdt-0.6b-v3")
    parser.add_argument(
        "--revision",
        default=None,
        help="Commit of --model to export. Pin it: it is recorded in config.json "
        "and is what the catalog entry's notes cite.",
    )
    parser.add_argument(
        "--processor",
        default=None,
        help="Repo to take the feature extractor and tokenizer from, when --model "
        "ships weights only. Post-trained checkpoints such as "
        "moondream/parakeet-ultra carry no processor_config.json; their "
        "tokenizer is checked against this one piece by piece before use.",
    )
    parser.add_argument("--processor-revision", default=None)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--opset", type=int, default=17)
    parser.add_argument(
        "--quantize",
        nargs="?",
        const="blockwise",
        choices=("blockwise", "per-channel"),
        help="Also emit int8 graphs. `blockwise` (the default) is what the catalog "
        "ships from Parakeet Ultra on; `per-channel` reproduces the original v3 "
        "release and is kept only for that — see the comment where it runs.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    args.out.mkdir(parents=True, exist_ok=True)

    try:
        import torch
        from transformers import AutoConfig, AutoModel, AutoProcessor
    except ImportError as error:  # pragma: no cover - operator-facing
        print(f"missing dependency: {error}. See scripts/models/export-parakeet.md.", file=sys.stderr)
        return 1

    print(f"loading {args.model}" + (f" @ {args.revision}" if args.revision else ""))
    config = AutoConfig.from_pretrained(args.model, revision=args.revision)
    # `dtype=float32` is also an upcast: Parakeet Ultra stores its weight
    # matrices in fp16 (norms and biases stay fp32), and fp16 -> fp32 is exact,
    # so the graphs carry the published values and quantisation starts from them.
    model, loading = AutoModel.from_pretrained(
        args.model, revision=args.revision, dtype=torch.float32, output_loading_info=True
    )
    model = model.eval()

    # A missing key is a randomly initialised layer: an export that runs and
    # transcribes nonsense. An unexpected key is a tensor the architecture does
    # not use — Ultra's voice-activity head, which sits beside the encoder and
    # feeds nothing the transducer reads — so it is reported, not fatal.
    if loading["missing_keys"] or loading.get("mismatched_keys"):
        print(f"weights do not fit ParakeetForTDT: missing {loading['missing_keys']}, "
              f"mismatched {loading.get('mismatched_keys')}", file=sys.stderr)
        return 1
    for key in sorted(loading["unexpected_keys"]):
        print(f"  ignoring {key} (not part of the transducer)")

    processor_repo = args.processor or args.model
    processor_revision = args.processor_revision if args.processor else args.revision
    processor = AutoProcessor.from_pretrained(processor_repo, revision=processor_revision)
    if args.processor:
        # Borrowing another repo's tokenizer is only sound if it is the same
        # tokenizer. Compare the files, not the vocabulary size: a reordered
        # vocabulary has the same size and decodes every token to the wrong word.
        from huggingface_hub import hf_hub_download  # noqa: PLC0415

        ours = json.loads(Path(hf_hub_download(args.model, "tokenizer.json", revision=args.revision)).read_text())
        theirs = json.loads(Path(hf_hub_download(processor_repo, "tokenizer.json", revision=processor_revision)).read_text())
        if ours != theirs:
            print(f"{args.model}'s tokenizer.json differs from {processor_repo}'s; "
                  "cannot borrow its processor.", file=sys.stderr)
            return 1
        print(f"  feature extractor and tokenizer from {processor_repo} (tokenizer.json identical)")

    hidden = model.encoder_projector.out_features
    layers = model.decoder.lstm.num_layers

    # -- encoder ------------------------------------------------------------
    # Wrapped so the projection travels with it; see the module docstring.
    class Encoder(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.inner = inner

        def forward(self, input_features):
            out = self.inner.encoder(input_features)
            states = out.last_hidden_state if hasattr(out, "last_hidden_state") else out[0]
            return self.inner.encoder_projector(states)

    print("exporting encoder")
    torch.onnx.export(
        Encoder(model),
        (torch.randn(1, 200, MEL_BINS),),
        str(args.out / "encoder.onnx"),
        input_names=["input_features"],
        output_names=["encoder_states"],
        dynamic_axes={"input_features": {0: "batch", 1: "frames"},
                      "encoder_states": {0: "batch", 1: "enc_frames"}},
        opset_version=args.opset,
        # The TorchScript exporter, not the dynamo one. Dynamo cannot decompose
        # the Conformer attention's `reshape(*input_shape, -1)` once the frame
        # count is symbolic — it fails on a view whose strides it cannot prove —
        # and the whole point of the export is a graph that takes variable-length
        # audio. Tracing does not care, and the three graphs here are simple
        # feed-forward blocks with no data-dependent control flow to lose.
        dynamo=False,
    )

    # -- decoder (prediction network) ---------------------------------------
    # State in and state out, explicitly: the decode loop advances one token at
    # a time and must be able to carry the LSTM state itself.
    class Decoder(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.embedding = inner.decoder.embedding
            self.lstm = inner.decoder.lstm
            self.projector = inner.decoder.decoder_projector

        def forward(self, token, h_in, c_in):
            x = self.embedding(token)
            y, (h_out, c_out) = self.lstm(x, (h_in, c_in))
            return self.projector(y), h_out, c_out

    print("exporting decoder")
    torch.onnx.export(
        Decoder(model),
        (torch.zeros(1, 1, dtype=torch.long),
         torch.zeros(layers, 1, hidden),
         torch.zeros(layers, 1, hidden)),
        str(args.out / "decoder.onnx"),
        input_names=["token", "h_in", "c_in"],
        output_names=["decoder_state", "h_out", "c_out"],
        dynamic_axes={"token": {0: "batch"}, "h_in": {1: "batch"}, "c_in": {1: "batch"},
                      "decoder_state": {0: "batch"}, "h_out": {1: "batch"}, "c_out": {1: "batch"}},
        opset_version=args.opset,
        # The TorchScript exporter, not the dynamo one. Dynamo cannot decompose
        # the Conformer attention's `reshape(*input_shape, -1)` once the frame
        # count is symbolic — it fails on a view whose strides it cannot prove —
        # and the whole point of the export is a graph that takes variable-length
        # audio. Tracing does not care, and the three graphs here are simple
        # feed-forward blocks with no data-dependent control flow to lose.
        dynamo=False,
    )

    # -- joint --------------------------------------------------------------
    class Joint(torch.nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.joint = inner.joint

        def forward(self, decoder_state, encoder_state):
            out = self.joint(decoder_state, encoder_state)
            return out[0] if isinstance(out, (tuple, list)) else out

    print("exporting joint")
    torch.onnx.export(
        Joint(model),
        (torch.randn(1, 1, hidden), torch.randn(1, 1, hidden)),
        str(args.out / "joint.onnx"),
        input_names=["decoder_state", "encoder_state"],
        output_names=["logits"],
        dynamic_axes={"decoder_state": {0: "batch"}, "encoder_state": {0: "batch"},
                      "logits": {0: "batch"}},
        opset_version=args.opset,
        # The TorchScript exporter, not the dynamo one. Dynamo cannot decompose
        # the Conformer attention's `reshape(*input_shape, -1)` once the frame
        # count is symbolic — it fails on a view whose strides it cannot prove —
        # and the whole point of the export is a graph that takes variable-length
        # audio. Tracing does not care, and the three graphs here are simple
        # feed-forward blocks with no data-dependent control flow to lose.
        dynamo=False,
    )

    # -- vocabulary + config ------------------------------------------------
    tokenizer = processor.tokenizer
    size = getattr(tokenizer, "vocab_size", None) or len(tokenizer.get_vocab())
    vocab = [tokenizer.convert_ids_to_tokens(i) for i in range(size)]
    (args.out / "vocab.json").write_text(json.dumps(vocab, ensure_ascii=False))

    extractor = processor.feature_extractor
    meta = {
        "model": args.model,
        **({"revision": args.revision} if args.revision else {}),
        **({"processor": processor_repo} if args.processor else {}),
        "vocabSize": int(config.vocab_size),
        "blankTokenId": int(config.blank_token_id),
        "durations": list(config.durations),
        "maxSymbolsPerStep": int(config.max_symbols_per_step),
        "hiddenSize": int(hidden),
        "decoderLayers": int(layers),
        "mel": {
            "sampleRate": int(extractor.sampling_rate),
            "nFft": int(extractor.n_fft),
            "winLength": int(extractor.win_length),
            "hopLength": int(extractor.hop_length),
            "nMels": int(extractor.feature_size),
            "preEmphasis": float(extractor.preemphasis),
            # Spelled out because each is a way to be silently wrong; see the
            # parity notes in export-parakeet.md.
            "melScale": "slaney",
            "melNorm": "slaney",
            "window": "symmetric",
            "padMode": "constant",
            "normalize": "per_feature",
            "logZeroGuard": 2**-24,
        },
    }
    (args.out / "config.json").write_text(json.dumps(meta, indent=2))

    # The joint's width is the one shape that silently invalidates the decode
    # loop's duration arithmetic, so assert it here rather than discover it as
    # bad transcripts.
    expected = meta["vocabSize"] + len(meta["durations"])
    actual = model.joint.head.out_features
    if actual != expected:
        print(f"joint width {actual} != vocab {meta['vocabSize']} + durations "
              f"{len(meta['durations'])}; PARAKEET_DURATIONS must change with it.",
              file=sys.stderr)
        return 1

    if args.quantize:
        quantised = args.out.parent / f"{args.out.name}-int8"
        quantised.mkdir(parents=True, exist_ok=True)

        if args.quantize == "blockwise":
            # **Block-wise int8** (MatMulNBits, blocks of 32). Every MatMul
            # weight gets a scale per 32 values instead of one per output
            # channel, and with `accuracy_level=4` the activations are quantised
            # per 32-value block at run time too — never squeezed through one
            # range for the whole tensor, which is what the per-channel path
            # below does wrong. Measured on 80 LibriSpeech test-other and Earnings-22 clips
            # against transformers' fp32 generate(): fp32 ONNX 64/80 identical
            # (6.16% WER), this 63/80 (6.24%), per-channel 20/80 (11.80%).
            # The 1x1 convolutions and the LSTM stay fp32, which is most of why
            # it is ~960 MB rather than ~630 MB. `accuracy_level=4` lets the
            # kernel use int8 dot products: without it the same weights encode
            # 10 s of audio in 1.18 s on the app's two threads rather than
            # 0.48 s, for the same transcripts.
            import onnx  # noqa: PLC0415
            from onnxruntime.quantization.matmul_nbits_quantizer import (  # noqa: PLC0415
                DefaultWeightOnlyQuantConfig,
                MatMulNBitsQuantizer,
            )

            for name in ("encoder", "decoder", "joint"):
                print(f"quantising {name} (block-wise int8)")
                config_q = DefaultWeightOnlyQuantConfig(
                    block_size=32, is_symmetric=True, bits=8, accuracy_level=4
                )
                quantizer = MatMulNBitsQuantizer(onnx.load(str(args.out / f"{name}.onnx")), algo_config=config_q)
                quantizer.process()
                onnx.save_model(quantizer.model.model, str(quantised / f"{name}.onnx"), save_as_external_data=False)
        else:
            # **Per-channel dynamic int8: what the v3 release shipped, retired.**
            # It beat plain dynamic int8 on ten synthesised sentences (10/10 vs
            # 8/10, which turned "Please add murmur" into "Plead murmur"), and
            # that was the whole test. On real speech it is the dominant error:
            # dynamic quantisation pushes every activation through a single
            # per-tensor uint8 range, and `reduce_range` leaves the weights 7
            # bits. Against fp32 on the 80 clips above it is identical on 20,
            # and LibriSpeech test-other goes from 3.35% to 8.99% WER.
            from onnxruntime.quantization import QuantType, quantize_dynamic  # noqa: PLC0415

            for name in ("encoder", "decoder", "joint"):
                print(f"quantising {name} (per-channel dynamic int8)")
                quantize_dynamic(
                    str(args.out / f"{name}.onnx"),
                    str(quantised / f"{name}.onnx"),
                    weight_type=QuantType.QInt8,
                    per_channel=True,
                    reduce_range=True,
                )
        for name in ("config.json", "vocab.json"):
            (quantised / name).write_bytes((args.out / name).read_bytes())
        print(f"quantised graphs in {quantised}")

    for f in sorted(args.out.iterdir()):
        print(f"  {f.name}  {f.stat().st_size / 1e6:.1f} MB")
    print(f"\nwrote {args.out}. Validate before cataloguing — see export-parakeet.md.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
