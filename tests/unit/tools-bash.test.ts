import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBashTool } from "../../packages/engine-runner/src/tools/bash.js";
import { resolveInRoots } from "../../packages/engine-runner/src/tools/roots.js";

let root: string;
beforeEach(() => (root = realpathSync(mkdtempSync(join(tmpdir(), "fp-bash-")))));
afterEach(() => rmSync(root, { recursive: true, force: true }));

const bash = () => createBashTool({ read: [root], write: root });
const run = (args: { command: string; timeoutSec?: number }, signal?: AbortSignal) => bash().execute("c1", args, signal);
const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text).join("");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; } };

describe("bash tool", () => {
  it("runs in the write root", async () => {
    const r = await run({ command: "pwd; echo out; echo err >&2" });
    expect(text(r)).toBe(`${root}\nout\nerr\nexit code: 0`);
    expect(r.details).toMatchObject({ status: "complete" });
    const t = bash();
    expect(t.name).toBe("bash");
    expect(t.replay).toBe("never");
  });

  it("nonzero exit is an error with output and exit code", async () => {
    await expect(run({ command: "echo partial-out; exit 3" })).rejects.toThrow(/^partial-out\nexit code: 3$/);
  });

  it("truncates long output keeping the tail and says so", async () => {
    // 40000 个 a 再接 TAIL：截断后只剩末尾 30000 字符
    const r = await run({ command: "head -c 40000 /dev/zero | tr '\\0' a; printf TAIL" });
    const lines = text(r).split("\n");
    expect(lines[0]).toBe("[partial] output truncated: showing last 30000 of 40004 chars; re-run with head/tail/grep to see the rest");
    expect(lines[1]).toHaveLength(30000);
    expect(lines[1]!.endsWith("TAIL")).toBe(true);
    expect(lines.at(-1)).toBe("exit code: 0");
    expect(r.details).toMatchObject({ status: "partial" });
  });

  it("kills the whole process group on timeout", async () => {
    const t0 = Date.now();
    await expect(run({ command: "sleep 30 & echo $! > pid; wait", timeoutSec: 1 })).rejects.toThrow(/timed out after 1 s; process group killed$/);
    expect(Date.now() - t0).toBeLessThan(3000);
    const pid = Number(readFileSync(join(root, "pid"), "utf8"));
    expect(pid).toBeGreaterThan(0);
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
  });

  it("abort signal stops the command", async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    const p = run({ command: "sleep 30 & echo $! > pid; wait" }, ac.signal);
    setTimeout(() => ac.abort(), 300);
    await expect(p).rejects.toThrow(/aborted; process group killed$/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(alive(Number(readFileSync(join(root, "pid"), "utf8")))).toBe(false);
  });

  it("timeoutSec outside 1..1200 or a missing command is rejected by core's argument check", () => {
    const check = (args: object) => validateToolArguments(bash() as never, { type: "toolCall", id: "x", name: "bash", arguments: args } as never);
    expect(() => check({ command: "ls", timeoutSec: 1201 })).toThrow(/timeoutSec: expected <= 1200/);
    expect(() => check({ command: "ls", timeoutSec: 0 })).toThrow(/timeoutSec: expected >= 1/);
    expect(() => check({ timeoutSec: 5 })).toThrow(/command: missing/);
    expect(check({ command: "ls", timeoutSec: 1200 })).toEqual({ command: "ls", timeoutSec: 1200 });
  });

  it("secret-looking env vars are not inherited", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, { FAKE_API_KEY: "k1", GH_TOKEN: "t1", MY_SECRET: "s1", DB_PASSWORD: "p1", AWS_CREDENTIALS: "c1", FP_VISIBLE: "v1" });
    try {
      const out = text(await run({ command: "env" }));
      for (const name of ["FAKE_API_KEY", "GH_TOKEN", "MY_SECRET", "DB_PASSWORD", "AWS_CREDENTIALS"]) expect(out).not.toContain(`${name}=`);
      expect(out).toContain("FP_VISIBLE=v1");
      expect(out).toContain("PATH=");
    } finally {
      process.env = saved;
    }
  });

  it("does not wait for a background process that keeps the pipes open", async () => {
    const t0 = Date.now();
    const r = await run({ command: "sleep 30 & echo $! > pid; echo started" });
    expect(text(r)).toBe("started\nexit code: 0");
    expect(Date.now() - t0).toBeLessThan(2000);
    process.kill(Number(readFileSync(join(root, "pid"), "utf8")), "SIGKILL");
  });
});

describe("resolveInRoots（T24-2 只做字面检查；符号链接与硬链接在 T24-4）", () => {
  const roots = { read: ["/r/work", "/r/lib"], write: "/r/work" };
  it("相对路径按 write 根解析；read 模式可读所有 read 根，write 模式只能写 write 根", () => {
    expect(resolveInRoots(roots, "a/b.py", "write")).toBe("/r/work/a/b.py");
    expect(resolveInRoots(roots, "/r/lib/x.py", "read")).toBe("/r/lib/x.py");
    expect(() => resolveInRoots(roots, "/r/lib/x.py", "write")).toThrow(/outside/);
    expect(() => resolveInRoots(roots, "../etc/passwd", "read")).toThrow(/outside/);
    expect(() => resolveInRoots(roots, "/r/work-other/x", "read")).toThrow(/outside/);
  });
});
