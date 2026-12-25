//! Audited, explicit-consent user-space installer for `tinyssh-sessiond` (TDD §6).
//!
//! Security & non-invasion invariants:
//! - NEVER executes automatically on normal Direct SSH / tmux connect.
//! - Zero root / sudo, zero listening ports, zero edits to `~/.bashrc` / `~/.zshrc` / `~/.profile`.
//! - Uploads exclusively into `$HOME/.tinyssh/sessiond/versions/<ver>/<target>/` via SFTP,
//!   verifies remote SHA-256 against `DaemonManifest`, `chmod 0700`, and atomically swaps
//!   `$HOME/.tinyssh/sessiond/current` symlink (live tasks keep their old binary inode).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::ChannelHandle;
use session_api::{Error, ExecOpts, Result};
use sha2::{Digest, Sha256};

use crate::manifest::{
    verify_manifest_and_artifact, Ed25519ManifestVerifier, ManifestSignatureVerifier,
    TargetPlatform, MAX_DAEMON_ARTIFACT_BYTES,
};

/// Official GitHub Release download base for `tinyssh-sessiond` binaries & signed manifests.
pub const OFFICIAL_RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/chenpu17/TinySSH/releases/download";

// 本地预览可在编译时指定已签名的兼容助手。正式构建始终跟随客户端版本。
// 下载、缓存、版本提示和清单核验必须使用同一目标，运行期不接受环境覆盖。
fn bundle_version() -> &'static str {
    if env!("CARGO_PKG_VERSION_PRE").starts_with("preview.") {
        if let Some(version) = option_env!("TINYSSH_SESSIOND_BUNDLE_VERSION") {
            if !version.is_empty()
                && version
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-'))
                && version.as_bytes()[0].is_ascii_digit()
            {
                return version;
            }
        }
    }
    env!("CARGO_PKG_VERSION")
}

/// Resolved and cryptographically verified local bundle ready for SFTP upload.
#[derive(Debug, Clone)]
pub struct DaemonBundleFiles {
    pub binary_path: PathBuf,
    pub manifest_bytes: Vec<u8>,
    pub signature_bytes: Vec<u8>,
    pub source: String,
    pub release_seq: u64,
}

/// Canonical release asset filename matching `.github/workflows/release.yml`.
pub fn daemon_artifact_name(version: &str, os: &str, arch: &str, abi: &str) -> String {
    format!("tinyssh-sessiond_{version}_{os}_{arch}_{abi}")
}

/// Acquire a verified `tinyssh-sessiond` bundle (binary + raw canonical manifest + 64B Ed25519 sig)
/// using strict TDD §6 verification BEFORE any remote SFTP upload happens:
/// 1. Explicit offline directory (`bundle_dir`), if provided by the user.
/// 2. Local cache `<data_dir>/sessiond-cache/v<ver>/` if already downloaded & valid.
/// 3. Official GitHub Release HTTPS download (only debug builds accept a test mirror).
pub async fn acquire_daemon_bundle(
    data_dir: &Path,
    probe: &RemoteDaemonProbe,
    bundle_dir: Option<&Path>,
    min_release_seq: u64,
    verifier: &dyn ManifestSignatureVerifier,
) -> Result<DaemonBundleFiles> {
    let version = bundle_version();
    let asset_name = daemon_artifact_name(
        version,
        &probe.target_os,
        &probe.target_arch,
        &probe.target_abi,
    );
    let expected_target = TargetPlatform::new(
        probe.target_os.clone(),
        probe.target_arch.clone(),
        probe.target_abi.clone(),
    );

    // 1. Explicit offline bundle directory (air-gapped / intranet hosts)
    if let Some(dir) = bundle_dir {
        return load_and_verify_bundle_from_dir(
            dir,
            &asset_name,
            &expected_target,
            min_release_seq,
            verifier,
            "offline-dir",
        );
    }

    // 2. Local verified cache reuse
    let cache_dir = data_dir.join("sessiond-cache").join(format!("v{version}"));
    if let Ok(cached) = load_and_verify_bundle_from_dir(
        &cache_dir,
        &asset_name,
        &expected_target,
        min_release_seq,
        verifier,
        "local-cache",
    ) {
        return Ok(cached);
    }

    // Release 仅从固定 HTTPS 源下载。调试构建保留本地镜像测试能力。
    let base_url = format!("{OFFICIAL_RELEASE_DOWNLOAD_BASE}/v{version}");
    #[cfg(debug_assertions)]
    let base_url = std::env::var("TINYSSH_SESSIOND_BASE_URL")
        .ok()
        .map(|s| s.trim().trim_end_matches('/').to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or(base_url);

    let manifest_url = format!("{base_url}/{asset_name}.manifest.json");
    let sig_url = format!("{base_url}/{asset_name}.manifest.json.sig");
    let bin_url = format!("{base_url}/{asset_name}");

    // 依次尝试：系统代理(HTTP/2) → 系统代理(HTTP/1.1) → 直连/TUN(HTTP/1.1)。
    // 命中可用策略后后续文件优先复用同一客户端，单个文件若再遇网络/代理异常则自动切换下一策略。
    let (mut active_transport, mut client, manifest_bytes) =
        download_with_fallback(version, None, &manifest_url, 64 * 1024, "manifest").await?;
    let sig_bytes = match download_capped(&client, &sig_url, 1024, "signature").await {
        Ok(b) => b,
        Err(Error::Io(_)) => {
            let (next_t, next_c, b) = download_with_fallback(
                version,
                Some(active_transport),
                &sig_url,
                1024,
                "signature",
            )
            .await?;
            active_transport = next_t;
            client = next_c;
            b
        }
        Err(e) => return Err(e),
    };
    let bin_bytes =
        match download_capped(&client, &bin_url, MAX_DAEMON_ARTIFACT_BYTES, "binary").await {
            Ok(b) => b,
            Err(Error::Io(_)) => {
                let (_, _, b) = download_with_fallback(
                    version,
                    Some(active_transport),
                    &bin_url,
                    MAX_DAEMON_ARTIFACT_BYTES,
                    "binary",
                )
                .await?;
                b
            }
            Err(e) => return Err(e),
        };

    let manifest = verify_manifest_and_artifact(
        &manifest_bytes,
        &sig_bytes,
        verifier,
        &expected_target,
        min_release_seq,
        &bin_bytes,
    )
    .map_err(|e| Error::InvalidInput(format!("下载的远端助手包验签失败: {e}")))?;

    std::fs::create_dir_all(&cache_dir)
        .map_err(|e| Error::Io(format!("创建助手缓存目录失败: {e}")))?;
    let bin_path = cache_dir.join(&asset_name);
    let manifest_path = cache_dir.join(format!("{asset_name}.manifest.json"));
    let sig_path = cache_dir.join(format!("{asset_name}.manifest.json.sig"));
    write_atomic(&bin_path, &bin_bytes)?;
    write_atomic(&manifest_path, &manifest_bytes)?;
    write_atomic(&sig_path, &sig_bytes)?;

    Ok(DaemonBundleFiles {
        binary_path: bin_path,
        manifest_bytes,
        signature_bytes: sig_bytes,
        source: format!("release:{base_url}"),
        release_seq: manifest.release_seq,
    })
}

fn load_and_verify_bundle_from_dir(
    dir: &Path,
    asset_name: &str,
    expected_target: &TargetPlatform,
    min_release_seq: u64,
    verifier: &dyn ManifestSignatureVerifier,
    source_tag: &str,
) -> Result<DaemonBundleFiles> {
    let candidates = [asset_name, "tinyssh-sessiond"];
    let mut found = None;
    for stem in candidates {
        let bin = dir.join(stem);
        let manifest = dir.join(format!("{stem}.manifest.json"));
        let sig = dir.join(format!("{stem}.manifest.json.sig"));
        if bin.is_file() && manifest.is_file() && sig.is_file() {
            found = Some((bin, manifest, sig));
            break;
        }
    }
    let Some((bin_path, manifest_path, sig_path)) = found else {
        return Err(Error::InvalidInput(format!(
            "目录 {} 中未找到完整的 {asset_name}（需含二进制、.manifest.json 与 .manifest.json.sig）",
            dir.display()
        )));
    };
    let bin_bytes =
        std::fs::read(&bin_path).map_err(|e| Error::Io(format!("读取本地助手二进制失败: {e}")))?;
    let manifest_bytes = std::fs::read(&manifest_path)
        .map_err(|e| Error::Io(format!("读取本地助手清单失败: {e}")))?;
    let sig_bytes =
        std::fs::read(&sig_path).map_err(|e| Error::Io(format!("读取本地助手签名失败: {e}")))?;

    let manifest = verify_manifest_and_artifact(
        &manifest_bytes,
        &sig_bytes,
        verifier,
        expected_target,
        min_release_seq,
        &bin_bytes,
    )
    .map_err(|e| Error::InvalidInput(format!("远端助手包验签失败: {e}")))?;

    Ok(DaemonBundleFiles {
        binary_path: bin_path,
        manifest_bytes,
        signature_bytes: sig_bytes,
        source: format!("{source_tag}:{}", dir.display()),
        release_seq: manifest.release_seq,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DownloadTransport {
    SystemProxyAuto,
    SystemProxyHttp1,
    DirectHttp1,
}

impl DownloadTransport {
    fn label(self) -> &'static str {
        match self {
            Self::SystemProxyAuto => "系统代理",
            Self::SystemProxyHttp1 => "系统代理/HTTP1",
            Self::DirectHttp1 => "直连/HTTP1",
        }
    }

    fn build_client(self, version: &str) -> Result<reqwest::Client> {
        let mut builder = reqwest::Client::builder()
            .https_only(!cfg!(debug_assertions))
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(30))
            .user_agent(format!("TinySSH/{version}"));
        match self {
            Self::SystemProxyAuto => {}
            Self::SystemProxyHttp1 => {
                builder = builder.http1_only();
            }
            Self::DirectHttp1 => {
                builder = builder.no_proxy().http1_only();
            }
        }
        builder.build().map_err(|e| {
            Error::Io(format!(
                "初始化下载客户端失败: {}",
                format_reqwest_error(&e)
            ))
        })
    }
}

async fn download_with_fallback(
    version: &str,
    skip_transport: Option<DownloadTransport>,
    url: &str,
    max_bytes: u64,
    label: &str,
) -> Result<(DownloadTransport, reqwest::Client, Vec<u8>)> {
    let strategies = [
        DownloadTransport::SystemProxyAuto,
        DownloadTransport::SystemProxyHttp1,
        DownloadTransport::DirectHttp1,
    ];
    let mut errors = Vec::new();
    for transport in strategies {
        if skip_transport == Some(transport) {
            continue;
        }
        let client = transport.build_client(version)?;
        match download_capped_once(&client, url, max_bytes, label).await {
            Ok(bytes) => return Ok((transport, client, bytes)),
            Err(Error::Io(msg)) => {
                errors.push(format!("[{}] {}", transport.label(), msg));
            }
            Err(err) => return Err(err),
        }
    }
    Err(Error::Io(errors.join("；")))
}

async fn download_capped(
    client: &reqwest::Client,
    url: &str,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>> {
    let mut last_err = None;
    for attempt in 0..2 {
        match download_capped_once(client, url, max_bytes, label).await {
            Ok(bytes) => return Ok(bytes),
            Err(err @ Error::Io(_)) if attempt == 0 => {
                last_err = Some(err);
                tokio::time::sleep(Duration::from_millis(800)).await;
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| Error::Io(format!("下载远端助手 {label} 失败（{url}）"))))
}

fn format_reqwest_error(e: &reqwest::Error) -> String {
    use std::error::Error as _;
    let mut parts = vec![e.to_string()];
    let mut cur = e.source();
    while let Some(src) = cur {
        let s = src.to_string();
        if !s.is_empty() && parts.last().map(|p| p.as_str()) != Some(s.as_str()) {
            parts.push(s);
        }
        cur = src.source();
    }
    parts.join(": ")
}

async fn download_capped_once(
    client: &reqwest::Client,
    url: &str,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>> {
    let mut resp = client.get(url).send().await.map_err(|e| {
        Error::Io(format!(
            "下载远端助手 {label} 失败（{url}）: {}",
            format_reqwest_error(&e)
        ))
    })?;
    if !resp.status().is_success() {
        let code = resp.status().as_u16();
        let msg = format!("下载远端助手 {label} 返回 HTTP {code}（{url}）");
        // 4xx 属于客户端/路径错误，无需重试；5xx 允许上层重试一次。
        return if (400..500).contains(&code) {
            Err(Error::InvalidInput(msg))
        } else {
            Err(Error::Io(msg))
        };
    }
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err(Error::InvalidInput(format!(
                "远端助手 {label} 体积 {len} B 超过安全上限 {max_bytes} B"
            )));
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        Error::Io(format!(
            "读取远端助手 {label} 响应失败: {}",
            format_reqwest_error(&e)
        ))
    })? {
        if bytes.len().saturating_add(chunk.len()) as u64 > max_bytes {
            return Err(Error::InvalidInput(format!(
                "远端助手 {label} 超过安全上限 {max_bytes} B"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("tmp.{}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, data).map_err(|e| Error::Io(format!("写入缓存文件失败: {e}")))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        Error::Io(format!("原子提交缓存文件失败: {e}"))
    })
}

/// Build the default release verifier and return a clear actionable error when no
/// trusted public keys are configured in the build or environment.
pub fn default_verified_key_root() -> Result<Ed25519ManifestVerifier> {
    let verifier = Ed25519ManifestVerifier::default_release_verifier();
    if verifier.key_count() == 0 {
        return Err(Error::InvalidInput(
            "当前构建未内置发布签名公钥（TINYSSH_SESSIOND_PUBKEY_HEX）；\
             为守住供应链安全红线，已拒绝安装未验签的远端助手"
                .into(),
        ));
    }
    Ok(verifier)
}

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
    pub target_version: String,
    pub version_state: VersionState,
    pub install_dir: String,
    pub detail: Option<String>,
}

/// 比较的是 current 指向的磁盘文件，运行中的守护进程可能仍使用旧版本。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VersionState {
    Unknown,
    Current,
    Older,
    Newer,
    Incompatible,
}

fn version_state(line: Option<&str>, target: &str) -> VersionState {
    let Some(line) = line.and_then(|s| s.strip_prefix("tinyssh-sessiond ")) else {
        return VersionState::Unknown;
    };
    let mut fields = line.split_whitespace();
    let (Some(version), Some(protocol)) = (fields.next(), fields.next()) else {
        return VersionState::Unknown;
    };
    let (Ok(installed), Ok(target)) = (
        semver::Version::parse(version),
        semver::Version::parse(target),
    ) else {
        return VersionState::Unknown;
    };
    let Some(major) = protocol
        .strip_prefix("protocol=")
        .and_then(|s| s.parse::<u16>().ok())
    else {
        return VersionState::Unknown;
    };
    if major != remote_protocol::PROTOCOL_MAJOR {
        return VersionState::Incompatible;
    }
    match installed.cmp_precedence(&target) {
        std::cmp::Ordering::Equal => VersionState::Current,
        std::cmp::Ordering::Less => VersionState::Older,
        std::cmp::Ordering::Greater => VersionState::Newer,
    }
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

// 首次提示只检查平台与可执行文件是否存在，不运行远端助手。
const PLATFORM_CMD: &str = concat!(
    "printf 'OS=%s\nARCH=%s\nUID=%s\nHOME=%s\n' ",
    "\"$(uname -s)\" \"$(uname -m)\" \"$(id -u)\" \"$HOME\"; ",
    "if [ -x \"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\" ]; then echo INSTALLED=1; fi"
);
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

/// Single Linux daemon sample. Excludes bridge processes and all PTY children.
#[derive(Debug, Serialize)]
pub struct DaemonUsage {
    pub cpu_percent: f64,
    pub rss_kib: u64,
}

/// Structured result of an explicit or idle-safe `tinyssh-sessiond` restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonRestartReport {
    /// Whether the old daemon process was stopped (or not running) and the disk version is now active.
    pub restarted: bool,
    /// Active running sessions observed on the remote daemon (non-zero blocks a non-forced restart).
    pub active_sessions: usize,
    /// Running daemon version observed after the operation, when reported by the daemon.
    pub running_version: Option<String>,
}

fn parse_daemon_restart(stdout: &str) -> Result<bool> {
    if let Some(rest) = stdout
        .lines()
        .find_map(|s| s.strip_prefix("TINYSSH_RESTART_OK "))
    {
        let token = rest.trim();
        if token == "none" {
            return Ok(false);
        }
        if !token.is_empty() && token.bytes().all(|b| b.is_ascii_digit()) {
            return Ok(true);
        }
    }
    if let Some(pid) = stdout
        .lines()
        .find_map(|s| s.strip_prefix("TINYSSH_RESTART_TIMEOUT "))
    {
        return Err(Error::Io(format!(
            "等待旧版远端助手（PID {}）退出超时，请稍后重试",
            pid.trim()
        )));
    }
    Err(Error::Io("停止旧版远端助手失败（未返回确认结果）".into()))
}

/// Stop the running `tinyssh-sessiond` daemon holding this user's `daemon.lock`.
/// Returns `Ok(true)` if a running daemon was stopped, `Ok(false)` if none was running.
pub async fn stop_running_daemon(channel: &dyn ChannelHandle) -> Result<bool> {
    let timeout = Duration::from_secs(10);
    let opts = ExecOpts {
        mode: session_api::ExecMode::Fresh,
        timeout: Some(timeout),
        output_cap: Some(2048),
        env: Default::default(),
    };
    let cmd = format!("sh -c {}", sh_quote(include_str!("daemon_restart.sh")));
    let out = channel
        .exec_fresh(
            &cmd,
            &opts,
            Instant::now() + timeout,
            &CancellationToken::new(),
        )
        .await?;
    if !out.completed {
        return Err(Error::Io("停止旧版远端助手超时，请稍后重试".into()));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let parsed = parse_daemon_restart(&stdout);
    match parsed {
        Ok(stopped) => {
            if out.exit_code != Some(0) {
                return Err(Error::Io(format!(
                    "停止旧版远端助手异常退出（exit={:?}）",
                    out.exit_code
                )));
            }
            Ok(stopped)
        }
        Err(err) => {
            if stdout.contains("TINYSSH_RESTART_TIMEOUT ") || out.exit_code == Some(0) {
                Err(err)
            } else {
                Err(Error::Io(format!(
                    "停止旧版远端助手失败（exit={:?}）",
                    out.exit_code
                )))
            }
        }
    }
}

fn parse_daemon_usage(stdout: &str) -> Option<DaemonUsage> {
    let line = stdout
        .lines()
        .find_map(|s| s.strip_prefix("TINYSSH_USAGE "))?;
    let mut fields = line.split_ascii_whitespace();
    let hz = fields.next()?.parse::<u32>().ok()?;
    let start = fields.next()?.parse::<u64>().ok()?;
    let t0 = fields.next()?.parse::<f64>().ok()?;
    let ticks0 = fields.next()?.parse::<u64>().ok()?;
    let end = fields.next()?.parse::<u64>().ok()?;
    let t1 = fields.next()?.parse::<f64>().ok()?;
    let ticks1 = fields.next()?.parse::<u64>().ok()?;
    let rss_kib = fields.next()?.parse::<u64>().ok()?;
    let dt = t1 - t0;
    if fields.next().is_some()
        || hz == 0
        || start != end
        || !(0.25..=5.0).contains(&dt)
        || rss_kib == 0
    {
        return None;
    }
    let cpu_percent = 100.0 * ticks1.checked_sub(ticks0)? as f64 / (f64::from(hz) * dt);
    Some(DaemonUsage {
        cpu_percent,
        rss_kib,
    })
}

pub async fn daemon_usage(channel: &dyn ChannelHandle) -> Result<Option<DaemonUsage>> {
    let timeout = Duration::from_secs(5);
    let opts = ExecOpts {
        mode: session_api::ExecMode::Fresh,
        timeout: Some(timeout),
        output_cap: Some(2048),
        env: Default::default(),
    };
    let cmd = format!("sh -c {}", sh_quote(include_str!("daemon_usage.sh")));
    let out = channel
        .exec_fresh(
            &cmd,
            &opts,
            Instant::now() + timeout,
            &CancellationToken::new(),
        )
        .await?;
    Ok(parse_daemon_usage(&String::from_utf8_lossy(&out.stdout)))
}

/// Probe remote OS, architecture, `$HOME`, and whether `tinyssh-sessiond` is already installed.
pub async fn probe_remote_daemon(channel: &dyn ChannelHandle) -> Result<RemoteDaemonProbe> {
    probe_daemon_environment(channel, false).await
}

pub(crate) async fn probe_daemon_environment(
    channel: &dyn ChannelHandle,
    platform_only: bool,
) -> Result<RemoteDaemonProbe> {
    let cancel = CancellationToken::new();
    let opts = ExecOpts {
        mode: session_api::ExecMode::Fresh,
        timeout: Some(Duration::from_secs(10)),
        output_cap: Some(8192),
        env: Default::default(),
    };
    let out = channel
        .exec_fresh(
            if platform_only {
                PLATFORM_CMD
            } else {
                PROBE_CMD
            },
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
        version_state: version_state(ver.as_deref(), bundle_version()),
        installed_version: ver,
        target_version: bundle_version().to_owned(),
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

    if manifest.version != bundle_version() {
        return Err(Error::InvalidInput(
            "助手清单版本与客户端目标版本不一致".into(),
        ));
    }
    if probe.installed && probe.version_state != VersionState::Older {
        return Err(Error::InvalidInput(
            "未确认远端为兼容的旧版本，已取消覆盖，请重新打开持久会话".into(),
        ));
    }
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

    // 3. 只处理本次生成的随机路径。上传、校验、发布任一步失败都尝试清理。
    let staged_link = format!("{base_dir}/{tmp_name}.link");
    let publish = async {
        let cancel = CancellationToken::new();
        channel
            .upload(local_binary_path, &remote_tmp, &cancel, &|_, _| {})
            .await?;
        let tmp = sh_quote(&remote_tmp);
        let verify_cmd = format!(
            "if command -v sha256sum >/dev/null 2>&1; then sha256sum < {tmp}; else shasum -a 256 < {tmp}; fi"
        );
        let verify_out = run_checked_exec(channel, &verify_cmd, "校验远端 SHA-256").await?;
        if !verify_out.split_whitespace().next().is_some_and(|sha| sha.eq_ignore_ascii_case(&local_sha)) {
            return Err(Error::Io("远端 SHA-256 校验不匹配，已取消安装".into()));
        }

        // 只有通过签名和两端摘要校验的文件才能试运行。即使签名包打错版本，
        // 或目标文件系统 noexec，也不能替换正在使用的 current。
        let check = format!("chmod 700 {tmp} && {tmp} version");
        let version = run_checked_exec(channel, &check, "检查新助手能否启动").await?;
        let line = version.trim();
        if version_state(Some(line), &manifest.version) != VersionState::Current
            || line.split_whitespace().nth(1) != Some(manifest.version.as_str())
        {
            return Err(Error::InvalidInput("助手实际版本或协议与清单不符，已取消安装".into()));
        }

        // ln -sfn 没有跨平台原子替换保证。先在同一目录准备链接，最后一步 rename。
        let publish_cmd = format!(
            "ln -s {vdir} {next} && mv -Tf {tmp} {fin} && mv -Tf {next} {cur}",
            fin = sh_quote(&remote_final),
            vdir = sh_quote(&version_dir),
            next = sh_quote(&staged_link),
            cur = sh_quote(&current_link),
        );
        run_checked_exec(channel, &publish_cmd, "原子发布 tinyssh-sessiond").await?;
        Ok::<_, Error>(())
    }.await;
    if let Err(error) = publish {
        let cleanup = format!("rm -f {} {}", sh_quote(&remote_tmp), sh_quote(&staged_link));
        if run_checked_exec(channel, &cleanup, "清理助手暂存文件")
            .await
            .is_err()
        {
            return Err(Error::Io(format!(
                "{error}，清理未确认，请检查 {remote_tmp} 和 {staged_link}"
            )));
        }
        return Err(error);
    }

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
    fn parse_daemon_restart_handles_stopped_none_timeout_and_invalid() {
        assert!(parse_daemon_restart("TINYSSH_RESTART_OK 12345\n").unwrap());
        assert!(!parse_daemon_restart("TINYSSH_RESTART_OK none\n").unwrap());
        let timeout = parse_daemon_restart("TINYSSH_RESTART_TIMEOUT 42\n").unwrap_err();
        assert!(timeout.to_string().contains("42"));
        assert!(parse_daemon_restart("TINYSSH_RESTART_OK badpid\n").is_err());
        assert!(parse_daemon_restart("").is_err());
    }

    #[tokio::test]
    async fn stop_running_daemon_reports_timeout_and_exit_code_failures() {
        use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};
        use session_api::DirEntryS;
        use tokio::sync::broadcast;

        struct StubExecChannel {
            outcome: FreshOutcome,
            tx: broadcast::Sender<Vec<u8>>,
        }

        #[async_trait::async_trait]
        impl ChannelHandle for StubExecChannel {
            async fn write(&self, _data: &[u8]) -> Result<()> {
                Ok(())
            }
            async fn resize(&self, _cols: u16, _rows: u16) -> Result<()> {
                Ok(())
            }
            async fn exec_fresh(
                &self,
                _command: &str,
                _opts: &ExecOpts,
                _deadline: Instant,
                _cancel: &CancellationToken,
            ) -> Result<FreshOutcome> {
                Ok(self.outcome.clone())
            }
            async fn signal(&self, _sig: TransportSignal) -> Result<()> {
                Ok(())
            }
            async fn force_close(&self) -> Result<()> {
                Ok(())
            }
            fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
                self.tx.subscribe()
            }
            async fn is_alive(&self) -> bool {
                true
            }
            async fn reconnect(&self) -> Result<()> {
                Ok(())
            }
            async fn close(&self) -> Result<()> {
                Ok(())
            }
            async fn upload(
                &self,
                _local: &Path,
                _remote: &str,
                _cancel: &CancellationToken,
                _on_progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
            ) -> Result<u64> {
                Ok(0)
            }
            async fn download(
                &self,
                _remote: &str,
                _local: &Path,
                _cancel: &CancellationToken,
                _on_progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
            ) -> Result<u64> {
                Ok(0)
            }
            async fn list_dir(&self, _path: &str) -> Result<Vec<DirEntryS>> {
                Ok(vec![])
            }
            async fn remove_file(&self, _remote: &str) -> Result<()> {
                Ok(())
            }
        }

        let make = |completed, exit_code, stdout: &str| {
            let (tx, _) = broadcast::channel(4);
            StubExecChannel {
                outcome: FreshOutcome {
                    exit_code,
                    stdout: stdout.as_bytes().to_vec(),
                    stderr: Vec::new(),
                    truncated: false,
                    completed,
                },
                tx,
            }
        };

        assert!(
            stop_running_daemon(&make(true, Some(0), "TINYSSH_RESTART_OK 99\n"))
                .await
                .unwrap()
        );
        assert!(
            !stop_running_daemon(&make(true, Some(0), "TINYSSH_RESTART_OK none\n"))
                .await
                .unwrap()
        );
        let incomplete = stop_running_daemon(&make(false, None, ""))
            .await
            .unwrap_err()
            .to_string();
        assert!(incomplete.contains("超时"));
        let nonzero = stop_running_daemon(&make(true, Some(1), ""))
            .await
            .unwrap_err()
            .to_string();
        assert!(nonzero.contains("exit=Some(1)"));
        let marker_nonzero = stop_running_daemon(&make(true, Some(1), "TINYSSH_RESTART_OK 99\n"))
            .await
            .unwrap_err()
            .to_string();
        assert!(marker_nonzero.contains("exit=Some(1)"));
    }

    #[test]
    fn usage_is_per_core_and_rejects_invalid_or_restarted_samples() {
        let sample =
            parse_daemon_usage("banner\nTINYSSH_USAGE 100 1 10.0 300 1 10.5 360 2048").unwrap();
        assert_eq!(sample.cpu_percent, 120.);
        assert_eq!(sample.rss_kib, 2048);
        for bad in [
            "",
            "100 1 10 1 2 10.5 2 1",
            "0 1 10 1 1 11 2 1",
            "100 1 NaN 1 1 11 2 1",
            "100 1 10 3 1 11 2 1",
            "100 1 10 3 1 10 4 1",
        ] {
            assert!(parse_daemon_usage(&format!("TINYSSH_USAGE {bad}")).is_none());
        }
    }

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
    fn compare_deployed_helper_before_update() {
        let compare = |line| version_state(Some(line), "2.0.0-beta.10");
        assert_eq!(
            compare("tinyssh-sessiond 2.0.0-beta.9 protocol=2 range=2..=2"),
            VersionState::Older
        );
        assert_eq!(
            compare("tinyssh-sessiond 2.0.0-beta.10 protocol=2"),
            VersionState::Current
        );
        assert_eq!(
            compare("tinyssh-sessiond 2.0.0 protocol=2"),
            VersionState::Newer
        );
        assert_eq!(
            compare("tinyssh-sessiond 1.0.0 protocol=1"),
            VersionState::Incompatible
        );
        assert_eq!(compare("tinyssh-sessiond 1.0.0"), VersionState::Unknown);
        assert_eq!(compare("unexpected"), VersionState::Unknown);
    }

    #[test]
    fn sh_quote_escapes_single_quotes_safely() {
        assert_eq!(
            sh_quote("/home/o'reilly/.tinyssh"),
            "'/home/o'\\''reilly/.tinyssh'"
        );
    }

    #[tokio::test]
    async fn offline_bundle_ed25519_verify_and_sftp_install_end_to_end() {
        use ed25519_dalek::{Signer, SigningKey};
        use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};
        use session_api::DirEntryS;
        use std::sync::{Arc, Mutex};
        use tokio::sync::broadcast;

        struct MockSftpChannel {
            uploaded: Arc<Mutex<Vec<(String, Vec<u8>)>>>,
            commands: Arc<Mutex<Vec<String>>>,
            sha_to_report: Arc<Mutex<Option<String>>>,
            tx: broadcast::Sender<Vec<u8>>,
        }

        #[async_trait::async_trait]
        impl ChannelHandle for MockSftpChannel {
            async fn write(&self, _data: &[u8]) -> Result<()> {
                Ok(())
            }
            async fn resize(&self, _cols: u16, _rows: u16) -> Result<()> {
                Ok(())
            }
            async fn exec_fresh(
                &self,
                command: &str,
                _opts: &ExecOpts,
                _deadline: Instant,
                _cancel: &CancellationToken,
            ) -> Result<FreshOutcome> {
                self.commands.lock().unwrap().push(command.to_string());
                let stdout = if command.contains("sha256sum") {
                    let h = self
                        .sha_to_report
                        .lock()
                        .unwrap()
                        .clone()
                        .unwrap_or_default();
                    format!("{h}  /tmp/file\n").into_bytes()
                } else if command.ends_with(" version") {
                    format!(
                        "tinyssh-sessiond {} protocol=2 range=2..=2",
                        bundle_version()
                    )
                    .into_bytes()
                } else {
                    Vec::new()
                };
                Ok(FreshOutcome {
                    exit_code: Some(0),
                    stdout,
                    stderr: Vec::new(),
                    truncated: false,
                    completed: true,
                })
            }
            async fn signal(&self, _sig: TransportSignal) -> Result<()> {
                Ok(())
            }
            async fn force_close(&self) -> Result<()> {
                Ok(())
            }
            fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
                self.tx.subscribe()
            }
            async fn is_alive(&self) -> bool {
                true
            }
            async fn reconnect(&self) -> Result<()> {
                Ok(())
            }
            async fn close(&self) -> Result<()> {
                Ok(())
            }
            async fn upload(
                &self,
                local: &Path,
                remote: &str,
                _cancel: &CancellationToken,
                _on_progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
            ) -> Result<u64> {
                let bytes = std::fs::read(local).unwrap();
                let len = bytes.len() as u64;
                let sha = hex::encode(Sha256::digest(&bytes));
                *self.sha_to_report.lock().unwrap() = Some(sha);
                self.uploaded
                    .lock()
                    .unwrap()
                    .push((remote.to_string(), bytes));
                Ok(len)
            }
            async fn download(
                &self,
                _remote: &str,
                _local: &Path,
                _cancel: &CancellationToken,
                _on_progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
            ) -> Result<u64> {
                Ok(0)
            }
            async fn list_dir(&self, _path: &str) -> Result<Vec<DirEntryS>> {
                Ok(vec![])
            }
            async fn remove_file(&self, _remote: &str) -> Result<()> {
                Ok(())
            }
        }

        let tmp = tempfile::tempdir().unwrap();
        let data_dir = tmp.path().join("data");
        let offline_dir = tmp.path().join("offline");
        std::fs::create_dir_all(&offline_dir).unwrap();

        let ver = bundle_version();
        let asset = daemon_artifact_name(ver, "linux", "x86_64", "musl");
        let bin_bytes = b"ELF-verified-tinyssh-sessiond-v2.0.0";
        let sha256 = hex::encode(Sha256::digest(bin_bytes));

        let sk = SigningKey::from_bytes(&[0x42u8; 32]);
        let pk_hex = hex::encode(sk.verifying_key().to_bytes());
        let verifier =
            Ed25519ManifestVerifier::from_hex_keys(&[("tinyssh-2026-prod", &pk_hex)]).unwrap();

        let manifest = session_api::DaemonManifest {
            schema_version: 1,
            version: ver.into(),
            release_seq: 7,
            target_os: "linux".into(),
            target_arch: "x86_64".into(),
            abi: "musl".into(),
            size_bytes: bin_bytes.len() as u64,
            sha256: sha256.clone(),
            min_protocol_major: 2,
            max_protocol_major: 2,
            build_commit: "09e6af5".into(),
            key_id: "tinyssh-2026-prod".into(),
        };
        let raw_manifest = serde_json::to_vec_pretty(&manifest).unwrap();
        let sig = sk.sign(&raw_manifest).to_bytes();

        std::fs::write(offline_dir.join(&asset), bin_bytes).unwrap();
        std::fs::write(
            offline_dir.join(format!("{asset}.manifest.json")),
            &raw_manifest,
        )
        .unwrap();
        std::fs::write(offline_dir.join(format!("{asset}.manifest.json.sig")), sig).unwrap();

        let probe =
            parse_probe_output("OS=Linux\nARCH=x86_64\nUID=1000\nHOME=/home/dev\nINSTALLED=0\n")
                .unwrap();

        // 1. Offline bundle acquisition + verification succeeds
        let bundle = acquire_daemon_bundle(&data_dir, &probe, Some(&offline_dir), 7, &verifier)
            .await
            .expect("valid signed offline bundle must pass");
        assert_eq!(bundle.release_seq, 7);

        // 2. Downgrade (min_release_seq = 8 > 7) is rejected before any upload
        assert!(
            acquire_daemon_bundle(&data_dir, &probe, Some(&offline_dir), 8, &verifier)
                .await
                .is_err()
        );

        // 3. Verified SFTP upload + remote SHA-256 check + atomic symlink publish succeeds
        let (tx, _) = broadcast::channel(8);
        let ch = MockSftpChannel {
            uploaded: Arc::new(Mutex::new(Vec::new())),
            commands: Arc::new(Mutex::new(Vec::new())),
            sha_to_report: Arc::new(Mutex::new(None)),
            tx,
        };
        let report = install_verified_daemon(
            &ch,
            &probe,
            &bundle.binary_path,
            &bundle.manifest_bytes,
            &bundle.signature_bytes,
            7,
            &verifier,
        )
        .await
        .expect("verified SFTP install must succeed");

        assert_eq!(report.version, ver);
        assert_eq!(report.sha256, sha256);
        assert_eq!(report.size_bytes, bin_bytes.len() as u64);
        assert_eq!(
            report.current_symlink_path,
            "/home/dev/.tinyssh/sessiond/current"
        );
        assert_eq!(ch.uploaded.lock().unwrap().len(), 1);
        let cmds = ch.commands.lock().unwrap();
        assert!(cmds.iter().any(|c| c.contains("umask 077 && mkdir -p")));
        assert!(cmds.iter().any(|c| c.contains("sha256sum")));
        assert!(cmds
            .iter()
            .any(|c| c.contains("ln -s ") && c.matches("mv -Tf").count() == 2));
    }

    #[tokio::test]
    async fn download_fallback_recovers_from_dead_proxy_and_formats_root_cause() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = sock.read(&mut req).await;
            let body = b"hello-manifest";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.write_all(body).await;
        });

        let prev_http = std::env::var_os("HTTP_PROXY");
        let prev_http_lower = std::env::var_os("http_proxy");
        let prev_no = std::env::var_os("NO_PROXY");
        let prev_no_lower = std::env::var_os("no_proxy");
        // 指向不可达代理端口，验证自动回退到 DirectHttp1 成功拉取
        std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");
        std::env::set_var("http_proxy", "http://127.0.0.1:1");
        std::env::remove_var("NO_PROXY");
        std::env::remove_var("no_proxy");

        let url = format!("http://{addr}/manifest.json");
        let res = download_with_fallback("2.1.2", None, &url, 1024, "manifest").await;

        for (k, v) in [
            ("HTTP_PROXY", prev_http),
            ("http_proxy", prev_http_lower),
            ("NO_PROXY", prev_no),
            ("no_proxy", prev_no_lower),
        ] {
            match v {
                Some(val) => std::env::set_var(k, val),
                None => std::env::remove_var(k),
            }
        }
        server.await.unwrap();

        let (transport, _client, bytes) = res.expect("应自动绕过坏代理通过直连拉取成功");
        assert!(transport == DownloadTransport::DirectHttp1);
        assert_eq!(bytes, b"hello-manifest");

        // 不可达直连端口时，错误链必须包含底层原因而非仅 "error sending request for url"
        let err = download_with_fallback("2.1.2", None, "http://127.0.0.1:1/x", 1024, "manifest")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("[直连/HTTP1]") && err.len() > 80,
            "错误应保留完整策略与底层原因链: {err}"
        );
    }
}
