#!/usr/bin/env python3
"""带前缀缓存时几种压缩做法的花费与上下文长度（离线模拟，只读，输出 JSON）。

  python3 -I scripts/offline-compaction/cache_sim.py [--hit 0.1 --miss 0.8 --out 2.7 --summary 150 --min-run 3] [<arm.jsonl>]

每条轨迹按 growth.step_series 的 prompt 序列拆成块：开头一块 = 第一次请求；第 j 步一块 = 下一次 prompt − 本次 prompt（模型输出
+ 工具输出 + 包装，负增量记 0）。各做法只改哪些块留在上下文里，**假设 agent 的行为不变**（轮数、输出不变）。
缓存规则（2026-12-02 实测 qwen3.8-flash 与百炼文档）：命中 = 与上一次请求的公共前缀，按 256 token 向下取整，不足 1024 不命中。
做法：
- none：只追加。
- dedup：工具输出与上下文里更早的一次逐字相同，进入时就换成 20 token 的引用（不改前面）。
- fold_close：阶段（token_breakdown.phase，短于 min_run 步的片段并入前一段）一结束就把它换成 summary token 的短结果；
  短结果由 agent 关闭时写出，计 summary 个输出 token。
- fold_late：上下文超过 late_at token 才把已结束的阶段一次性全部折叠（"长了再压"）。
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


gr, tb = _load("growth"), _load("token_breakdown")
REF = 20


def cached(prev, cur):
    """prev/cur：[(块 id, token)]。公共前缀 token 数，按缓存规则取整。"""
    n = 0
    for a, b in zip(prev, cur):
        if a != b:
            break
        n += a[1]
    n -= n % 256
    return n if n >= 1024 else 0


def segments(phases, min_run):
    """每步所属片段编号：同阶段连续为一段，短于 min_run 的段并入前一段；None 阶段跟随前一步。"""
    runs = []  # [阶段, 步数]
    for p in phases:
        if runs and (p is None or p == runs[-1][0]):
            runs[-1][1] += 1
        else:
            runs.append([p, 1])
    merged = []
    for p, n in runs:
        if merged and (n < min_run or p == merged[-1][0]):  # 并入后与前一段同阶段的也接上
            merged[-1][1] += n
        else:
            merged.append([p, n])
    return [i for i, (_, n) in enumerate(merged) for _ in range(n)]


def dups(hashes, blocks):
    """逐字重复的工具输出：与更早某步的工具输出 hash 相同（更早那次被折叠也算，原文仍可回查）。"""
    seen, out = set(), set()
    for j, h in enumerate(hashes):
        if h is not None and h in seen and blocks[j] > REF:
            out.add(j)
        seen.add(h)
    return out


def simulate(base, blocks, completions, seg, dup, strategy, a):
    """blocks[j]：第 j 步之后追加的 token；第 i 次请求的上下文 = base + blocks[:i] 中保留的部分。"""
    if strategy not in ("dedup", "fold_dedup"):
        dup = set()
    size = lambda k: REF if k in dup else blocks[k]
    folded, prev, sizes = set(), [], []
    cost = out_extra = 0.0
    for i in range(len(completions)):
        new = set()
        if i:
            ended = {seg[k] for k in range(i - 1)} - {seg[i - 1]}  # 最新一步 i-1 所在的段还没结束
            if strategy in ("fold_close", "fold_dedup"):
                new = ended - folded
            elif strategy == "fold_late":
                cur = base + sum(a.summary if seg[k] in folded else size(k) for k in range(i))
                new = ended - folded if cur > a.late_at else set()
        out_extra += len(new) * a.summary
        folded |= new
        ctx, done = [("base", base)], set()
        for k in range(i):
            if seg[k] in folded:
                if seg[k] not in done:
                    ctx.append((("sum", seg[k]), a.summary)); done.add(seg[k])
            else:
                ctx.append(((k, k in dup), size(k)))
        total = sum(t for _, t in ctx)
        c = cached(prev, ctx)
        cost += c * a.hit + (total - c) * a.miss
        sizes.append(total)
        prev = ctx
    cost += (sum(completions) + out_extra) * a.out
    return cost / 1e6, sizes


def trajectory(msgs):
    """(base, blocks, completions, phases, tool_hashes)。"""
    s = gr.step_series(msgs)
    prompts = [x["prompt"] for x in s]
    blocks = [max(0, b - a) for a, b in zip(prompts, prompts[1:])]
    cmds = ["\n".join(c) for c in tb.oa_commands(msgs)]
    phases = [tb.phase(i, cmds) for i in range(len(cmds))]
    ai = [i for i, m in enumerate(msgs) if m.get("role") == "assistant"]
    hashes = []
    for k, i in enumerate(ai[:-1]):
        tools = [m.get("content") or "" for m in msgs[i + 1:ai[k + 1]] if m.get("role") == "tool"]
        hashes.append(hashlib.sha256("\0".join(tools).encode()).hexdigest() if tools else None)
    return prompts[0], blocks, [x["completion"] for x in s], phases, hashes


STRATEGIES = ("none", "dedup", "fold_close", "fold_dedup", "fold_late")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("arm", nargs="?", default=str(gr.DEFAULTS[0]))
    for k, v in (("hit", .1), ("miss", .8), ("out", 2.7)):
        ap.add_argument(f"--{k}", type=float, default=v)  # 元 / 百万 token，缺省 qwen3.8-flash 北京原价
    ap.add_argument("--summary", type=int, default=150)
    ap.add_argument("--min-run", type=int, default=3)
    ap.add_argument("--late-at", type=int, default=65536)
    a = ap.parse_args()
    trajs, _ = gr.load_oa(a.arm, fn=trajectory)
    res = {}
    for st in STRATEGIES:
        costs, peaks, all_sizes = [], [], []
        for base, blocks, comps, phases, hashes in trajs:
            seg = segments(phases, a.min_run)[:len(comps)]
            c, sizes = simulate(base, blocks, comps, seg, dups(hashes, blocks), st, a)
            costs.append(c); peaks.append(max(sizes)); all_sizes += sizes
        q = lambda xs, p: sorted(xs)[int(p * (len(xs) - 1))]
        res[st] = {"total_yuan": round(sum(costs), 2), "per_traj_p50": round(q(costs, .5), 3),
                   "peak_p50": q(peaks, .5), "peak_p95": q(peaks, .95), "peak_max": max(peaks),
                   "mean_ctx": round(sum(all_sizes) / len(all_sizes)),
                   "share_req_over_32k": round(sum(x > 32768 for x in all_sizes) / len(all_sizes), 3),
                   "share_req_over_64k": round(sum(x > 65536 for x in all_sizes) / len(all_sizes), 3)}
    res["_params"] = vars(a) | {"trajectories": len(trajs)}
    json.dump(res, __import__("sys").stdout, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
