import type { Agent, AgentEvent } from "@earendil-works/pi-agent-core";
import type { SequencedEvent, StartTask, TerminalEvent } from "@forgepilot/engine-protocol";
import { createCoreAgent, type ThinkingLevel } from "./core-agent.js";
import { convertCoreEvent } from "./core-event-converter.js";
import { debugLog } from "./debug-log.js";
import type { createInterceptCoordinator } from "./intercept-coordinator.js";
import { createRawEventRecorder } from "./raw-event-recorder.js";
import { createRunEvents } from "./run-events.js";
import { createSteerLedger, type SteerStatus } from "./steer-ledger.js";

export const CLEANUP_LIMIT_MS = 5000;
export const RECORDER_OPEN_LIMIT_MS = 5_000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * 一个引擎只跑一次任务。终止结果取第一个观察到的原因（prompt 返回、取消、启动失败），之后不覆盖；
 * run.settled / run.cancelled 只在清理成功后发布，清理失败或超时改发带原因的 run.failed 并让 run/cancel 拒绝。
 */
export class CoreEngine {
  #disposed = false;
  #outcome: TerminalEvent | undefined;
  #run: Promise<void> | undefined;
  #stop: Promise<void> | undefined; // 已开始清理：之后不再发布进度事件
  #startStop: (() => Promise<void>) | undefined; // Agent 建好后才可由 cancel 触发；之前的取消由 run 在建好后处理
  readonly #steers = createSteerLedger();

  constructor(
    private readonly opts: {
      modelsPath: string;
      workDir: string;
      /** 会话存储在 T25 实现；现在只保留参数，sessionDir 由 runner 回 not_implemented */
      sessionsRoot: string;
      tools?: string[];
      thinkingLevel?: ThinkingLevel;
      coordinator: ReturnType<typeof createInterceptCoordinator>;
      emit: (event: SequencedEvent) => void;
      recordPiEventsPath?: string;
    },
  ) {}

  get disposed(): boolean {
    return this.#disposed;
  }

  run(task: StartTask): Promise<void> {
    if (this.#run) return Promise.reject(new Error("CoreEngine runs only one task"));
    return (this.#run = this.#execute(task));
  }

  /** 插话（engine.md 2.5）：run.started 之前 not_running；清理中给出送达报告之后 run_finished */
  steer(text: string): SteerStatus {
    return this.#steers.steer(text);
  }

  async cancel(): Promise<void> {
    if (!this.#run) return; // idle：无操作
    this.#outcome ??= { type: "run.cancelled" };
    this.#startStop?.().catch(() => {}); // 失败经 this.#run 报告
    await this.#run;
  }

  async #execute(task: StartTask): Promise<void> {
    const { coordinator } = this.opts;
    const events = createRunEvents(task.sessionId, this.opts.emit);
    let recorder = this.opts.recordPiEventsPath ? createRawEventRecorder(this.opts.recordPiEventsPath) : undefined;
    const abort = new AbortController(); // 拦截钩子的信号：中止后新的 decide 立即按 block 返回，不会挂起
    let agent: Agent | undefined;
    let killProcessGroups: (() => void) | undefined;
    let stopBegun!: () => void;
    const stopping = new Promise<void>((r) => (stopBegun = r)); // prompt 可能永不返回：一旦开始清理，run 就跟随清理结果

    const stop = () =>
      (this.#stop ??= (stopBegun(), (async () => {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            (async () => {
              // 按顺序逐步尽力执行：某步失败也继续后面的步骤（录制要关闭），最后抛出第一个错误
              let first: { e: unknown } | undefined;
              for (const step of [
                () => coordinator.cancelAll("cancelled"),
                () => abort.abort(),
                () => (debugLog("stop: agent.abort"), agent?.abort()), // 中止模型请求与工具（bash 整组 SIGKILL）；之后 core 不再执行新的工具调用
                () => killProcessGroups?.(), // 工具留下的后台进程（tools.md 1.2）；放在等待之前，等待超时也已执行
                () => agent?.waitForIdle(), // 等 agent_end 的监听器跑完，之后不会再有事件
                () => { // core 已停下：送达报告是清理中放行的第二种进度事件（engine.md 2.3），先 queued 后 no_response
                  const { queued, noResponse } = this.#steers.settle();
                  if (queued.length) events.publish({ type: "steer.undelivered", texts: queued, reason: "queued" });
                  if (noResponse.length) events.publish({ type: "steer.undelivered", texts: noResponse, reason: "no_response" });
                },
                () => recorder?.close(),
              ])
                try {
                  await step();
                } catch (e) {
                  first ??= { e };
                }
              if (first) throw first.e;
            })(),
            new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${CLEANUP_LIMIT_MS} ms`)), CLEANUP_LIMIT_MS))),
          ]);
        } catch (e) {
          const original = this.#outcome?.type === "run.failed" ? `; run failed: ${this.#outcome.reason}` : "";
          const reason = `cleanup failed: ${message(e)}${original}`;
          events.finish({ type: "run.failed", reason });
          throw new Error(reason);
        } finally {
          clearTimeout(timer);
        }
        this.#disposed = true;
        events.finish(this.#outcome ?? { type: "run.failed", reason: "agent finished without an outcome" });
      })()));

    // 原始事件：core 的 subscribe 事件与重试层的 model_request_retry 走同一条路
    const onCoreEvent = (raw: AgentEvent | { type: "model_request_retry"; attempt: number; message: unknown }) => {
      recorder?.record(raw);
      // 清理阶段 abort 才会结束被中止的请求：只放行 model.request.finished，它先于 finish() 发出（engine.md 2.3）
      for (const e of convertCoreEvent(raw)) if (!this.#stop || e.type === "model.request.finished") events.publish(e);
    };

    // 诊断文件打不开属于启动失败（engine.md 第一事件规则）：创建 Agent、执行工具之前，等打开结果、时限与取消三者先到者
    if (recorder) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          recorder.opened,
          new Promise<void>((r) => (this.#startStop = async () => r())), // cancel() 已置 #outcome，这里只结束等待
          new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${RECORDER_OPEN_LIMIT_MS} ms`)), RECORDER_OPEN_LIMIT_MS))),
        ]);
      } catch (e) {
        this.#outcome ??= { type: "run.failed", reason: `cannot open --record-pi-events file: ${message(e)}` };
      } finally {
        clearTimeout(timer);
        this.#startStop = undefined; // 之后到 Agent 建好前的取消，仍由 run 在建好后处理（engine.md 2.3）
      }
      if (this.#outcome) {
        recorder = undefined; // 没打开成功：清理不关闭它，否则卡住的打开会让 close 拖到清理超时
        return stop();
      }
    }
    try {
      const created = await createCoreAgent({
        task, modelsPath: this.opts.modelsPath, roots: { read: [this.opts.workDir], write: this.opts.workDir },
        tools: this.opts.tools, thinkingLevel: this.opts.thinkingLevel, decide: coordinator.decide, signal: abort.signal,
        onModelRetry: (failed, attempt) => onCoreEvent({ type: "model_request_retry", attempt, message: failed }),
        wrapStreamFn: this.#steers.wrap,
      });
      agent = created.agent;
      killProcessGroups = created.killProcessGroups;
      agent.subscribe(onCoreEvent);
      this.#steers.start(agent); // 契约：从 run.started 起接受插话
      events.publish({ type: "run.started", snapshot: created.snapshot });
    } catch (e) {
      this.#outcome = { type: "run.failed", reason: message(e) }; // 启动失败优先于更早的取消：首事件只能是 run.started 或 run.failed
      return stop();
    }

    this.#startStop = stop;
    if (!this.#outcome) {
      try {
        // core 没有 agent_settled：prompt 返回即静止（模型最终失败也 resolve，错误在最后一条助手消息里）
        await Promise.race([agent.prompt(task.prompt), stopping]);
        const last = agent.state.messages.findLast((m) => m.role === "assistant");
        this.#outcome ??= last?.stopReason === "error" ? { type: "run.failed", reason: last.errorMessage ?? "model error" } : { type: "run.settled" };
      } catch (e) {
        this.#outcome ??= { type: "run.failed", reason: message(e) };
      }
    }
    return stop();
  }
}
