#!/usr/bin/env python3
"""第一步：核实 open-athena Qwen3.6 轨迹能否支撑离线压缩分析（usage 覆盖、内容完整、标签、截断）。只读数据，不调用模型。

  python3 -I scripts/offline-compaction/check_premises.py [--verified-ids <每行一个 instance_id 的文件>] > premises.json

--verified-ids 缺省为同目录 swebench_verified_ids.txt：HF 数据集 SWE-bench/SWE-bench_Verified（revision 78f471bf，
test split）全部 500 个 instance_id，与 eval/tasksets/dev-v1.json 的 revision 相同。
"""
import argparse, json, statistics as st, sys
from collections import Counter
from pathlib import Path

OA_DIR = Path(__file__).resolve().parents[2] / "eval/.cache/external/open-athena__swebench-context-compaction-ablation-2026-10-22/traces/qwen36"
ARMS = ["131k-16k-no-summary", "65k-16k-no-summary"]  # B 只用不压缩的两组


def q(xs, p):
    xs = sorted(xs)
    return xs[int(p * (len(xs) - 1))] if xs else None  # 与其他脚本同一写法


def arm_stats(path, verified=None):
    rows = Counter(); tasks = Counter(); rewards = Counter(); exc = Counter(); exit_st = Counter()
    asst = asst_usage = traj_full_cov = traj_n = 0
    api_mismatch = 0
    neg_inc = inc_n = 0
    tiny_a, tiny_b = [], []  # 工具输出极短时：增量 - completion / 增量 - (completion - reasoning)
    tool_n = tool_trunc = traj_trunc = 0
    raw_missing = raw_shorter_than_shown = 0
    elided_total = raw_total = 0
    content_vs_raw_ok = content_vs_raw_n = 0
    with open(path) as fh:
        for line in fh:
            if not line.strip():
                continue
            r = json.loads(line)
            rows["rows"] += 1
            tasks[r["task_name"]] += 1
            rewards[r.get("reward")] += 1
            exc[r.get("exception_type")] += 1
            for a in r.get("attempts", []):
                t = a.get("trajectory")
                if not isinstance(t, dict):
                    rows["attempt_without_trajectory"] += 1
                    continue
                traj_n += 1
                info = t.get("info") or {}
                exit_st[info.get("exit_status")] += 1
                msgs = t.get("messages") or []
                n_a = n_u = 0
                prev = None  # (prompt, completion, reasoning)
                had_trunc = False
                for i, m in enumerate(msgs):
                    role = m.get("role")
                    if role == "assistant":
                        n_a += 1
                        u = ((m.get("extra") or {}).get("response") or {}).get("usage")
                        if u and u.get("prompt_tokens") is not None:
                            n_u += 1
                            cur = (u["prompt_tokens"], u.get("completion_tokens") or 0,
                                   ((u.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0))
                            if prev is not None:
                                inc = cur[0] - prev[0]
                                inc_n += 1
                                if inc < 0:
                                    neg_inc += 1
                                # 上一步的工具输出是否极短（<=80 字符）
                                # 与 overhead_error.py 同一口径：两次请求之间恰好一条 tool 消息且 ≤80 字符
                                between = msgs[prev_idx + 1:i]
                                if [x.get("role") for x in between] == ["tool"] and len(between[0].get("content") or "") <= 80:
                                    tiny_a.append(inc - prev[1]); tiny_b.append(inc - (prev[1] - prev[2]))
                            prev, prev_idx = cur, i
                    elif role == "tool":
                        tool_n += 1
                        c = m.get("content") or ""
                        ex = m.get("extra") or {}
                        raw = ex.get("raw_output")
                        if '"elided_chars"' in c and "Output too long." in c:
                            tool_trunc += 1; had_trunc = True
                            if raw is None:
                                raw_missing += 1
                            else:
                                raw_total += len(raw)
                                try:
                                    elided_total += json.loads(c)["elided_chars"]
                                except Exception:
                                    pass
                                if len(raw) < 10000:
                                    raw_shorter_than_shown += 1
                        elif raw is not None:
                            content_vs_raw_n += 1
                            try:
                                if json.loads(c).get("output") == raw:
                                    content_vs_raw_ok += 1
                            except Exception:
                                pass
                asst += n_a; asst_usage += n_u
                traj_full_cov += (n_a > 0 and n_a == n_u)
                calls = (info.get("model_stats") or {}).get("api_calls")
                if calls is not None and calls != n_a:
                    api_mismatch += 1
                traj_trunc += had_trunc
    return {
        "rows": rows["rows"], "attempt_without_trajectory": rows["attempt_without_trajectory"],
        "trajectories": traj_n, "unique_tasks": len(tasks), "dup_tasks": sum(1 for v in tasks.values() if v > 1),
        "tasks_in_verified": None if verified is None else len(set(tasks) & verified),
        "tasks_not_in_verified": None if verified is None else sorted(set(tasks) - verified)[:5],
        "reward_counts": {str(k): v for k, v in rewards.items()},
        "exception_type": {str(k): v for k, v in exc.most_common()},
        "exit_status": {str(k): v for k, v in exit_st.most_common()},
        "assistant_msgs": asst, "assistant_with_usage": asst_usage,
        "traj_with_full_usage": traj_full_cov, "traj_api_calls_mismatch": api_mismatch,
        "prompt_increments": inc_n, "negative_increments": neg_inc,
        "tiny_tool_steps": len(tiny_a),
        "tiny_inc_minus_completion_median": st.median(tiny_a) if tiny_a else None,
        "tiny_inc_minus_completion_wo_reasoning_median": st.median(tiny_b) if tiny_b else None,
        "tiny_inc_minus_completion_wo_reasoning_p10_p90": [q(tiny_b, .1), q(tiny_b, .9)],
        "tool_msgs": tool_n, "tool_truncated": tool_trunc, "traj_with_truncation": traj_trunc,
        "truncated_raw_missing": raw_missing, "truncated_raw_shorter_than_10000": raw_shorter_than_shown,
        "truncated_elided_chars_total": elided_total, "truncated_raw_chars_total": raw_total,
        "untruncated_content_equals_raw": f"{content_vs_raw_ok}/{content_vs_raw_n}",
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--verified-ids", default=str(Path(__file__).with_name("swebench_verified_ids.txt")))
    a = ap.parse_args()
    verified = frozenset(Path(a.verified_ids).read_text().split()) if a.verified_ids else None
    json.dump({arm: arm_stats(OA_DIR / f"{arm}.jsonl", verified) for arm in ARMS}, sys.stdout, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
