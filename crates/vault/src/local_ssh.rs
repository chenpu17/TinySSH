//! 本机 OpenSSH 免密登录配置管理（桌面端）：
//! - 复用本机默认密钥 `~/.ssh/id_ed25519`（缺失时自动以 `0600` 权限生成）；
//! - 将 TinySSH 托管的免密主机写入独立文件 `~/.ssh/tinyssh_config`；
//! - 在 `~/.ssh/config` 顶部以标记注释非破坏式注入 `Include tinyssh_config`，
//!   全部撤销时完整移除托管文件与 Include 行，不改动用户原有配置。

use russh::keys::ssh_key::{Algorithm, HashAlg, LineEnding, PrivateKey, PublicKey};
use session_api::{Error, Host, Result};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

pub const DEFAULT_KEY_NAME: &str = "id_ed25519";
pub const DEFAULT_PUBKEY_NAME: &str = "id_ed25519.pub";
pub const MANAGED_CONFIG_NAME: &str = "tinyssh_config";
pub const MANAGED_INCLUDE_MARKER: &str = "# TinySSH managed include (do not edit)";
pub const MANAGED_INCLUDE_LINE: &str = "Include tinyssh_config";
const MANAGED_HEADER: &str = "# TinySSH managed local passwordless SSH config\n# 由 TinySSH 自动维护，请勿手工修改本文件。\n";
const HOST_ID_PREFIX: &str = "# tinyssh-host-id: ";

/// 本机默认 SSH 密钥（`~/.ssh/id_ed25519`）的只读探测结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSshKeyStatus {
    pub key_path: String,
    pub public_key_path: String,
    pub exists: bool,
    pub public_key: Option<String>,
    pub fingerprint: Option<String>,
    pub needs_passphrase_pubkey: bool,
}

/// 写入 `~/.ssh/tinyssh_config` 的单条托管主机记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedHostEntry {
    pub host_id: String,
    pub alias: String,
    pub address: String,
    pub port: u16,
    pub username: String,
    pub identity_file: String,
    pub jump_alias: Option<String>,
}

/// 解析当前用户的 `~/.ssh` 目录（macOS/Linux 优先 `HOME`，Windows 回退 `USERPROFILE`）。
pub fn default_ssh_dir() -> Result<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(|h| PathBuf::from(h).join(".ssh"))
        .ok_or_else(|| {
            Error::InvalidInput("无法定位用户主目录（HOME / USERPROFILE 未设置）".into())
        })
}

pub fn is_valid_alias(alias: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= 64
        && !alias.starts_with('-')
        && alias
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_safe_config_token(token: &str) -> bool {
    !token.is_empty()
        && !token.starts_with('-')
        && token.bytes().all(|b| {
            b.is_ascii_graphic() && !matches!(b, b'#' | b'*' | b'?' | b'"' | b'\'' | b'`' | b'$')
        })
}

/// 为指定主机生成合法、可读且不与 `used_lower` 冲突的 OpenSSH `Host` 别名。
pub fn suggest_alias(host: &Host, used_lower: &HashSet<String>) -> String {
    let trimmed = host.name.trim();
    let base = if is_valid_alias(trimmed) {
        trimmed.to_string()
    } else {
        // 尽量从主机名抽取可读 ASCII 片段（例如「芜湖-Agent」→「Agent」、「prod 01」→「prod-01」），
        // 抽不出有效片段时再按地址或短哈希兜底。
        let slug = sanitize_ascii_slug(trimmed);
        if !slug.is_empty() {
            slug
        } else {
            let addr_slug = sanitize_ascii_slug(&host.address.replace(':', "-"));
            if !addr_slug.is_empty() {
                format!("tinyssh-{addr_slug}")
            } else {
                let hash = hex::encode(Sha256::digest(host.id.as_bytes()));
                format!("tinyssh-{}", &hash[..10])
            }
        }
    };
    let base: String = base.chars().take(56).collect();
    if !used_lower.contains(&base.to_ascii_lowercase()) {
        return base;
    }
    for n in 2..10_000 {
        let candidate = format!("{base}-{n}");
        if !used_lower.contains(&candidate.to_ascii_lowercase()) {
            return candidate;
        }
    }
    let hash = hex::encode(Sha256::digest(host.id.as_bytes()));
    format!("tinyssh-{}", &hash[..12])
}

fn sanitize_ascii_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_') {
            out.push(ch);
            prev_dash = false;
        } else if (ch == '-' || ch.is_whitespace()) && !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.starts_with('-') {
        out.remove(0);
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

/// 收集用户手工维护的 `~/.ssh/config` 中的 `Host` 别名（小写），避免默认别名碰撞。
pub fn existing_user_config_aliases(ssh_dir: &Path) -> HashSet<String> {
    let cfg_path = ssh_dir.join("config");
    let Ok(content) = std::fs::read_to_string(&cfg_path) else {
        return HashSet::new();
    };
    crate::sshcfg::parse_ssh_config(&content)
        .into_iter()
        .map(|e| e.name.to_ascii_lowercase())
        .collect()
}

/// 校验并规范化单行 OpenSSH 公钥，返回 `(规范单行公钥, SHA256指纹)`。
pub fn validate_openssh_public_key(raw: &str) -> Result<(String, String)> {
    let line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .ok_or_else(|| Error::InvalidInput("公钥文件内容为空".into()))?;
    if line.contains('\0') || line.contains('\r') || line.contains('\n') {
        return Err(Error::InvalidInput("公钥格式包含非法控制字符".into()));
    }
    let parsed = PublicKey::from_openssh(line)
        .map_err(|e| Error::InvalidInput(format!("公钥解析失败: {e}")))?;
    let fp = parsed.fingerprint(HashAlg::Sha256).to_string();
    let normalized = parsed
        .to_openssh()
        .map_err(|e| Error::InvalidInput(format!("公钥序列化失败: {e}")))?;
    Ok((normalized, fp))
}

/// 只读探测 `~/.ssh/id_ed25519` 状态（不会创建或修改任何文件）。
pub fn inspect_default_key(ssh_dir: &Path) -> Result<LocalSshKeyStatus> {
    let priv_path = ssh_dir.join(DEFAULT_KEY_NAME);
    let pub_path = ssh_dir.join(DEFAULT_PUBKEY_NAME);
    let key_path = priv_path.display().to_string();
    let public_key_path = pub_path.display().to_string();

    if !priv_path.exists() {
        return Ok(LocalSshKeyStatus {
            key_path,
            public_key_path,
            exists: false,
            public_key: None,
            fingerprint: None,
            needs_passphrase_pubkey: false,
        });
    }

    if pub_path.exists() {
        let raw = std::fs::read_to_string(&pub_path)
            .map_err(|e| Error::Io(format!("读取本机公钥 {} 失败: {e}", pub_path.display())))?;
        let (pubkey, fp) = validate_openssh_public_key(&raw)?;
        return Ok(LocalSshKeyStatus {
            key_path,
            public_key_path,
            exists: true,
            public_key: Some(pubkey),
            fingerprint: Some(fp),
            needs_passphrase_pubkey: false,
        });
    }

    // 私钥存在但缺少 .pub：尝试无口令推导公钥；若有口令则如实提示用户先导出 .pub。
    let pem = Zeroizing::new(
        std::fs::read_to_string(&priv_path)
            .map_err(|e| Error::Io(format!("读取本机私钥 {} 失败: {e}", priv_path.display())))?,
    );
    match russh::keys::decode_secret_key(&pem, None) {
        Ok(key) => {
            let pubkey = key
                .public_key()
                .to_openssh()
                .map_err(|e| Error::InvalidInput(format!("推导本机公钥失败: {e}")))?;
            let fp = key.public_key().fingerprint(HashAlg::Sha256).to_string();
            Ok(LocalSshKeyStatus {
                key_path,
                public_key_path,
                exists: true,
                public_key: Some(pubkey),
                fingerprint: Some(fp),
                needs_passphrase_pubkey: false,
            })
        }
        Err(_) => Ok(LocalSshKeyStatus {
            key_path,
            public_key_path,
            exists: true,
            public_key: None,
            fingerprint: None,
            needs_passphrase_pubkey: true,
        }),
    }
}

/// 确保 `~/.ssh/id_ed25519` 与 `.pub` 就绪；缺失时安全生成新的 Ed25519 密钥对。
/// 返回 `(OpenSSH 公钥单行, SHA256 指纹, 是否本次新生成)`。
pub fn ensure_default_key(ssh_dir: &Path) -> Result<(String, String, bool)> {
    ensure_ssh_dir(ssh_dir)?;
    let priv_path = ssh_dir.join(DEFAULT_KEY_NAME);
    let pub_path = ssh_dir.join(DEFAULT_PUBKEY_NAME);

    if priv_path.exists() {
        if pub_path.exists() {
            let raw = std::fs::read_to_string(&pub_path)
                .map_err(|e| Error::Io(format!("读取本机公钥 {} 失败: {e}", pub_path.display())))?;
            let (pubkey, fp) = validate_openssh_public_key(&raw)?;
            return Ok((pubkey, fp, false));
        }
        let pem =
            Zeroizing::new(std::fs::read_to_string(&priv_path).map_err(|e| {
                Error::Io(format!("读取本机私钥 {} 失败: {e}", priv_path.display()))
            })?);
        let key = russh::keys::decode_secret_key(&pem, None).map_err(|_| {
            Error::InvalidInput(format!(
                "检测到 {} 但缺少 {}，且私钥已设置口令；请先执行 `ssh-keygen -y -f {} > {}` 生成公钥文件后重试",
                priv_path.display(),
                pub_path.display(),
                priv_path.display(),
                pub_path.display()
            ))
        })?;
        let pubkey = key
            .public_key()
            .to_openssh()
            .map_err(|e| Error::InvalidInput(format!("推导本机公钥失败: {e}")))?;
        let fp = key.public_key().fingerprint(HashAlg::Sha256).to_string();
        write_file_atomic(&pub_path, format!("{pubkey}\n").as_bytes(), 0o644)?;
        return Ok((pubkey, fp, false));
    }

    // 生成新 Ed25519 密钥对
    let mut private = PrivateKey::random(&mut crate::OsRandom10, Algorithm::Ed25519)
        .map_err(|e| Error::Io(format!("生成 Ed25519 密钥失败: {e}")))?;
    private.set_comment("tinyssh-local");
    let pem = private
        .to_openssh(LineEnding::LF)
        .map_err(|e| Error::Io(format!("编码 Ed25519 私钥失败: {e}")))?;
    let pubkey = private
        .public_key()
        .to_openssh()
        .map_err(|e| Error::Io(format!("编码 Ed25519 公钥失败: {e}")))?;
    let fp = private
        .public_key()
        .fingerprint(HashAlg::Sha256)
        .to_string();

    // 私钥必须 create_new + 0600，避免并发竞态覆写用户已有密钥。
    write_new_private_file(&priv_path, pem.as_bytes())?;
    if let Err(e) = write_file_atomic(&pub_path, format!("{pubkey}\n").as_bytes(), 0o644) {
        let _ = std::fs::remove_file(&priv_path);
        return Err(e);
    }
    Ok((pubkey, fp, true))
}

/// 读取当前 `~/.ssh/tinyssh_config` 中的托管主机列表。
pub fn read_managed_entries(ssh_dir: &Path) -> Result<Vec<ManagedHostEntry>> {
    let path = ssh_dir.join(MANAGED_CONFIG_NAME);
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(Error::Io(format!("读取 {} 失败: {e}", path.display()))),
    };

    let mut out = Vec::new();
    let mut pending_id: Option<String> = None;
    let mut cur: Option<ManagedHostEntry> = None;

    let flush = |cur: &mut Option<ManagedHostEntry>, out: &mut Vec<ManagedHostEntry>| {
        if let Some(entry) = cur.take() {
            if !entry.host_id.is_empty() && !entry.alias.is_empty() && !entry.address.is_empty() {
                out.push(entry);
            }
        }
    };

    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(id) = line.strip_prefix(HOST_ID_PREFIX) {
            flush(&mut cur, &mut out);
            pending_id = Some(id.trim().to_string());
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let Some(val) = parts.next() else { continue };
        match key.to_ascii_lowercase().as_str() {
            "host" => {
                flush(&mut cur, &mut out);
                let host_id = pending_id.take().unwrap_or_default();
                cur = Some(ManagedHostEntry {
                    host_id,
                    alias: val.to_string(),
                    address: String::new(),
                    port: 22,
                    username: String::new(),
                    identity_file: format!("~/.ssh/{DEFAULT_KEY_NAME}"),
                    jump_alias: None,
                });
            }
            "hostname" => {
                if let Some(e) = cur.as_mut() {
                    e.address = val.to_string();
                }
            }
            "user" => {
                if let Some(e) = cur.as_mut() {
                    e.username = val.to_string();
                }
            }
            "port" => {
                if let (Some(e), Ok(p)) = (cur.as_mut(), val.parse::<u16>()) {
                    e.port = p;
                }
            }
            "identityfile" => {
                if let Some(e) = cur.as_mut() {
                    e.identity_file = val.to_string();
                }
            }
            "proxyjump" => {
                if let Some(e) = cur.as_mut() {
                    e.jump_alias = Some(val.to_string());
                }
            }
            _ => {}
        }
    }
    flush(&mut cur, &mut out);
    Ok(out)
}

/// 原子写入 `~/.ssh/tinyssh_config`，并同步维护 `~/.ssh/config` 顶部的 `Include tinyssh_config`。
/// 当 `entries` 为空时，自动删除 `tinyssh_config` 并清理 `~/.ssh/config` 中的托管 Include 行。
pub fn write_managed_entries(ssh_dir: &Path, entries: &[ManagedHostEntry]) -> Result<()> {
    let managed_path = ssh_dir.join(MANAGED_CONFIG_NAME);
    let config_path = ssh_dir.join("config");

    if entries.is_empty() {
        match std::fs::remove_file(&managed_path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(Error::Io(format!(
                    "移除 {} 失败: {e}",
                    managed_path.display()
                )))
            }
        }
        if config_path.exists() {
            let existing = std::fs::read_to_string(&config_path)
                .map_err(|e| Error::Io(format!("读取 {} 失败: {e}", config_path.display())))?;
            let cleaned = strip_managed_include(&existing);
            if cleaned != existing {
                write_config_preserving_mode(&config_path, cleaned.as_bytes())?;
            }
        }
        return Ok(());
    }

    ensure_ssh_dir(ssh_dir)?;

    let mut seen_aliases = HashSet::new();
    let mut body = String::from(MANAGED_HEADER);
    for e in entries {
        if !is_valid_alias(&e.alias) {
            return Err(Error::InvalidInput(format!(
                "主机别名「{}」不合法（仅允许字母、数字、.、_、-，且不能以 - 开头）",
                e.alias
            )));
        }
        if !seen_aliases.insert(e.alias.to_ascii_lowercase()) {
            return Err(Error::InvalidInput(format!(
                "主机别名「{}」重复，请为每台主机设置唯一别名",
                e.alias
            )));
        }
        if !is_safe_config_token(&e.address) || !is_safe_config_token(&e.username) {
            return Err(Error::InvalidInput(format!(
                "主机「{}」的地址或用户名包含 OpenSSH 配置非法字符",
                e.alias
            )));
        }
        if e.host_id.contains('\n') || e.host_id.contains('\r') {
            return Err(Error::InvalidInput("host_id 包含非法换行符".into()));
        }
        body.push('\n');
        body.push_str(HOST_ID_PREFIX);
        body.push_str(&e.host_id);
        body.push('\n');
        body.push_str(&format!(
            "Host {}\n  HostName {}\n  User {}\n  Port {}\n  IdentityFile {}\n  IdentitiesOnly yes\n",
            e.alias, e.address, e.username, e.port, e.identity_file
        ));
        if let Some(jump) = &e.jump_alias {
            if !is_valid_alias(jump) {
                return Err(Error::InvalidInput(format!("跳板机别名「{jump}」不合法")));
            }
            body.push_str(&format!("  ProxyJump {jump}\n"));
        }
    }

    write_file_atomic(&managed_path, body.as_bytes(), 0o600)?;

    let existing = match std::fs::read_to_string(&config_path) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => {
            return Err(Error::Io(format!(
                "读取 {} 失败: {e}",
                config_path.display()
            )))
        }
    };
    let updated = ensure_managed_include(&existing);
    if updated != existing || !config_path.exists() {
        write_config_preserving_mode(&config_path, updated.as_bytes())?;
    }
    Ok(())
}

fn has_managed_include(content: &str) -> bool {
    content.lines().any(|line| {
        let trimmed = line.trim();
        let mut parts = trimmed.split_whitespace();
        let Some(k) = parts.next() else { return false };
        if !k.eq_ignore_ascii_case("include") {
            return false;
        }
        parts.any(|p| {
            let p = p.trim_matches('"');
            p == MANAGED_CONFIG_NAME
                || p == format!("~/.ssh/{MANAGED_CONFIG_NAME}")
                || p.ends_with(&format!("/{MANAGED_CONFIG_NAME}"))
                || p.ends_with(&format!("\\{MANAGED_CONFIG_NAME}"))
        })
    })
}

fn ensure_managed_include(existing: &str) -> String {
    if has_managed_include(existing) {
        return existing.to_string();
    }
    let header = format!("{MANAGED_INCLUDE_MARKER}\n{MANAGED_INCLUDE_LINE}\n");
    if existing.is_empty() {
        header
    } else if existing.starts_with('\n') {
        format!("{header}{existing}")
    } else {
        format!("{header}\n{existing}")
    }
}

fn strip_managed_include(existing: &str) -> String {
    let lines: Vec<&str> = existing.lines().collect();
    let mut out = Vec::with_capacity(lines.len());
    let mut i = 0;
    let mut removed_any = false;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed == MANAGED_INCLUDE_MARKER {
            removed_any = true;
            i += 1;
            if i < lines.len() && is_managed_include_line(lines[i]) {
                i += 1;
            }
            if i < lines.len() && lines[i].trim().is_empty() {
                i += 1;
            }
            continue;
        }
        if is_managed_include_line(lines[i]) {
            removed_any = true;
            i += 1;
            continue;
        }
        out.push(lines[i]);
        i += 1;
    }
    if !removed_any {
        return existing.to_string();
    }
    let mut joined = out.join("\n");
    if !joined.is_empty() && existing.ends_with('\n') {
        joined.push('\n');
    }
    joined
}

fn is_managed_include_line(line: &str) -> bool {
    let mut parts = line.trim().split_whitespace();
    let Some(k) = parts.next() else { return false };
    let Some(v) = parts.next() else { return false };
    if parts.next().is_some() || !k.eq_ignore_ascii_case("include") {
        return false;
    }
    let v = v.trim_matches('"');
    v == MANAGED_CONFIG_NAME || v == format!("~/.ssh/{MANAGED_CONFIG_NAME}")
}

fn ensure_ssh_dir(ssh_dir: &Path) -> Result<()> {
    std::fs::create_dir_all(ssh_dir)
        .map_err(|e| Error::Io(format!("创建 {} 失败: {e}", ssh_dir.display())))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(ssh_dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| Error::Io(format!("设置 {} 权限失败: {e}", ssh_dir.display())))?;
    }
    Ok(())
}

fn write_new_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(path)
        .map_err(|e| Error::Io(format!("写入私钥 {} 失败: {e}", path.display())))?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|e| Error::Io(format!("保存私钥 {} 失败: {e}", path.display())))
}

fn write_config_preserving_mode(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .ok()
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600)
    };
    #[cfg(not(unix))]
    let mode = 0o600;
    write_file_atomic(path, bytes, mode)
}

fn write_file_atomic(path: &Path, bytes: &[u8], _mode: u32) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::Io("目标路径缺少父目录".into()))?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("tinyssh");
    let tmp = parent.join(format!(
        ".{file_name}.tmp.{}",
        uuid::Uuid::new_v4().simple()
    ));

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(_mode);
    }
    let write_res = (|| -> std::io::Result<()> {
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(Error::Io(format!("写入 {} 失败: {e}", path.display())));
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(Error::Io(format!("替换 {} 失败: {e}", path.display())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use session_api::{AuthType, Charset};

    fn dummy_host(id: &str, name: &str, address: &str) -> Host {
        Host {
            id: id.into(),
            name: name.into(),
            address: address.into(),
            port: 22,
            username: "root".into(),
            auth_type: AuthType::Password,
            identity_id: None,
            tags: vec![],
            fingerprint: None,
            charset: Charset::Utf8,
            shell_integration: Some(true),
            jump_host_id: None,
            startup_command: None,
        }
    }

    #[test]
    fn ensure_default_key_creates_and_reuses_ed25519_keypair() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join(".ssh");

        let before = inspect_default_key(&ssh).unwrap();
        assert!(!before.exists);
        assert!(before.public_key.is_none());

        let (pub1, fp1, created1) = ensure_default_key(&ssh).unwrap();
        assert!(created1);
        assert!(pub1.starts_with("ssh-ed25519 "));
        assert!(fp1.starts_with("SHA256:"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let priv_mode = std::fs::metadata(ssh.join(DEFAULT_KEY_NAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(priv_mode, 0o600);
        }

        // 第二次调用直接复用同一密钥，不覆写
        let (pub2, fp2, created2) = ensure_default_key(&ssh).unwrap();
        assert!(!created2);
        assert_eq!(pub1, pub2);
        assert_eq!(fp1, fp2);

        let after = inspect_default_key(&ssh).unwrap();
        assert!(after.exists);
        assert_eq!(after.public_key.as_deref(), Some(pub1.as_str()));
        assert_eq!(after.fingerprint.as_deref(), Some(fp1.as_str()));
    }

    #[test]
    fn write_and_revoke_managed_config_preserves_user_ssh_config() {
        let dir = tempfile::tempdir().unwrap();
        let ssh = dir.path().join(".ssh");
        std::fs::create_dir_all(&ssh).unwrap();

        let original_cfg = "Host my-manual\n  HostName 1.2.3.4\n  User alice\n";
        std::fs::write(ssh.join("config"), original_cfg).unwrap();

        let entries = vec![
            ManagedHostEntry {
                host_id: "h-jump".into(),
                alias: "bastion".into(),
                address: "10.0.0.1".into(),
                port: 22,
                username: "ops".into(),
                identity_file: "~/.ssh/id_ed25519".into(),
                jump_alias: None,
            },
            ManagedHostEntry {
                host_id: "h-app".into(),
                alias: "wuhu-agent".into(),
                address: "10.0.0.2".into(),
                port: 2222,
                username: "ubuntu".into(),
                identity_file: "~/.ssh/id_ed25519".into(),
                jump_alias: Some("bastion".into()),
            },
        ];

        write_managed_entries(&ssh, &entries).unwrap();

        let parsed = read_managed_entries(&ssh).unwrap();
        assert_eq!(parsed, entries);

        let cfg_after = std::fs::read_to_string(ssh.join("config")).unwrap();
        assert!(cfg_after.starts_with(MANAGED_INCLUDE_MARKER));
        assert!(cfg_after.contains(MANAGED_INCLUDE_LINE));
        assert!(cfg_after.ends_with(original_cfg));

        // 幂等再写一次不会重复插入 Include
        write_managed_entries(&ssh, &entries).unwrap();
        let cfg_again = std::fs::read_to_string(ssh.join("config")).unwrap();
        assert_eq!(cfg_again, cfg_after);

        // 全部撤销：删除 tinyssh_config 并把 ~/.ssh/config 还原为原样
        write_managed_entries(&ssh, &[]).unwrap();
        assert!(!ssh.join(MANAGED_CONFIG_NAME).exists());
        let cfg_restored = std::fs::read_to_string(ssh.join("config")).unwrap();
        assert_eq!(cfg_restored, original_cfg);
    }

    #[test]
    fn suggest_alias_handles_chinese_spaces_and_collisions() {
        let mut used = HashSet::new();
        used.insert("agent".into());

        let h1 = dummy_host("id-1", "芜湖-Agent", "10.0.0.5");
        let a1 = suggest_alias(&h1, &used);
        assert_eq!(a1, "Agent-2");
        assert!(is_valid_alias(&a1));

        let h2 = dummy_host("id-2", "生产节点", "192.168.1.9");
        let a2 = suggest_alias(&h2, &used);
        assert_eq!(a2, "tinyssh-192.168.1.9");
        assert!(is_valid_alias(&a2));

        let h3 = dummy_host("id-3", "prod-web-01", "10.0.0.8");
        assert_eq!(suggest_alias(&h3, &used), "prod-web-01");
    }
}
