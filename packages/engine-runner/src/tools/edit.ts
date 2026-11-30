import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ToolError, toolResult } from "./result.js";
import { readReal, replaceFile, resolveInRoots, type ToolRoots } from "./roots.js";

type Params = { path: string; oldText: string; newText: string };

/** tools.md 1.5：只精确匹配，不做模糊匹配（#9） */
export function createEditTool(roots: ToolRoots): AgentTool<object, Record<string, unknown>> {
  return {
    name: "edit",
    label: "edit",
    description: `Replace exactly one occurrence of oldText with newText in a file. oldText must match the file exactly, including whitespace and indentation; if it matches 0 times or more than once, the file is not changed and the error says how many matches were found. Relative paths are resolved against ${roots.write}.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to edit." },
        oldText: { type: "string", description: "Exact text to replace; must occur exactly once in the file." },
        newText: { type: "string", description: "Replacement text." },
      },
      required: ["path", "oldText", "newText"],
      additionalProperties: false,
    },
    replay: "never",
    execute: async (_id, params) => edit(roots, params as Params),
  };
}

function edit(roots: ToolRoots, { path, oldText, newText }: Params) {
  if (!oldText) throw new ToolError("oldText must not be empty");
  const real = resolveInRoots(roots, path, "write");
  const { data, nlink, mode } = readReal(real, path);
  const s = data.toString("utf8");
  if (!data.equals(Buffer.from(s))) throw new ToolError(`${path} is not valid UTF-8; edit it with bash`); // 写回会损坏其余字节
  const n = s.split(oldText).length - 1;
  if (n === 0) throw new ToolError(`0 matches for oldText in ${path}; file unchanged. oldText must match the file exactly, including whitespace and indentation`);
  if (n > 1) throw new ToolError(`${n} matches for oldText in ${path}; file unchanged. Add surrounding lines to oldText so that it matches exactly once`);
  const i = s.indexOf(oldText);
  replaceFile(real, s.slice(0, i) + newText + s.slice(i + oldText.length), mode); // 不用 String.replace：newText 里的 $& 等要原样写入
  const lines = [`replaced 1 match in ${path} (line ${s.slice(0, i).split("\n").length})`];
  if (nlink > 1) lines.unshift(`[warning] ${path} had ${nlink} hard links; it was replaced with a new file, so the other links keep the old content`);
  return toolResult("complete", lines.join("\n"));
}
