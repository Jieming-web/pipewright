import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditTool } from "../../packages/engine-runner/src/tools/edit.js";
import { createReadTool } from "../../packages/engine-runner/src/tools/read.js";
import { resolveInRoots, type ToolRoots } from "../../packages/engine-runner/src/tools/roots.js";
import { createWriteTool } from "../../packages/engine-runner/src/tools/write.js";

// tools.md 1.3–1.6
let root: string;
let roots: ToolRoots;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "fp-file-")));
  for (const d of ["work", "lib", "outside"]) mkdirSync(join(root, d));
  roots = { read: [join(root, "work"), join(root, "lib")], write: join(root, "work") };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const w = (rel: string, content: string | Buffer) => writeFileSync(join(root, "work", rel), content);
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text).join("");
const read = (args: { path: string; offset?: number; limit?: number }) => createReadTool(roots).execute("c", args);
const edit = (args: { path: string; oldText: string; newText: string }) => createEditTool(roots).execute("c", args);
const write = (args: { path: string; content: string }) => createWriteTool(roots).execute("c", args);
const num = (n: number, line: string) => `${String(n).padStart(6)}\t${line}`;

describe("read", () => {
  it("returns numbered lines", async () => {
    w("a.py", "x = 1\ny = 2\nz = 3\n");
    const r = await read({ path: "a.py" });
    expect(text(r)).toBe("     1\tx = 1\n     2\ty = 2\n     3\tz = 3");
    expect(r.details).toEqual({ status: "complete" });
    const t = createReadTool(roots);
    expect([t.name, t.replay]).toEqual(["read", "safe"]);
  });

  it("offset and limit select a range", async () => {
    w("a.txt", Array.from({ length: 10 }, (_, i) => `L${i + 1}`).join("\n") + "\n");
    const r = await read({ path: "a.txt", offset: 4, limit: 3 });
    expect(text(r)).toBe([num(4, "L4"), num(5, "L5"), num(6, "L6"), "[4 more lines; continue with offset=7]"].join("\n"));
    expect(r.details).toEqual({ status: "complete" });
    expect(text(await read({ path: "a.txt", offset: 9, limit: 50 }))).toBe([num(9, "L9"), num(10, "L10")].join("\n"));
    await expect(read({ path: "a.txt", offset: 11 })).rejects.toThrow("offset 11 is beyond end of file (10 lines)");
  });

  it("reports partial when file exceeds limit", async () => {
    w("big.txt", Array.from({ length: 3000 }, (_, i) => String(i + 1)).join("\n") + "\n");
    const lines = text(await read({ path: "big.txt" })).split("\n");
    expect(lines[0]).toBe("[partial] showing lines 1-2000 of 3000; continue with offset=2001");
    expect(lines).toHaveLength(2001);
    expect(lines.at(-1)).toBe(num(2000, "2000"));
    // 50KB 先到：1000 行 × 100 字节，与 pi 相同在第 512 行停下
    w("wide.txt", ("x".repeat(99) + "\n").repeat(1000));
    const r = await read({ path: "wide.txt" });
    expect(text(r).split("\n")[0]).toBe("[partial] showing lines 1-512 of 1000 (50KB limit); continue with offset=513");
    expect(text(r).split("\n")).toHaveLength(513);
    expect(r.details).toEqual({ status: "partial" });
  });

  it("truncates lines longer than 2000 chars and says so", async () => {
    w("long.txt", "short\n" + "y".repeat(2500) + "\n");
    const r = await read({ path: "long.txt" });
    expect(text(r)).toBe(["[partial] 1 lines longer than 2000 chars were cut", num(1, "short"), num(2, "y".repeat(2000)) + " [line cut: 2500 chars]"].join("\n"));
    expect(r.details).toEqual({ status: "partial" });
  });

  it("throws on missing file / directory / binary file", async () => {
    mkdirSync(join(root, "work", "pkg"));
    w("bin.dat", Buffer.from([0x50, 0x4b, 0x00, 0x01]));
    await expect(read({ path: "nope.py" })).rejects.toThrow("file not found: nope.py");
    await expect(read({ path: "pkg" })).rejects.toThrow("pkg is a directory; use bash ls to list it");
    await expect(read({ path: "bin.dat" })).rejects.toThrow("bin.dat is a binary file; not shown");
  });

  it("hard-link warning comes after [partial]", async () => {
    w("hp.txt", "a\n" + "y".repeat(2500) + "\n");
    linkSync(join(root, "work", "hp.txt"), join(root, "outside", "hp2.txt"));
    const lines = text(await read({ path: "hp.txt" })).split("\n");
    expect(lines[0]).toBe("[partial] 1 lines longer than 2000 chars were cut");
    expect(lines[1]).toBe("[warning] hp.txt has 2 hard links; another name may be outside the tool roots");
  });

  it("files over 64MB are not read (read and edit)", async () => {
    w("huge.bin", "");
    truncateSync(join(root, "work", "huge.bin"), 64 * 1024 * 1024 + 1); // 稀疏文件，不占磁盘
    const msg = "huge.bin is 67108865 bytes, over the 64MB limit; use bash head or sed to look at parts of it";
    await expect(read({ path: "huge.bin" })).rejects.toThrow(msg);
    await expect(edit({ path: "huge.bin", oldText: "a", newText: "b" })).rejects.toThrow(msg);
  });

  it("empty file and hard-link warning", async () => {
    w("empty.txt", "");
    expect(text(await read({ path: "empty.txt" }))).toBe("(empty file)");
    w("h.txt", "inside\n");
    linkSync(join(root, "work", "h.txt"), join(root, "outside", "h2.txt"));
    expect(text(await read({ path: "h.txt" }))).toBe(`[warning] h.txt has 2 hard links; another name may be outside the tool roots\n${num(1, "inside")}`);
  });
});

describe("edit（#9 只精确匹配）", () => {
  const src = "def f():\n    return 1\n\ndef g():\n    return 1\n";
  it("replaces a unique match", async () => {
    w("m.py", src);
    const r = await edit({ path: "m.py", oldText: "def g():\n    return 1", newText: "def g():\n    return '$&'" });
    expect(text(r)).toBe("replaced 1 match in m.py (line 4)");
    expect(readFileSync(join(root, "work", "m.py"), "utf8")).toBe("def f():\n    return 1\n\ndef g():\n    return '$&'\n"); // newText 原样写入，不当替换模式
    expect(r.details).toEqual({ status: "complete" });
    expect(createEditTool(roots).replay).toBe("never");
  });

  it("zero matches leaves file unchanged and says 0 matches", async () => {
    w("m.py", src);
    await expect(edit({ path: "m.py", oldText: "return 2", newText: "x" })).rejects.toThrow(
      "0 matches for oldText in m.py; file unchanged. oldText must match the file exactly, including whitespace and indentation",
    );
    // 行尾空白不同也不算匹配（不做模糊匹配）
    await expect(edit({ path: "m.py", oldText: "def f():  \n", newText: "x" })).rejects.toThrow(/^0 matches/);
    expect(readFileSync(join(root, "work", "m.py"), "utf8")).toBe(src);
  });

  it("two matches leaves file byte-identical and says 2 matches", async () => {
    w("m.py", src);
    const before = readFileSync(join(root, "work", "m.py"));
    await expect(edit({ path: "m.py", oldText: "    return 1", newText: "    return 2" })).rejects.toThrow(
      "2 matches for oldText in m.py; file unchanged. Add surrounding lines to oldText so that it matches exactly once",
    );
    expect(readFileSync(join(root, "work", "m.py")).equals(before)).toBe(true);
  });

  it("empty oldText is rejected", async () => {
    w("m.py", src);
    await expect(edit({ path: "m.py", oldText: "", newText: "x" })).rejects.toThrow("oldText must not be empty");
    expect(readFileSync(join(root, "work", "m.py"), "utf8")).toBe(src);
  });

  it("keeps file mode; breaks a hard link instead of writing through it", async () => {
    w("run.sh", "echo a\n");
    chmodSync(join(root, "work", "run.sh"), 0o755);
    linkSync(join(root, "work", "run.sh"), join(root, "outside", "run.sh"));
    const r = await edit({ path: "run.sh", oldText: "echo a", newText: "echo b" });
    expect(text(r)).toBe("[warning] run.sh had 2 hard links; it was replaced with a new file, so the other links keep the old content\nreplaced 1 match in run.sh (line 1)");
    expect(readFileSync(join(root, "outside", "run.sh"), "utf8")).toBe("echo a\n");
    expect(statSync(join(root, "work", "run.sh")).mode & 0o777).toBe(0o755);
  });
});

describe("write", () => {
  it("creates file and parent dirs, says created", async () => {
    const r = await write({ path: "pkg/sub/new.py", content: "X = 1\n" });
    expect(text(r)).toBe("created pkg/sub/new.py (6 bytes)");
    expect(readFileSync(join(root, "work", "pkg/sub/new.py"), "utf8")).toBe("X = 1\n");
    expect(r.details).toEqual({ status: "complete" });
    expect(createWriteTool(roots).replay).toBe("never");
  });

  it("overwriting says overwrote existing file (<old> bytes)", async () => {
    w("c.py", "0123456789");
    const r = await write({ path: join(root, "work", "c.py"), content: "new\n" });
    expect(text(r)).toBe(`overwrote existing file (10 bytes): ${join(root, "work", "c.py")} (4 bytes)`);
    expect(readFileSync(join(root, "work", "c.py"), "utf8")).toBe("new\n");
  });

  // 工具调用在进程内是同步执行的，真正的交错只可能来自另一个进程，由 wx + 重试兜住（tools-write-collision.test.ts）
  it("two writes in the same directory leave no temp files and keep a foreign .fp file", async () => {
    w("a.txt", "old a");
    w(".fp-00000000", "someone else's temp file"); // 清理只删本次创建的临时文件
    await Promise.all([write({ path: "a.txt", content: "A".repeat(100_000) }), write({ path: "b.txt", content: "B" })]);
    expect(readFileSync(join(root, "work", "a.txt"), "utf8")).toBe("A".repeat(100_000));
    expect(readFileSync(join(root, "work", "b.txt"), "utf8")).toBe("B");
    expect(readdirSync(join(root, "work")).sort()).toEqual([".fp-00000000", "a.txt", "b.txt"]);
  });

  it("a 243-char file name can be written and edited (temp name stays short)", async () => {
    const name = "n".repeat(240) + ".py";
    expect(text(await write({ path: name, content: "x = 1\n" }))).toBe(`created ${name} (6 bytes)`);
    expect(text(await edit({ path: name, oldText: "x = 1", newText: "x = 2" }))).toBe(`replaced 1 match in ${name} (line 1)`);
    expect(readdirSync(join(root, "work"))).toEqual([name]);
  });

  it("writing into a read-only root is rejected", async () => {
    await expect(write({ path: join(root, "lib", "x.py"), content: "x" })).rejects.toThrow(`path is in a read-only root: ${join(root, "lib", "x.py")}`);
    mkdirSync(join(root, "work", "dir"));
    await expect(write({ path: "dir", content: "x" })).rejects.toThrow("dir is a directory");
  });
});

describe("resolveInRoots（#10）", () => {
  it("相对路径按 write 根解析；read 模式可读所有 read 根，write 模式只能写 write 根", () => {
    expect(resolveInRoots(roots, "a/b.py", "write")).toBe(join(root, "work", "a/b.py"));
    expect(resolveInRoots(roots, join(root, "lib", "x.py"), "read")).toBe(join(root, "lib", "x.py"));
    expect(() => resolveInRoots(roots, "../outside/x", "read")).toThrow("path is outside the read roots: ../outside/x");
    expect(() => resolveInRoots(roots, `${root}/work-other/x`, "read")).toThrow(/outside the read roots/);
  });

  it("解开符号链接（含中间目录）后判断；根内指向根内的链接可用；悬空链接拒绝", () => {
    w("real.txt", "r");
    symlinkSync("real.txt", join(root, "work", "in_link"));
    symlinkSync(join(root, "outside"), join(root, "work", "out_dir"));
    symlinkSync(join(root, "outside", "none"), join(root, "work", "dangling"));
    expect(resolveInRoots(roots, "in_link", "read")).toBe(join(root, "work", "real.txt"));
    expect(() => resolveInRoots(roots, "out_dir/new.txt", "write")).toThrow("path is outside the write roots after resolving symbolic links: out_dir/new.txt");
    expect(() => resolveInRoots(roots, "dangling", "write")).toThrow("path is a symbolic link whose target does not exist: dangling");
  });

  it("~ 开头与 file: URL 直接拒绝；@ 开头是普通相对路径；$VAR 不展开", () => {
    const w = join(root, "work");
    expect(() => resolveInRoots(roots, "~/.ssh/id_rsa", "read")).toThrow(`paths starting with ~ are not supported; use a path inside ${w}: ~/.ssh/id_rsa`);
    expect(() => resolveInRoots(roots, "~", "write")).toThrow(/^paths starting with ~ are not supported/);
    expect(() => resolveInRoots(roots, "FILE:///etc/passwd", "read")).toThrow(`file: URLs are not supported; use a path inside ${w}: FILE:///etc/passwd`);
    expect(resolveInRoots(roots, "@types/a.d.ts", "read")).toBe(join(w, "@types/a.d.ts"));
    expect(resolveInRoots(roots, "$HOME/x", "read")).toBe(join(w, "$HOME/x"));
    expect(resolveInRoots(roots, "a~b/c", "read")).toBe(join(w, "a~b/c"));
  });

  it("解析时的系统错误写成 cannot resolve <path>: <错误码>", async () => {
    symlinkSync("loop_b", join(root, "work", "loop_a"));
    symlinkSync("loop_a", join(root, "work", "loop_b"));
    expect(() => resolveInRoots(roots, "loop_a", "read")).toThrow("cannot resolve loop_a: ELOOP");
    await expect(read({ path: "a\0b" })).rejects.toThrow("cannot resolve a\0b: ERR_INVALID_ARG_VALUE");
  });

  it("根本身是符号链接时也按真实路径比较", () => {
    symlinkSync(join(root, "work"), join(root, "work_link"));
    const viaLink = { read: [join(root, "work_link")], write: join(root, "work_link") };
    expect(resolveInRoots(viaLink, "a.py", "write")).toBe(join(root, "work", "a.py"));
  });
});
