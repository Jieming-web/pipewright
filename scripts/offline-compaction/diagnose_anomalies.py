#!/usr/bin/env python3
"""第一步补充诊断：多次 attempt、api_calls 不一致、负增量、思考内容是否回传、超长输出。只读。

用法：python3 -I scripts/offline-compaction/diagnose_anomalies.py <arm.jsonl>
"""
from pathlib import Path
import json, statistics as st, sys
from collections import Counter

PATH = sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "eval/.cache/external/open-athena__swebench-context-compaction-ablation-2026-10-22/traces/qwen36/131k-16k-no-summary.jsonl"  # 缺省读 fetch_data.py 下载的缓存

multi = Counter(); multi_examples = []
mismatch_diff = Counter(); fmt_err_msgs = 0
neg = []; reasoning_test = {"r<50": [], "r300-1000": [], "r>1000": []}
max_raw = (0, None)
for line in open(PATH):
    r = json.loads(line)
    atts = r["attempts"]
    multi[len(atts)] += 1
    if len(atts) > 1 and len(multi_examples) < 3:
        multi_examples.append({"task": r["task_name"], "attempts": [a.get("attempt") for a in atts],
                               "exit": [((a.get("trajectory") or {}).get("info") or {}).get("exit_status") for a in atts]})
    for a in atts:
        t = a.get("trajectory") or {}
        msgs = t.get("messages") or []
        n_a = sum(1 for m in msgs if m.get("role") == "assistant")
        calls = ((t.get("info") or {}).get("model_stats") or {}).get("api_calls")
        if calls is not None:
            mismatch_diff[calls - n_a] += 1
        fmt_err_msgs += sum(1 for m in msgs if m.get("role") == "user" and "Tool call error" in (m.get("content") or ""))
        prev = None
        for i, m in enumerate(msgs):
            if m.get("role") == "tool":
                raw = (m.get("extra") or {}).get("raw_output") or ""
                if len(raw) > max_raw[0]:
                    max_raw = (len(raw), r["task_name"])
            if m.get("role") != "assistant":
                continue
            u = (m.get("extra") or {}).get("response", {}).get("usage") or {}
            cur = (u.get("prompt_tokens"), u.get("completion_tokens") or 0,
                   (u.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0, i)
            if prev and cur[0] is not None:
                inc = cur[0] - prev[0]
                between = msgs[prev[3] + 1:i]
                tool_chars = sum(len(x.get("content") or "") for x in between)
                roles = [x.get("role") for x in between]
                if inc < 0:
                    neg.append({"task": r["task_name"], "inc": inc, "between_roles": roles, "step": i})
                if tool_chars <= 80 and roles == ["tool"]:
                    rr = prev[2]
                    k = "r<50" if rr < 50 else "r300-1000" if 300 <= rr <= 1000 else "r>1000" if rr > 1000 else None
                    if k:
                        reasoning_test[k].append((inc - prev[1], rr))
            prev = cur

print("attempts per row:", dict(multi)); print("multi examples:", multi_examples)
print("api_calls - assistant_msgs:", dict(mismatch_diff.most_common(8)), "| format-error user msgs:", fmt_err_msgs)
print("negative increments:", len(neg), "| inc quantiles:", sorted(x["inc"] for x in neg)[::max(1, len(neg) // 6)][:8])
print("neg between-roles:", Counter(tuple(x["between_roles"]) for x in neg).most_common(4))
for k, v in reasoning_test.items():
    if v:
        print(f"tiny-tool steps, prev reasoning {k}: n={len(v)} median(inc - completion)={st.median(x[0] for x in v)} median(reasoning)={st.median(x[1] for x in v)}")
print("max raw_output chars:", max_raw)
