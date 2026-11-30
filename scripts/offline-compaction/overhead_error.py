#!/usr/bin/env python3
"""估算"增量 - completion_tokens"拆出工具输出 token 的误差：在工具输出极短(<=80字符)的步上看残差分布，并按字符估算工具 token 后比较。只读。"""
from pathlib import Path
import json, sys, statistics as st

PATH = sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "eval/.cache/external/open-athena__swebench-context-compaction-ablation-2026-10-22/traces/qwen36/131k-16k-no-summary.jsonl"  # 缺省读 fetch_data.py 下载的缓存
res, ratio = [], []
for line in open(PATH):
    r = json.loads(line)
    for a in r["attempts"]:
        msgs = (a.get("trajectory") or {}).get("messages") or []
        prev = None
        for i, m in enumerate(msgs):
            if m.get("role") != "assistant": continue
            u = m["extra"]["response"]["usage"]
            if prev:
                between = msgs[prev[2] + 1:i]
                if [x.get("role") for x in between] == ["tool"]:
                    c = between[0].get("content") or ""
                    tool_tok = u["prompt_tokens"] - prev[0] - prev[1]
                    if len(c) <= 80: res.append(tool_tok)
                    elif 2000 <= len(c) < 10000: ratio.append(len(c) / max(1, tool_tok - 33))
            prev = (u["prompt_tokens"], u["completion_tokens"], i)
q = lambda xs, p: sorted(xs)[int(p * (len(xs) - 1))]
print(f"tiny tool steps n={len(res)}: residual (inc - completion) p10/p50/p90 = {q(res,.1)}/{q(res,.5)}/{q(res,.9)}")
print(f"tool outputs 2k-10k chars n={len(ratio)}: chars per token p10/p50/p90 = {q(ratio,.1):.2f}/{q(ratio,.5):.2f}/{q(ratio,.9):.2f}")
