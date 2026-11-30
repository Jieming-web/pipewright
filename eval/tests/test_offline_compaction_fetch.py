"""外部轨迹数据获取（docs/plans/2026-11-30-T24-G-offline-compaction-data.md Task 1）。不联网：opener 由测试注入。"""

import hashlib
import importlib.util
import io
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("fetch_data", REPO / "scripts" / "offline-compaction" / "fetch_data.py")
fd = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fd)

GOOD = b'{"x": 1}\n'
ENTRY = {"id": "org/ds", "revision": "abc123", "files": []}
FILE = {"path": "dir/a.json", "size": len(GOOD), "sha256": hashlib.sha256(GOOD).hexdigest()}


class FakeOpener:
    def __init__(self, body):
        self.body, self.urls = body, []

    def __call__(self, url):
        self.urls.append(url)
        return io.BytesIO(self.body)


def test_mismatched_sha256_deletes_file_and_raises(tmp_path):
    opener = FakeOpener(b"tampered")
    with pytest.raises(ValueError, match="sha256"):
        fd.fetch(ENTRY, FILE, tmp_path, opener)
    assert not any(p.is_file() for p in tmp_path.rglob("*"))  # 目标与 .part 都不留


def test_url_uses_pinned_revision(tmp_path):
    opener = FakeOpener(GOOD)
    out = fd.fetch(ENTRY, FILE, tmp_path, opener)
    assert out.read_bytes() == GOOD
    assert opener.urls == ["https://huggingface.co/datasets/org/ds/resolve/abc123/dir/a.json"]


def test_existing_verified_file_is_not_redownloaded(tmp_path):
    (tmp_path / "dir").mkdir()
    (tmp_path / "dir" / "a.json").write_bytes(GOOD)
    opener = FakeOpener(GOOD)
    fd.fetch(ENTRY, FILE, tmp_path, opener)
    assert opener.urls == []


def test_git_blob_oid_matches_git_hash_object():
    # 常量来自 `printf '{"x": 1}\n' | git hash-object --stdin`
    assert fd.git_blob_sha1(GOOD) == "f672ebf083b3b0d6448c842c80f1a77969d64685"


def test_verify_tree_file_rejects_oid_mismatch_and_paths_outside_dest(tmp_path):
    ok = {"path": "p/a.json", "size": len(GOOD), "oid": fd.git_blob_sha1(GOOD)}
    assert fd.verify_tree_file(ok, GOOD, tmp_path) == tmp_path / "p" / "a.json"
    with pytest.raises(ValueError, match="oid"):
        fd.verify_tree_file({**ok, "oid": "0" * 40}, GOOD, tmp_path)
    for bad in ("../x.json", "/abs/x.json"):
        with pytest.raises(ValueError, match="outside"):
            fd.verify_tree_file({**ok, "path": bad}, GOOD, tmp_path)


def test_decompress_replaces_truncated_jsonl(tmp_path):
    src = tmp_path / "a.jsonl"
    src.write_bytes(GOOD * 1000)
    subprocess.run(["zstd", "-q", "--rm", str(src)], check=True)  # 留下 a.jsonl.zst
    src.write_bytes(GOOD[:3])  # 上次解压被杀留下的半截文件
    fd.decompress(tmp_path / "a.jsonl.zst")
    assert src.read_bytes() == GOOD * 1000
    assert not (tmp_path / "a.jsonl.part").exists()
