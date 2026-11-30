import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { expect, it } from "vitest";
import { createSteerLedger } from "../../packages/engine-runner/src/steer-ledger.js";

// T24-1 性质测试：真实 Agent（未修改）+ runner 的送达记账（packages/engine-runner/src/steer-ledger.ts，T24-3 起测的是产品代码本身）。
// 设计见 steer-state-machine.md 第 4 节；所有时刻都在受控回调里同步触发，不用真实时间。
// T24-3 起按请求三分类（作者 2026-11-29："送达定义统一为三类，每条插话恰好属于其一"）：
// delivered＝出现在某次请求中且该请求得到回应；queued＝从未进入请求；no_response＝进入过请求但都没有回应。
// 未被接受的插话（运行前 not_running、运行后 run_finished）不进入三分类。

type Outcome = "delivered" | "queued" | "no_response" | "not_running" | "run_finished";

const HOOKS = [
  "idleBefore", "start", "msgUpdate", "toolRunning", "betweenToolSettles", "beforeToolCall", "afterToolCall",
  "finishTurn", "turnEnd", "prepareNextTurn", "prepareRequest", "steerMessageEnd", "agentEnd", "idleAfter",
] as const;
type Hook = (typeof HOOKS)[number];
type Turn = { kind: "text" } | { kind: "error" } | { kind: "tools"; n: number; keys: number[] };
type Action = { turn: number; at: Hook; what: "steer" | "steer2" | "abort" };
type Scenario = {
  script: Turn[]; actions: Action[]; steeringMode: "all" | "one-at-a-time";
  toolExecution: "parallel" | "sequential"; finishTurnEndAt: number | null;
};

const turnArb: fc.Arbitrary<Turn> = fc.oneof(
  // error 权重低：它让运行立即结束，权重相同时送达的插话会少到原来的三分之一
  { arbitrary: fc.constant({ kind: "text" as const }), weight: 3 },
  { arbitrary: fc.constant({ kind: "error" as const }), weight: 1 }, // 模型出错：core 硬退出，不再取队列（steer-state-machine.md V2）
  { arbitrary: fc.record({ kind: fc.constant("tools" as const), n: fc.integer({ min: 1, max: 3 }), keys: fc.array(fc.nat(9), { minLength: 3, maxLength: 3 }) }), weight: 3 },
);
const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  script: fc.array(turnArb, { minLength: 1, maxLength: 6 }),
  actions: fc.array(fc.record({ turn: fc.nat(3), at: fc.constantFrom(...HOOKS), what: fc.constantFrom("steer" as const, "steer2" as const, "abort" as const) }), { maxLength: 8 }),
  steeringMode: fc.constantFrom("all" as const, "one-at-a-time" as const),
  toolExecution: fc.constantFrom("parallel" as const, "sequential" as const),
  finishTurnEndAt: fc.option(fc.nat(6)),
});

type Req = { users: string[]; reply: Promise<AssistantMessage>; run: 1 | 2 };
const userText = (m: AgentMessage) =>
  m.role !== "user" ? undefined : typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
const flush = () => new Promise((r) => setImmediate(r));

async function runScenario(sc: Scenario) {
  const faux = createFauxCore({});
  const model = faux.getModel();
  const reqs: Req[] = [];
  let run: 1 | 2 = 1;
  const streamFn: typeof faux.streamSimple = (m, ctx, o) => {
    const s = faux.streamSimple(m, ctx, o);
    reqs.push({ users: ctx.messages.map((x) => userText(x as AgentMessage)).filter((t): t is string => t !== undefined), reply: s.result(), run });
    if (faux.getPendingResponseCount() === 0) faux.appendResponses([fauxAssistantMessage("done")]); // steer 带来额外回合
    return s;
  };

  // 受控时刻：action 只在 run 1 中、当前请求序号（0 起；首个请求发出前也算 0）等于 turn 时，于该钩子第一次出现处同步执行一次
  const fired = new Set<number>();
  const steers: { text: string; at: Hook }[] = [];
  let abortFired = false;
  let finishTurnEnded = false;
  const outcomes = new Map<string, Outcome[]>();
  let agent!: Agent;
  const ledger = createSteerLedger();
  const cur = () => Math.max(0, reqs.length - 1);
  const fire = (at: Hook) => {
    if (run !== 1) return;
    sc.actions.forEach((a, i) => {
      if (fired.has(i) || a.at !== at || (!at.startsWith("idle") && a.turn !== cur())) return;
      fired.add(i);
      HIT.add(at);
      if (a.what === "abort") { abortFired = true; agent.abort(); return; }
      for (let k = a.what === "steer2" ? 2 : 1; k > 0; k--) {
        const text = `S${steers.length + 1}`;
        steers.push({ text, at });
        const r = ledger.steer(text);
        if (r !== "ok") outcomes.set(text, [...(outcomes.get(text) ?? []), r]);
      }
    });
  };

  // 并行时所有工具都开始后，按生成的顺序逐个放行；顺序时开始即放行
  let batch: string[] = [];
  let batchKeys: number[] = [];
  let pendingKeys: number[] = [];
  const gates = new Map<string, () => void>();
  const started = new Set<string>();
  const drive = async (ids: string[]) => {
    for (const id of ids) { fire("betweenToolSettles"); gates.get(id)?.(); await flush(); }
  };
  const tool: AgentTool = {
    name: "t", label: "t", description: "t", parameters: { type: "object", properties: {} },
    execute: async (id, _args, signal) => {
      fire("toolRunning");
      const gate = new Promise<void>((r) => gates.set(id, r));
      const aborted = new Promise<void>((r) => (signal?.aborted ? r() : signal?.addEventListener("abort", () => r(), { once: true })));
      started.add(id);
      if (sc.toolExecution === "sequential") void drive([id]);
      else if (batch.every((b) => started.has(b))) void drive(batch.map((b, i) => [b, batchKeys[i]] as const).sort((x, y) => x[1] - y[1]).map(([b]) => b));
      await Promise.race([gate, aborted]);
      return { content: [{ type: "text", text: signal?.aborted ? "aborted" : "ok" }], details: {} };
    },
  };

  agent = new Agent({
    streamFn: ledger.wrap(streamFn),
    initialState: { model, tools: [tool] },
    steeringMode: sc.steeringMode,
    toolExecution: sc.toolExecution,
    beforeToolCall: async () => { fire("beforeToolCall"); return undefined; },
    afterToolCall: async () => { fire("afterToolCall"); return undefined; },
    finishTurn: async () => {
      fire("finishTurn");
      if (run === 1 && sc.finishTurnEndAt === cur()) { finishTurnEnded = true; return { action: "end" }; }
      return undefined;
    },
    prepareNextTurn: async () => { fire("prepareNextTurn"); return undefined; },
    prepareRequest: async () => { fire("prepareRequest"); return undefined; },
  });
  agent.subscribe((e) => {
    if (e.type === "agent_start") fire("start");
    else if (e.type === "message_update") fire("msgUpdate");
    else if (e.type === "turn_end") fire("turnEnd");
    else if (e.type === "agent_end") fire("agentEnd");
    else if (e.type === "message_end") {
      if (steers.some((s) => s.text === userText(e.message))) fire("steerMessageEnd");
      if (e.message.role === "assistant") {
        batch = e.message.content.flatMap((c) => (c.type === "toolCall" ? [c.id] : []));
        batchKeys = pendingKeys;
        pendingKeys = [];
      }
    }
  });

  let id = 0;
  faux.setResponses(sc.script.map((t) => {
    if (t.kind === "text") return fauxAssistantMessage("text");
    if (t.kind === "error") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted model error" });
    const calls = Array.from({ length: t.n }, () => fauxToolCall("t", {}, { id: `c${++id}` }));
    // 工厂在请求发出时调用，早于这条回复的 message_end：把本回合的完成顺序键交给 batchKeys
    return () => { pendingKeys = t.keys.slice(0, t.n); return fauxAssistantMessage(calls, { stopReason: "toolUse" }); };
  }));

  // 与 core-engine.ts 相同的用法：start → prompt → 返回后 settle（清空 core 队列并给出两类未送达）
  const runTask = async (prompt: string) => {
    ledger.start(agent);
    await agent.prompt(prompt); // 模型出错与中止都 resolve，不抛
    return ledger.settle();
  };
  fire("idleBefore");
  const u1 = await runTask("P");
  fire("idleAfter");
  for (const { text: t } of steers) if (!outcomes.has(t)) outcomes.set(t, [u1.queued.includes(t) ? "queued" : u1.noResponse.includes(t) ? "no_response" : "delivered"]);
  const afterRun1 = { queued: agent.hasQueuedMessages(), undelivered: u1 };

  run = 2; // 下一个任务：未送达的插话不能拼进它的请求（Review Focus 1）
  faux.setResponses([fauxAssistantMessage("done2")]);
  const u2 = await runTask("P2");
  const afterRun2 = { queued: agent.hasQueuedMessages(), undelivered: u2 };

  const replies = await Promise.all(reqs.map((r) => r.reply));
  return { reqs, replies, steers, outcomes, afterRun1, afterRun2, abortFired, finishTurnEnded };
}

function check(sc: Scenario, r: Awaited<ReturnType<typeof runScenario>>) {
  const ok = (i: number) => r.replies[i].stopReason !== "aborted" && r.replies[i].stopReason !== "error";
  const run1Error = r.reqs.some((q, i) => q.run === 1 && r.replies[i].stopReason === "error");
  const order = new Map(r.steers.map((s, i) => [s.text, i]));
  const { queued, noResponse } = r.afterRun1.undelivered;
  // 作者补充 2：两条事件的 texts 无交集，并集等于全部未送达的插话（各自不重复）
  expect(queued.filter((t) => noResponse.includes(t)), "P1 queued 与 no_response 无交集").toEqual([]);
  expect(new Set([...queued, ...noResponse]).size, "P1 未送达不重复").toBe(queued.length + noResponse.length);
  for (const t of [...queued, ...noResponse]) expect(["not_running", "run_finished"], `P1 ${t} 是被接受的插话`).not.toContain(r.outcomes.get(t)?.[0]);
  for (const { text, at } of r.steers) {
    const o = r.outcomes.get(text) ?? [];
    expect(o, `P1 ${text} 恰好一个结局`).toHaveLength(1);
    const outcome = o[0];
    SEEN.add(outcome!);
    const run1 = r.reqs.map((q, i) => [q, i] as const).filter(([q]) => q.run === 1 && q.users.includes(text));
    // 三分类按请求定义（P3–P5），与会话记录无关
    expect(outcome === "delivered", `P3 ${text}：已送达 ⇔ 某次带着它的请求得到回应`).toBe(run1.some(([, i]) => ok(i)));
    if (outcome === "queued" || outcome === "not_running" || outcome === "run_finished")
      expect(r.reqs.some((q) => q.users.includes(text)), `P4 ${text} 不在任何请求（含下一个任务）`).toBe(false);
    if (outcome === "no_response") expect(run1.length > 0 && !run1.some(([, i]) => ok(i)), `P5 ${text}`).toBe(true);
    if (at === "idleBefore") expect(outcome, `运行前插话 ${text}`).toBe("not_running");
    if (at === "idleAfter") expect(outcome, `运行后插话 ${text}`).toBe("run_finished");
    // P10：没有 abort、没有模型出错、没有 finishTurn→end 时，运行中（agent_end 之前）插的话都送达。
    // 模型出错与 abort 同属硬退出（agent-loop.js:148-158 先调 finishTurn、发 turn_end，再不取队列就返回；V2），见下方固定用例
    if (!r.abortFired && !run1Error && !r.finishTurnEnded && !["idleBefore", "idleAfter", "agentEnd"].includes(at)) expect(outcome, `P10 ${text}@${at}`).toBe("delivered");
  }
  let prev = new Set<string>();
  for (const [i, q] of r.reqs.entries()) {
    const ss = q.users.filter((u) => order.has(u));
    expect(new Set(ss).size, `P2 请求 ${i} 不重复`).toBe(ss.length);
    expect(ss.map((s) => order.get(s)!), `P7 请求 ${i} FIFO`).toEqual([...ss].map((s) => order.get(s)!).sort((a, b) => a - b));
    for (const s of prev) expect(ss, `P6 请求 ${i} 单调`).toContain(s);
    if (sc.steeringMode === "one-at-a-time") expect(ss.filter((s) => !prev.has(s)).length, `P8 请求 ${i}`).toBeLessThanOrEqual(1);
    prev = new Set(ss);
  }
  expect([r.afterRun1.queued, r.afterRun2.queued, r.afterRun2.undelivered], "P9 收尾后 core 队列为空，下一个任务没有遗留").toEqual([false, false, { queued: [], noResponse: [] }]);
}

const SEED = 20261129;
const HIT = new Set<Hook>(); // 实际执行过 action 的钩子时刻（seed 固定，结果确定）
const SEEN = new Set<Outcome>(); // 实际出现过的结局

it("every steer is delivered exactly once or reported, and never leaks into the next task (fast-check)", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, async (sc) => check(sc, await runScenario(sc))), { numRuns: 300, seed: SEED });
  expect(HOOKS.filter((h) => !HIT.has(h)), "14 个钩子时刻都要真正触发过 action").toEqual([]);
  expect([...SEEN].sort(), "五种结局都真正出现过").toEqual(["delivered", "no_response", "not_running", "queued", "run_finished"]);
}, 120_000);

// 加入 error 轮后（三种轮次等权重时）seed 20261129 找到的反例（当时 P10 未排除模型出错）：出错回合的 finishTurn 里插话，
// core 硬退出不取队列 → 记账报 undelivered（T24-3 起为 queued），且不进下一个任务的请求。固定下来，验证 V2 窗口被记账接住。
it("steer during finishTurn of a model-error turn is reported undelivered and does not leak (frozen counterexample)", async () => {
  const sc: Scenario = {
    script: [{ kind: "error" }, { kind: "tools", n: 1, keys: [0, 0, 0] }],
    actions: [{ turn: 0, at: "finishTurn", what: "steer" }],
    steeringMode: "all", toolExecution: "parallel", finishTurnEndAt: null,
  };
  const r = await runScenario(sc);
  expect(r.replies.map((x) => x.stopReason)).toEqual(["error", "stop"]);
  expect(r.outcomes.get("S1")).toEqual(["queued"]);
  expect(r.reqs.some((q) => q.users.includes("S1"))).toBe(false);
  check(sc, r);
});
