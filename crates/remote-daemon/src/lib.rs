//! Remote persistent-session daemon (`tinyssh-sessiond`), PTY holder, secure Unix IPC,
//! multiplexed bridge server, and reusable async `BridgeClient`.

mod agent;
pub mod bridge;
pub use remote_protocol::client;
pub mod env;
pub mod ipc;
pub mod manager;
pub mod pty;
#[cfg(feature = "remote-screen")]
pub mod remote_screen;

use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::UnixStream;

use crate::bridge::serve_bridge_connection;
use crate::ipc::{
    bind_private_socket, validate_socket_for_connect, verify_peer_uid, DaemonLock, IpcError,
};
use crate::manager::{spawn_session_manager, DaemonConfig};

struct ActiveBridge(Arc<AtomicUsize>);
impl Drop for ActiveBridge {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Run the persistent daemon server listening on `<runtime_dir>/sessiond.sock`.
///
/// Automatically exits when `idle_timeout` elapses with zero live sessions and zero active bridges.
pub async fn run_daemon(
    runtime_dir: &Path,
    config: DaemonConfig,
    idle_timeout: Option<Duration>,
) -> Result<(), IpcError> {
    let _lock = DaemonLock::acquire(runtime_dir)?;
    let listener = bind_private_socket(runtime_dir)?;
    let daemon = spawn_session_manager(config);
    let active_bridges = Arc::new(AtomicUsize::new(0));
    let mut idle_since: Option<Instant> = None;
    let mut idle_tick = tokio::time::interval(Duration::from_millis(500));

    loop {
        tokio::select! {
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((stream, _addr)) => {
                        if let Err(e) = verify_peer_uid(&stream) {
                            tracing::warn!("rejected unix ipc connection: {e}");
                            continue;
                        }
                        idle_since = None;
                        let daemon_clone = daemon.clone();
                        let bridges_clone = Arc::clone(&active_bridges);
                        bridges_clone.fetch_add(1, Ordering::SeqCst);
                        let count = ActiveBridge(bridges_clone);
                        tokio::spawn(async move {
                            let _count = count;
                            let (r, w) = stream.into_split();
                            let _ = serve_bridge_connection(r, w, daemon_clone).await;
                        });
                    }
                    Err(e) => {
                        tracing::error!("unix listener accept error: {e}");
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
            _ = idle_tick.tick() => {
                if let Some(limit) = idle_timeout {
                    let bridges = active_bridges.load(Ordering::SeqCst);
                    let live = daemon.live_session_count().await;
                    if bridges == 0 && live == 0 {
                        let start = *idle_since.get_or_insert_with(Instant::now);
                        if start.elapsed() >= limit {
                            break;
                        }
                    } else {
                        idle_since = None;
                    }
                }
            }
        }
    }

    daemon.shutdown().await;
    let _ = std::fs::remove_file(ipc::socket_path(runtime_dir));
    Ok(())
}

/// Connect to the running daemon's private Unix socket (optionally auto-spawning `tinyssh-sessiond daemon`
/// in a detached session if not running) and splice `stdin`/`stdout` bidirectionally.
pub async fn run_bridge_splice<R, W>(
    runtime_dir: &Path,
    autospawn: bool,
    mut stdin: R,
    mut stdout: W,
) -> Result<(), IpcError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let stream = connect_or_spawn_daemon(runtime_dir, autospawn).await?;
    let (mut sock_r, mut sock_w) = stream.into_split();

    let c2s = tokio::io::copy(&mut stdin, &mut sock_w);
    let s2c = tokio::io::copy(&mut sock_r, &mut stdout);
    // When either direction hits EOF (e.g. SSH channel closed -> stdin EOF),
    // finish cleanly and drop the Unix socket so the daemon detaches streams without killing PTYs.
    tokio::select! {
        _ = c2s => {}
        _ = s2c => {}
    }
    Ok(())
}

/// Connect to `<runtime_dir>/sessiond.sock`, auto-spawning a detached daemon if permitted.
pub async fn connect_or_spawn_daemon(
    runtime_dir: &Path,
    autospawn: bool,
) -> Result<UnixStream, IpcError> {
    ipc::ensure_private_runtime_dir(runtime_dir)?;

    if let Ok(sock) = validate_socket_for_connect(runtime_dir) {
        if let Ok(stream) = UnixStream::connect(&sock).await {
            verify_peer_uid(&stream)?;
            return Ok(stream);
        }
    }

    if !autospawn {
        let sock = validate_socket_for_connect(runtime_dir)?;
        let stream = UnixStream::connect(&sock).await?;
        verify_peer_uid(&stream)?;
        return Ok(stream);
    }

    spawn_detached_daemon(runtime_dir)?;

    // Wait up to 3s for daemon socket to bind.
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Ok(sock) = validate_socket_for_connect(runtime_dir) {
            if let Ok(stream) = UnixStream::connect(&sock).await {
                verify_peer_uid(&stream)?;
                return Ok(stream);
            }
        }
        if Instant::now() >= deadline {
            return Err(IpcError::Io(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "timed out waiting for tinyssh-sessiond daemon socket",
            )));
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn spawn_detached_daemon(runtime_dir: &Path) -> Result<(), IpcError> {
    use std::os::unix::process::CommandExt;

    let exe = std::env::current_exe()?;
    let mut cmd = Command::new(exe);
    cmd.arg("daemon")
        .arg("--runtime-dir")
        .arg(runtime_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // SAFETY: setsid() is async-signal-safe and detaches the daemon into its own session
    // so SSH SIGHUP / bridge death never kills the daemon or its held PTYs.
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let _child = cmd.spawn()?;
    Ok(())
}
