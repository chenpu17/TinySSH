"""macOS 选跑。只观察本机已安装 CLI 的离线启动和退出序列，不读账号，不传提示词。"""

import argparse
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import shlex
import shutil
import signal
import struct
import sys
import tempfile
import termios
import time


def binary(name):
    installed = shutil.which(name)
    if not installed:
        return None
    path = Path(installed).resolve()
    # npm 包装器依赖 Node 及用户 PATH。只运行实际的 macOS 可执行文件。
    if name == "codex" and path.suffix == ".js":
        return next(path.parent.parent.glob(
            "node_modules/@openai/*/vendor/*-apple-darwin/bin/codex"), None)
    return path


def isolated_env(path, root):
    home = str(Path.home())
    if any('"' in p or "\\" in p or "\n" in p for p in (home, str(path), root)):
        raise ValueError("无法安全表示沙箱路径")
    profile = f'''(version 1)
(allow default)
(deny file-read-data (subpath "{home}"))
(allow file-read* (literal "{path}"))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer"))
(deny file-write*)
(allow file-write* (subpath "{root}") (literal "/dev/tty") (literal "/dev/null") (regex #"^/dev/ttys[0-9]+$"))
(deny network*)
(allow network-bind network-inbound (local ip "localhost:*"))'''
    (Path(root) / ".codex").mkdir()
    env = dict(PATH="/usr/bin:/bin:/usr/sbin:/sbin", HOME=root, TERM="xterm-256color",
               LANG="en_US.UTF-8", TMPDIR=root, USER="fixture",
               CODEX_HOME=root+"/.codex", CLAUDE_CONFIG_DIR=root+"/.claude",
               DISABLE_TELEMETRY="1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    return profile, env


def resize(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def run(path, args, root):
    profile, env = isolated_env(path, root)
    pid, fd = pty.fork()
    if not pid:
        try:
            os.chdir(root)
            resize(0, 32, 120)
            os.execve("/usr/bin/sandbox-exec", ["sandbox-exec", "-p", profile, str(path), *args], env)
        finally:
            os._exit(127)
    data = bytearray()
    start = time.monotonic()
    resized = False
    interrupts = 0
    forced = False
    try:
        while len(data) < 1024 * 1024:
            elapsed = time.monotonic() - start
            if elapsed > 9:
                break
            if elapsed > 2 and not resized:
                resize(fd, 24, 80)
                resized = True
            if elapsed > 5 + interrupts * 0.45 and interrupts < 2:
                os.write(fd, b"\x03")
                interrupts += 1
            if select.select([fd], [], [], .1)[0]:
                try:
                    chunk = os.read(fd, 8192)
                except OSError:
                    break
                if not chunk:
                    break
                data.extend(chunk)
                if b"\x1b[6n" in chunk:
                    os.write(fd, b"\x1b[1;1R")
                if b"\x1b[c" in chunk:
                    os.write(fd, b"\x1b[?1;2c")
    finally:
        os.close(fd)
        time.sleep(.15)
        done, status = os.waitpid(pid, os.WNOHANG)
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if done:
                break
            forced = True
            try:
                os.killpg(pid, sig)
            except ProcessLookupError:
                pass
            time.sleep(.35)
            done, status = os.waitpid(pid, os.WNOHANG)
        if not done:
            _, status = os.waitpid(pid, 0)
    return data, dict(exit=os.waitstatus_to_exitcode(status), forced=forced,
                      resized=resized, interrupts=interrupts, bytes=len(data))


def probe(tool):
    path = binary(tool)
    if not path:
        return dict(tool=tool, unavailable=True)
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="tinyssh-cli-") as root:
        version, status = run(path, ["--version"], root)
        if status["exit"]:
            return dict(tool=tool, unavailable=True, **status)
        match = re.search(rb"\b\d+\.\d+\.\d+\b", version)
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="tinyssh-cli-") as root:
        data, status = run(path, [], root)
    modes = {}
    for name, code in (("paste", 2004), ("alt", 1049), ("sync", 2026)):
        prefix = f"\x1b[?{code}".encode()
        modes[name] = dict(enable=data.count(prefix + b"h"), disable=data.count(prefix + b"l"))
    return dict(tool=tool, version=match[0].decode() if match else None, **status,
                modes=modes, kitty_query=data.count(b"\x1b[?u"),
                blocked=b"EPERM" in data or b"operation not permitted" in data.lower())


def prepare(directory, tool):
    """为本次原生测试准备绝对路径启动器。每次都创建独立的临时 HOME。"""
    path = binary(tool)
    if not path:
        raise FileNotFoundError(tool)
    home = directory / ("home-" + tool)
    home.mkdir(mode=0o700)
    profile, env = isolated_env(path, str(home))
    args = ["/usr/bin/env", "-i", *(f"{k}={v}" for k,v in env.items()),
            "/usr/bin/sandbox-exec", "-p", profile, str(path)]
    script = directory / tool
    with script.open("x") as fp:
        fp.write("#!/bin/sh\ncd " + shlex.quote(str(home)) + " || exit 1\nexec " + shlex.join(args) + "\n")
    script.chmod(0o700)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tools", nargs="+", choices=("codex", "claude", "agy"))
    parser.add_argument("--prepare", type=Path, help="为 desktop-smoke 准备临时启动器")
    opts = parser.parse_args()
    if sys.platform != "darwin" or not Path("/usr/bin/sandbox-exec").exists():
        parser.error("需要 macOS 的 sandbox-exec")
    if opts.prepare:
        opts.prepare.mkdir(mode=0o700)
        for name in opts.tools:
            prepare(opts.prepare.resolve(), name)
    else:
        for name in opts.tools:
            print(json.dumps(probe(name)), flush=True)
