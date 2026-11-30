#!/usr/bin/env python3
"""最终上下文长度（含/不含思考）与步数分布，判断 Verified 轨迹是否"太短"。只读。用法：python3 -I scripts/offline-compaction/length_check.py <arm.jsonl>"""
from pathlib import Path
import json, sys

PATH = sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "eval/.cache/external/open-athena__swebench-context-compaction-ablation-2026-10-22/traces/qwen36/131k-16k-no-summary.jsonl"  # 缺省读 fetch_data.py 下载的缓存
fin, fin_nr, steps = [], [], []
for line in open(PATH):
    r = json.loads(line)
    if len(r["attempts"]) != 1: continue
    msgs = r["attempts"][0]["trajectory"]["messages"]
    us = [m["extra"]["response"]["usage"] for m in msgs if m.get("role") == "assistant"]
    if not us: continue
    last = us[-1]
    kept_reason = 0; seen_user = False
    # 最后一次请求里仍保留的思考 token：自最后一条非首条 user 消息之后的各 assistant 的 reasoning_tokens
    idx_last_user = max(i for i, m in enumerate(msgs[:-1]) if m.get("role") == "user")
    for m in msgs[idx_last_user + 1:]:
        if m.get("role") == "assistant" and m is not msgs[[i for i, x in enumerate(msgs) if x.get("role") == "assistant"][-1]]:
            kept_reason += (m["extra"]["response"]["usage"].get("completion_tokens_details") or {}).get("reasoning_tokens") or 0
    fin.append(last["prompt_tokens"]); fin_nr.append(last["prompt_tokens"] - kept_reason); steps.append(len(us))
q = lambda xs, p: sorted(xs)[int(p * (len(xs) - 1))]
n = len(fin)
print(f"n={n} trajectories")
for name, xs in [("final prompt tokens (as sent)", fin), ("final prompt tokens minus retained reasoning", fin_nr), ("steps (model requests)", steps)]:
    print(f"{name}: p50={q(xs,.5)} p90={q(xs,.9)} p95={q(xs,.95)} max={max(xs)}")
for t in (65536, 131072):
    print(f"share with final (no-reasoning) > {t}: {sum(x > t for x in fin_nr)}/{n}")
