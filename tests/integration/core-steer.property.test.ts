import { Agent, type AgentMessage, type AgentTool } from "@earendil-works/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import fc from "fast-check";
import { expect, it } from "vitest";

// T24-1 性质测试：真实 Agent（未修改）+ 测试内记账函数（steer-state-machine.md 3.3，作者推荐的 #6/#7 选择）。
// 设计见同文第 4 节；所有时刻都在受控回调里同步触发，不用真实时间。

type Outcome = "delivered" | "undelivered" | "in-transcript-unanswered" | "not-running";

/** 3.3 的记账：与 T24-3 runner 的补充同逻辑（那里会在 core-engine.ts 里另写一份） */
function createSteerLedger(agent: Agent, report: (m: AgentMessage, o: Outcome) => void) {
  let running = false;
  const queued = new Set<AgentMessage>(); // 已调用 steer()，还没出现 message_end
  const inCtx = new Set<AgentMessage>(); // 已写入会话记录，等带着它的请求正常返回
  agent.subscribe((e) => {
    if (e.type !== "message_end") return;
    if (queued.delete(e.message)) return void inCtx.add(e.message);
    if (e.message.role === "assistant" && e.message.stopReason !== "aborted" && e.message.stopReason !== "error") {
      for (const m of inCtx) report(m, "delivered");
      inCtx.clear();
    }
  });
  return {
    steer(m: AgentMessage) {
      if (!running) return report(m, "not-running");
      queued.add(m);
      agent.steer(m);
    },
    async run(prompt: string) {
      running = true;
      try { await agent.prompt(prompt); } finally {
        running = false;
        for (const m of queued) report(m, "undelivered");
        for (const m of inCtx) report(m, "in-transcript-unanswered");
        queued.clear(); inCtx.clear();
        agent.clearSteeringQueue();
      }
    },
    get size() { return queued.size + inCtx.size; },
  };
}

const HOOKS = [
  "idleBefore", "start", "msgUpdate", "toolRunning", "betweenToolSettles", "beforeToolCall", "afterToolCall",
  "finishTurn", "turnEnd", "prepareNextTurn", "prepareRequest", "steerMessageEnd", "agentEnd", "idleAfter",
] as const;
type Hook = (typeof HOOKS)[number];
type Turn = { kind: "text" } | { kind: "tools"; n: number; keys: number[] };
type Action = { turn: number; at: Hook; what: "steer" | "steer2" | "abort" };
type Scenario = {
  script: Turn[]; actions: Action[]; steeringMode: "all" | "one-at-a-time";
  toolExecution: "parallel" | "sequential"; finishTurnEndAt: number | null;
};

const turnArb: fc.Arbitrary<Turn> = fc.oneof(
  fc.constant({ kind: "text" as const }),
  fc.record({ kind: fc.constant("tools" as const), n: fc.integer({ min: 1, max: 3 }), keys: fc.array(fc.nat(9), { minLength: 3, maxLength: 3 }) }),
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
  let ledger!: ReturnType<typeof createSteerLedger>;
  const cur = () => Math.max(0, reqs.length - 1);
  const fire = (at: Hook) => {
    if (run !== 1) return;
    sc.actions.forEach((a, i) => {
      if (fired.has(i) || a.at !== at || (!at.startsWith("idle") && a.turn !== cur())) return;
      fired.add(i);
      if (a.what === "abort") { abortFired = true; agent.abort(); return; }
      for (let k = a.what === "steer2" ? 2 : 1; k > 0; k--) {
        const text = `S${steers.length + 1}`;
        steers.push({ text, at });
        ledger.steer({ role: "user", content: text, timestamp: 0 });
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
    streamFn,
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
  ledger = createSteerLedger(agent, (m, o) => {
    const t = userText(m)!;
    outcomes.set(t, [...(outcomes.get(t) ?? []), o]);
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
    const calls = Array.from({ length: t.n }, () => fauxToolCall("t", {}, { id: `c${++id}` }));
    // 工厂在请求发出时调用，早于这条回复的 message_end：把本回合的完成顺序键交给 batchKeys
    return () => { pendingKeys = t.keys.slice(0, t.n); return fauxAssistantMessage(calls, { stopReason: "toolUse" }); };
  }));

  fire("idleBefore");
  await ledger.run("P");
  fire("idleAfter");
  const afterRun1 = { queued: agent.hasQueuedMessages(), ledger: ledger.size, transcript: agent.state.messages.map(userText) };

  run = 2; // 下一个任务：未送达的插话不能拼进它的请求（Review Focus 1）
  faux.setResponses([fauxAssistantMessage("done2")]);
  await ledger.run("P2");
  const afterRun2 = { queued: agent.hasQueuedMessages(), ledger: ledger.size };

  const replies = await Promise.all(reqs.map((r) => r.reply));
  return { reqs, replies, steers, outcomes, afterRun1, afterRun2, abortFired, finishTurnEnded };
}

function check(sc: Scenario, r: Awaited<ReturnType<typeof runScenario>>) {
  const ok = (i: number) => r.replies[i].stopReason !== "aborted" && r.replies[i].stopReason !== "error";
  const order = new Map(r.steers.map((s, i) => [s.text, i]));
  for (const { text, at } of r.steers) {
    const o = r.outcomes.get(text) ?? [];
    expect(o, `P1 ${text} 恰好一个结局`).toHaveLength(1);
    const outcome = o[0];
    const run1 = r.reqs.map((q, i) => [q, i] as const).filter(([q]) => q.run === 1 && q.users.includes(text));
    const inTranscript = r.afterRun1.transcript.includes(text);
    if (outcome === "delivered") expect(run1.some(([, i]) => ok(i)), `P3 ${text}`).toBe(true);
    else expect(run1.some(([, i]) => ok(i)), `P3' ${text} 未送达却有正常请求带着它`).toBe(false);
    if (outcome === "undelivered" || outcome === "not-running") {
      expect(r.reqs.some((q) => q.users.includes(text)), `P4 ${text} 不在任何请求（含下一个任务）`).toBe(false);
      expect(inTranscript, `P4 ${text} 不在会话记录`).toBe(false);
    }
    if (outcome === "in-transcript-unanswered") expect(inTranscript && run1.length > 0, `P5 ${text}`).toBe(true);
    if (at === "idleBefore" || at === "idleAfter") expect(outcome, `空闲插话 ${text}`).toBe("not-running");
    // P10：没有 abort、没有 finishTurn→end 时，运行中（agent_end 之前）插的话都送达
    if (!r.abortFired && !r.finishTurnEnded && !["idleBefore", "idleAfter", "agentEnd"].includes(at)) expect(outcome, `P10 ${text}@${at}`).toBe("delivered");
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
  expect([r.afterRun1.queued, r.afterRun1.ledger, r.afterRun2.queued, r.afterRun2.ledger], "P9 收尾队列与账本为空").toEqual([false, 0, false, 0]);
}

const SEED = 20261129;

it("every steer is delivered exactly once or reported, and never leaks into the next task (fast-check)", async () => {
  await fc.assert(fc.asyncProperty(scenarioArb, async (sc) => check(sc, await runScenario(sc))), { numRuns: 300, seed: SEED });
}, 120_000);
