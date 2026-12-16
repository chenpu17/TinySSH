#!/usr/bin/env bash
# 临时 SSH 服务，三个不同账号共用一个回环地址。仅用于有桌面的原生验收。
set -euo pipefail
cd "$(dirname "$0")/../.."
endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
[[ $endpoint == unix://* ]] || { echo "需要本地 Docker" >&2; exit 2; }
unset DOCKER_CONTEXT
export DOCKER_HOST="$endpoint"
cargo build --locked -j 4 -p tinyssh-cli
container=$(docker run -d --init -p 127.0.0.1::22 "${TINYSSH_SMOKE_IMAGE:-alpine:3.22}" timeout 900 sh -ec '
  { command -v sshd >/dev/null && command -v bash >/dev/null; } || apk add --no-cache openssh-server bash || { sleep 3; apk add --no-cache openssh-server bash; }
  mkdir -p /run/sshd
  for account in alpha bravo charlie; do adduser -D "$account"; done
  sed -i -E "/^(alpha|charlie):/s|/bin/a?sh$|/bin/bash|" /etc/passwd
  printf "#!/bin/sh\nsleep 1\n" > /tmp/codex
  chmod 755 /tmp/codex
  ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key
  exec /usr/sbin/sshd -D -e -f /dev/null -h /etc/ssh/ssh_host_ed25519_key -o PermitRootLogin=no -o "Subsystem=sftp internal-sftp"
')
trap 'docker rm -f "$container" >/dev/null' EXIT
trap 'exit 130' INT TERM
for ((i=0;i<120;i++)); do
  if docker logs "$container" 2>&1 | grep 'Server listening' >/dev/null; then break; fi
  [[ $(docker inspect --format '{{.State.Running}}' "$container") == true ]] || break
  sleep 1
done
docker logs "$container" 2>&1 | grep 'Server listening' >/dev/null || { docker logs "$container"; exit 1; }
port=$(docker port "$container" 22/tcp)
[[ $port =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export TINYSSH_LIVE_PORT="${BASH_REMATCH[1]}"
fingerprint=$(docker exec "$container" cat /etc/ssh/ssh_host_ed25519_key.pub | ssh-keygen -lf - | awk '{print $2}')
[[ $fingerprint == SHA256:* ]]
export TINYSSH_LIVE_FINGERPRINT="$fingerprint"
# 仅读取合成字符，关闭回显时不输出正文。显式 OSC 133 标记可在 ash 上复验。
docker exec -i "$container" sh -c 'cat >/tmp/check-input.sh' <<'SH'
printf '\033]133;A\007$ \033]133;B\007check-input\r\n\033]133;C\007'
trap 'stty echo; printf "INTERRUPTED\\n\\033]133;D;130\\007"; exit 130' INT
stty -echo
printf 'NOECHO_READY\n'
IFS= read -r answer
stty echo
if [ "$answer" != '中文-42' ]; then printf 'INPUT_MISMATCH\n'; exit 1; fi
unset answer
printf 'INPUT_OK\n'
n=0
while IFS= read -r answer; do
  case "$answer" in
    next) n=$((n + 1)); printf 'REPLY_OK_%s\n' "$n" ;;
    *) printf 'UNEXPECTED_INPUT\n' ;;
  esac
done
SH
# 仅临时容器。用真实二进制转发 bridge，只替换 version 输出以覆盖更新入口。
docker exec -i "$container" sh -c 'cat >/tmp/fixture-old-helper.sh' <<'SH'
set -eu
cd "$HOME/.tinyssh/sessiond"
mkdir -m 700 versions/smoke-old
ln -s "$(readlink current)/tinyssh-sessiond" versions/smoke-old/real
cat > versions/smoke-old/tinyssh-sessiond <<'WRAPPER'
#!/bin/sh
if [ "$1" = version ]; then
  echo 'tinyssh-sessiond 1.99.0 protocol=2 range=2..=2'
  exit 0
fi
exec "$(dirname "$0")/real" "$@"
WRAPPER
chmod 700 versions/smoke-old/tinyssh-sessiond
ln -sfn "$PWD/versions/smoke-old" current
echo FIXTURE_READY
SH
if [[ " $* " == *" --editor "* ]]; then
  docker exec -u alpha "$container" sh -ec 'cd /home/alpha; echo first > note.txt; cp -p note.txt twin.txt'
fi
if [[ " $* " == *" --procps "* ]]; then
  docker exec "$container" sh -ec 'apk add --no-cache procps-ng'
fi
if [[ " $* " == *" --projects "* ]]; then
  docker exec "$container" sh -ec 'command -v git >/dev/null || apk add --no-cache git'
  docker exec -i -u alpha "$container" sh -e <<'GIT'
cd /home/alpha
mkdir "Project Demo"
cd "Project Demo"
git init -b main
printf 'original\n' > sample.txt
git add sample.txt
git -c user.name=fixture -c user.email=test@example.invalid commit -m base
printf 'staged\n' > sample.txt
git add sample.txt
printf 'working\n' > sample.txt
printf 'private\n' > untracked.txt
GIT
  # 无回显合成终端。先独立确认协商应答，再读取三个键并检查是否多发。
  docker exec -i "$container" sh -ec 'cat >/tmp/check-keys.sh' <<'SH'
set -eu
cd "$HOME"
trap 'printf "\033[<u"; stty sane' EXIT
stty raw -echo min 0 time 30
printf '\033[>1u\033[?u'
printf '\033[?1u' > keys.expected
dd bs=1 count=5 of=keys.actual 2>/dev/null
cmp keys.expected keys.actual || exit 44
printf 'KEYS_NEGOTIATED\r\n'
printf '\033[13;2u\033[13;5u\r' > keys.expected
dd bs=1 count=15 of=keys.actual 2>/dev/null
stty min 0 time 3
dd bs=1 count=1 >>keys.actual 2>/dev/null
cmp keys.expected keys.actual || exit 45
printf 'KEYS_EXACT\r\n'
SH
  docker exec -i "$container" sh -ec 'cat > /usr/bin/codex; chmod 755 /usr/bin/codex' <<'SH'
#!/bin/sh
set -eu
[ "$#" = 1 ] && [ "$1" = resume ] && [ "$PWD" = "/home/alpha/Project Demo" ] || exit 42
# 合成 PTY 接收端。逐字节核对括号边界、中文与换行，额外读取一字节捕获多发的回车。
trap 'printf "\033[?2004l"; stty sane' EXIT
stty raw -echo
printf '\033[?2004hPROJECT_PICKER_OK\r\n'
printf '\033[200~检查草稿\n第二行\033[201~' > "$HOME/expected"
dd bs=1 count="$(wc -c < "$HOME/expected")" of="$HOME/actual" 2>/dev/null
stty min 0 time 4
dd bs=1 count=1 >> "$HOME/actual" 2>/dev/null
cmp "$HOME/expected" "$HOME/actual" || exit 43
printf 'SSH_DRAFT_OK\r\n'
sleep 1
printf '\033]777;TinySSH;1;codex;waiting\007'
sleep 2
SH
fi
password=$(openssl rand -hex 24)
for account in alpha bravo charlie; do
  printf '%s:%s\n' "$account" "$password"
done | docker exec -i "$container" chpasswd
TINYSSH_LIVE_PASSWORD="$password" node scripts/ci/desktop-smoke.mjs --workspace "$@"

if [[ " $* " == *" --projects "* ]]; then
  docker exec -i -u alpha "$container" sh -e <<'GIT'
cd /home/alpha
test "$(cat "Project Demo/sample.txt")" = working
test "$(cat "Preview Workspace/sample.txt")" = original
test ! -e "Preview Workspace/untracked.txt"
test "$(git -C 'Preview Workspace' branch --show-current)" = topic/preview
test "$(git -C 'Project Demo' show :sample.txt)" = staged
GIT
  echo "SSH worktree and index verified"
fi
