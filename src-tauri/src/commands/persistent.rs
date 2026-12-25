//! 2.0 原生持久会话 Tauri IPC 命令面。
//!
//! 严格遵循 TDD §2/§6 红线：
//! - 仅持久化稳定远端身份 `RemoteSessionRef`（绝不落盘 `stream_id` / `lease` / `takeover_token`）；
//! - 默认 Direct/tmux 零影响，助手安装始终需要用户显式授权。

use super::*;
use core_session::installer::{DaemonRestartReport, RemoteDaemonInstallReport, RemoteDaemonProbe};
use remote_protocol::{MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR, PROTOCOL_MAJOR};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PersistentDaemonInfo {
    pub protocol_major: u16,
    pub min_supported_major: u16,
    pub max_supported_major: u16,
    pub route_b_enabled: bool,
    pub install_requires_explicit_consent: bool,
}

#[tauri::command]
pub(crate) async fn persistent_daemon_usage(
    state: ApiState<'_>,
    sid: SessionId,
) -> CmdResult<Option<core_session::installer::DaemonUsage>> {
    state
        .api
        .persistent_daemon_usage(&sid)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn persistent_agents(
    state: ApiState<'_>,
    sid: SessionId,
) -> CmdResult<
    Option<
        Vec<(
            String,
            String,
            Option<remote_protocol::messages::ForegroundAgent>,
            Option<remote_protocol::messages::AgentStatus>,
        )>,
    >,
> {
    state
        .api
        .persistent_agents(&sid)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn list_remote_sessions(
    state: ApiState<'_>,
    host_id: HostId,
) -> CmdResult<(Option<String>, Vec<RemoteSessionRef>, bool)> {
    state
        .api
        .remote_directory_capabilities(&Actor::Human, &host_id)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn discover_remote_sessions(
    state: ApiState<'_>,
    sid: SessionId,
) -> CmdResult<Option<Vec<RemoteSessionRef>>> {
    state
        .api
        .discover_remote_sessions(&sid)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn discover_remote_sessions_host(
    state: ApiState<'_>,
    host_id: HostId,
    silent: Option<bool>,
) -> CmdResult<Option<Vec<RemoteSessionRef>>> {
    state
        .api
        .discover_remote_sessions_for_host(&Actor::Human, &host_id, silent.unwrap_or(true))
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn acquire_persistent_writer(
    state: ApiState<'_>,
    sid: SessionId,
) -> CmdResult<bool> {
    state
        .api
        .acquire_persistent_writer(&sid)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn launch_persistent_agent(
    state: ApiState<'_>,
    sid: SessionId,
    remote_id: String,
    epoch: String,
    tool: String,
) -> CmdResult<()> {
    state
        .api
        .launch_persistent_agent(&sid, &remote_id, &epoch, &tool)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn set_session_retention(
    state: ApiState<'_>,
    sid: SessionId,
    remote_id: String,
    epoch: String,
    keep_running: bool,
) -> CmdResult<()> {
    state
        .api
        .set_session_retention(&sid, &remote_id, &epoch, keep_running)
        .await
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn terminate_attached_session(
    state: ApiState<'_>,
    sid: SessionId,
    remote_id: String,
    epoch: String,
    only_temporary: Option<bool>,
) -> CmdResult<()> {
    state
        .api
        .confirmed_termination(&sid, &remote_id, &epoch, only_temporary.unwrap_or(false))
        .await
        .map_err(WireError::from)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct OpenPersistentResult {
    pub session_id: SessionId,
    pub report: PersistentResumeReport,
}

fn is_valid_hex_id128(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[tauri::command]
pub(crate) async fn list_persistent_refs(state: ApiState<'_>) -> CmdResult<Vec<RemoteSessionRef>> {
    Ok(state.api.list_persistent_ref_records())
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
    state
        .api
        .save_persistent_ref_record(item)
        .map_err(WireError::from)
}

#[tauri::command]
pub(crate) async fn remove_persistent_ref(
    state: ApiState<'_>,
    host_id: HostId,
    session_id: String,
    epoch: Option<String>,
) -> CmdResult<Vec<RemoteSessionRef>> {
    state
        .api
        .remove_persistent_ref_epoch(&host_id, &session_id, epoch.as_deref())
        .map_err(WireError::from)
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

/// 首次提示只查平台，显式打开管理卡时才执行助手版本查询。
#[tauri::command]
pub(crate) async fn probe_persistent_host(
    state: ApiState<'_>,
    sid: SessionId,
    platform_only: Option<bool>,
) -> CmdResult<RemoteDaemonProbe> {
    if platform_only.unwrap_or(false) {
        state.api.probe_persistent_platform(&sid).await
    } else {
        state.api.probe_persistent_host(&sid).await
    }
    .map_err(WireError::from)
}

/// 2.0 显式用户授权后，下载/导入并严格验签远端助手包，通过 SFTP 原子部署至 `$HOME/.tinyssh/sessiond/`。
#[tauri::command]
pub(crate) async fn install_persistent_daemon(
    state: ApiState<'_>,
    sid: SessionId,
    bundle_dir: Option<String>,
) -> CmdResult<RemoteDaemonInstallReport> {
    let dir_path = bundle_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    state
        .api
        .install_persistent_daemon(&sid, dir_path.as_deref())
        .await
        .map_err(WireError::from)
}

/// 优雅重启远端 `tinyssh-sessiond` 使磁盘最新版本立刻生效。
/// `force = false` 仅在远端无运行中持久会话时执行；有运行中会话时返回 `restarted = false` 且不中断任务。
#[tauri::command]
pub(crate) async fn restart_persistent_daemon(
    state: ApiState<'_>,
    sid: SessionId,
    force: Option<bool>,
) -> CmdResult<DaemonRestartReport> {
    state
        .api
        .restart_persistent_daemon(&sid, force.unwrap_or(false))
        .await
        .map_err(WireError::from)
}

/// 2.0 打开或接回远端原生持久会话（`tinyssh-sessiond`）。
#[tauri::command]
pub(crate) async fn open_persistent_session(
    state: ApiState<'_>,
    host_id: HostId,
    remote_session_id: Option<String>,
    remote_session_epoch: Option<String>,
    session_name: Option<String>,
) -> CmdResult<OpenPersistentResult> {
    let existing = match (
        remote_session_id.as_deref(),
        remote_session_epoch.as_deref(),
    ) {
        (Some(sid), Some(ep)) => Some((sid, ep)),
        (None, None) => None,
        _ => {
            return Err(WireError::from(Error::InvalidInput(
                "remote_session_id 与 remote_session_epoch 须同时提供或同时省略".into(),
            )))
        }
    };
    let (session_id, report) = state
        .api
        .open_persistent_session(&Actor::Human, &host_id, existing, session_name.as_deref())
        .await
        .map_err(WireError::from)?;
    Ok(OpenPersistentResult { session_id, report })
}
