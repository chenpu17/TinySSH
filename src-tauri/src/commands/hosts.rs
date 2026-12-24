//! 主机、身份与 ssh_config 导入。

use super::*;

#[tauri::command]
pub(crate) async fn list_hosts(state: ApiState<'_>) -> CmdResult<Vec<Host>> {
    state
        .api
        .list_hosts(&human())
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn upsert_host(state: ApiState<'_>, host: HostDraft) -> CmdResult<HostId> {
    state
        .api
        .upsert_host(&human(), host)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn delete_host(state: ApiState<'_>, id: String) -> CmdResult<()> {
    state
        .api
        .delete_host(&human(), id)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn create_identity(
    state: ApiState<'_>,
    req: IdentityReq,
) -> CmdResult<IdentityMeta> {
    state
        .api
        .create_identity(&human(), req)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn identity_public_key(state: ApiState<'_>, id: String) -> CmdResult<String> {
    state
        .api
        .center
        .vault
        .identity_public_key(&id)
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn list_identities(state: ApiState<'_>) -> CmdResult<Vec<IdentityMeta>> {
    state
        .api
        .list_identities(&human())
        .await
        .map_err(WireError::from)
}

/// R21 凭据基础管理：删除前核心侧引用检查（被主机引用 → IdentityInUse{host_names}）
#[tauri::command]
pub(crate) async fn delete_identity(state: ApiState<'_>, id: String) -> CmdResult<()> {
    state
        .api
        .delete_identity(&human(), id)
        .await
        .map_err(WireError::from)
}

/// ~/.ssh/config 导入：解析预览（path 缺省 = ~/.ssh/config）
#[tauri::command]
pub(crate) async fn ssh_config_preview(
    state: ApiState<'_>,
    path: Option<String>,
) -> CmdResult<Vec<SshConfigPreview>> {
    state
        .api
        .ssh_config_preview(path.as_deref().map(std::path::Path::new))
        .await
        .map_err(WireError::from)
}

/// ~/.ssh/config 导入：按勾选条目落库
#[tauri::command]
pub(crate) async fn ssh_config_import(
    state: ApiState<'_>,
    path: Option<String>,
    names: Vec<String>,
    overwrite: Option<bool>,
) -> CmdResult<Vec<SshImportOutcome>> {
    Ok(state
        .api
        .ssh_config_import(
            &human(),
            path.as_deref().map(std::path::Path::new),
            &names,
            overwrite.unwrap_or(false),
        )
        .await)
}

#[tauri::command]
pub(crate) async fn connection_archive(
    state: ApiState<'_>,
    mode: String,
    path: String,
    pass: String,
    token: Option<String>,
) -> CmdResult<serde_json::Value> {
    #[cfg(feature = "mobile")]
    {
        let _ = (state, mode, path, pass, token);
        Err(Error::InvalidInput("仅支持桌面端".into()).into())
    }
    #[cfg(not(feature = "mobile"))]
    {
        let vault = state.api.center.vault.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<serde_json::Value> {
            let pass = zeroize::Zeroizing::new(pass);
            let path = std::path::Path::new(&path);
            match mode.as_str() {
                "backup" => vault.export_connections(path, &pass)?,
                "config" => vault.export_ssh_config(path)?,
                "import" => {
                    return Ok(serde_json::json!(vault.import_connections(
                        path,
                        &pass,
                        token.as_deref()
                    )?))
                }
                _ => return Err(Error::InvalidInput("操作无效".into())),
            }
            Ok(serde_json::Value::Null)
        })
        .await
        .map_err(|e| Error::Io(e.to_string()))?
        .map_err(WireError::from)
    }
}

/// 路径固定，预发布版、自定义库和移动端都不能反向导入。
#[tauri::command]
pub(crate) async fn reconcile_beta(
    state: ApiState<'_>,
    token: Option<String>,
    selected: Vec<String>,
) -> CmdResult<serde_json::Value> {
    #[cfg(feature = "mobile")]
    {
        let _ = (state, token, selected);
        Err(Error::InvalidInput("仅支持桌面正式版".into()).into())
    }
    #[cfg(not(feature = "mobile"))]
    {
        if tinyssh_vault::desktop::beta_channel() || std::env::var_os("TINYSSH_DB").is_some() {
            return Err(Error::InvalidInput("仅支持桌面正式版默认库".into()).into());
        }
        let api = state.api.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<serde_json::Value> {
            Ok(serde_json::json!(api.reconcile_beta(
                &crate::dirs_or_home(),
                token.as_deref(),
                &selected
            )?))
        })
        .await
        .map_err(|e| Error::Io(e.to_string()))?
        .map_err(WireError::from)
    }
}

/// 本机免密登录预览（仅桌面端）：本机默认密钥状态 + 可选主机列表与已同步状态。
#[tauri::command]
pub(crate) async fn local_ssh_sync_preview(state: ApiState<'_>) -> CmdResult<LocalSshSyncPreview> {
    #[cfg(feature = "mobile")]
    {
        let _ = state;
        Err(Error::InvalidInput("仅支持桌面端".into()).into())
    }
    #[cfg(not(feature = "mobile"))]
    {
        state
            .api
            .local_ssh_sync_preview(&human())
            .await
            .map_err(WireError::from)
    }
}

/// 仅为选中主机部署本机公钥并同步 `~/.ssh/tinyssh_config`。
#[tauri::command]
pub(crate) async fn local_ssh_sync_apply(
    state: ApiState<'_>,
    selections: Vec<LocalSshSyncSelection>,
) -> CmdResult<LocalSshSyncReport> {
    #[cfg(feature = "mobile")]
    {
        let _ = (state, selections);
        Err(Error::InvalidInput("仅支持桌面端".into()).into())
    }
    #[cfg(not(feature = "mobile"))]
    {
        state
            .api
            .local_ssh_sync_apply(&human(), selections)
            .await
            .map_err(WireError::from)
    }
}

/// 撤销选中主机的本机免密配置，并可选从远端 `~/.ssh/authorized_keys` 移除对应公钥。
#[tauri::command]
pub(crate) async fn local_ssh_sync_revoke(
    state: ApiState<'_>,
    host_ids: Vec<String>,
    remove_remote_key: Option<bool>,
) -> CmdResult<LocalSshSyncReport> {
    #[cfg(feature = "mobile")]
    {
        let _ = (state, host_ids, remove_remote_key);
        Err(Error::InvalidInput("仅支持桌面端".into()).into())
    }
    #[cfg(not(feature = "mobile"))]
    {
        state
            .api
            .local_ssh_sync_revoke(&human(), host_ids, remove_remote_key.unwrap_or(false))
            .await
            .map_err(WireError::from)
    }
}
