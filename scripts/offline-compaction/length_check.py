#!/usr/bin/env python3
"""最终上下文长度（含 / 不含回传的思考）与步数分布。只读。

  python3 -I scripts/offline-compaction/length_check.py [<arm.jsonl>]   # 缺省读 131k 不摘要组
"""
import json
import sys
from pathlib import Path

DEFAULT = Path(__file__).resolve().parents[2] / "eval/.cache/external/open-athena__swebench-context-compaction-ablation-2026-10-22/traces/qwen36/131k-16k-no-summary.jsonl"


def _q(xs, p):
    return sorted(xs)[int(p * (len(xs) - 1))]


def _usage(m):
    return m["extra"]["response"]["usage"]


def lengths(path) -> dict:
    """每条单 attempt 轨迹最后一次请求的 prompt，及扣掉其中仍保留的思考 token 后的值；多 attempt 的行剔除。
    保留的思考 = 最后一个 assistant 之前最后一条 user 消息之后、最后一个 assistant 之前各 assistant 的 reasoning_tokens
    （chat template 只保留最后一条 user 之后的思考，见 external-trajectories-premises.md 第 7 条）。"""
    fin, fin_nr, steps, skipped = [], [], [], 0
    for line in open(path):
        r = json.loads(line)
        if len(r["attempts"]) != 1:
            skipped += 1
            continue
        msgs = r["attempts"][0]["trajectory"]["messages"]
        ai = [i for i, m in enumerate(msgs) if m.get("role") == "assistant"]
        if not ai:
            continue
        last = ai[-1]
        last_user = max(i for i in range(last) if msgs[i].get("role") == "user")
        kept = sum((_usage(msgs[i]).get("completion_tokens_details") or {}).get("reasoning_tokens") or 0 for i in ai[:-1] if i > last_user)
        p = _usage(msgs[last])["prompt_tokens"]
        fin.append(p); fin_nr.append(p - kept); steps.append(len(ai))
    return {"n": len(fin), "skipped_multi_attempt": skipped, "final_prompt": fin, "final_prompt_no_reasoning": fin_nr, "steps": steps}


def main():
    r = lengths(sys.argv[1] if len(sys.argv) > 1 else DEFAULT)
    n = r["n"]
    print(f"n={n} trajectories (skipped multi-attempt rows: {r['skipped_multi_attempt']})")
    for name, xs in [("final prompt tokens (as sent)", r["final_prompt"]),
                     ("final prompt tokens minus retained reasoning", r["final_prompt_no_reasoning"]),
                     ("steps (model requests)", r["steps"])]:
        print(f"{name}: p50={_q(xs, .5)} p90={_q(xs, .9)} p95={_q(xs, .95)} max={max(xs)}")
    for t in (65536, 131072):
        print(f"share with final (no-reasoning) > {t}: {sum(x > t for x in r['final_prompt_no_reasoning'])}/{n}")


if __name__ == "__main__":
    main()
