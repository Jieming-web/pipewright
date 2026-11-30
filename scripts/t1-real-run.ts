// T1 只读验收：五道题各起一个新 runner（独立进程组）、新内存会话与样例的临时 git 副本，逐题判分并写报告。
// 用法：pnpm tsx scripts/t1-real-run.ts --models <配置> --model <provider/id> --record-dir <目录> --output <报告> [--max-tool-calls 30] [--thinking off]
// 密钥等 env 由外层 Node 进程注入，本脚本不读 .env；也不解析 runner 录制的 pi 原始事件。
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { readGitContextFiles, spawnRunner, STOP_TIMEOUT_MS, type EngineClient, type RunnerProcess } from "../packages/engine-client/src/index.js";
import type { ContextFile, Decision, RunSnapshot, SequencedEvent, ToolRequest } from "../packages/engine-protocol/src/index.js";
import { gradeAnswer, type CallSite, type GradeResult } from "./t1-grade.js";

export const QUESTION_TIMEOUT_MS = 120_000;
export const MAX_TOOL_CALLS = 30;
/** 未给 --thinking 时传给 runner 并写进报告的级别（与 runner 的默认一致） */
const DEFAULT_THINKING = "off";
const ROOT = join(import.meta.dirname, "..");
const MAIN = join(ROOT, "packages/engine-runner/src/main.ts");
const FIXTURES = join(ROOT, "tests/fixtures");
const PROXY = join(ROOT, "eval/runtime/model-proxy.mjs");
/** 决定 022 第 5 条：采样参数与对照组相同，取自这份评测配置的 sampling，由模型代理写进每个请求 */
const SAMPLING_CONFIG = "eval/configs/qwen3.6.yaml";
const PROXY_START_TIMEOUT_MS = 15_000;
/** runner 只经代理访问模型，不需要任何密钥：去掉像密钥的变量（与 bash 工具的规则相同），真实 key 只在代理进程里 */
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
/** 声明给模型（runner --tools）并由拦截放行的工具；提示词与拒绝理由都由它生成 */
export const TOOLS = ["read", "search"] as const;
const TOOL_LIST = TOOLS.join("、");
/** runner 只激活 TOOLS（T24-5 起 read、search 是本项目工具；T24-2 时曾只有 bash） */
const RUNNER_TOOLS = TOOLS.join(",");
const STEPS = "先用工具查看需要的文件，确认后再作答；最终回答只输出 JSON 数组，不要用代码块包裹，不要加任何解释文字。";
const EXAMPLE = '[{"path":"example.py","line":12}]'; // 样例中没有 example.py：示例不含真实答案

type Question = { id: string; question: string; answers: CallSite[] };
export type RunOptions = {
  modelsPath: string;
  model: { provider: string; id: string };
  recordDir: string;
  sampleDir?: string;
  questionTimeoutMs?: number;
  stopTimeoutMs?: number;
  maxToolCalls?: number;
  /** 原样透传给 runner --thinking，由 runner 校验；未给时 off */
  thinking?: string;
};
export type QuestionResult = {
  id: string;
  workDir: string;
  recordFile: string;
  baseCommit?: string;
  engine?: RunSnapshot["engine"];
  contextFiles?: RunSnapshot["contextFiles"];
  terminal?: string;
  answer: string | null;
  /** 只在 run.settled 后判分；服务故障不判分 */
  grade?: GradeResult;
  serviceFailure?: string;
  /** 工具调用超过每题上限而取消；不判分 */
  limitExceeded?: string;
  /** 调用方拦截拒绝的调用 */
  denials: { toolName: string; input: unknown }[];
  /** 未声明工具的调用：pi 直接回 "Tool X not found"，不经过拦截 */
  undeclaredCalls: { toolName: string; input: unknown }[];
  /** 模型请求数、其中被中止的请求与用量：脚本只收统一运行事件，拿不到，如实写 null 与原因 */
  modelRequests: { count: null; aborted: null; usage: null; note: string };
  durationMs: number;
  runner: { pid?: number; exitCode: number | null; signal: string | null; forced: boolean; stopWaitMs?: number; stderr: string };
};
export type Report = {
  model: RunOptions["model"];
  modelsConfigSha256: string;
  conditions: {
    startedAt: string;
    source: { commit: string; dirty: boolean };
    modelEntry: ReturnType<typeof modelEntry>;
    sampling: { temperature: number; top_p: number; maxTokens: number | null; source: string; note: string };
    maxToolCalls: number;
    questionTimeoutMs: number;
    tools: readonly string[];
    /** 请求的思考级别（runner --thinking）；模型条目 reasoning:false 时 pi 实际按 off 运行 */
    thinking: string;
    /** PATH 上 grep 的版本行（search 依赖它，retrieval.md 2.1）；找不到为 null */
    grep: string | null;
  };
  versions: {
    sampleRepoHash: string;
    questionsHash: string;
    recorded: { sampleRepoHash: string; questionsHash: string };
    sources: Record<string, string>;
  };
  questions: QuestionResult[];
  summary: {
    allCorrect: boolean;
    passed: string[];
    formatErrors: { id: string; reason: string }[];
    contentErrors: { id: string; missing: string[]; extra: string[] }[];
    serviceFailures: { id: string; reason: string }[];
    limitExceeded: { id: string; reason: string }[];
  };
};

const MODEL_REQUESTS_NOTE =
  "统一运行事件（agent-events.md）不含模型请求边界、stopReason（含 aborted）与用量；本脚本不解析 pi 原始事件，无法给出请求数、被中止的请求与费用，需从 runner 录制的原始事件另行统计";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sampleFiles = (dir: string) => readdirSync(dir).filter((f) => /\.(py|md)$/.test(f)).sort();
// 与 tests/unit/sample-repo-answers.test.ts 相同：只算 .py/.md，name\0content\0 按名排序拼接
const sampleHash = (dir: string) => sha(sampleFiles(dir).map((f) => `${f}\0${readFileSync(join(dir, f), "utf8")}\0`).join(""));

function sourceHashes(): Record<string, string> {
  const files = ["scripts/t1-real-run.ts", "scripts/t1-grade.ts", "eval/runtime/model-proxy.mjs", SAMPLING_CONFIG];
  for (const pkg of ["engine-protocol", "engine-runner", "engine-client"]) {
    const src = join(ROOT, "packages", pkg, "src");
    for (const e of readdirSync(src, { recursive: true, withFileTypes: true }))
      if (e.isFile()) files.push(relative(ROOT, join(e.parentPath, e.name)).split(sep).join("/"));
  }
  return Object.fromEntries(files.sort().map((f) => [f, sha(readFileSync(join(ROOT, f)))]));
}

/** provider 与模型条目同一规则：apiKey 只保留 "$环境变量名" 引用，字面值与 headers（值可为字面密钥）不进报告 */
const redact = ({ apiKey, headers: _, ...rest }: Record<string, any>): Record<string, any> =>
  ({ ...rest, ...(apiKey !== undefined && { apiKey: /^\$[A-Za-z_]\w*$/.test(apiKey) ? apiKey : "<omitted>" }) });

/** 报告用的模型配置条目（脱敏；modelOverrides 不进报告） */
export function modelEntry(config: { providers?: Record<string, any> }, m: RunOptions["model"]) {
  const { models, modelOverrides: _, ...provider } = config.providers?.[m.provider] ?? {};
  const model = (models as Record<string, any>[] | undefined)?.find((x) => x.id === m.id);
  if (!model) return { provider: null, model: null };
  return { provider: redact(provider), model: redact(model) };
}

/**
 * 决定 022 第 5 条：在 runner 前启动评测模型代理（eval/runtime/model-proxy.mjs，只听 127.0.0.1），用对照组的采样参数覆盖每个请求。
 * 上游地址与 key 取自所选模型的 provider（key 只给代理进程）；返回改指代理的 models.json（key 换成占位值）。
 */
export async function startProxy(
  config: { providers?: Record<string, any> },
  m: RunOptions["model"],
  params: { temperature: number; top_p: number },
  { script = PROXY, timeoutMs = PROXY_START_TIMEOUT_MS } = {}, // 测试用：换成不会就绪的脚本、缩短时限
) {
  const provider = config.providers?.[m.provider];
  const model = (provider?.models as Record<string, any>[] | undefined)?.find((x) => x.id === m.id);
  if (!model) throw new Error(`model not found in models config: ${m.provider}/${m.id}`);
  const ref = model.apiKey ?? provider.apiKey ?? "";
  const key = ref.startsWith("$") ? process.env[ref.slice(1)] : ref || "none";
  if (!key) throw new Error(`missing environment variable ${ref.slice(1)} for provider ${m.provider}`);
  const route = { base: model.baseUrl ?? provider.baseUrl, keyEnv: "FP_T1_UPSTREAM_KEY", model: m.id, params };
  const dir = mkdtempSync(join(tmpdir(), "fp-t1p-")); // 先建临时目录：代理（持有真实 key）启动之后的任何失败都要把它杀掉
  const child = spawn(process.execPath, [script], {
    env: { PATH: process.env.PATH, FP_PROXY_PORT: "0", FP_PROXY_HOST: "127.0.0.1", FP_PROXY_ROUTES: JSON.stringify({ t1: route }), FP_T1_UPSTREAM_KEY: key },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const exited = new Promise<void>((ok) => child.once("exit", () => ok()));
  const stop = async (sig: NodeJS.Signals) => {
    if (child.exitCode === null && child.signalCode === null) child.kill(sig);
    await exited;
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    let err = "";
    let timer: NodeJS.Timeout | undefined;
    const port = await new Promise<number | undefined>((ok, fail) => {
      timer = setTimeout(() => fail(new Error(`model proxy did not start within ${timeoutMs} ms`)), timeoutMs);
      child.stderr!.on("data", (c) => {
        err += c;
        const hit = /model-proxy listening on (\d+)/.exec(err);
        if (hit) ok(Number(hit[1]));
      });
      void exited.then(() => ok(undefined));
    }).finally(() => clearTimeout(timer));
    if (port === undefined) throw new Error(`model proxy did not start: ${err.trim()}`);
    const { baseUrl: _b, apiKey: _k, ...rest } = model;
    const proxied = { ...provider, baseUrl: `http://127.0.0.1:${port}/t1`, apiKey: "key-is-only-in-the-proxy", models: [rest] };
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [m.provider]: proxied } }));
    return { modelsPath: join(dir, "models.json"), stop: () => stop("SIGTERM") };
  } catch (e) {
    await stop("SIGKILL");
    throw e;
  }
}

/**
 * 样例 .py/.md 的临时 git 副本，提交到 main；固定身份与时间，同一内容得到同一基准 commit。files 由副本的 git ls-files 生成。
 * runner 的工作目录 workDir 是从索引导出的纯文件：search 会搜隐藏文件，工作目录里不放 .git（search 另外也排除 .git）。
 */
export function makeRepo(sampleDir: string, dir: string, workDir: string): { files: string[]; baseCommit: string } {
  mkdirSync(dir);
  const files = sampleFiles(sampleDir);
  for (const f of files) copyFileSync(join(sampleDir, f), join(dir, f));
  const when = "2026-01-01T00:00:00Z";
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))), // 继承的 GIT_DIR 等会指向别的仓库
    GIT_AUTHOR_NAME: "t1", GIT_AUTHOR_EMAIL: "t1@localhost", GIT_AUTHOR_DATE: when,
    GIT_COMMITTER_NAME: "t1", GIT_COMMITTER_EMAIL: "t1@localhost", GIT_COMMITTER_DATE: when,
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: dir, env, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "--", ...files);
  git("commit", "-q", "--no-verify", "-m", "sample");
  git("checkout-index", "-a", `--prefix=${workDir}/`);
  return { files: git("ls-files", "-z").split("\0").filter(Boolean), baseCommit: git("rev-parse", "HEAD").trim() };
}

/** 规则只取基准仓库 main 引用上的 AGENTS.md，不读工作区 */
export const readRules = (dir: string): Promise<ContextFile[]> =>
  readGitContextFiles([{ repo: "sample", repoDir: dir, baseRef: "refs/heads/main", paths: ["AGENTS.md"] }]);

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/** 照 pi 1.5.1 read/grep 的解析（utils/paths.js resolvePath）：统一空白、去掉开头 @、展开 ~、file:// 转路径，再相对 cwd 解析。
 * 本项目的 read/search 不去 @、拒绝 ~ 与 file:（tools.md 1.3），与这里不完全一致；不会越界：@x 按 x 检查放行后，工具找的是副本内字面的 @x */
export function piResolve(input: string, cwd: string): string {
  let s = input.replace(UNICODE_SPACES, " ");
  if (s.startsWith("@")) s = s.slice(1);
  if (s === "~") s = homedir();
  else if (s.startsWith("~/")) s = join(homedir(), s.slice(2));
  if (/^file:\/\//.test(s)) s = fileURLToPath(s);
  return resolve(cwd, s);
}

/**
 * 调用方拦截（作者 2026-11-24 决定）：声明清单之外的工具一律拒绝（第二道防线）；
 * read 的 path、search 的 path（缺省为 "."）须解析软链接后落在副本内且已存在
 * （不存在的一律拒绝）。search 没有 glob 参数（多给的参数由 core 的参数校验拒绝）。
 */
export function toolDecision({ toolName, input }: Pick<ToolRequest, "toolName" | "input">, copyDir: string): Decision {
  if (!(TOOLS as readonly string[]).includes(toolName)) return { decision: "block", reason: `此任务不提供 ${toolName}，可用工具：${TOOL_LIST}` };
  try {
    // 拿不准就拒绝：输入不是普通对象时不依赖 pi 在拦截之前的参数校验
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("not an object");
    const raw = (input as { path?: unknown }).path;
    const path = toolName === "search" && raw === undefined ? "." : raw;
    if (typeof path !== "string") throw new Error("no path");
    const root = realpathSync(copyDir);
    const rel = relative(root, realpathSync(piResolve(path, root)));
    if (rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel))) return { decision: "allow" };
  } catch {} // 不存在或无法解析：拒绝
  return { decision: "block", reason: `只能访问仓库副本内已存在的路径，请用相对路径调用 ${TOOL_LIST}` };
}

/**
 * 刹车计数：tool.started 事件（含 pi 直接回 not found 的未声明工具）与拦截共用一个计数，按 callId 去重，
 * 两边谁先到都先计数，拦截判定时不依赖事件已到。越限时调用 onExceeded 一次；返回本次调用是否越限。
 */
export function createBrake(max: number, onExceeded: () => void) {
  const order = new Map<string, number>();
  let exceeded = false;
  const count = (callId: string) => {
    if (!order.has(callId)) order.set(callId, order.size + 1);
    const over = order.get(callId)! > max;
    if (over && !exceeded) {
      exceeded = true;
      onExceeded();
    }
    return over;
  };
  return { onToolStarted: count, onIntercept: count };
}

/** runner 子进程的环境（不含密钥变量）；grep 版本也在同样的环境里探测 */
export const runnerEnv = (tmp: string): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !SECRET_ENV.test(k))), TMPDIR: tmp });

function buildPrompt(q: Question, files: string[]): string {
  return [
    q.question,
    "",
    "仓库中的文件：",
    ...files.map((f) => `- ${f}`),
    "",
    `可用工具：${TOOL_LIST}。`,
    STEPS,
    `每个调用位置写成 {"path": 相对路径, "line": 行号}，格式示例：`,
    EXAMPLE,
  ].join("\n");
}

export async function runQuestion(q: Question, o: RunOptions): Promise<QuestionResult> {
  const timeoutMs = o.questionTimeoutMs ?? QUESTION_TIMEOUT_MS;
  const maxToolCalls = o.maxToolCalls ?? MAX_TOOL_CALLS;
  const t0 = performance.now();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fp-t1-")));
  const r: QuestionResult = {
    id: q.id, workDir: join(root, "repo"), recordFile: join(resolve(o.recordDir), `${q.id}.jsonl`),
    answer: null, denials: [], undeclaredCalls: [], modelRequests: { count: null, aborted: null, usage: null, note: MODEL_REQUESTS_NOTE }, durationMs: 0, runner: { exitCode: null, signal: null, forced: false, stderr: "" },
  };
  const failures: string[] = [];
  const TIMEOUT = new Error(`timed out after ${timeoutMs} ms`);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, fail) => (timer = setTimeout(() => fail(TIMEOUT), timeoutMs)));
  timeout.catch(() => {});
  const within = <T>(p: Promise<T>) => Promise.race([p, timeout]);
  let runner: RunnerProcess | undefined;
  let client: EngineClient | undefined;
  let started = false;
  const events: SequencedEvent[] = [];

  try {
    const gitDir = join(root, "git"); // 基准仓库在工作目录之外，越界 path 由拦截拒绝
    const { files, baseCommit } = makeRepo(o.sampleDir ?? join(FIXTURES, "sample-repo"), gitDir, r.workDir);
    r.baseCommit = baseCommit;
    const contextFiles = await readRules(gitDir);
    for (const d of ["sessions", "tmp"]) mkdirSync(join(root, d));
    runner = spawnRunner({
      args: ["--import", "tsx", MAIN, "--port", "0", "--models", resolve(o.modelsPath), "--workdir", r.workDir, "--sessions-root", join(root, "sessions"), "--record-pi-events", r.recordFile, "--tools", RUNNER_TOOLS, "--thinking", o.thinking ?? DEFAULT_THINKING],
      cwd: ROOT,
      // runner 的 scratchDir 建在 TMPDIR 下：指向本题临时目录，强杀后也由下面的 finally 一并删除
      env: runnerEnv(join(root, "tmp")),
      stopTimeoutMs: o.stopTimeoutMs,
    });
    r.runner.pid = runner.pid;
    client = await within(runner.connect());
    // 越限即经启动者取消（停止时限照常从此刻计）。已声明工具越限时取消先于拒绝发出，pi 不再发模型请求（≤ 上限 + 1）；
    // 未声明工具不经拦截，取消到达前 pi 可能已发出下一次请求，随后被中止（≤ 上限 + 2）
    const brake = createBrake(maxToolCalls, () => {
      r.limitExceeded = `tool calls exceeded --max-tool-calls ${maxToolCalls}`;
      runner!.cancel();
    });
    client.onEvent((e) => {
      events.push(e);
      if (e.type !== "tool.started") return;
      if (!(TOOLS as readonly string[]).includes(e.toolName)) r.undeclaredCalls.push({ toolName: e.toolName, input: e.input });
      brake.onToolStarted(e.callId);
    });
    client.onIntercept(async (req) => {
      const d: Decision = brake.onIntercept(req.callId) ? { decision: "block", reason: `本题工具调用已超过上限 ${maxToolCalls}，任务取消` } : toolDecision(req, r.workDir);
      if (d.decision !== "allow") r.denials.push({ toolName: req.toolName, input: req.input });
      return d;
    });
    await within(client.start({ sessionId: q.id, prompt: buildPrompt(q, files), model: o.model, contextFiles, interceptMode: "callback" }));
    started = true;
    const end = await within(client.waitForEnd());
    if (end.type === "run.failed") failures.push(`run.failed: ${end.reason}`);
    else if (end.type === "run.cancelled" && !r.limitExceeded) failures.push("run.cancelled");
  } catch (e) {
    failures.push(message(e));
    if (e === TIMEOUT && started) runner?.cancel();
    else runner?.terminate();
  } finally {
    clearTimeout(timer);
    if (runner) {
      const x = await runner.stop();
      r.runner = { pid: runner.pid, exitCode: x.code, signal: x.signal, forced: x.forced, stopWaitMs: x.stopWaitMs, stderr: runner.stderr() };
    }
    await client?.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }

  const startedEvent = events.find((e) => e.type === "run.started");
  if (startedEvent?.type === "run.started") ({ engine: r.engine, contextFiles: r.contextFiles } = startedEvent.snapshot);
  r.terminal = events.find((e) => ["run.settled", "run.failed", "run.cancelled"].includes(e.type))?.type;
  const last = events.findLast((e) => e.type === "message.completed");
  r.answer = last?.type === "message.completed" ? last.text : null;
  if (r.runner.forced) failures.push(`runner force-killed after ${o.stopTimeoutMs ?? STOP_TIMEOUT_MS} ms stop timeout`);
  else if (r.runner.exitCode !== 0) failures.push(`runner exited with code ${r.runner.exitCode} (signal ${r.runner.signal})`);
  if (failures.length) r.serviceFailure = failures.join("; ");
  else if (r.terminal === "run.settled" && !r.limitExceeded) r.grade = gradeAnswer(r.answer ?? "", q.answers);
  r.durationMs = Math.round(performance.now() - t0);
  return r;
}

export async function runAll(o: RunOptions): Promise<Report> {
  const qs = JSON.parse(readFileSync(join(FIXTURES, "sample-repo-questions.json"), "utf8"));
  const questions: Question[] = qs.questions;
  mkdirSync(o.recordDir, { recursive: true });
  const startedAt = new Date().toISOString();
  const config = readFileSync(o.modelsPath);
  const entry = modelEntry(JSON.parse(config.toString()), o.model);
  const { temperature, top_p } = parseYaml(readFileSync(join(ROOT, SAMPLING_CONFIG), "utf8")).sampling;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  const report: Report = {
    model: o.model,
    modelsConfigSha256: sha(config),
    conditions: {
      startedAt,
      source: { commit: git("rev-parse", "HEAD").trim(), dirty: git("status", "--porcelain") !== "" },
      modelEntry: entry,
      // 由集成测试对照上游（假服务）收到的请求体核对
      sampling: {
        temperature,
        top_p,
        maxTokens: entry.model?.maxTokens ?? null,
        source: SAMPLING_CONFIG,
        note: "temperature、top_p 由 runner 前的模型代理（eval/runtime/model-proxy.mjs）覆盖进每个请求，与对照组相同（决定 020 第 4、11 条，022 第 5 条）；runner 不读模型条目的 samplingParams；maxTokens 为按模型条目发送的上限，随剩余上下文截断，字段名 max_tokens/max_completion_tokens 由 compat 决定",
      },
      maxToolCalls: o.maxToolCalls ?? MAX_TOOL_CALLS,
      questionTimeoutMs: o.questionTimeoutMs ?? QUESTION_TIMEOUT_MS,
      tools: TOOLS,
      thinking: o.thinking ?? DEFAULT_THINKING,
      grep: spawnSync("grep", ["--version"], { encoding: "utf8", env: runnerEnv(tmpdir()) }).stdout?.split("\n")[0] || null,
    },
    versions: {
      sampleRepoHash: sampleHash(o.sampleDir ?? join(FIXTURES, "sample-repo")),
      questionsHash: sha(JSON.stringify(questions)),
      recorded: { sampleRepoHash: qs.sampleRepoHash, questionsHash: qs.questionsHash },
      sources: sourceHashes(),
    },
    questions: [],
    summary: { allCorrect: false, passed: [], formatErrors: [], contentErrors: [], serviceFailures: [], limitExceeded: [] },
  };
  const s = report.summary;
  const proxy = await startProxy(JSON.parse(config.toString()), o.model, { temperature, top_p });
  try {
    for (const q of questions) {
      const r = await runQuestion(q, { ...o, modelsPath: proxy.modelsPath });
      report.questions.push(r);
      if (r.serviceFailure) s.serviceFailures.push({ id: r.id, reason: r.serviceFailure });
      else if (r.limitExceeded) s.limitExceeded.push({ id: r.id, reason: r.limitExceeded });
      else if (r.grade?.error) s.formatErrors.push({ id: r.id, reason: r.grade.error });
      else if (r.grade?.passed) s.passed.push(r.id);
      else s.contentErrors.push({ id: r.id, missing: r.grade!.missing, extra: r.grade!.extra });
    }
  } finally {
    await proxy.stop();
  }
  s.allCorrect = s.passed.length === questions.length;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let v: Record<string, string | undefined>;
  try {
    ({ values: v } = parseArgs({ options: Object.fromEntries(["models", "model", "record-dir", "output", "max-tool-calls", "thinking"].map((k) => [k, { type: "string" as const }])) }));
  } catch (e) {
    process.stderr.write(`t1-real-run: ${message(e)}\n`);
    process.exit(2);
  }
  const missing = ["models", "model", "record-dir", "output"].filter((k) => !v[k]);
  const slash = v.model?.indexOf("/") ?? -1;
  if (missing.length || slash <= 0 || slash === v.model!.length - 1) {
    process.stderr.write(`t1-real-run: required --models --model <provider/id> --record-dir --output${missing.length ? `; missing ${missing.join(", ")}` : ""}\n`);
    process.exit(2);
  }
  const max = v["max-tool-calls"] ?? String(MAX_TOOL_CALLS);
  if (!/^[1-9]\d*$/.test(max)) {
    process.stderr.write(`t1-real-run: --max-tool-calls must be a positive integer, got ${max}\n`);
    process.exit(2);
  }
  let report: Report;
  try {
    report = await runAll({ modelsPath: v.models!, model: { provider: v.model!.slice(0, slash), id: v.model!.slice(slash + 1) }, recordDir: v["record-dir"]!, maxToolCalls: Number(max), thinking: v.thinking });
    writeFileSync(v.output!, JSON.stringify(report, null, 2) + "\n");
  } catch (e) {
    // 跑题之前或写报告时出错：与答错（1）、参数错（2）区分
    process.stderr.write(`t1-real-run: ${message(e)}\n`);
    process.exit(3);
  }
  process.stdout.write(JSON.stringify(report.summary) + "\n");
  process.exit(report.summary.allCorrect ? 0 : 1);
}
