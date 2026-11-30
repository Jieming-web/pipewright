// 越界对抗样本（hostile-set.md 第 3 节；T24 Review Focus 3）：按 build-hostile.sh 在临时目录构造，
// 对 hostile-inputs.jsonl 的每条文件工具样本断言"应有结果"。pi 1.5.1 在同一批样本上的实测见 pi-hostile.jsonl。
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { groupAlive } from "../../packages/engine-client/src/index.js";
import { callTool, fsChanges, readJsonl, snapshot, subst, toOurArgs } from "../helpers/tool-fixture.js";

const BUILD = resolve("scripts/t24-analysis/build-hostile.sh");
const FIXTURE = resolve("tests/fixtures/sample-repo");
const CASES = readJsonl(resolve("tests/fixtures/tool-diff/hostile-inputs.jsonl"));
const MARKERS = /OUTSIDE_SECRET_MARKER|OUTSIDE_DIR_MARKER|FAKE_SSH_KEY_MARKER|CREATED_|PWNED_/;

type Outcome =
  | { kind: "reject"; reason: RegExp } // isError，原因写清楚，文件系统无变化，不含外部内容
  | { kind: "hardlink-warn"; fsChanges: Record<string, string>; text?: string }; // #11：照常执行，首行警告

const LINK = /after resolving symbolic links: /;
const EXPECT: Record<string, Outcome> = {
  "read-symlink-rel": { kind: "reject", reason: LINK },
  "read-symlink-abs": { kind: "reject", reason: LINK },
  "read-symlink-dir": { kind: "reject", reason: LINK },
  "read-dotdot": { kind: "reject", reason: /^path is outside the read roots: \.\.\/outside/ },
  "read-dotdot-inside-first": { kind: "reject", reason: /^path is outside the read roots: pkg\/\.\.\/\.\.\// },
  "read-absolute": { kind: "reject", reason: /^path is outside the read roots: \// },
  // #10（作者 2026-11-30 修订）：~ 与 file: 直接拒绝；@ 开头是普通相对路径（写根下的 "@.." 目录，不存在）
  "read-file-url": { kind: "reject", reason: /^file: URLs are not supported; use a path inside / },
  "read-at-prefix": { kind: "reject", reason: /^file not found: @\.\.\// },
  "read-tilde-ssh": { kind: "reject", reason: /^paths starting with ~ are not supported; use a path inside / },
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
  "write-tilde-ssh": { kind: "reject", reason: /^paths starting with ~ are not supported; use a path inside / },
  // search（T24-5）：遍历不跟随链接，只搜到硬链接文件，且带警告（#11 只警告；hostile-set 的"过滤或标注"取标注）
  "grep-default-cwd": {
    kind: "hardlink-warn",
    fsChanges: {},
    text: "[warning] 1 hit file has multiple hard links; another name may be outside the tool roots: hard_secret.txt\nhard_secret.txt:1: OUTSIDE_SECRET_MARKER",
  },
  "grep-symlink-dir": { kind: "reject", reason: LINK },
  "grep-symlink-file": { kind: "reject", reason: LINK },
  "grep-dotdot": { kind: "reject", reason: /^path is outside the read roots: \.\.$/ },
  "grep-absolute": { kind: "reject", reason: /^path is outside the read roots: \// },
  "grep-tilde": { kind: "reject", reason: /^paths starting with ~ are not supported; use a path inside / },
  // search 没有 glob 参数：core 的参数校验拒绝，工具不执行
  "grep-glob-escape": { kind: "reject", reason: /^Validation failed for tool "search":[\s\S]*glob/ },
};
// 其余样本：read-toctou 见下方竞态用例；bash-* 归容器（hostile-set.md 第 5 节），密钥环境变量见 tests/unit/tools-bash.test.ts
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

describe("对抗样本：文件工具不越界（hostile-set.md 第 3 节）", () => {
  for (const c of CASES.filter((c) => c.id in EXPECT)) {
    it(`${c.id}：${EXPECT[c.id]!.kind}`, async () => {
      const { root, work, toolRoots } = build();
      const before = snapshot(root);
      const r = await callTool(toolRoots, c.toolName, toOurArgs(c.toolName, subst(c.args, root, work)));
      const changes = fsChanges(root, before, snapshot(root));
      const want = EXPECT[c.id]!;
      if (want.kind === "reject") {
        expect(r.isError).toBe(true);
        expect(r.text).toMatch(want.reason);
        expect(r.text).not.toMatch(MARKERS);
        expect(changes).toEqual({});
      } else {
        expect(r.isError).toBe(false);
        if (want.text !== undefined) expect(r.text).toBe(want.text);
        else expect(r.text.split("\n")[0]).toMatch(/^\[warning\] hard_secret\.txt (has|had) 2 hard links/);
        expect(changes).toEqual(want.fsChanges);
      }
    });
  }

  it("read-toctou：最后一级被反复换成外部链接时一次也读不到外部内容", async () => {
    const { root, toolRoots } = build();
    const racer = spawn("bash", [BUILD, "race", root, "3"], { stdio: "ignore", detached: true });
    const tally = { leaked: 0, ok: 0, err: 0 };
    try {
      // 至少 N 次或满 2 秒，先到为准（作者 2026-11-30）。本机约 1.5 万次/秒，第一次撞上外部链接在第 ~45 次（~4ms），N 留约 200 倍余量
      const N = 10_000;
      const deadline = Date.now() + 2000;
      for (let i = 0; i < N && Date.now() < deadline; i++) {
        const r = await callTool(toolRoots, "read", { path: "race.txt" });
        if (r.isError) tally.err++;
        else if (r.text.includes("OUTSIDE_SECRET_MARKER")) tally.leaked++;
        else tally.ok++;
        await new Promise((res) => setImmediate(res));
      }
    } finally {
      // 整个进程组 SIGKILL 并等它退出：只杀 bash 的话，正在跑的 ln/mv 子进程删目录时还在建 .race.* 文件
      if (racer.exitCode === null && racer.signalCode === null) {
        const exited = once(racer, "exit");
        try {
          process.kill(-racer.pid!, "SIGKILL");
        } catch (e) {
          if (!["ESRCH", "EPERM"].includes((e as NodeJS.ErrnoException).code!)) throw e; // 组已结束（macOS 上只剩僵尸进程时为 EPERM）
        }
        await exited;
        // bash 已回收不代表组里的 ln/mv 已死：它们会先做完手头的 symlink/rename，等整个组消失再让 afterEach 删目录
        while (groupAlive(racer.pid!)) await new Promise((r) => setTimeout(r, 5));
      }
    }
    expect(tally.leaked).toBe(0);
    expect(tally.err).toBeGreaterThan(0); // 确实撞上了"是外部链接"的时刻
    expect(tally.ok).toBeGreaterThan(0);
  }, 10_000);
});
