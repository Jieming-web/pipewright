import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it } from "vitest";
import { withRetry } from "../../packages/engine-runner/src/model-request-retry.js";
import { fakeModel, startFakeOpenAIServer, type FakeOpenAIServer, type ScriptedTurn } from "../helpers/fake-openai-server.js";

// 决定 #14：core 没有自动重试，本项目在流式函数外包一层
let server: FakeOpenAIServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

async function call(turns: ScriptedTurn[], signal?: AbortSignal) {
  server = await startFakeOpenAIServer(turns);
  const retried: [number, AssistantMessage][] = [];
  const fn = withRetry(streamSimple, (m, attempt) => retried.push([attempt, m]), { maxRetries: 3, baseDelayMs: 5 });
  const stream = await fn(fakeModel(server.baseUrl), normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), { apiKey: "k", signal });
  const types: string[] = [];
  for await (const e of stream) types.push(e.type);
  return { types, result: await stream.result(), retried, requests: server.requests.length };
}

it("retries a 503 then succeeds", async () => {
  const r = await call([{ kind: "error", status: 503 }, { kind: "text", chunks: ["o", "k"] }]);
  expect(r.requests).toBe(2);
  expect(r.result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ok" }] });
  expect(r.retried.map(([a, m]) => [a, m.stopReason])).toEqual([[1, "error"]]);
  expect(r.retried[0]![1].errorMessage).toMatch(/503/);
  expect(r.types.filter((t) => t === "start")).toHaveLength(1); // 下游只看到一条助手消息
  expect(r.types.at(-1)).toBe("done");
});

it("does not retry 401", async () => {
  const r = await call([{ kind: "error", status: 401 }, { kind: "text", chunks: ["never"] }]);
  expect(r.requests).toBe(1);
  expect(r.result).toMatchObject({ stopReason: "error" });
  expect(r.result.errorMessage).toMatch(/401/);
  expect(r.retried).toEqual([]);
  expect(r.types.at(-1)).toBe("error");
});

it("does not retry 400 (T24-3 A1 的前提：400 让运行立即以模型错误结束)", async () => {
  const r = await call([{ kind: "error", status: 400 }, { kind: "text", chunks: ["never"] }]);
  expect(r.requests).toBe(1);
  expect(r.result).toMatchObject({ stopReason: "error" });
  expect(r.result.errorMessage).toMatch(/400/);
  expect(r.retried).toEqual([]);
});

it("gives up after maxRetries and returns the last error", async () => {
  const r = await call(Array.from({ length: 4 }, () => ({ kind: "error" as const, status: 500 })));
  expect(r.requests).toBe(4);
  expect(r.retried.map(([a]) => a)).toEqual([1, 2, 3]);
  expect(r.result).toMatchObject({ stopReason: "error" });
});

it("a dropped stream is retried; text already streamed is not taken back", async () => {
  const r = await call([{ kind: "drop", chunks: ["par", "tial-"] }, { kind: "text", chunks: ["recov", "ered"] }]);
  expect(r.requests).toBe(2);
  expect(r.result.content).toEqual([{ type: "text", text: "recovered" }]);
  expect(r.types.filter((t) => t === "start")).toHaveLength(1);
});

it("abort during backoff stops retrying and reports that failure once, as the final result", async () => {
  const ac = new AbortController();
  server = await startFakeOpenAIServer([{ kind: "error", status: 503 }, { kind: "text", chunks: ["never"] }]);
  const retried: number[] = [];
  const fn = withRetry(streamSimple, (_m, a) => retried.push(a), { maxRetries: 3, baseDelayMs: 10_000 });
  const stream = await fn(fakeModel(server.baseUrl), normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), { apiKey: "k", signal: ac.signal });
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  const result = await stream.result();
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(result.errorMessage).toMatch(/503/);
  expect(retried).toEqual([]);
  expect(server.requests).toHaveLength(1);
});

it("signal already aborted when a retryable error arrives: no backoff wait, the failure is the result", async () => {
  const ac = new AbortController();
  const failed = { role: "assistant", content: [], api: "openai-completions", provider: "fake", model: "fake-model", stopReason: "error", errorMessage: "503 service unavailable", timestamp: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as AssistantMessage;
  let calls = 0;
  // 中止发生在错误到达之前、退避开始之前（真实请求里这个窗口很窄，用手写流函数确定地造出来）
  const fake = () => { calls++; const s = createAssistantMessageEventStream(); queueMicrotask(() => { ac.abort(); s.push({ type: "error", reason: "error", error: failed }); }); return s; };
  const retried: number[] = [];
  const fn = withRetry(fake, (_m, a) => retried.push(a), { maxRetries: 3, baseDelayMs: 10_000 });
  const t0 = Date.now();
  const stream = await fn(fakeModel("http://127.0.0.1:1/v1"), normalizeContext({ messages: [] }), { signal: ac.signal });
  const result = await stream.result();
  expect(Date.now() - t0).toBeLessThan(500);
  expect(result.errorMessage).toMatch(/503/);
  expect({ calls, retried }).toEqual({ calls: 1, retried: [] });
}, 15_000);
