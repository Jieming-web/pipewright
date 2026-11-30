import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { relative } from "node:path";
import { ToolError, type ToolStatus } from "./tools/result.js";
import { hardLinkWarning, inside, resolveInRoots, type ToolRoots } from "./tools/roots.js";

export interface Hit { path: string; line: number; text: string }
export interface SearchQuery { pattern: string; path?: string; ignoreCase?: boolean; maxHits?: number }
export interface SearchResult { status: ToolStatus; hits: Hit[]; missing?: string; warnings?: string[] }
/** retrieval.md：可替换的检索接口；MVP 中 grep 是唯一实现（018 决定 9）。预期内的失败以 status "failed" 返回，不抛出 */
export interface Retriever { search(query: SearchQuery, signal?: AbortSignal): Promise<SearchResult> }

// 与 pi 相同（021 决定 3）
const DEFAULT_MAX_HITS = 100;
const MAX_LINE_CHARS = 500;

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
      // 只用 BSD 与 GNU grep 都有的选项；-r 不跟随遍历中遇到的符号链接（两者都是），命令行上只有真实路径
      const args = ["-r", "-n", "-H", "-I", "-E", "--null", "--exclude-dir=.git", ...(ignoreCase ? ["-i"] : []), "--", pattern, real];
      const g = await grep(args, maxHits, signal);
      if (g.aborted) return failed("search aborted");
      if (g.error) return failed(`failed to start grep: ${g.error.message}`);
      if (!g.more && g.signal) return failed(`grep was killed by ${g.signal}`);

      // 命中后再检查一次真实路径：防检查之后 path 被换成链接的竞态与会跟随链接的 grep
      const writeRoot = realpathSync(roots.write);
      const readRoots = roots.read.map((r) => realpathSync(r));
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
      for (const h of g.hits) {
        const path = fileOf(h.file).path;
        if (path === undefined) continue;
        const long = h.text.length > MAX_LINE_CHARS;
        if (long) cut++;
        hits.push({ path, line: h.line, text: long ? `${h.text.slice(0, MAX_LINE_CHARS)} [line cut: ${h.text.length} chars]` : h.text });
      }
      const stderr = g.stderr.trim().replaceAll("\n", "; ");
      if (!g.more && g.code! >= 2 && !hits.length) return failed(stderr || `grep exited with code ${g.code}`);

      const dropped = [...files.values()].filter((f) => f.path === undefined).length;
      const notes = [
        g.more && `showing the first ${maxHits} matches; more exist. Narrow the pattern or path, or raise maxHits`,
        cut && `${cut} lines longer than ${MAX_LINE_CHARS} chars were cut; use read to see them in full`,
        dropped && `hits in ${dropped} files outside the tool roots were left out`,
        !g.more && g.code! >= 2 && `some files could not be searched: ${stderr}`,
      ].filter(Boolean);
      // #11 只警告不拒绝：硬链接文件照常返回
      const warnings = [...files.values()].filter((f) => f.path !== undefined && f.nlink > 1).map((f) => hardLinkWarning(f.path!, f.nlink, false));
      return {
        status: notes.length ? "partial" : "complete",
        hits,
        ...(notes.length && { missing: notes.join("; ") }),
        ...(warnings.length && { warnings }),
      };
    },
  };
}

/** 跑 grep 并按 --null 格式（`文件\0行号:内容\n`）解析；拿到 maxHits + 1 条就结束它（more） */
function grep(args: string[], maxHits: number, signal?: AbortSignal) {
  return new Promise<{ hits: { file: string; line: number; text: string }[]; more: boolean; aborted: boolean; code: number | null; signal: NodeJS.Signals | null; stderr: string; error?: Error }>((done) => {
    const child = spawn("grep", args, { stdio: ["ignore", "pipe", "pipe"] });
    const hits: { file: string; line: number; text: string }[] = [];
    let buf = "";
    let stderr = "";
    let more = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      child.kill("SIGKILL");
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (s: string) => {
      if (more) return;
      buf += s; // shortcut: 一整行先攒在内存里（含超长行），压缩过的单行巨型文件会占内存；出问题再按块截断
      for (let z = buf.indexOf("\0"), nl = buf.indexOf("\n", z); z >= 0 && nl >= 0; z = buf.indexOf("\0"), nl = buf.indexOf("\n", z)) {
        if (hits.length === maxHits) {
          more = true;
          child.kill("SIGKILL");
          return;
        }
        const rest = buf.slice(z + 1, nl);
        const colon = rest.indexOf(":");
        hits.push({ file: buf.slice(0, z), line: Number(rest.slice(0, colon)), text: rest.slice(colon + 1) });
        buf = buf.slice(nl + 1);
      }
    });
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    const finish = (code: number | null, sig: NodeJS.Signals | null, error?: Error) => {
      signal?.removeEventListener("abort", onAbort);
      done({ hits, more, aborted, code, signal: sig, stderr, error });
    };
    child.once("error", (e) => finish(null, null, e));
    child.once("close", (code, sig) => finish(code, sig));
  });
}
