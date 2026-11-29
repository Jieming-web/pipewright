// 运行时确认 pi-coding-agent 包根导出（只看 typeof / 函数形参个数，不调用任何模型）
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const pi: any = await import(pathToFileURL(join(realpathSync("node_modules/@earendil-works/pi-coding-agent"), "dist/index.js")).href);
const names = ["createReadTool", "createEditTool", "createWriteTool", "createBashTool", "createGrepTool", "createFindTool", "createLsTool",
  "createReadToolDefinition", "createEditToolDefinition", "createWriteToolDefinition", "createBashToolDefinition", "createGrepToolDefinition",
  "createCodingTools", "createReadOnlyTools", "createAllTools", "createLocalBashOperations", "truncateHead", "truncateTail", "truncateLine",
  "DEFAULT_MAX_LINES", "DEFAULT_MAX_BYTES", "withFileMutationQueue",
  "compact", "prepareCompaction", "shouldCompact", "findCutPoint", "generateSummary", "estimateTokens", "calculateContextTokens", "DEFAULT_COMPACTION_SETTINGS", "serializeConversation"];
for (const n of names) {
  const v = pi[n];
  console.log(n.padEnd(28), v === undefined ? "NOT EXPORTED" : typeof v === "function" ? `function/${v.length}` : JSON.stringify(v));
}
const t = pi.createReadTool("/tmp");
console.log("createReadTool(...) keys:", Object.keys(t).join(","));
