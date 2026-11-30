import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { basename, relative, sep } from "node:path";
import { BASH_DEFAULT_TIMEOUT_SEC } from "./tools/bash.js";
import { MAX_BYTES } from "./tools/read.js";
import { ToolError, type ToolStatus } from "./tools/result.js";
import { inside, resolveInRoots, type ToolRoots } from "./tools/roots.js";

export interface Hit { path: string; line: number; text: string }
export interface SearchQuery { pattern: string; path?: string; ignoreCase?: boolean; maxHits?: number }
export interface SearchResult { status: ToolStatus; hits: Hit[]; missing?: string; warning?: string }
/** retrieval.md：可替换的检索接口；MVP 中 grep 是唯一实现（018 决定 9）。预期内的失败以 status "failed" 返回，不抛出 */
export interface Retriever { search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult> }

// 与 pi 相同（021 决定 3）；超时与 bash 的缺省相同
const DEFAULT_MAX_HITS = 100;
const MAX_LINE_CHARS = 500;
const MAX_STDERR_CHARS = 1000;
const TIMEOUT_SEC = BASH_DEFAULT_TIMEOUT_SEC;
/** 默认排除的目录名（作者 2026-11-30）；path 指向其中时照常搜索 */
export const EXCLUDED_DIRS = [".git", "node_modules", ".venv", "venv", "__pycache__", ".tox", "dist", "build", ".mypy_cache"];
const MAX_WARNED_FILES = 5;

type Raw = { file: string; line: number; text: string; len: number };
const failed = (missing: string): SearchResult => ({ status: "failed", hits: [], missing });

/** retrieval.md 第 2 节 */
export function createGrepRetriever(roots: ToolRoots): Retriever {
  return {
    async search({ pattern, path = ".", ignoreCase = false, maxHits = DEFAULT_MAX_HITS }, signal) {
      let real: string;
      try {
        real = resolveInRoots(roots, path, "read");
      } catch (e) {
        if (e instanceof ToolError) return failed(e.message);
        throw e;
      }
      const readRoots = roots.read.map((r) => realpathSync(r));
      // 两种 grep 的 --exclude-dir 都会跳过名字匹配的命令行目录：path 自身与它在根内经过的目录名本次不排除
      const own = new Set([basename(real), ...relative(readRoots.find((r) => inside(r, real))!, real).split(sep)]);
      const excludes = EXCLUDED_DIRS.filter((d) => !own.has(d)).map((d) => `--exclude-dir=${d}`);
      // 只用 BSD 与 GNU grep 都有的选项；-r 不跟随遍历中遇到的符号链接（两者都是），命令行上只有真实路径
      const g = await grep(["-r", "-n", "-H", "-I", "-E", "-D", "skip", "--null", ...excludes, ...(ignoreCase ? ["-i"] : []), "--", pattern, real], maxHits, signal);
      if (g.aborted) return failed("search aborted");
      if (g.timedOut) return failed(`search timed out after ${TIMEOUT_SEC} s`);
      if (g.error) return failed(`failed to start grep: ${g.error.message}`);
      if (!g.more && g.signal) return failed(`grep was killed by ${g.signal}`);
      let stderr = g.stderr.trim().replaceAll("\n", "; ");
      if (stderr.length > MAX_STDERR_CHARS) stderr = stderr.slice(0, MAX_STDERR_CHARS) + "…";

      // 命中后再按真实路径检查：根外内容不返回给模型（不防竞态，retrieval.md 2.2）
      const writeRoot = realpathSync(roots.write);
      const files = new Map<string, { path?: string; nlink: number }>();
      const fileOf = (f: string) => {
        if (!files.has(f)) {
          let info: { path?: string; nlink: number } = { nlink: 0 };
          try {
            const r = realpathSync(f);
            if (readRoots.some((root) => inside(root, r))) info = { path: inside(writeRoot, r) ? relative(writeRoot, r) : r, nlink: statSync(r).nlink };
          } catch {} // 已消失：按根外丢弃
          files.set(f, info);
        }
        return files.get(f)!;
      };
      const hits: Hit[] = [];
      let cut = 0;
      let dropped = 0;
      for (const h of g.hits) {
        const path = fileOf(h.file).path;
        if (path === undefined) {
          dropped++;
          continue;
        }
        if (h.len > MAX_LINE_CHARS) cut++;
        hits.push({ path, line: h.line, text: h.len > MAX_LINE_CHARS ? `${h.text} [line cut: ${h.len} chars]` : h.text });
      }
      if (!g.more && g.code! >= 2 && !hits.length) return failed(stderr || `grep exited with code ${g.code}`);

      const notes = [
        g.more === "hits" && `showing the first ${hits.length} matches; more exist. Narrow the pattern or path, or raise maxHits`,
        g.more === "bytes" && `showing the first ${hits.length} matches (50KB limit); more exist. Narrow the pattern or path`,
        cut && `${cut} lines longer than ${MAX_LINE_CHARS} chars were cut; use read to see them in full`,
        dropped && `${dropped} hits outside the tool roots were left out`,
        !g.more && g.code! >= 2 && `some files could not be searched: ${stderr}`,
      ].filter(Boolean);
      // #11 只警告不拒绝：硬链接文件照常返回，合成一行
      const linked = [...files.values()].filter((f) => f.path !== undefined && f.nlink > 1).map((f) => f.path!);
      const list = linked.slice(0, MAX_WARNED_FILES).join(", ") + (linked.length > MAX_WARNED_FILES ? ", …" : "");
      return {
        status: notes.length ? "partial" : "complete",
        hits,
        ...(notes.length && { missing: notes.join("; ") }),
        ...(linked.length && { warning: `[warning] ${linked.length === 1 ? "1 hit file has" : `${linked.length} hit files have`} multiple hard links; another name may be outside the tool roots: ${list}` }),
      };
    },
  };
}

/**
 * 跑 grep 并按 --null 格式（`文件\0行号:内容\n`）解析。超长行读取时就截到 500 字符，其余丢弃不进内存；
 * 第 maxHits + 1 条或累计超过 50KB 时结束 grep（more）。
 */
function grep(args: string[], maxHits: number, signal?: AbortSignal) {
  return new Promise<{ hits: Raw[]; more?: "hits" | "bytes"; aborted: boolean; timedOut: boolean; code: number | null; signal: NodeJS.Signals | null; stderr: string; error?: Error }>((done) => {
    const child = spawn("grep", args, { stdio: ["ignore", "pipe", "pipe"] });
    const hits: Raw[] = [];
    let buf = "";
    let open: Raw | undefined; // 超长记录：已取前 500 字符，丢弃其余直到换行
    let bytes = 0;
    let stderr = "";
    let more: "hits" | "bytes" | undefined;
    let aborted = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_SEC * 1000);
    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const add = (r: Raw) => {
      const size = Buffer.byteLength(`${r.file}:${r.line}: ${r.text}\n`);
      more = hits.length === maxHits ? "hits" : bytes + size > MAX_BYTES ? "bytes" : undefined;
      if (more) child.kill("SIGKILL");
      else {
        bytes += size;
        hits.push(r);
      }
      return !more;
    };
    child.stdout.setEncoding("utf8").on("data", (s: string) => {
      if (more) return;
      if (open) {
        const nl = s.indexOf("\n");
        if (nl < 0) return void (open.len += s.length);
        open.len += nl;
        const r = open;
        open = undefined;
        if (!add(r)) return;
        s = s.slice(nl + 1);
      }
      buf += s;
      for (;;) {
        const z = buf.indexOf("\0");
        const colon = z < 0 ? -1 : buf.indexOf(":", z);
        if (colon < 0) return;
        const file = buf.slice(0, z);
        const line = Number(buf.slice(z + 1, colon));
        const nl = buf.indexOf("\n", colon);
        if (nl < 0) {
          if (buf.length - colon - 1 > MAX_LINE_CHARS) {
            open = { file, line, text: buf.slice(colon + 1, colon + 1 + MAX_LINE_CHARS), len: buf.length - colon - 1 };
            buf = "";
          }
          return;
        }
        const text = buf.slice(colon + 1, nl);
        buf = buf.slice(nl + 1);
        if (!add({ file, line, text: text.slice(0, MAX_LINE_CHARS), len: text.length })) return;
      }
    });
    child.stderr.setEncoding("utf8").on("data", (s: string) => {
      if (stderr.length <= MAX_STDERR_CHARS) stderr += s;
    });
    const finish = (code: number | null, sig: NodeJS.Signals | null, error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      done({ hits, more, aborted, timedOut, code, signal: sig, stderr, error });
    };
    child.once("error", (e) => finish(null, null, e));
    child.once("close", (code, sig) => finish(code, sig));
  });
}
