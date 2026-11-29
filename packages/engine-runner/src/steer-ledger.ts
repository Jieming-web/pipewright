import type { Agent, AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";

export type SteerStatus = "ok" | "not_running" | "run_finished";

/**
 * 插话送达记账（engine.md 2.5；steer-state-machine.md 3.3，2026-11-29 按请求三分类修订）。
 * 在模型请求边界观察：core 交给流式函数的上下文按引用包含 steer 消息（默认 convertToLlm 是 filter，normalizeContext 只在前面补 system），
 * 所以「进入请求」＝某次流式函数调用的 context.messages 含它；「得到回应」＝那次请求（含重试）的最终回复 stopReason 不是 error/aborted。
 * 运行标志由本账本维护（不用 isStreaming：agent_end 监听器期间它仍为 true，但已不会再取队列）。
 */
export function createSteerLedger() {
  let agent: Agent | undefined;
  let state: "idle" | "running" | "finished" = "idle";
  const pending = new Set<AgentMessage>(); // 已交给 core、还没送达
  const sent = new Set<AgentMessage>(); // pending 中进入过请求的

  return {
    /** 包在重试层外面：重试算同一次请求 */
    wrap: (streamFn: StreamFn): StreamFn => async (model, context, options) => {
      const inRequest = [...pending].filter((m) => context.messages.includes(m as never));
      for (const m of inRequest) sent.add(m);
      const stream = await streamFn(model, context, options);
      // 先于 core 对同一个 result() 的等待注册，prompt 返回前一定已记账
      void stream.result().then((r) => {
        if (r.stopReason === "error" || r.stopReason === "aborted") return;
        for (const m of inRequest) pending.delete(m), sent.delete(m);
      });
      return stream;
    },
    /** 开始接受插话（run.started 之后、prompt 之前） */
    start(a: Agent) {
      agent = a;
      state = "running";
    },
    steer(text: string): SteerStatus {
      if (state !== "running") return state === "idle" ? "not_running" : "run_finished";
      const m: AgentMessage = { role: "user", content: text, timestamp: Date.now() };
      pending.add(m);
      agent!.steer(m);
      return "ok";
    },
    /** prompt 返回后调用：停止接受、清空 core 队列（不拼进别的任务），返回两类未送达（按收到顺序）。#6：不续跑 */
    settle(): { queued: string[]; noResponse: string[] } {
      state = "finished";
      const text = (m: AgentMessage) => (m as { content: string }).content;
      const queued = [...pending].filter((m) => !sent.has(m)).map(text);
      const noResponse = [...pending].filter((m) => sent.has(m)).map(text);
      pending.clear();
      sent.clear();
      agent?.clearSteeringQueue();
      return { queued, noResponse };
    },
  };
}
