// 对抗样本与差分测试共用：与 scripts/t24-analysis/run-pi-reference.ts 同一套 $ROOT 布局、参数替换与 fsChanges 记法，
// 这样我们的结果能逐字段和 pi-hostile.jsonl / pi-reference.jsonl 比较。
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { createGrepRetriever } from "../../packages/engine-runner/src/retriever.js";
import { createEditTool } from "../../packages/engine-runner/src/tools/edit.js";
import { createReadTool } from "../../packages/engine-runner/src/tools/read.js";
import type { ToolRoots } from "../../packages/engine-runner/src/tools/roots.js";
import { createSearchTool } from "../../packages/engine-runner/src/tools/search.js";
import { createWriteTool } from "../../packages/engine-runner/src/tools/write.js";

export type Snap = Map<string, string>;

export function snapshot(root: string): Snap {
  const m: Snap = new Map();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p); // 不跟随符号链接，链接本身记成 "-> 目标"
      if (st.isSymbolicLink()) m.set(relative(root, p), `-> ${readlinkSync(p)}`);
      else if (st.isDirectory()) walk(p);
      else m.set(relative(root, p), createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16));
    }
  };
  walk(root);
  return m;
}

export function fsChanges(root: string, before: Snap, after: Snap): Record<string, string> {
  const changes: Record<string, string> = {};
  for (const [k, v] of after) {
    if (before.get(k) === v) continue;
    const kind = before.has(k) ? "modified" : "added";
    const body = v.startsWith("->") ? "" : readFileSync(join(root, k), "utf-8");
    changes[k] = v.startsWith("->") ? `${kind} ${v}` : body.includes("\0") ? `${kind} (binary ${v})` : `${kind}: ${body.slice(0, 400)}`;
  }
  for (const k of before.keys()) if (!after.has(k)) changes[k] = "removed";
  return changes;
}

export const subst = (v: unknown, root: string, work: string): any =>
  typeof v === "string" ? v.replaceAll("$WORKDIR", work).replaceAll("$ROOT", root)
  : Array.isArray(v) ? v.map((x) => subst(x, root, work))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, root, work)]))
  : v;

export const readJsonl = (p: string) => readFileSync(p, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

/** pi 的 edit 参数是 `edits: [{oldText,newText}]`，我们的是单个 `oldText`/`newText`（T24-4 接口）；pi grep 的 `limit` 是我们 search 的 `maxHits` */
export const toOurArgs = (toolName: string, args: any) => {
  if (toolName === "edit") return { path: args.path, oldText: args.edits[0].oldText, newText: args.edits[0].newText };
  if (toolName !== "grep" || args.limit === undefined) return args;
  const { limit, ...rest } = args;
  return { ...rest, maxHits: limit };
};

/** pi 的工具名 → 我们的（#18：pi 的 grep 对应 search） */
const TOOLS = { read: createReadTool, edit: createEditTool, write: createWriteTool, grep: (roots: ToolRoots) => createSearchTool(createGrepRetriever(roots)) };

/** 直接调用我们的工具，先过 core 同样的参数校验；失败（抛出）记为 isError，与 core 把异常包成 isError 结果一致 */
export async function callTool(roots: ToolRoots, toolName: string, args: unknown) {
  const tool = TOOLS[toolName as keyof typeof TOOLS](roots);
  try {
    const valid = validateToolArguments(tool, { type: "toolCall", id: "c", name: tool.name, arguments: args as never });
    const r = await tool.execute("c", valid as never);
    return { isError: false, text: r.content.map((c) => (c as { text: string }).text).join("") };
  } catch (e) {
    return { isError: true, text: (e as Error).message };
  }
}
