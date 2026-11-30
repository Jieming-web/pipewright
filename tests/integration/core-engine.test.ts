import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readGitContextFiles } from "../../packages/engine-client/src/git-context.js";
import { SequencedEventSchema, type RunnerMessage, type SequencedEvent, type StartTask } from "../../packages/engine-protocol/src/index.js";
import { createInterceptCoordinator } from "../../packages/engine-runner/src/intercept-coordinator.js";
import { CoreEngine } from "../../packages/engine-runner/src/core-engine.js";
import { RETRY_POLICY } from "../../packages/engine-runner/src/model-request-retry.js";
import { fakeModelsJson, startFakeOpenAIServer, type FakeOpenAIServer, type ScriptedTurn } from "../helpers/fake-openai-server.js";
import { fifoReader } from "../helpers/fifo.js";

type Coordinator = ReturnType<typeof createInterceptCoordinator>;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const TERMINAL = new Set(["run.settled", "run.failed", "run.cancelled"]);
const SECRET = "SECRET-KEY-8b-do-not-leak";
const FAST_RETRY = { maxRetries: 2, baseDelayMs: 20 }; // 与 0B.2 的测试重试配置同样的次数
const savedRetry = { ...RETRY_POLICY };

let root: string;
let servers: FakeOpenAIServer[];
const p = (...s: string[]) => join(root, ...s);
const saved = { key: process.env.FP_TEST_KEY };

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "fp-pe-")));
  for (const d of ["model", "work", "sessions"]) mkdirSync(p(d));
  process.env.FP_TEST_KEY = SECRET;
  servers = [];
  Object.assign(RETRY_POLICY, FAST_RETRY); // 默认退避 2/4/8 秒，用尽要 14 秒
});
afterEach(async () => {
  vi.restoreAllMocks();
  Object.assign(RETRY_POLICY, savedRetry);
  try {
    await Promise.all(servers.map((s) => s.close()));
    if (saved.key === undefined) delete process.env.FP_TEST_KEY; else process.env.FP_TEST_KEY = saved.key;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const serve = async (turns: ScriptedTurn[]) => { const s = await startFakeOpenAIServer(turns); servers.push(s); return s; };
const writeModels = (baseUrl: string) => {
  const cfg = fakeModelsJson(baseUrl) as any;
  cfg.providers.fake.apiKey = "$FP_TEST_KEY";
  writeFileSync(p("model/models.json"), JSON.stringify(cfg));
};
const task = (o: Partial<StartTask> = {}): StartTask => ({
  type: "start_task", requestId: "r1", sessionId: "s1", prompt: "go", model: { provider: "fake", id: "fake-model" },
  contextFiles: [{ repo: "alpha", path: "AGENTS.md", content: "rule alpha", sourceCommit: "c1" }], interceptMode: "callback", ...o,
});
const lastReq = (s: FakeOpenAIServer) => JSON.stringify(s.requests.at(-1));

type Hooks = {
  /** runner → caller 消息；默认对 intercept_request 回 allow */
  onSend?: (m: RunnerMessage, c: Coordinator, engine: CoreEngine) => void;
  onEvent?: (e: SequencedEvent, engine: CoreEngine) => void;
  interceptTimeoutMs?: number;
  recordPiEventsPath?: string;
  workDir?: string;
};
const allow = (m: RunnerMessage, c: Coordinator) => {
  if (m.type === "intercept_request") c.respond({ type: "intercept_decision", requestId: "d", callId: m.callId, decision: "allow" });
};

function makeEngine(h: Hooks = {}) {
  const events: SequencedEvent[] = [];
  const sent: RunnerMessage[] = [];
  const onSend = h.onSend ?? allow;
  const coordinator: Coordinator = createInterceptCoordinator({
    send: (m) => { sent.push(m); queueMicrotask(() => onSend(m, coordinator, engine)); },
    interceptTimeoutMs: h.interceptTimeoutMs ?? 20_000,
    confirmTimeoutMs: 20_000,
  });
  const engine: CoreEngine = new CoreEngine({
    modelsPath: p("model/models.json"), workDir: h.workDir ?? p("work"), sessionsRoot: p("sessions"), coordinator,
    emit: (e) => { events.push(e); h.onEvent?.(e, engine); },
    recordPiEventsPath: h.recordPiEventsPath,
  });
  return { engine, coordinator, events, sent };
}

/** 序号连续、恰好一个终止且在最后、首事件是 run.started 或 run.failed、全部符合 schema；返回类型列表 */
function checkStream(events: SequencedEvent[]): string[] {
  for (const e of events) expect(SequencedEventSchema.safeParse(e).success, JSON.stringify(e)).toBe(true);
  expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  expect(new Set(events.map((e) => e.sessionId))).toEqual(new Set(["s1"]));
  const terminals = events.filter((e) => TERMINAL.has(e.type));
  expect(terminals).toHaveLength(1);
  expect(events.at(-1)).toBe(terminals[0]);
  expect(["run.started", "run.failed"]).toContain(events[0]!.type);
  return events.map((e) => e.type);
}
const terminal = (events: SequencedEvent[]) => events.at(-1) as any;

describe.sequential("CoreEngine 运行", () => {
  it("纯文本：run.started(snapshot) → 文本 → run.settled，清理完成", async () => {
    const s = await serve([{ kind: "text", chunks: ["Hel", "lo"] }]);
    writeModels(s.baseUrl);
    const { engine, events, coordinator } = makeEngine();
    expect(engine.disposed).toBe(false);
    await engine.run(task());
    expect(checkStream(events)).toEqual(["run.started", "text.delta", "text.delta", "model.request.finished", "message.completed", "run.settled"]);
    expect((events[0] as any).snapshot).toEqual({ engine: { name: "pi-agent-core", version: "1.5.1" }, model: { provider: "fake", id: "fake-model" }, contextFiles: [{ repo: "alpha", path: "AGENTS.md", sourceCommit: "c1", sha256: sha("rule alpha") }] });
    expect((events[4] as any).text).toBe("Hello");
    expect(engine.disposed).toBe(true);
    expect(coordinator.pendingCount).toBe(0);
    expect(s.requests.length).toBe(1);
    expect(s.errors).toEqual([]);
  }, 10_000);

  it("系统提示词是 #16 的短文本加上下文文件；声明全部工具", async () => {
    const s = await serve([{ kind: "text", chunks: ["ok"] }]);
    writeModels(s.baseUrl);
    const { engine } = makeEngine();
    await engine.run(task());
    const req = s.requests[0] as { messages: { role: string; content: unknown }[]; tools: { function: { name: string } }[] };
    expect(req.messages[0]).toEqual({
      role: "system",
      content: `You are a coding agent working in the repository at ${p("work")}.\nUse the tools to inspect and change files; run commands with bash. Read before you edit.\nWhen the task is done, reply with a short summary of what you changed.\n\n<context-file repo="alpha" path="AGENTS.md" commit="c1">\nrule alpha\n</context-file>`,
    });
    expect(req.tools.map((t) => t.function.name)).toEqual(["read", "edit", "write", "bash", "search"]);
  }, 10_000);

  it("工具后继续回答：allow 时真实 bash 在临时目录产生 marker", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "echo hi > allow.marker" }, id: "call_1" }, { kind: "text", chunks: ["done"] }]);
    writeModels(s.baseUrl);
    const { engine, events, sent } = makeEngine();
    await engine.run(task());
    expect(checkStream(events)).toEqual(["run.started", "model.request.finished", "tool.started", "tool.finished", "text.delta", "model.request.finished", "message.completed", "run.settled"]);
    expect(events[2]).toMatchObject({ callId: "call_1", toolName: "bash" });
    expect(events[3]).toMatchObject({ callId: "call_1", isError: false });
    expect(sent.map((m) => m.type)).toEqual(["intercept_request"]);
    expect(readFileSync(p("work/allow.marker"), "utf8")).toBe("hi\n");
    expect(s.requests.length).toBe(2);
  }, 10_000);

  describe("工具未放行：无 marker，模型收到原因", () => {
    const cases: [string, Hooks, RegExp][] = [
      ["block", { onSend: (m, c) => m.type === "intercept_request" && c.respond({ type: "intercept_decision", requestId: "d", callId: m.callId, decision: "block", reason: "NO_TOUCH" }) }, /NO_TOUCH/],
      ["确认拒绝", {
        onSend: (m, c) => {
          if (m.type === "intercept_request") c.respond({ type: "intercept_decision", requestId: "d", callId: m.callId, decision: "confirm", reason: "needs human" });
          if (m.type === "confirm_request") c.respond({ type: "confirm_response", requestId: "c", confirmId: m.confirmId, approved: false, by: "tester", reason: "DENIED_BY_TESTER" });
        },
      }, /rejected by tester: DENIED_BY_TESTER/],
      ["拦截超时", { onSend: () => {}, interceptTimeoutMs: 100 }, /intercept timed out/],
    ];
    it.each(cases)("%s", async (_n, hooks, reason) => {
      const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "touch denied.marker" }, id: "call_1" }, { kind: "text", chunks: ["ok"] }]);
      writeModels(s.baseUrl);
      const { engine, events } = makeEngine(hooks);
      await engine.run(task());
      expect(checkStream(events).at(-1)).toBe("run.settled");
      expect(events.find((e) => e.type === "tool.finished")).toMatchObject({ isError: true });
      expect(existsSync(p("work/denied.marker"))).toBe(false);
      expect(lastReq(s)).toMatch(reason);
    }, 10_000);
  });

  it("重试后最终结束：中间失败不终止，只有一个 run.settled", async () => {
    const s = await serve([{ kind: "error", status: 500 }, { kind: "text", chunks: ["recovered"] }]);
    writeModels(s.baseUrl);
    const { engine, events } = makeEngine();
    await engine.run(task());
    expect(checkStream(events)).toEqual(["run.started", "model.request.finished", "text.delta", "model.request.finished", "message.completed", "run.settled"]);
    expect(s.requests.length).toBe(2);
  }, 10_000);

  it("重试耗尽：run.failed 带模型错误", async () => {
    const s = await serve([{ kind: "error", status: 500 }, { kind: "error", status: 500 }, { kind: "error", status: 500 }]);
    writeModels(s.baseUrl);
    const { engine, events } = makeEngine();
    await engine.run(task());
    expect(checkStream(events)).toEqual(["run.started", "model.request.finished", "model.request.finished", "model.request.finished", "run.failed"]);
    expect(terminal(events).reason).toMatch(/500/);
    expect(s.requests.length).toBe(3);
    expect(engine.disposed).toBe(true);
  }, 10_000);

  it("不可达：run.failed 带连接错误", async () => {
    const port = await new Promise<number>((ok) => { const srv = createServer().listen(0, "127.0.0.1", () => { const a = srv.address() as any; srv.close(() => ok(a.port)); }); });
    writeModels(`http://127.0.0.1:${port}/v1`);
    const { engine, events } = makeEngine();
    await engine.run(task());
    expect(checkStream(events)).toEqual(["run.started", "model.request.finished", "model.request.finished", "model.request.finished", "run.failed"]);
    expect(terminal(events).reason).toMatch(/ECONNREFUSED|Connection error/);
    expect(engine.disposed).toBe(true);
  }, 10_000);

  describe("初始化失败：只有 run.failed，没有 run.started", () => {
    it.each([
      ["模型不存在", task({ model: { provider: "fake", id: "nope" } }), /^model not found: fake\/nope$/],
      ["provider 不存在", task({ model: { provider: "nope", id: "fake-model" } }), /^model not found: nope\/fake-model$/],
      ["sessionDir present → not_implemented", task({ sessionDir: "run1" }), /not_implemented/],
    ])("%s", async (_n, t, reason) => {
      const s = await serve([]);
      writeModels(s.baseUrl);
      const { engine, events } = makeEngine();
      await engine.run(t);
      expect(checkStream(events)).toEqual(["run.failed"]);
      expect(terminal(events).reason).toMatch(reason);
      expect(s.requests.length).toBe(0);
      expect(engine.disposed).toBe(true);
    }, 10_000);

    it("密钥引用的环境变量缺失", async () => {
      delete process.env.FP_TEST_KEY;
      const s = await serve([]);
      writeModels(s.baseUrl);
      const { engine, events } = makeEngine();
      await engine.run(task());
      expect(checkStream(events)).toEqual(["run.failed"]);
      expect(terminal(events).reason).toBe("missing environment variable FP_TEST_KEY for provider fake");
      expect(s.requests.length).toBe(0);
    }, 10_000);
  });

  it("诊断录制来自 SDK 原始订阅，原始事件与密钥不经 emit 泄漏", async () => {
    mkdirSync(p("diag"));
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "echo hi" }, id: "call_1" }, { kind: "text", chunks: ["done"] }]);
    writeModels(s.baseUrl);
    const { engine, events } = makeEngine({ recordPiEventsPath: p("diag/raw.jsonl") });
    await engine.run(task());
    checkStream(events);
    const raw = readFileSync(p("diag/raw.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const types = raw.map((e) => e.type);
    for (const t of ["agent_start", "message_update", "tool_execution_start", "agent_end"]) expect(types).toContain(t);
    expect(types.at(-1)).toBe("agent_end"); // 关闭完成后录制完整
    const emitted = JSON.stringify(events);
    expect(emitted).not.toMatch(/assistantMessageEvent|agent_end|message_update|toolCallId/);
    expect(emitted).not.toContain(SECRET);
    expect(readFileSync(p("diag/raw.jsonl"), "utf8")).not.toContain(SECRET);
  }, 10_000);
});

// 作者 2026-11-29："运行结束时杀掉 bash 的整个进程组"（tools.md 1.2 后台进程）
describe.sequential("CoreEngine 运行结束时结束 bash 留下的进程组", () => {
  const BG = "sleep 30 & echo $! > bg.pid"; // 命令本身以 0 退出，后台 sleep 留着
  const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; } };
  const bgPid = () => Number(readFileSync(p("work/bg.pid"), "utf8"));

  it("自然结束：命令已正常退出，它留下的后台进程在 run.settled 之前被结束", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: BG }, id: "call_1" }, { kind: "text", chunks: ["done"] }]);
    writeModels(s.baseUrl);
    const order: string[] = [];
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, sig) => (sig === "SIGKILL" && pid < 0 && order.push(`kill ${pid}`), kill(pid, sig)));
    const { engine, events } = makeEngine({ onEvent: (e) => { if (e.type === "run.settled") order.push(e.type); } });
    await engine.run(task());
    expect(checkStream(events).at(-1)).toBe("run.settled");
    expect(events.find((e) => e.type === "tool.finished")).toMatchObject({ isError: false });
    // 终止事件之前发出整组 SIGKILL（组号 = bash 的 pid）；进程被系统回收稍后才完成
    expect(order).toEqual([expect.stringMatching(/^kill -\d+$/), "run.settled"]);
    await vi.waitFor(() => expect(gone(bgPid())).toBe(true), { timeout: 2000 });
  }, 10_000);

  it("取消：同样被结束", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: BG }, id: "call_1" }, { kind: "text", chunks: Array.from({ length: 20 }, (_, i) => `c${i} `), chunkDelayMs: 100 }]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    const { engine, events } = makeEngine({ onEvent: (e, en) => { if (e.type === "text.delta") cancel ??= en.cancel(); } });
    await engine.run(task());
    await cancel;
    expect(checkStream(events).at(-1)).toBe("run.cancelled");
    await vi.waitFor(() => expect(gone(bgPid())).toBe(true), { timeout: 2000 });
  }, 10_000);

  // 返修 2 小问题 1：某个组结束失败时其余照样尝试，全部尝试完再报第一个错误
  it("一个进程组结束失败：其余组仍被结束，run.failed 带清理原因", async () => {
    const cmd = (n: number) => `sleep 30 & echo $! > bg${n}.pid; echo $$ > pg${n}`; // $$ = bash 的 pid = 进程组号
    const s = await serve([
      { kind: "toolCall", name: "bash", args: { command: cmd(1) }, id: "call_1" },
      { kind: "toolCall", name: "bash", args: { command: cmd(2) }, id: "call_2" },
      { kind: "text", chunks: ["done"] },
    ]);
    writeModels(s.baseUrl);
    const pg = (n: number) => Number(readFileSync(p(`work/pg${n}`), "utf8"));
    const pid = (n: number) => Number(readFileSync(p(`work/bg${n}.pid`), "utf8"));
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((target, sig) => {
      if (sig === "SIGKILL" && target === -pg(1)) throw Object.assign(new Error("kill EIO"), { code: "EIO" }); // ESRCH/EPERM 视为已结束，注入别的错误
      return kill(target, sig);
    });
    const { engine, events } = makeEngine();
    await expect(engine.run(task())).rejects.toThrow(/cleanup failed: kill EIO/);
    expect(checkStream(events).at(-1)).toBe("run.failed");
    expect(terminal(events).reason).toBe("cleanup failed: kill EIO");
    try {
      await vi.waitFor(() => expect(gone(pid(2))).toBe(true), { timeout: 2000 });
      expect(gone(pid(1))).toBe(false); // 注入失败的那个组确实没被结束
    } finally {
      kill(-pg(1), "SIGKILL");
    }
  }, 10_000);

  // 作者 2026-11-29："EPERM 维持现状，加个小测试"：macOS 对成员都是僵尸的组返回 EPERM，视为已结束
  it("某个进程组结束时得到 EPERM：不算清理失败，run.settled，其余组仍被结束", async () => {
    const cmd = (n: number) => `sleep 30 & echo $! > bg${n}.pid; echo $$ > pg${n}`;
    const s = await serve([
      { kind: "toolCall", name: "bash", args: { command: cmd(1) }, id: "call_1" },
      { kind: "toolCall", name: "bash", args: { command: cmd(2) }, id: "call_2" },
      { kind: "text", chunks: ["done"] },
    ]);
    writeModels(s.baseUrl);
    const pg = (n: number) => Number(readFileSync(p(`work/pg${n}`), "utf8"));
    const pid = (n: number) => Number(readFileSync(p(`work/bg${n}.pid`), "utf8"));
    const kill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((target, sig) => {
      if (sig === "SIGKILL" && target === -pg(1)) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      return kill(target, sig);
    });
    const { engine, events } = makeEngine();
    try {
      await engine.run(task());
      expect(checkStream(events).at(-1)).toBe("run.settled");
      expect(JSON.stringify(events)).not.toContain("cleanup failed");
      expect(engine.disposed).toBe(true);
      await vi.waitFor(() => expect(gone(pid(2))).toBe(true), { timeout: 2000 });
    } finally {
      kill(-pg(1), "SIGKILL");
    }
  }, 10_000);

  // 返修 2 小问题 2：等 agent 停下超过清理时限，进程组也已结束
  it("等 agent 停下超过 5 秒清理时限：run.failed 带超时原因，进程组仍被结束", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: BG }, id: "call_1" }, { kind: "text", chunks: ["done"] }]);
    writeModels(s.baseUrl);
    vi.spyOn(Agent.prototype, "waitForIdle").mockImplementation(() => new Promise<void>(() => {}));
    const { engine, events } = makeEngine();
    await expect(engine.run(task())).rejects.toThrow(/timed out/);
    expect(terminal(events).reason).toMatch(/^cleanup failed: timed out/);
    await vi.waitFor(() => expect(gone(bgPid())).toBe(true), { timeout: 2000 });
  }, 15_000);

  it("模型最终失败：同样被结束", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: BG }, id: "call_1" }, { kind: "error", status: 401 }]);
    writeModels(s.baseUrl);
    const { engine, events } = makeEngine();
    await engine.run(task());
    expect(checkStream(events).at(-1)).toBe("run.failed");
    await vi.waitFor(() => expect(gone(bgPid())).toBe(true), { timeout: 2000 });
  }, 10_000);
});

describe.sequential("CoreEngine 取消", () => {
  const SLOW: ScriptedTurn = { kind: "text", chunks: Array.from({ length: 20 }, (_, i) => `c${i} `), chunkDelayMs: 100 };

  async function expectCancelled(engine: CoreEngine, events: SequencedEvent[], coordinator: Coordinator) {
    expect(checkStream(events).at(-1)).toBe("run.cancelled");
    expect(engine.disposed).toBe(true);
    expect(coordinator.pendingCount).toBe(0);
  }

  it("慢流中取消：连接被关闭，不再有请求", async () => {
    const s = await serve([SLOW]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    const { engine, events, coordinator } = makeEngine({ onEvent: (e, en) => { if (e.type === "text.delta") cancel ??= en.cancel(); } });
    const t0 = Date.now();
    await engine.run(task());
    await cancel;
    expect(Date.now() - t0).toBeLessThan(1500);
    await expectCancelled(engine, events, coordinator);
    expect(events.some((e) => e.type === "message.completed")).toBe(false);
    const types = events.map((e) => e.type);
    const i = events.findIndex((e) => e.type === "model.request.finished");
    expect(events[i]).toMatchObject({ stopReason: "aborted" });
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(types.indexOf("run.cancelled"));
    expect(types.filter((t) => t === "model.request.finished")).toHaveLength(1);
    await vi.waitFor(() => expect(s.stats.inFlight).toBe(0));
    expect(s.requests.length).toBe(1);
  }, 10_000);

  it("等待拦截决定时取消：等待被释放，工具不执行", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "touch wait.marker" }, id: "call_1" }, { kind: "text", chunks: ["never"] }]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    const { engine, events, coordinator } = makeEngine({ onSend: (m, _c, en) => { if (m.type === "intercept_request") cancel = en.cancel(); } });
    const t0 = Date.now();
    await engine.run(task());
    await cancel;
    expect(Date.now() - t0).toBeLessThan(3000); // 远小于 20 秒拦截超时
    await expectCancelled(engine, events, coordinator);
    expect(existsSync(p("work/wait.marker"))).toBe(false);
    expect(s.requests.length).toBe(1);
  }, 10_000);

  it("等待确认时取消：等待被释放，工具不执行", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "touch confirm.marker" }, id: "call_1" }, { kind: "text", chunks: ["never"] }]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    const { engine, events, coordinator, sent } = makeEngine({
      onSend: (m, c, en) => {
        if (m.type === "intercept_request") c.respond({ type: "intercept_decision", requestId: "d", callId: m.callId, decision: "confirm", reason: "ask" });
        if (m.type === "confirm_request") cancel = en.cancel();
      },
    });
    const t0 = Date.now();
    await engine.run(task());
    await cancel;
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(sent.map((m) => m.type)).toEqual(["intercept_request", "confirm_request"]);
    await expectCancelled(engine, events, coordinator);
    expect(existsSync(p("work/confirm.marker"))).toBe(false);
  }, 10_000);

  it("正在运行的延迟 marker 工具被取消：过了原定时间仍无副作用", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "sleep 1 && touch late.marker" }, id: "call_1" }, { kind: "text", chunks: ["never"] }]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    let started = 0;
    const { engine, events, coordinator } = makeEngine({
      onEvent: (e, en) => { if (e.type === "tool.started") { started = Date.now(); setTimeout(() => (cancel = en.cancel()), 300); } },
    });
    await engine.run(task());
    await cancel;
    await expectCancelled(engine, events, coordinator);
    expect(Date.now() - started).toBeLessThan(1000); // 没有等工具自己结束
    await new Promise((r) => setTimeout(r, Math.max(0, started + 1600 - Date.now())));
    expect(existsSync(p("work/late.marker"))).toBe(false);
    expect(s.requests.length).toBe(1);
  }, 10_000);

  it("取消幂等：未运行时无操作；并发重复取消只有一个终止；结束后再取消不再发事件", async () => {
    const s = await serve([SLOW]);
    writeModels(s.baseUrl);
    const cancels: Promise<void>[] = [];
    const { engine, events, coordinator } = makeEngine({ onEvent: (e, en) => { if (e.type === "text.delta" && !cancels.length) cancels.push(en.cancel(), en.cancel()); } });
    await engine.cancel(); // idle
    expect(events).toEqual([]);
    const run = engine.run(task());
    await Promise.all([run, ...cancels]);
    expect(cancels).toHaveLength(2);
    await expectCancelled(engine, events, coordinator);
    const n = events.length;
    await engine.cancel();
    expect(events.length).toBe(n);
  }, 10_000);

  it("结束竞态：在最终文本或终止事件处取消，仍只有一个终止且不被覆盖", async () => {
    for (const at of ["message.completed", "run.settled"]) {
      const s = await serve([{ kind: "text", chunks: ["fin"] }]);
      writeModels(s.baseUrl);
      let cancel: Promise<void> | undefined;
      const { engine, events } = makeEngine({ onEvent: (e, en) => { if (e.type === at) cancel ??= en.cancel(); } });
      await engine.run(task());
      await cancel;
      const types = checkStream(events);
      expect(["run.settled", "run.cancelled"]).toContain(types.at(-1));
      if (at === "run.settled") expect(types.at(-1)).toBe("run.settled");
      expect(engine.disposed).toBe(true);
    }
  }, 10_000);
});

describe.sequential("CoreEngine 清理失败", () => {
  // 读端在 run.started 时关闭：此时写端已打开、还没有任何录制写入（同步回调，早于 prompt），之后的写入都得到 EPIPE
  it("录制关闭失败：同一发布器发一次带清理原因的 run.failed，run 拒绝，disposed=false", async () => {
    const s = await serve([{ kind: "text", chunks: ["ok"] }]);
    writeModels(s.baseUrl);
    const idle = vi.spyOn(Agent.prototype, "waitForIdle");
    const reader = fifoReader(p("raw.fifo"));
    const { engine, events } = makeEngine({ recordPiEventsPath: p("raw.fifo"), onEvent: (e) => { if (e.type === "run.started") closeSync(reader); } });
    await expect(engine.run(task())).rejects.toThrow(/cleanup/);
    expect(checkStream(events).at(-1)).toBe("run.failed");
    expect(terminal(events).reason).toMatch(/^cleanup failed: .*EPIPE/);
    expect(engine.disposed).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
  }, 10_000);

  // core 的 abort() 是同步的；抛错时工具不会被中止，等空闲要等工具自己结束、模型回完下一轮
  it("abort 抛错：后续步骤照常执行（等空闲、关闭录制），run.failed 带第一个错误", async () => {
    const s = await serve([{ kind: "toolCall", name: "bash", args: { command: "sleep 1 && touch late.marker" }, id: "call_1" }, { kind: "text", chunks: ["never"] }]);
    writeModels(s.baseUrl);
    vi.spyOn(Agent.prototype, "abort").mockImplementation(() => { throw new Error("ABORT_BOOM"); });
    const idle = vi.spyOn(Agent.prototype, "waitForIdle");
    let cancel: Promise<void> | undefined;
    const { engine, events } = makeEngine({
      onEvent: (e, en) => { if (e.type === "tool.started") setTimeout(() => (cancel = en.cancel()), 300); },
    });
    await expect(engine.run(task())).rejects.toThrow(/cleanup failed: ABORT_BOOM/);
    await expect(cancel).rejects.toThrow(/ABORT_BOOM/);
    expect(checkStream(events).at(-1)).toBe("run.failed");
    expect(terminal(events).reason).toBe("cleanup failed: ABORT_BOOM");
    expect(engine.disposed).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
  }, 10_000);

  // 启动失败时没有录制写入，诊断文件注入不出清理失败：改让清理第一步抛错
  it("启动失败后清理也失败：reason 同时保留清理原因与原失败原因", async () => {
    const s = await serve([]);
    writeModels(s.baseUrl);
    const { engine, events, coordinator } = makeEngine();
    vi.spyOn(coordinator, "cancelAll").mockImplementation(() => { throw new Error("CANCEL_BOOM"); });
    await expect(engine.run(task({ model: { provider: "fake", id: "nope" } }))).rejects.toThrow(/cleanup failed/);
    expect(checkStream(events)).toEqual(["run.failed"]);
    expect(terminal(events).reason).toMatch(/^cleanup failed: CANCEL_BOOM; run failed: model not found: fake\/nope$/);
    expect(engine.disposed).toBe(false);
  }, 10_000);

  it("steer：run.started 之前回 not_running；送达报告给出之后（终止事件时与结束后）回 run_finished", async () => {
    const s = await serve([{ kind: "text", chunks: ["ok"] }]);
    writeModels(s.baseUrl);
    const codes: string[] = [];
    const { engine, events } = makeEngine({ onEvent: (e, en) => { if (e.type === "run.settled") codes.push(en.steer("STEER_CLEANUP")); } });
    codes.push(engine.steer("STEER_BEFORE"));
    const run = engine.run(task());
    codes.push(engine.steer("STEER_STARTING")); // Agent 还没建好
    await run;
    codes.push(engine.steer("STEER_AFTER"));
    expect(codes).toEqual(["not_running", "not_running", "run_finished", "run_finished"]);
    expect(events.some((e) => e.type === "steer.undelivered")).toBe(false);
    expect(JSON.stringify(s.requests)).not.toContain("STEER_");
  }, 10_000);

  it("第二次 run 返回被拒绝的 promise，不同步抛错，也不影响第一次", async () => {
    const s = await serve([{ kind: "text", chunks: ["ok"] }]);
    writeModels(s.baseUrl);
    const { engine, events } = makeEngine();
    const first = engine.run(task());
    let second: Promise<void> | undefined;
    expect(() => (second = engine.run(task()))).not.toThrow();
    await expect(second).rejects.toThrow(/only one task/);
    await first;
    expect(checkStream(events).at(-1)).toBe("run.settled");
  }, 10_000);

  it("清理超过 5 秒：run.failed 带超时原因，cancel 与 run 都拒绝，disposed=false", async () => {
    const s = await serve([{ kind: "text", chunks: Array.from({ length: 10 }, (_, i) => `c${i}`), chunkDelayMs: 100 }]);
    writeModels(s.baseUrl);
    vi.spyOn(Agent.prototype, "waitForIdle").mockImplementation(() => new Promise<void>(() => {})); // 等空闲永不返回
    let cancel: Promise<void> | undefined;
    const { engine, events } = makeEngine({ onEvent: (e, en) => { if (e.type === "text.delta") cancel ??= en.cancel(); } });
    const t0 = Date.now();
    const run = engine.run(task());
    await expect(run).rejects.toThrow(/timed out/);
    await expect(cancel).rejects.toThrow(/timed out/);
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(5000);
    expect(elapsed).toBeLessThan(7000);
    expect(checkStream(events).at(-1)).toBe("run.failed");
    expect(terminal(events).reason).toMatch(/cleanup.*timed out/);
    expect(engine.disposed).toBe(false);
  }, 15_000);

  it("prompt 永不返回且等空闲挂起：cancel 后仍在时限内 run.failed，run 与 cancel 都拒绝", async () => {
    const s = await serve([]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    // prompt 已开始、永不返回时再取消（在 run.started 处取消会跳过 prompt，测不到这条路径）
    vi.spyOn(Agent.prototype, "prompt").mockImplementation(() => { setTimeout(() => (cancel = engine.cancel()), 50); return new Promise<void>(() => {}); });
    vi.spyOn(Agent.prototype, "waitForIdle").mockImplementation(() => new Promise<void>(() => {}));
    const { engine, events } = makeEngine();
    const t0 = Date.now();
    const run = engine.run(task());
    await expect(run).rejects.toThrow(/timed out/);
    await expect(cancel).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(7000);
    expect(checkStream(events)).toEqual(["run.started", "run.failed"]);
    expect(terminal(events).reason).toMatch(/cleanup.*timed out/);
    expect(engine.disposed).toBe(false);
  }, 15_000);

  it("prompt 永不返回但清理成功：run 与 cancel 都 resolve，只有一个 run.cancelled", async () => {
    const s = await serve([]);
    writeModels(s.baseUrl);
    let cancel: Promise<void> | undefined;
    // prompt 已开始、永不返回时再取消（在 run.started 处取消会跳过 prompt，测不到这条路径）
    vi.spyOn(Agent.prototype, "prompt").mockImplementation(() => { setTimeout(() => (cancel = engine.cancel()), 50); return new Promise<void>(() => {}); });
    const { engine, events, coordinator } = makeEngine();
    await engine.run(task());
    await cancel;
    expect(cancel).toBeDefined();
    expect(checkStream(events)).toEqual(["run.started", "run.cancelled"]);
    expect(engine.disposed).toBe(true);
    expect(coordinator.pendingCount).toBe(0);
  }, 10_000);
});

describe.sequential("CoreEngine 规则来源（T1 验收 11）", () => {
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: p("work"), env, encoding: "utf8" }).trim();

  it("修改任务分支后启动两次独立引擎：规则不变，两次 snapshot 哈希相同且等于基准引用内容", async () => {
    const BASE_RULE = "# base rule\n只信任基准引用\n";
    git("init", "-q", "-b", "main");
    git("config", "user.name", "t"); git("config", "user.email", "t@t"); git("config", "commit.gpgsign", "false");
    writeFileSync(p("work/AGENTS.md"), BASE_RULE);
    git("add", "-A"); git("commit", "-qm", "base");
    git("checkout", "-q", "-b", "task");
    writeFileSync(p("work/AGENTS.md"), "TASK_BRANCH_RULE 改过的规则\n");
    git("commit", "-qam", "task edit");
    writeFileSync(p("work/AGENTS.md"), "UNCOMMITTED_RULE\n");

    const s = await serve([{ kind: "text", chunks: ["a"] }, { kind: "text", chunks: ["b"] }]);
    writeModels(s.baseUrl);
    const snapshots = [];
    for (let i = 0; i < 2; i++) {
      const contextFiles = await readGitContextFiles([{ repo: "repo", repoDir: p("work"), baseRef: "refs/heads/main", paths: ["AGENTS.md"] }]);
      expect(contextFiles.map((f) => f.content)).toEqual([BASE_RULE]);
      const { engine, events } = makeEngine({ workDir: p("work") });
      await engine.run(task({ contextFiles }));
      expect(checkStream(events).at(-1)).toBe("run.settled");
      snapshots.push((events[0] as any).snapshot.contextFiles);
    }
    expect(snapshots[0]).toEqual(snapshots[1]);
    expect(snapshots[0]).toEqual([{ repo: "repo", path: "AGENTS.md", sourceCommit: git("rev-parse", "main"), sha256: sha(execFileSync("git", ["show", "main:AGENTS.md"], { cwd: p("work"), env, encoding: "utf8" })) }]);
    for (const r of s.requests) {
      expect(JSON.stringify(r)).toContain("只信任基准引用");
      expect(JSON.stringify(r)).not.toMatch(/TASK_BRANCH_RULE|UNCOMMITTED_RULE/);
    }
  }, 15_000);
});
