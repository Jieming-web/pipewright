"""冻结的对照组配置不漂移（T2 验收 6 说明「基线冻结」）：frozen-baseline-v1.yaml 里的值必须与实际文件一致。"""

import json
from pathlib import Path

import yaml

from forgepilot_eval.config import config_hash, load_config
from forgepilot_eval.taskset import taskset_sha256

REPO = Path(__file__).resolve().parents[2]
FROZEN = yaml.safe_load((REPO / "eval/configs/frozen-baseline-v1.yaml").read_text(encoding="utf-8"))


def test_config_matches_frozen():
    cfg = load_config(REPO / FROZEN["config"]["path"])
    assert config_hash(cfg) == FROZEN["config"]["config_hash"]
    assert (cfg.model["provider"], cfg.model["id"], cfg.thinking) == (
        FROZEN["model"]["provider"], FROZEN["model"]["id"], FROZEN["model"]["thinking"])
    assert cfg.sampling == FROZEN["model"]["sampling"]
    assert (cfg.max_tool_calls, cfg.task_timeout_s) == (FROZEN["limits"]["max_tool_calls"], FROZEN["limits"]["task_timeout_s"])


def test_tasksets_match_frozen():
    for t in FROZEN["tasksets"].values():
        assert taskset_sha256(REPO / t["path"]) == t["sha256"], t["path"]


def test_noise_subset_is_drawn_from_dev_v1():
    dev = json.loads((REPO / FROZEN["tasksets"]["dev-v1"]["path"]).read_text(encoding="utf-8"))
    sub = json.loads((REPO / FROZEN["tasksets"]["dev-noise11"]["path"]).read_text(encoding="utf-8"))
    assert sub["selection"]["source"]["sha256"] == FROZEN["tasksets"]["dev-v1"]["sha256"]
    assert set(sub["instance_ids"]) <= set(dev["instance_ids"])
    assert (sub["dataset"], sub["revision"]) == (dev["dataset"], dev["revision"])
    for iid in sub["instance_ids"]:  # 镜像与截断探针原样继承，不重新解析
        assert sub["images"][iid] == dev["images"][iid]
        assert sub["probe_blobs"][iid] == dev["probe_blobs"][iid]


def test_pi_version_pinned():
    pkg = json.loads((REPO / "package.json").read_text(encoding="utf-8"))
    assert pkg["devDependencies"]["@earendil-works/pi-coding-agent"] == FROZEN["engine"]["pi_coding_agent"]
