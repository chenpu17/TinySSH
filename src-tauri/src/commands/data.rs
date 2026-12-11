//! 本机数据备份（R07 第一刀）：运行中一致性快照。
//!
//! 只做「把当前 vault 导出成一份备份文件」：GUI 运行期间桶库被本进程独占，
//! 离线 `backup_to` 再取锁必然失败，故走 `Vault::backup_online`（复用现有连接
//! 的 `VACUUM INTO`）。恢复仍走 CLI（`tinyssh vault restore <文件>`）——它需要
//! 在应用退出后独占库，GUI 内恢复会牵动会话生命周期，留待后续设计。
//! 落点固定为数据目录旁的 `backups/`（与 `export_records`/`export_diagnostics`
//! 同一「固定路径 + 时间戳命名，不开放任意路径写」模式）。

use super::*;

#[derive(serde::Serialize)]
pub(crate) struct VaultBackup {
    path: String,
    bytes: u64,
}

#[tauri::command]
pub(crate) async fn vault_backup(state: ApiState<'_>) -> CmdResult<VaultBackup> {
    let dir = state.api.data_dir.join("backups");
    std::fs::create_dir_all(&dir).map_err(|e| WireError::simple("storage", e.to_string()))?;
    let to = dir.join(format!(
        "tinyssh-{}.db",
        chrono::Utc::now().format("%Y%m%d-%H%M%S")
    ));
    state
        .api
        .center
        .vault
        .backup_online(&to)
        .map_err(WireError::from)?;
    let bytes = std::fs::metadata(&to).map(|m| m.len()).unwrap_or(0);
    Ok(VaultBackup {
        path: to.display().to_string(),
        bytes,
    })
}
