// 只读探针：验证 state-machine.md 中的边界结论。直接 import 已安装的 pi 1.5.1。
import { readdirSync } from "node:fs";
const pnpm = new URL("../../node_modules/.pnpm/", import.meta.url).pathname; // 仓库根运行 pnpm install 后
const P = pnpm + readdirSync(pnpm).find((d) => d.startsWith("@earendil-works+pi-agent-core@1.5.1")) + "/node_modules/@earendil-works";
const { Agent } = await import(P + "/pi-agent-core/dist/index.js");
const ai = await import(P + "/pi-ai/dist/index.js");
const { createFauxCore, fauxAssistantMessage, fauxToolCall, fauxText } = ai;

const u = (t) => ({ role: "user", content: [{ type: "text", text: t }], timestamp: 0 });
const texts = (ctx) => ctx.messages.filter(m => m.role === "user").map(m => typeof m.content === "string" ? m.content : m.content.map(c => c.text).join(""));
function deferred() { let r; const p = new Promise(x => r = x); return { p, resolve: r }; }

function setup(opts = {}) {
  const faux = createFauxCore({});
  const requests = [];
  const streamFn = (model, ctx, o) => { requests.push({ users: texts(ctx), aborted: !!o?.signal?.aborted }); return faux.streamSimple(model, ctx, o); };
  const gate = opts.gate;
  const tool = { name: "t", description: "t", parameters: { type: "object", properties: {} },
    execute: async (id, args, signal) => { if (gate) await gate(id, signal); return { content: [{ type: "text", text: "ok" }], details: {} }; } };
  const agent = new Agent({ streamFn, initialState: { model: faux.getModel(), tools: [tool] }, ...opts.agent });
  return { agent, faux, requests };
}
const tc = (n) => fauxAssistantMessage(Array.from({ length: n }, (_, i) => fauxToolCall("t", {}, { id: "c" + Math.random() })), { stopReason: "toolUse" });
const txt = (s) => fauxAssistantMessage(s);
const log = (name, x) => console.log(name, JSON.stringify(x));

// A 空闲 steer 后 prompt
{ const { agent, faux, requests } = setup(); faux.setResponses([txt("a"), txt("b")]);
  agent.steer(u("S")); await agent.prompt("P"); log("A idle-steer-then-prompt", requests); }

// B 纯文本回合流式中 steer -> 多一轮
{ const { agent, faux, requests } = setup(); const d = deferred();
  faux.setResponses([async () => { agent.steer(u("S")); return txt("a"); }, txt("b")]);
  await agent.prompt("P"); log("B steer-during-text-stream", { requests, queued: agent.hasQueuedMessages() }); }

// C agent_end 监听器里 steer -> 静默留在队列
{ const { agent, faux, requests } = setup(); faux.setResponses([txt("a")]);
  agent.subscribe(async (e) => { if (e.type === "agent_end") agent.steer(u("LATE")); });
  await agent.prompt("P"); log("C steer-in-agent_end", { requests, queued: agent.hasQueuedMessages(), isStreaming: agent.state.isStreaming, peek: agent.peekQueuedMessages().map(m=>m.content[0].text) }); }

// D 流式中 abort -> steer 留队列
{ const { agent, faux, requests } = setup({}); faux.setResponses([async () => { agent.steer(u("S")); agent.abort(); return txt("a"); }, txt("b")]);
  await agent.prompt("P"); log("D abort-during-stream", { requests, queued: agent.hasQueuedMessages(), last: agent.state.messages.at(-1).stopReason }); }

// E 工具执行中 steer + abort -> steer 被取出、写入记录、出现在一次已中止的请求里
{ let agentRef; const { agent, faux, requests } = setup({ gate: async () => { agentRef.steer(u("S")); agentRef.abort(); } }); agentRef = agent;
  faux.setResponses([tc(2), txt("b")]);
  await agent.prompt("P"); log("E abort-during-tools", { requests, queued: agent.hasQueuedMessages(), transcriptUsers: texts({messages: agent.state.messages}), last: agent.state.messages.at(-1).stopReason }); }

// F finishTurn end -> 留队列
{ const { agent, faux, requests } = setup({ agent: { finishTurn: async () => ({ action: "end" }) } });
  faux.setResponses([async () => { agent.steer(u("S")); return tc(1); }, txt("b")]);
  await agent.prompt("P"); log("F finishTurn-end", { requests, queued: agent.hasQueuedMessages() }); }

// G 并行工具中 3 条 steer：one-at-a-time vs all
for (const mode of ["one-at-a-time", "all"]) {
  let agentRef; let n = 0;
  const { agent, faux, requests } = setup({ agent: { steeringMode: mode }, gate: async () => { if (n++ === 0) { agentRef.steer(u("S1")); agentRef.steer(u("S2")); agentRef.steer(u("S3")); } } }); agentRef = agent;
  faux.setResponses([tc(3), txt("x"), txt("y"), txt("z")]);
  await agent.prompt("P"); log("G parallel-tools " + mode, { requests, queued: agent.hasQueuedMessages() });
}

// H 空闲 steer + reset -> 无通知清空
{ const { agent } = setup(); agent.steer(u("S")); agent.reset(); log("H reset", { queued: agent.hasQueuedMessages() }); }

// I 残留 steer + continue()（末条为 assistant）-> steer 作为 prompt 送出
{ const { agent, faux, requests } = setup(); faux.setResponses([txt("a"), txt("b")]);
  agent.subscribe(async (e) => { if (e.type === "agent_end" && requests.length === 1) agent.steer(u("LATE")); });
  await agent.prompt("P"); await agent.continue(); log("I continue-delivers-leftover", { requests, queued: agent.hasQueuedMessages() }); }

// J one-at-a-time 下 peekQueuedMessages 只看见一条
{ const { agent } = setup(); agent.steer(u("S1")); agent.steer(u("S2")); log("J peek-one-at-a-time", agent.peekQueuedMessages().map(m=>m.content[0].text)); }

// K prepareNextTurn 期间 steer，且 191 行已取到一条（all 模式）-> 新来的那条不进本次请求
{ let agentRef; let first = true;
  const { agent, faux, requests } = setup({ agent: { steeringMode: "all", prepareNextTurn: async () => { if (first) { first = false; agentRef.steer(u("DURING_PREP")); } } },
    gate: async () => { if (requests.length === 1) agentRef.steer(u("S1")); } }); agentRef = agent;
  faux.setResponses([tc(1), txt("x"), txt("y")]);
  await agent.prompt("P"); log("K steer-during-prepareNextTurn(all)", { requests, queued: agent.hasQueuedMessages() }); }

// L 默认 convertToLlm 丢弃自定义 role 的 steer
{ const { agent, faux, requests } = setup(); const seen = [];
  const s2 = (m, ctx, o) => { seen.push(ctx.messages.map(x => x.role)); return faux.streamSimple(m, ctx, o); };
  agent.streamFunction = s2; faux.setResponses([txt("a")]);
  agent.steer({ role: "custom-note", content: "S", timestamp: 0 }); await agent.prompt("P");
  log("L custom-role-steer", { roles: seen, transcriptRoles: agent.state.messages.map(m => m.role) }); }
