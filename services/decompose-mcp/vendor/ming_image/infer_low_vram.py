#!/usr/bin/env python3
"""Two-stage low-VRAM inference for Ming-Image (fits 24GB GPUs like RTX 4090).

Stage 1: Load MLLM + Connector (either 4-bit NF4 on GPU ~13.5GB, or BF16 GPU/CPU offload),
         extract conditioning embeddings, then completely free GPU/CPU memory.
Stage 2: Load only DiT (6B, ~12.3GB BF16 or ~6.2GB INT8) + VAE (~0.25GB),
         run flow-matching sampling, and save RGBA layer PNG outputs.
"""

from __future__ import annotations

import argparse
import gc
import inspect
import json
import sys
import time
from pathlib import Path

import torch
import torch.nn.functional as F
from PIL import Image

if tuple(int(x) for x in torch.__version__.split("+")[0].split(".")[:2]) < (2, 5):
    _orig_sdpa = F.scaled_dot_product_attention

    def _compat_sdpa(*args, **kwargs):
        if not kwargs.pop("enable_gqa", False):
            return _orig_sdpa(*args, **kwargs)
        raise TypeError("enable_gqa=True requires PyTorch >= 2.5")

    F.scaled_dot_product_attention = _compat_sdpa

from infer import (
    _build_messages,
    _dtype,
    _load_prompt,
    _normalize_outputs,
    _save_outputs,
    parse_num_layers,
    resolve_t2i_size,
)
from inference_profile import (
    VALID_TASKS,
    load_checkpoint_capabilities,
    resolve_model_directory,
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Two-stage low-VRAM Ming-Image inference for 24GB GPUs."
    )
    parser.add_argument("--model", required=True, help="Local model directory")
    parser.add_argument("--task", required=True, choices=sorted(VALID_TASKS))
    parser.add_argument("--prompt", help="Prompt text or path to prompt .txt file")
    parser.add_argument("--input-image", type=Path, help="Input image path")
    parser.add_argument("--num-layers", type=int, default=1)
    parser.add_argument("--output-dir", type=Path, default=Path("outputs"))
    parser.add_argument("--resolution", type=int, default=512)
    parser.add_argument("--width", type=int)
    parser.add_argument("--height", type=int)
    parser.add_argument("--steps", type=int)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--cfg", type=float)
    parser.add_argument("--dtype", choices=("bfloat16", "float16", "float32"), default="bfloat16")
    parser.add_argument(
        "--attn-implementation",
        choices=("flash_attention_2", "eager"),
        default="eager",
    )
    parser.add_argument("--device", default="cuda:0")
    parser.add_argument(
        "--mllm-mode",
        choices=("nf4", "offload"),
        default="nf4",
        help="nf4: 4-bit NF4 MLLM (~13.5GB VRAM, fast); offload: BF16 GPU+CPU offload",
    )
    parser.add_argument(
        "--dit-quant",
        choices=("none", "int8"),
        default="none",
        help="none: BF16 DiT (~12.6GB VRAM); int8: optimum-quanto INT8 DiT (~6.5GB VRAM)",
    )
    parser.add_argument("--max-gpu-mem", default="15GiB", help="Max GPU memory for offload mode")
    parser.add_argument("--max-cpu-mem", default="26GiB", help="Max CPU memory for offload mode")
    parser.add_argument("--offload-dir", type=Path, default=Path("/tmp/ming_offload"))
    parser.add_argument("--save-embeds", type=Path, help="Optional .pt file to save stage-1 embeds")
    parser.add_argument("--load-embeds", type=Path, help="Skip stage 1 and load cached embeds .pt")
    return parser.parse_args()


def _free_memory() -> None:
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
        torch.cuda.ipc_collect()


def _vram_mb(device: str) -> float:
    if not torch.cuda.is_available():
        return 0.0
    return torch.cuda.memory_allocated(device) / (1024 ** 2)


def _prepare_inputs(
    model_directory: Path,
    profile,
    task: str,
    prompt: str,
    input_image: Path | None,
    resolution: int,
    width: int | None,
    height: int | None,
):
    from processing_bailingmm2 import load_bailingmm2_processor

    processor = load_bailingmm2_processor(model_directory / "mllm")
    output_width, output_height, resolution = resolve_t2i_size(
        task, None if width is not None else resolution, width, height
    )
    messages = _build_messages(task, prompt, input_image)
    text = processor.apply_chat_template(messages, add_generation_prompt=True)
    image_inputs, video_inputs, _ = processor.process_vision_info(messages)

    reference_image = None
    if input_image is not None:
        reference_mode = "RGB" if profile.vae_input_channels == 3 else "RGBA"
        reference_image = Image.open(input_image).convert(reference_mode)

    inputs = processor(
        text=[text],
        images=image_inputs,
        videos=video_inputs,
        return_tensors="pt",
        image_gen_highres=resolution,
        image_gen_aspect_ratio=(width / height if width is not None and width != height else None),
        image_gen_ref_images=reference_image,
        image_gen_input_channels=profile.vae_input_channels,
    )
    return inputs, output_width, output_height


def _load_mllm_streaming_nf4(
    model_directory: Path,
    dtype: torch.dtype,
    attn_implementation: str,
    device: str,
):
    """Stream MLLM safetensors shard-by-shard into 4-bit NF4 on GPU (<2GB peak CPU RAM)."""
    import bitsandbytes as bnb
    from accelerate import init_empty_weights
    from safetensors import safe_open

    from configuration_bailingmm2 import BailingMM2Config
    from modeling_bailingmm2 import BailingMM2NativeForConditionalGeneration

    mllm_dir = model_directory / "mllm"
    cfg = BailingMM2Config.from_pretrained(str(mllm_dir))
    cfg.llm_config._attn_implementation = attn_implementation
    cfg.vision_config._attn_implementation = attn_implementation

    with init_empty_weights(include_buffers=False):
        model = BailingMM2NativeForConditionalGeneration(cfg)

    skip_prefixes = ("vision.", "linear_proj.")
    skip_suffixes = (".gate", ".image_gate", ".audio_gate")

    # Replace eligible Linear layers with bnb Linear4bit shells
    replace_targets = []
    for name, mod in model.named_modules():
        if isinstance(mod, torch.nn.Linear):
            if name.startswith(skip_prefixes) or name.endswith(skip_suffixes):
                continue
            replace_targets.append((name, mod))

    with init_empty_weights():
        for name, mod in replace_targets:
            parent_name, _, attr = name.rpartition(".")
            parent = model.get_submodule(parent_name) if parent_name else model
            setattr(
                parent,
                attr,
                bnb.nn.Linear4bit(
                    mod.in_features,
                    mod.out_features,
                    bias=(mod.bias is not None),
                    compute_dtype=dtype,
                    compress_statistics=True,
                    quant_type="nf4",
                ),
            )

    index_path = mllm_dir / "model.safetensors.index.json"
    weight_map = json.loads(index_path.read_text(encoding="utf-8"))["weight_map"]
    shards: dict[str, list[str]] = {}
    for key, shard in weight_map.items():
        shards.setdefault(shard, []).append(key)

    target_device = torch.device(device)
    for idx, (shard_name, keys) in enumerate(sorted(shards.items()), start=1):
        shard_path = mllm_dir / shard_name
        with safe_open(str(shard_path), framework="pt", device="cpu") as sf:
            for key in keys:
                tensor = sf.get_tensor(key)
                parent_name, _, attr = key.rpartition(".")
                parent = model.get_submodule(parent_name) if parent_name else model
                if isinstance(parent, bnb.nn.Linear4bit) and attr == "weight":
                    param = bnb.nn.Params4bit(
                        tensor.to(dtype=dtype),
                        requires_grad=False,
                        compress_statistics=True,
                        quant_type="nf4",
                    ).to(target_device)
                    setattr(parent, "weight", param)
                else:
                    param = torch.nn.Parameter(
                        tensor.to(device=target_device, dtype=dtype),
                        requires_grad=False,
                    )
                    setattr(parent, attr, param)
        gc.collect()
        print(
            f"[Stage 1] Streamed shard {idx}/{len(shards)} ({shard_name}) | "
            f"VRAM={_vram_mb(device):.0f} MiB",
            flush=True,
        )

    # Move non-persistent buffers (e.g., RoPE inv_freq) to GPU
    for mod in model.modules():
        for buf_name, buf in list(mod._buffers.items()):
            if buf is not None and buf.device != target_device:
                mod._buffers[buf_name] = buf.to(target_device)

    model.load_image_gen_modules(
        str(model_directory),
        torch_dtype=dtype,
        load_image_gen_diffusion=False,
        load_image_gen_others=True,
        device=device,
    )
    return model


def run_stage1_extract(
    model_directory: Path,
    inputs: dict,
    *,
    task: str,
    num_layers: int,
    sampling,
    seed: int,
    dtype: torch.dtype,
    args: argparse.Namespace,
):
    from modeling_bailingmm2 import BailingMM2NativeForConditionalGeneration

    t0 = time.time()
    print(f"[Stage 1] Loading MLLM + Connector (mode={args.mllm_mode})...", flush=True)

    if args.mllm_mode == "nf4":
        model = _load_mllm_streaming_nf4(
            model_directory,
            dtype=dtype,
            attn_implementation=args.attn_implementation,
            device=args.device,
        )
    else:
        args.offload_dir.mkdir(parents=True, exist_ok=True)
        model = BailingMM2NativeForConditionalGeneration.from_pretrained(
            str(model_directory),
            torch_dtype=dtype,
            attn_implementation=args.attn_implementation,
            load_vlm=True,
            load_image_gen=True,
            load_image_gen_others=True,
            load_image_gen_diffusion=False,
            image_gen_device=args.device,
            low_cpu_mem_usage=True,
            device_map="auto",
            max_memory={0: args.max_gpu_mem, "cpu": args.max_cpu_mem},
            offload_folder=str(args.offload_dir),
        )
    model.eval()
    print(
        f"[Stage 1] Loaded in {time.time() - t0:.1f}s | VRAM={_vram_mb(args.device):.0f} MiB",
        flush=True,
    )

    stage1_inputs = {}
    for key, value in inputs.items():
        if isinstance(value, torch.Tensor):
            t = value.to(args.device)
            if torch.is_floating_point(t):
                t = t.to(dtype=dtype)
            stage1_inputs[key] = t
        else:
            stage1_inputs[key] = value

    t1 = time.time()
    with torch.inference_mode():
        embeds = model.generate(
            **stage1_inputs,
            image_gen=True,
            image_gen_task=task,
            image_gen_seed=seed,
            image_gen_steps=sampling.steps,
            image_gen_cfg=sampling.cfg,
            num_frames_per_prompt=num_layers + 1 if task == "layer-decompose" else num_layers,
            image_gen_only_extract_hidden_states=True,
        )

    embeds_cpu = tuple(e.detach().cpu() if isinstance(e, torch.Tensor) else e for e in embeds)
    print(
        f"[Stage 1] Extracted condition embeds in {time.time() - t1:.1f}s | "
        f"peak VRAM={torch.cuda.max_memory_allocated(args.device) / (1024**2):.0f} MiB",
        flush=True,
    )

    del model, stage1_inputs, embeds
    _free_memory()
    torch.cuda.reset_peak_memory_stats(args.device)
    print(f"[Stage 1] Freed MLLM | VRAM={_vram_mb(args.device):.0f} MiB", flush=True)
    return embeds_cpu


def run_stage2_diffuse(
    model_directory: Path,
    inputs: dict,
    embeds_cpu: tuple,
    *,
    task: str,
    num_layers: int,
    sampling,
    seed: int,
    dtype: torch.dtype,
    args: argparse.Namespace,
):
    from modeling_bailingmm2 import BailingMM2NativeForConditionalGeneration

    t0 = time.time()
    load_device = "cpu" if args.dit_quant == "int8" else args.device
    print(
        f"[Stage 2] Loading DiT + VAE (dit_quant={args.dit_quant}, dtype={args.dtype})...",
        flush=True,
    )

    model = BailingMM2NativeForConditionalGeneration.from_pretrained(
        str(model_directory),
        torch_dtype=dtype,
        load_vlm=False,
        load_image_gen=True,
        load_image_gen_others=False,
        load_image_gen_diffusion=True,
        image_gen_device=load_device,
    )

    if args.dit_quant == "int8":
        from optimum.quanto import freeze, qint8, quantize

        print("[Stage 2] Quantizing DiT transformer to INT8 on CPU...", flush=True)
        quantize(model.diffusion_loss.train_model.transformer, weights=qint8)
        freeze(model.diffusion_loss.train_model.transformer)
        model.diffusion_loss.to(args.device)
        model.diffusion_loss.pipelines.to(args.device)

    # Decode multi-frame latents one frame at a time to avoid VRAM spikes at 1024 resolution
    _orig_vae_decode = model.diffusion_loss.vae.decode

    def _chunked_vae_decode(z, *d_args, **d_kwargs):
        if isinstance(z, torch.Tensor) and z.shape[0] > 1:
            frames = []
            for i in range(z.shape[0]):
                out = _orig_vae_decode(z[i : i + 1], *d_args, **d_kwargs)
                frame = out[0] if isinstance(out, tuple) else out.sample
                frames.append(frame.cpu())
                torch.cuda.empty_cache()
            combined = torch.cat(frames, dim=0)
            return (combined,)
        return _orig_vae_decode(z, *d_args, **d_kwargs)

    model.diffusion_loss.vae.decode = _chunked_vae_decode

    model.eval()
    print(
        f"[Stage 2] Loaded in {time.time() - t0:.1f}s | VRAM={_vram_mb(args.device):.0f} MiB",
        flush=True,
    )

    cond, neg_cond, cond_2, neg_cond_2 = (
        e.to(device=args.device, dtype=dtype) if isinstance(e, torch.Tensor) else e
        for e in embeds_cpu
    )

    stage2_inputs = {}
    for key in (
        "image_gen_pixel_values_reference",
        "image_gen_height",
        "image_gen_width",
        "image_gen_highres",
    ):
        if key in inputs:
            val = inputs[key]
            if isinstance(val, torch.Tensor):
                val = val.to(args.device)
                if torch.is_floating_point(val):
                    val = val.to(dtype=dtype)
            stage2_inputs[key] = val

    t1 = time.time()
    with torch.inference_mode():
        output = model.generate(
            **stage2_inputs,
            image_gen=True,
            image_gen_task=task,
            image_gen_seed=seed,
            image_gen_steps=sampling.steps,
            image_gen_cfg=sampling.cfg,
            num_frames_per_prompt=num_layers + 1 if task == "layer-decompose" else num_layers,
            image_gen_condition_embeds=cond,
            image_gen_negative_condition_embeds=neg_cond,
            image_gen_condition_embeds_2=cond_2,
            image_gen_negative_condition_embeds_2=neg_cond_2,
        )

    print(
        f"[Stage 2] Sampled in {time.time() - t1:.1f}s | "
        f"peak VRAM={torch.cuda.max_memory_allocated(args.device) / (1024**2):.0f} MiB",
        flush=True,
    )
    return _normalize_outputs(output)


def main() -> None:
    args = parse_args()
    model_directory = resolve_model_directory(args.model, local_files_only=True)
    profile = load_checkpoint_capabilities(model_directory)

    has_reference_image = args.input_image is not None
    profile.validate_task(
        args.task,
        has_reference_image=has_reference_image,
        num_layers=args.num_layers,
    )
    output_width, output_height, effective_resolution = resolve_t2i_size(
        args.task, args.resolution, args.width, args.height
    )
    sampling = profile.resolve_sampling_parameters(steps=args.steps, cfg=args.cfg)

    if args.input_image is not None and not args.input_image.is_file():
        raise FileNotFoundError(f"input image does not exist: {args.input_image}")
    if args.task != "layer-decompose" and not args.prompt:
        raise ValueError(f"--prompt is required for {args.task}")

    prompt = (
        _load_prompt(args.prompt)
        if args.prompt is not None
        else f"Decompose this image into {args.num_layers} layers."
    )
    num_layers = parse_num_layers(prompt) if args.task == "layer-decompose" else args.num_layers
    dtype = _dtype(args.dtype)

    inputs, output_width, output_height = _prepare_inputs(
        model_directory,
        profile,
        args.task,
        prompt,
        args.input_image,
        effective_resolution,
        args.width,
        args.height,
    )

    if args.load_embeds is not None:
        print(f"[Stage 1] Loading cached embeds from {args.load_embeds}", flush=True)
        embeds_cpu = torch.load(args.load_embeds, map_location="cpu", weights_only=True)
    else:
        embeds_cpu = run_stage1_extract(
            model_directory,
            inputs,
            task=args.task,
            num_layers=num_layers,
            sampling=sampling,
            seed=args.seed,
            dtype=dtype,
            args=args,
        )
        if args.save_embeds is not None:
            args.save_embeds.parent.mkdir(parents=True, exist_ok=True)
            torch.save(embeds_cpu, args.save_embeds)
            print(f"[Stage 1] Saved embeds to {args.save_embeds}", flush=True)

    images = run_stage2_diffuse(
        model_directory,
        inputs,
        embeds_cpu,
        task=args.task,
        num_layers=num_layers,
        sampling=sampling,
        seed=args.seed,
        dtype=dtype,
        args=args,
    )

    if args.width is not None:
        requested_size = (output_width, output_height)
        images = [
            img if img.size == requested_size else img.resize(requested_size, Image.Resampling.LANCZOS)
            for img in images
        ]

    expected_outputs = num_layers + 1 if args.task == "layer-decompose" else 1
    if len(images) != expected_outputs:
        raise RuntimeError(f"expected {expected_outputs} output image(s), got {len(images)}")

    output_paths = _save_outputs(images, args.output_dir, args.task)
    print(json.dumps({"outputs": [str(p.resolve()) for p in output_paths]}, indent=2))


if __name__ == "__main__":
    main()
