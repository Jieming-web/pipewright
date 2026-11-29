import type { AgentToolResult } from "@earendil-works/pi-agent-core";

/** 工具结果三态（tools.md 1.1）：partial 时文本首行是 `[partial] <缺了什么>`，由工具自己写 */
export type ToolStatus = "complete" | "partial" | "failed";

/** 失败一律抛出它（core 约定 "Throw on failure"）：core 把 message 作为 isError 的工具结果交给模型 */
export class ToolError extends Error {}

export const toolResult = (status: ToolStatus, text: string, details: Record<string, unknown> = {}): AgentToolResult<Record<string, unknown>> => ({
  content: [{ type: "text", text }],
  details: { status, ...details },
  ...(status === "failed" && { isError: true }),
});
