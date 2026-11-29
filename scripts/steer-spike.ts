// T24-1 一次性插话页面（保留作证据）：`pnpm exec tsx scripts/steer-spike.ts`，打开打印的地址，在 slow 工具的 10 秒里提交插话。
// 模型是 fake-openai-server（脚本：slow → slow → 文本），不调真实 API；运行结束后进程自行退出。
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, type AgentTool } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { startFakeOpenAIServer } from "../tests/helpers/fake-openai-server.js";

const fake = await startFakeOpenAIServer([
  { kind: "toolCall", name: "slow", args: {}, id: "c1" },
  { kind: "toolCall", name: "slow", args: {}, id: "c2" },
  { kind: "text", chunks: ["done"] },
]);
const model: Model<"openai-completions"> = {
  id: "fake-model", name: "fake-model", api: "openai-completions", provider: "fake", baseUrl: fake.baseUrl,
  reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 4096,
  compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false },
};
const slow: AgentTool = {
  name: "slow", label: "slow", description: "waits 10 s", parameters: { type: "object", properties: {} },
  execute: async (id) => {
    console.log(`tool ${id} start (10 s)`);
    await new Promise((r) => setTimeout(r, 10_000));
    console.log(`tool ${id} end`);
    return { content: [{ type: "text", text: `ok-${id}` }], details: {} };
  },
};
let n = 0;
const agent = new Agent({
  getApiKey: () => "fake-key",
  initialState: { model, tools: [slow] },
  streamFn: (m, ctx, o) => {
    const last = ctx.messages.filter((x) => x.role === "user").at(-1);
    console.log(`request #${++n} last user message: ${JSON.stringify(last?.content)}`);
    return streamSimple(m, ctx, o);
  },
});

const PAGE = `<!doctype html><meta charset="utf-8"><title>steer spike</title>
<form onsubmit="event.preventDefault();fetch('/steer',{method:'POST',body:t.value}).then(r=>r.text()).then(x=>o.textContent=x);t.value=''">
<input id="t" autofocus placeholder="插话"> <button>steer</button></form><pre id="o"></pre>`;
const http = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/") return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
  if (req.method === "POST" && req.url === "/steer") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      agent.steer({ role: "user", content: body, timestamp: Date.now() });
      console.log(`steer queued: ${JSON.stringify(body)}`);
      res.end("queued\n");
    });
    return;
  }
  res.writeHead(404).end();
});
await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
console.log(`steer spike on http://127.0.0.1:${(http.address() as AddressInfo).port}/`);

await agent.prompt("go");
console.log(`run finished; still queued: ${agent.hasQueuedMessages()}; fake server errors: ${JSON.stringify(fake.errors)}`);
http.close();
http.closeAllConnections();
await fake.close();
