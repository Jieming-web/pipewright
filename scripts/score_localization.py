"""难题定位探针打分：agent 最后一条回复里的 JSON（files / functions）对比 gold patch 改动的文件与函数。
docs/plans/2026-11-29-T2-baseline-and-hard-probe.md Task 2。
用法：PYTHONPATH=eval eval/.venv/bin/python scripts/score_localization.py --run eval/runs/hard-v1-localize \
        --taskset eval/tasksets/hard-v1.json [--config eval/configs/qwen3.6-localize.yaml]
"""

import argparse
import json
import re
from pathlib import Path

NO_ANSWER = {"answered": False, "file_any": False, "file_all": False, "func_any": False}


def gold_files(patch: str) -> list[str]:
    return re.findall(r"^diff --git a/(\S+) b/", patch, flags=re.M)


def gold_functions(patch: str) -> set[str]:
    # shortcut: 只看 hunk 头给出的第 0 列 def/class（改方法时通常只得到类名），改动在模块级时会漏；要精确时改用 AST 对比改动行
    return set(re.findall(r"^@@ [^@]* @@.*?\b(?:def|class)\s+(\w+)", patch, flags=re.M))


def parse_answer(text: str) -> dict | None:
    """从后往前找最后一个含 files 列表的 JSON 对象（兼容多行、代码块包裹、前面带说明文字）。"""
    dec = json.JSONDecoder()
    for i in range(len(text) - 1, -1, -1):
        if text[i] != "{":
            continue
        try:
            obj, _ = dec.raw_decode(text, i)
        except ValueError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get("files"), list):
            return obj
    return None


def normalize(path: str) -> str:
    return path.removeprefix("/testbed/").removeprefix("./")


def score(answer: dict | None, patch: str) -> dict:
    if answer is None:
        return dict(NO_ANSWER)
    files = {normalize(str(p)) for p in answer.get("files", [])}
    funcs = answer.get("functions") or []
    funcs = [funcs] if isinstance(funcs, str) else funcs
    names = {seg for f in funcs for seg in str(f).split(".")}  # Class.method 与只给出类名的 gold 也能对上
    gold = set(gold_files(patch))
    return {"answered": True, "file_any": bool(files & gold), "file_all": gold <= files,
            "func_any": bool(names & gold_functions(patch))}


def last_attempt(run: Path, iid: str) -> Path | None:
    dirs = [p.parent for p in run.glob(f"**/{iid}/*/record.json")]
    return max(dirs, key=lambda p: int(p.name)) if dirs else None


def score_run(run: Path, instance_ids: list[str], patches: dict[str, str]) -> list[dict]:
    """每题一行；缺记录记 no_record。只有 empty_patch（只读工具下正常结束）才解析答案，截断、超时等一律未作答。"""
    rows = []
    for iid in instance_ids:
        row = {"instance_id": iid, "failure_type": "no_record", "tool_calls": 0, "tool_starts": 0, "usage": None, **NO_ANSWER}
        d = last_attempt(run, iid)
        try:
            rec = json.loads((d / "record.json").read_text(encoding="utf-8"))
            events = [json.loads(l) for l in (d / "events.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        except (TypeError, OSError, ValueError):  # d 为 None、文件缺失或损坏
            rows.append(row)
            continue
        texts = [e["text"] for e in events if e.get("type") == "message.completed"]
        row.update(failure_type=rec.get("failure_type", "unknown"), tool_calls=rec.get("tool_calls", 0), usage=rec.get("usage"),
                   tool_starts=sum(e.get("type") == "tool.started" for e in events))  # 含不计入上限的未知工具名调用
        if row["failure_type"] == "empty_patch" and texts:
            row.update(score(parse_answer(texts[-1]), patches[iid]))
        rows.append(row)
    return rows


def main() -> None:
    a = argparse.ArgumentParser()
    a.add_argument("--run", required=True, type=Path)
    a.add_argument("--taskset", required=True, type=Path)
    a.add_argument("--config", default="eval/configs/qwen3.6-localize.yaml", type=Path)
    args = a.parse_args()
    from datasets import load_dataset
    from forgepilot_eval.config import load_config
    cfg = load_config(args.config)
    ts = json.loads(args.taskset.read_text(encoding="utf-8"))
    patches = {r["instance_id"]: r["patch"] for r in load_dataset(ts["dataset"], split="test", revision=ts["revision"])}
    rows = score_run(args.run, ts["instance_ids"], patches)
    p = cfg.price
    for r in rows:
        print(f"{r['instance_id']:<36} 作答={r['answered']!s:<5} 文件任一={r['file_any']!s:<5} 文件全部={r['file_all']!s:<5} "
              f"函数={r['func_any']!s:<5} 调用={r['tool_calls']}（tool.started {r['tool_starts']}） 结束={r['failure_type']}")
    ran = [r for r in rows if r["usage"]]
    cost = sum((u["input"] + u["cacheRead"] + u["cacheWrite"]) * p["input_per_m"] + u["output"] * p["output_per_m"]
               for u in (r["usage"] for r in ran)) / 1e6  # 同 forgepilot_eval.report.actual_cost，但只算最后一次尝试
    n = len(rows)
    print(f"\n共 {n} 题（无记录 {sum(r['failure_type'] == 'no_record' for r in rows)}）：作答 {sum(r['answered'] for r in rows)}，"
          f"文件命中任一 {sum(r['file_any'] for r in rows)}，全部 {sum(r['file_all'] for r in rows)}，函数命中 {sum(r['func_any'] for r in rows)}；"
          f"平均调用 {sum(r['tool_calls'] for r in ran) / max(len(ran), 1):.1f}；花费 {cost:.4f} 元（最后一次尝试；含重试的总花费见 summary.json）")


if __name__ == "__main__":
    main()
