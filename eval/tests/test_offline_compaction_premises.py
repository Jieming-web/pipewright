"""外部轨迹前提核查脚本（docs/plans/2026-11-30-T24-G-offline-compaction-data.md Task 2）。只用合成小样本，不读真实数据。"""

import importlib.util
import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
FIX = Path(__file__).parent / "fixtures" / "offline-compaction"


def _load(name):
    spec = importlib.util.spec_from_file_location(name, REPO / "scripts" / "offline-compaction" / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cp = _load("check_premises")
mt = _load("mercor_traj_check")
OA = FIX / "oa_tiny.jsonl"


def test_usage_coverage_and_truncation_counts():
    s = cp.arm_stats(OA)
    assert s["assistant_msgs"] == 5
    assert s["assistant_with_usage"] == s["assistant_msgs"]
    assert s["tool_truncated"] == 1
    assert s["traj_with_truncation"] == 1
    assert s["truncated_raw_missing"] == 0
    assert s["untruncated_content_equals_raw"] == "2/2"


def test_multi_attempt_rows_are_counted():
    s = cp.arm_stats(OA)
    assert (s["rows"], s["trajectories"], s["unique_tasks"]) == (2, 3, 2)
    assert s["reward_counts"] == {"1.0": 1, "0.0": 1}


def test_negative_increment_after_format_error():
    s = cp.arm_stats(OA)
    assert s["prompt_increments"] == 2
    assert s["negative_increments"] == 1


def test_verified_ids_are_optional():
    assert cp.arm_stats(OA)["tasks_in_verified"] is None
    assert cp.arm_stats(OA, verified=frozenset({"a__a-1"}))["tasks_in_verified"] == 1


def test_zero_prompt_calls_are_skipped():
    r = mt.check(json.loads((FIX / "mercor_tiny.json").read_text()))
    assert r["calls"] == 3 and r["assistant_msgs"] == 3
    assert r["zero_prompt_calls"] == [2]
    assert r["max_prompt"] == 140
    assert r["residual_p50"] == 10  # 只有第 0→1 步：140 - 100 - 20 - 10
