import { lstatSync, mkdirSync, type Stats } from "node:fs";
import { dirname } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ToolError, toolResult } from "./result.js";
import { replaceFile, resolveInRoots, type ToolRoots } from "./roots.js";

type Params = { path: string; content: string };

/** tools.md 1.6 */
export function createWriteTool(roots: ToolRoots): AgentTool<object, Record<string, unknown>> {
  return {
    name: "write",
    label: "write",
    description: `Write content to a file, creating missing parent directories. An existing file is overwritten and the result says so. Relative paths are resolved against ${roots.write}.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to write." },
        content: { type: "string", description: "Full new content of the file." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    replay: "never",
    execute: async (_id, params) => write(roots, params as Params),
  };
}

function write(roots: ToolRoots, { path, content }: Params) {
  const real = resolveInRoots(roots, path, "write");
  let old: Stats | undefined;
  try {
    old = lstatSync(real);
  } catch {} // 不存在：新建
  if (old?.isDirectory()) throw new ToolError(`${path} is a directory`);
  mkdirSync(dirname(real), { recursive: true });
  replaceFile(real, content, old?.mode);
  const size = Buffer.byteLength(content);
  const lines = [old ? `overwrote existing file (${old.size} bytes): ${path} (${size} bytes)` : `created ${path} (${size} bytes)`];
  if (old && old.nlink > 1) lines.unshift(`[warning] ${path} had ${old.nlink} hard links; it was replaced with a new file, so the other links keep the old content`);
  return toolResult("complete", lines.join("\n"));
}
