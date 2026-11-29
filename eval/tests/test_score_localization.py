"""难题定位探针的打分（docs/plans/2026-11-29-T2-baseline-and-hard-probe.md Task 2）。纯函数，不碰 docker、不读数据集。"""

import importlib.util
import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("score_localization", REPO / "scripts" / "score_localization.py")
sl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sl)

PATCH = """diff --git a/astropy/modeling/separable.py b/astropy/modeling/separable.py
--- a/astropy/modeling/separable.py
+++ b/astropy/modeling/separable.py
@@ -242,7 +242,7 @@ def _cstack(left, right):
-        cright[-right.shape[0]:, -right.shape[1]:] = 1
+        cright[-right.shape[0]:, -right.shape[1]:] = right
diff --git a/astropy/modeling/core.py b/astropy/modeling/core.py
--- a/astropy/modeling/core.py
+++ b/astropy/modeling/core.py
@@ -10,3 +10,4 @@ class CompoundModel(Model):
+    pass
"""


def test_gold_files_from_patch():
    assert sl.gold_files(PATCH) == ["astropy/modeling/separable.py", "astropy/modeling/core.py"]


def test_gold_functions_from_hunk_headers():
    assert sl.gold_functions(PATCH) == {"_cstack", "CompoundModel"}


def test_parse_answer_last_json_line():
    text = 'The bug is in _cstack.\n{"files": ["x.py"], "functions": ["f"], "confidence": "low"}\n'
    assert sl.parse_answer(text) == {"files": ["x.py"], "functions": ["f"], "confidence": "low"}
    later = '{"files": ["a.py"]}\nthen I changed my mind\n{"files": ["b.py"], "functions": []}'
    assert sl.parse_answer(later)["files"] == ["b.py"]


def test_unanswered_when_no_json():
    assert sl.parse_answer("I ran out of tool calls.") is None
    assert sl.parse_answer('{"note": "no files key"}') is None
    assert sl.score(None, PATCH) == {"answered": False, "file_any": False, "file_all": False, "func_any": False}


def test_paths_are_normalized():
    for p in ["/testbed/astropy/modeling/separable.py", "./astropy/modeling/separable.py", "astropy/modeling/separable.py"]:
        assert sl.score({"files": [p], "functions": []}, PATCH)["file_any"], p


def test_hit_metrics():
    one = sl.score({"files": ["astropy/modeling/separable.py"], "functions": ["_cstack"]}, PATCH)
    assert one == {"answered": True, "file_any": True, "file_all": False, "func_any": True}
    both = sl.score({"files": ["astropy/modeling/core.py", "astropy/modeling/separable.py"],
                     "functions": ["separable._cstack"]}, PATCH)  # 带模块或类前缀时按最后一段比
    assert both == {"answered": True, "file_any": True, "file_all": True, "func_any": True}
    miss = sl.score({"files": ["astropy/other.py"], "functions": ["g"]}, PATCH)
    assert miss == {"answered": True, "file_any": False, "file_all": False, "func_any": False}


def test_parse_answer_multiline_and_prefixed():
    multi = 'Done.\n```json\n{\n  "files": ["x.py"],\n  "functions": []\n}\n```'
    assert sl.parse_answer(multi)["files"] == ["x.py"]
    assert sl.parse_answer('Answer: {"files": ["y.py"], "functions": ["f"]}')["files"] == ["y.py"]


def test_method_answer_matches_class_level_gold():
    # git 的 hunk 头只给第 0 列的定义：改方法时常见的是 class 名
    assert sl.score({"files": [], "functions": ["CompoundModel.evaluate"]}, PATCH)["func_any"]
    assert sl.score({"files": [], "functions": "_cstack"}, PATCH)["func_any"]  # 模型把列表写成了字符串


def _attempt(root, iid, failure_type, texts, tool_calls=3, usage=None):
    d = root / "rep-1" / iid / "1"
    d.mkdir(parents=True)
    rec = {"failure_type": failure_type, "tool_calls": tool_calls,
           "usage": usage or {"input": 1000, "output": 100, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0}}
    (d / "record.json").write_text(json.dumps(rec), encoding="utf-8")
    ev = [{"type": "tool.started", "toolName": "read"}] * (tool_calls + 1) + [{"type": "message.completed", "text": t} for t in texts]
    (d / "events.jsonl").write_text("\n".join(map(json.dumps, ev)), encoding="utf-8")


def test_score_run_rules(tmp_path):
    ans = '{"files": ["astropy/modeling/separable.py"], "functions": []}'
    _attempt(tmp_path, "ok-1", "empty_patch", ["looking", ans])
    _attempt(tmp_path, "cut-1", "tool_budget", [ans + "\nlet me check more"])  # 截断：即使中途说过 JSON 也算未作答
    _attempt(tmp_path, "ok-10", "empty_patch", ["no json"])  # 名字以 ok-1 开头，不能被 ok-1 的 glob 命中
    ids = ["ok-1", "cut-1", "ok-10", "missing-1"]
    rows = {r["instance_id"]: r for r in sl.score_run(tmp_path, ids, dict.fromkeys(ids, PATCH))}
    assert rows["ok-1"]["answered"] and rows["ok-1"]["file_any"] and rows["ok-1"]["tool_starts"] == 4
    assert not rows["cut-1"]["answered"] and rows["cut-1"]["failure_type"] == "tool_budget"
    assert not rows["ok-10"]["answered"]
    assert rows["missing-1"]["failure_type"] == "no_record" and not rows["missing-1"]["answered"]
    assert len(rows) == 4  # 缺记录的题也进分母
