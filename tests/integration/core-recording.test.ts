import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordPiFixture } from "../../scripts/record-pi-fixtures.js";

const out = mkdtempSync(join(tmpdir(), "fp-rec-test-"));
afterAll(() => rmSync(out, { recursive: true, force: true }));

const FIXTURES = join(import.meta.dirname, "../fixtures/core-events");
const FILES = { text: "text-only", tool: "tool-call-then-text", retry: "retry", "retry-drop": "retry-drop" } as const;
type Scenario = keyof typeof FILES;

function load(path: string): any[] {
  const raw = readFileSync(path, "utf8");
  // 脱敏：不得含本机临时目录、家目录或真实时间戳
  expect(raw).not.toContain(tmpdir());
  expect(raw).not.toContain(homedir());
  expect(raw).not.toMatch(/"timestamp":[1-9]/);
  return raw.trimEnd().split("\n").map((l) => JSON.parse(l));
}

const isText = (e: any) => e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta";
const text = (es: any[]) => es.filter(isText).map((e) => e.assistantMessageEvent.delta).join("");

/** 与结束判定相关的事件骨架；连续的文本增量合并为一个 "text"。 */
function skeleton(es: any[]): string[] {
  const s: string[] = [];
  for (const e of es) {
    const l = isText(e) ? "text"
      : e.type === "message_end" && e.message.stopReason === "error" ? "message_end:error"
      : ["agent_end", "model_request_retry", "tool_execution_start", "tool_execution_end"].includes(e.type) ? e.type
      : null;
    if (l && !(l === "text" && s.at(-1) === "text")) s.push(l);
  }
  return s;
}

const checks: Record<Scenario, (es: any[]) => void> = {
  text(es) {
    expect(skeleton(es)).toEqual(["text", "agent_end"]);
    expect(text(es)).toBe("Hello, world");
  },
  tool(es) {
    expect(skeleton(es)).toEqual(["tool_execution_start", "tool_execution_end", "text", "agent_end"]);
    expect(es.find((e) => e.type === "tool_execution_start")).toMatchObject({ toolName: "bash", args: { command: "cat hello.txt" } });
    const end = es.find((e) => e.type === "tool_execution_end");
    expect(end).toMatchObject({ toolName: "bash", isError: false });
    expect(end.result.content[0].text).toBe("hello from fixture\nexit code: 0");
    expect(text(es)).toBe("The file says hello.");
  },
  retry(es) {
    // 重试在流式函数内完成（#14）：失败尝试没有 message_end，只有重试层的 model_request_retry；只有一个 agent_end
    expect(skeleton(es)).toEqual(["model_request_retry", "text", "agent_end"]);
    expect(es.find((e) => e.type === "model_request_retry")).toMatchObject({ attempt: 1, message: { stopReason: "error" } });
    expect(text(es)).toBe("recovered");
  },
  "retry-drop"(es) {
    // 0B.2 stream-drop：失败尝试已发出的增量不撤回，重试后从头再流一遍
    expect(skeleton(es)).toEqual(["text", "model_request_retry", "text", "agent_end"]);
    const retry = es.findIndex((e) => e.type === "model_request_retry");
    expect(es[retry].message.errorMessage).toMatch(/^terminated/);
    expect(text(es.slice(0, retry))).toBe("partial-");
    expect(text(es)).toBe("partial-recovered");
    const last = es.findLast((e) => e.type === "agent_end").messages.at(-1);
    expect(last.content).toEqual([{ type: "text", text: "recovered" }]);
  },
};

describe.each(Object.keys(FILES) as Scenario[])("core 事件样本：%s", (scenario) => {
  it("现场经真实 CoreEngine 录制（假服务无 errors，请求数等于脚本轮数）", async () => {
    const path = join(out, `${scenario}.jsonl`);
    await recordPiFixture(scenario, path); // 内部在 errors 非空或请求数不符时抛错
    checks[scenario](load(path));
  });

  it("仓库中的样本满足同样的断言", () => {
    checks[scenario](load(join(FIXTURES, `${FILES[scenario]}.jsonl`)));
  });
});
