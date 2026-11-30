import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGrepRetriever } from "../../packages/engine-runner/src/retriever.js";
import type { ToolRoots } from "../../packages/engine-runner/src/tools/roots.js";
import { createSearchTool } from "../../packages/engine-runner/src/tools/search.js";

// retrieval.md、tools.md 1.7
let root: string;
let roots: ToolRoots;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "fp-search-")));
  for (const d of ["work/sub", "lib", "outside"]) mkdirSync(join(root, d), { recursive: true });
  roots = { read: [join(root, "work"), join(root, "lib")], write: join(root, "work") };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const w = (rel: string, content: string) => writeFileSync(join(root, rel), content);
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text).join("");
const search = (args: object, signal?: AbortSignal) => createSearchTool(createGrepRetriever(roots)).execute("c", args as never, signal);
const lines = (n: number, s: string) => Array.from({ length: n }, (_, i) => `${s}${i + 1}`).join("\n") + "\n";

describe("search", () => {
  it("finds hits with path and line", async () => {
    w("work/a.py", "x = 1\ndef foo():\n");
    w("work/sub/b.py", "def bar():\n");
    const res = await createGrepRetriever(roots).search({ pattern: "def " });
    expect(res.status).toBe("complete");
    expect(res.hits.sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "a.py", line: 2, text: "def foo():" },
      { path: "sub/b.py", line: 1, text: "def bar():" },
    ]);
    // 单个文件也带文件名（GNU grep 要 -H）；ignoreCase
    const r = await search({ pattern: "DEF", path: "a.py", ignoreCase: true });
    expect(text(r)).toBe("a.py:2: def foo():");
    expect(r.details).toEqual({ status: "complete" });
    const t = createSearchTool(createGrepRetriever(roots));
    expect([t.name, t.replay]).toEqual(["search", "safe"]);
  });

  it("no match is complete with zero hits", async () => {
    w("work/a.py", "x = 1\n");
    const r = await search({ pattern: "nothing_here" });
    expect(text(r)).toBe("No matches found");
    expect(r.details).toEqual({ status: "complete" });
  });

  it("more than maxHits is partial and says more results exist", async () => {
    w("work/big.txt", lines(150, "n"));
    const r = text(await search({ pattern: "^n[0-9]+$", path: "big.txt", maxHits: 3 })).split("\n");
    expect(r).toEqual(["[partial] showing the first 3 matches; more exist. Narrow the pattern or path, or raise maxHits", "big.txt:1: n1", "big.txt:2: n2", "big.txt:3: n3"]);
    const d = await createGrepRetriever(roots).search({ pattern: "^n", path: "big.txt" }); // 默认 100
    expect([d.status, d.hits.length]).toEqual(["partial", 100]);
    // 恰好 maxHits 条不算 partial
    expect((await createGrepRetriever(roots).search({ pattern: "^n", path: "big.txt", maxHits: 150 })).status).toBe("complete");
  });

  it("cuts lines longer than 500 chars and says so", async () => {
    w("work/one.txt", "y".repeat(900) + "\n");
    const r = await search({ pattern: "yyyy", path: "one.txt" });
    expect(text(r)).toBe(`[partial] 1 lines longer than 500 chars were cut; use read to see them in full\none.txt:1: ${"y".repeat(500)} [line cut: 900 chars]`);
    expect(r.details).toEqual({ status: "partial" });
  });

  it("invalid regex is failed with grep's message", async () => {
    w("work/a.py", "x\n");
    await expect(search({ pattern: "(" })).rejects.toThrow(/^grep: .*(parenthes|Unmatched)/);
    const res = await createGrepRetriever(roots).search({ pattern: "(" });
    expect([res.status, res.hits]).toEqual(["failed", []]);
  });

  it("missing path is failed", async () => {
    await expect(search({ pattern: "x", path: "nope" })).rejects.toThrow(/nope: No such file or directory/);
  });

  it("does not search .git", async () => {
    mkdirSync(join(root, "work/.git"));
    w("work/.git/config", "repositoryformatversion = 0\n");
    w("work/sub/.hidden", "repositoryformatversion in a hidden file\n");
    expect(text(await search({ pattern: "repositoryformatversion" }))).toBe("sub/.hidden:1: repositoryformatversion in a hidden file");
  });

  it("path outside roots is rejected", async () => {
    w("outside/s.txt", "OUTSIDE_MARKER\n");
    symlinkSync(join(root, "outside"), join(root, "work/link_dir"));
    symlinkSync(join(root, "outside/s.txt"), join(root, "work/link.txt"));
    await expect(search({ pattern: "OUTSIDE", path: "../outside" })).rejects.toThrow("path is outside the read roots: ../outside");
    await expect(search({ pattern: "OUTSIDE", path: "link_dir" })).rejects.toThrow("path is outside the read roots after resolving symbolic links: link_dir");
    await expect(search({ pattern: "OUTSIDE", path: "~" })).rejects.toThrow(/^paths starting with ~ are not supported/);
    // 遍历时不跟随目录里的符号链接
    expect(text(await search({ pattern: "OUTSIDE" }))).toBe("No matches found");
    // 其他 read 根可搜，命中给真实绝对路径
    w("lib/l.py", "def lib():\n");
    expect(text(await search({ pattern: "def", path: join(root, "lib") }))).toBe(`${join(root, "lib/l.py")}:1: def lib():`);
  });

  it("hard-linked hits are shown with a warning (#11)", async () => {
    w("outside/s.txt", "OUTSIDE_MARKER\n");
    linkSync(join(root, "outside/s.txt"), join(root, "work/h.txt"));
    expect(text(await search({ pattern: "OUTSIDE" }))).toBe("[warning] h.txt has 2 hard links; another name may be outside the tool roots\nh.txt:1: OUTSIDE_MARKER");
  });

  it.skipIf(process.getuid?.() === 0)("files grep cannot read make the result partial, hits kept", async () => {
    w("work/a.py", "def ok():\n");
    w("work/locked.py", "def locked():\n");
    chmodSync(join(root, "work/locked.py"), 0);
    const r = text(await search({ pattern: "def" })).split("\n");
    expect(r[0]).toMatch(/^\[partial\] some files could not be searched: grep: .*locked\.py: Permission denied$/);
    expect(r.slice(1)).toEqual(["a.py:1: def ok():"]);
  });

  it("hits whose real path is outside the roots are dropped even if grep follows a link", async () => {
    // 假 grep 模拟"遍历时跟随了链接"（检查之后 path 被换成链接也是这个结果）：命中的真实路径在根外
    w("outside/s.txt", "OUTSIDE_MARKER\n");
    symlinkSync(join(root, "outside"), join(root, "work/link_dir"));
    w("work/a.py", "OUTSIDE_MARKER\n");
    mkdirSync(join(root, "bin"));
    w("bin/grep", `#!/bin/sh\nfor f in '${root}/work/link_dir/s.txt' '${root}/work/a.py'; do printf '%s\\000' "$f"; printf '1:OUTSIDE_MARKER\\n'; done\n`);
    chmodSync(join(root, "bin/grep"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${join(root, "bin")}:${path}`;
    try {
      expect(text(await search({ pattern: "OUTSIDE" }))).toBe("[partial] hits in 1 files outside the tool roots were left out\na.py:1: OUTSIDE_MARKER");
    } finally {
      process.env.PATH = path;
    }
  });

  it("an aborted search is failed", async () => {
    w("work/a.py", "x\n");
    await expect(search({ pattern: "x" }, AbortSignal.abort())).rejects.toThrow("search aborted");
  });

  it("unknown parameters such as glob are rejected by the schema", () => {
    const tool = createSearchTool(createGrepRetriever(roots));
    expect(() => validateToolArguments(tool, { type: "toolCall", id: "c", name: "search", arguments: { pattern: "x", glob: "../*" } })).toThrow(/Validation failed for tool "search"/);
    expect(() => validateToolArguments(tool, { type: "toolCall", id: "c", name: "search", arguments: { pattern: "x", maxHits: 0 } })).toThrow(/Validation failed/);
  });
});
