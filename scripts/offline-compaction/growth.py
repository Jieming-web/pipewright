#!/usr/bin/env python3
"""上下文增长与单次工具输出长度（第二步第 2、7 项）。只读，输出 JSON 到 stdout。

  python3 -I scripts/offline-compaction/growth.py [<arm.jsonl 或 mercor 目录> ...]   # 缺省：open-athena 131k、65k 两组 + mercor 267 条

每次模型请求一条记录：
- prompt：该次请求的 prompt_tokens（mercor 失败调用 prompt_tokens=0 记 None）。
- prompt_no_reasoning：扣掉其中仍保留的思考 token，规则同 length_check.lengths()——只保留最后一条 user 之后各 assistant 的思考。
  mercor 记 None：全量数据上"增量 − completion − 工具输出"p50 为负，思考大部分没回传，无法逐步扣除。
- completion、reasoning：本次输出 token 与其中的思考（mercor 用 completion − user_output − tool_call_input，同 mercor_traj_check）。
- tool_tokens：本次动作的工具输出进入上下文的 token。open-athena = 下次 prompt − 本次 prompt − 本次 completion
  （含每条约 33 token 的消息包装，见 external-trajectories-premises.md 第 2 条）；只在两次请求之间全是 tool 消息且增量非负时计，
  格式错误后的步、最后一步不计。mercor 直接取 call_log 的 tool_call_output_tokens，失败调用不计。
- tool_chars_shown / tool_chars_raw：模型看到的输出字符数（截断时为 output_head + output_tail；output 为空时取 exception_info）与 extra.raw_output 原长；
  mercor 没有原文，raw 记 None。本步之后没有 tool 消息、或 mercor 失败调用时两者都为 None。
- truncated：本步工具输出带截断标记（内容同时含 "elided_chars" 与 "Output too long."）；mercor 无标记，记 False。
"""
import glob
import json
import sys
from pathlib import Path

CACHE = Path(__file__).resolve().parents[2] / "eval/.cache/external"
OA_DIR = CACHE / "open-athena__swebench-context-compaction-ablation-2026-10-22/traces/qwen36"
MERCOR_DIR = CACHE / "mercor__ApexAgentsRecipe-TBench2_1-EvalTraces/Qwen3p6-35B_untrained_traces"
DEFAULTS = [OA_DIR / "131k-16k-no-summary.jsonl", OA_DIR / "65k-16k-no-summary.jsonl", MERCOR_DIR]
PARSE_ERROR = "Previous response had parsing errors"


def _q(xs, p):
    return sorted(xs)[int(p * (len(xs) - 1))]  # 与 length_check 同一写法


def _shown(content):
    try:
        d = json.loads(content)
    except ValueError:
        return len(content)
    if not isinstance(d, dict):
        return len(content)
    if "output_head" in d:  # 截断：mini-swe-agent 只给模型看首尾
        return len(d.get("output_head") or "") + len(d.get("output_tail") or "")
    if not isinstance(d.get("output"), str):
        return len(content)
    return len(d["output"]) or len(d.get("exception_info") or "")  # 输出为空时（如 30 秒超时）模型看到的是 exception_info


def _raw(m):
    raw = (m.get("extra") or {}).get("raw_output")
    return _shown(m.get("content") or "") if raw is None else len(raw)  # 空串计 0：空输出或超时（不含 exception_info）


def step_series(msgs) -> list:
    ai = [i for i, m in enumerate(msgs) if m.get("role") == "assistant"]
    out, kept = [], 0
    for k, i in enumerate(ai):
        if any(m.get("role") == "user" for m in msgs[ai[k - 1] + 1 if k else 0:i]):
            kept = 0  # chat template 只保留最后一条 user 之后的思考
        u = msgs[i]["extra"]["response"]["usage"]
        r = (u.get("completion_tokens_details") or {}).get("reasoning_tokens") or 0
        nxt = ai[k + 1] if k + 1 < len(ai) else len(msgs)
        tools = [m for m in msgs[i + 1:nxt] if m.get("role") == "tool"]
        tt = None
        if k + 1 < len(ai) and tools and len(tools) == nxt - i - 1:
            inc = msgs[nxt]["extra"]["response"]["usage"]["prompt_tokens"] - u["prompt_tokens"]
            tt = inc - u["completion_tokens"] if inc >= 0 else None
        out.append({
            "prompt": u["prompt_tokens"], "prompt_no_reasoning": u["prompt_tokens"] - kept,
            "completion": u["completion_tokens"], "reasoning": r, "tool_tokens": tt,
            "tool_chars_shown": sum(_shown(m.get("content") or "") for m in tools) if tools else None,
            "tool_chars_raw": sum(_raw(m) for m in tools) if tools else None,
            "truncated": any("elided_chars" in (m.get("content") or "") and "Output too long." in m["content"] for m in tools),
        })
        kept += r
    return out


def mercor_series(traj) -> list:
    t = traj["trajectory"]
    tm = t.get("trajectory_messages") or []
    log = t["trajectory_output"]["usage_metrics"]["call_log"]
    ai = [i for i, m in enumerate(tm) if m.get("role") == "assistant"]
    if len(ai) != len(log):
        raise ValueError(f"call_log {len(log)} != assistant {len(ai)}")
    out = []
    for k, (i, c) in enumerate(zip(ai, log)):
        ok = c["prompt_tokens"] != 0
        nxt = ai[k + 1] if k + 1 < len(ai) else len(tm)
        # 失败调用后面、以及回复解析失败时的 tool 消息是框架的解析报错，命令没执行，不是工具输出；
        # "Previous response had warnings" 后面仍是真实终端输出，保留
        tools = [m for m in tm[i + 1:nxt] if m.get("role") == "tool"
                 and not (m.get("content") or "").startswith(PARSE_ERROR)] if ok else []
        out.append({
            "prompt": c["prompt_tokens"] if ok else None, "prompt_no_reasoning": None,
            "completion": c["completion_tokens"] if ok else None,
            "reasoning": c["completion_tokens"] - c.get("user_output_tokens", 0) - c.get("tool_call_input_tokens", 0) if ok else None,
            "tool_tokens": c.get("tool_call_output_tokens", 0) if tools else None,
            "tool_chars_shown": sum(len(m.get("content") or "") for m in tools) if tools else None,
            "tool_chars_raw": None, "truncated": False,  # Terminus 2 输出里没有截断标记
        })
    return out


def _stats(xs):
    if not xs:
        return {"n": 0}
    return {"n": len(xs), **{f"p{int(p * 100)}": _q(xs, p) for p in (.5, .9, .95, .99)}, "max": max(xs)}


def summarize(series_list) -> dict:
    ss = [s for s in series_list if s]
    ok = [[x for x in s if x["prompt"] is not None] for s in ss]
    steps = [x for s in ss for x in s]
    tool = [x for x in steps if x["tool_chars_shown"] is not None]
    col = lambda key, xs: [x[key] for x in xs if x[key] is not None]
    ctx = {}
    for key in ("prompt", "prompt_no_reasoning"):  # mercor 的 prompt_no_reasoning 全为 None，n=0
        fin = [s[-1][key] for s in ok if s and s[-1][key] is not None]
        peak = [max(col(key, s)) for s in ok if col(key, s)]
        ctx.update({f"final_{key}": _stats(fin), f"peak_{key}": _stats(peak),
                    f"peak_{key}_over": {t: sum(p > t for p in peak) for t in (65536, 131072, 262144)} if peak else None})
    return {
        "trajectories": len(ss), "requests": len(steps), "failed_calls": len(steps) - sum(map(len, ok)),
        "steps": _stats([len(s) for s in ss]), **ctx,
        "completion": _stats(col("completion", steps)), "reasoning": _stats(col("reasoning", steps)),
        "tool_tokens": _stats(col("tool_tokens", tool)),
        "tool_steps_without_tokens": sum(x["tool_tokens"] is None for x in tool),
        "tool_chars_shown": _stats(col("tool_chars_shown", tool)),
        "tool_chars_raw": _stats(col("tool_chars_raw", tool)),
        "truncated_outputs": sum(x["truncated"] for x in tool),  # 按截断标记计；raw > shown 不一定是截断
    }


def mercor_residuals(series_list) -> dict:
    """相邻两次成功调用：增量 − completion − 工具输出（思考全回传时应≈小常数）与增量 − 可见输出 − 工具输出。"""
    a, b = [], []
    for s in series_list:
        for x, y in zip(s, s[1:]):
            if x["tool_tokens"] is not None and y["prompt"] is not None:
                inc = y["prompt"] - x["prompt"] - x["tool_tokens"]
                a.append(inc - x["completion"]); b.append(inc - (x["completion"] - x["reasoning"]))
    return {"n": len(a), "inc_minus_completion_minus_tool_p10_p50_p90": [_q(a, p) for p in (.1, .5, .9)] if a else None,
            "inc_minus_visible_minus_tool_p10_p50_p90": [_q(b, p) for p in (.1, .5, .9)] if b else None}


def load_oa(path, fn=step_series):
    """单 attempt 行的每条轨迹的 fn(messages)（缺省 step_series）；多 attempt 行剔除（同 length_check）。"""
    series, skipped = [], 0
    for line in open(path):
        if not line.strip():
            continue
        r = json.loads(line)
        if len(r["attempts"]) != 1:
            skipped += 1
            continue
        series.append(fn(r["attempts"][0]["trajectory"]["messages"]))
    return series, skipped


def main():
    res = {}
    for src in [Path(a) for a in sys.argv[1:]] or DEFAULTS:
        if src.is_dir():
            files = sorted(glob.glob(str(src / "tasks/*/traj_*.json")))
            series = [mercor_series(json.load(open(f))) for f in files]
            res[src.name] = {"files": len(files), **summarize(series), "residuals": mercor_residuals(series)}
        else:
            series, skipped = load_oa(src)
            res[src.stem] = {"skipped_multi_attempt": skipped, **summarize(series)}
    json.dump(res, sys.stdout, ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
