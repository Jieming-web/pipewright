import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Model } from "@earendil-works/pi-ai";

/**
 * 一条脚本对应一次 POST /chat/completions，按到达顺序消耗，耗尽后报错而不是复用。
 * reasoning：先以 delta.reasoning_content 发出的思考增量（百炼 qwen 思考模式的形状，pi 1.5.1 openai-completions 解析为 thinking 内容项）。
 */
export type ScriptedTurn =
  /** gate：最后一个文本块等它 resolve 后才发出（确定地让插话落在这次流式回复期间） */
  | { kind: "text"; chunks: string[]; reasoning?: string[]; chunkDelayMs?: number; gate?: Promise<void> }
  /** 发出文本块后直接销毁连接：没有 finish 块、usage 和 [DONE]，用于“说到一半断开”（0B.2 stream-drop） */
  | { kind: "drop"; chunks: string[]; chunkDelayMs?: number }
  | {
      kind: "toolCall";
      name: string;
      args: unknown;
      id?: string;
      reasoning?: string[];
      /** split：百炼形状，首块带 id/name，续块 id 为 ""；whole：Ollama 形状，一次给全 */
      style?: "split" | "whole";
      chunkDelayMs?: number;
    }
  /** gate：收到请求后等它 resolve 才回错误（确定地让插话落在这次请求进行中） */
  | { kind: "error"; status: number; body?: unknown; gate?: Promise<void> }
  /** 不回应，直到客户端中止（记入 aborted）或服务关闭：确定地观察“取消前已发出的请求被中止” */
  | { kind: "hang" };

export interface FakeOpenAIServer {
  baseUrl: string;
  requests: unknown[];
  errors: string[];
  /** 被客户端中止的 hang 请求的序号（requests 下标） */
  aborted: number[];
  /** 观测用：writes 为已写出的 SSE 块数，inFlight 为尚未结束的 POST 处理函数数 */
  stats: { writes: number; inFlight: number };
  close(): Promise<void>;
}

const FRAGMENTS = 8; // 与 0C.4 观测到的百炼切分段数一致

/** host 默认只监听本机；0.0.0.0 供容器内的 runner 访问（fake-openai-cli --host） */
export async function startFakeOpenAIServer(turns: ScriptedTurn[], host = "127.0.0.1"): Promise<FakeOpenAIServer> {
  const requests: unknown[] = [];
  const errors: string[] = [];
  const aborted: number[] = [];
  const stats = { writes: 0, inFlight: 0 };
  const closing = new AbortController(); // close() 时唤醒所有等待中的延迟
  let next = 0;

  const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((done) => {
      if (!ms || signal.aborted) return done();
      const t = setTimeout(done, ms);
      signal.addEventListener("abort", () => { clearTimeout(t); done(); }, { once: true });
    });

  const waitGate = (gate: Promise<void> | undefined, signal: AbortSignal) =>
    gate && Promise.race([gate, new Promise<void>((done) => (signal.aborted ? done() : signal.addEventListener("abort", () => done(), { once: true })))]);

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    const gone = new AbortController(); // 客户端断线或服务关闭
    res.on("close", () => gone.abort());
    closing.signal.addEventListener("abort", () => gone.abort(), { once: true });

    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      stats.inFlight++;
      try {
        if (req.method !== "POST" || !req.url?.split("?")[0].endsWith("/chat/completions")) {
          const msg = `unexpected request: ${req.method} ${req.url}`;
          errors.push(msg);
          return sendJson(res, 404, { error: { message: msg } });
        }
        requests.push(JSON.parse(raw));
        const turn = turns[next++];
        if (!turn) {
          const msg = `script exhausted: request #${next} has no scripted turn (耗尽)`;
          errors.push(msg);
          return sendJson(res, 500, { error: { message: msg } });
        }
        if (turn.kind === "error") {
          await waitGate(turn.gate, gone.signal);
          return sendJson(res, turn.status, turn.body ?? { error: { message: "scripted error" } });
        }
        if (turn.kind === "hang") {
          const index = requests.length - 1;
          await new Promise((done) => (gone.signal.aborted ? done(0) : gone.signal.addEventListener("abort", done, { once: true })));
          if (!closing.signal.aborted) aborted.push(index);
          return;
        }
        await stream(res, turn, gone.signal);
      } catch (e) {
        errors.push(`handler failed: ${e instanceof Error ? e.message : String(e)}`);
        if (!res.headersSent) sendJson(res, 500, { error: { message: "fake server failure" } });
        else res.destroy();
      } finally {
        stats.inFlight--;
      }
    });
  });

  async function stream(res: ServerResponse, turn: Exclude<ScriptedTurn, { kind: "error" | "hang" }>, signal: AbortSignal) {
    const id = `chatcmpl-fake-${next}`;
    const base = { id, object: "chat.completion.chunk", created: 0, model: "fake-model", system_fingerprint: null };
    const choice = (delta: object, finish: string | null = null) => ({ ...base, usage: null, choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }] });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const send = (o: unknown) => !signal.aborted && (stats.writes++, res.write(`data: ${JSON.stringify(o)}\n\n`));
    const delay = turn.chunkDelayMs ?? 0;

    let finish: string;
    const reasoning = turn.kind === "drop" ? [] : (turn.reasoning ?? []);
    for (const [i, r] of reasoning.entries()) send(choice(i ? { reasoning_content: r } : { role: "assistant", content: null, reasoning_content: r }));
    if (turn.kind === "text" || turn.kind === "drop") {
      finish = "stop";
      for (const [i, c] of turn.chunks.entries()) {
        if (i) await sleep(delay, signal);
        if (turn.kind === "text" && i === turn.chunks.length - 1) await waitGate(turn.gate, signal);
        send(choice(i || reasoning.length ? { content: c } : { role: "assistant", content: c }));
      }
      // 空写的回调在前面的块交出后才触发；直接 destroy 会丢掉 cork 缓冲里的块
      if (turn.kind === "drop") return void res.write("", () => res.destroy());
    } else {
      finish = "tool_calls";
      const id0 = turn.id ?? "call_fake_0";
      const json = JSON.stringify(turn.args);
      const call = (id: string, fn: object) => ({ role: "assistant", content: null, tool_calls: [{ index: 0, id, type: "function", function: fn }] });
      if (turn.style === "whole") {
        send(choice(call(id0, { name: turn.name, arguments: json })));
      } else {
        send(choice(call(id0, { name: turn.name, arguments: "" })));
        const size = Math.max(1, Math.ceil(json.length / FRAGMENTS));
        for (let i = 0; i < json.length; i += size) {
          await sleep(delay, signal);
          send(choice({ tool_calls: [{ index: 0, id: "", type: "function", function: { arguments: json.slice(i, i + size) } }] }));
        }
      }
    }
    send(choice({ content: "" }, finish));
    send({ ...base, choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    if (!signal.aborted) res.write("data: [DONE]\n\n");
    res.end();
  }

  await new Promise<void>((ok) => server.listen(0, host, ok));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://${host}:${port}/v1`,
    requests,
    errors,
    aborted,
    stats,
    close: () =>
      new Promise<void>((ok) => {
        closing.abort();
        server.close(() => ok());
        server.closeAllConnections();
      }),
  };
}

/** 有效的 pi 1.5.1 models.json。compat 全关：不发 store/developer 角色/reasoning_effort，请求体最简单。 */
export function fakeModelsJson(baseUrl: string): object {
  return {
    providers: {
      fake: {
        baseUrl,
        api: "openai-completions",
        apiKey: "fake-key",
        compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
        models: [{ id: "fake-model", reasoning: false, input: ["text"], contextWindow: 32768, maxTokens: 4096 }],
      },
    },
  };
}

/** 与 fakeModelsJson 同一个模型的 pi-ai 模型对象，直接交给 core 的 Agent（不经 models.json） */
export const fakeModel = (baseUrl: string): Model<"openai-completions"> => ({
  id: "fake-model", name: "fake-model", api: "openai-completions", provider: "fake", baseUrl,
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096,
  compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
});

/** 两轮脚本：先让模型调用 bash 执行 cmd，再回一段文本结束 */
export const TOOL = (cmd: string): ScriptedTurn[] => [{ kind: "toolCall", name: "bash", args: { command: cmd }, id: "c1" }, { kind: "text", chunks: ["done"] }];
