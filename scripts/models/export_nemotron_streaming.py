#!/usr/bin/env python3
"""Export NVIDIA's cache-aware streaming transducer to ONNX, first-party.

    python3 -m venv .venv-streaming && source .venv-streaming/bin/activate
    pip install torch "transformers>=5.13" onnx onnxruntime onnxscript

    python3 scripts/models/export_nemotron_streaming.py \\
        --model nvidia/nemotron-speech-streaming-en-0.6b \\
        --revision ebe59e5a817142986528bbbee5dba8db7b38ed50 \\
        --out build/nemotron-streaming-onnx --quantize

Read `export-nemotron-streaming.md` first. In short: Parakeet's encoder is
exported once per utterance; this one is exported as a *step*. Each call takes
one attention chunk of log-mel frames plus every cache the encoder carries
between chunks, and returns the chunk's encoder frames plus the updated caches.
The caches are explicit tensors, so the app's utility process owns the state
and a session is nothing more than those tensors and the decoder's LSTM state.

Why the step is written out here instead of exported through `transformers`'
own cache classes: those classes decide shapes in Python (`max(0, left_pad -
T)`), and the TorchScript tracer freezes whatever branch the example input
took. Written as concatenate-then-slice, the same graph serves every chunk
size the checkpoint supports (80, 160, 560 and 1120 ms), and the first chunk
as well as the rest. `verify` holds the result to `transformers`' streaming
`generate()`, token for token.

Graphs written:

* ``encoder-streaming.onnx`` - the step; see `EncoderStep` for its inputs and outputs.
* ``decoder.onnx`` - the prediction network: ``(token, h_in, c_in) ->
  (decoder_state, h_out, c_out)``, as Parakeet's export.
* ``joint.onnx``   - ``(decoder_state, encoder_state) -> logits[1, 1, V + 1]``.

plus ``vocab.json`` and a ``config.json`` the app's host reads instead of
hardcoding a single constant.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

SAMPLE_RATE = 16_000


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", default="nvidia/nemotron-speech-streaming-en-0.6b")
    parser.add_argument("--revision", default="ebe59e5a817142986528bbbee5dba8db7b38ed50")
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--quantize", action="store_true", help="also write block-wise int8 graphs to <out>-int8")
    parser.add_argument("--verify", type=Path, nargs="*", default=[],
                        help="wav files (16 kHz mono) to check token-for-token against transformers")
    parser.add_argument("--skip-export", action="store_true", help="only verify graphs already in --out")
    parser.add_argument("--lookahead", type=int, nargs="*", default=[1, 6],
                        help="right-context settings (encoder frames) to verify")
    return parser.parse_args()


def build(model):
    import torch  # noqa: PLC0415
    from torch import nn  # noqa: PLC0415
    from torch.nn import functional as F  # noqa: PLC0415

    enc = model.encoder
    cfg = enc.config
    left = cfg.sliding_window - 1  # 70 encoder frames of attention history
    heads = cfg.num_attention_heads
    head_dim = cfg.hidden_size // heads
    conv_left = enc.layers[0].conv.depthwise_conv.left_pad  # 8 for kernel 9

    def causal2d(conv, x, cache):
        """`NemotronAsrStreamingEncoderCausalConv2D` with its cache made explicit."""
        x = F.pad(x, (conv.freq_pad[0], conv.freq_pad[1]))
        full = torch.cat([cache, x], dim=2)
        # The next chunk's left context is this chunk's last `left_pad` frames.
        return nn.Conv2d.forward(conv, full), x[:, :, -conv.left_pad:]

    class EncoderStep(nn.Module):
        """One chunk of cache-aware streaming.

        Inputs
          mel           [1, T, 128]   log-mel frames; T = 1 + 8R on the first chunk, 8(R + 1) after
          sub_cache_0   [1, 1, P, F0] left context of the subsampling stem   (P = 2 first, 1 after)
          sub_cache_1   [1, C, P, F1] left context of subsampling stage 1
          sub_cache_2   [1, C, P, F2] left context of subsampling stage 2
          conv_cache    [L, 1, D, 8]  left context of every conformer depthwise conv
          key_cache     [L, 1, H, 70, Dh]
          value_cache   [L, 1, H, 70, Dh]
          cache_length  [1] int64     how many of the 70 cached frames are real (0 at the start)

        Outputs
          encoded       [1, R + 1, 640]  projected for the joint
          and every cache, updated, with the same names suffixed `_out`.

        The first chunk's two-frame subsampling caches are `left_pad` zeros
        plus the `init_pad` zeros `transformers` prepends once; after that the
        graph returns one frame, which is what goes back in.
        """

        def __init__(self):
            super().__init__()
            self.enc = enc
            self.projector = model.encoder_projector

        def forward(self, mel, sub_cache_0, sub_cache_1, sub_cache_2, conv_cache, key_cache, value_cache, cache_length):
            sub = self.enc.subsampling
            x = mel.unsqueeze(1)
            x, sub_0 = causal2d(sub.conv_in, x, sub_cache_0)
            x = sub.act_fn(x)
            new_sub = [sub_0]
            for layer, cache in zip(sub.layers, (sub_cache_1, sub_cache_2)):
                x, new = causal2d(layer.depthwise_conv, x, cache)
                new_sub.append(new)
                x = sub.act_fn(layer.pointwise_conv(x))
            x = x.transpose(1, 2).reshape(x.shape[0], x.shape[2], -1)
            x = sub.linear(x) * self.enc.input_scale

            frames = x.shape[1]
            positions = self.enc.encode_positions(x, cached_frames=left)
            # Every frame of this chunk is one attention chunk, so the chunk's
            # own keys are always visible; of the cache, only the newest
            # `cache_length` frames hold anything.
            key_index = torch.arange(left + frames)
            visible = key_index[None, :] >= (left - cache_length)[:, None]
            visible = visible[:, None, None, :]

            new_conv, new_keys, new_values = [], [], []
            for index, block in enumerate(self.enc.layers):
                residual = x
                x = residual + 0.5 * block.feed_forward1(block.norm_feed_forward1(x))

                attn = block.self_attn
                h = block.norm_self_att(x)
                shape = (1, frames, heads, head_dim)
                q = attn.q_proj(h).view(shape).transpose(1, 2)
                k = attn.k_proj(h).view(shape).transpose(1, 2)
                v = attn.v_proj(h).view(shape).transpose(1, 2)
                k = torch.cat([key_cache[index], k], dim=2)
                v = torch.cat([value_cache[index], v], dim=2)
                new_keys.append(k[:, :, -left:])
                new_values.append(v[:, :, -left:])
                q_u = q + attn.bias_u.view(1, heads, 1, head_dim)
                q_v = q + attn.bias_v.view(1, heads, 1, head_dim)
                rel = attn.relative_k_proj(positions).view(1, -1, heads, head_dim)
                bd = attn._rel_shift(q_v @ rel.permute(0, 2, 3, 1))[..., : left + frames] * attn.scaling
                bd = bd.masked_fill(visible.logical_not(), float("-inf"))
                scores = (q_u @ k.transpose(2, 3)) * attn.scaling + bd
                weights = torch.softmax(scores, dim=-1)
                out = (weights @ v).transpose(1, 2).reshape(1, frames, -1)
                x = x + attn.o_proj(out)

                conv = block.conv
                c = conv.pointwise_conv1(block.norm_conv(x).transpose(1, 2))
                c = F.glu(c, dim=1)
                full = torch.cat([conv_cache[index], c], dim=2)
                new_conv.append(full[:, :, -conv_left:])
                c = nn.Conv1d.forward(conv.depthwise_conv, full)
                c = conv.norm(c.transpose(1, 2)).transpose(1, 2)
                c = conv.pointwise_conv2(conv.activation(c)).transpose(1, 2)
                x = x + c

                x = x + 0.5 * block.feed_forward2(block.norm_feed_forward2(x))
                x = block.norm_out(x)

            return (
                self.projector(x),
                *new_sub,
                torch.stack(new_conv),
                torch.stack(new_keys),
                torch.stack(new_values),
                torch.clamp(cache_length + frames, max=left),
            )

    def initial_state(first: bool = True):
        """Zero caches, shaped for the first chunk."""
        channels = cfg.subsampling_conv_channels
        pad = 2 if first else 1
        sub = enc.subsampling

        def padded(conv, width):  # frequency width a stage sees, after its own padding
            return width + sum(conv.freq_pad)

        def out(conv, width):
            return (width - conv.kernel_size[1]) // conv.stride[1] + 1

        f0 = padded(sub.conv_in, cfg.num_mel_bins)
        f1 = padded(sub.layers[0].depthwise_conv, out(sub.conv_in, f0))
        f2 = padded(sub.layers[1].depthwise_conv, out(sub.layers[0].depthwise_conv, f1))
        layers = len(enc.layers)
        return {
            "sub_cache_0": torch.zeros(1, 1, pad, f0),
            "sub_cache_1": torch.zeros(1, channels, pad, f1),
            "sub_cache_2": torch.zeros(1, channels, pad, f2),
            "conv_cache": torch.zeros(layers, 1, cfg.hidden_size, conv_left),
            "key_cache": torch.zeros(layers, 1, heads, left, head_dim),
            "value_cache": torch.zeros(layers, 1, heads, left, head_dim),
            "cache_length": torch.zeros(1, dtype=torch.long),
        }

    class Decoder(nn.Module):
        def __init__(self):
            super().__init__()
            self.inner = model.decoder

        def forward(self, token, h_in, c_in):
            embedded = self.inner.embedding(token)
            out, (h, c) = self.inner.lstm(embedded, (h_in, c_in))
            return self.inner.decoder_projector(out), h, c

    class Joint(nn.Module):
        def __init__(self):
            super().__init__()
            self.inner = model.joint

        def forward(self, decoder_state, encoder_state):
            return self.inner.head(self.inner.activation(encoder_state + decoder_state))

    return EncoderStep(), Decoder(), Joint(), initial_state


STATE_NAMES = ["sub_cache_0", "sub_cache_1", "sub_cache_2", "conv_cache", "key_cache", "value_cache", "cache_length"]


def chunk_mel(processor, audio: np.ndarray, lookahead: int) -> list[np.ndarray]:
    """Mel chunks exactly as the model card's streaming example cuts them."""
    processor.set_num_lookahead_tokens(lookahead)
    first = processor(audio[: processor.num_samples_first_audio_chunk], sampling_rate=SAMPLE_RATE,
                      is_streaming=True, is_first_audio_chunk=True, return_tensors="np")
    chunks = [first["input_features"][:, : processor.num_mel_frames_first_audio_chunk, :]]
    frame = processor.num_mel_frames_first_audio_chunk
    hop, n_fft = processor.feature_extractor.hop_length, processor.feature_extractor.n_fft
    start = frame * hop - n_fft // 2
    while (end := start + processor.num_samples_per_audio_chunk) < audio.shape[0]:
        inputs = processor(audio[start:end], sampling_rate=SAMPLE_RATE, is_streaming=True,
                           is_first_audio_chunk=False, return_tensors="np")
        chunks.append(inputs["input_features"])
        frame += processor.num_mel_frames_per_audio_chunk
        start = frame * hop - n_fft // 2
    return chunks


def reference_tokens(model, processor, audio: np.ndarray, lookahead: int) -> list[int]:
    import torch  # noqa: PLC0415

    chunks = chunk_mel(processor, audio, lookahead)

    def generator():
        for chunk in chunks:
            yield torch.from_numpy(chunk)

    with torch.inference_mode():
        out = model.generate(input_features=generator(), num_lookahead_tokens=lookahead)
    sequence = out.sequences[0].tolist()
    return [t for t in sequence if t != model.config.blank_token_id and t != model.config.pad_token_id]


def greedy(encoded_chunks, decoder, joint, blank: int, max_symbols: int, layers: int, hidden: int) -> list[int]:
    """Plain RNN-T greedy decoding, carried across chunks: the shape of `rnnt-decode.ts`."""
    h = np.zeros((layers, 1, hidden), np.float32)
    c = np.zeros_like(h)
    out, h_next, c_next = decoder(np.array([[blank]], np.int64), h, c)
    tokens: list[int] = []
    for encoded in encoded_chunks:
        for t in range(encoded.shape[1]):
            frame = encoded[:, t : t + 1]
            for _ in range(max_symbols):
                logits = joint(out, frame).reshape(-1)
                token = int(np.argmax(logits))
                if token == blank:
                    break
                tokens.append(token)
                h, c = h_next, c_next
                out, h_next, c_next = decoder(np.array([[token]], np.int64), h, c)
    return tokens


def main() -> int:
    args = parse_args()
    import torch  # noqa: PLC0415
    from transformers import AutoModelForRNNT, AutoProcessor  # noqa: PLC0415

    print(f"loading {args.model} @ {args.revision}")
    model = AutoModelForRNNT.from_pretrained(args.model, revision=args.revision, dtype=torch.float32).eval()
    processor = AutoProcessor.from_pretrained(args.model, revision=args.revision)
    step, decoder, joint, initial_state = build(model)
    cfg = model.config
    layers = cfg.num_decoder_layers
    hidden = cfg.decoder_hidden_size

    args.out.mkdir(parents=True, exist_ok=True)
    first = initial_state(True)
    if args.skip_export:
        targets = [args.out] + ([args.out.parent / f"{args.out.name}-int8"] if args.quantize else [])
        return verify(args, model, processor, initial_state, targets)
    with torch.inference_mode():
        mel = torch.zeros(1, 8 * 7, cfg.encoder_config.num_mel_bins)
        torch.onnx.export(
            step,
            (mel, *[first[n] for n in STATE_NAMES]),
            str(args.out / "encoder-streaming.onnx"),
            input_names=["mel", *STATE_NAMES],
            output_names=["encoded", *[f"{n}_out" for n in STATE_NAMES]],
            dynamic_axes={
                "mel": {1: "mel_frames"},
                "sub_cache_0": {2: "pad"}, "sub_cache_1": {2: "pad"}, "sub_cache_2": {2: "pad"},
                "encoded": {1: "frames"},
            },
            opset_version=17,
            dynamo=False,
        )
        torch.onnx.export(
            decoder,
            (torch.zeros(1, 1, dtype=torch.long), torch.zeros(layers, 1, hidden), torch.zeros(layers, 1, hidden)),
            str(args.out / "decoder.onnx"),
            input_names=["token", "h_in", "c_in"],
            output_names=["decoder_state", "h_out", "c_out"],
            opset_version=17,
            dynamo=False,
        )
        torch.onnx.export(
            joint,
            (torch.zeros(1, 1, hidden), torch.zeros(1, 1, hidden)),
            str(args.out / "joint.onnx"),
            input_names=["decoder_state", "encoder_state"],
            output_names=["logits"],
            opset_version=17,
            dynamo=False,
        )

    tokenizer = processor.tokenizer
    vocab = [tokenizer.convert_ids_to_tokens(i) for i in range(cfg.vocab_size - 1)]
    (args.out / "vocab.json").write_text(json.dumps(vocab, ensure_ascii=False))
    extractor = processor.feature_extractor
    enc_cfg = cfg.encoder_config
    meta = {
        "model": args.model,
        "revision": args.revision,
        "kind": "cache-aware-rnnt",
        "vocabSize": int(cfg.vocab_size),
        "blankTokenId": int(cfg.blank_token_id),
        "maxSymbolsPerStep": int(cfg.max_symbols_per_step),
        "hiddenSize": int(hidden),
        "decoderLayers": int(layers),
        "subsamplingFactor": int(enc_cfg.subsampling_factor),
        "lookahead": list(enc_cfg.supported_num_lookahead_tokens),
        "state": {name: list(first[name].shape) for name in STATE_NAMES},
        "mel": {
            "sampleRate": int(extractor.sampling_rate),
            "nFft": int(extractor.n_fft),
            "winLength": int(extractor.win_length),
            "hopLength": int(extractor.hop_length),
            "nMels": int(extractor.feature_size),
            # NeMo's filterbank spans the whole band (librosa's fmin 0, fmax None).
            "fMin": 0.0,
            "fMax": float(extractor.sampling_rate) / 2,
            "preEmphasis": float(extractor.preemphasis),
            "melScale": "slaney",
            "melNorm": "slaney",
            "window": "symmetric",
            "padMode": "constant",
            "normalize": "none",
            "logZeroGuard": 2**-24,
        },
    }
    (args.out / "config.json").write_text(json.dumps(meta, indent=2))
    print(f"wrote {args.out}")

    targets = [args.out]
    if args.quantize:
        import onnx  # noqa: PLC0415
        from onnxruntime.quantization.matmul_nbits_quantizer import (  # noqa: PLC0415
            DefaultWeightOnlyQuantConfig,
            MatMulNBitsQuantizer,
        )

        quantised = args.out.parent / f"{args.out.name}-int8"
        quantised.mkdir(parents=True, exist_ok=True)
        for name in ("encoder-streaming.onnx", "decoder.onnx", "joint.onnx"):
            # Block-wise int8, the recipe export-parakeet.md arrived at: per-channel
            # dynamic quantisation measurably hurt Parakeet on real speech.
            config = DefaultWeightOnlyQuantConfig(block_size=32, is_symmetric=True, bits=8, accuracy_level=4)
            quantizer = MatMulNBitsQuantizer(onnx.load(str(args.out / name)), algo_config=config)
            quantizer.process()
            onnx.save_model(quantizer.model.model, str(quantised / name), save_as_external_data=False)
        for name in ("vocab.json", "config.json"):
            (quantised / name).write_bytes((args.out / name).read_bytes())
        print(f"wrote {quantised}")
        targets.append(quantised)

    return verify(args, model, processor, initial_state, targets)


def verify(args, model, processor, initial_state, targets) -> int:
    cfg = model.config
    layers = cfg.num_decoder_layers
    hidden = cfg.decoder_hidden_size
    if args.verify:
        import onnxruntime as ort  # noqa: PLC0415
        import soundfile  # noqa: PLC0415

        failures = 0
        for target in targets:
            options = ort.SessionOptions()
            options.log_severity_level = 3
            options.intra_op_num_threads = 2
            files = {"encoder": "encoder-streaming.onnx", "decoder": "decoder.onnx", "joint": "joint.onnx"}
            sessions = {n: ort.InferenceSession(str(target / f), options, providers=["CPUExecutionProvider"])
                        for n, f in files.items()}

            def run_decoder(token, h, c):
                return sessions["decoder"].run(None, {"token": token, "h_in": h, "c_in": c})

            def run_joint(d, e):
                return sessions["joint"].run(None, {"decoder_state": d, "encoder_state": e})[0]

            for lookahead in args.lookahead:
                for path in args.verify:
                    audio, rate = soundfile.read(str(path), dtype="float32")
                    assert rate == SAMPLE_RATE
                    expected = reference_tokens(model, processor, audio, lookahead)
                    state = {n: v.numpy() for n, v in initial_state(True).items()}
                    encoded = []
                    for chunk in chunk_mel(processor, audio, lookahead):
                        outputs = sessions["encoder"].run(None, {"mel": chunk.astype(np.float32), **state})
                        encoded.append(outputs[0])
                        state = dict(zip(STATE_NAMES, outputs[1:]))
                    got = greedy(encoded, run_decoder, run_joint, cfg.blank_token_id, cfg.max_symbols_per_step,
                                 layers, hidden)
                    same = got == expected
                    failures += not same
                    text = processor.tokenizer.decode(got, skip_special_tokens=True)
                    print(f"{'ok  ' if same else 'DIFF'} {target.name} R={lookahead} {path.name}: {text}")
                    if not same:
                        print(f"     expected: {processor.tokenizer.decode(expected, skip_special_tokens=True)}")
        if failures and len(targets) == 1:
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
