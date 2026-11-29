import { isAbsolute, relative, resolve, sep } from "node:path";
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

/** 相对路径按 write 根解析；返回绝对路径，越界抛 ToolError。
 * shortcut: 只做字面检查（不解开符号链接、不查硬链接），T24-4 文件工具接入前补全。 */
export function resolveInRoots(roots: ToolRoots, path: string, mode: "read" | "write"): string {
  const abs = resolve(roots.write, path);
  const allowed = mode === "write" ? [roots.write] : roots.read;
  if (!allowed.some((r) => inside(r, abs))) throw new ToolError(`path is outside the ${mode} roots: ${path}`);
  return abs;
}
