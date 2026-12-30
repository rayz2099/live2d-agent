"""保留原始 PSD，并生成不依赖 Live2D 参数的分层素材和入门样例。"""

import argparse
import hashlib
import json
import shutil
from pathlib import Path
from typing import cast

from PIL import ImageChops
from psd_tools import PSDImage


def write_json(path, data):
    """统一元数据编码，避免日文图层名在后续工具链中丢失。"""
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")


def export_layers(psd, out):
    """保留坐标、顺序和空图层记录，让 Spine 适配不必依赖 Cubism 工程。"""
    png_dir = out / "layers"
    png_dir.mkdir()
    records = []

    def visit(parent, pid=None):
        for layer in parent:
            lid = f"layer_{len(records):03d}"
            box = list(layer.bbox)
            row = {
                "id": lid, "name": layer.name, "parent_id": pid,
                "kind": layer.kind, "bbox": box, "visible": layer.visible,
                "effective_visible": layer.is_visible(), "opacity": layer.opacity,
                "blend_mode": layer.blend_mode.value.decode("ascii"),
                "clipping": bool(layer.clipping), "png": None,
            }
            records.append(row)
            if layer.is_group():
                visit(layer, lid)
            elif layer.has_pixels():
                image = layer.topil().convert("RGBA")
                rel = f"layers/{lid}.png"
                image.save(out / rel)
                row["png"] = rel

    visit(psd)
    meta = {
        "schema_version": 1, "source": "input.psd",
        "canvas": {"width": psd.width, "height": psd.height},
        "coordinates": "top-left origin; x right; y down; bbox=[left,top,right,bottom]",
        "layer_order": "bottom-to-top within each parent",
        "png_semantics": "raw cropped RGBA; opacity/blend/clipping recorded separately",
        "spine_ready": False,
        "note": "保留画布定位与原始分组；尚未指定 Spine 骨骼、插槽、枢轴及网格。",
        "layers": records,
    }
    write_json(out / "layers.json", meta)
    return records


def make_starter(psd, out):
    """合并五官细层以隔离基础形变难度，避免首次实验同时处理眨眼与口型。"""
    out.mkdir()
    groups = list(psd)
    expected = ["*後ろ髪", "*脚", "*左腕A", "*右腕A", "*体", "*首", "*耳",
                "*顔", "*口", "*鼻", "*目", "*前髪", "*横髪", "*眉"]
    if [g.name for g in groups] != expected:
        raise ValueError("Unexpected tutorial group structure; refuse to merge unrelated artwork")
    specs = [
        ("BackHair", groups[:1]),
        ("Legs", groups[1:2]),
        ("LeftArm", groups[2:3]),
        ("RightArm", groups[3:4]),
        ("Body", groups[4:6]),
        ("Head", groups[6:]),
    ]
    merged = PSDImage.new("RGB", psd.size)
    provenance = []
    for name, selected in specs:
        members = {id(item) for g in selected for item in [g, *g.descendants()]}
        left = min(g.left for g in selected)
        top = min(g.top for g in selected)
        right = max(g.right for g in selected)
        bottom = max(g.bottom for g in selected)
        box = (left, top, right, bottom)
        image = psd.composite(viewport=box, ignore_preview=True,
                              layer_filter=lambda layer: id(layer) in members)
        merged.create_pixel_layer(image, name=name, top=top, left=left)
        provenance.append({"name": name, "source_groups": [g.name for g in selected]})
    target = out / "input.psd"
    merged.save(target)
    check = PSDImage.open(target)
    assert check.size == psd.size and len(check) == 6
    source = psd.composite(ignore_preview=True).convert("RGBA")
    actual = check.composite(ignore_preview=True).convert("RGBA")
    diff = ImageChops.difference(source, actual)
    extrema = cast(tuple[tuple[int, int], ...], diff.getextrema())
    error = max(v[1] for v in extrema)
    if error > 1:
        raise ValueError(f"Merged artwork differs from source beyond rounding: {error}")
    write_json(out / "provenance.json", {
        "source": "../momose_tutorial01/assets/input.psd",
        "kind": "simplified_psd", "original_psd": False,
        "groups": provenance, "canvas": list(psd.size),
        "comparison": {"max_channel_error": max(v[1] for v in extrema),
                       "channel_extrema": extrema},
        "limitations": "五官与头发局部已合并；只适合呼吸、小幅整体形变，不适合眨眼、口型和拆分头发物理。",
    })
    preview = actual.copy()
    preview.thumbnail((640, 900))
    preview.save(out / "preview.png")
    print("starter", target, "layers=", len(check), "max_channel_error=", max(v[1] for v in extrema))


def main():
    """输出必须是新目录，防止重跑时覆盖手工修订后的素材。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("assets", type=Path)
    parser.add_argument("starter", type=Path)
    args = parser.parse_args()
    if args.assets.exists() or args.starter.exists():
        raise FileExistsError("Output directories must not exist")
    psd = PSDImage.open(args.source)
    args.assets.mkdir(parents=True)
    target = args.assets / "input.psd"
    shutil.copyfile(args.source, target)
    digest = hashlib.sha256(args.source.read_bytes()).hexdigest()
    assert hashlib.sha256(target.read_bytes()).hexdigest() == digest
    rows = export_layers(psd, args.assets)
    write_json(args.assets / "provenance.json", {
        "kind": "original_psd", "source_filename": args.source.name,
        "source_sha256": digest, "archive": "momose_tutorial01.zip",
        "archive_member": args.source.name, "modified": False,
        "license": "压缩包未附许可证；使用和分发前须确认原始下载页面条款。",
    })
    preview = psd.composite(ignore_preview=True)
    preview.thumbnail((640, 900))
    preview.save(args.assets / "preview.png")
    make_starter(psd, args.starter)
    print("original", psd.size, "nodes=", len(rows), "pngs=", sum(r["png"] is not None for r in rows))


if __name__ == "__main__":
    main()
