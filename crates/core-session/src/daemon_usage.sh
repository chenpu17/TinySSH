# Read only the daemon holding this user's sessiond lock. Never start a helper.
export LC_ALL=C
exec 2>/dev/null
uid=$(id -u) || exit 1
dir=$TINYSSH_SESSIOND_RUNTIME_DIR
if [ -z "$dir" ]; then
    dir="$HOME/.tinyssh/sessiond/run-$uid"
    if [ -n "$XDG_RUNTIME_DIR" ] && [ ! -L "$XDG_RUNTIME_DIR" ] &&
       [ "$(stat -Lc '%u:%a' "$XDG_RUNTIME_DIR")" = "$uid:700" ]; then
        dir="$XDG_RUNTIME_DIR/tinyssh-sessiond"
    fi
fi
lock="$dir/daemon.lock"
[ -f "$lock" ] && [ ! -L "$lock" ] && [ "$(stat -Lc %u "$lock")" = "$uid" ] || exit 1
inode=$(stat -Lc %i "$lock") || exit 1
pid=
for candidate in $(awk -v ino="$inode" '$2=="FLOCK" && $4=="WRITE" && $5~/^[0-9]+$/ && $6~(":"ino"$") {print $5}' /proc/locks); do
    case "$(readlink "/proc/$candidate/exe")" in
        */tinyssh-sessiond|*/tinyssh-sessiond" (deleted)") ;;
        *) continue ;;
    esac
    for fd in /proc/"$candidate"/fd/*; do
        if [ "$fd" -ef "$lock" ]; then pid=$candidate; break 2; fi
    done
done
[ -n "$pid" ] || exit 1
hz=$(getconf CLK_TCK) || exit 1
sample() {
    awk 'NR==1 {t=$1; next} $2=="(tinyssh-session)" || $2=="(tinyssh-sessiond)" {printf "%s %s %.0f\n", $22,t,$14+$15}' /proc/uptime "/proc/$pid/stat"
}
before=$(sample) || exit 1
sleep 0.5 || exit 1
rss=$(awk '/^VmRSS:/ {print $2}' "/proc/$pid/status") || exit 1
after=$(sample) || exit 1
[ -n "$before" ] && [ -n "$after" ] && [ -n "$rss" ] || exit 1
printf 'TINYSSH_USAGE %s %s %s %s\n' "$hz" "$before" "$after" "$rss"
