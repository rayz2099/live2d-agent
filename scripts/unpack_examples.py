"""把每份外部素材隔离到新目录，保留原包和出处，不执行包内文件。"""

import argparse
import hashlib
import json
import shutil
import stat
import zipfile
from pathlib import Path, PurePosixPath


def unpack(archive, out):
    """先验证所有成员，避免路径穿越、链接或异常体积污染工作目录。"""
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        if len(entries) > 10000 or sum(i.file_size for i in entries) > 1024**3:
            raise ValueError(f"Archive exceeds extraction limit: {archive}")
        members = []
        seen = set()
        for item in entries:
            name = item.filename
            # 这批日文旧 ZIP 使用 CP932；UTF-8 标记存在时严格遵循标记。
            if not item.flag_bits & 0x800:
                name = name.encode("cp437").decode("cp932")
            rel = PurePosixPath(name)
            if (rel.is_absolute() or ".." in rel.parts or "\\" in name
                    or ":" in name or not rel.parts
                    or stat.S_ISLNK(item.external_attr >> 16)):
                raise ValueError(f"Unsafe archive member: {name}")
            key = str(rel).casefold()
            if key in seen:
                raise ValueError(f"Duplicate archive member: {name}")
            seen.add(key)
            members.append((item, rel))
        out.mkdir(parents=True, exist_ok=False)
        for item, rel in members:
            target = out.joinpath(*rel.parts)
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with z.open(item) as src, target.open("xb") as dst:
                    shutil.copyfileobj(src, dst)
        with archive.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        meta = {"archive": archive.name, "sha256": digest,
                "members": [str(rel) for _, rel in members]}
        # 排他创建，防止包内同名文件被元数据静默覆盖。
        with (out / "archive.json").open("x") as f:
            json.dump(meta, f, ensure_ascii=False, indent=2)
            f.write("\n")
        print(archive.name, "->", out, "sha256=" + digest)


def main():
    """显式传入路径，脚本始终在可信项目目录运行。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("archives", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    archives = sorted(args.archives.glob("*.zip"))
    if not archives:
        raise FileNotFoundError(f"No ZIP archives in {args.archives}")
    for archive in archives:
        unpack(archive, args.output / archive.stem)


if __name__ == "__main__":
    main()
