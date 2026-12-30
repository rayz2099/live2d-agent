"""Ming-Image-0.2-Design-Layer 24GB 低显存子进程引擎适配器（category=macro_layered）。

为何以独立子进程执行 run_layer.sh 并维护 embeds LRU 缓存：
1. 24GB RTX 4090 上 MLLM(NF4 ~14GB) 与 DiT(INT8 ~6.5GB) 分两阶段执行，子进程退出即 100% 回收显存；
2. 同一张图与 Layer Plan 改 Seed/Steps 重跑时复用 Stage 1 .pt embeds，可跳过约 14GB NF4 加载。
"""

from __future__ import annotations

import hashlib
import json
import os
import signal
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

from PIL import Image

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
MAX_EMBED_CACHE = 8


def _terminate_proc_group(proc: subprocess.Popen[str]) -> None:
    """取消或异常时向整个子进程组发 SIGTERM/SIGKILL，避免孤儿 Python 占用 GPU。"""
    if proc.poll() is not None:
        return
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    for _ in range(20):
        if proc.poll() is not None:
            return
        time.sleep(0.1)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        return


def _extract_outputs_json(lines: list[str]) -> list[str]:
    """从 infer_low_vram.py 混合日志的末尾提取 outputs JSON 数组。"""
    joined = "\n".join(lines)
    idx = joined.rfind('{"outputs"')
    if idx < 0:
        idx = joined.rfind("{\n  \"outputs\"")
    if idx < 0:
        idx = joined.rfind("{")
    if idx < 0:
        raise RuntimeError("Ming-Image 子进程未输出合法的 outputs JSON")
    snippet = joined[idx:]
    try:
        parsed = json.loads(snippet)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"解析 Ming-Image outputs JSON 失败: {exc}\n{snippet[:300]}") from exc
    outputs = parsed.get("outputs")
    if not isinstance(outputs, list) or len(outputs) < 2:
        raise RuntimeError(f"Ming-Image outputs 数量异常（至少含参考帧+1层）: {parsed!r}")
    return [str(p) for p in outputs]


class MingLowVramEngine(DecomposeEngine):
    """封装单卡 24GB 级 Ming-Image-0.2-Design-Layer 两阶段低显存拆层。"""

    engine_id = "ming-image"
    category = "macro_layered"

    def __init__(self, run_script: str, model_dir: str, cache_dir: Path | None = None) -> None:
        # 空字符串不能直接传给 Path()，否则 Path("").is_dir() 会误判当前工作目录存在。
        self.run_script = Path(run_script).expanduser() if run_script.strip() else None
        self.model_dir = Path(model_dir).expanduser() if model_dir.strip() else None
        self.cache_dir = cache_dir
        self.presets = load_presets_from_dir(PRESETS_DIR)

    def _availability(self) -> tuple[bool, str | None]:
        if self.run_script is None:
            return False, "未配置 MING_RUN_SCRIPT 环境变量"
        if not self.run_script.is_file():
            return False, f"MING_RUN_SCRIPT 不存在: {self.run_script}"
        if self.model_dir is None:
            return False, "未配置 MING_MODEL_DIR 环境变量"
        if not self.model_dir.is_dir():
            return False, f"MING_MODEL_DIR 不存在: {self.model_dir}"
        return True, None

    def capabilities(self) -> EngineCapabilities:
        ok, err = self._availability()
        return EngineCapabilities(
            id=self.engine_id,
            name="Ming-Image 0.2 (低显存 24GB)",
            category=self.category,
            description="自然语言 Layer Plan + 0-999 BBox 宏观拆层（适合剥离背景/头纱/特效/道具/主体大件）。",
            available=ok,
            error=err,
            supports_async=True,
            supports_prompt=True,
            supports_layer_plan=True,
            supports_bbox=True,
            resolutions=[512, 1024],
            default_resolution=512,
            max_layers=12,
            presets=sorted(self.presets.keys()),
            options_schema={
                "resolution": {"type": "integer", "enum": [512, 1024], "default": 512},
                "num_layers": {"type": "integer", "min": 2, "max": 12, "default": 6},
                "dit_quant": {"type": "string", "enum": ["int8", "none"], "default": "int8"},
                "steps": {"type": "integer", "min": 1, "max": 40, "default": 12},
                "cfg": {"type": "number", "min": 0.5, "max": 10.0, "default": 2.0},
                "seed": {"type": "integer", "min": 0, "default": 42},
                "preset": {"type": "string", "enum": sorted(self.presets.keys())},
                "reuse_embeds": {"type": "boolean", "default": True},
            },
        )

    def _prune_embed_cache(self, cache_root: Path) -> None:
        if not cache_root.is_dir():
            return
        files = sorted(cache_root.glob("*.pt"), key=lambda p: p.stat().st_mtime, reverse=True)
        for stale in files[MAX_EMBED_CACHE:]:
            stale.unlink(missing_ok=True)

    def run(
        self,
        req: EngineRequest,
        on_phase: PhaseCallback | None = None,
        cancel_event: Any | None = None,
    ) -> EngineResult:
        ok, err = self._availability()
        if not ok:
            raise RuntimeError(err or "Ming-Image 低显存引擎不可用")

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

        resolution = opts.get("resolution", 512)
        if resolution not in (512, 1024):
            raise ValueError(f"options.resolution 仅支持 512 或 1024，当前值: {resolution!r}")

        raw_quant = opts.get("dit_quant")
        if raw_quant is None:
            # 1024 分辨率或 >=7 层在 24GB 4090 上必须启用 INT8 量化防止 Stage 2 显存溢出。
            dit_quant = "int8" if (resolution >= 1024 or num_layers >= 7) else "int8"
        elif raw_quant in ("int8", "none"):
            dit_quant = raw_quant
        else:
            raise ValueError(f"options.dit_quant 仅支持 int8 或 none，当前值: {raw_quant!r}")

        seed = opts.get("seed", 42)
        if isinstance(seed, bool) or not isinstance(seed, int) or seed < 0:
            raise ValueError(f"options.seed 必须为非负整数，当前值: {seed!r}")
        reuse_embeds = opts.get("reuse_embeds", True)
        if not isinstance(reuse_embeds, bool):
            raise ValueError("options.reuse_embeds 必须为布尔值")

        t0 = time.perf_counter()
        parent_dir = req.work_dir if req.work_dir else None
        if parent_dir:
            parent_dir.mkdir(parents=True, exist_ok=True)
        cache_root = self.cache_dir or (parent_dir / "embeds_cache" if parent_dir else None)

        embed_path: Path | None = None
        if reuse_embeds and cache_root is not None:
            cache_root.mkdir(parents=True, exist_ok=True)
            digest = hashlib.sha256(
                req.image_bytes + b"\0" + prompt_text.encode("utf-8") + b"\0" + str(resolution).encode("utf-8")
            ).hexdigest()[:24]
            embed_path = cache_root / f"{digest}.pt"

        with tempfile.TemporaryDirectory(prefix="ming-", dir=parent_dir) as tmp:
            tmp_dir = Path(tmp)
            in_path = tmp_dir / "input.png"
            prompt_path = tmp_dir / "prompt.txt"
            out_dir = tmp_dir / "out"
            in_path.write_bytes(req.image_bytes)
            prompt_path.write_text(prompt_text, encoding="utf-8")

            cmd = [
                "bash",
                str(self.run_script),
                "--input-image",
                str(in_path),
                "--prompt",
                str(prompt_path),
                "--resolution",
                str(resolution),
                "--dit-quant",
                dit_quant,
                "--seed",
                str(seed),
                "--output-dir",
                str(out_dir),
            ]
            steps = opts.get("steps")
            if steps is not None:
                if isinstance(steps, bool) or not isinstance(steps, int) or steps < 1 or steps > 40:
                    raise ValueError(f"options.steps 必须为 1..40 的整数，当前值: {steps!r}")
                cmd.extend(["--steps", str(steps)])
            cfg = opts.get("cfg")
            if cfg is not None:
                if isinstance(cfg, bool) or not isinstance(cfg, (int, float)) or cfg <= 0:
                    raise ValueError(f"options.cfg 必须为正数，当前值: {cfg!r}")
                cmd.extend(["--cfg", str(cfg)])
            if embed_path is not None:
                if embed_path.is_file():
                    cmd.extend(["--load-embeds", str(embed_path)])
                else:
                    cmd.extend(["--save-embeds", str(embed_path)])

            lines: list[str] = []
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                start_new_session=True,
            )
            try:
                assert proc.stdout is not None
                for raw_line in proc.stdout:
                    if cancel_event is not None and cancel_event.is_set():
                        _terminate_proc_group(proc)
                        raise InterruptedError("Ming-Image 任务已取消")
                    line = raw_line.rstrip("\r\n")
                    if not line:
                        continue
                    lines.append(line)
                    if len(lines) > 120:
                        lines.pop(0)
                    if on_phase:
                        if "[Stage 1]" in line:
                            on_phase("stage1")
                        elif "[Stage 2]" in line:
                            on_phase("stage2")
                rc = proc.wait()
            except Exception:
                _terminate_proc_group(proc)
                raise

            if cancel_event is not None and cancel_event.is_set():
                raise InterruptedError("Ming-Image 任务已取消")
            if rc != 0:
                diag = "\n".join(lines[-15:])
                raise RuntimeError(f"Ming-Image 子进程退出码 {rc}:\n{diag}")

            if embed_path is not None and cache_root is not None and embed_path.is_file():
                embed_path.touch()
                self._prune_embed_cache(cache_root)

            if on_phase:
                on_phase("packaging")
            output_paths = _extract_outputs_json(lines)
            layer_imgs: list[Image.Image] = []
            try:
                for p in output_paths[1:]:
                    with Image.open(p) as im:
                        layer_imgs.append(im.convert("RGBA").copy())
                names = parse_layer_plan_names(prompt_text)
                with Image.open(in_path) as src_im:
                    canvas, layers = normalize_rgba_layers_for_canvas(
                        layer_imgs,
                        req.orig_width,
                        req.orig_height,
                        names=names,
                        is_front_to_back=True,
                        source_img=src_im,
                        mask_only=opts.get("mask_only") is True,
                        preserve_source_pixels=opts.get("preserve_source_pixels") is True,
                        preserve_source_alpha=opts.get("preserve_source_alpha") is True,
                    )
            finally:
                for im in layer_imgs:
                    im.close()

            elapsed = round(time.perf_counter() - t0, 3)
            payload = {"format": "layers", "canvas": canvas, "layers": layers}
            meta = {
                "engine": self.engine_id,
                "mode": "low_vram",
                "resolution": resolution,
                "ditQuant": dit_quant,
                "layerCount": len(layers),
                "elapsedSec": elapsed,
                "seed": seed,
            }
            return EngineResult(payload=payload, metadata=meta)
