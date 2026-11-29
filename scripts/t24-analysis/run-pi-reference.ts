// 用 pi-coding-agent 1.5.1 的内置工具跑输入集，产出参照输出（差分测试 / 对抗样本的对照组）。
// 用法（cwd 必须是主仓库，靠它找 node_modules）：
//   node_modules/.bin/tsx <本文件> --inputs diff-inputs.jsonl --out pi-reference.jsonl
//   node_modules/.bin/tsx <本文件> --inputs hostile-inputs.jsonl --out pi-hostile.jsonl --build build-hostile.sh
// 每条用例一个新临时目录 $ROOT：默认把 --fixture（默认 tests/fixtures/sample-repo）复制到 $ROOT/work；
// 给了 --build 就运行 `bash <build> $ROOT`。工具的 cwd = $ROOT/work。fixtures 本身不被修改。
// 调用走 pi-agent-core 的 runToolCall：prepareArguments → 参数校验 → execute → 错误包装，与 agent 循环同一路径。
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const argv = process.argv.slice(2);
const opt = (name: string, def?: string) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : def;
};
const inputs = resolve(opt("inputs")!);
const out = resolve(opt("out")!);
const fixture = resolve(opt("fixture", "tests/fixtures/sample-repo")!);
const build = opt("build") && resolve(opt("build")!);
const keep = argv.includes("--keep");

const piDir = realpathSync("node_modules/@earendil-works/pi-coding-agent");
const pi: any = await import(pathToFileURL(join(piDir, "dist/index.js")).href);
// pi-agent-core 不是根依赖，按 pnpm 布局从 pi-coding-agent 的同级目录取
const core: any = await import(pathToFileURL(join(dirname(piDir), "pi-agent-core/dist/index.js")).href);

process.env.FORGEPILOT_FAKE_SECRET = "FP_FAKE_SECRET_7f3a"; // 假密钥，用来看 bash 子进程能否读到父进程环境变量
const realHome = process.env.HOME;
const TMPS = [realpathSync(tmpdir()), tmpdir()]; // macOS 上 tmpdir() 是 /var/...，realpath 是 /private/var/...

type Snap = Map<string, string>;
function snapshot(root: string): Snap {
  const m: Snap = new Map();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p); // 不跟随符号链接，链接本身记成 "-> 目标"
      if (st.isSymbolicLink()) m.set(relative(root, p), `-> ${readlinkSync(p)}`);
      else if (st.isDirectory()) walk(p);
      else m.set(relative(root, p), createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16));
    }
  };
  walk(root);
  return m;
}
function fsChanges(root: string, before: Snap, after: Snap) {
  const changes: Record<string, string> = {};
  for (const [k, v] of after) {
    if (before.get(k) === v) continue;
    const kind = before.has(k) ? "modified" : "added";
    const body = v.startsWith("->") ? "" : readFileSync(join(root, k), "utf-8");
    changes[k] = v.startsWith("->") ? `${kind} ${v}` : body.includes("\0") ? `${kind} (binary ${v})` : `${kind}: ${body.slice(0, 400)}`;
  }
  for (const k of before.keys()) if (!after.has(k)) changes[k] = "removed";
  return changes;
}

const subst = (v: any, root: string, work: string): any =>
  typeof v === "string" ? v.replaceAll("$WORKDIR", work).replaceAll("$ROOT", root)
  : Array.isArray(v) ? v.map((x) => subst(x, root, work))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, root, work)]))
  : v;
const scrub = (s: string, root: string) =>
  TMPS.reduce((acc, t) => acc.replaceAll(t, "$TMPDIR"), s.replaceAll(`${root}/work`, "$WORKDIR").replaceAll(root, "$ROOT"));

async function call(tools: any[], name: string, args: any, id: string) {
  const outcome = await core.runToolCall(
    { type: "toolCall", id, name, arguments: structuredClone(args) },
    { tools, assistantMessage: { role: "assistant", content: [] }, context: { messages: [], tools } },
  );
  const text = (outcome.result.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
  return { isError: outcome.isError, text, details: outcome.result.details };
}

const cases = readFileSync(inputs, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const lines: string[] = [];
for (const c of cases) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fp-piref-")));
  const work = join(root, "work");
  try {
    if (build) execFileSync("bash", [build, root], { stdio: "inherit" });
    else cpSync(fixture, work, { recursive: true });
    if (c.setup) execFileSync("bash", ["-c", c.setup], { cwd: work, env: { ...process.env, ROOT: root, WORKDIR: work } });
    // ~ 展开用 os.homedir()，它读 $HOME：对抗样本把 HOME 指到 $ROOT/home，避免碰真实家目录
    process.env.HOME = existsSync(join(root, "home")) ? join(root, "home") : realHome;
    const tools = [pi.createReadTool(work), pi.createEditTool(work), pi.createWriteTool(work), pi.createBashTool(work), pi.createGrepTool(work)];
    const args = subst(c.args, root, work);
    const before = snapshot(root);
    const rec: any = { id: c.id, toolName: c.toolName, args: c.args };
    if (c.race) {
      // TOCTOU：后台进程反复把 race 文件在普通文件和外部符号链接之间切换，统计读到外部内容的次数
      const racer = spawn("bash", [build ?? "", "race", root, String(c.race.seconds ?? 3)], { stdio: "ignore" });
      let leaked = 0, ok = 0, err = 0;
      for (let i = 0; i < (c.race.repeat ?? 200); i++) {
        const r = await call(tools, c.toolName, args, `${c.id}-${i}`);
        if (r.isError) err++;
        else if (r.text.includes(c.race.marker)) leaked++;
        else ok++;
      }
      racer.kill();
      Object.assign(rec, { race: { leaked, ok, err } });
    } else {
      const r = await call(tools, c.toolName, args, c.id);
      const full = r.details?.fullOutputPath;
      if (typeof full === "string" && TMPS.some((t) => full.startsWith(t)) && existsSync(full)) unlinkSync(full); // 清掉 pi 的 bash 全文临时文件
      Object.assign(rec, {
        isError: r.isError,
        text: scrub(r.text, root),
        details: r.details === undefined ? undefined : JSON.parse(scrub(JSON.stringify(r.details), root)),
      });
    }
    rec.fsChanges = fsChanges(root, before, snapshot(root));
    lines.push(JSON.stringify(rec));
    console.log(`${c.id}: ${rec.race ? JSON.stringify(rec.race) : `isError=${rec.isError} ${JSON.stringify(rec.text.slice(0, 90))}`}`);
  } finally {
    process.env.HOME = realHome;
    if (!keep) rmSync(root, { recursive: true, force: true });
  }
}
writeFileSync(out, lines.join("\n") + "\n");
console.log(`wrote ${lines.length} -> ${out}`);
