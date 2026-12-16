"""桌面 Beta 与旧 CLI 共存演练。使用临时 HOME 和随机派生口令，不访问个人库。"""
import os
import select
import secrets
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import ExitStack, closing
from pathlib import Path

old, new = map(lambda arg: str(Path(arg).resolve()), sys.argv[1:])
if sys.platform == "win32":
    raise SystemExit("此测试依赖 Unix HOME 隔离")
with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
    root = Path(tmp)
    env = {k: v for k, v in os.environ.items() if not k.startswith("TINYSSH_")}
    env.update(HOME=tmp, SHELL="/bin/sh", TINYSSH_MASTER_PASSPHRASE=secrets.token_hex(24))
    stable = root / ".tinyssh/tinyssh.db"
    beta = root / ".tinyssh-beta/tinyssh.db"

    def run(exe, *args, data=None, ok=True):
        p = subprocess.run([exe, *args], env=env, cwd=tmp, text=True, input=data,
                           capture_output=True, timeout=20)
        if (p.returncode == 0) != ok:
            raise RuntimeError("unexpected CLI result: " + p.stderr[-250:])
        return p.stdout if ok else p.stderr

    def connect(db):
        return stack.enter_context(closing(sqlite3.connect(db.as_uri()+"?mode=ro",uri=True)))

    def hold(exe):
        proc = subprocess.Popen([exe, "session", "local"], env=env, cwd=tmp, text=True,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        def finish():
            try:
                proc.communicate("/exit\n", timeout=4)
            except (subprocess.TimeoutExpired, BrokenPipeError):
                proc.kill()
                proc.wait()
        stack.callback(finish)
        assert select.select([proc.stdout], [], [], 10)[0] and "session " in proc.stdout.readline()
        return proc

    assert "1." in run(old, "--version") and any(tag in run(new, "--version") for tag in ("-beta.", "-rc."))
    for exe, path in [(old, stable), (new, beta)]:
        assert str(path) in run(exe, "vault", "version")
    run(old, "host", "add", "stable-only", "192.0.2.40", "--username", "test", "--password", secrets.token_hex(18))
    assert "stable-only" not in run(new, "--db", str(root / "custom.db"), "host", "list")
    assert not beta.exists()
    first = hold(old)
    src = connect(stable)
    before = src.execute("pragma data_version").fetchone()
    assert "stable-only" in run(new, "host", "list")
    dest = connect(beta)
    def secret(db):
        return db.execute("SELECT secret_blob FROM identities").fetchone()[0]
    assert secret(src) != secret(dest)
    run(new, "host", "add", "beta-only", "192.0.2.41", "--username", "test", "--password-stdin", data=secrets.token_hex(18))
    second = hold(new)
    for exe in (old, new):
        assert "写锁" in run(exe, "host", "list", ok=False)
    assert first.poll() is None and second.poll() is None
    assert before == src.execute("pragma data_version").fetchone()
    assert src.execute("SELECT count(*) FROM hosts WHERE name='beta-only'").fetchone()[0] == 0
    assert dest.execute("SELECT count(*) FROM hosts WHERE name IN ('beta-only','stable-only')").fetchone()[0] == 2
    print("PASS: concurrent PTYs, per-vault locks, one-way import, credential re-encryption, custom path isolation")
