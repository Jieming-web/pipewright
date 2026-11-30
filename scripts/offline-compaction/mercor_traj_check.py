#!/usr/bin/env python3
"""核实 mercor 单条轨迹：call_log 与消息是否一一对应、上下文增量由什么构成、存下来的消息是否完整。只读。

  python3 -I scripts/offline-compaction/mercor_traj_check.py <traj.json> ...
"""
import json
import statistics as st
import sys


def _q(xs, p):
    return sorted(xs)[int(p * (len(xs) - 1))] if xs else None


def check(traj: dict) -> dict:
    t = traj["trajectory"]
    msgs = (t.get("initial_messages") or []) + (t.get("trajectory_messages") or [])
    log = t["trajectory_output"]["usage_metrics"]["call_log"]
    tm = t.get("trajectory_messages") or []
    tools = [m for m in tm if m.get("role") == "tool"]
    pr = [c["prompt_tokens"] for c in log]
    chars = sum(len(m["content"]) if isinstance(m.get("content"), str) else len(json.dumps(m.get("content"))) for m in msgs)
    # prompt_tokens=0 是失败的调用（如撑爆窗口后），不参与增量统计
    res, res_hidden = [], []
    for a, b in zip(log, log[1:]):
        if a["prompt_tokens"] == 0 or b["prompt_tokens"] == 0:
            continue
        inc = b["prompt_tokens"] - a["prompt_tokens"]
        res.append(inc - a["completion_tokens"] - a.get("tool_call_output_tokens", 0))
        res_hidden.append(inc - a.get("user_output_tokens", 0) - a.get("tool_call_input_tokens", 0) - a.get("tool_call_output_tokens", 0))
    hidden = [c.get("completion_tokens", 0) - c.get("user_output_tokens", 0) - c.get("tool_call_input_tokens", 0) for c in log if c["prompt_tokens"] != 0]
    tl = [len(m.get("content") or "") for m in tools]
    return {
        "calls": len(log), "assistant_msgs": sum(1 for m in tm if m.get("role") == "assistant"), "tool_msgs": len(tools),
        "zero_prompt_calls": [i for i, p in enumerate(pr) if p == 0],
        "negative_increments": sum(1 for a, b in zip(pr, pr[1:]) if 0 < b < a),
        "max_prompt": max(pr), "stored_chars": chars, "chars_per_token": round(chars / max(pr), 2) if max(pr) else None,
        "residual_n": len(res), "residual_p10": _q(res, .1), "residual_p50": _q(res, .5), "residual_p90": _q(res, .9),
        "residual_wo_hidden_p50": _q(res_hidden, .5),
        "hidden_completion_sum": sum(hidden), "hidden_completion_median": st.median(hidden) if hidden else None,
        "tool_chars_p50": _q(tl, .5), "tool_chars_max": max(tl) if tl else None,
        "tool_msgs_with_truncation_marker": sum(1 for m in tools if any(s in (m.get("content") or "") for s in ("truncated", "[...]", "output limited", "Output too long"))),
    }


if __name__ == "__main__":
    for f in sys.argv[1:]:
        print(json.dumps({"file": f, **check(json.load(open(f)))}, ensure_ascii=False))
