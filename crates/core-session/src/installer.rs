//! Audited, explicit-consent user-space installer for `tinyssh-sessiond` (TDD §6).
//!
//! Security & non-invasion invariants:
//! - NEVER executes automatically on normal Direct SSH / tmux connect.
//! - Zero root / sudo, zero listening ports, zero edits to `~/.bashrc` / `~/.zshrc` / `~/.profile`.
//! - Uploads exclusively into `$HOME/.tinyssh/sessiond/versions/<ver>/<target>/` via SFTP,
//!   verifies remote SHA-256 against `DaemonManifest`, `chmod 0700`, and atomically swaps
//!   `$HOME/.tinyssh/sessiond/current` symlink (live tasks keep their old binary inode).

use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::ChannelHandle;
use session_api::{Error, ExecOpts, Result};
use sha2::{Digest, Sha256};

use crate::manifest::{verify_manifest_and_artifact, ManifestSignatureVerifier, TargetPlatform};

/// Structured result of probing a remote host for `tinyssh-sessiond` compatibility.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteDaemonProbe {
    pub target_os: String,
    pub target_arch: String,
    pub target_abi: String,
    pub remote_uid: Option<u32>,
    pub remote_home: String,
    pub supported: bool,
    pub installed: bool,
    pub installed_version: Option<String>,
    pub install_dir: String,
    pub detail: Option<String>,
}

/// Structured result of an explicit user-authorized `tinyssh-sessiond` installation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteDaemonInstallReport {
    pub version: String,
    pub target_triple: String,
    pub remote_binary_path: String,
    pub current_symlink_path: String,
    pub sha256: String,
    pub size_bytes: u64,
}

const PROBE_CMD: &str = concat!(
    "printf 'OS=%s\\nARCH=%s\\nUID=%s\\nHOME=%s\\n' ",
    "\"$(uname -s 2>/dev/null || echo unknown)\" ",
    "\"$(uname -m 2>/dev/null || echo unknown)\" ",
    "\"$(id -u 2>/dev/null || echo '')\" ",
    "\"$HOME\"; ",
    "if [ -x \"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\" ]; then ",
    "VER=\"$(\"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\" version 2>/dev/null | head -n 1)\"; ",
    "printf 'INSTALLED=1\\nVER=%s\\n' \"$VER\"; ",
    "else printf 'INSTALLED=0\\n'; fi"
);

/// Probe remote OS, architecture, `$HOME`, and whether `tinyssh-sessiond` is already installed.
pub async fn probe_remote_daemon(channel: &dyn ChannelHandle) -> Result<RemoteDaemonProbe> {
    let cancel = CancellationToken::new();
    let opts = ExecOpts {
        mode: session_api::ExecMode::Fresh,
        timeout: Some(Duration::from_secs(10)),
        output_cap: Some(8192),
        env: Default::default(),
    };
    let out = channel
        .exec_fresh(
            PROBE_CMD,
            &opts,
            Instant::now() + Duration::from_secs(10),
            &cancel,
        )
        .await?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    parse_probe_output(&stdout)
}

/// Parse key=value probe output into a normalized `RemoteDaemonProbe`.
pub fn parse_probe_output(stdout: &str) -> Result<RemoteDaemonProbe> {
    let mut raw_os = String::new();
    let mut raw_arch = String::new();
    let mut raw_uid = String::new();
    let mut home = String::new();
    let mut installed = false;
    let mut ver = None;

    for line in stdout.lines() {
        if let Some(v) = line.strip_prefix("OS=") {
            raw_os = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("ARCH=") {
            raw_arch = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("UID=") {
            raw_uid = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("HOME=") {
            home = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("INSTALLED=") {
            installed = v.trim() == "1";
        } else if let Some(v) = line.strip_prefix("VER=") {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                ver = Some(trimmed.to_string());
            }
        }
    }

    if home.is_empty() || !home.starts_with('/') {
        return Err(Error::InvalidInput(
            "无法识别远端 POSIX $HOME 路径（当前仅支持 Linux/macOS POSIX 主机）".into(),
        ));
    }

    let target_os = match raw_os.to_ascii_lowercase().as_str() {
        "linux" => "linux".to_string(),
        "darwin" => "darwin".to_string(),
        other => other.to_string(),
    };
    let target_arch = match raw_arch.to_ascii_lowercase().as_str() {
        "x86_64" | "amd64" => "x86_64".to_string(),
        "aarch64" | "arm64" => "aarch64".to_string(),
        other => other.to_string(),
    };
    let target_abi = if target_os == "linux" {
        "musl".to_string()
    } else {
        "native".to_string()
    };

    let supported = target_os == "linux" && matches!(target_arch.as_str(), "x86_64" | "aarch64");
    let detail = if supported {
        None
    } else {
        Some(format!(
            "当前首批官方二进制支持 linux/x86_64 与 linux/aarch64（检测到 {target_os}/{target_arch}）"
        ))
    };

    Ok(RemoteDaemonProbe {
        target_os,
        target_arch,
        target_abi,
        remote_uid: raw_uid.parse::<u32>().ok(),
        install_dir: format!("{}/.tinyssh/sessiond", home.trim_end_matches('/')),
        remote_home: home,
        supported,
        installed,
        installed_version: ver,
        detail,
    })
}

/// Shell single-quote escape safe for POSIX `/bin/sh`.
pub fn sh_quote(s: &str) -> String {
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

/// Install a verified local `tinyssh-sessiond` binary + raw canonical manifest onto the remote host
/// into `$HOME/.tinyssh/sessiond/versions/<ver>/<target>/tinyssh-sessiond` and atomically
/// update `$HOME/.tinyssh/sessiond/current`.
pub async fn install_verified_daemon(
    channel: &dyn ChannelHandle,
    probe: &RemoteDaemonProbe,
    local_binary_path: &Path,
    raw_manifest_bytes: &[u8],
    signature_bytes: &[u8],
    min_release_seq: u64,
    verifier: &dyn ManifestSignatureVerifier,
) -> Result<RemoteDaemonInstallReport> {
    let binary_bytes = std::fs::read(local_binary_path)
        .map_err(|e| Error::Io(format!("读取本地 tinyssh-sessiond 失败: {e}")))?;

    // 1. Verify raw manifest signature, target match, protocol major compatibility, SHA-256 & anti-rollback.
    let expected_target = TargetPlatform::new(
        probe.target_os.clone(),
        probe.target_arch.clone(),
        probe.target_abi.clone(),
    );
    let manifest = verify_manifest_and_artifact(
        raw_manifest_bytes,
        signature_bytes,
        verifier,
        &expected_target,
        min_release_seq,
        &binary_bytes,
    )
    .map_err(|e| Error::InvalidInput(format!("远端助手清单校验失败: {e}")))?;

    let local_sha = hex::encode(Sha256::digest(&binary_bytes));
    let target_triple = format!(
        "{}-{}-{}",
        manifest.target_os, manifest.target_arch, manifest.abi
    );
    let safe_ver: String = manifest
        .version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if safe_ver.is_empty() {
        return Err(Error::InvalidInput("manifest.version 格式非法".into()));
    }

    let base_dir = probe.install_dir.trim_end_matches('/');
    let version_dir = format!("{base_dir}/versions/{safe_ver}/{target_triple}");
    let tmp_name = format!(".tinyssh-sessiond.tmp.{}", uuid::Uuid::new_v4().simple());
    let remote_tmp = format!("{version_dir}/{tmp_name}");
    let remote_final = format!("{version_dir}/tinyssh-sessiond");
    let current_link = format!("{base_dir}/current");

    // 2. Create private 0700 directory tree (zero edits to ~/.bashrc or system dirs).
    let mkdir_cmd = format!(
        "umask 077 && mkdir -p {vdir} && chmod 700 {dot} {base} {vdir}",
        dot = sh_quote(&format!(
            "{}/.tinyssh",
            probe.remote_home.trim_end_matches('/')
        )),
        base = sh_quote(base_dir),
        vdir = sh_quote(&version_dir),
    );
    run_checked_exec(channel, &mkdir_cmd, "创建 ~/.tinyssh/sessiond 目录").await?;

    // 3. Upload binary via SFTP to exclusive temp path.
    let cancel = CancellationToken::new();
    let noop_progress = |_: u64, _: Option<u64>| {};
    channel
        .upload(local_binary_path, &remote_tmp, &cancel, &noop_progress)
        .await?;

    // 4. Verify remote SHA-256 BEFORE chmod +x and atomic publish.
    let verify_cmd = format!(
        "if command -v sha256sum >/dev/null 2>&1; then sha256sum {p}; elif command -v shasum >/dev/null 2>&1; then shasum -a 256 {p}; else echo NO_SHA256; fi",
        p = sh_quote(&remote_tmp)
    );
    let verify_out = run_checked_exec(channel, &verify_cmd, "校验远端 SHA-256").await?;
    let remote_hash = verify_out
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if remote_hash != local_sha {
        let _ = channel.remove_file(&remote_tmp).await;
        return Err(Error::Io(format!(
            "远端 SHA-256 校验不匹配（期望 {local_sha}，实际 {remote_hash}），已自动清理临时文件"
        )));
    }

    // 5. Atomic publish: chmod 0700 -> mv temp -> tinyssh-sessiond -> atomic current symlink swap.
    let publish_cmd = format!(
        "chmod 700 {tmp} && mv -f {tmp} {fin} && ln -sfn {vdir} {cur}",
        tmp = sh_quote(&remote_tmp),
        fin = sh_quote(&remote_final),
        vdir = sh_quote(&version_dir),
        cur = sh_quote(&current_link),
    );
    run_checked_exec(channel, &publish_cmd, "原子发布 tinyssh-sessiond").await?;

    Ok(RemoteDaemonInstallReport {
        version: manifest.version.clone(),
        target_triple,
        remote_binary_path: remote_final,
        current_symlink_path: current_link,
        sha256: local_sha,
        size_bytes: binary_bytes.len() as u64,
    })
}

async fn run_checked_exec(
    channel: &dyn ChannelHandle,
    cmd: &str,
    step_label: &str,
) -> Result<String> {
    let cancel = CancellationToken::new();
    let opts = ExecOpts {
        mode: session_api::ExecMode::Fresh,
        timeout: Some(Duration::from_secs(15)),
        output_cap: Some(16 * 1024),
        env: Default::default(),
    };
    let out = channel
        .exec_fresh(
            cmd,
            &opts,
            Instant::now() + Duration::from_secs(15),
            &cancel,
        )
        .await?;
    if out.exit_code != Some(0) {
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(Error::Io(format!(
            "{step_label} 失败（exit={:?}）: {}",
            out.exit_code,
            stderr.trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_parser_handles_supported_and_installed_linux_hosts() {
        let raw = "OS=Linux\nARCH=x86_64\nUID=1000\nHOME=/home/alice\nINSTALLED=1\nVER=tinyssh-sessiond 2.0.0\n";
        let p = parse_probe_output(raw).unwrap();
        assert_eq!(p.target_os, "linux");
        assert_eq!(p.target_arch, "x86_64");
        assert_eq!(p.target_abi, "musl");
        assert_eq!(p.remote_uid, Some(1000));
        assert!(p.supported);
        assert!(p.installed);
        assert_eq!(
            p.installed_version.as_deref(),
            Some("tinyssh-sessiond 2.0.0")
        );
        assert_eq!(p.install_dir, "/home/alice/.tinyssh/sessiond");

        let arm_uninstalled = "OS=Linux\nARCH=arm64\nUID=501\nHOME=/root\nINSTALLED=0\n";
        let p2 = parse_probe_output(arm_uninstalled).unwrap();
        assert_eq!(p2.target_arch, "aarch64");
        assert!(p2.supported);
        assert!(!p2.installed);

        let darwin = "OS=Darwin\nARCH=arm64\nUID=501\nHOME=/Users/bob\nINSTALLED=0\n";
        let p3 = parse_probe_output(darwin).unwrap();
        assert!(!p3.supported);
        assert!(p3.detail.is_some());
    }

    #[test]
    fn sh_quote_escapes_single_quotes_safely() {
        assert_eq!(
            sh_quote("/home/o'reilly/.tinyssh"),
            "'/home/o'\\''reilly/.tinyssh'"
        );
    }
}
