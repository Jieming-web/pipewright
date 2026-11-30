import { spawn } from "node:child_process";
import { debugLog } from "../debug-log.js";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { ToolError, toolResult } from "./result.js";
import type { ToolRoots } from "./roots.js";

// #25：pi 没有默认超时；120 秒会截断 django 等的测试。登记为待验证的偏离
export const BASH_DEFAULT_TIMEOUT_SEC = 300;
export const BASH_MAX_TIMEOUT_SEC = 1200;
const MAX_CHARS = 30_000;
// #24：继承环境但去掉像密钥的变量；不用白名单（SWE-bench 容器靠 PATH 与 conda 变量跑测试）
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
// 与 pi 一致：shell 退出后再等 stdio 静默这么久；后台子进程占着管道时不一直等下去
const EXIT_STDIO_GRACE_MS = 100;

type Params = { command: string; timeoutSec?: number };

/**
 * tools.md 1.2。可见性只能靠容器：bash 能读写 ToolRoots 之外的任何路径。
 * processGroups 收集本工具启动过的进程组（pgid = bash 的 pid），运行结束时由引擎逐个 SIGKILL（含已退出命令留下的 & 子进程）。
 */
export function createBashTool(roots: ToolRoots, processGroups = new Set<number>()): AgentTool<object, Record<string, unknown>> {
  return {
    name: "bash",
    label: "bash",
    description: `Run a command with bash -c in ${roots.write}. stdout and stderr are merged; output longer than ${MAX_CHARS} characters keeps only the tail. The last line is the exit code, or why the command was stopped.`,
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to run." },
        timeoutSec: { type: "integer", minimum: 1, maximum: BASH_MAX_TIMEOUT_SEC, description: `Timeout in seconds (default ${BASH_DEFAULT_TIMEOUT_SEC}, max ${BASH_MAX_TIMEOUT_SEC}).` },
      },
      required: ["command"],
      additionalProperties: false,
    },
    replay: "never",
    execute: (_id, params, signal) => run(roots.write, params as Params, processGroups, signal), // core 已按 parameters 校验过
  };
}

function run(cwd: string, { command, timeoutSec = BASH_DEFAULT_TIMEOUT_SEC }: Params, processGroups: Set<number>, signal?: AbortSignal) {
  return new Promise<ReturnType<typeof toolResult>>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k)));
    // detached：子进程单独成进程组，超时或中止时整组 SIGKILL
    const child = spawn("bash", ["-c", command], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    debugLog(`bash spawn() returned pid=${child.pid}`);
    child.once("spawn", () => debugLog(`bash spawn event pid=${child.pid}`));
    if (child.pid !== undefined) processGroups.add(child.pid);
    let out = "";
    let total = 0;
    let killed: string | undefined;
    let grace: NodeJS.Timeout | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;

    const kill = (why: string) => {
      killed ??= why;
      try {
        process.kill(-child.pid!, "SIGKILL");
        debugLog(`bash kill(-${child.pid}) ${why} ok`);
      } catch (e) {
        // 进程组已不存在
        debugLog(`bash kill(-${child.pid}) ${why} ${(e as NodeJS.ErrnoException).code}`);
      }
    };
    const onData = (s: string) => {
      total += s.length;
      out += s;
      if (out.length > 2 * MAX_CHARS) out = out.slice(-MAX_CHARS); // 只留末尾，不把全部输出攒在内存里
      if (exit) grace?.refresh();
    };
    const timer = setTimeout(() => kill(`timed out after ${timeoutSec} s`), timeoutSec * 1000);
    const onAbort = () => (debugLog(`bash abort received pid=${child.pid}`), kill("aborted"));
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      signal?.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      const lines: string[] = [];
      if (total > MAX_CHARS) lines.push(`[partial] output truncated: showing last ${MAX_CHARS} of ${total} chars; re-run with head/tail/grep to see the rest`);
      const tail = out.slice(-MAX_CHARS);
      if (tail) lines.push(tail.endsWith("\n") ? tail.slice(0, -1) : tail);
      const code = exit?.code ?? exit?.signal;
      lines.push(killed ? `${killed}; process group killed` : `exit code: ${code}`);
      const text = lines.join("\n");
      if (killed || code !== 0) return reject(new ToolError(text));
      resolve(toolResult(total > MAX_CHARS ? "partial" : "complete", text, { exitCode: 0 }));
    };

    child.stdout.setEncoding("utf8").on("data", onData);
    child.stderr.setEncoding("utf8").on("data", onData);
    child.once("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new ToolError(`failed to start bash: ${e.message}`));
    });
    child.once("exit", (code, sig) => {
      debugLog(`bash exit pid=${child.pid} code=${code} signal=${sig}`);
      exit = { code, signal: sig };
      grace = setTimeout(finish, EXIT_STDIO_GRACE_MS);
    });
    child.once("close", finish);
  });
}
