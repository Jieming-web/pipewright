import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { Agent, type AgentTool, type StreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, type AssistantMessage } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import type { RunSnapshot, StartTask } from "@forgepilot/engine-protocol";
import type { createInterceptCoordinator } from "./intercept-coordinator.js";
import { debugLog } from "./debug-log.js";
import { loadModel } from "./model-config.js";
import { withRetry } from "./model-request-retry.js";
import { createGrepRetriever } from "./retriever.js";
import { buildSystemPrompt } from "./system-prompt.js";
import { createBashTool } from "./tools/bash.js";
import { createEditTool } from "./tools/edit.js";
import { createReadTool } from "./tools/read.js";
import type { ToolRoots } from "./tools/roots.js";
import { createSearchTool } from "./tools/search.js";
import { createWriteTool } from "./tools/write.js";

export type { ThinkingLevel };
const CORE_VERSION: string = createRequire(import.meta.url)("@earendil-works/pi-agent-core/package.json").version;

const TOOLS = { read: createReadTool, edit: createEditTool, write: createWriteTool, bash: createBashTool, search: (roots: ToolRoots) => createSearchTool(createGrepRetriever(roots)) } satisfies Record<string, (roots: ToolRoots, processGroups: Set<number>) => AgentTool<any>>;
/** tools.md 的工具清单（#18）；runner --tools 只接受这些名字 */
export const TOOL_NAMES = Object.keys(TOOLS) as (keyof typeof TOOLS)[];

// Record 让 core 的 ThinkingLevel 增删时 typecheck 失败（core 未导出级别名单）
const THINKING: Record<ThinkingLevel, true> = { off: true, minimal: true, low: true, medium: true, high: true, xhigh: true, max: true };
/** core 1.5.1 的思考级别名（engine.md 思考级别）；runner --thinking 只接受这些 */
export const THINKING_LEVELS = Object.keys(THINKING) as ThinkingLevel[];

export async function createCoreAgent(opts: {
  task: StartTask;
  modelsPath: string;
  roots: ToolRoots;
  /** 激活的工具；undefined 时全部。名字由调用方（main.ts）校验 */
  tools?: string[];
  /** 未给时 off；模型条目不支持思考时降级（pi-ai clampThinkingLevel，与 pi 一致） */
  thinkingLevel?: ThinkingLevel;
  decide: ReturnType<typeof createInterceptCoordinator>["decide"];
  signal: AbortSignal;
  extraTools?: AgentTool<any>[];
  /** 被重试的失败尝试（core 不为它发 message_end）；见 model-request-retry.ts */
  onModelRetry: (failed: AssistantMessage, attempt: number) => void;
  /** 包在重试层外的请求观察（插话送达记账，steer-ledger.ts） */
  wrapStreamFn: (fn: StreamFn) => StreamFn;
}): Promise<{ agent: Agent; snapshot: RunSnapshot; killProcessGroups(): void }> {
  const { task, roots } = opts;
  if (task.sessionDir !== undefined) throw new Error("sessionDir is not_implemented: session storage arrives in T25"); // runner 已先回 not_implemented，这里兜底
  const { model, apiKey } = loadModel(opts.modelsPath, task.model.provider, task.model.id);
  const names = opts.tools ?? TOOL_NAMES;
  const processGroups = new Set<number>(); // 本次运行中工具启动过的进程组
  const tools = [...TOOL_NAMES.filter((n) => names.includes(n)).map((n) => TOOLS[n](roots, processGroups)), ...(opts.extraTools ?? [])];
  const agent = new Agent({
    streamFn: opts.wrapStreamFn(withRetry(streamSimple, opts.onModelRetry)),
    steeringMode: "all", // #8：同一取出点前到达的插话一次送出（默认 one-at-a-time 要多 n 次请求，硬退出时剩下的静默留在队列）
    getApiKey: () => apiKey,
    initialState: {
      systemPrompt: buildSystemPrompt(roots, task.contextFiles),
      model,
      thinkingLevel: clampThinkingLevel(model, opts.thinkingLevel ?? "off") as ThinkingLevel,
      tools,
    },
    // 拦截钩子只转交调用方决定，不含规则（T24 验收 2）；钩子抛错时 core 按工具失败处理（fail closed）
    beforeToolCall: async ({ toolCall, args }) => {
      const r = await opts.decide({ callId: toolCall.id, toolName: toolCall.name, input: args }, opts.signal);
      return r.decision === "allow" ? undefined : { block: true, reason: r.reason };
    },
  });
  const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
  return {
    agent,
    // 作者 2026-11-29："运行结束时杀掉 bash 的整个进程组"。其他错误不中断其余组，全部试完再抛第一个。
    // ESRCH（组已不存在）与 EPERM 视为已结束：macOS 对刚被整组 SIGKILL、成员还是僵尸的组返回 EPERM（实测：杀后 1 ms 再杀，20 次中 11 次 EPERM）
    // shortcut: 不跟踪组何时全部退出，pgid 在运行期间被系统复用时会误杀；运行时长内复用概率极低，出问题再按组存活检查
    killProcessGroups: () => {
      let first: { e: unknown } | undefined;
      for (const g of processGroups)
        try {
          process.kill(-g, "SIGKILL");
          debugLog(`killProcessGroups kill(-${g}) ok`);
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          debugLog(`killProcessGroups kill(-${g}) ${code}`);
          if (code !== "ESRCH" && code !== "EPERM") first ??= { e };
        }
      if (first) throw first.e;
    },
    snapshot: {
      engine: { name: "pi-agent-core", version: CORE_VERSION },
      model: { provider: model.provider, id: model.id },
      // 与拼进系统提示词的是同一份列表（T1 第 11 条：按实际使用的内容计算哈希）
      contextFiles: task.contextFiles.map((f) => ({ repo: f.repo, path: f.path, sourceCommit: f.sourceCommit, sha256: sha256(f.content) })),
    },
  };
}
