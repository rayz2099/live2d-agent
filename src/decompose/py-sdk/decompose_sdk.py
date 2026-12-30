"""Python CV 拆图脚本 SDK：与 TS script-sdk.ts 输出同构的 out/result.json 与预览图。"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union

import cv2
import numpy as np
from PIL import Image


_TILE_ROWS = 512
_F32_ZERO = np.float32(0.0)
_F32_ONE = np.float32(1.0)
_F32_INV255 = np.float32(1.0 / 255.0)
_F32_255 = np.float32(255.0)
_F32_EPS = np.float32(1e-6)


def _smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    e0 = np.float32(edge0)
    e1 = np.float32(edge1)
    if e1 <= e0:
        return (x >= e1).astype(np.float32)
    t = np.clip((x - e0) / (e1 - e0), _F32_ZERO, _F32_ONE)
    return t * t * (np.float32(3.0) - np.float32(2.0) * t)


def _blend_roi_inplace(
    acc_rgb: np.ndarray,
    acc_a: np.ndarray,
    layer: np.ndarray,
    left: int,
    top: int,
) -> None:
    """仅在图层与画布交集 ROI 上按行条带原地叠加，避免 4K 画布下扩图与 float64 临时数组爆内存。"""
    ch, cw = acc_a.shape[:2]
    lh, lw = layer.shape[:2]
    ox, oy = int(round(left)), int(round(top))
    sx0, sy0 = max(0, -ox), max(0, -oy)
    sx1, sy1 = min(lw, cw - ox), min(lh, ch - oy)
    if sx1 <= sx0 or sy1 <= sy0:
        return
    dx0, dx1 = ox + sx0, ox + sx1
    dy0 = oy + sy0
    roi_h = sy1 - sy0
    for r0 in range(0, roi_h, _TILE_ROWS):
        r1 = min(roi_h, r0 + _TILE_ROWS)
        tf = layer[sy0 + r0 : sy0 + r1, sx0:sx1].astype(np.float32)
        sa = tf[:, :, 3:4] * _F32_INV255
        inv_sa = _F32_ONE - sa
        dr = acc_rgb[dy0 + r0 : dy0 + r1, dx0:dx1]
        da = acc_a[dy0 + r0 : dy0 + r1, dx0:dx1]
        factor = da * inv_sa
        out_a = sa + factor
        safe_a = np.maximum(out_a, _F32_EPS)
        blended = (tf[:, :, :3] * sa + dr * factor) / safe_a
        dr[:] = np.where(out_a > _F32_EPS, blended, _F32_ZERO)
        da[:] = out_a


def tight_crop(
    rgba: np.ndarray,
    min_alpha: int = 1,
) -> Optional[Tuple[np.ndarray, int, int]]:
    """按 alpha >= min_alpha 裁切紧致包围盒，空图返回 None。"""
    ys, xs = np.where(rgba[:, :, 3] >= min_alpha)
    if len(xs) == 0:
        return None
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    return rgba[y0:y1, x0:x1].copy(), x0, y0


def expand_to_canvas(
    rgba: np.ndarray,
    left: int,
    top: int,
    cw: int,
    ch: int,
) -> np.ndarray:
    """将局部图层按像素偏移展开到全画布 RGBA 数组。"""
    out = np.zeros((ch, cw, 4), dtype=np.uint8)
    lh, lw = rgba.shape[:2]
    ox, oy = int(round(left)), int(round(top))
    sx0, sy0 = max(0, -ox), max(0, -oy)
    sx1, sy1 = min(lw, cw - ox), min(lh, ch - oy)
    if sx1 > sx0 and sy1 > sy0:
        out[oy + sy0 : oy + sy1, ox + sx0 : ox + sx1] = rgba[sy0:sy1, sx0:sx1]
    return out


def composite_source_over(top: np.ndarray, bottom: np.ndarray) -> np.ndarray:
    """直通 Alpha 的 Porter-Duff Source-Over 合成（按行条带计算，限制峰值内存并保持 float32 精度）。"""
    h = top.shape[0]
    out = np.zeros_like(top, dtype=np.uint8)
    for r0 in range(0, h, _TILE_ROWS):
        r1 = min(h, r0 + _TILE_ROWS)
        tf = top[r0:r1].astype(np.float32)
        bf = bottom[r0:r1].astype(np.float32)
        sa = tf[:, :, 3:4] * _F32_INV255
        da = bf[:, :, 3:4] * _F32_INV255
        factor = da * (_F32_ONE - sa)
        out_a = sa + factor
        safe_a = np.maximum(out_a, _F32_EPS)
        out_rgb = (tf[:, :, :3] * sa + bf[:, :, :3] * factor) / safe_a
        strip = out[r0:r1]
        mask = out_a[:, :, 0] > _F32_EPS
        strip[:, :, :3][mask] = np.clip(np.round(out_rgb[mask]), _F32_ZERO, _F32_255).astype(np.uint8)
        strip[:, :, 3:4] = np.clip(np.round(out_a * _F32_255), _F32_ZERO, _F32_255).astype(np.uint8)
    return out


@dataclass
class GroupMeta:
    lyid: int
    name: str
    path: List[str]
    parent_group_lyid: Optional[int]
    hidden: bool


@dataclass
class LayerMeta:
    lyid: int
    name: str
    left: int
    top: int
    width: int
    height: int
    opacity: float
    hidden: bool
    blend_mode: str
    clipping: bool
    file: str
    group_path: Optional[List[str]] = None
    parent_group_lyid: Optional[int] = None
    variant_role: Optional[str] = None
    tags: Optional[List[str]] = None


class DecomposeContext:
    """沙箱内 Python CV 上下文：所有改动暂存在 out/ 目录，仅显式 commit 后原子提交单条修订。"""

    def __init__(self, work_dir: Path) -> None:
        self.work_dir = work_dir
        self.out_dir = work_dir / "out"
        self.out_dir.mkdir(parents=True, exist_ok=True)
        raw = json.loads((work_dir / "manifest.json").read_text(encoding="utf-8"))
        self.rev_id: str = raw["revId"]
        self.canvas: Dict[str, int] = raw["canvas"]
        self._original_file: str = raw["originalFile"]
        self.layers: List[LayerMeta] = [
            LayerMeta(
                lyid=int(it["lyid"]),
                name=str(it["name"]),
                left=int(it["left"]),
                top=int(it["top"]),
                width=int(it["width"]),
                height=int(it["height"]),
                opacity=float(it.get("opacity", 1.0)),
                hidden=bool(it.get("hidden", False)),
                blend_mode=str(it.get("blendMode", "normal")),
                clipping=bool(it.get("clipping", False)),
                file=str(it["file"]),
                group_path=list(it["groupPath"]) if it.get("groupPath") is not None else [],
                parent_group_lyid=int(it["parentGroupLyid"]) if it.get("parentGroupLyid") is not None else None,
                variant_role=it.get("variantRole"),
                tags=it.get("tags"),
            )
            for it in raw["layers"]
        ]
        self.groups: List[GroupMeta] = [
            GroupMeta(
                lyid=int(g["lyid"]),
                name=str(g["name"]),
                path=list(g.get("path") or [g["name"]]),
                parent_group_lyid=int(g["parentGroupLyid"]) if g.get("parentGroupLyid") is not None else None,
                hidden=bool(g.get("hidden", False)),
            )
            for g in raw.get("groups", [])
        ]
        self._by_id = {m.lyid: m for m in self.layers}
        self._by_name = {m.name: m for m in self.layers}
        self._actions: List[Dict[str, Any]] = []
        self._previews: List[Dict[str, Any]] = []
        self._committed = False
        self._summary: Optional[str] = None
        self._file_seq = 0
        self._preview_seq = 0

    @classmethod
    def from_env(cls) -> "DecomposeContext":
        wd = os.environ.get("LIVE2D_WORK_DIR") or os.getcwd()
        return cls(Path(wd))

    def _find(self, ref: Union[int, str]) -> LayerMeta:
        hit = self._by_id.get(ref) if isinstance(ref, int) else self._by_name.get(ref)
        if hit is None:
            raise KeyError(f"未找到图层: {ref}")
        return hit

    def _to_rgba_array(self, img: Union[np.ndarray, Image.Image]) -> np.ndarray:
        if isinstance(img, Image.Image):
            arr = np.array(img.convert("RGBA"), dtype=np.uint8)
        else:
            arr = np.asarray(img, dtype=np.uint8)
            if arr.ndim != 3 or arr.shape[2] != 4:
                raise ValueError(f"期望 RGBA (H,W,4) 数组，收到 shape={arr.shape}")
        return arr

    def _save_png(self, arr: np.ndarray, prefix: str) -> str:
        self._file_seq += 1
        fname = f"{prefix}-{self._file_seq}.png"
        Image.fromarray(arr, mode="RGBA").save(self.out_dir / fname, format="PNG")
        return fname

    def load_original(self) -> np.ndarray:
        return np.array(Image.open(self.work_dir / self._original_file).convert("RGBA"), dtype=np.uint8)

    def load_layer(self, ref: Union[int, str]) -> Tuple[LayerMeta, np.ndarray]:
        meta = self._find(ref)
        arr = np.array(Image.open(self.work_dir / meta.file).convert("RGBA"), dtype=np.uint8)
        return meta, arr

    def load_layer_full(self, ref: Union[int, str]) -> Tuple[LayerMeta, np.ndarray]:
        meta, arr = self.load_layer(ref)
        return meta, expand_to_canvas(arr, meta.left, meta.top, self.canvas["width"], self.canvas["height"])

    def composite(self, lyids: Optional[Sequence[int]] = None) -> np.ndarray:
        """直通 Alpha 底到顶 ROI 分块原地合成（避免逐层扩至全画布引发 OOM，同时保持 float32 累加精度）。"""
        cw, ch = self.canvas["width"], self.canvas["height"]
        allow = set(lyids) if lyids is not None else None
        acc_rgb = np.zeros((ch, cw, 3), dtype=np.float32)
        acc_a = np.zeros((ch, cw, 1), dtype=np.float32)
        for m in self.layers:
            if (m.lyid not in allow) if allow is not None else m.hidden:
                continue
            _, arr = self.load_layer(m.lyid)
            _blend_roi_inplace(acc_rgb, acc_a, arr, m.left, m.top)
            del arr
        out = np.zeros((ch, cw, 4), dtype=np.uint8)
        for r0 in range(0, ch, _TILE_ROWS):
            r1 = min(ch, r0 + _TILE_ROWS)
            out[r0:r1, :, :3] = np.clip(np.round(acc_rgb[r0:r1]), _F32_ZERO, _F32_255).astype(np.uint8)
            out[r0:r1, :, 3:4] = np.clip(np.round(acc_a[r0:r1] * _F32_255), _F32_ZERO, _F32_255).astype(np.uint8)
        return out

    def diff_matte(
        self,
        orig: np.ndarray,
        underlay: np.ndarray,
        support_mask: Optional[np.ndarray] = None,
        low: float = 6.0,
        high: float = 26.0,
    ) -> np.ndarray:
        """基于干净底图与原画色差的轻量分块软抠图（不含连通域去噪/膨胀/bleed）。"""
        h = orig.shape[0]
        out = np.zeros_like(orig, dtype=np.uint8)
        w_rms = np.float32(0.65)
        w_max = np.float32(0.35)
        inv3 = np.float32(1.0 / 3.0)
        eps_a = np.float32(0.01)
        min_denom = np.float32(0.35)
        full_a = np.float32(0.99)
        for r0 in range(0, h, _TILE_ROWS):
            r1 = min(h, r0 + _TILE_ROWS)
            od = orig[r0:r1].astype(np.float32)
            ud = underlay[r0:r1].astype(np.float32)
            diff = np.abs(od[:, :, :3] - ud[:, :, :3])
            rms = np.sqrt(np.sum(diff * diff, axis=2) * inv3)
            max_c = np.max(diff, axis=2)
            delta = w_rms * rms + w_max * max_c
            a_norm = _smoothstep(low, high, delta)
            valid = ud[:, :, 3] >= 128
            if support_mask is not None:
                valid = valid & (support_mask[r0:r1] > 0)
            a_norm = np.where(valid, a_norm, _F32_ZERO)
            active = a_norm > eps_a
            denom = np.maximum(a_norm, min_denom)[:, :, None]
            unmixed = ud[:, :, :3] + (od[:, :, :3] - ud[:, :, :3]) / denom
            rgb = np.where(a_norm[:, :, None] >= full_a, od[:, :, :3], unmixed)
            strip = out[r0:r1]
            strip[:, :, :3][active] = np.clip(np.round(rgb[active]), _F32_ZERO, _F32_255).astype(np.uint8)
            strip[:, :, 3][active] = np.clip(np.round(a_norm[active] * _F32_255), _F32_ZERO, _F32_255).astype(np.uint8)
        return out

    def replace_layer(
        self,
        ref: Union[int, str],
        img: Union[np.ndarray, Image.Image],
        left: Optional[int] = None,
        top: Optional[int] = None,
        trim: bool = False,
    ) -> None:
        meta = self._find(ref)
        arr = self._to_rgba_array(img)
        ox = meta.left if left is None else int(round(left))
        oy = meta.top if top is None else int(round(top))
        if trim:
            cropped = tight_crop(arr)
            if cropped is None:
                raise ValueError(f"replace_layer({meta.lyid}) 裁切后为空图层")
            is_full = arr.shape[1] == self.canvas["width"] and arr.shape[0] == self.canvas["height"]
            base_x = (0 if is_full else meta.left) if left is None else int(round(left))
            base_y = (0 if is_full else meta.top) if top is None else int(round(top))
            arr, dx, dy = cropped
            ox = base_x + dx
            oy = base_y + dy
        fname = self._save_png(arr, f"replace-{meta.lyid}")
        self._actions.append(
            {
                "type": "replace",
                "lyid": meta.lyid,
                "file": fname,
                "left": ox,
                "top": oy,
                "width": int(arr.shape[1]),
                "height": int(arr.shape[0]),
            }
        )

    def add_layer(
        self,
        name: str,
        img: Union[np.ndarray, Image.Image],
        left: int = 0,
        top: int = 0,
        group: Optional[str] = None,
        index: Optional[int] = None,
        hidden: bool = False,
        trim: bool = False,
        variant_role: Optional[str] = None,
        tags: Optional[List[str]] = None,
    ) -> None:
        arr = self._to_rgba_array(img)
        ox, oy = int(round(left)), int(round(top))
        if trim:
            cropped = tight_crop(arr)
            if cropped is None:
                raise ValueError(f"add_layer({name}) 裁切后为空图层")
            arr, dx, dy = cropped
            ox += dx
            oy += dy
        fname = self._save_png(arr, "add")
        item: Dict[str, Any] = {
            "type": "add",
            "name": name,
            "file": fname,
            "left": ox,
            "top": oy,
            "width": int(arr.shape[1]),
            "height": int(arr.shape[0]),
            "hidden": hidden,
        }
        if group is not None:
            item["group"] = group
        if index is not None:
            item["index"] = int(index)
        if variant_role:
            item["variantRole"] = variant_role
        if tags:
            item["tags"] = list(tags)
        self._actions.append(item)

    def create_group(
        self,
        name: str,
        parent_group: Optional[str] = None,
        index: Optional[int] = None,
        hidden: bool = False,
    ) -> None:
        """在当前批处理修订内幂等创建 PSD 分组文件夹。"""
        item: Dict[str, Any] = {"type": "createGroup", "name": name, "hidden": bool(hidden)}
        if parent_group is not None:
            item["parentGroup"] = parent_group
        if index is not None:
            item["index"] = int(index)
        self._actions.append(item)

    def move_layers(
        self,
        refs: Sequence[Union[int, str]],
        target_group: Optional[str],
        index: Optional[int] = None,
    ) -> None:
        """将已有或同脚本刚新增的图层移入目标 PSD 分组（target_group=None 表示移回根目录）。"""
        if not refs:
            return
        item: Dict[str, Any] = {
            "type": "move",
            "refs": [r if isinstance(r, int) else str(r) for r in refs],
            "targetGroup": target_group,
        }
        if index is not None:
            item["index"] = int(index)
        self._actions.append(item)

    def delete_layers(self, refs: Sequence[Union[int, str]]) -> None:
        lyids = [self._find(r).lyid for r in refs]
        if lyids:
            self._actions.append({"type": "delete", "lyids": lyids})

    def rename_layer(self, ref: Union[int, str], new_name: str) -> None:
        meta = self._find(ref)
        self._actions.append({"type": "rename", "lyid": meta.lyid, "newName": new_name})

    def set_layer_props(self, ref: Union[int, str], **props: Any) -> None:
        meta = self._find(ref)
        item: Dict[str, Any] = {"type": "props", "lyid": meta.lyid}
        for k, v in props.items():
            key = "blendMode" if k == "blend_mode" else ("variantRole" if k == "variant_role" else k)
            item[key] = v
        self._actions.append(item)

    def preview(self, img: Union[np.ndarray, Image.Image], label: str = "preview") -> None:
        arr = self._to_rgba_array(img)
        self._preview_seq += 1
        fname = f"preview-{self._preview_seq}.png"
        Image.fromarray(arr, mode="RGBA").save(self.out_dir / fname, format="PNG")
        self._previews.append(
            {
                "label": label,
                "file": fname,
                "width": int(arr.shape[1]),
                "height": int(arr.shape[0]),
            }
        )

    def commit(self, summary: str) -> None:
        self._committed = True
        self._summary = summary.strip() or "py-script-edit"
        self.flush()

    def flush(self) -> None:
        payload: Dict[str, Any] = {
            "committed": self._committed,
            "actions": self._actions,
            "previews": self._previews,
        }
        if self._summary:
            payload["summary"] = self._summary
        (self.out_dir / "result.json").write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


__all__ = [
    "DecomposeContext",
    "GroupMeta",
    "LayerMeta",
    "composite_source_over",
    "cv2",
    "expand_to_canvas",
    "np",
    "tight_crop",
]
