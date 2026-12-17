//! 2.0 原生持久会话与终端通知领域类型（`session-api`）。
//!
//! 遵循 TDD §2/§4/§6：
//! - `RemoteSessionRef` 仅持久化稳定远端身份，绝不存临时 `stream_id`、`lease` 或 `takeover_token`；
//! - `PersistentResumeQuality` 诚实区分精确热续流、Route B 远端权威快照、降级 Gap、丢失与未知；
//! - `DaemonManifest` 定义 `tinyssh-sessiond` 签名发布清单契约（TDD §6）。

use serde::{Deserialize, Serialize};

use crate::HostId;

/// 客户端可持久化的稳定远端会话身份（不含 stream_id / lease / takeover_token）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteSessionRef {
    /// 仅远端发现的即时结果返回，存储和恢复时丢弃。
    #[serde(default, skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub foreground_agent: Option<String>,
    pub host_id: HostId,
    pub remote_uid: Option<u32>,
    /// 32-char lowercase hex 128-bit session_id.
    pub session_id: String,
    /// 32-char lowercase hex 128-bit session_epoch.
    pub session_epoch: String,
    pub name: String,
    pub cols: u16,
    pub rows: u16,
    pub last_cursor_event: u64,
    pub last_cursor_byte: u64,
}

/// 持久会话恢复质量诚实分级（TDD §4.2 / G1 决策：A0 热续流 + Route B 远端权威快照）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PersistentResumeQuality {
    /// A0：同 epoch、原核心状态连续且环内事件无缺口，100% 字节连续恢复。
    ExactWarm,
    /// Route B：环溢出/冷启动/新设备场景下由远端权威双缓冲快照重建可见屏与模式。
    RemoteAuthoritativeSnapshot,
    /// 明确缺口：远端任务仍存活但无可用连续事件或快照，暂停写入等待用户确认。
    DegradedGap,
    /// 明确丢失：远端已确认该 `(session_id, session_epoch)` 不存在或已退出。
    Lost,
    /// 未知：网络/管理层不可达，不冒充已丢失或新建替代。
    Unknown,
}

/// 单次复接/恢复结果报告（前端据此呈现诚实状态条）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistentResumeReport {
    pub session_id: String,
    pub session_epoch: String,
    pub quality: PersistentResumeQuality,
    pub replayed_events: u64,
    pub replayed_bytes: u64,
    pub skipped_stdout_prefix_bytes: usize,
    pub detail: Option<String>,
}

/// 终端桌面/标签提醒事件（来自 OSC 9 / 99 / 777，面向 Claude Code / Codex 长驻任务）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalNotificationEvent {
    pub session_id: String,
    pub source: String,
    pub title: Option<String>,
    pub body: String,
    pub ts_unix: i64,
}

/// `tinyssh-sessiond` 签名发布清单（TDD §6）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DaemonManifest {
    pub schema_version: u32,
    pub version: String,
    pub release_seq: u64,
    pub target_os: String,
    pub target_arch: String,
    pub abi: String,
    pub size_bytes: u64,
    /// Lowercase 64-char hex SHA-256 of the binary artifact.
    pub sha256: String,
    pub min_protocol_major: u16,
    pub max_protocol_major: u16,
    pub build_commit: String,
    pub key_id: String,
}
