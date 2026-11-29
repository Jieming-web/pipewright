# 从 eval/traces 的 raw.jsonl.gz 抽出全部工具调用 -> corpus.jsonl，并打印统计
import gzip, json, sys, pathlib, collections
root = pathlib.Path(sys.argv[1]); out = pathlib.Path(sys.argv[2])
rows = []
for gz in sorted(root.rglob("raw.jsonl.gz")):
    trace = gz.relative_to(root).parts[0]
    starts = {}
    with gzip.open(gz, "rt") as fh:
        for line in fh:
            if '"tool_execution_' not in line[:40]: continue
            ev = json.loads(line)
            if ev["type"] == "tool_execution_start":
                starts[ev["toolCallId"]] = ev
            elif ev["type"] == "tool_execution_end":
                s = starts.pop(ev["toolCallId"], {})
                text = "".join(c.get("text", "") for c in (ev.get("result") or {}).get("content", []) if c.get("type") == "text")
                rows.append({"trace": trace, "toolCallId": ev["toolCallId"], "toolName": ev["toolName"],
                             "args": s.get("args"), "isError": ev.get("isError"), "result300": text[:300],
                             "resultLen": len(text)})
    assert not starts, f"{gz}: unmatched starts {list(starts)}"
out.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))
c = collections.Counter(r["toolName"] for r in rows); e = collections.Counter(r["toolName"] for r in rows if r["isError"])
per = collections.Counter((r["trace"], r["toolName"]) for r in rows)
print("total", len(rows)); [print(f"  {k}: {v} (isError {e[k]})") for k, v in c.most_common()]
for (t, k), v in sorted(per.items()): print(" ", t, k, v)
