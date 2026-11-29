import type { ContextFile } from "@forgepilot/engine-protocol";
import type { ToolRoots } from "./tools/roots.js";

/** #16：自写短提示词（逐字），T28 报告列为与 pi 默认提示词的差异 */
export function buildSystemPrompt(roots: ToolRoots, contextFiles: ContextFile[]): string {
  let s = `You are a coding agent working in the repository at ${roots.write}.
Use the tools to inspect and change files; run commands with bash. Read before you edit.
When the task is done, reply with a short summary of what you changed.`;
  const readOnly = roots.read.filter((r) => r !== roots.write);
  if (readOnly.length) s += `\nRead-only repositories: ${readOnly.join(", ")}`; // 019 多仓库
  for (const f of contextFiles) s += `\n\n<context-file repo="${f.repo}" path="${f.path}" commit="${f.sourceCommit}">\n${f.content}\n</context-file>`;
  return s;
}
