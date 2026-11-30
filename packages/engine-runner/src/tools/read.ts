import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ToolError, toolResult } from "./result.js";
import { readReal, resolveInRoots, type ToolRoots } from "./roots.js";

// 与 pi 相同（T2 现有轨迹 25 次 read 均未触及，沿用；021 决定 3）
const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
const MAX_LINE_CHARS = 2000;

type Params = { path: string; offset?: number; limit?: number };

/** tools.md 1.4 */
export function createReadTool(roots: ToolRoots): AgentTool<object, Record<string, unknown>> {
  return {
    name: "read",
    label: "read",
    description: `Read a text file. Output lines are numbered like cat -n. Shows at most ${MAX_LINES} lines or 50KB starting at offset (1-based); lines longer than ${MAX_LINE_CHARS} characters are cut. A first line starting with [partial] says what was left out and how to continue. Relative paths are resolved against ${roots.write}; ~ and environment variables are not expanded.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to read." },
        offset: { type: "integer", minimum: 1, description: "First line to show (1-based, default 1)." },
        limit: { type: "integer", minimum: 1, description: "Maximum number of lines to show." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    replay: "safe",
    execute: async (_id, params) => read(roots, params as Params), // core 已按 parameters 校验过
  };
}

function read(roots: ToolRoots, { path, offset = 1, limit }: Params) {
  const { data, nlink } = readReal(resolveInRoots(roots, path, "read"), path);
  if (data.subarray(0, 8000).includes(0)) throw new ToolError(`${path} is a binary file; not shown`);
  const head = nlink > 1 ? [`[warning] ${path} has ${nlink} hard links; another name may be outside the tool roots`] : []; // #11 只警告
  const s = data.toString("utf8");
  if (!s) return toolResult("complete", [...head, "(empty file)"].join("\n"));
  const lines = s.split("\n");
  if (s.endsWith("\n")) lines.pop(); // 以换行结尾不多算一行（与 pi 不同）
  const total = lines.length;
  if (offset > total) throw new ToolError(`offset ${offset} is beyond end of file (${total} lines)`);
  const want = limit === undefined ? total : Math.min(total, offset - 1 + limit); // 请求的最后一行
  const out: string[] = [];
  let bytes = 0;
  let cut = 0;
  let byBytes = false;
  for (let i = offset - 1; i < want && out.length < MAX_LINES; i++) {
    const long = lines[i]!.length > MAX_LINE_CHARS;
    const line = long ? lines[i]!.slice(0, MAX_LINE_CHARS) : lines[i]!;
    const b = Buffer.byteLength(line) + (out.length ? 1 : 0); // 与 pi 一样按原文字节加行间换行计
    if (bytes + b > MAX_BYTES) {
      byBytes = true;
      break;
    }
    bytes += b;
    if (long) cut++;
    out.push(`${String(i + 1).padStart(6)}\t${line}${long ? ` [line cut: ${lines[i]!.length} chars]` : ""}`);
  }
  const end = offset - 1 + out.length;
  const notes: string[] = [];
  if (end < want) notes.push(`showing lines ${offset}-${end} of ${total}${byBytes ? " (50KB limit)" : ""}; continue with offset=${end + 1}`);
  if (cut) notes.push(`${cut} lines longer than ${MAX_LINE_CHARS} chars were cut`);
  if (notes.length) head.push(`[partial] ${notes.join("; ")}`);
  if (end === want && want < total) out.push(`[${total - end} more lines; continue with offset=${end + 1}]`); // 模型给的 limit 先到
  return toolResult(notes.length ? "partial" : "complete", [...head, ...out].join("\n"));
}
