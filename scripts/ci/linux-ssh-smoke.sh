#!/usr/bin/env bash
# Optional upgrade matrix: bash scripts/ci/linux-ssh-smoke.sh aarch64 "" /path/to/trusted-older-helper
# Disposable local SSH target. No host mounts, saved hosts or existing credentials.
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  aarch64) platform=arm64 ;;
  x86_64) platform=amd64 ;;
  *) echo "usage: bash scripts/ci/linux-ssh-smoke.sh aarch64|x86_64" >&2; exit 2 ;;
esac
target=$1-unknown-linux-musl
case "${2:-}" in
  "") seconds=0 ;;
  probe) seconds=8 ;;
  10m) seconds=600 ;; # 本地开发回归，不能替代 24h / 168h 发布验收
  40m) seconds=2400 ;; # 双架构开发长测，每 15 秒采样
  24h) seconds=86400 ;;
  168h) seconds=604800 ;;
  *) echo 'Expected probe, 10m, 40m, 24h or 168h' >&2; exit 2 ;;
esac
export TINYSSH_CONTAINER_SOAK_SECONDS="$seconds"
unset TINYSSH_CONTAINER_PREVIOUS
if [[ -n ${3:-} ]]; then
  [[ $seconds == 0 && -f $3 ]] || { echo "Expected empty duration and a trusted previous helper" >&2; exit 2; }
  export TINYSSH_CONTAINER_PREVIOUS=$3
fi
cuts=""
# SFTP 中断必须实际执行弱网流程，不能被升级夹具的提前返回静默跳过。
if [[ -n ${TINYSSH_CONTAINER_SFTP_CUTS:-} || -n ${TINYSSH_CONTAINER_SFTP_OUTAGE_MS:-} ]]; then
  cuts=${TINYSSH_CONTAINER_SFTP_CUTS:-1}
  outage=${TINYSSH_CONTAINER_SFTP_OUTAGE_MS:-2300}
  if [[ ${TINYSSH_CONTAINER_WEAK_LINK:-} != 1 || -n ${TINYSSH_CONTAINER_PREVIOUS:-} ||
        ! $cuts =~ ^([1-9]|1[0-9]|20)$ || ! $outage =~ ^[1-9][0-9]{3,4}$ ]] ||
     (( outage < 2300 || outage > 10000 )); then
    echo "SFTP 断网验证需要弱网模式、1–20 轮、2300–10000 ms，不能同时测试升级" >&2
    exit 2
  fi
fi
# Repeated TCP cuts require the disposable weak-link fixture, after the SFTP cut.
if [[ -n ${TINYSSH_CONTAINER_EXTRA_CUTS:-} ]]; then
  if [[ ${TINYSSH_CONTAINER_WEAK_LINK:-} != 1 || -n ${TINYSSH_CONTAINER_PREVIOUS:-} ||
        ! $TINYSSH_CONTAINER_EXTRA_CUTS =~ ^([1-9]|1[0-9]|20)$ ]]; then
    echo "Expected TINYSSH_CONTAINER_WEAK_LINK=1 and 1–20 extra cuts, without an upgrade fixture" >&2
    exit 2
  fi
fi
if ((seconds > 0)); then
  echo "[T20] sha=$(git rev-parse HEAD) target=$target seconds=$seconds"
  if [[ -n $(git status --porcelain) ]]; then
    echo "[T20] dirty=true"
    if ((seconds >= 86400)); then echo "需使用干净的候选提交记录正式长稳数据" >&2; exit 2; fi
  fi
fi
image=${TINYSSH_SMOKE_IMAGE:-alpine:3.22}
endpoint=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}')}
case "$endpoint" in
  unix://*) ;;
  *) echo 'Use a local Docker socket.' >&2; exit 2 ;;
esac
unset DOCKER_CONTEXT
export DOCKER_HOST="$endpoint"

tmp=$(mktemp -d)
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
unset TINYSSH_LIVE_INSTALL_PUBKEY TINYSSH_LIVE_DB TINYSSH_LIVE_HOST_ID TINYSSH_LIVE_KEY_PASSPHRASE
export TINYSSH_DB="$tmp/smoke.db"
export TINYSSH_CONTAINER_PREVIEW_HTTP=1
export TINYSSH_LIVE_ADDRESS=127.0.0.1 TINYSSH_LIVE_USER=tester TINYSSH_LIVE_SSH_KEY="$tmp/id"
export TINYSSH_LIVE_SESSIOND_BIN="${CARGO_TARGET_DIR:-$PWD/target}/$target/release/tinyssh-sessiond"
export "CARGO_TARGET_$(printf %s "$target" | tr 'a-z-' 'A-Z_')_LINKER=rust-lld"
CARGO_PROFILE_RELEASE_STRIP=symbols cargo build --locked -j 4 --release -p remote-daemon \
  --features remote-screen --bin tinyssh-sessiond --target "$target"
cargo test --locked -j 4 -p core-session --test live_persistent_e2e --no-run
ssh-keygen -q -t ed25519 -N '' -C smoke -f "$tmp/id"
container=$(docker run -d --init --platform "linux/$platform" -p 127.0.0.1::22 \
  -e "TEST_KEY=$(<"$tmp/id.pub")" "$image" timeout "$((seconds + 900))" sh -ec '
    # 允许预装完整工具的离线镜像，避免每轮都依赖软件源在线。
    if ! apk info -e openssh-server bash vim htop procps coreutils >/dev/null; then
      apk add --no-cache openssh-server bash vim htop procps coreutils
    fi
    mkdir -p /tmp/preview-http
    echo TINYSSH_PREVIEW_OK > /tmp/preview-http/result.txt
    if ! command -v httpd >/dev/null; then apk add --no-cache busybox-extras; fi
    httpd -p 127.0.0.1:5173 -h /tmp/preview-http
    adduser -D -s /bin/bash tester
    passwd -d tester
    mkdir -p /run/sshd /home/tester/.ssh
    echo "$TEST_KEY" > /home/tester/.ssh/authorized_keys
    chown -R tester:tester /home/tester/.ssh
    ssh-keygen -A
    exec /usr/sbin/sshd -D -e -f /dev/null -o PasswordAuthentication=no \
      -o AuthenticationMethods=publickey -o MaxSessions=10 -o "Subsystem=sftp internal-sftp"
  ')
port=$(docker port "$container" 22/tcp)
[[ $port =~ ^127\.0\.0\.1:([0-9]+)$ ]]
export TINYSSH_LIVE_PORT="${BASH_REMATCH[1]}"
for ((i=0;i<240;i++)); do
  if docker logs "$container" 2>&1 | grep -q 'Server listening'; then break; fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]]; then
    docker logs "$container" >&2
    echo "SSH 夹具在就绪前退出" >&2
    exit 1
  fi
  sleep 1
done
if ((i == 240)); then docker logs "$container"; exit 1; fi
[[ $(docker exec "$container" uname -m) == "$1" ]]
if [[ -n ${TINYSSH_CONTAINER_PREVIOUS:-} ]]; then
  # The old binary must come from a trusted local build, never a remote download.
  docker cp "$TINYSSH_CONTAINER_PREVIOUS" "$container:/tmp/previous-sessiond"
  docker exec "$container" sh -ec '
    cd /home/tester
    mkdir -p .tinyssh/sessiond/previous
    mv /tmp/previous-sessiond .tinyssh/sessiond/previous/tinyssh-sessiond
    chmod 700 .tinyssh/sessiond/previous/tinyssh-sessiond
    ln -s previous .tinyssh/sessiond/current
    chown -R tester:tester .tinyssh
  '
fi
# The second case depends on the helper installed by the first.
for test in g2_live_linux_server_persistent_session_full_matrix g2_live_maxsessions_multiplex_and_real_tui_vim_htop; do
  cargo test --locked -j 4 -p core-session --test live_persistent_e2e -- "$test" --exact --ignored --nocapture 2>&1 | tee "$tmp/test.log"
  grep -q '1 passed; 0 failed' "$tmp/test.log"
  if grep -q '^skip:' "$tmp/test.log"; then exit 1; fi
  if [[ $test == g2_live_linux_server_persistent_session_full_matrix && -n ${cuts:-} ]]; then
    [[ $(grep -Fc '[CUT] stale edit and image undo rejected; fresh revision accepted' "$tmp/test.log") == "$cuts" ]]
    grep -Fq "[SFTP_$cuts] direct SSH reconfirmed" "$tmp/test.log"
  fi
  if [[ $test == g2_live_linux_server_persistent_session_full_matrix && -n ${TINYSSH_CONTAINER_EXTRA_CUTS:-} ]]; then
    grep -Fq "[repeat] cycle=$TINYSSH_CONTAINER_EXTRA_CUTS both_ptys_ms=" "$tmp/test.log"
    grep -Fq "[CUT_$TINYSSH_CONTAINER_EXTRA_CUTS] direct SSH reconfirmed" "$tmp/test.log"
  fi
  if [[ -n ${TINYSSH_CONTAINER_PREVIOUS:-} ]]; then
    grep -Fq '[G13] valid daemon=' "$tmp/test.log"
    break
  fi
done
