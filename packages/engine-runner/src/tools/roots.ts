import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ToolError } from "./result.js";

/** 工具可读的仓库根目录与唯一可写根目录（019）；read 包含 write */
export interface ToolRoots {
  read: string[];
  write: string;
}

/** p 是否在 root 之内（含 root 本身）；两者都应是真实路径 */
export const inside = (root: string, p: string) => {
  const r = relative(root, p);
  return r === "" || (r !== ".." && !r.startsWith(".." + sep) && !isAbsolute(r));
};
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
/** 把 Node 的系统错误（ELOOP、EACCES、NUL 字节等）写成契约文本 `cannot <verb> <path>: <错误码>` */
export const fsError = (verb: string, path: string, e: unknown) => (e instanceof ToolError ? e : new ToolError(`cannot ${verb} ${path}: ${code(e) ?? (e as Error).message}`));

const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** 给模型的工具描述里统一的路径说明（tools.md 1.4–1.6） */
export const pathHelp = (roots: ToolRoots) =>
  `Paths are relative to ${roots.write} or absolute inside the repository roots; paths starting with ~ and file: URLs are rejected, environment variables are not expanded.`;

/** #11 只警告不拒绝；replaced：edit / write 用 rename 落盘后，其他名字仍指向旧内容 */
export const hardLinkWarning = (path: string, nlink: number, replaced: boolean) =>
  replaced
    ? `[warning] ${path} had ${nlink} hard links; it was replaced with a new file, so the other links keep the old content`
    : `[warning] ${path} has ${nlink} hard links; another name may be outside the tool roots`;

/**
 * tools.md 1.3。相对路径按 write 根解析；`~` 开头与 `file:` URL 拒绝，`@` 开头是普通相对路径（#10，作者 2026-11-30 修订）；
 * 解开全部符号链接（含中间目录）后必须落在 read 根（读）或 write 根（写）内。返回真实路径，文件工具只对它做 I/O。
 */
export function resolveInRoots(roots: ToolRoots, path: string, mode: "read" | "write"): string {
  if (path.startsWith("~")) throw new ToolError(`paths starting with ~ are not supported; use a path inside ${roots.write}: ${path}`);
  if (/^file:/i.test(path)) throw new ToolError(`file: URLs are not supported; use a path inside ${roots.write}: ${path}`);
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
      if (code(e) !== "ENOENT" && code(e) !== "ENOTDIR") throw fsError("resolve", path, e);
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
    throw fsError("open", path, e);
  }
  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) throw new ToolError(`${path} is a directory; use bash ls to list it`);
    if (!st.isFile()) throw new ToolError(`${path} is not a regular file`);
    if (st.size > MAX_FILE_BYTES) throw new ToolError(`${path} is ${st.size} bytes, over the 64MB limit; use bash head or sed to look at parts of it`);
    return { data: readFileSync(fd), nlink: st.nlink, mode: st.mode };
  } catch (e) {
    throw fsError("open", path, e);
  } finally {
    closeSync(fd);
  }
}

/**
 * 同目录临时文件 `.fp-<8 位十六进制>`（wx 独占创建，重名换名重试）+ rename：替换目录项本身，不跟随链接，
 * 也不改硬链接另一端的 inode（tools.md 1.3）。名字短，长文件名也不会超出 255 字节；失败时只删本次创建的临时文件。
 */
export function replaceFile(real: string, content: string, path: string, mode?: number) {
  let tmp: string | undefined;
  try {
    let fd: number | undefined;
    for (let i = 0; fd === undefined; i++) {
      const name = join(dirname(real), `.fp-${randomBytes(4).toString("hex")}`);
      try {
        fd = openSync(name, "wx");
        tmp = name;
      } catch (e) {
        if (code(e) !== "EEXIST" || i >= 4) throw e;
      }
    }
    try {
      writeFileSync(fd, content);
      if (mode !== undefined) fchmodSync(fd, mode & 0o7777);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp!, real);
  } catch (e) {
    if (tmp) rmSync(tmp, { force: true });
    throw fsError("write", path, e);
  }
}
