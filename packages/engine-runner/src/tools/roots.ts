import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./result.js";

/** 工具可读的仓库根目录与唯一可写根目录（019）；read 包含 write */
export interface ToolRoots {
  read: string[];
  write: string;
}

const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r));
};
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;

/**
 * tools.md 1.3。相对路径按 write 根解析，`~`、`@`、`file://` 按字面处理（#10）；解开全部符号链接（含中间目录）后
 * 必须落在 read 根（读）或 write 根（写）内。返回真实路径，文件工具只对它做 I/O。
 */
export function resolveInRoots(roots: ToolRoots, path: string, mode: "read" | "write"): string {
  const abs = resolve(roots.write, path);
  const real = realPath(abs, path);
  const allowed = mode === "write" ? [roots.write] : roots.read;
  const within = (rs: string[], p: string) => rs.some((r) => inside(realpathSync(r), p) || inside(r, p));
  if (allowed.some((r) => inside(realpathSync(r), real))) return real;
  if (mode === "write" && roots.read.some((r) => inside(realpathSync(r), real))) throw new ToolError(`path is in a read-only root: ${path}`);
  throw new ToolError(`path is outside the ${mode} roots${within(allowed, abs) ? " after resolving symbolic links" : ""}: ${path}`);
}

/** 不存在的尾部（write 新建）接在最深的已存在祖先的真实路径后面；悬空链接拒绝 */
function realPath(abs: string, path: string): string {
  const rest: string[] = [];
  for (let p = abs; ; p = dirname(p)) {
    try {
      return join(realpathSync(p), ...rest);
    } catch (e) {
      if (code(e) !== "ENOENT" && code(e) !== "ENOTDIR") throw e;
    }
    let link = false;
    try {
      link = lstatSync(p).isSymbolicLink();
    } catch {} // 不存在：继续往上找
    if (link) throw new ToolError(`path is a symbolic link whose target does not exist: ${path}`);
    rest.unshift(basename(p));
  }
}

/**
 * 读 resolveInRoots 返回的真实路径。O_NOFOLLOW：检查之后最后一级被换成链接时打开失败（TOCTOU）；
 * 中间目录的竞态工具层消除不了，靠容器（hostile-set.md 第 4 节）。O_NONBLOCK 防止打开 FIFO 时卡住。
 */
export function readReal(real: string, path: string): { data: Buffer; nlink: number; mode: number } {
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (code(e) === "ENOENT" || code(e) === "ENOTDIR") throw new ToolError(`file not found: ${path}`);
    if (code(e) === "ELOOP") throw new ToolError(`path changed to a symbolic link while being opened: ${path}`);
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) throw new ToolError(`${path} is a directory; use bash ls to list it`);
    if (!st.isFile()) throw new ToolError(`${path} is not a regular file`);
    return { data: readFileSync(fd), nlink: st.nlink, mode: st.mode };
  } finally {
    closeSync(fd);
  }
}

/** 同目录临时文件（独占创建）+ rename：替换目录项本身，不跟随链接，也不改硬链接另一端的 inode（tools.md 1.3） */
export function replaceFile(real: string, content: string, mode?: number) {
  const tmp = join(dirname(real), `.${basename(real)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, content, { flag: "wx" });
    if (mode !== undefined) chmodSync(tmp, mode & 0o7777);
    renameSync(tmp, real);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
