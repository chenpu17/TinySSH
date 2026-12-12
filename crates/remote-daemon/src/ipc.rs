use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};

use thiserror::Error;
use tokio::net::{UnixListener, UnixStream};

#[derive(Debug, Error)]
pub enum IpcError {
    #[error("refusing unsafe symlink path: {0}")]
    SymlinkRejected(PathBuf),

    #[error("path {path} owned by uid {actual_uid}, expected {expected_uid}")]
    WrongOwner {
        path: PathBuf,
        actual_uid: u32,
        expected_uid: u32,
    },

    #[error("insecure permissions 0o{mode:o} on {path} (group/other access forbidden)")]
    InsecurePermissions { path: PathBuf, mode: u32 },

    #[error("peer uid {peer_uid} does not match daemon uid {expected_uid}")]
    PeerUidMismatch { peer_uid: u32, expected_uid: u32 },

    #[error("daemon lock already held in {0}")]
    AlreadyRunning(PathBuf),

    #[error("io error: {0}")]
    Io(#[from] io::Error),
}

pub fn current_euid() -> u32 {
    // SAFETY: libc::geteuid has no preconditions and always succeeds.
    unsafe { libc::geteuid() as u32 }
}

/// Resolve the default private runtime directory for the current UID (TDD §6).
///
/// Priority:
/// 1. `TINYSSH_SESSIOND_RUNTIME_DIR` (explicit override, still validated for symlink/owner/0700)
/// 2. `$XDG_RUNTIME_DIR/tinyssh-sessiond` (only if `XDG_RUNTIME_DIR` is a non-symlink dir owned by UID with mode 0700)
/// 3. `$HOME/.tinyssh/sessiond/run-<uid>`
pub fn default_runtime_dir() -> Result<PathBuf, IpcError> {
    if let Ok(explicit) = std::env::var("TINYSSH_SESSIOND_RUNTIME_DIR") {
        if !explicit.is_empty() {
            return Ok(PathBuf::from(explicit));
        }
    }

    let uid = current_euid();
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        let xdg_path = PathBuf::from(&xdg);
        if verify_existing_private_dir(&xdg_path, uid).is_ok() {
            return Ok(xdg_path.join("tinyssh-sessiond"));
        }
    }

    let home = std::env::var("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/tmp"));
    Ok(home
        .join(".tinyssh")
        .join("sessiond")
        .join(format!("run-{uid}")))
}

/// Ensure a runtime directory exists, is NOT a symlink, is owned by current UID,
/// and has strict `0700` permissions.
pub fn ensure_private_runtime_dir(dir: &Path) -> Result<(), IpcError> {
    let uid = current_euid();

    if let Ok(meta) = fs::symlink_metadata(dir) {
        if meta.file_type().is_symlink() {
            return Err(IpcError::SymlinkRejected(dir.to_path_buf()));
        }
        if !meta.is_dir() {
            return Err(IpcError::Io(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "runtime path exists and is not a directory",
            )));
        }
        if meta.uid() != uid {
            return Err(IpcError::WrongOwner {
                path: dir.to_path_buf(),
                actual_uid: meta.uid(),
                expected_uid: uid,
            });
        }
        let mode = meta.mode() & 0o777;
        if mode & 0o077 != 0 {
            return Err(IpcError::InsecurePermissions {
                path: dir.to_path_buf(),
                mode,
            });
        }
        return Ok(());
    }

    fs::create_dir_all(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    // Re-verify post-creation to catch races.
    verify_existing_private_dir(dir, uid)
}

fn verify_existing_private_dir(dir: &Path, expected_uid: u32) -> Result<(), IpcError> {
    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() {
        return Err(IpcError::SymlinkRejected(dir.to_path_buf()));
    }
    if !meta.is_dir() {
        return Err(IpcError::Io(io::Error::new(
            io::ErrorKind::NotFound,
            "not a directory",
        )));
    }
    if meta.uid() != expected_uid {
        return Err(IpcError::WrongOwner {
            path: dir.to_path_buf(),
            actual_uid: meta.uid(),
            expected_uid,
        });
    }
    let mode = meta.mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(IpcError::InsecurePermissions {
            path: dir.to_path_buf(),
            mode,
        });
    }
    Ok(())
}

pub fn socket_path(runtime_dir: &Path) -> PathBuf {
    runtime_dir.join("sessiond.sock")
}

pub fn lock_path(runtime_dir: &Path) -> PathBuf {
    runtime_dir.join("daemon.lock")
}

/// Exclusive non-blocking advisory lock held for the lifetime of the daemon process.
pub struct DaemonLock {
    _file: File,
    path: PathBuf,
}

impl DaemonLock {
    pub fn acquire(runtime_dir: &Path) -> Result<Self, IpcError> {
        ensure_private_runtime_dir(runtime_dir)?;
        let path = lock_path(runtime_dir);
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if meta.file_type().is_symlink() {
                return Err(IpcError::SymlinkRejected(path));
            }
        }
        let file = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&path)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;

        // SAFETY: valid file descriptor owned by `file`.
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::WouldBlock {
                return Err(IpcError::AlreadyRunning(runtime_dir.to_path_buf()));
            }
            return Err(IpcError::Io(err));
        }

        Ok(Self { _file: file, path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Bind a private `0600` Unix domain socket inside `runtime_dir`.
/// Call ONLY after holding `DaemonLock`.
pub fn bind_private_socket(runtime_dir: &Path) -> Result<UnixListener, IpcError> {
    ensure_private_runtime_dir(runtime_dir)?;
    let sock = socket_path(runtime_dir);
    if let Ok(meta) = fs::symlink_metadata(&sock) {
        if meta.file_type().is_symlink() {
            return Err(IpcError::SymlinkRejected(sock));
        }
        fs::remove_file(&sock)?;
    }

    // Temporarily tighten umask or chmod immediately after bind (dir is already 0700).
    let listener = UnixListener::bind(&sock)?;
    fs::set_permissions(&sock, fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Verify peer UID of an accepted `UnixStream` using `SO_PEERCRED` (Linux) or `getpeereid` (macOS/BSD).
pub fn verify_peer_uid(stream: &UnixStream) -> Result<u32, IpcError> {
    let expected = current_euid();
    let peer_uid = query_peer_uid(stream.as_raw_fd())?;
    if peer_uid != expected {
        return Err(IpcError::PeerUidMismatch {
            peer_uid,
            expected_uid: expected,
        });
    }
    Ok(peer_uid)
}

/// Verify socket file metadata before connecting as a client bridge.
pub fn validate_socket_for_connect(runtime_dir: &Path) -> Result<PathBuf, IpcError> {
    let uid = current_euid();
    verify_existing_private_dir(runtime_dir, uid)?;
    let sock = socket_path(runtime_dir);
    let meta = fs::symlink_metadata(&sock)?;
    if meta.file_type().is_symlink() {
        return Err(IpcError::SymlinkRejected(sock));
    }
    if meta.uid() != uid {
        return Err(IpcError::WrongOwner {
            path: sock,
            actual_uid: meta.uid(),
            expected_uid: uid,
        });
    }
    let mode = meta.mode() & 0o777;
    if mode & 0o077 != 0 {
        return Err(IpcError::InsecurePermissions { path: sock, mode });
    }
    Ok(sock)
}

#[cfg(target_os = "linux")]
fn query_peer_uid(fd: libc::c_int) -> Result<u32, IpcError> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: `cred` and `len` are properly sized and aligned for SO_PEERCRED.
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(IpcError::Io(io::Error::last_os_error()));
    }
    Ok(cred.uid)
}

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn query_peer_uid(fd: libc::c_int) -> Result<u32, IpcError> {
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    // SAFETY: valid pointers for getpeereid.
    let rc = unsafe { libc::getpeereid(fd, &mut euid, &mut egid) };
    if rc != 0 {
        return Err(IpcError::Io(io::Error::last_os_error()));
    }
    Ok(euid)
}
