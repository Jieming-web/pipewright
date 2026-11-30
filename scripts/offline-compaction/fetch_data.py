#!/usr/bin/env python3
"""下载离线压缩分析用的外部轨迹（docs/plans/2026-11-30-T24-G-offline-compaction-data.md Task 1）。

按 data.lock.json 里固定的数据集 revision 下载，逐个校验 sha256；不符就删除并报错。数据落在 git 忽略的
eval/.cache/external/<id 中 / 换成 __>/<path>；`.zst` 另解压为同名 `.jsonl`（需要 zstd 命令）。

  python3 -I scripts/offline-compaction/fetch_data.py --list          # 只列文件数与总大小，不下载
  python3 -I scripts/offline-compaction/fetch_data.py --pin <id>      # 带 prefix 的条目：列出、下载、按 git blob oid 校验后把 sha256 写进锁文件
  python3 -I scripts/offline-compaction/fetch_data.py [--only <id>]   # 按锁文件下载并校验
"""
import argparse
import hashlib
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
LOCK = Path(__file__).with_name("data.lock.json")
CACHE = REPO / "eval" / ".cache" / "external"
UA = {"User-Agent": "forgepilot-offline-analysis"}


def _open(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120)


def url_for(entry: dict, path: str) -> str:
    return f"https://huggingface.co/datasets/{entry['id']}/resolve/{entry['revision']}/{urllib.parse.quote(path)}"


def dest_dir(entry: dict) -> Path:
    return CACHE / entry["id"].replace("/", "__")


def sha256_of(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def git_blob_sha1(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def _download(url: str, tmp: Path, opener) -> None:
    tmp.parent.mkdir(parents=True, exist_ok=True)
    with opener(url) as r, open(tmp, "wb") as out:
        for chunk in iter(lambda: r.read(1 << 20), b""):
            out.write(chunk)


def fetch(entry: dict, file: dict, dest: Path, opener=_open) -> Path:
    """下载一个锁定的文件到 dest/<path>，sha256 不符时删除并抛 ValueError；已存在且校验一致则不重下。"""
    target = dest / file["path"]
    if target.exists() and sha256_of(target) == file["sha256"]:
        return target
    tmp = target.with_name(target.name + ".part")
    try:
        _download(url_for(entry, file["path"]), tmp, opener)
        got = sha256_of(tmp)
        if got != file["sha256"]:
            raise ValueError(f"sha256 mismatch for {entry['id']}:{file['path']}: expected {file['sha256']}, got {got}")
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
    return target


def list_tree(entry: dict) -> list[dict]:
    """HF tree API 分页列出 entry['prefix'] 下的全部文件（固定 revision）。"""
    url = f"https://huggingface.co/api/datasets/{entry['id']}/tree/{entry['revision']}/{urllib.parse.quote(entry['prefix'])}?recursive=true"
    files = []
    while url:
        with _open(url) as r:
            files += [x for x in json.load(r) if x.get("type") == "file"]
            m = re.search(r'<([^>]+)>;\s*rel="next"', r.headers.get("Link") or "")
            url = m.group(1) if m else None
    return files


def pin(lock: dict, entry: dict) -> None:
    dest = dest_dir(entry)
    pinned = []
    for x in list_tree(entry):
        target = dest / x["path"]
        tmp = target.with_name(target.name + ".part")
        try:
            _download(url_for(entry, x["path"]), tmp, _open)
            data = tmp.read_bytes()
            lfs = x.get("lfs") or {}
            ok = (hashlib.sha256(data).hexdigest() == lfs["oid"]) if lfs else (git_blob_sha1(data) == x["oid"])
            if not ok or len(data) != x["size"]:
                raise ValueError(f"oid/size mismatch for {entry['id']}:{x['path']}")
            tmp.replace(target)
        finally:
            tmp.unlink(missing_ok=True)
        pinned.append({"path": x["path"], "size": x["size"], "sha256": sha256_of(target)})
    entry["files"] = sorted(pinned, key=lambda f: f["path"])
    LOCK.write_text(json.dumps(lock, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"pinned {entry['id']}: {len(pinned)} files, {sum(f['size'] for f in pinned) / 1e6:.1f} MB")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--pin")
    ap.add_argument("--only")
    a = ap.parse_args()
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    entries = [e for e in lock["datasets"] if a.only in (None, e["id"])]
    if a.pin:
        pin(lock, next(e for e in lock["datasets"] if e["id"] == a.pin))
        return 0
    for e in entries:
        if a.list:
            files = e["files"] or list_tree(e)
            print(f"{e['id']}@{e['revision'][:8]}: {len(files)} files, {sum(f['size'] for f in files) / 1e6:.1f} MB, max {max(f['size'] for f in files) / 1e6:.1f} MB")
            continue
        if not e["files"]:
            print(f"{e['id']}: no pinned files; run --pin {e['id']} first", file=sys.stderr)
            return 1
        dest = dest_dir(e)
        for f in e["files"]:
            p = fetch(e, f, dest)
            if p.suffix == ".zst" and not p.with_suffix("").exists():
                subprocess.run(["zstd", "-q", "-d", "-o", str(p.with_suffix("")), str(p)], check=True)
        print(f"{e['id']}: {len(e['files'])} files verified ({sum(f['size'] for f in e['files']) / 1e6:.1f} MB) -> {dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
