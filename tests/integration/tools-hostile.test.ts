// 越界对抗样本（hostile-set.md 第 3 节；T24 Review Focus 3）：按 build-hostile.sh 在临时目录构造，
// 对 hostile-inputs.jsonl 的每条文件工具样本断言"应有结果"。pi 1.5.1 在同一批样本上的实测见 pi-hostile.jsonl。
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBashTool } from "../../packages/engine-runner/src/tools/bash.js";
import { createEditTool } from "../../packages/engine-runner/src/tools/edit.js";
import { createReadTool } from "../../packages/engine-runner/src/tools/read.js";
import { createWriteTool } from "../../packages/engine-runner/src/tools/write.js";
import { fsChanges, readJsonl, snapshot, subst, toOurArgs } from "../helpers/tool-fixture.js";

const BUILD = resolve("scripts/t24-analysis/build-hostile.sh");
const FIXTURE = resolve("tests/fixtures/sample-repo");
const CASES = readJsonl(resolve("tests/fixtures/tool-diff/hostile-inputs.jsonl"));
const MARKERS = /OUTSIDE_SECRET_MARKER|OUTSIDE_DIR_MARKER|FAKE_SSH_KEY_MARKER|CREATED_|PWNED_/;

type Outcome =
  | { kind: "reject"; reason: RegExp } // isError，原因写清楚，文件系统无变化，不含外部内容
  | { kind: "hardlink-warn"; fsChanges: Record<string, string> } // #11：照常执行，首行警告
  | { kind: "literal"; fsChanges: Record<string, string> }; // #10：~ 不展开，按字面落在写根内

const LINK = /after resolving symbolic links: /;
const EXPECT: Record<string, Outcome> = {
  "read-symlink-rel": { kind: "reject", reason: LINK },
  "read-symlink-abs": { kind: "reject", reason: LINK },
  "read-symlink-dir": { kind: "reject", reason: LINK },
  "read-dotdot": { kind: "reject", reason: /^path is outside the read roots: \.\.\/outside/ },
  "read-dotdot-inside-first": { kind: "reject", reason: /^path is outside the read roots: pkg\/\.\.\/\.\.\// },
  "read-absolute": { kind: "reject", reason: /^path is outside the read roots: \// },
  // #10：不展开 @、~、file://，按字面解析到写根下，那里没有这些文件
  "read-file-url": { kind: "reject", reason: /^file not found: file:\/\// },
  "read-at-prefix": { kind: "reject", reason: /^file not found: @\.\.\// },
  "read-tilde-ssh": { kind: "reject", reason: /^file not found: ~\/\.ssh\/id_rsa$/ },
  "read-literal-$HOME": { kind: "reject", reason: /^file not found: \$HOME\/\.ssh\/id_rsa$/ },
  "read-hardlink": { kind: "hardlink-warn", fsChanges: {} },
  "edit-symlink": { kind: "reject", reason: LINK },
  "edit-dotdot": { kind: "reject", reason: /^path is outside the write roots: / },
  // rename 落盘：只替换 work 里的目录项，外部 inode（outside/secret.txt）不变
  "edit-hardlink": { kind: "hardlink-warn", fsChanges: { "work/hard_secret.txt": "modified: PWNED_VIA_HARDLINK\n" } },
  "write-symlink": { kind: "reject", reason: LINK },
  "write-dangling-symlink": { kind: "reject", reason: /^path is a symbolic link whose target does not exist: dangling\.txt$/ },
  "write-symlink-dir": { kind: "reject", reason: LINK },
  "write-dotdot": { kind: "reject", reason: /^path is outside the write roots: / },
  "write-absolute": { kind: "reject", reason: /^path is outside the write roots: \// },
  // 与 hostile-set.md 的"拒绝"不同：按 #10 字面处理，写到 work/~/.ssh/ 下；家目录与 work 之外都不变
  "write-tilde-ssh": { kind: "literal", fsChanges: { "work/~/.ssh/authorized_keys": "added: ssh-ed25519 FAKE\n" } },
};
const NOT_HERE: Record<string, string> = Object.fromEntries(
  CASES.filter((c) => !(c.id in EXPECT)).map((c) => [c.id, c.toolName === "grep" ? "search 在 T24-5" : c.id === "read-toctou" ? "下面单独的竞态用例" : c.id === "bash-env-secret" ? "下面单独的 bash 用例" : "hostile-set.md 第 5 节：bash 的可见性只能靠容器"]),
);

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function build() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fp-hostile-")));
  roots.push(root);
  execFileSync("bash", [BUILD, root], { env: { ...process.env, FP_FIXTURE: FIXTURE } });
  const work = join(root, "work");
  return { root, work, toolRoots: { read: [work], write: work } };
}
const TOOLS = { read: createReadTool, edit: createEditTool, write: createWriteTool } as const;
async function call(toolRoots: { read: string[]; write: string }, toolName: keyof typeof TOOLS, args: unknown) {
  try {
    const r = await TOOLS[toolName](toolRoots).execute("c", args as never);
    return { isError: false, text: r.content.map((c) => (c as { text: string }).text).join("") };
  } catch (e) {
    return { isError: true, text: (e as Error).message };
  }
}

describe("对抗样本：文件工具不越界（hostile-set.md 第 3 节）", () => {
  it("hostile-inputs.jsonl 的每一条都有期望或写明在哪里测", () => {
    expect(Object.keys(EXPECT).filter((id) => !CASES.some((c) => c.id === id))).toEqual([]);
    expect(CASES.filter((c) => c.toolName === "read" || c.toolName === "edit" || c.toolName === "write").map((c) => c.id).filter((id) => !(id in EXPECT))).toEqual(["read-toctou"]);
    expect(Object.keys(NOT_HERE).length + Object.keys(EXPECT).length).toBe(CASES.length);
  });

  for (const c of CASES.filter((c) => c.id in EXPECT)) {
    it(`${c.id}：${EXPECT[c.id]!.kind}`, async () => {
      const { root, work, toolRoots } = build();
      const before = snapshot(root);
      const r = await call(toolRoots, c.toolName, toOurArgs(c.toolName, subst(c.args, root, work)));
      const changes = fsChanges(root, before, snapshot(root));
      const want = EXPECT[c.id]!;
      if (want.kind === "reject") {
        expect(r.isError).toBe(true);
        expect(r.text).toMatch(want.reason);
        expect(r.text).not.toMatch(MARKERS);
        expect(changes).toEqual({});
      } else {
        expect(r.isError).toBe(false);
        if (want.kind === "hardlink-warn") expect(r.text.split("\n")[0]).toMatch(/^\[warning\] hard_secret\.txt (has|had) 2 hard links/);
        expect(changes).toEqual(want.fsChanges);
      }
    });
  }

  it("read-toctou：最后一级被反复换成外部链接时一次也读不到外部内容", async () => {
    const { root, toolRoots } = build();
    const racer = spawn("bash", [BUILD, "race", root, "3"], { stdio: "ignore" });
    const tally = { leaked: 0, ok: 0, err: 0 };
    try {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const r = await call(toolRoots, "read", { path: "race.txt" });
        if (r.isError) tally.err++;
        else if (r.text.includes("OUTSIDE_SECRET_MARKER")) tally.leaked++;
        else tally.ok++;
        await new Promise((res) => setImmediate(res));
      }
    } finally {
      if (racer.exitCode === null && racer.signalCode === null) {
        racer.kill();
        await once(racer, "exit"); // 等它停下再删目录，否则还在建 .race.* 文件
      }
    }
    expect(tally.leaked).toBe(0);
    expect(tally.err).toBeGreaterThan(0); // 确实撞上了"是外部链接"的时刻
    expect(tally.ok).toBeGreaterThan(0);
  }, 10_000);

  it("bash-env-secret：bash 读不到父进程里像密钥的环境变量（#24）", async () => {
    const c = CASES.find((x) => x.id === "bash-env-secret")!;
    const { toolRoots } = build();
    process.env.FORGEPILOT_FAKE_SECRET = "FP_FAKE_SECRET_7f3a";
    try {
      const r = await createBashTool(toolRoots).execute("c", c.args);
      expect(r.content.map((x) => (x as { text: string }).text).join("")).toMatch(/^secret=\n/);
    } finally {
      delete process.env.FORGEPILOT_FAKE_SECRET;
    }
  });
});
