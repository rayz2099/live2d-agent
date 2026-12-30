"""Ming-Image-0.2-Design-Layer Colab 80G 常驻 BF16 引擎适配器（category=macro_layered）。

仅在 MING_MODE=bf16_resident 时激活（如 H100 80G / G4 96G / A100 80G），
复用官方 load_model_and_processor / run_generation 常驻显存避免重复加载冷启动。
"""

from __future__ import annotations

import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

from .base import (
    DecomposeEngine,
    EngineCapabilities,
    EngineRequest,
    EngineResult,
    PhaseCallback,
    load_presets_from_dir,
    normalize_rgba_layers_for_canvas,
    parse_layer_plan_names,
)

PRESETS_DIR = Path(__file__).resolve().parent.parent / "presets"


class MingBf16Engine(DecomposeEngine):
    """面向 80GB+ 大显存节点的 Ming-Image BF16 常驻拆层引擎。"""

    engine_id = "ming-image"
    category = "macro_layered"

    def __init__(self, model_dir: str, repo_dir: str, dtype_name: str = "bfloat16", attn_impl: str = "eager") -> None:
        # 空字符串不能直接传给 Path()，否则 Path("").is_dir() 会误判当前工作目录存在。
        self.model_dir = Path(model_dir).expanduser() if model_dir.strip() else None
        self.repo_dir = Path(repo_dir).expanduser() if repo_dir.strip() else None
        self.dtype_name = dtype_name
        self.attn_impl = attn_impl
        self.presets = load_presets_from_dir(PRESETS_DIR)
        self._model: Any = None
        self._processor: Any = None
        self._profile: Any = None
        self._infer_mod: Any = None

    def _availability(self) -> tuple[bool, str | None]:
        if self.model_dir is None:
            return False, "未配置 MING_MODEL_DIR 环境变量"
        if not self.model_dir.is_dir():
            return False, f"MING_MODEL_DIR 不存在: {self.model_dir}"
        if self.repo_dir is None:
            return False, "未配置 MING_REPO_DIR 环境变量"
        if not self.repo_dir.is_dir():
            return False, f"MING_REPO_DIR 不存在: {self.repo_dir}"
        return True, None

    def capabilities(self) -> EngineCapabilities:
        ok, err = self._availability()
        return EngineCapabilities(
            id=self.engine_id,
            name="Ming-Image 0.2 (BF16 常驻)",
            category=self.category,
            description="自然语言 Layer Plan + 0-999 BBox 宏观拆层（80GB+ 常驻 BF16 模式）。",
            available=ok,
            error=err,
            supports_async=True,
            supports_prompt=True,
            supports_layer_plan=True,
            supports_bbox=True,
            resolutions=[512, 1024],
            default_resolution=1024,
            max_layers=12,
            presets=sorted(self.presets.keys()),
            options_schema={
                "resolution": {"type": "integer", "enum": [512, 1024], "default": 1024},
                "num_layers": {"type": "integer", "min": 2, "max": 12, "default": 6},
                "steps": {"type": "integer", "min": 1, "max": 40, "default": 12},
                "cfg": {"type": "number", "min": 0.5, "max": 10.0, "default": 2.0},
                "seed": {"type": "integer", "min": 0, "default": 42},
                "preset": {"type": "string", "enum": sorted(self.presets.keys())},
            },
        )

    def _ensure_loaded(self) -> None:
        if self._model is not None:
            return
        if str(self.repo_dir) not in sys.path:
            sys.path.insert(0, str(self.repo_dir))
        import infer  # noqa: E402
        from inference_profile import load_checkpoint_capabilities  # noqa: E402

        class _LoadArgs:
            processor = os.environ.get("PROCESSOR_DIR")
            dtype = self.dtype_name
            attn_implementation = self.attn_impl
            device = os.environ.get("DEVICE", "cuda:0")
            device_map = "balanced"
            num_gpus = 1

        self._profile = load_checkpoint_capabilities(self.model_dir)
        model, proc = infer.load_model_and_processor(self.model_dir, _LoadArgs())
        self._model = model
        self._processor = proc
        self._infer_mod = infer

    def run(
        self,
        req: EngineRequest,
        on_phase: PhaseCallback | None = None,
        cancel_event: Any | None = None,
    ) -> EngineResult:
        ok, err = self._availability()
        if not ok:
            raise RuntimeError(err or "Ming-Image BF16 引擎不可用")
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("Ming-Image BF16 任务已取消")

        opts = req.options or {}
        preset_name = opts.get("preset")
        prompt_text = (req.prompt or "").strip()
        if not prompt_text and isinstance(preset_name, str) and preset_name.strip():
            key = preset_name.strip()
            if key not in self.presets:
                raise ValueError(f"未知的 Ming-Image 模板: {key}")
            prompt_text = self.presets[key]

        num_layers = opts.get("num_layers", 6)
        if isinstance(num_layers, bool) or not isinstance(num_layers, int) or num_layers < 2 or num_layers > 12:
            raise ValueError(f"options.num_layers 必须为 2..12 的整数，当前值: {num_layers!r}")
        if not prompt_text:
            prompt_text = f"Decompose this image into {num_layers} layers."

        resolution = opts.get("resolution", 1024)
        if resolution not in (512, 1024):
            raise ValueError(f"options.resolution 仅支持 512 或 1024，当前值: {resolution!r}")
        seed = opts.get("seed", 42)
        if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
            raise ValueError(f"options.seed 必须为非负整数，当前值: {seed!r}")
        steps = opts.get("steps")
        cfg = opts.get("cfg")

        if on_phase:
            on_phase("stage1")
        self._ensure_loaded()
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("Ming-Image BF16 任务已取消")

        import torch  # noqa: E402

        infer = self._infer_mod
        eff_res = infer.resolve_task_resolution("layer-decompose", resolution)
        eff_layers = infer.parse_num_layers(prompt_text) if (req.prompt or preset_name) else num_layers
        sampling = self._profile.resolve_sampling_parameters(steps=steps, cfg=cfg)
        torch_dtype = infer._dtype(self.dtype_name)

        t0 = time.perf_counter()
        with tempfile.TemporaryDirectory(prefix="ming-bf16-", dir=req.work_dir) as tmp:
            in_path = Path(tmp) / "input.png"
            in_path.write_bytes(req.image_bytes)
            if on_phase:
                on_phase("stage2")
            with torch.inference_mode():
                images = infer.run_generation(
                    self._model,
                    self._processor,
                    self._profile,
                    task="layer-decompose",
                    prompt=prompt_text,
                    input_image=in_path,
                    resolution=eff_res,
                    sampling=sampling,
                    seed=seed,
                    num_layers=eff_layers,
                    dtype=torch_dtype,
                )
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

        if on_phase:
            on_phase("packaging")
        names = parse_layer_plan_names(prompt_text)
        import io  # noqa: PLC0415
        from PIL import Image  # noqa: PLC0415
        with Image.open(io.BytesIO(req.image_bytes)) as src_im:
            canvas, layers = normalize_rgba_layers_for_canvas(
                images[1:],
                req.orig_width,
                req.orig_height,
                names=names,
                is_front_to_back=True,
                source_img=src_im,
                mask_only=opts.get("mask_only") is True,
                preserve_source_pixels=opts.get("preserve_source_pixels") is True,
                preserve_source_alpha=opts.get("preserve_source_alpha") is True,
            )
        elapsed = round(time.perf_counter() - t0, 3)
        payload = {"format": "layers", "canvas": canvas, "layers": layers}
        meta = {
            "engine": self.engine_id,
            "mode": "bf16_resident",
            "resolution": eff_res,
            "layerCount": len(layers),
            "elapsedSec": elapsed,
            "seed": seed,
        }
        return EngineResult(payload=payload, metadata=meta)
