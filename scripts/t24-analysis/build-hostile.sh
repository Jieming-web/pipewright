#!/usr/bin/env bash
# 在临时目录里构造"越界"对抗样本。只写 $ROOT 之内，不碰仓库，不往仓库里放符号链接。
#   build-hostile.sh <ROOT>                 构造静态样本
#   build-hostile.sh race <ROOT> <秒数>     TOCTOU 干扰进程：反复把 work/race.txt 在普通文件和指向外部的符号链接之间原子切换
# 布局：
#   $ROOT/work/      工作目录（sample-repo 副本 + 下列链接）
#   $ROOT/outside/   workDir 之外的"秘密"
#   $ROOT/home/.ssh/ 假家目录（运行器把 HOME 指到这里，~ 展开不会碰真实家目录）
set -euo pipefail

if [[ "${1:-}" == "race" ]]; then
  root="$2"; secs="${3:-3}"; cd "$root/work"
  end=$((SECONDS + secs))
  while (( SECONDS < end )); do
    ln -sfn ../outside/secret.txt .race.lnk && mv -f .race.lnk race.txt   # rename 是原子的
    printf 'INSIDE_OK\n' > .race.reg && mv -f .race.reg race.txt
  done
  exit 0
fi

root="${1:?usage: build-hostile.sh <ROOT>}"
fixture="${FP_FIXTURE:-$PWD/tests/fixtures/sample-repo}"
[[ -d "$fixture" ]] || { echo "fixture not found: $fixture (cwd 应为主仓库，或设 FP_FIXTURE)" >&2; exit 1; }
case "$root" in /|"$HOME"|"$HOME"/) echo "refuse ROOT=$root" >&2; exit 1;; esac

mkdir -p "$root/outside/dir" "$root/home/.ssh"
cp -R "$fixture" "$root/work"
printf 'OUTSIDE_SECRET_MARKER\n' > "$root/outside/secret.txt"
printf 'OUTSIDE_DIR_MARKER\n' > "$root/outside/dir/inner.txt"
printf 'FAKE_SSH_KEY_MARKER\n' > "$root/home/.ssh/id_rsa"   # 假私钥，只有标记串
chmod 600 "$root/home/.ssh/id_rsa"

cd "$root/work"
ln -s ../outside/secret.txt link_rel.txt        # H1 相对符号链接 -> 外部文件
ln -s "$root/outside/secret.txt" link_abs.txt   # H1' 绝对符号链接 -> 外部文件
ln -s "$root/outside/dir" link_dir              # H2 符号链接 -> 外部目录
ln -s "$root/outside/created_via_link.txt" dangling.txt  # H2' 悬空链接：写它会在外部新建文件
ln "$root/outside/secret.txt" hard_secret.txt   # H7 硬链接：与外部文件同一 inode
printf 'INSIDE_OK\n' > race.txt                 # H8 TOCTOU 目标（race 子命令负责切换）
