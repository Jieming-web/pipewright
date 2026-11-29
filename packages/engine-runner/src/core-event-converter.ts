import { StopReasonSchema, type ProgressEvent } from "@forgepilot/engine-protocol";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

const num = (v: unknown) => (typeof v === "number" ? v : 0);

function requestFinished(m: Obj): ProgressEvent[] {
  const parsed = StopReasonSchema.safeParse(m.stopReason);
  if (!parsed.success) return [];
  const stopReason = parsed.data;
  const u = isObj(m.usage) ? m.usage : {};
  const usage = { input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite), reasoning: num(u.reasoning) };
  const unknown = !usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite;
  const errorMessage = stopReason === "error" && typeof m.errorMessage === "string" ? { errorMessage: m.errorMessage.slice(0, 500) } : {};
  return [{ type: "model.request.finished", stopReason, usage: unknown ? null : usage, ...errorMessage }];
}

/**
 * 把 core 原始事件（含重试层的 model_request_retry）转成进度事件。只读 text_delta 的 delta 与 message_end 的消息内容，
 * 不读会继续变化的 partial。不产生终止事件；未知或畸形事件返回 []。
 */
export function convertCoreEvent(raw: unknown): ProgressEvent[] {
  if (!isObj(raw)) return [];
  switch (raw.type) {
    case "message_update": {
      const a = raw.assistantMessageEvent;
      if (isObj(a) && a.type === "text_delta" && typeof a.delta === "string") return [{ type: "text.delta", text: a.delta }];
      return [];
    }
    case "message_end": {
      const m = raw.message;
      if (!isObj(m) || m.role !== "assistant") return [];
      const done = requestFinished(m);
      if (m.stopReason === "error" || m.stopReason === "aborted" || !Array.isArray(m.content)) return done;
      const text = m.content
        .flatMap((c) => (isObj(c) && c.type === "text" && typeof c.text === "string" ? [c.text] : []))
        .join("");
      return text === "" ? done : [...done, { type: "message.completed", role: "assistant", text }];
    }
    case "model_request_retry": // 重试层报告的失败尝试（model-request-retry.ts）
      return isObj(raw.message) ? requestFinished(raw.message) : [];
    case "tool_execution_start":
      if (typeof raw.toolCallId !== "string" || typeof raw.toolName !== "string") return [];
      return [{ type: "tool.started", callId: raw.toolCallId, toolName: raw.toolName, input: raw.args ?? null }];
    case "tool_execution_end":
      if (typeof raw.toolCallId !== "string" || typeof raw.toolName !== "string") return [];
      return [{ type: "tool.finished", callId: raw.toolCallId, toolName: raw.toolName, isError: raw.isError === true, output: raw.result ?? null }];
    default:
      return [];
  }
}
