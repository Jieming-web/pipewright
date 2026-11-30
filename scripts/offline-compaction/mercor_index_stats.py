#!/usr/bin/env python3
"""mercor TB2.1 Qwen3.6-35B 原版：按索引统计长度、压缩次数、步数。只读。用法：python3 -I scripts/offline-compaction/mercor_index_stats.py <index.json>"""
from pathlib import Path
import json, sys, collections

PATH = sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "eval/.cache/external/mercor__ApexAgentsRecipe-TBench2_1-EvalTraces/Qwen3p6-35B_untrained_traces/trajectories_index.json"  # 缺省读 fetch_data.py 下载的缓存
idx = json.load(open(PATH))
q = lambda xs, p: sorted(xs)[int(p * (len(xs) - 1))] if xs else None
def dist(k):
    xs = [r[k] for r in idx if r.get(k) is not None]
    return f"n={len(xs)} p50={q(xs,.5)} p90={q(xs,.9)} p95={q(xs,.95)} max={max(xs) if xs else None}"
for k in ["trajectory_statistics_max_prompt_tokens", "trajectory_statistics_tool_calls", "trajectory_statistics_compaction_count",
          "trajectory_statistics_prompt_tokens", "trajectory_statistics_reasoning_tokens", "trajectory_time_elapsed"]:
    print(k, dist(k))
cc = collections.Counter(r.get("trajectory_statistics_compaction_count") for r in idx); print("compaction_count values:", sorted(cc.items(), key=lambda x: (x[0] is None, x[0]))[:12])
sc = collections.Counter(r.get("final_score") for r in idx); print("final_score:", dict(sc))
for t in (65536, 131072, 262144):
    print(f"max_prompt_tokens > {t}: {sum((r.get('trajectory_statistics_max_prompt_tokens') or 0) > t for r in idx)}/{len(idx)}")
by = collections.defaultdict(list)
for r in idx: by[r["task_id"]].append(r.get("final_score") or 0.0)
mixed = sum(1 for v in by.values() if 0 < sum(v) < len(v)); print("tasks", len(by), "mixed outcome tasks across 3 rollouts:", mixed)
