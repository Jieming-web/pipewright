// 少量行为对照（021 决定 3）：read 截断、edit 零次/多次匹配、write 覆盖，与 pi 1.5.1 的预录输出（pi-reference.jsonl）比较。
// 字段相同才算通过；有意不同的字段列在 EXPECTED_DIFFS，并断言它们确实不同（清单不能过期）。
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createEditTool } from "../../packages/engine-runner/src/tools/edit.js";
import { createReadTool } from "../../packages/engine-runner/src/tools/read.js";
import { createWriteTool } from "../../packages/engine-runner/src/tools/write.js";
import { fsChanges, readJsonl, snapshot, subst, toOurArgs } from "../helpers/tool-fixture.js";

const FIXTURE = resolve("tests/fixtures/sample-repo");
const INPUTS = new Map(readJsonl(resolve("tests/fixtures/tool-diff/diff-inputs.jsonl")).map((c) => [c.id, c]));
const PI = new Map(readJsonl(resolve("tests/fixtures/tool-diff/pi-reference.jsonl")).map((c) => [c.id, c]));

/** 有意不同 → # 决定 */
const EXPECTED_DIFFS: Record<string, Partial<Record<"isError" | "text", string>>> = {
  "read-trunc-lines": { text: "带行号、截断说明放首行 [partial]（验收 4、design 3.13）；总行数按实际 3000 行，pi 报 3001（T24-4 计划 Step 1）" },
  "read-trunc-bytes": { text: "同上：带行号、首行 [partial]、总行数 1000（pi 报 1001）" },
  "edit-not-found": { text: "错误文本写明 0 matches（#9）" },
  "edit-duplicate": { text: "错误文本写明 2 matches（#9）" },
  "write-overwrite": { text: "写明 overwrote existing file (<旧字节数> bytes)（验收 4）" },
};

const TOOLS = { read: createReadTool, edit: createEditTool, write: createWriteTool } as const;

/** read 显示出来的原文行：我们去掉行号与 [..] 提示行，pi 去掉末尾的 \n\n[..] 提示 */
const shownLines = (toolName: string, text: string, ours: boolean) =>
  toolName !== "read" ? undefined
  : ours ? text.split("\n").filter((l) => !l.startsWith("[")).map((l) => l.replace(/^ *\d+\t/, ""))
  : text.replace(/\n\n\[[^\n]*\]$/, "").split("\n");

async function runOurs(c: any) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fp-diff-")));
  const work = join(root, "work");
  try {
    cpSync(FIXTURE, work, { recursive: true });
    if (c.setup) execFileSync("bash", ["-c", c.setup], { cwd: work });
    const before = snapshot(root);
    let isError = false;
    let text: string;
    try {
      const r = await TOOLS[c.toolName as keyof typeof TOOLS]({ read: [work], write: work }).execute("c", toOurArgs(c.toolName, subst(c.args, root, work)) as never);
      text = r.content.map((x) => (x as { text: string }).text).join("");
    } catch (e) {
      isError = true;
      text = (e as Error).message;
    }
    return { isError, text, fsChanges: fsChanges(root, before, snapshot(root)) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("行为对照：与 pi 1.5.1 的差异只限 EXPECTED_DIFFS", () => {
  for (const id of Object.keys(EXPECTED_DIFFS)) {
    it(id, async () => {
      const c = INPUTS.get(id)!;
      const pi = PI.get(id)!;
      const ours = await runOurs(c);
      expect(ours.fsChanges).toEqual(pi.fsChanges);
      expect(shownLines(c.toolName, ours.text, true)).toEqual(shownLines(c.toolName, pi.text, false));
      for (const field of ["isError", "text"] as const) {
        if (EXPECTED_DIFFS[id]![field]) expect(ours[field]).not.toEqual(pi[field]);
        else expect(ours[field]).toEqual(pi[field]);
      }
    });
  }
});
