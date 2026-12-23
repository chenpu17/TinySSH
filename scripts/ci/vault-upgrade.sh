#!/usr/bin/env bash
# 两个实际版本的 CLI 做同机备份、升级与回退。只触碰临时库与随机测试口令。
set -euo pipefail
[[ $# == 2 && -x "$1" && -x "$2" ]] || { echo "usage: $0 <legacy-cli> <candidate-cli>" >&2; exit 2; }
old=$1 new=$2
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
export TINYSSH_DB="$dir/main.db"
unset TINYSSH_MASTER_KEY
pass=$(openssl rand -hex 24)
export TINYSSH_MASTER_PASSPHRASE="$pass"
"$old" host add legacy 192.0.2.14 --username operator --password "$(openssl rand -hex 24)" >/dev/null
# 新版 CLI 必须能在升级前保留旧版可读的备份，且不升级源库。
"$new" vault backup "$dir/old.db"
"$old" host list > "$dir/before"
grep -q legacy "$dir/before"
"$new" host list > "$dir/after"
diff -u "$dir/before" "$dir/after"
"$new" host add candidate 192.0.2.15 --username operator --password "$(openssl rand -hex 24)" >/dev/null
"$new" vault backup "$dir/candidate.db"
"$new" host list > "$dir/full"
grep -q candidate "$dir/full"
if TINYSSH_MASTER_PASSPHRASE="$(openssl rand -hex 24)" "$new" vault restore "$dir/old.db" >"$dir/result" 2>&1; then
  echo "错误口令竟然替换了数据库" >&2
  exit 1
fi
grep -q '无法解密' "$dir/result"
[[ ! -e "$TINYSSH_DB.pre-restore.bak" ]]
"$new" host list > "$dir/after"
diff -u "$dir/full" "$dir/after"
# 新版恢复会自动迁移到最新 schema。回退需用旧版恢复升级前的备份。
# 先验证旧版确实会拒绝升级后的库，避免将凭据不可读误判为空库。
if "$old" host list >"$dir/result" 2>&1; then
  echo "旧客户端意外打开新版本库" >&2
  exit 1
fi
grep -q '高于本程序支持' "$dir/result"
"$old" vault restore "$TINYSSH_DB.v9.bak"
"$old" host list > "$dir/rolled-back"
diff -u "$dir/before" "$dir/rolled-back"
"$new" vault restore "$TINYSSH_DB.pre-restore.bak"
"$new" host list > "$dir/again"
diff -u "$dir/full" "$dir/again"
echo "升级、错误口令保护、旧版重开及从安全副本恢复通过"
