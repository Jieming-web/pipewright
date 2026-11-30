import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Retriever, SearchQuery } from "../retriever.js";
import { ToolError, toolResult } from "./result.js";

/** tools.md 1.7：经 Retriever 搜索（retrieval.md），只负责把结果写成给模型的文本 */
export function createSearchTool(retriever: Retriever): AgentTool<object, Record<string, unknown>> {
  return {
    name: "search",
    label: "search",
    description:
      "Search file contents with a regular expression (POSIX extended, like grep -E: use [0-9], not \\d). path is a directory or file to search (default: the working directory). Each hit is shown as path:line: text. Shows at most maxHits hits (default 100) or 50KB; lines longer than 500 characters are cut. Binary files, devices and directories named .git, node_modules, .venv, venv, __pycache__, .tox, dist, build or .mypy_cache are skipped unless path points into them; symbolic links inside directories are not followed. A first line starting with [partial] says what was left out. Paths are relative to the working directory or absolute inside the repository roots; paths starting with ~ and file: URLs are rejected, environment variables are not expanded.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression to search for." },
        path: { type: "string", description: "Directory or file to search (default: the working directory)." },
        ignoreCase: { type: "boolean", description: "Case-insensitive search (default false)." },
        maxHits: { type: "integer", minimum: 1, description: "Maximum number of hits to show (default 100)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
    replay: "safe",
    execute: async (_id, params, signal) => {
      const r = await retriever.search(params as SearchQuery, signal); // core 已按 parameters 校验过
      if (r.status === "failed") throw new ToolError(r.missing ?? "search failed");
      const head = [...(r.status === "partial" ? [`[partial] ${r.missing}`] : []), ...(r.warning ? [r.warning] : [])]; // [partial] 恒在首行（tools.md 1.1）
      const body = r.hits.length ? r.hits.map((h) => `${h.path}:${h.line}: ${h.text}`) : ["No matches found"];
      return toolResult(r.status, [...head, ...body].join("\n"));
    },
  };
}
