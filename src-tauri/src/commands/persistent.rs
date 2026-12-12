//! 2.0 原生持久会话 Tauri IPC 命令面。
//!
//! 严格遵循 TDD §2/§6 红线：
//! - 仅持久化稳定远端身份 `RemoteSessionRef`（绝不落盘 `stream_id` / `lease` / `takeover_token`）；
//! - 默认 Direct/tmux 零影响，助手安装始终需要用户显式授权。

use super::*;
use remote_protocol::{MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR, PROTOCOL_MAJOR};
use serde::{Deserialize, Serialize};

const PERSISTENT_REFS_KEY: &str = "v2.persistent.refs";
const MAX_STORED_REFS: usize = 64;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PersistentDaemonInfo {
    pub protocol_major: u16,
    pub min_supported_major: u16,
    pub max_supported_major: u16,
    pub route_b_enabled: bool,
    pub install_requires_explicit_consent: bool,
}

fn load_refs(api: &SessionManager) -> Vec<RemoteSessionRef> {
    api.center
        .vault
        .get_setting(PERSISTENT_REFS_KEY)
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str::<Vec<RemoteSessionRef>>(&raw).ok())
        .unwrap_or_default()
}

fn store_refs(api: &SessionManager, refs: &[RemoteSessionRef]) -> Result<()> {
    let json = serde_json::to_string(refs).map_err(|e| Error::Io(e.to_string()))?;
    api.center.vault.set_setting(PERSISTENT_REFS_KEY, &json)?;
    Ok(())
}

fn is_valid_hex_id128(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[tauri::command]
pub(crate) async fn list_persistent_refs(state: ApiState<'_>) -> CmdResult<Vec<RemoteSessionRef>> {
    Ok(load_refs(&state.api))
}

#[tauri::command]
pub(crate) async fn save_persistent_ref(
    state: ApiState<'_>,
    item: RemoteSessionRef,
) -> CmdResult<Vec<RemoteSessionRef>> {
    if !is_valid_hex_id128(&item.session_id) || !is_valid_hex_id128(&item.session_epoch) {
        return Err(WireError::from(Error::InvalidInput(
            "session_id 与 session_epoch 须为 32 位小写 hex".into(),
        )));
    }
    let mut refs = load_refs(&state.api);
    refs.retain(|r| !(r.host_id == item.host_id && r.session_id == item.session_id));
    refs.insert(0, item);
    if refs.len() > MAX_STORED_REFS {
        refs.truncate(MAX_STORED_REFS);
    }
    store_refs(&state.api, &refs).map_err(WireError::from)?;
    Ok(refs)
}

#[tauri::command]
pub(crate) async fn remove_persistent_ref(
    state: ApiState<'_>,
    host_id: HostId,
    session_id: String,
) -> CmdResult<Vec<RemoteSessionRef>> {
    let mut refs = load_refs(&state.api);
    refs.retain(|r| !(r.host_id == host_id && r.session_id == session_id));
    store_refs(&state.api, &refs).map_err(WireError::from)?;
    Ok(refs)
}

#[tauri::command]
pub(crate) async fn persistent_daemon_info() -> CmdResult<PersistentDaemonInfo> {
    Ok(PersistentDaemonInfo {
        protocol_major: PROTOCOL_MAJOR,
        min_supported_major: MIN_SUPPORTED_MAJOR,
        max_supported_major: MAX_SUPPORTED_MAJOR,
        route_b_enabled: true,
        install_requires_explicit_consent: true,
    })
}
