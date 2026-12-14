#!/usr/bin/env bash
# 两个实际版本的 CLI 做同机备份、升级与回退。只触碰临时库与随机测试口令。
set -euo pipefail
[[ $# == 2 && -x "$1" && -x "$2" ]] || { echo "usage: $0 <1.1.4-cli> <candidate-cli>" >&2; exit 2; }
old=$1 new=$2
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
export TINYSSH_DB="$dir/main.db"
unset TINYSSH_MASTER_KEY
pass=$(openssl rand -hex 24)
export TINYSSH_MASTER_PASSPHRASE="$pass"
"$old" host add legacy 192.0.2.14 --username operator --password "$(openssl rand -hex 24)" >/dev/null
"$old" vault backup "$dir/old.db"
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
"$new" vault restore "$dir/old.db"
"$old" host list > "$dir/rolled-back"
diff -u "$dir/before" "$dir/rolled-back"
"$new" vault restore "$TINYSSH_DB.pre-restore.bak"
"$new" host list > "$dir/again"
diff -u "$dir/full" "$dir/again"
echo "升级、错误口令保护、旧版重开及从安全副本恢复通过"
