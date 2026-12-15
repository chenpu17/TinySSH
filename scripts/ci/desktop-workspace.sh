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
  apk add --no-cache openssh-server
  mkdir -p /run/sshd
  for account in alpha bravo charlie; do adduser -D "$account"; done
  ssh-keygen -q -t ed25519 -N "" -f /etc/ssh/ssh_host_ed25519_key
  exec /usr/sbin/sshd -D -e -f /dev/null -h /etc/ssh/ssh_host_ed25519_key -o PermitRootLogin=no
')
trap 'docker rm -f "$container" >/dev/null' EXIT
trap 'exit 130' INT TERM
for ((i=0;i<120;i++)); do
  if docker logs "$container" 2>&1 | grep -q 'Server listening'; then break; fi
  [[ $(docker inspect --format '{{.State.Running}}' "$container") == true ]] || break
  sleep 1
done
docker logs "$container" 2>&1 | grep -q 'Server listening' || { docker logs "$container"; exit 1; }
port=$(docker port "$container" 22/tcp)
[[ $port =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export TINYSSH_LIVE_PORT="${BASH_REMATCH[1]}"
fingerprint=$(docker exec "$container" cat /etc/ssh/ssh_host_ed25519_key.pub | ssh-keygen -lf - | awk '{print $2}')
[[ $fingerprint == SHA256:* ]]
export TINYSSH_LIVE_FINGERPRINT="$fingerprint"
password=$(openssl rand -hex 24)
for account in alpha bravo charlie; do
  printf '%s:%s\n' "$account" "$password"
done | docker exec -i "$container" chpasswd
TINYSSH_LIVE_PASSWORD="$password" node scripts/ci/desktop-smoke.mjs --workspace
