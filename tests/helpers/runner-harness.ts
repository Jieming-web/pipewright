import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { killGroup, spawnRunner, type EngineClient } from "../../packages/engine-client/src/index.js";
import type { ClientMessage, ProtocolError, SequencedEvent, StartTask } from "../../packages/engine-protocol/src/index.js";
import { fakeModelsJson, startFakeOpenAIServer, type ScriptedTurn } from "./fake-openai-server.js";

const MAIN = join(import.meta.dirname, "../../packages/engine-runner/src/main.ts");

/**
 * 真实 runner 子进程（spawnRunner）+ fake server + EngineClient；用例结束时强杀 runner 组、关闭连接与服务、删临时目录。
 * setup 在启动 runner 之前执行（可准备 work 目录），返回值并入 runner 的环境变量。
 */
export async function launchRunner(turns: ScriptedTurn[], setup?: (p: (...s: string[]) => string) => NodeJS.ProcessEnv | void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fp-rh-")));
  const p = (...s: string[]) => join(root, ...s);
  for (const d of ["model", "work", "sessions"]) mkdirSync(p(d));
  const env = setup?.(p);
  const s = await startFakeOpenAIServer(turns);
  writeFileSync(p("model/models.json"), JSON.stringify(fakeModelsJson(s.baseUrl)));
  const runner = spawnRunner({
    args: ["--import", "tsx", MAIN, "--port", "0", "--models", p("model/models.json"), "--workdir", p("work"), "--sessions-root", p("sessions"), "--idle-timeout-ms", "10000"],
    env: { ...process.env, ...env },
  });
  let client: EngineClient | undefined;
  onTestFinished(async () => {
    try {
      if (runner.pid !== undefined) killGroup(runner.pid);
      await runner.exit;
      await client?.close();
      await s.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  client = await runner.connect();
  const events: SequencedEvent[] = [];
  const errors: ProtocolError[] = [];
  client.onEvent((e) => events.push(e));
  client.onError((e) => errors.push(e));
  return { p, s, client, events, errors };
}

let barriers = 0;
/**
 * 同一连接上的消息按序处理：发一条不匹配的 confirm_response 并等它的 stale_response，之前发出的消息（如 steer）就已被 runner 处理。
 * EngineClient 没有发任意消息的公开方法，这里借用它的私有 send（发送前同样做 schema 校验）。
 */
export async function barrier(client: EngineClient, errors: ProtocolError[]) {
  const requestId = `barrier-${++barriers}`;
  (client as unknown as { send(m: ClientMessage): void }).send({ type: "confirm_response", requestId, confirmId: "no-such-confirm", approved: true, by: "test" });
  await vi.waitFor(() => expect(errors.some((e) => e.requestId === requestId && e.code === "stale_response")).toBe(true), { timeout: 8000, interval: 5 });
}

export const task = (o: Partial<StartTask> = {}): Omit<StartTask, "type" | "requestId"> => ({
  sessionId: "s1", prompt: "go", model: { provider: "fake", id: "fake-model" }, contextFiles: [], interceptMode: "callback", ...o,
});

type Body = { messages: { role: string; content: unknown; tool_call_id?: string }[] };
const text = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x as { text?: string }).text ?? "").join("") : "");
/** 一次请求里按顺序的 user 消息文本 */
export const userTexts = (req: unknown) => (req as Body).messages.filter((m) => m.role === "user").map((m) => text(m.content));
export const messages = (req: unknown) => (req as Body).messages;
