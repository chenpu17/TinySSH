# Stop only the tinyssh-sessiond daemon holding this user's sessiond lock.
# Never matches other users, bridge processes, or arbitrary commands.
# Never unlinks sessiond.sock (bind_private_socket cleans stale sockets under DaemonLock).
export LC_ALL=C
exec 2>/dev/null
uid=$(id -u) || exit 1
dir=$TINYSSH_SESSIOND_RUNTIME_DIR
if [ -z "$dir" ]; then
    dir="$HOME/.tinyssh/sessiond/run-$uid"
    if [ -n "$XDG_RUNTIME_DIR" ] && [ -d "$XDG_RUNTIME_DIR" ] && [ ! -L "$XDG_RUNTIME_DIR" ] &&
       [ "$(stat -c '%u:%a' "$XDG_RUNTIME_DIR")" = "$uid:700" ]; then
        dir="$XDG_RUNTIME_DIR/tinyssh-sessiond"
    fi
fi
if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
    printf 'TINYSSH_RESTART_OK none\n'
    exit 0
fi
[ -d "$dir" ] && [ ! -L "$dir" ] && [ "$(stat -c '%u:%a' "$dir")" = "$uid:700" ] || exit 1
lock="$dir/daemon.lock"
if [ ! -e "$lock" ] && [ ! -L "$lock" ]; then
    printf 'TINYSSH_RESTART_OK none\n'
    exit 0
fi
[ -f "$lock" ] && [ ! -L "$lock" ] && [ "$(stat -c %u "$lock")" = "$uid" ] || exit 1
inode=$(stat -c %i "$lock") || exit 1
[ -n "$inode" ] || exit 1
[ -r /proc/locks ] || exit 1
candidates=$(awk -v ino="$inode" '$2=="FLOCK" && $4=="WRITE" && $5~/^[0-9]+$/ && $6~(":"ino"$") {print $5}' /proc/locks) || exit 1
pid=
for candidate in $candidates; do
    [ "$(stat -c %u "/proc/$candidate")" = "$uid" ] || continue
    case "$(readlink "/proc/$candidate/exe")" in
        */tinyssh-sessiond|*/tinyssh-sessiond" (deleted)") ;;
        *) continue ;;
    esac
    for fd in /proc/"$candidate"/fd/*; do
        if [ "$fd" -ef "$lock" ]; then pid=$candidate; break 2; fi
    done
done
if [ -z "$pid" ]; then
    printf 'TINYSSH_RESTART_OK none\n'
    exit 0
fi
if ! kill -TERM "$pid"; then
    if ! kill -0 "$pid"; then
        printf 'TINYSSH_RESTART_OK %s\n' "$pid"
        exit 0
    fi
    exit 1
fi
i=0
while [ "$i" -lt 30 ]; do
    if ! kill -0 "$pid" || grep -q '^State:[[:space:]]*Z' "/proc/$pid/status"; then
        printf 'TINYSSH_RESTART_OK %s\n' "$pid"
        exit 0
    fi
    if sleep 0.1; then
        i=$((i + 1))
    else
        sleep 1
        i=$((i + 10))
    fi
done
if ! kill -0 "$pid" || grep -q '^State:[[:space:]]*Z' "/proc/$pid/status"; then
    printf 'TINYSSH_RESTART_OK %s\n' "$pid"
    exit 0
fi
printf 'TINYSSH_RESTART_TIMEOUT %s\n' "$pid"
exit 1
