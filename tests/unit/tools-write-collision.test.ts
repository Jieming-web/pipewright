import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWriteTool } from "../../packages/engine-runner/src/tools/write.js";

// 临时文件撞名（tools.md 1.3 落盘）：让 randomBytes 返回全 0，临时名就是目录里已有的 .fp-00000000
const { randomBytes, passthrough } = vi.hoisted(() => ({ randomBytes: vi.fn(), passthrough: { fn: undefined as unknown } }));
vi.mock("node:crypto", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:crypto")>();
  passthrough.fn = real.randomBytes;
  randomBytes.mockImplementation(real.randomBytes as never);
  return { ...real, randomBytes };
});

let work: string;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "fp-collide-")));
  writeFileSync(join(work, ".fp-00000000"), "someone else's temp file");
  writeFileSync(join(work, "t.py"), "old\n");
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
  randomBytes.mockReset();
  randomBytes.mockImplementation(passthrough.fn as never);
});
const write = (content: string) => createWriteTool({ read: [work], write: work }).execute("c", { path: "t.py", content });

describe("write：临时文件撞名时换名重试，只删自己创建的文件", () => {
  it("撞名一次后换名成功；别人的 .fp 文件原样保留，不留临时文件", async () => {
    randomBytes.mockReturnValueOnce(Buffer.alloc(4));
    await write("new\n");
    expect(readFileSync(join(work, "t.py"), "utf8")).toBe("new\n");
    expect(readFileSync(join(work, ".fp-00000000"), "utf8")).toBe("someone else's temp file");
    expect(readdirSync(work).sort()).toEqual([".fp-00000000", "t.py"]);
    expect(randomBytes).toHaveBeenCalledTimes(2);
  });

  it("一直撞名：重试 5 次后失败，目标与别人的 .fp 文件都不变", async () => {
    randomBytes.mockReturnValue(Buffer.alloc(4));
    await expect(write("new\n")).rejects.toThrow("cannot write t.py: EEXIST");
    expect(randomBytes).toHaveBeenCalledTimes(5);
    expect(readFileSync(join(work, "t.py"), "utf8")).toBe("old\n");
    expect(readFileSync(join(work, ".fp-00000000"), "utf8")).toBe("someone else's temp file");
    expect(readdirSync(work).sort()).toEqual([".fp-00000000", "t.py"]);
  });
});
