"""拆图引擎注册表：按环境变量装配拆图适配器，缺依赖或未知引擎时显式报错而非隐式降级。"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from .base import DecomposeEngine
from .ming_bf16 import MingBf16Engine
from .ming_low_vram import MingLowVramEngine


class EngineRegistry:
    """按 ID 索引所有已注册的拆图引擎，并显式维护缺省路由。"""

    def __init__(self, engines: list[DecomposeEngine], default_engine_id: str | None = None) -> None:
        if not engines:
            raise ValueError("EngineRegistry 至少需要注册一个拆图引擎")
        self._engines: dict[str, DecomposeEngine] = {e.engine_id: e for e in engines}
        self.default_engine_id = default_engine_id or engines[0].engine_id
        if self.default_engine_id not in self._engines:
            raise ValueError(f"默认引擎 {self.default_engine_id} 未注册（可选: {', '.join(self._engines)}）")

    def ids(self) -> list[str]:
        return list(self._engines.keys())

    def resolve(self, engine_id: str | None = None) -> DecomposeEngine:
        key = (engine_id or self.default_engine_id).strip()
        if key not in self._engines:
            avail = ", ".join(self._engines.keys())
            raise ValueError(f"未知拆图引擎 '{key}'（可用: {avail}）")
        return self._engines[key]

    def list_capabilities(self) -> list[dict[str, Any]]:
        return [e.capabilities().to_dict() for e in self._engines.values()]


def build_registry_from_env() -> EngineRegistry:
    """根据环境变量构建默认拆图引擎集合（ming-image）。"""
    raw_list = os.environ.get("DECOMPOSE_ENGINES", "ming-image")
    enabled = [item.strip() for item in raw_list.split(",") if item.strip()]
    if not enabled:
        raise ValueError("DECOMPOSE_ENGINES 不能为空")

    work_dir_str = os.environ.get("DECOMPOSE_WORK_DIR", "").strip()
    cache_dir = Path(work_dir_str).expanduser() / "embeds_cache" if work_dir_str else None
    ming_mode = os.environ.get("MING_MODE", "low_vram").strip()

    engines: list[DecomposeEngine] = []
    for name in enabled:
        if name == "ming-image":
            model_dir = os.environ.get("MING_MODEL_DIR", "").strip()
            if ming_mode == "bf16_resident":
                repo_dir = os.environ.get("MING_REPO_DIR", "").strip()
                engines.append(
                    MingBf16Engine(
                        model_dir=model_dir,
                        repo_dir=repo_dir,
                        dtype_name=os.environ.get("MING_DTYPE", "bfloat16"),
                        attn_impl=os.environ.get("MING_ATTN_IMPL", "eager"),
                    )
                )
            elif ming_mode == "low_vram":
                run_script = os.environ.get("MING_RUN_SCRIPT", "").strip()
                engines.append(MingLowVramEngine(run_script=run_script, model_dir=model_dir, cache_dir=cache_dir))
            else:
                raise ValueError(f"不支持的 MING_MODE: {ming_mode}（仅支持 low_vram | bf16_resident）")
        else:
            raise ValueError(f"未知的 DECOMPOSE_ENGINES 项: {name}")

    default_id = os.environ.get("DECOMPOSE_DEFAULT_ENGINE", "").strip() or engines[0].engine_id
    return EngineRegistry(engines, default_engine_id=default_id)
