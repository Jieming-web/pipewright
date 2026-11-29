import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it } from "vitest";
import { startFakeOpenAIServer, type FakeOpenAIServer } from "../helpers/fake-openai-server.js";

// T24-1 spike：pi-agent-core 1.5.1 的 steer() 经真实 openai-completions 请求体送达（语义见 docs/plans/2026-11-29-T24-analysis/steer-state-machine.md 第 2 节 ToolExec 行）
let server: FakeOpenAIServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

type Body = { messages: { role: string; content: unknown; tool_call_id?: string }[] };

it("steer message reaches the model request right after the in-flight tool call", async () => {
  server = await startFakeOpenAIServer([
    { kind: "toolCall", name: "slow", args: {}, id: "c1" },
    { kind: "toolCall", name: "slow", args: {}, id: "c2" },
    { kind: "text", chunks: ["done"] },
  ]);
  const model: Model<"openai-completions"> = {
    id: "fake-model", name: "fake-model", api: "openai-completions", provider: "fake", baseUrl: server.baseUrl,
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
  };
  let started!: () => void;
  const firstStarted = new Promise<void>((r) => (started = r));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const executed: string[] = [];
  const slow: AgentTool = {
    name: "slow", label: "slow", description: "waits", parameters: { type: "object", properties: {} },
    execute: async (id) => {
      if (id === "c1") { started(); await gate; }
      executed.push(id);
      return { content: [{ type: "text", text: `ok-${id}` }], details: {} };
    },
  };
  const agent = new Agent({ streamFn: streamSimple, getApiKey: () => "fake-key", initialState: { model, tools: [slow] } });

  const run = agent.prompt("go");
  await firstStarted;
  agent.steer({ role: "user", content: "STEER-1", timestamp: Date.now() });
  release();
  await run;

  expect(server.errors).toEqual([]);
  expect(executed).toEqual(["c1", "c2"]);
  const [r1, r2, r3] = server.requests as Body[];
  expect(server.requests).toHaveLength(3);
  const steerAt = (b: Body) => b.messages.findIndex((m) => m.role === "user" && JSON.stringify(m.content).includes("STEER-1"));
  expect(steerAt(r1)).toBe(-1);
  const toolAt = r2.messages.findIndex((m) => m.role === "tool" && m.tool_call_id === "c1");
  expect(toolAt).toBeGreaterThan(-1);
  expect(steerAt(r2)).toBe(toolAt + 1);
  expect(steerAt(r3)).toBe(toolAt + 1); // 之后成为历史的一部分，位置不变、不重复
});
