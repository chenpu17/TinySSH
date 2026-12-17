#!/usr/bin/env bash
set -euo pipefail
# Supply an already verified RC1 bundle directory and a locally built preview.
# Usage: bash scripts/ci/helper-matrix.sh aarch64 /path/to/rc1
cd "$(dirname "$0")/../.."
target=${1:?expected aarch64 or x86_64}
old=${2:?expected trusted RC1 directory}/tinyssh-sessiond_2.0.0-rc.1_linux_${target}_musl
new=${CARGO_TARGET_DIR:-$PWD/target}/$target-unknown-linux-musl/release/tinyssh-sessiond
test -f "$old" && test -f "$new" || { echo "Missing RC1 or preview helper" >&2; exit 1; }
case $target in aarch64) platform=arm64;; x86_64) platform=amd64;; *) exit 2;; esac
id=$(docker run -d --rm --platform linux/$platform --init -e TINYSSH_SESSIOND_RUNTIME_DIR=/tmp/runtime alpine:3.22 sleep 240)
trap 'docker rm -f "$id" >/dev/null 2>&1 || true' EXIT
docker exec "$id" sh -ec 'touch /tmp/tinyssh-upgrade-fixture; mkdir /tmp/new /tmp/old; ln -s /tmp/old /tmp/current; apk add --no-cache coreutils procps bash >/dev/null'
docker cp "$old" "$id:/tmp/old/tinyssh-sessiond"
docker cp "$new" "$id:/tmp/new/tinyssh-sessiond"
docker cp crates/core-session/src/daemon_usage.sh "$id:/tmp/usage.sh"
docker exec "$id" sh -ec 'chmod 700 /tmp/*/tinyssh-sessiond; sed "s|/proc/|/no-proc/|g" /tmp/usage.sh >/tmp/restricted.sh'
TINYSSH_HELPER_CONTAINER=$id cargo test --locked -j 4 -p remote-daemon --test helper_matrix -- --ignored --nocapture
