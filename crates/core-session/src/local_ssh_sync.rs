//! 本机免密登录同步（桌面端）：
//! - 仅针对用户显式勾选的主机执行（绝不强制全量推送）；
//! - 复用本机默认密钥 `~/.ssh/id_ed25519`（缺失时自动生成）；
//! - 复用 TinySSH 既有凭据 / 跳板链 / TOFU / 2FA 通道将公钥幂等写入远端
//!   `~/.ssh/authorized_keys`，并把对应别名同步到 `~/.ssh/tinyssh_config`；
//! - 支持按选中主机撤销本机配置，并可选同步清理远端 `authorized_keys` 中对应公钥行。

use crate::installer::sh_quote;
use crate::*;
use session_api::transport::ChannelHandle;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::{Duration, Instant};
use tinyssh_vault::local_ssh::{self, ManagedHostEntry, DEFAULT_KEY_NAME, MANAGED_CONFIG_NAME};

const AUTHORIZE_EXEC_TIMEOUT: Duration = Duration::from_secs(20);

/// 生成幂等写入远端 `~/.ssh/authorized_keys` 的 POSIX shell 命令。
pub(crate) fn build_install_authorized_key_cmd(pubkey_line: &str) -> String {
    let q = sh_quote(pubkey_line);
    format!(
        "umask 077 && mkdir -p \"$HOME/.ssh\" && chmod 700 \"$HOME/.ssh\" && \
         F=\"$HOME/.ssh/authorized_keys\" && touch \"$F\" && chmod 600 \"$F\" && \
         K={q} && \
         if grep -qxF -- \"$K\" \"$F\" 2>/dev/null; then \
           printf 'TINYSSH_AUTHKEY=ALREADY_PRESENT\\n'; \
         else \
           if [ -s \"$F\" ] && [ -n \"$(tail -c 1 \"$F\" 2>/dev/null)\" ]; then \
             printf '\\n' >> \"$F\"; \
           fi; \
           printf '%s\\n' \"$K\" >> \"$F\" && printf 'TINYSSH_AUTHKEY=ADDED\\n'; \
         fi"
    )
}

/// 生成安全移除远端 `~/.ssh/authorized_keys` 中精确匹配公钥行的 POSIX shell 命令。
pub(crate) fn build_remove_authorized_key_cmd(pubkey_line: &str) -> String {
    let q = sh_quote(pubkey_line);
    format!(
        "F=\"$HOME/.ssh/authorized_keys\"; K={q}; \
         if [ ! -f \"$F\" ] || ! grep -qxF -- \"$K\" \"$F\" 2>/dev/null; then \
           printf 'TINYSSH_AUTHKEY=NOT_PRESENT\\n'; \
         else \
           TMP=\"$HOME/.ssh/.authorized_keys.tinyssh.$$\"; \
           umask 077 && (grep -vxF -- \"$K\" \"$F\" > \"$TMP\" || [ $? -eq 1 ]) && \
           chmod 600 \"$TMP\" && mv -f \"$TMP\" \"$F\" && printf 'TINYSSH_AUTHKEY=REMOVED\\n' || \
           (rm -f \"$TMP\"; exit 1); \
         fi"
    )
}

pub(crate) fn parse_key_action(stdout: &str) -> Option<LocalSshKeyAction> {
    for line in stdout.lines().map(str::trim) {
        match line {
            "TINYSSH_AUTHKEY=ADDED" => return Some(LocalSshKeyAction::Added),
            "TINYSSH_AUTHKEY=ALREADY_PRESENT" => return Some(LocalSshKeyAction::AlreadyPresent),
            "TINYSSH_AUTHKEY=REMOVED" => return Some(LocalSshKeyAction::Removed),
            "TINYSSH_AUTHKEY=NOT_PRESENT" => return Some(LocalSshKeyAction::NotPresent),
            _ => {}
        }
    }
    None
}

async fn run_authorized_keys_cmd(
    channel: &dyn ChannelHandle,
    cmd: &str,
    step_label: &str,
) -> Result<LocalSshKeyAction> {
    let cancel = CancellationToken::new();
    let opts = ExecOpts {
        mode: ExecMode::Fresh,
        timeout: Some(AUTHORIZE_EXEC_TIMEOUT),
        output_cap: Some(16 * 1024),
        env: Default::default(),
    };
    let out = channel
        .exec_fresh(cmd, &opts, Instant::now() + AUTHORIZE_EXEC_TIMEOUT, &cancel)
        .await?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.exit_code != Some(0) {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            stdout.trim().to_string()
        };
        return Err(Error::Io(format!(
            "{step_label} 失败（exit={:?}）{}",
            out.exit_code,
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        )));
    }
    parse_key_action(&stdout).ok_or_else(|| {
        Error::Io(format!(
            "{step_label} 未返回确认标记（stdout={}）",
            stdout.trim()
        ))
    })
}

fn missing_host_credential(host: &Host) -> bool {
    host.id != "local" && host.auth_type == AuthType::Password && host.identity_id.is_none()
}

/// 按跳板依赖做拓扑排序（保证跳板机在依赖它的目标主机之前执行）。
fn topo_order_selections(
    selections: &[LocalSshSyncSelection],
    hosts_by_id: &HashMap<String, Host>,
) -> Vec<LocalSshSyncSelection> {
    let mut by_id: HashMap<&str, &LocalSshSyncSelection> = HashMap::new();
    for sel in selections {
        by_id.entry(sel.host_id.as_str()).or_insert(sel);
    }
    let mut visited = HashSet::new();
    let mut visiting = HashSet::new();
    let mut ordered = Vec::with_capacity(by_id.len());

    fn visit<'a>(
        id: &'a str,
        by_id: &HashMap<&'a str, &'a LocalSshSyncSelection>,
        hosts_by_id: &'a HashMap<String, Host>,
        visiting: &mut HashSet<&'a str>,
        visited: &mut HashSet<&'a str>,
        ordered: &mut Vec<LocalSshSyncSelection>,
    ) {
        if visited.contains(id) || !visiting.insert(id) {
            return;
        }
        if let Some(host) = hosts_by_id.get(id) {
            if let Some(jump_id) = host.jump_host_id.as_deref() {
                if by_id.contains_key(jump_id) {
                    visit(jump_id, by_id, hosts_by_id, visiting, visited, ordered);
                }
            }
        }
        visiting.remove(id);
        if visited.insert(id) {
            if let Some(sel) = by_id.get(id) {
                ordered.push((*sel).clone());
            }
        }
    }

    for sel in selections {
        visit(
            sel.host_id.as_str(),
            &by_id,
            hosts_by_id,
            &mut visiting,
            &mut visited,
            &mut ordered,
        );
    }
    ordered
}

impl SessionManager {
    /// 只读预览本机默认密钥状态、已同步主机以及每台主机的建议别名。
    pub async fn local_ssh_sync_preview(&self, ctx: &Actor) -> Result<LocalSshSyncPreview> {
        let ssh_dir = local_ssh::default_ssh_dir()?;
        self.local_ssh_sync_preview_in(ctx, &ssh_dir).await
    }

    pub(crate) async fn local_ssh_sync_preview_in(
        &self,
        ctx: &Actor,
        ssh_dir: &Path,
    ) -> Result<LocalSshSyncPreview> {
        let key_status = local_ssh::inspect_default_key(ssh_dir)?;
        let managed = local_ssh::read_managed_entries(ssh_dir)?;
        let managed_by_id: HashMap<String, ManagedHostEntry> = managed
            .into_iter()
            .map(|e| (e.host_id.clone(), e))
            .collect();

        let all_hosts = self.list_hosts(ctx).await?;
        let host_names: HashMap<String, String> = all_hosts
            .iter()
            .map(|h| (h.id.clone(), h.name.clone()))
            .collect();

        let mut used_lower = local_ssh::existing_user_config_aliases(ssh_dir);
        for entry in managed_by_id.values() {
            used_lower.insert(entry.alias.to_ascii_lowercase());
        }

        let mut hosts = Vec::new();
        for h in all_hosts.into_iter().filter(|h| h.id != "local") {
            let (synced, alias) = match managed_by_id.get(&h.id) {
                Some(entry) => (true, entry.alias.clone()),
                None => {
                    let suggested = local_ssh::suggest_alias(&h, &used_lower);
                    used_lower.insert(suggested.to_ascii_lowercase());
                    (false, suggested)
                }
            };
            let jump_host_name = h
                .jump_host_id
                .as_ref()
                .and_then(|jid| host_names.get(jid).cloned());
            hosts.push(LocalSshSyncHostPreview {
                missing_credential: missing_host_credential(&h),
                host_id: h.id,
                name: h.name,
                address: h.address,
                port: h.port,
                username: h.username,
                auth_type: h.auth_type,
                jump_host_id: h.jump_host_id,
                jump_host_name,
                synced,
                alias,
            });
        }

        Ok(LocalSshSyncPreview {
            key_path: key_status.key_path,
            key_exists: key_status.exists,
            key_fingerprint: key_status.fingerprint,
            needs_passphrase_pubkey: key_status.needs_passphrase_pubkey,
            managed_config_path: ssh_dir.join(MANAGED_CONFIG_NAME).display().to_string(),
            ssh_config_path: ssh_dir.join("config").display().to_string(),
            hosts,
        })
    }

    /// 仅为选中的主机部署本机公钥并同步 `~/.ssh/tinyssh_config`。
    pub async fn local_ssh_sync_apply(
        &self,
        ctx: &Actor,
        selections: Vec<LocalSshSyncSelection>,
    ) -> Result<LocalSshSyncReport> {
        let ssh_dir = local_ssh::default_ssh_dir()?;
        self.local_ssh_sync_apply_in(ctx, &ssh_dir, selections)
            .await
    }

    pub(crate) async fn local_ssh_sync_apply_in(
        &self,
        ctx: &Actor,
        ssh_dir: &Path,
        selections: Vec<LocalSshSyncSelection>,
    ) -> Result<LocalSshSyncReport> {
        if selections.is_empty() {
            return Err(Error::InvalidInput(
                "请先选择至少一台要配置免密登录的主机".into(),
            ));
        }

        let (pubkey_line, fingerprint, key_generated) = local_ssh::ensure_default_key(ssh_dir)?;
        let install_cmd = build_install_authorized_key_cmd(&pubkey_line);

        let all_hosts = self.list_hosts(ctx).await?;
        let hosts_by_id: HashMap<String, Host> = all_hosts
            .into_iter()
            .filter(|h| h.id != "local")
            .map(|h| (h.id.clone(), h))
            .collect();

        let existing_managed = local_ssh::read_managed_entries(ssh_dir)?;
        let mut managed_order: Vec<String> =
            existing_managed.iter().map(|e| e.host_id.clone()).collect();
        let mut managed_map: HashMap<String, ManagedHostEntry> = existing_managed
            .into_iter()
            .map(|e| (e.host_id.clone(), e))
            .collect();

        let user_aliases = local_ssh::existing_user_config_aliases(ssh_dir);
        let ordered = topo_order_selections(&selections, &hosts_by_id);

        let mut outcomes = Vec::with_capacity(ordered.len());
        let mut any_config_change = false;

        for sel in ordered {
            let Some(host) = hosts_by_id.get(&sel.host_id) else {
                outcomes.push(LocalSshSyncOutcome {
                    host_id: sel.host_id,
                    host_name: String::new(),
                    alias: sel.alias.unwrap_or_default(),
                    ok: false,
                    key_action: None,
                    error: Some("找不到该主机（可能已被删除）".into()),
                });
                continue;
            };

            // 决定并校验目标别名
            let desired_alias = match sel
                .alias
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(custom) => custom.to_string(),
                None => {
                    if let Some(prev) = managed_map.get(&host.id) {
                        prev.alias.clone()
                    } else {
                        let mut used = user_aliases.clone();
                        for e in managed_map.values() {
                            used.insert(e.alias.to_ascii_lowercase());
                        }
                        local_ssh::suggest_alias(host, &used)
                    }
                }
            };

            if !local_ssh::is_valid_alias(&desired_alias) {
                outcomes.push(LocalSshSyncOutcome {
                    host_id: host.id.clone(),
                    host_name: host.name.clone(),
                    alias: desired_alias,
                    ok: false,
                    key_action: None,
                    error: Some("别名不合法：仅支持字母、数字、.、_、-，且不能以 - 开头".into()),
                });
                continue;
            }

            let alias_conflict = managed_map
                .values()
                .any(|e| e.host_id != host.id && e.alias.eq_ignore_ascii_case(&desired_alias));
            if alias_conflict {
                outcomes.push(LocalSshSyncOutcome {
                    host_id: host.id.clone(),
                    host_name: host.name.clone(),
                    alias: desired_alias,
                    ok: false,
                    key_action: None,
                    error: Some("该别名已被其他已同步主机占用，请更换别名".into()),
                });
                continue;
            }

            // 跳板机必须已同步（或在本批先成功同步），否则本机 OpenSSH ProxyJump 无法免密连通
            let jump_alias = if let Some(jump_id) = &host.jump_host_id {
                match managed_map.get(jump_id) {
                    Some(jump_entry) => Some(jump_entry.alias.clone()),
                    None => {
                        let jump_name = hosts_by_id
                            .get(jump_id)
                            .map(|j| j.name.as_str())
                            .unwrap_or(jump_id.as_str());
                        outcomes.push(LocalSshSyncOutcome {
                            host_id: host.id.clone(),
                            host_name: host.name.clone(),
                            alias: desired_alias,
                            ok: false,
                            key_action: None,
                            error: Some(format!(
                                "此主机依赖跳板机「{jump_name}」，请一并勾选跳板机以完成免密跳转"
                            )),
                        });
                        continue;
                    }
                }
            } else {
                None
            };

            if missing_host_credential(host) {
                outcomes.push(LocalSshSyncOutcome {
                    host_id: host.id.clone(),
                    host_name: host.name.clone(),
                    alias: desired_alias,
                    ok: false,
                    key_action: None,
                    error: Some("该主机尚未保存登录密码，请先编辑主机补录凭据".into()),
                });
                continue;
            }

            match self
                .exec_authorized_keys_for_host(
                    ctx,
                    &host.id,
                    &install_cmd,
                    "写入远端 authorized_keys",
                )
                .await
            {
                Ok(action) => {
                    if !managed_map.contains_key(&host.id) {
                        managed_order.push(host.id.clone());
                    }
                    managed_map.insert(
                        host.id.clone(),
                        ManagedHostEntry {
                            host_id: host.id.clone(),
                            alias: desired_alias.clone(),
                            address: host.address.clone(),
                            port: host.port,
                            username: host.username.clone(),
                            identity_file: format!("~/.ssh/{DEFAULT_KEY_NAME}"),
                            jump_alias,
                        },
                    );
                    any_config_change = true;
                    outcomes.push(LocalSshSyncOutcome {
                        host_id: host.id.clone(),
                        host_name: host.name.clone(),
                        alias: desired_alias,
                        ok: true,
                        key_action: Some(action),
                        error: None,
                    });
                }
                Err(e) => {
                    outcomes.push(LocalSshSyncOutcome {
                        host_id: host.id.clone(),
                        host_name: host.name.clone(),
                        alias: desired_alias,
                        ok: false,
                        key_action: None,
                        error: Some(e.to_string()),
                    });
                }
            }
        }

        if any_config_change {
            // 若本次修改了跳板机别名，同步刷新已托管下游主机的 ProxyJump 指向，避免悬空引用。
            let alias_by_id: HashMap<String, String> = managed_map
                .iter()
                .map(|(id, e)| (id.clone(), e.alias.clone()))
                .collect();
            for entry in managed_map.values_mut() {
                if let Some(jump_id) = hosts_by_id
                    .get(&entry.host_id)
                    .and_then(|h| h.jump_host_id.as_deref())
                {
                    if let Some(jump_alias) = alias_by_id.get(jump_id) {
                        entry.jump_alias = Some(jump_alias.clone());
                    }
                }
            }
            let final_entries: Vec<ManagedHostEntry> = managed_order
                .into_iter()
                .filter_map(|id| managed_map.remove(&id))
                .collect();
            local_ssh::write_managed_entries(ssh_dir, &final_entries)?;
        }

        Ok(LocalSshSyncReport {
            key_path: ssh_dir.join(DEFAULT_KEY_NAME).display().to_string(),
            key_fingerprint: Some(fingerprint),
            key_generated,
            managed_config_path: ssh_dir.join(MANAGED_CONFIG_NAME).display().to_string(),
            outcomes,
        })
    }

    /// 撤销选中主机的本机免密配置（移除 `~/.ssh/tinyssh_config` 中对应条目；
    /// `remove_remote_key=true` 时同步尝试从远端 `~/.ssh/authorized_keys` 移除本机公钥）。
    pub async fn local_ssh_sync_revoke(
        &self,
        ctx: &Actor,
        host_ids: Vec<HostId>,
        remove_remote_key: bool,
    ) -> Result<LocalSshSyncReport> {
        let ssh_dir = local_ssh::default_ssh_dir()?;
        self.local_ssh_sync_revoke_in(ctx, &ssh_dir, host_ids, remove_remote_key)
            .await
    }

    pub(crate) async fn local_ssh_sync_revoke_in(
        &self,
        ctx: &Actor,
        ssh_dir: &Path,
        host_ids: Vec<HostId>,
        remove_remote_key: bool,
    ) -> Result<LocalSshSyncReport> {
        if host_ids.is_empty() {
            return Err(Error::InvalidInput(
                "请先选择至少一台要撤销配置的主机".into(),
            ));
        }

        let key_status = local_ssh::inspect_default_key(ssh_dir)?;
        let remove_cmd = if remove_remote_key {
            let pubkey = key_status.public_key.as_deref().ok_or_else(|| {
                Error::InvalidInput("未能读取本机公钥，无法从远端移除对应公钥行".into())
            })?;
            Some(build_remove_authorized_key_cmd(pubkey))
        } else {
            None
        };

        let all_hosts = self.list_hosts(ctx).await?;
        let hosts_by_id: HashMap<String, Host> =
            all_hosts.into_iter().map(|h| (h.id.clone(), h)).collect();

        let existing_managed = local_ssh::read_managed_entries(ssh_dir)?;
        let mut managed_order: Vec<String> =
            existing_managed.iter().map(|e| e.host_id.clone()).collect();
        let mut managed_map: HashMap<String, ManagedHostEntry> = existing_managed
            .into_iter()
            .map(|e| (e.host_id.clone(), e))
            .collect();

        let revoke_set: HashSet<&str> = host_ids.iter().map(String::as_str).collect();
        let mut outcomes = Vec::with_capacity(host_ids.len());
        let mut changed = false;

        for host_id in &host_ids {
            let host_name = hosts_by_id
                .get(host_id)
                .map(|h| h.name.clone())
                .unwrap_or_else(|| host_id.clone());
            let alias = managed_map
                .get(host_id)
                .map(|e| e.alias.clone())
                .unwrap_or_default();

            // 若还有未撤销的其他托管主机把本机作为 ProxyJump，先提示用户一并撤销它们
            if let Some(entry) = managed_map.get(host_id) {
                let blocked_by: Vec<String> = managed_map
                    .values()
                    .filter(|other| {
                        other.host_id != *host_id
                            && !revoke_set.contains(other.host_id.as_str())
                            && other.jump_alias.as_deref() == Some(entry.alias.as_str())
                    })
                    .map(|other| {
                        hosts_by_id
                            .get(&other.host_id)
                            .map(|h| h.name.clone())
                            .unwrap_or_else(|| other.alias.clone())
                    })
                    .collect();
                if !blocked_by.is_empty() {
                    outcomes.push(LocalSshSyncOutcome {
                        host_id: host_id.clone(),
                        host_name,
                        alias,
                        ok: false,
                        key_action: None,
                        error: Some(format!(
                            "仍有已同步主机依赖此跳板（{}），请先一并撤销它们",
                            blocked_by.join("、")
                        )),
                    });
                    continue;
                }
            }

            let remote_res = if let Some(cmd) = remove_cmd.as_deref() {
                if hosts_by_id.contains_key(host_id) {
                    self.exec_authorized_keys_for_host(
                        ctx,
                        host_id,
                        cmd,
                        "移除远端 authorized_keys 公钥",
                    )
                    .await
                } else {
                    Err(Error::InvalidInput(
                        "主机已从列表中删除，无法连接清理远端公钥".into(),
                    ))
                }
            } else {
                Ok(LocalSshKeyAction::LocalOnly)
            };

            match remote_res {
                Ok(action) => {
                    if managed_map.remove(host_id).is_some() {
                        managed_order.retain(|id| id != host_id);
                        changed = true;
                    }
                    outcomes.push(LocalSshSyncOutcome {
                        host_id: host_id.clone(),
                        host_name,
                        alias,
                        ok: true,
                        key_action: Some(action),
                        error: None,
                    });
                }
                Err(e) => {
                    outcomes.push(LocalSshSyncOutcome {
                        host_id: host_id.clone(),
                        host_name,
                        alias,
                        ok: false,
                        key_action: None,
                        error: Some(e.to_string()),
                    });
                }
            }
        }

        if changed {
            let final_entries: Vec<ManagedHostEntry> = managed_order
                .into_iter()
                .filter_map(|id| managed_map.remove(&id))
                .collect();
            local_ssh::write_managed_entries(ssh_dir, &final_entries)?;
        }

        Ok(LocalSshSyncReport {
            key_path: key_status.key_path,
            key_fingerprint: key_status.fingerprint,
            key_generated: false,
            managed_config_path: ssh_dir.join(MANAGED_CONFIG_NAME).display().to_string(),
            outcomes,
        })
    }

    async fn exec_authorized_keys_for_host(
        &self,
        ctx: &Actor,
        host_id: &str,
        cmd: &str,
        step_label: &str,
    ) -> Result<LocalSshKeyAction> {
        // 优先复用该主机已连上的活跃会话通道（零额外握手），失败或无活跃会话时走无 PTY 桥接连接。
        let candidates: Vec<Arc<SessionHandle>> = {
            let sessions = self.sessions.lock().unwrap();
            sessions
                .values()
                .filter(|h| h.host.id == host_id && h.kind == "ssh")
                .cloned()
                .collect()
        };
        for h in candidates {
            if *h.state.lock().await == SessionState::Connected {
                if let Ok(action) =
                    run_authorized_keys_cmd(h.channel.as_ref(), cmd, step_label).await
                {
                    return Ok(action);
                }
            }
        }
        let (_host, _key, ssh, _route) = self.persistent_transport(ctx, host_id).await?;
        run_authorized_keys_cmd(ssh.as_ref(), cmd, step_label).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_and_remove_commands_quote_pubkey_safely_and_parse_markers() {
        let key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyData tinyssh-local";
        let add = build_install_authorized_key_cmd(key);
        assert!(add.contains("umask 077"));
        assert!(add.contains("chmod 700"));
        assert!(add.contains("chmod 600"));
        assert!(add.contains("TINYSSH_AUTHKEY=ADDED"));
        assert!(add.contains("TINYSSH_AUTHKEY=ALREADY_PRESENT"));

        let rem = build_remove_authorized_key_cmd(key);
        assert!(rem.contains("grep -vxF"));
        assert!(rem.contains("TINYSSH_AUTHKEY=REMOVED"));
        assert!(rem.contains("TINYSSH_AUTHKEY=NOT_PRESENT"));

        assert_eq!(
            parse_key_action("banner\nTINYSSH_AUTHKEY=ADDED\n"),
            Some(LocalSshKeyAction::Added)
        );
        assert_eq!(
            parse_key_action("TINYSSH_AUTHKEY=ALREADY_PRESENT\n"),
            Some(LocalSshKeyAction::AlreadyPresent)
        );
        assert_eq!(
            parse_key_action("TINYSSH_AUTHKEY=REMOVED\n"),
            Some(LocalSshKeyAction::Removed)
        );
        assert_eq!(
            parse_key_action("TINYSSH_AUTHKEY=NOT_PRESENT\n"),
            Some(LocalSshKeyAction::NotPresent)
        );
        assert_eq!(parse_key_action("unexpected"), None);
    }

    #[cfg(unix)]
    #[test]
    fn shell_scripts_run_idempotently_against_real_posix_sh() {
        let dir = tempfile::tempdir().unwrap();
        let key1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyOne tinyssh-local";
        let key2 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyTwo other@host";

        // 预设一条无末尾换行的已有公钥，验证不会拼在同一行破坏原记录
        let ssh_dir = dir.path().join(".ssh");
        std::fs::create_dir_all(&ssh_dir).unwrap();
        std::fs::write(ssh_dir.join("authorized_keys"), key2).unwrap();

        let run = |script: &str| {
            let out = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .env("HOME", dir.path())
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "sh failed: stderr={}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).into_owned()
        };

        // 1. 首次写入 → ADDED，且两把公钥各占一行
        let out1 = run(&build_install_authorized_key_cmd(key1));
        assert_eq!(parse_key_action(&out1), Some(LocalSshKeyAction::Added));
        let content = std::fs::read_to_string(ssh_dir.join("authorized_keys")).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        assert_eq!(lines, vec![key2, key1]);

        // 2. 再次写入 → ALREADY_PRESENT，绝不重复追加
        let out2 = run(&build_install_authorized_key_cmd(key1));
        assert_eq!(
            parse_key_action(&out2),
            Some(LocalSshKeyAction::AlreadyPresent)
        );
        let content2 = std::fs::read_to_string(ssh_dir.join("authorized_keys")).unwrap();
        assert_eq!(content2.lines().collect::<Vec<_>>(), vec![key2, key1]);

        // 3. 移除 key1 → REMOVED，且保留 key2 不受影响
        let out3 = run(&build_remove_authorized_key_cmd(key1));
        assert_eq!(parse_key_action(&out3), Some(LocalSshKeyAction::Removed));
        let content3 = std::fs::read_to_string(ssh_dir.join("authorized_keys")).unwrap();
        assert_eq!(content3.lines().collect::<Vec<_>>(), vec![key2]);

        // 4. 再次移除 key1 → NOT_PRESENT
        let out4 = run(&build_remove_authorized_key_cmd(key1));
        assert_eq!(parse_key_action(&out4), Some(LocalSshKeyAction::NotPresent));

        // 5. 移除最后一条 key2 → 即使文件清空也能成功 REMOVED
        let out5 = run(&build_remove_authorized_key_cmd(key2));
        assert_eq!(parse_key_action(&out5), Some(LocalSshKeyAction::Removed));
        let content5 = std::fs::read_to_string(ssh_dir.join("authorized_keys")).unwrap();
        assert!(content5.is_empty());
    }

    #[test]
    fn topo_order_places_jump_host_before_target_host() {
        let mk = |id: &str, jump: Option<&str>| Host {
            id: id.into(),
            name: id.into(),
            address: "10.0.0.1".into(),
            port: 22,
            username: "root".into(),
            auth_type: AuthType::Password,
            identity_id: None,
            tags: vec![],
            fingerprint: None,
            charset: Charset::Utf8,
            shell_integration: Some(true),
            jump_host_id: jump.map(str::to_string),
            startup_command: None,
        };
        let mut hosts = HashMap::new();
        hosts.insert("jump".into(), mk("jump", None));
        hosts.insert("app".into(), mk("app", Some("jump")));

        let ordered = topo_order_selections(
            &[
                LocalSshSyncSelection {
                    host_id: "app".into(),
                    alias: None,
                },
                LocalSshSyncSelection {
                    host_id: "jump".into(),
                    alias: None,
                },
            ],
            &hosts,
        );
        let ids: Vec<&str> = ordered.iter().map(|s| s.host_id.as_str()).collect();
        assert_eq!(ids, vec!["jump", "app"]);
    }
}
