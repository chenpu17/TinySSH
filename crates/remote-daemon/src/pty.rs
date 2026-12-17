use std::fs;
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, BorrowedFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use remote_protocol::id::Geometry;
use remote_protocol::messages::{TerminalProfile, TerminationPolicy};
use remote_protocol::state::PtyWriteOutcome;
use thiserror::Error;
use tokio::sync::mpsc;

use crate::env::{build_whitelisted_env, AccountInfo};

#[derive(Debug, Error)]
pub enum PtyError {
    #[error("failed to open pty: {0}")]
    Open(String),
    #[error("failed to spawn shell: {0}")]
    Spawn(String),
    #[error("failed to resize pty: {0}")]
    Resize(String),
}

/// Bound each event even when many small writes are coalesced.
pub(crate) const PTY_READ_BYTES: usize = 4 * 1024;

/// Async events emitted by a running PTY holder task to the session manager.
#[derive(Debug)]
pub enum PtyEvent {
    Output(Vec<u8>),
    Exited {
        exit_code: Option<i32>,
        signal: Option<String>,
    },
}

/// Real Unix PTY holder owning the master FD, child process, writer, and background reader thread.
pub struct PtyHandle {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    integrated_shell: bool,
    child_pid: Option<u32>,
    exited: Arc<std::sync::atomic::AtomicBool>,
}

// 只认当前 PTY 前台进程组。只看可执行文件名和内核短名称，不读命令行、环境或工作目录。
fn known_agent(name: &str) -> Option<remote_protocol::messages::ForegroundAgent> {
    use remote_protocol::messages::ForegroundAgent::*;
    match name {
        "codex" => Some(Codex),
        "claude" | "claude-code" => Some(Claude),
        "agy" => Some(Agy),
        "gemini" => Some(Gemini),
        "opencode" => Some(OpenCode),
        _ => None,
    }
}

#[test]
fn foreground_only_matches_known_basenames() {
    for (name, expected) in [
        ("claude", "claude"),
        ("claude-code", "claude"),
        ("codex", "codex"),
        ("agy", "agy"),
        ("opencode", "opencode"),
        ("gemini", "gemini"),
    ] {
        assert_eq!(known_agent(name).unwrap().as_str(), expected);
    }
    for other in [
        "codex-helper",
        "agentx-bench",
        "bash",
        "node",
        "echo claude",
        "agy-test",
    ] {
        assert!(known_agent(other).is_none());
    }
}

pub(crate) fn foreground_agent(group: i32) -> Option<remote_protocol::messages::ForegroundAgent> {
    let identify = |pid: i32| {
        if pid <= 0 || unsafe { libc::getpgid(pid) } != group {
            return None;
        }
        fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .and_then(|path| known_agent(path.file_name()?.to_str()?))
            .or_else(|| {
                known_agent(
                    fs::read_to_string(format!("/proc/{pid}/comm"))
                        .ok()?
                        .trim_end(),
                )
            })
    };
    if let Some(agent) = identify(group) {
        return Some(agent);
    }
    // npm 启动器常把实际的 codex 放在同一前台组的直接子进程中。
    let children = fs::read_to_string(format!("/proc/{group}/task/{group}/children")).ok()?;
    children
        .split_ascii_whitespace()
        .take(8)
        .find_map(|pid| identify(pid.parse().ok()?))
}

impl PtyHandle {
    pub(crate) fn shell_in_foreground(&self) -> bool {
        self.integrated_shell
            && self
                .master
                .try_lock()
                .ok()
                .and_then(|m| m.process_group_leader())
                .is_some_and(|pid| pid > 0 && Some(pid as u32) == self.child_pid)
    }

    pub(crate) fn foreground_group(&self) -> Option<i32> {
        let pid = self.master.try_lock().ok()?.process_group_leader()?;
        (pid > 0 && Some(pid as u32) != self.child_pid).then_some(pid)
    }

    /// Spawn a new PTY with sanitized environment (TDD §5) and begin streaming output to `event_tx`.
    ///
    /// If `shell_override` is `Some((program, args))`, spawns that executable (used by deterministic
    /// tests and harness); otherwise spawns the account's login shell.
    pub fn spawn(
        geometry: Geometry,
        profile: &TerminalProfile,
        shell_override: Option<(String, Vec<String>)>,
        event_tx: mpsc::Sender<PtyEvent>,
    ) -> Result<Self, PtyError> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: geometry.rows,
                cols: geometry.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Open(e.to_string()))?;

        // dup 共享 O_NONBLOCK。读线程持有独立 fd 用于 poll，不能借用可能先释放的 master。
        let fd = pair
            .master
            .as_raw_fd()
            .ok_or_else(|| PtyError::Open("missing master fd".into()))?;
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
        if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
            return Err(PtyError::Open(std::io::Error::last_os_error().to_string()));
        }
        let mut reader = fs::File::from(
            unsafe { BorrowedFd::borrow_raw(fd) }
                .try_clone_to_owned()
                .map_err(|e| PtyError::Open(e.to_string()))?,
        );

        let account = AccountInfo::current_user();
        let ambient: Vec<(String, String)> = std::env::vars().collect();
        let mut env_map = build_whitelisted_env(&account, profile, &ambient);

        let (mut cmd, init_dir) = if let Some((prog, args)) = shell_override {
            let mut c = CommandBuilder::new(prog);
            for arg in args {
                c.arg(arg);
            }
            (c, None)
        } else {
            let shell = if Path::new(&account.shell).exists() {
                account.shell.clone()
            } else {
                "/bin/sh".to_string()
            };
            build_integrated_shell_command(&shell, &account.home, &mut env_map)
        };

        let integrated_shell = init_dir.is_some();
        cmd.env_clear();
        for (k, v) in env_map {
            cmd.env(k, v);
        }
        if Path::new(&account.home).is_dir() {
            cmd.cwd(&account.home);
        }

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| PtyError::Spawn(e.to_string()))?;
        let child_pid = child.process_id();
        // Close slave in parent so EOF is observed cleanly when child exits.
        drop(pair.slave);

        let writer = pair
            .master
            .take_writer()
            .map_err(|e| PtyError::Open(e.to_string()))?;

        let exited = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let exited_flag = Arc::clone(&exited);

        // Background PTY reader + child reaper thread.
        thread::Builder::new()
            .name(format!("pty-read-{}", child_pid.unwrap_or(0)))
            .spawn(move || {
                let mut buf = [0u8; PTY_READ_BYTES];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(mut n) => {
                            // Tiny, adjacent PTY writes (e.g. dd bs=1) otherwise become
                            // thousands of separate replay entries, frames and ACKs.
                            // Keep lone keystrokes immediate. Only coalesce a confirmed
                            // burst, bounded by one buffer and a 1 ms deadline.
                            if n < 1024 {
                                let start = std::time::Instant::now();
                                let mut burst = false;
                                while n < buf.len()
                                    && start.elapsed() < std::time::Duration::from_millis(1)
                                {
                                    match reader.read(&mut buf[n..]) {
                                        Ok(0) => break,
                                        Ok(m) => {
                                            burst = true;
                                            n += m;
                                        }
                                        Err(e)
                                            if burst
                                                && e.kind() == std::io::ErrorKind::WouldBlock =>
                                        {
                                            let mut poll = libc::pollfd {
                                                fd: reader.as_raw_fd(),
                                                events: libc::POLLIN,
                                                revents: 0,
                                            };
                                            if unsafe { libc::poll(&mut poll, 1, 1) } <= 0
                                                || poll.revents & libc::POLLIN == 0
                                            {
                                                break;
                                            }
                                        }
                                        Err(_) => break,
                                    }
                                }
                            }
                            if event_tx
                                .blocking_send(PtyEvent::Output(buf[..n].to_vec()))
                                .is_err()
                            {
                                // Manager dropped; exit reader thread cleanly.
                                break;
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            let mut poll = libc::pollfd {
                                fd: reader.as_raw_fd(),
                                events: libc::POLLIN,
                                revents: 0,
                            };
                            let rc = unsafe { libc::poll(&mut poll, 1, -1) };
                            if rc < 0
                                && std::io::Error::last_os_error().kind()
                                    != std::io::ErrorKind::Interrupted
                            {
                                break;
                            }
                            if rc > 0 && poll.revents & libc::POLLIN == 0 {
                                break;
                            }
                        }
                        Err(_) => {
                            // EIO on Linux PTY master when slave closes is normal EOF.
                            break;
                        }
                    }
                }

                // Wait/reap child to capture accurate exit code / signal.
                let (exit_code, signal) = match child.wait() {
                    Ok(status) => {
                        let code = status.exit_code();
                        let sig = status.signal().map(|s| s.to_string());
                        if sig.is_some() {
                            (None, sig)
                        } else {
                            (Some(code as i32), None)
                        }
                    }
                    Err(_) => (None, None),
                };
                drop(init_dir);
                exited_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = event_tx.blocking_send(PtyEvent::Exited { exit_code, signal });
            })
            .map_err(|e| PtyError::Open(e.to_string()))?;

        Ok(Self {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            integrated_shell,
            child_pid,
            exited,
        })
    }

    pub fn child_pid(&self) -> Option<u32> {
        self.child_pid
    }

    pub fn is_exited(&self) -> bool {
        self.exited.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Write input bytes to the PTY master, reporting exact `PtyWriteOutcome`.
    pub fn write_input(&self, data: &[u8]) -> PtyWriteOutcome {
        if self.is_exited() {
            return PtyWriteOutcome::Rejected;
        }
        let Ok(mut guard) = self.writer.lock() else {
            return PtyWriteOutcome::Rejected;
        };
        // manager 必须能继续消费 PTY 输出。整帧共享预算，禁止逐次重置超时。
        let deadline = Instant::now() + Duration::from_millis(8);
        let mut written = 0usize;
        while written < data.len() && Instant::now() < deadline {
            match guard.write(&data[written..]) {
                Ok(0) => break,
                Ok(n) => written += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    let Some(fd) = self
                        .master
                        .lock()
                        .ok()
                        .and_then(|master| master.as_raw_fd())
                    else {
                        break;
                    };
                    let mut poll = libc::pollfd {
                        fd,
                        events: libc::POLLOUT,
                        revents: 0,
                    };
                    let ms = deadline
                        .saturating_duration_since(Instant::now())
                        .as_millis() as i32;
                    if unsafe { libc::poll(&mut poll, 1, ms) } <= 0
                        || poll.revents & libc::POLLOUT == 0
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
        if written == data.len() {
            PtyWriteOutcome::Written(written as u32)
        } else if written == 0 {
            PtyWriteOutcome::Rejected
        } else {
            PtyWriteOutcome::Partial(written as u32)
        }
    }

    pub fn resize(&self, geometry: Geometry) -> Result<(), PtyError> {
        let guard = self
            .master
            .lock()
            .map_err(|_| PtyError::Resize("master lock poisoned".into()))?;
        guard
            .resize(PtySize {
                rows: geometry.rows,
                cols: geometry.cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| PtyError::Resize(e.to_string()))
    }

    /// Terminate the PTY's process group according to `TerminationPolicy`.
    pub fn terminate(&self, policy: TerminationPolicy) {
        let Some(pid) = self.child_pid else {
            return;
        };
        let pgid = -(pid as libc::pid_t);
        let pid_t = pid as libc::pid_t;
        match policy {
            TerminationPolicy::Graceful => {
                send_sig(pgid, pid_t, libc::SIGHUP);
                send_sig(pgid, pid_t, libc::SIGTERM);
            }
            TerminationPolicy::ForceKill => {
                send_sig(pgid, pid_t, libc::SIGKILL);
            }
            TerminationPolicy::GracefulThenKill => {
                send_sig(pgid, pid_t, libc::SIGHUP);
                send_sig(pgid, pid_t, libc::SIGTERM);
                let exited = Arc::clone(&self.exited);
                thread::spawn(move || {
                    for _ in 0..20 {
                        if exited.load(std::sync::atomic::Ordering::SeqCst) {
                            return;
                        }
                        thread::sleep(Duration::from_millis(50));
                    }
                    if !exited.load(std::sync::atomic::Ordering::SeqCst) {
                        send_sig(pgid, pid_t, libc::SIGKILL);
                    }
                });
            }
        }
    }
}

fn send_sig(pgid: libc::pid_t, pid: libc::pid_t, sig: libc::c_int) {
    // SAFETY: standard POSIX kill targeting the child's process group (and pid fallback).
    unsafe {
        let _ = libc::kill(pgid, sig);
        let _ = libc::kill(pid, sig);
    }
}

/// Non-invasive, session-scoped OSC 133 + OSC 7 shell integration for `tinyssh-sessiond`.
///
/// Strictly follows TDD §5 / UX §2.2:
/// - NEVER modifies `~/.bashrc`, `~/.zshrc`, `~/.profile`, or `~/.config/fish/config.fish`.
/// - Uses ephemeral `0700`/`0600` session init files for bash (`--rcfile`) and zsh (`ZDOTDIR`),
///   or inline `-C` for fish; falls back to plain invocation for other shells (`sh`/`dash`/`ksh`).
fn build_integrated_shell_command(
    shell_path: &str,
    home: &str,
    env_map: &mut std::collections::BTreeMap<String, String>,
) -> (CommandBuilder, Option<tempfile::TempDir>) {
    let base = Path::new(shell_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    let mut cmd = CommandBuilder::new(shell_path);
    if base == "fish" {
        cmd.arg("-i");
        cmd.arg("-C");
        cmd.arg(FISH_OSC133_INIT);
    } else if matches!(base, "bash" | "zsh") {
        // 任何一项校验或写入失败都使用普通 shell。目录随子进程回收，不跨会话复用。
        if let Ok(dir) = ephemeral_init_root() {
            if base == "bash" {
                let rc = dir.path().join("bashrc.sh");
                if write_init(&rc, BASH_OSC133_RC).is_ok() {
                    cmd.arg("--rcfile");
                    cmd.arg(rc);
                    cmd.arg("-i");
                    return (cmd, Some(dir));
                }
            } else if let Some(path) = dir.path().to_str() {
                let content = format!(
                    "__TSSH_ORIG_ZDOTDIR={}\n{}",
                    sh_single_quote(home),
                    ZSH_OSC133_RC
                );
                if write_init(&dir.path().join(".zshrc"), &content).is_ok() {
                    env_map.insert("ZDOTDIR".to_string(), path.to_owned());
                    cmd.arg("-i");
                    return (cmd, Some(dir));
                }
            }
        }
    }
    (cmd, None)
}

fn ephemeral_init_root() -> std::io::Result<tempfile::TempDir> {
    // 只在系统固定的、root 持有且带 sticky bit 的临时目录中原子创建随机私有目录。
    let parent = Path::new(if cfg!(target_os = "macos") {
        "/private/tmp"
    } else {
        "/tmp"
    });
    let meta = fs::symlink_metadata(parent)?;
    if !meta.is_dir() || meta.uid() != 0 || meta.mode() & 0o1000 == 0 {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let dir = tempfile::Builder::new()
        .prefix("tinyssh-sessiond-init-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(parent)?;
    let meta = fs::symlink_metadata(dir.path())?;
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o777 != 0o700 {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    Ok(dir)
}

fn write_init(path: &Path, content: &str) -> std::io::Result<()> {
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?
        .write_all(content.as_bytes())
}

const BASH_OSC133_RC: &str = r#"# TinySSH 2.0 session-scoped OSC 133 + OSC 7 integration (non-invasive)
[ -r /etc/profile ] && . /etc/profile
[ -r "$HOME/.bashrc" ] && . "$HOME/.bashrc"
__tssh_first_prompt=1
__tssh_precmd() {
  local ec=$?
  if [ "$__tssh_first_prompt" -eq 0 ]; then
    printf '\033]133;D;%d\007' "$ec"
  fi
  __tssh_first_prompt=0
  printf '\033]7;file://%s%s\007' "${HOSTNAME:-localhost}" "$PWD"
  printf '\033]133;A\007'
}
PROMPT_COMMAND="__tssh_precmd${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
PS1="\[\033]133;B\007\]${PS1}"
if [ "${BASH_VERSINFO[0]:-0}" -gt 4 ] || { [ "${BASH_VERSINFO[0]:-0}" -eq 4 ] && [ "${BASH_VERSINFO[1]:-0}" -ge 4 ]; }; then
  PS0="\033]133;C\007${PS0}"
else
  __tssh_in_cmd=0
  __tssh_preexec() {
    case "$BASH_COMMAND" in
      __tssh_precmd*|*__tssh_precmd*) return ;;
    esac
    if [ "$__tssh_in_cmd" -eq 0 ]; then
      __tssh_in_cmd=1
      printf '\033]133;C\007'
    fi
  }
  __tssh_precmd_reset() { __tssh_in_cmd=0; }
  PROMPT_COMMAND="__tssh_precmd_reset;${PROMPT_COMMAND}"
  trap '__tssh_preexec' DEBUG
fi
"#;

const ZSH_OSC133_RC: &str = r#"# TinySSH 2.0 session-scoped OSC 133 + OSC 7 integration (non-invasive)
ZDOTDIR="${__TSSH_ORIG_ZDOTDIR:-$HOME}"
unset __TSSH_ORIG_ZDOTDIR
[ -r "$ZDOTDIR/.zshrc" ] && source "$ZDOTDIR/.zshrc"
__tssh_in_cmd=0
__tssh_preexec() {
  __tssh_in_cmd=1
  printf '\033]133;C\007'
}
__tssh_precmd() {
  local ec=$?
  if (( __tssh_in_cmd )); then
    printf '\033]133;D;%d\007' "$ec"
    __tssh_in_cmd=0
  fi
  printf '\033]7;file://%s%s\007' "${HOST:-localhost}" "$PWD"
  printf '\033]133;A\007'
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd __tssh_precmd
add-zsh-hook preexec __tssh_preexec
PROMPT="%{\033]133;B\007%}${PROMPT}"
"#;

const FISH_OSC133_INIT: &str = concat!(
    "function __tssh_prompt --on-event fish_prompt; ",
    "printf '\\e]7;file://%s%s\\a\\e]133;A\\a\\e]133;B\\a' (hostname) \"$PWD\"; end; ",
    "function __tssh_preexec --on-event fish_preexec; ",
    "printf '\\e]133;C\\a'; end; ",
    "function __tssh_postexec --on-event fish_postexec; ",
    "printf '\\e]133;D;%d\\a' $status; end"
);

fn sh_single_quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('\'');
    for ch in s.chars() {
        if ch == '\'' {
            out.push_str("'\\''");
        } else {
            out.push(ch);
        }
    }
    out.push('\'');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn full_output_and_unread_stdin_do_not_block_the_manager() {
        let (tx, mut rx) = mpsc::channel(1);
        let pty = Arc::new(
            PtyHandle::spawn(
                Geometry::new(80, 24),
                &TerminalProfile::default(),
                Some((
                    "/bin/sh".into(),
                    vec!["-c".into(), "stty raw -echo && exec yes".into()],
                )),
                tx,
            )
            .unwrap(),
        );
        let (done, result) = std::sync::mpsc::channel();
        let writer = Arc::clone(&pty);
        assert!(matches!(rx.blocking_recv(), Some(PtyEvent::Output(_))));
        let task = thread::spawn(move || {
            let outcome = writer.write_input(&vec![b'x'; 1024 * 1024]);
            let _ = done.send(outcome);
        });
        let outcome = result.recv_timeout(Duration::from_secs(2));
        pty.terminate(TerminationPolicy::ForceKill);
        drop(rx);
        let outcome = outcome.expect("PTY write blocked");
        task.join().unwrap();
        assert!(matches!(outcome, PtyWriteOutcome::Partial(n) if n > 0 && n < 1024 * 1024));
    }

    #[test]
    fn shell_files_are_private_unique_and_removed_after_use() {
        let mut env = BTreeMap::new();
        let (_, a) = build_integrated_shell_command("/bin/bash", "/home/alice", &mut env);
        let (_, b) = build_integrated_shell_command("/bin/bash", "/home/alice", &mut env);
        let a = a.unwrap();
        let b = b.unwrap();
        assert_ne!(a.path(), b.path());
        let rc = a.path().join("bashrc.sh");
        assert_eq!(fs::metadata(&rc).unwrap().mode() & 0o777, 0o600);
        assert!(write_init(&rc, "overwrite").is_err());
        assert_eq!(fs::read_to_string(&rc).unwrap(), BASH_OSC133_RC);
        drop(a);
        assert!(!rc.exists());
        assert!(b.path().join("bashrc.sh").exists());
    }

    #[test]
    fn non_invasive_osc133_init_builds_cleanly_for_bash_zsh_fish_and_sh() {
        let mut env = BTreeMap::new();
        let _bash = build_integrated_shell_command("/bin/bash", "/home/alice", &mut env);
        assert!(!env.contains_key("ZDOTDIR"));

        let _zsh = build_integrated_shell_command("/bin/zsh", "/home/alice", &mut env);
        let zdot = env.get("ZDOTDIR").expect("zsh sets ephemeral ZDOTDIR");
        assert!(zdot.contains("tinyssh-sessiond-init-"));
        assert!(Path::new(zdot).join(".zshrc").exists());

        let mut env2 = BTreeMap::new();
        let _fish = build_integrated_shell_command("/usr/bin/fish", "/home/alice", &mut env2);
        assert!(!env2.contains_key("ZDOTDIR"));

        let _sh = build_integrated_shell_command("/bin/sh", "/home/alice", &mut env2);
        assert!(!env2.contains_key("ZDOTDIR"));
    }
}
