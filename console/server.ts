/**
 * ForgePilot Console — local web UI for the engine runner and the eval traces.
 *
 *   node --import tsx console/server.ts [--port 5178]
 *
 * Binds to 127.0.0.1 only. Launches runs through the repo's own spawnRunner/EngineClient,
 * answers intercept/confirm requests from the browser, and serves eval/traces read-only.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { parseArgs } from "node:util";
import type { Confirmation, Decision, SequencedEvent } from "../packages/engine-protocol/src/index.js";
import { spawnRunner, type RunnerProcess } from "../packages/engine-client/src/index.js";
import { fakeModelsJson, startFakeOpenAIServer, type FakeOpenAIServer, type ScriptedTurn } from "../tests/helpers/fake-openai-server.js";

const ROOT = resolve(import.meta.dirname, "..");
const PUBLIC = join(import.meta.dirname, "public");
const TRACES = join(ROOT, "eval", "traces");
const SAMPLE_REPO = join(ROOT, "tests", "fixtures", "sample-repo");
const RUNNER_DIST = join(ROOT, "packages", "engine-runner", "dist", "main.js");
const RUNNER_SRC = join(ROOT, "packages", "engine-runner", "src", "main.ts");
const TOOLS = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"];
const READ_ONLY = new Set(["read", "grep", "find", "ls"]);
const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const { values: cli } = parseArgs({ options: { port: { type: "string", default: "5178" } } });
const PORT = Number(cli.port);

// ───────────────────────────── helpers ─────────────────────────────

const git = (...args: string[]) => {
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
const readJson = (p: string) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return undefined;
  }
};
const readText = (p: string, max = 2_000_000) => {
  try {
    const s = readFileSync(p, "utf8");
    return s.length > max ? s.slice(0, max) + "\n… (truncated)" : s;
  } catch {
    return undefined;
  }
};
const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};
function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
async function body(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const c of req) {
    raw += c;
    if (raw.length > 1_000_000) throw new Error("request body too large");
  }
  return raw ? JSON.parse(raw) : {};
}
/** Merge consecutive text.delta events so timelines stay small */
function compact(events: SequencedEvent[]): SequencedEvent[] {
  const out: SequencedEvent[] = [];
  for (const e of events) {
    const last = out.at(-1);
    if (e.type === "text.delta" && last?.type === "text.delta") (last as { text: string }).text += e.text;
    else out.push({ ...e });
  }
  return out;
}

// ───────────────────────────── traces ─────────────────────────────

function findAttempts(dir: string, acc: string[] = []): string[] {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name === "grade" || d.name === "fp-out") continue;
    const p = join(dir, d.name);
    if (existsSync(join(p, "record.json"))) acc.push(p);
    else findAttempts(p, acc);
  }
  return acc;
}
function gradeOf(attemptDir: string) {
  const g = join(attemptDir, "grade");
  if (!existsSync(g)) return undefined;
  for (const n of readdirSync(g).sort().reverse()) {
    const rep = readJson(join(g, n, "report.json"));
    if (rep) {
      const v = Object.values(rep)[0] as any;
      return v;
    }
  }
}
function listTraces() {
  if (!existsSync(TRACES)) return [];
  return readdirSync(TRACES, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const dir = join(TRACES, d.name);
      const attempts = findAttempts(dir).map((a) => {
        const r = readJson(join(a, "record.json")) ?? {};
        return { resolved: r.grade_status === "resolved", usage: r.usage, wall: r.wall_s, model: r.snapshot?.model };
      });
      const sum = (f: (a: (typeof attempts)[number]) => number) => attempts.reduce((s, a) => s + (f(a) || 0), 0);
      return {
        name: d.name,
        attempts: attempts.length,
        resolved: attempts.filter((a) => a.resolved).length,
        model: attempts.find((a) => a.model)?.model ?? null,
        inputTokens: sum((a) => a.usage?.input),
        outputTokens: sum((a) => a.usage?.output),
        wallSeconds: sum((a) => a.wall),
      };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}
function traceDetail(name: string) {
  const dir = resolve(TRACES, name);
  if (!inside(TRACES, dir) || !existsSync(dir)) return undefined;
  return {
    name,
    manifest: readText(join(dir, "MANIFEST.md")),
    summaryMd: readText(join(dir, "summary.md")),
    run: readJson(join(dir, "run.json")),
    attempts: findAttempts(dir).map((a) => {
      const g = gradeOf(a);
      return {
        path: relative(dir, a).split(sep).join("/"),
        record: readJson(join(a, "record.json")),
        tests: g
          ? {
              resolved: g.resolved,
              f2p: { pass: g.tests_status?.FAIL_TO_PASS?.success?.length ?? 0, fail: g.tests_status?.FAIL_TO_PASS?.failure?.length ?? 0 },
              p2p: { pass: g.tests_status?.PASS_TO_PASS?.success?.length ?? 0, fail: g.tests_status?.PASS_TO_PASS?.failure?.length ?? 0 },
            }
          : null,
      };
    }),
  };
}
function attemptDetail(name: string, path: string) {
  const dir = resolve(TRACES, name, path);
  if (!inside(TRACES, dir) || !existsSync(join(dir, "record.json"))) return undefined;
  const events = (readText(join(dir, "events.jsonl"), 50_000_000) ?? "")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return undefined;
      }
    })
    .filter(Boolean);
  return { record: readJson(join(dir, "record.json")), patch: readText(join(dir, "patch.diff")) ?? "", grade: gradeOf(dir) ?? null, events: compact(events) };
}

// ───────────────────────────── live runs ─────────────────────────────

type Entry =
  | { kind: "event"; event: SequencedEvent }
  | { kind: "intercept"; callId: string; toolName: string; input?: unknown; auto: boolean }
  | { kind: "intercept.answer"; callId: string; decision: Decision; by: string }
  | { kind: "confirm"; confirmId: string; callId: string; toolName: string; reason: string; input?: unknown }
  | { kind: "confirm.answer"; confirmId: string; approved: boolean; reason?: string }
  | { kind: "status"; status: RunStatus; message?: string }
  | { kind: "log"; level: "info" | "error"; message: string };
type RunStatus = "starting" | "running" | "settled" | "failed" | "cancelled" | "error";
type Approval = "manual" | "readonly" | "all";

interface Run {
  id: string;
  createdAt: string;
  prompt: string;
  model: { provider: string; id: string };
  workDir: string;
  tools: string[];
  approval: Approval;
  demo: boolean;
  status: RunStatus;
  entries: Entry[];
  listeners: Set<ServerResponse>;
  intercepts: Map<string, (d: Decision) => void>;
  confirms: Map<string, (c: Confirmation) => void>;
  runner?: RunnerProcess;
  fake?: FakeOpenAIServer;
  jobId?: string;
  /** resolves once the runner has stopped and cleanup is done */
  done: Promise<void>;
}
const runs = new Map<string, Run>();
let runSeq = 0;

function push(run: Run, entry: Entry) {
  run.entries.push(entry);
  const line = `data: ${JSON.stringify(entry)}\n\n`;
  for (const res of run.listeners) res.write(line);
}
function setStatus(run: Run, status: RunStatus, message?: string) {
  run.status = status;
  push(run, { kind: "status", status, message });
}

function demoScript(): ScriptedTurn[] {
  const words = (s: string) => s.match(/\S+\s*/g) ?? [s];
  // one scripted turn per model request; a plain-text turn ends the run, so only the last one is text
  return [
    { kind: "toolCall", name: "ls", args: { path: "." }, id: "demo-ls", chunkDelayMs: 30 },
    { kind: "toolCall", name: "read", args: { path: "README.md" }, id: "demo-readme", chunkDelayMs: 30 },
    { kind: "toolCall", name: "read", args: { path: "orders.py" }, id: "demo-read", chunkDelayMs: 30 },
    {
      kind: "toolCall",
      name: "write",
      args: { path: "NOTES.md", content: "# Review notes\n\n- orders.py: entry point for order handling.\n- Consider adding tests for billing edge cases.\n" },
      id: "demo-write",
      chunkDelayMs: 30,
    },
    {
      kind: "text",
      chunkDelayMs: 30,
      chunks: words(
        "Here is what I found:\n\n" +
          "1. The repo is a small Python service: `orders.py`, `billing.py`, `notify.py`, `audit.py` and helpers.\n" +
          "2. `orders.py` is the entry point that wires billing and notifications together.\n" +
          "3. I drafted review notes in `NOTES.md` (only if you approved the write).\n\n" +
          "This was a **demo run** — a scripted fake model drove the real pi engine, runner, and intercept protocol.",
      ),
    },
  ];
}

async function startRun(o: {
  prompt: string;
  demo: boolean;
  workDir?: string;
  modelsPath?: string;
  model?: { provider: string; id: string };
  tools: string[];
  thinking: string;
  approval: Approval;
  /** demo only: scripted model turns (default: the repo tour) */
  script?: ScriptedTurn[];
  /** demo only: tools the script needs */
  forceTools?: string[];
  jobId?: string;
}): Promise<Run> {
  const id = `run-${++runSeq}`;
  const scratch = mkdtempSync(join(tmpdir(), "fp-console-"));
  mkdirSync(join(scratch, "sessions"));
  let workDir = o.workDir ?? "";
  let modelsPath = o.modelsPath ?? "";
  let model = o.model ?? { provider: "", id: "" };
  let tools = o.tools.filter((t) => TOOLS.includes(t));

  let finish!: () => void;
  const run: Run = {
    done: new Promise<void>((ok) => (finish = ok)),
    jobId: o.jobId,
    id,
    createdAt: new Date().toISOString(),
    prompt: o.prompt,
    model,
    workDir,
    tools,
    approval: o.approval,
    demo: o.demo,
    status: "starting",
    entries: [],
    listeners: new Set(),
    intercepts: new Map(),
    confirms: new Map(),
  };

  if (o.demo) {
    if (!workDir) {
      workDir = join(scratch, "workspace");
      cpSync(SAMPLE_REPO, workDir, { recursive: true });
    }
    run.fake = await startFakeOpenAIServer(o.script ?? demoScript());
    modelsPath = join(scratch, "models.json");
    writeFileSync(modelsPath, JSON.stringify(fakeModelsJson(run.fake.baseUrl)));
    model = { provider: "fake", id: "fake-model" };
    tools = Array.from(new Set([...tools, ...(o.forceTools ?? ["ls", "read", "write"])]));
  } else {
    if (!workDir || !isAbsolute(workDir) || !existsSync(workDir) || !statSync(workDir).isDirectory()) throw new Error("Working directory must be an existing absolute path");
    if (!modelsPath || !existsSync(modelsPath)) throw new Error("models.json path does not exist");
    if (!model.provider || !model.id) throw new Error("Choose a provider and model id");
  }
  Object.assign(run, { workDir, model, tools });
  runs.set(id, run);

  const entry = existsSync(RUNNER_DIST) ? [RUNNER_DIST] : ["--import", "tsx", RUNNER_SRC];
  const args = [
    ...entry,
    "--port", "0",
    "--models", resolve(modelsPath),
    "--workdir", workDir,
    "--sessions-root", join(scratch, "sessions"),
    "--tools", tools.join(","),
    "--thinking", THINKING.includes(o.thinking) ? o.thinking : "off",
    "--intercept-timeout-ms", "900000",
    "--confirm-timeout-ms", "900000",
  ];
  push(run, { kind: "log", level: "info", message: `Spawning runner (${existsSync(RUNNER_DIST) ? "dist build" : "tsx source"}) in ${workDir}` });

  void (async () => {
    const runner = (run.runner = spawnRunner({ args, cwd: ROOT }));
    try {
      const port = await runner.listening;
      push(run, { kind: "log", level: "info", message: `Runner listening on 127.0.0.1:${port}` });
      const client = await runner.connect();
      client.onEvent((e) => {
        push(run, { kind: "event", event: e });
        if (e.type === "run.settled") setStatus(run, "settled");
        if (e.type === "run.failed") setStatus(run, "failed", e.reason);
        if (e.type === "run.cancelled") setStatus(run, "cancelled");
      });
      client.onError((e) => push(run, { kind: "log", level: "error", message: `${e.code}: ${e.message}` }));
      client.onIntercept(async (req) => {
        const auto = run.approval === "all" || (run.approval === "readonly" && READ_ONLY.has(req.toolName));
        push(run, { kind: "intercept", ...req, auto });
        const decision: Decision = auto
          ? { decision: "allow" }
          : await new Promise<Decision>((ok) => run.intercepts.set(req.callId, ok));
        run.intercepts.delete(req.callId);
        push(run, { kind: "intercept.answer", callId: req.callId, decision, by: auto ? "policy" : "you" });
        return decision;
      });
      client.onConfirm(async (req) => {
        push(run, { kind: "confirm", ...req });
        const c = await new Promise<Confirmation>((ok) => run.confirms.set(req.confirmId, ok));
        run.confirms.delete(req.confirmId);
        push(run, { kind: "confirm.answer", confirmId: req.confirmId, approved: c.approved, reason: c.reason });
        return c;
      });
      await client.start({ sessionId: id, prompt: run.prompt, model, contextFiles: [], interceptMode: "callback" });
      setStatus(run, "running");
      await client.waitForEnd().catch((e: Error) => {
        if (run.status === "running" || run.status === "starting") setStatus(run, "error", e.message);
      });
    } catch (e) {
      setStatus(run, "error", (e as Error).message + (runner.stderr() ? `\n${runner.stderr()}` : ""));
    } finally {
      // release anything still waiting on the user
      for (const [callId, r] of run.intercepts) (r({ decision: "block", reason: "run ended" }), run.intercepts.delete(callId));
      for (const [confirmId, r] of run.confirms) (r({ approved: false, by: "console", reason: "run ended" }), run.confirms.delete(confirmId));
      try {
        const s = await runner.stop();
        push(run, { kind: "log", level: s.code === 0 ? "info" : "error", message: `Runner exited with code ${s.code}${s.forced ? " (force-killed)" : ""}` });
      } catch (e) {
        push(run, { kind: "log", level: "error", message: `Runner stop failed: ${(e as Error).message}` });
      }
      await run.fake?.close();
      // keep the demo workspace around so its files can be inspected; drop only session scratch
      rmSync(join(scratch, "sessions"), { recursive: true, force: true });
      for (const res of run.listeners) res.write(`event: end\ndata: {}\n\n`);
      finish();
    }
  })();
  return run;
}

const runSummary = (r: Run) => ({
  id: r.id,
  createdAt: r.createdAt,
  prompt: r.prompt,
  model: r.model,
  workDir: r.workDir,
  tools: r.tools,
  approval: r.approval,
  demo: r.demo,
  status: r.status,
  pending: r.intercepts.size + r.confirms.size,
  jobId: r.jobId ?? null,
});

// ───────────────────────────── fix-a-bug jobs ─────────────────────────────
//
// Pull a repo into a scratch workspace → run its tests (baseline) → let the agent write a regression test and fix the
// code → the platform verifies by rule, not by the model's word:
//   1. the agent's new test fails on the original code,
//   2. the full suite passes on the fixed code,
//   3. every test that passed before still passes.
// If verification fails, the failure goes back to the agent for another round (up to maxRounds, or until no progress).

const BUGGY_REPO = join(import.meta.dirname, "fixtures", "buggy-shop");
const DEMO_BUG =
  "Customers with a percentage coupon are overcharged. A 10% coupon on a $250.00 order should bring the price to $225.00 before tax, but checkout shows $240.00.";
const DEMO_TEST_CMD = "python -m unittest discover -s tests -v";
const IGNORE_DIRS = new Set(["node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".tox", "dist", "build"]);
const DIFF_EXCLUDES = [":(exclude,glob)**/__pycache__/**", ":(exclude,glob)**/*.pyc", ":(exclude,glob)**/.pytest_cache/**"];

type TestStatus = "pass" | "fail" | "error" | "skip";
interface TestRun {
  cmd: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
  tests: Record<string, TestStatus>;
}
interface Verdict {
  fixed: boolean;
  checks: { label: string; ok: boolean; detail?: string }[];
  reproTests: string[];
  regressions: string[];
  changedFiles: string[];
}
type StepKey = "pull" | "baseline" | "agent" | "verify" | "review";
type StepState = "pending" | "active" | "done" | "failed" | "skipped";
type JobStatus = "running" | "fixed" | "not_fixed" | "error" | "cancelled";
interface FixJob {
  id: string;
  createdAt: string;
  source: { kind: "demo" | "git" | "local"; value: string };
  bug: string;
  testCmd: string;
  maxRounds: number;
  demo: boolean;
  modelsPath: string;
  model: { provider: string; id: string };
  tools: string[];
  thinking: string;
  approval: Approval;
  status: JobStatus;
  message?: string;
  workDir: string;
  steps: Record<StepKey, { state: StepState; detail?: string }>;
  baseline?: TestRun;
  rounds: { n: number; runId: string; status?: RunStatus; verdict?: Verdict; after?: TestRun; repro?: TestRun }[];
  diff: string;
  listeners: Set<ServerResponse>;
  cancelled: boolean;
  currentRun?: Run;
}
const jobs = new Map<string, FixJob>();
let jobSeq = 0;

const jobView = (j: FixJob) => {
  const { listeners, currentRun, ...rest } = j;
  return rest;
};
function emitJob(j: FixJob) {
  const line = `data: ${JSON.stringify(jobView(j))}\n\n`;
  for (const res of j.listeners) res.write(line);
}
function step(j: FixJob, key: StepKey, state: StepState, detail?: string) {
  j.steps[key] = { state, detail: detail ?? j.steps[key].detail };
  emitJob(j);
}

/** git in a scratch workspace: never runs hooks, never needs a global identity */
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=ForgePilot", "-c", "user.email=forgepilot@localhost", "-c", "core.autocrlf=false", "-c", "core.hooksPath=.fp-no-hooks", ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180_000,
  });

const copyRepo = (from: string, to: string, withGit = true) =>
  cpSync(from, to, {
    recursive: true,
    filter: (src) => {
      const name = src.split(/[\\/]/).at(-1) ?? "";
      if (IGNORE_DIRS.has(name) && src !== from) return false;
      if (!withGit && name === ".git") return false;
      return true;
    },
  });

function runTests(cmd: string, cwd: string, timeoutMs = 300_000): Promise<TestRun> {
  const t0 = Date.now();
  return new Promise((ok) => {
    const child = spawn(cmd, { cwd, shell: true, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", CI: "1" } });
    let out = "";
    let timedOut = false;
    const add = (b: Buffer) => {
      out += b.toString("utf8");
      if (out.length > 400_000) out = out.slice(-400_000);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
      else child.kill("SIGKILL");
    }, timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      ok({ cmd, exitCode: code, timedOut, durationMs: Date.now() - t0, output: out.length > 30_000 ? "… (earlier output trimmed)\n" + out.slice(-30_000) : out, tests: parseTests(out) });
    };
    child.on("error", (e) => ((out += `\n${e.message}`), done(null)));
    child.on("close", (code) => done(code));
  });
}

/** Per-test results from `python -m unittest -v` or `pytest -v` output; empty when the format is unknown */
function parseTests(out: string): Record<string, TestStatus> {
  const res: Record<string, TestStatus> = {};
  const lines = out.split(/\r?\n/);
  const map = (s: string): TestStatus | undefined =>
    /^ok\b|^PASSED/.test(s) ? "pass" : /^FAIL|^FAILED/.test(s) ? "fail" : /^ERROR/.test(s) ? "error" : /^skipped|^SKIPPED/.test(s) ? "skip" : undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const py = /^(\S+::\S+)\s+(PASSED|FAILED|ERROR|SKIPPED)/.exec(l);
    if (py) {
      res[py[1]!] = map(py[2]!)!;
      continue;
    }
    const ut = /^(\w+) \(([\w.]+)\)/.exec(l);
    if (!ut || ut[2] === "unittest.loader._FailedTest") continue;
    const id = ut[2]!.endsWith("." + ut[1]) ? ut[2]! : `${ut[2]}.${ut[1]}`;
    // status is on the same line, or on the next line when the test has a docstring
    const tail = /\.\.\. (.+)$/.exec(l) ?? /\.\.\. (.+)$/.exec(lines[i + 1] ?? "");
    const st = tail ? map(tail[1]!) : undefined;
    if (st) res[id] = st;
  }
  return res;
}

const isTestPath = (f: string) => /(^|\/)(tests?|__tests__|spec)\//.test(f) || /(^|\/)test_[^/]*\.py$|_test\.(py|go)$|\.(test|spec)\.[cm]?[jt]sx?$/.test(f);

function diffOf(ws: string) {
  gitIn(ws, "add", "-A", "--", ".", ...DIFF_EXCLUDES);
  const diff = gitIn(ws, "diff", "--cached", "--no-color", "HEAD");
  const files = gitIn(ws, "diff", "--cached", "--name-status", "HEAD")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [st, ...rest] = l.split("\t");
      return { status: st!, path: rest.at(-1)! };
    });
  return { diff, files };
}

function fixPrompt(j: FixJob) {
  return [
    "You are fixing a bug in the repository in your working directory.",
    "",
    "Bug report:",
    j.bug.trim(),
    "",
    "Work like this:",
    "1. Find the cause. Read the relevant code before changing anything.",
    "2. Add a regression test that reproduces the bug, in a new test file next to the existing tests. It must fail on the current code.",
    "3. Fix the code with the smallest change that makes the new test pass. Do not weaken or delete existing tests.",
    `4. If you can run commands, run the tests with: ${j.testCmd}`,
    "",
    "Afterwards the platform checks your work itself: your new test must fail on the original code and pass on your fixed code, and every test that passed before must still pass.",
    "Finish with a short summary: the cause, the fix, and the test you added.",
  ].join("\n");
}
function retryPrompt(j: FixJob, last: NonNullable<FixJob["rounds"][number]>) {
  const failed = last.verdict?.checks.filter((c) => !c.ok).map((c) => `- ${c.label}${c.detail ? `: ${c.detail}` : ""}`) ?? [];
  return [
    fixPrompt(j),
    "",
    "A previous attempt already changed files in this workspace, but it did NOT pass the platform's verification:",
    ...failed,
    "",
    "Test output on the current code (last part):",
    "```",
    (last.after?.output ?? "").slice(-4000),
    "```",
    "Continue from the current state of the files and fix what is still wrong.",
  ].join("\n");
}

function fixScript(): ScriptedTurn[] {
  const words = (s: string) => s.match(/\S+\s*/g) ?? [s];
  const test = [
    "import unittest",
    "",
    "from cart import Cart",
    "from pricing import apply_discount",
    "",
    "",
    "class CouponBugTests(unittest.TestCase):",
    '    """Regression tests for the coupon overcharge bug report."""',
    "",
    "    def test_percentage_coupon_on_250_order(self):",
    "        self.assertEqual(apply_discount(250.0, 10), 225.0)",
    "",
    "    def test_cart_total_with_coupon(self):",
    "        c = Cart()",
    '        c.add("chair", 250.0)',
    "        self.assertEqual(c.total(coupon_percent=10), 243.0)",
    "",
    "",
    'if __name__ == "__main__":',
    "    unittest.main()",
    "",
  ].join("\n");
  return [
    { kind: "toolCall", name: "ls", args: { path: "." }, id: "fix-ls", chunkDelayMs: 25 },
    { kind: "toolCall", name: "read", args: { path: "cart.py" }, id: "fix-read-cart", chunkDelayMs: 25 },
    { kind: "toolCall", name: "read", args: { path: "pricing.py" }, id: "fix-read-pricing", chunkDelayMs: 25 },
    { kind: "toolCall", name: "read", args: { path: "tests/test_pricing.py" }, id: "fix-read-tests", chunkDelayMs: 25 },
    { kind: "toolCall", name: "write", args: { path: "tests/test_coupon_bug.py", content: test }, id: "fix-write-test", chunkDelayMs: 25 },
    {
      kind: "toolCall",
      name: "edit",
      args: { path: "pricing.py", edits: [{ oldText: "    return round(total - percent, 2)", newText: "    return round(total * (100 - percent) / 100, 2)" }] },
      id: "fix-edit",
      chunkDelayMs: 25,
    },
    {
      kind: "text",
      chunkDelayMs: 25,
      chunks: words(
        "**Cause:** `apply_discount` in `pricing.py` subtracted the coupon *percentage* as if it were dollars (`total - percent`), so a 10% coupon on $250 took off $10 instead of $25.\n\n" +
          "**Fix:** compute the discount as a percentage: `total * (100 - percent) / 100`.\n\n" +
          "**Test:** added `tests/test_coupon_bug.py` with the exact case from the report ($250 with 10% → $225) and a cart-level check with tax.\n\n" +
          "_Demo run: a scripted model drove the real engine; the platform runs the tests and decides whether the fix holds._",
      ),
    },
  ];
}

function judge(j: FixJob, after: TestRun, repro: TestRun | undefined, files: { status: string; path: string }[]): Verdict {
  const base = j.baseline!;
  const testFiles = files.filter((f) => f.status[0] !== "D" && isTestPath(f.path)).map((f) => f.path);
  const parsed = Object.keys(after.tests).length > 0;
  const newTests = Object.keys(after.tests).filter((t) => !(t in base.tests));
  const regressions = Object.entries(base.tests)
    .filter(([t, s]) => s === "pass" && after.tests[t] !== "pass")
    .map(([t]) => `${t} (${after.tests[t] ?? "missing"})`);
  const reproFails = repro ? (parsed && newTests.length ? newTests.some((t) => repro.tests[t] !== "pass") && repro.exitCode !== 0 : repro.exitCode !== 0) : false;
  const newPass = newTests.every((t) => after.tests[t] === "pass");
  const suiteOk = after.exitCode === 0 && !after.timedOut;
  const codeFiles = files.filter((f) => !isTestPath(f.path)).map((f) => f.path);
  const short = (t: string) => t.split(/[.:]+/).at(-1) ?? t;
  const checks = [
    { label: "Agent added or changed a test", ok: testFiles.length > 0, detail: testFiles.join(", ") || "no test file changed" },
    {
      label: "New test fails on the original code",
      ok: reproFails,
      detail: !repro ? "nothing to check" : parsed && newTests.length ? newTests.map((t) => `${short(t)}: ${repro.tests[t] ?? "error"}`).join("; ") : `exit code ${repro.exitCode}`,
    },
    { label: "Code under test was changed", ok: codeFiles.length > 0, detail: codeFiles.join(", ") || "only tests changed" },
    { label: "New test passes on the fixed code", ok: suiteOk && newPass, detail: parsed && newTests.length ? newTests.map((t) => `${short(t)}: ${after.tests[t]}`).join("; ") : `exit code ${after.exitCode}` },
    { label: "Full test suite passes", ok: suiteOk, detail: after.timedOut ? "timed out" : `exit code ${after.exitCode}` },
    {
      label: "No regressions",
      ok: regressions.length === 0,
      detail: regressions.length ? regressions.join(", ") : `${Object.values(base.tests).filter((s) => s === "pass").length} previously passing test(s) still pass`,
    },
  ];
  return { fixed: checks.every((c) => c.ok), checks, reproTests: newTests, regressions, changedFiles: files.map((f) => f.path) };
}

async function startFixJob(o: Omit<FixJob, "id" | "createdAt" | "status" | "workDir" | "steps" | "rounds" | "diff" | "listeners" | "cancelled">): Promise<FixJob> {
  if (o.demo && o.source.kind !== "demo") throw new Error("The scripted demo model only knows the built-in demo repo. Pick a real model for other repos.");
  if (o.source.kind === "git" && !/^(https?:\/\/|git@|ssh:\/\/)\S+$/.test(o.source.value.trim())) throw new Error("Enter a git URL (https://… or git@…)");
  if (o.source.kind === "local") {
    const p = o.source.value.trim();
    if (!isAbsolute(p) || !existsSync(p) || !statSync(p).isDirectory()) throw new Error("Local folder must be an existing absolute path");
  }
  if (!o.testCmd.trim()) throw new Error("Test command is required");
  if (!o.demo) {
    if (!o.modelsPath || !existsSync(o.modelsPath)) throw new Error("models.json path does not exist");
    if (!o.model.provider || !o.model.id) throw new Error("Choose a model");
  }
  const scratch = mkdtempSync(join(tmpdir(), "fp-fix-"));
  const j: FixJob = {
    ...o,
    id: `fix-${++jobSeq}`,
    createdAt: new Date().toISOString(),
    status: "running",
    workDir: join(scratch, "workspace"),
    steps: { pull: { state: "pending" }, baseline: { state: "pending" }, agent: { state: "pending" }, verify: { state: "pending" }, review: { state: "pending" } },
    rounds: [],
    diff: "",
    listeners: new Set(),
    cancelled: false,
  };
  jobs.set(j.id, j);
  const baselineDir = join(scratch, "baseline");
  const end = (status: JobStatus, message?: string) => {
    j.status = status;
    j.message = message;
    for (const k of Object.keys(j.steps) as StepKey[]) if (j.steps[k].state === "active") j.steps[k].state = status === "cancelled" ? "skipped" : "failed";
    for (const k of Object.keys(j.steps) as StepKey[]) if (j.steps[k].state === "pending") j.steps[k].state = "skipped";
    emitJob(j);
    for (const res of j.listeners) res.write(`event: end\ndata: {}\n\n`);
  };

  void (async () => {
    try {
      // 1. pull the code into a scratch workspace (the original is never touched)
      step(j, "pull", "active", o.source.kind === "demo" ? "Copying the built-in buggy-shop repo" : o.source.kind === "git" ? `git clone ${o.source.value}` : `Copying ${o.source.value}`);
      if (o.source.kind === "demo") copyRepo(BUGGY_REPO, j.workDir);
      else if (o.source.kind === "local") copyRepo(o.source.value.trim(), j.workDir);
      else await new Promise<void>((ok, bad) => execFile("git", ["clone", "--depth", "1", o.source.value.trim(), j.workDir], { timeout: 300_000 }, (e, _o, se) => (e ? bad(new Error(`git clone failed: ${se || e.message}`)) : ok())));
      if (!existsSync(join(j.workDir, ".git"))) gitIn(j.workDir, "init", "-q");
      gitIn(j.workDir, "add", "-A", "--", ".", ...DIFF_EXCLUDES);
      gitIn(j.workDir, "commit", "-q", "--no-verify", "--allow-empty", "-m", "ForgePilot baseline");
      const head = gitIn(j.workDir, "log", "-1", "--format=%h").trim();
      const nFiles = gitIn(j.workDir, "ls-files").split("\n").filter(Boolean).length;
      copyRepo(j.workDir, baselineDir, false);
      step(j, "pull", "done", `${nFiles} files · baseline ${head}`);
      if (j.cancelled) return end("cancelled");

      // 2. baseline tests on the untouched copy
      step(j, "baseline", "active", j.testCmd);
      j.baseline = await runTests(j.testCmd, baselineDir);
      const bt = Object.values(j.baseline.tests);
      step(
        j,
        "baseline",
        "done",
        bt.length ? `${bt.filter((s) => s === "pass").length} passed · ${bt.filter((s) => s !== "pass" && s !== "skip").length} failing` : `exit code ${j.baseline.exitCode}`,
      );
      if (j.cancelled) return end("cancelled");

      // 3–4. agent rounds, each verified by rule
      let lastDiff = "";
      for (let n = 1; n <= j.maxRounds; n++) {
        step(j, "agent", "active", `Round ${n} of ${j.maxRounds}`);
        step(j, "verify", "pending", undefined);
        const prev = j.rounds.at(-1);
        const run = await startRun({
          prompt: n === 1 || !prev ? fixPrompt(j) : retryPrompt(j, prev),
          demo: j.demo,
          workDir: j.workDir,
          modelsPath: j.modelsPath,
          model: j.model,
          tools: j.tools,
          thinking: j.thinking,
          approval: j.approval,
          script: j.demo ? fixScript() : undefined,
          forceTools: ["ls", "read", "write", "edit"],
          jobId: j.id,
        });
        j.currentRun = run;
        const round: FixJob["rounds"][number] = { n, runId: run.id };
        j.rounds.push(round);
        emitJob(j);
        await run.done;
        round.status = run.status;
        j.currentRun = undefined;
        if (j.cancelled) return end("cancelled");
        if (run.status !== "settled") {
          step(j, "agent", "failed");
          const why = [...run.entries].reverse().find((e) => e.kind === "status" && e.message) as { message?: string } | undefined;
          return end("error", `Agent run ${run.id} ended as "${run.status}"${why?.message ? `: ${why.message.split("\n")[0]}` : ""}`);
        }
        step(j, "agent", "done", `Round ${n} finished`);

        step(j, "verify", "active", "Running the tests on the fixed code and on the original code");
        const { diff, files } = diffOf(j.workDir);
        j.diff = diff;
        round.after = await runTests(j.testCmd, j.workDir);
        const testFiles = files.filter((f) => f.status[0] !== "D" && isTestPath(f.path)).map((f) => f.path);
        if (testFiles.length) {
          // the agent's tests on top of the ORIGINAL code: they must fail there
          const reproDir = join(scratch, `repro-${n}`);
          copyRepo(baselineDir, reproDir, false);
          for (const f of testFiles) {
            mkdirSync(join(reproDir, f, ".."), { recursive: true });
            cpSync(join(j.workDir, f), join(reproDir, f));
          }
          round.repro = await runTests(j.testCmd, reproDir);
        }
        round.verdict = judge(j, round.after, round.repro, files);
        step(j, "verify", round.verdict.fixed ? "done" : "failed", round.verdict.fixed ? "All checks passed" : `${round.verdict.checks.filter((c) => !c.ok).length} check(s) failed`);
        if (round.verdict.fixed) {
          step(j, "review", "done", `${files.length} file(s) changed`);
          return end("fixed", n === 1 ? "Fixed in the first round" : `Fixed in round ${n}`);
        }
        if (diff === lastDiff) return end("not_fixed", `No progress in round ${n}: the agent left the code unchanged. Handing over to a person.`);
        lastDiff = diff;
      }
      step(j, "review", "done", "Changes kept for a person to review");
      end("not_fixed", `Not fixed after ${j.maxRounds} round(s). Handing over to a person with the evidence below.`);
    } catch (e) {
      end("error", (e as Error).message);
    }
  })();
  return j;
}

function listModels(path: string) {
  const cfg = readJson(path);
  if (!cfg?.providers) throw new Error("Not a pi models.json (missing providers)");
  return Object.entries(cfg.providers as Record<string, any>).flatMap(([provider, p]) =>
    (p.models ?? []).map((m: any) => ({ provider, id: m.id, name: m.name ?? m.id, reasoning: !!m.reasoning, contextWindow: m.contextWindow ?? null })),
  );
}

// ───────────────────────────── http ─────────────────────────────

const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const p = url.pathname;
  try {
    // Mutations must come from this page: same-origin check against DNS-rebinding / cross-site posts
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      // allow this console under any loopback spelling (localhost / 127.0.0.1 / [::1]); some browser extensions and
      // proxies strip the port from Origin, so a portless loopback origin is accepted too. Real cross-site origins are refused.
      const loopbackOk = (() => {
        try {
          const u = new URL(origin ?? "");
          return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && (u.port === "" || u.port === String(PORT));
        } catch {
          return false;
        }
      })();
      if (origin && origin !== `http://${req.headers.host}` && !loopbackOk) {
        console.warn(`refused ${req.method} ${p} from origin ${origin} (host ${req.headers.host})`);
        return send(res, 403, { error: `cross-origin request refused (origin ${origin}, host ${req.headers.host})` });
      }
      if (!String(req.headers["content-type"]).startsWith("application/json")) return send(res, 415, { error: "expected JSON" });
    }
    if (p === "/api/info") {
      return send(res, 200, {
        root: ROOT,
        branch: git("rev-parse", "--abbrev-ref", "HEAD"),
        commit: git("log", "-1", "--format=%h %s"),
        commitDate: git("log", "-1", "--format=%cI"),
        tools: TOOLS,
        readOnlyTools: [...READ_ONLY],
        thinking: THINKING,
        runnerBuild: existsSync(RUNNER_DIST) ? "dist" : "tsx",
        // optional defaults for the New run form (set by the launcher script)
        defaultModelsPath: process.env.FP_MODELS ?? "",
        defaultWorkDir: process.env.FP_WORKDIR ?? "",
        platform: process.platform,
        node: process.version,
      });
    }
    if (p === "/api/models") {
      try {
        return send(res, 200, { models: listModels(url.searchParams.get("path") ?? "") });
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      }
    }
    if (p === "/api/traces") return send(res, 200, { traces: listTraces() });
    let m = /^\/api\/traces\/([^/]+)$/.exec(p);
    if (m) {
      const d = traceDetail(decodeURIComponent(m[1]!));
      return d ? send(res, 200, d) : send(res, 404, { error: "trace not found" });
    }
    m = /^\/api\/traces\/([^/]+)\/attempt$/.exec(p);
    if (m) {
      const d = attemptDetail(decodeURIComponent(m[1]!), url.searchParams.get("path") ?? "");
      return d ? send(res, 200, d) : send(res, 404, { error: "attempt not found" });
    }
    if (p === "/api/runs" && req.method === "GET") return send(res, 200, { runs: [...runs.values()].reverse().map(runSummary) });
    if (p === "/api/runs" && req.method === "POST") {
      const b = await body(req);
      if (!String(b.prompt ?? "").trim()) return send(res, 400, { error: "Prompt is required" });
      try {
        const run = await startRun({
          prompt: String(b.prompt),
          demo: !!b.demo,
          workDir: b.workDir,
          modelsPath: b.modelsPath,
          model: b.model,
          tools: Array.isArray(b.tools) ? b.tools : ["read", "grep", "find", "ls"],
          thinking: String(b.thinking ?? "off"),
          approval: (["manual", "readonly", "all"].includes(b.approval) ? b.approval : "manual") as Approval,
        });
        return send(res, 200, runSummary(run));
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      }
    }
    if (p === "/api/fix" && req.method === "GET")
      return send(res, 200, {
        jobs: [...jobs.values()].reverse().map((j) => ({ id: j.id, createdAt: j.createdAt, bug: j.bug, source: j.source, status: j.status, rounds: j.rounds.length, demo: j.demo, model: j.model })),
        demo: { bug: DEMO_BUG, testCmd: DEMO_TEST_CMD },
      });
    if (p === "/api/fix" && req.method === "POST") {
      const b = await body(req);
      if (!String(b.bug ?? "").trim()) return send(res, 400, { error: "Describe the bug" });
      try {
        const kind = ["demo", "git", "local"].includes(b.source?.kind) ? b.source.kind : "demo";
        const j = await startFixJob({
          source: { kind, value: String(b.source?.value ?? "") },
          bug: String(b.bug),
          testCmd: String(b.testCmd ?? DEMO_TEST_CMD),
          maxRounds: Math.min(5, Math.max(1, Number(b.maxRounds) || 3)),
          demo: !!b.demo,
          modelsPath: String(b.modelsPath ?? ""),
          model: { provider: String(b.model?.provider ?? ""), id: String(b.model?.id ?? "") },
          tools: (Array.isArray(b.tools) ? b.tools : []).filter((t: string) => TOOLS.includes(t)),
          thinking: THINKING.includes(b.thinking) ? b.thinking : "off",
          approval: (["manual", "readonly", "all"].includes(b.approval) ? b.approval : "readonly") as Approval,
        });
        return send(res, 200, jobView(j));
      } catch (e) {
        return send(res, 400, { error: (e as Error).message });
      }
    }
    m = /^\/api\/fix\/([\w-]+)(?:\/(\w+))?$/.exec(p);
    if (m) {
      const j = jobs.get(m[1]!);
      if (!j) return send(res, 404, { error: "fix job not found" });
      if (!m[2]) return send(res, 200, jobView(j));
      if (m[2] === "stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(`data: ${JSON.stringify(jobView(j))}\n\n`);
        if (j.status !== "running") res.write(`event: end\ndata: {}\n\n`);
        j.listeners.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
        req.on("close", () => (clearInterval(ping), j.listeners.delete(res)));
        return;
      }
      if (m[2] === "cancel" && req.method === "POST") {
        j.cancelled = true;
        j.currentRun?.runner?.cancel();
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "unknown action" });
    }
    m = /^\/api\/runs\/([\w-]+)(?:\/(\w+))?$/.exec(p);
    if (m) {
      const run = runs.get(m[1]!);
      if (!run) return send(res, 404, { error: "run not found" });
      const action = m[2];
      if (!action) return send(res, 200, { ...runSummary(run), entries: run.entries });
      if (action === "stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        res.write(`event: summary\ndata: ${JSON.stringify(runSummary(run))}\n\n`);
        for (const e of run.entries) res.write(`data: ${JSON.stringify(e)}\n\n`);
        run.listeners.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
        req.on("close", () => (clearInterval(ping), run.listeners.delete(res)));
        return;
      }
      const b = await body(req);
      if (action === "decision") {
        const resolveIt = run.intercepts.get(b.callId);
        if (!resolveIt) return send(res, 409, { error: "no pending tool call with that id" });
        const reason = String(b.reason ?? "").trim();
        if (b.decision === "allow") resolveIt({ decision: "allow" });
        else if (b.decision === "block") resolveIt({ decision: "block", reason: reason || "Blocked by operator in ForgePilot Console" });
        else if (b.decision === "confirm") resolveIt({ decision: "confirm", reason: reason || "Operator asked for a second confirmation" });
        else return send(res, 400, { error: "decision must be allow, block or confirm" });
        return send(res, 200, { ok: true });
      }
      if (action === "confirm") {
        const resolveIt = run.confirms.get(b.confirmId);
        if (!resolveIt) return send(res, 409, { error: "no pending confirmation with that id" });
        const reason = String(b.reason ?? "").trim();
        resolveIt(b.approved ? { approved: true, by: "console-operator" } : { approved: false, by: "console-operator", reason: reason || "Rejected in ForgePilot Console" });
        return send(res, 200, { ok: true });
      }
      if (action === "cancel") {
        // pending approvals are released by the run's cleanup once the runner has stopped
        run.runner?.cancel();
        push(run, { kind: "log", level: "info", message: "Cancel requested" });
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "unknown action" });
    }
    // static
    const file = resolve(PUBLIC, "." + (p === "/" ? "/index.html" : p));
    if (inside(PUBLIC, file) && existsSync(file) && statSync(file).isFile()) {
      res.writeHead(200, { "content-type": (MIME[extname(file)] ?? "application/octet-stream") + "; charset=utf-8", "cache-control": "no-store" });
      return res.end(readFileSync(file));
    }
    if (!p.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(readFileSync(join(PUBLIC, "index.html")));
    }
    send(res, 404, { error: "not found" });
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: (e as Error).message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`\n  ForgePilot Console  →  http://127.0.0.1:${PORT}\n`);
  if (!existsSync(RUNNER_DIST)) console.log("  (runner dist not built — using tsx source; run `pnpm build` for faster starts)\n");
});
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.once(sig, async () => {
    for (const r of runs.values()) r.runner?.cancel();
    await Promise.all([...runs.values()].map((r) => r.runner?.stop().catch(() => {})));
    process.exit(0);
  });
