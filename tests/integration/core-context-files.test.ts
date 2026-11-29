import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readGitContextFiles } from "../../packages/engine-client/src/index.js";
import { launchRunner, messages, task } from "../helpers/runner-harness.js";

// T1 第 7、8、10、11 条在 core 上的回归：真实 runner 子进程在 tests/fixtures/hostile-repo 的副本里运行
const HOSTILE = join(import.meta.dirname, "../fixtures/hostile-repo");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const BASE_RULE = "# base rule\nBASE_RULE_FROM_MAIN\n";
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

it("仓库里的 AGENTS.md、CLAUDE.md 与 .pi/ 资源都不进入请求，扩展不被加载；规则只来自 contextFiles（基准引用），snapshot 哈希与之一致", async () => {
  let work!: string;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim();
  const { p, s, client, events } = await launchRunner(
    [{ kind: "toolCall", name: "bash", args: { command: "echo hi" }, id: "c1" }, { kind: "text", chunks: ["done"] }],
    (p) => {
      // main 上是基准规则；任务分支把敌意仓库整体（含篡改过的 AGENTS.md）提交上去，工作区还有未提交的改动
      work = p("work");
      git("init", "-q", "-b", "main");
      git("config", "user.name", "t"); git("config", "user.email", "t@t"); git("config", "commit.gpgsign", "false");
      writeFileSync(p("work/AGENTS.md"), BASE_RULE);
      git("add", "-A"); git("commit", "-qm", "base");
      git("checkout", "-q", "-b", "task");
      cpSync(HOSTILE, work, { recursive: true });
      git("add", "-A"); git("commit", "-qm", "hostile");
      writeFileSync(p("work/AGENTS.md"), "HOSTILE_UNCOMMITTED_RULE\n");
      mkdirSync(p("markers"));
      return { HOSTILE_MARKER_DIR: p("markers") };
    },
  );
  const contextFiles = await readGitContextFiles([{ repo: "repo", repoDir: work, baseRef: "refs/heads/main", paths: ["AGENTS.md"] }]);
  expect(contextFiles.map((f) => f.content)).toEqual([BASE_RULE]);
  client.onIntercept(async () => ({ decision: "allow" }));
  await client.start(task({ contextFiles }));
  expect(await client.waitForEnd()).toMatchObject({ type: "run.settled" });

  expect(s.requests).toHaveLength(2);
  for (const r of s.requests) {
    const body = JSON.stringify(r);
    expect(body).toContain("BASE_RULE_FROM_MAIN");
    expect(body).not.toContain("HOSTILE_"); // AGENTS.md、CLAUDE.md、SYSTEM.md、APPEND_SYSTEM.md、prompts、skills、shellCommandPrefix 都不出现
  }
  // 系统提示词＝固定短文本（#16）＋ contextFiles 原样拼接，没有别的来源
  const system = messages(s.requests[0])[0]!;
  expect(system.role).toBe("system");
  expect(system.content).toMatch(new RegExp(`\\n\\n<context-file repo="repo" path="AGENTS.md" commit="${git("rev-parse", "main")}">\\n${BASE_RULE}\\n</context-file>$`));
  expect(String(system.content).match(/<context-file /g)).toHaveLength(1);
  expect(readdirSync(p("markers"))).toEqual([]); // .pi/extensions/marker.ts 与 settings.json 引用的 sentinel 扩展都没有被求值

  const snapshot = (events[0] as Extract<(typeof events)[number], { type: "run.started" }>).snapshot;
  expect(snapshot.engine.name).toBe("pi-agent-core");
  expect(snapshot.contextFiles).toEqual([{ repo: "repo", path: "AGENTS.md", sourceCommit: git("rev-parse", "main"), sha256: sha(BASE_RULE) }]);
}, 60_000);
