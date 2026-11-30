"""外部轨迹数据获取（docs/plans/2026-11-30-T24-G-offline-compaction-data.md Task 1）。不联网：opener 由测试注入。"""

import hashlib
import importlib.util
import io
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
    assert "/main/" not in opener.urls[0]


def test_existing_verified_file_is_not_redownloaded(tmp_path):
    (tmp_path / "dir").mkdir()
    (tmp_path / "dir" / "a.json").write_bytes(GOOD)
    opener = FakeOpener(GOOD)
    fd.fetch(ENTRY, FILE, tmp_path, opener)
    assert opener.urls == []


def test_git_blob_oid_matches_git_hash_object():
    # `printf '{"x": 1}\n' | git hash-object --stdin`
    assert fd.git_blob_sha1(GOOD) == hashlib.sha1(b"blob %d\0" % len(GOOD) + GOOD).hexdigest()
