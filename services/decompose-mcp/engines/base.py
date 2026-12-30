"""拆图引擎核心契约与图像归一化工具。

为何把宽高比校准、层序翻转与透明杂边清理下沉至此：
1. live2d-agent 的 assertCompatibleCanvasScale 会拒绝宽高比偏差 >3% 的返回结果，而扩散模型
   按 16/32 倍数取整桶尺寸常产生 >3% 偏移，必须在输出端做预乘 Alpha 精确等比校准；
2. Ming-Image 返回 [参考合图, Layer 1(前景)..Layer N(背景)]，PSD/PsdDocStore 要求底到顶顺序，
   统一在此处剥离参考合图并反转层序，避免调用方把背景盖在角色上方。
"""

from __future__ import annotations

import base64
import binascii
import io
import re
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Literal

import numpy as np
from PIL import Image

EngineCategory = Literal["macro_layered", "anatomy_slots", "segment_cutout"]
PhaseCallback = Callable[[str], None]

LAYER_LINE_RE = re.compile(r"^\s*Layer\s+(\d+)\s*:\s*([^.\n]+)", re.IGNORECASE)
ALPHA_CLEAN_THRESHOLD = 8
ASPECT_TOLERANCE_RATIO = 0.005


@dataclass(frozen=True)
class EngineCapabilities:
    """对外声明单个拆图引擎的分类、可用性与参数能力，供前端动态渲染表单。"""

    id: str
    name: str
    category: EngineCategory
    description: str
    available: bool
    error: str | None = None
    supports_async: bool = True
    supports_prompt: bool = False
    supports_layer_plan: bool = False
    supports_bbox: bool = False
    resolutions: list[int] = field(default_factory=list)
    default_resolution: int | None = None
    max_layers: int | None = None
    presets: list[str] = field(default_factory=list)
    options_schema: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        """序列化为 camelCase JSON 契约，直接匹配 live2d-agent TypeScript 类型定义。"""
        return {
            "id": self.id,
            "name": self.name,
            "category": self.category,
            "description": self.description,
            "available": self.available,
            "error": self.error,
            "supportsAsync": self.supports_async,
            "supportsPrompt": self.supports_prompt,
            "supportsLayerPlan": self.supports_layer_plan,
            "supportsBbox": self.supports_bbox,
            "resolutions": list(self.resolutions),
            "defaultResolution": self.default_resolution,
            "maxLayers": self.max_layers,
            "presets": list(self.presets),
            "optionsSchema": dict(self.options_schema),
        }


@dataclass(frozen=True)
class EngineRequest:
    """引擎无关的单次拆图请求对象，携带已校验的输入图像字节与原画尺寸。"""

    image_bytes: bytes
    orig_width: int
    orig_height: int
    prompt: str | None = None
    options: dict[str, Any] = field(default_factory=dict)
    work_dir: Path | None = None


@dataclass(frozen=True)
class EngineResult:
    """标准引擎输出，直接对应 live2d-agent MCP 载荷格式（layers 或 psd）。"""

    payload: dict[str, Any]
    metadata: dict[str, Any] = field(default_factory=dict)


class DecomposeEngine(ABC):
    """第三方拆图模型统一适配器基类（Strategy Port）。"""

    engine_id: str
    category: EngineCategory

    @abstractmethod
    def capabilities(self) -> EngineCapabilities:
        """返回该引擎当前运行环境下的能力声明与可用性诊断。"""

    @abstractmethod
    def run(
        self,
        req: EngineRequest,
        on_phase: PhaseCallback | None = None,
        cancel_event: Any | None = None,
    ) -> EngineResult:
        """同步执行单次拆图推理（由 JobManager 在单卡互斥工作线程中调用）。"""


def decode_strict_image_b64(raw: Any) -> tuple[bytes, int, int]:
    """严格解码 Base64 图像并校验 PIL 可读性，返回 (bytes, width, height)。"""
    if not isinstance(raw, str):
        raise ValueError("imageBase64 必须为 Base64 字符串")
    trimmed = raw.strip()
    if not trimmed:
        raise ValueError("imageBase64 不能为空")
    clean = trimmed.split(",", 1)[1].strip() if "," in trimmed else trimmed
    try:
        img_bytes = base64.b64decode(clean, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"imageBase64 解码失败: {exc}") from exc
    if not img_bytes:
        raise ValueError("imageBase64 解码结果为空字节")
    try:
        with Image.open(io.BytesIO(img_bytes)) as img:
            w, h = img.size
            if w < 16 or h < 16:
                raise ValueError(f"输入图像尺寸过小（至少 16x16），当前: {w}x{h}")
            return img_bytes, int(w), int(h)
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"输入图像格式无法解码: {exc}") from exc


def parse_layer_plan_names(prompt: str | None) -> dict[int, str]:
    """从 Ming-Image 声明式 Layer Plan 文本中提取各编号图层语义名。"""
    if not prompt:
        return {}
    names: dict[int, str] = {}
    for line in prompt.splitlines():
        match = LAYER_LINE_RE.match(line)
        if not match:
            continue
        idx = int(match.group(1))
        label = match.group(2).strip()
        if label:
            names[idx] = label
    return names


def load_presets_from_dir(presets_dir: Path) -> dict[str, str]:
    """读取 presets/ 下的全部 .txt 模板文件，键为无扩展名模板 ID。"""
    out: dict[str, str] = {}
    if not presets_dir.is_dir():
        return out
    for p in sorted(presets_dir.glob("*.txt")):
        out[p.stem] = p.read_text(encoding="utf-8")
    return out


def _resize_rgba_premultiplied(img: Image.Image, target_w: int, target_h: int) -> Image.Image:
    """预乘 Alpha 双线性/LANCZOS 重采样，避免透明边缘在缩放时混入黑色脏边。"""
    rgba = np.asarray(img.convert("RGBA"), dtype=np.float32)
    alpha = rgba[..., 3:4] / 255.0
    premul = np.empty_like(rgba)
    premul[..., :3] = rgba[..., :3] * alpha
    premul[..., 3:4] = rgba[..., 3:4]
    premul_u8 = np.clip(np.round(premul), 0, 255).astype(np.uint8)
    resized = np.asarray(
        Image.fromarray(premul_u8, mode="RGBA").resize((target_w, target_h), Image.Resampling.LANCZOS),
        dtype=np.float32,
    )
    ra = resized[..., 3:4]
    safe_a = np.where(ra > 0.5, ra, 1.0)
    out = np.zeros_like(resized)
    out[..., :3] = np.where(ra > 0.5, resized[..., :3] * (255.0 / safe_a), 0.0)
    out[..., 3:4] = ra
    return Image.fromarray(np.clip(np.round(out), 0, 255).astype(np.uint8), mode="RGBA")


def _compute_aspect_aligned_size(cur_w: int, cur_h: int, orig_w: int, orig_h: int) -> tuple[int, int]:
    """若模型桶尺寸与原画宽高比偏差 >0.5%，计算保持长边接近输出分辨率的精确等比尺寸。"""
    cur_ratio = cur_w / float(cur_h)
    orig_ratio = orig_w / float(orig_h)
    rel_diff = abs(cur_ratio - orig_ratio) / max(cur_ratio, orig_ratio)
    if rel_diff <= ASPECT_TOLERANCE_RATIO:
        return cur_w, cur_h
    if orig_w >= orig_h:
        aligned_w = cur_w
        aligned_h = max(16, int(round(aligned_w * orig_h / float(orig_w))))
    else:
        aligned_h = cur_h
        aligned_w = max(16, int(round(aligned_h * orig_w / float(orig_h))))
    return aligned_w, aligned_h


def _encode_png_b64(img: Image.Image) -> str:
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return base64.b64encode(buf.getvalue()).decode("ascii")


def normalize_rgba_layers_for_canvas(
    layer_imgs: list[Image.Image],
    orig_w: int,
    orig_h: int,
    names: dict[int, str] | None = None,
    is_front_to_back: bool = True,
    source_img: Image.Image | None = None,
    mask_only: bool = False,
    preserve_source_pixels: bool = False,
    preserve_source_alpha: bool = False,
) -> tuple[dict[str, int], list[dict[str, Any]]]:
    """将模型输出的多张 RGBA 图层校准为严格等比、底到顶顺序、紧致包围盒的 layers 契约。"""
    if not layer_imgs:
        raise RuntimeError("拆图引擎未返回任何有效图层")
    if orig_w <= 0 or orig_h <= 0:
        raise ValueError(f"原图尺寸非法: {orig_w}x{orig_h}")
    if mask_only and preserve_source_pixels:
        raise ValueError("mask_only 与 preserve_source_pixels 互斥")

    ref_w, ref_h = layer_imgs[0].size
    canvas_w, canvas_h = _compute_aspect_aligned_size(ref_w, ref_h, orig_w, orig_h)

    indexed = list(enumerate(layer_imgs, start=1))
    # Ming-Image 返回 Layer 1 为最前景、Layer N 为最底层背景；PsdDocStore 需要从底到顶追加。
    if is_front_to_back:
        indexed.reverse()

    aligned_arrays: list[np.ndarray] = []
    meta_list: list[int] = []
    for layer_no, raw_img in indexed:
        rgba_img = raw_img.convert("RGBA")
        if rgba_img.size != (canvas_w, canvas_h):
            rgba_img = _resize_rgba_premultiplied(rgba_img, canvas_w, canvas_h)
        arr = np.asarray(rgba_img, dtype=np.uint8).copy()
        arr[..., 3][arr[..., 3] < ALPHA_CLEAN_THRESHOLD] = 0
        aligned_arrays.append(arr)
        meta_list.append(layer_no)

    # 可选在输出端直接执行原图像素回填/仅遮罩/原 Alpha 保护（供直连 MCP 客户端使用）。
    if source_img is not None and (mask_only or preserve_source_pixels or preserve_source_alpha):
        src_conv = source_img.convert("RGBA")
        src_rgba = src_conv if src_conv.size == (canvas_w, canvas_h) else _resize_rgba_premultiplied(src_conv, canvas_w, canvas_h)
        src_arr = np.asarray(src_rgba, dtype=np.float32)
        src_a = src_arr[..., 3] / 255.0
        n_layers = len(aligned_arrays)
        trans_above = np.ones((canvas_h, canvas_w), dtype=np.float32)
        for k in range(n_layers - 1, -1, -1):
            cur = aligned_arrays[k].astype(np.float32)
            ak = cur[..., 3] / 255.0
            if mask_only:
                out_a = ak * trans_above
                if preserve_source_alpha:
                    out_a = np.where(src_arr[..., 3] == 0, 0.0, np.minimum(out_a, src_a))
                cur[..., :3] = src_arr[..., :3]
                cur[..., 3] = np.clip(np.round(out_a * 255.0), 0, 255)
            else:
                if preserve_source_pixels:
                    w = np.clip((trans_above - 0.15) / 0.70, 0.0, 1.0)[..., None]
                    cur[..., :3] = np.round(cur[..., :3] * (1.0 - w) + src_arr[..., :3] * w)
                if preserve_source_alpha:
                    cur[..., 3] = np.where(src_arr[..., 3] == 0, 0.0, cur[..., 3])
            aligned_arrays[k] = np.clip(cur, 0, 255).astype(np.uint8)
            trans_above *= 1.0 - ak

    used_names: set[str] = set()
    out_layers: list[dict[str, Any]] = []
    name_map = names or {}

    for layer_no, arr in zip(meta_list, aligned_arrays):
        # 清理低 Alpha 压缩噪声并将全透明像素 RGB 归零，杜绝直通合成暗边。
        nz_mask = arr[..., 3] > 0
        if not np.any(nz_mask):
            continue
        arr[~nz_mask, :3] = 0

        ys, xs = np.nonzero(nz_mask)
        x0, x1 = int(xs.min()), int(xs.max()) + 1
        y0, y1 = int(ys.min()), int(ys.max()) + 1
        tight = np.ascontiguousarray(arr[y0:y1, x0:x1])
        tight_img = Image.fromarray(tight, mode="RGBA")

        base_name = name_map.get(layer_no, f"layer_{layer_no:02d}").strip() or f"layer_{layer_no:02d}"
        final_name = base_name
        suffix = 2
        while final_name in used_names:
            final_name = f"{base_name}_{suffix}"
            suffix += 1
        used_names.add(final_name)

        out_layers.append(
            {
                "name": final_name,
                "left": x0,
                "top": y0,
                "pngBase64": _encode_png_b64(tight_img),
                "hidden": False,
                "tags": [f"layer_{layer_no:02d}"],
            }
        )

    if not out_layers:
        raise RuntimeError("所有输出图层在清理透明杂边后均为空")

    return {"width": int(canvas_w), "height": int(canvas_h)}, out_layers
