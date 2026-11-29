import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, isContextOverflow, isRetryableAssistantError, type AssistantMessage, type AssistantMessageEvent } from "@earendil-works/pi-ai";

/** #14：core 没有自动重试。与此前 pi 会话的默认重试相同：最多重试 3 次，退避 2/4/8 秒（engine.md 超时与默认值）。测试可改小 */
export const RETRY_POLICY = { maxRetries: 3, baseDelayMs: 2000 };

type End = Extract<AssistantMessageEvent, { type: "done" | "error" }>;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
  });

/**
 * 在流式函数外包一层重试：只重试 pi-ai 判为暂时性的错误（429、5xx、连接错误等），上下文超限不重试。
 * 下游（core 的 agent-loop）只看到一条助手消息：后续尝试的 start 被吞掉，partial 由后续尝试的增量替换；
 * 失败尝试已发出的增量不撤回（agent-events.md 2.2）。core 不为被重试的尝试发 message_end，
 * 所以在开始下一次尝试前调 onRetry 报告它；退避期间被中止则不再重试，这次失败作为最终结果交给下游，只报告一次。
 */
export function withRetry(streamFn: StreamFn, onRetry: (failed: AssistantMessage, attempt: number) => void, policy = RETRY_POLICY): StreamFn {
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const signal = options?.signal;
    void (async () => {
      let started = false;
      for (let attempt = 1; ; attempt++) {
        const inner = await streamFn(model, context, options);
        let end: End | undefined;
        for await (const e of inner) {
          if (e.type === "done" || e.type === "error") end = e;
          else if (e.type !== "start" || !started) {
            started ||= e.type === "start";
            out.push(e);
          }
        }
        if (!end) return out.end(await inner.result());
        const failed = end.type === "error" ? end.error : undefined;
        const retry = failed && attempt <= policy.maxRetries && !isContextOverflow(failed, model.contextWindow) && isRetryableAssistantError(failed);
        if (retry) await sleep(policy.baseDelayMs * 2 ** (attempt - 1), signal);
        if (!retry || signal?.aborted) return out.push(end);
        onRetry(failed, attempt);
      }
    })().catch((e: unknown) => {
      // 流式函数本身抛错（pi-ai 通常把错误放进 error 事件）：按模型错误结束，不让下游永远等着
      const error: AssistantMessage = {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "error", errorMessage: e instanceof Error ? e.message : String(e), timestamp: Date.now(),
      };
      out.push({ type: "error", reason: "error", error });
    });
    return out;
  };
}
