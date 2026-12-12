use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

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
    child_pid: Option<u32>,
    exited: Arc<std::sync::atomic::AtomicBool>,
}

impl PtyHandle {
    /// Spawn a new PTY with sanitized environment (TDD §5) and begin streaming output to `event_tx`.
    ///
    /// If `shell_override` is `Some((program, args))`, spawns that executable (used by deterministic
    /// tests and harness); otherwise spawns the account's login shell.
    pub fn spawn(
        geometry: Geometry,
        profile: &TerminalProfile,
        shell_override: Option<(String, Vec<String>)>,
        event_tx: mpsc::UnboundedSender<PtyEvent>,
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

        let account = AccountInfo::current_user();
        let ambient: Vec<(String, String)> = std::env::vars().collect();
        let env_map = build_whitelisted_env(&account, profile, &ambient);

        let mut cmd = if let Some((prog, args)) = shell_override {
            let mut c = CommandBuilder::new(prog);
            for arg in args {
                c.arg(arg);
            }
            c
        } else {
            let shell = if Path::new(&account.shell).exists() {
                account.shell.clone()
            } else {
                "/bin/sh".to_string()
            };
            CommandBuilder::new(shell)
        };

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

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| PtyError::Open(e.to_string()))?;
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
                let mut buf = [0u8; 16 * 1024];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            if event_tx.send(PtyEvent::Output(buf[..n].to_vec())).is_err() {
                                // Manager dropped; exit reader thread cleanly.
                                break;
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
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
                exited_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = event_tx.send(PtyEvent::Exited { exit_code, signal });
            })
            .map_err(|e| PtyError::Open(e.to_string()))?;

        Ok(Self {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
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
        let mut written = 0usize;
        while written < data.len() {
            match guard.write(&data[written..]) {
                Ok(0) => {
                    return if written == 0 {
                        PtyWriteOutcome::Rejected
                    } else {
                        PtyWriteOutcome::Partial(written as u32)
                    };
                }
                Ok(n) => written += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    return if written == 0 {
                        PtyWriteOutcome::Rejected
                    } else {
                        PtyWriteOutcome::Partial(written as u32)
                    };
                }
            }
        }
        let _ = guard.flush();
        PtyWriteOutcome::Written(written as u32)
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
