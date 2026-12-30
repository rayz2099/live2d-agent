"""统一拆图引擎抽象包：按能力分类注册 macro_layered / anatomy_slots / segment_cutout。"""

from .base import (
    DecomposeEngine,
    EngineCapabilities,
    EngineCategory,
    EngineRequest,
    EngineResult,
    decode_strict_image_b64,
    load_presets_from_dir,
    normalize_rgba_layers_for_canvas,
    parse_layer_plan_names,
)
from .registry import EngineRegistry, build_registry_from_env

__all__ = [
    "DecomposeEngine",
    "EngineCapabilities",
    "EngineCategory",
    "EngineRegistry",
    "EngineRequest",
    "EngineResult",
    "build_registry_from_env",
    "decode_strict_image_b64",
    "load_presets_from_dir",
    "normalize_rgba_layers_for_canvas",
    "parse_layer_plan_names",
]
