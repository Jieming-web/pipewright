import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
/** PATH 上放一个假 grep（脚本内容为 body），跑完恢复 PATH */
async function withFakeGrep<T>(body: string, fn: () => Promise<T>) {
  mkdirSync(join(root, "bin"));
  w("bin/grep", `#!/bin/sh\n${body}\n`);
  chmodSync(join(root, "bin/grep"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${path}`;
  try {
    return await fn();
  } finally {
    process.env.PATH = path;
  }
}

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

  it("stops at 50KB of output and says more results exist", async () => {
    w("work/wide.txt", ("z".repeat(400) + "\n").repeat(300)); // 每条约 400 字节加真实路径，300 条远超 50KB
    const r = await createGrepRetriever(roots).search({ pattern: "z", path: "wide.txt", maxHits: 1000 });
    expect(r.status).toBe("partial");
    expect(r.missing).toBe(`showing the first ${r.hits.length} matches (50KB limit); more exist. Narrow the pattern or path`);
    const bytes = r.hits.reduce((n, h) => n + Buffer.byteLength(`${join(root, "work", h.path)}:${h.line}: ${h.text}\n`), 0);
    expect(bytes).toBeLessThanOrEqual(50 * 1024);
    expect(bytes + 400).toBeGreaterThan(50 * 1024 - 200); // 停在上限附近，不是提前停
  });

  it("cuts lines longer than 500 chars and says so", async () => {
    w("work/one.txt", "y".repeat(900) + "\n");
    const r = await search({ pattern: "yyyy", path: "one.txt" });
    expect(text(r)).toBe(`[partial] 1 lines longer than 500 chars were cut; use read to see them in full\none.txt:1: ${"y".repeat(500)} [line cut: 900 chars]`);
    expect(r.details).toEqual({ status: "partial" });
    // 几 MB 的单行：读取时就截断，后面的命中照常拿到
    w("work/huge.txt", "x" + "q".repeat(4_000_000) + "\nxq\n");
    const h = await createGrepRetriever(roots).search({ pattern: "^xq*", path: "huge.txt" });
    expect(h.hits).toEqual([
      { path: "huge.txt", line: 1, text: `x${"q".repeat(499)} [line cut: 4000001 chars]` },
      { path: "huge.txt", line: 2, text: "xq" },
    ]);
  });

  it("invalid regex is failed with grep's message", async () => {
    w("work/a.py", "x\n");
    await expect(search({ pattern: "(" })).rejects.toThrow(/^grep: .*(parenthes|Unmatched)/);
    const res = await createGrepRetriever(roots).search({ pattern: "(" });
    expect([res.status, res.hits]).toEqual(["failed", []]);
    // stderr 太长时截到 1000 字符
    const long = await withFakeGrep(`printf '%01500d' 0 >&2; exit 2`, () => createGrepRetriever(roots).search({ pattern: "x" }));
    expect(long.missing).toBe("0".repeat(1000) + "…");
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

  it("skips node_modules and other default-excluded directories unless path points into them", async () => {
    for (const d of ["node_modules/p", "sub/node_modules", ".venv", "venv", "__pycache__", ".tox", "dist", "build/sub", ".mypy_cache"]) {
      mkdirSync(join(root, "work", d), { recursive: true });
      w(`work/${d}/x.js`, "NEEDLE\n");
    }
    w("work/sub/a.py", "NEEDLE\n");
    expect(text(await search({ pattern: "NEEDLE" }))).toBe("sub/a.py:1: NEEDLE");
    expect(text(await search({ pattern: "NEEDLE", path: "node_modules" }))).toBe("node_modules/p/x.js:1: NEEDLE");
    expect(text(await search({ pattern: "NEEDLE", path: "node_modules/p/x.js" }))).toBe("node_modules/p/x.js:1: NEEDLE");
    expect(text(await search({ pattern: "NEEDLE", path: "build/sub" }))).toBe("build/sub/x.js:1: NEEDLE");
    // 写根本身叫 build 时（两种 grep 都会跳过名字匹配的命令行目录）照常搜索
    roots = { read: [join(root, "work/build")], write: join(root, "work/build") };
    expect(text(await search({ pattern: "NEEDLE" }))).toBe("sub/x.js:1: NEEDLE");
  });

  it("does not hang on a FIFO", async () => {
    execFileSync("mkfifo", [join(root, "work/pipe")]);
    w("work/a.py", "NEEDLE\n");
    expect(text(await search({ pattern: "NEEDLE" }))).toBe("a.py:1: NEEDLE");
  }, 5000);

  // 符号链接、~、绝对路径等越界样本见 tools-hostile.test.ts 的 grep-*
  it("path outside roots is rejected", async () => {
    await expect(search({ pattern: "x", path: "../outside" })).rejects.toThrow("path is outside the read roots: ../outside");
    // 其他 read 根可搜，命中给真实绝对路径
    w("lib/l.py", "def lib():\n");
    expect(text(await search({ pattern: "def", path: join(root, "lib") }))).toBe(`${join(root, "lib/l.py")}:1: def lib():`);
  });

  // 单个硬链接文件的警告见 tools-hostile 的 grep-default-cwd
  it("hard-linked hit files are listed in one warning line", async () => {
    for (const f of ["a", "b"]) {
      w(`outside/${f}.txt`, "LINKED\n");
      linkSync(join(root, `outside/${f}.txt`), join(root, `work/${f}.txt`));
    }
    const r = text(await search({ pattern: "LINKED" })).split("\n");
    expect(r[0]).toMatch(/^\[warning\] 2 hit files have multiple hard links; another name may be outside the tool roots: [ab]\.txt, [ab]\.txt$/);
    expect(r.slice(1).sort()).toEqual(["a.txt:1: LINKED", "b.txt:1: LINKED"]);
  });

  it.skipIf(process.getuid?.() === 0)("files grep cannot read make the result partial, hits kept", async () => {
    w("work/a.py", "def ok():\n");
    w("work/locked.py", "def locked():\n");
    chmodSync(join(root, "work/locked.py"), 0);
    const r = text(await search({ pattern: "def" })).split("\n");
    expect(r[0]).toMatch(/^\[partial\] some files could not be searched: grep: .*locked\.py: Permission denied$/);
    expect(r.slice(1)).toEqual(["a.py:1: def ok():"]);
  });

  it("hits whose real path is outside the roots are dropped and counted", async () => {
    // 假 grep 模拟"遍历时跟随了链接"：命中的真实路径在根外，两条命中来自同一个根外文件
    w("outside/s.txt", "OUTSIDE_MARKER\n");
    symlinkSync(join(root, "outside"), join(root, "work/link_dir"));
    w("work/a.py", "OUTSIDE_MARKER\n");
    const out = [`${root}/work/link_dir/s.txt`, `${root}/work/link_dir/s.txt`, `${root}/work/a.py`].map((f, i) => `printf '%s\\000${i + 1}:OUTSIDE_MARKER\\n' '${f}'`).join("; ");
    const r = await withFakeGrep(out, () => search({ pattern: "OUTSIDE" }));
    expect(text(r)).toBe("[partial] 2 hits outside the tool roots were left out\na.py:3: OUTSIDE_MARKER");
  });

  it("a search running longer than 300 s is failed", async () => {
    w("work/a.py", "x\n");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = await withFakeGrep("exec sleep 30", async () => {
        const p = search({ pattern: "x" });
        await new Promise((ok) => setImmediate(ok)); // 等 grep 启动
        vi.advanceTimersByTime(300_000);
        return p.catch((e: Error) => e.message);
      });
      expect(r).toBe("search timed out after 300 s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted search is failed", async () => {
    w("work/a.py", "x\n");
    await expect(search({ pattern: "x" }, AbortSignal.abort())).rejects.toThrow("search aborted");
  });

  it("maxHits below 1 is rejected by the schema (glob: see tools-hostile grep-glob-escape)", () => {
    const tool = createSearchTool(createGrepRetriever(roots));
    expect(() => validateToolArguments(tool, { type: "toolCall", id: "c", name: "search", arguments: { pattern: "x", maxHits: 0 } })).toThrow(/Validation failed/);
  });
});
