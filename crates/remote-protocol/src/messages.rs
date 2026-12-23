use serde::{Deserialize, Serialize};

use crate::error::ProtocolError;
use crate::frame::{DataPayload, FrameKind, InputPayload, RawFrame, SnapshotChunkPayload};
use crate::id::{validate_session_name, CanonicalU64, Cursor, Geometry, Id128, TakeoverToken};
use crate::json_strict::{decode_strict_json, encode_strict_json};
use crate::{
    DEFAULT_SESSION_RING_BYTES, DEFAULT_WRITER_RENEW_MS, DEFAULT_WRITER_TTL_MS,
    MAX_BRIDGE_OUTSTANDING_CREDIT, MAX_CONTROL_QUEUE_BYTES, MAX_DATA_BODY_LEN,
    MAX_INFLIGHT_REQUESTS, MAX_INPUT_INFLIGHT_BYTES, MAX_INPUT_INFLIGHT_FRAMES,
    MAX_SINGLE_STREAM_CREDIT,
};

/// Required capability tokens for major 2 persistent sessions (WIRE-SPEC §2).
pub const REQUIRED_CAPS: &[&str] = &["mux", "replay_v2", "credit_v1", "writer_fencing_v1"];

/// Optional capability names reserved for audited extensions.
pub const CAP_MODE_SNAPSHOT_V1: &str = "mode_snapshot_v1";
pub const CAP_TRUSTED_CHECKPOINT_V1: &str = "trusted_checkpoint_v1";
pub const CAP_DAEMON_VERSION_V1: &str = "daemon_version_v1";
pub const CAP_CODEX_MODEL_HOOK_V1: &str = "codex_model_hook_v1";
pub const CAP_AGENT_STATUS_V1: &str = "agent_status_v1";
pub const CAP_FOREGROUND_AGENT_V1: &str = "foreground_agent_v1";
pub const CAP_REMOTE_SCREEN_V1: &str = "remote_screen_v1";

/// Negotiated limits returned by the daemon in `HELLO_OK`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NegotiatedLimits {
    pub max_frame_payload: u32,
    pub max_single_stream_credit: u32,
    pub max_bridge_outstanding_credit: u32,
    pub max_inflight_requests: u32,
    pub max_control_queue_bytes: u32,
    pub writer_lease_ttl_ms: u32,
    pub writer_renew_interval_ms: u32,
    pub max_input_inflight_frames: u32,
    pub max_input_inflight_bytes: u32,
    pub session_ring_bytes: u32,
}

impl Default for NegotiatedLimits {
    fn default() -> Self {
        Self {
            max_frame_payload: MAX_DATA_BODY_LEN as u32,
            max_single_stream_credit: MAX_SINGLE_STREAM_CREDIT as u32,
            max_bridge_outstanding_credit: MAX_BRIDGE_OUTSTANDING_CREDIT as u32,
            max_inflight_requests: MAX_INFLIGHT_REQUESTS as u32,
            max_control_queue_bytes: MAX_CONTROL_QUEUE_BYTES as u32,
            writer_lease_ttl_ms: DEFAULT_WRITER_TTL_MS,
            writer_renew_interval_ms: DEFAULT_WRITER_RENEW_MS,
            max_input_inflight_frames: MAX_INPUT_INFLIGHT_FRAMES as u32,
            max_input_inflight_bytes: MAX_INPUT_INFLIGHT_BYTES as u32,
            session_ring_bytes: DEFAULT_SESSION_RING_BYTES as u32,
        }
    }
}

/// 0x01 HELLO (C->S, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hello {
    pub major: u16,
    pub caps: Vec<String>,
}

/// 0x02 HELLO_OK (S->C, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HelloOk {
    /// Omitted unless both peers negotiated daemon_version_v1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_version: Option<String>,
    pub major: u16,
    pub caps: Vec<String>,
    pub bridge_id: Id128,
    pub daemon_instance: Id128,
    pub limits: NegotiatedLimits,
}

/// 0x03 LIST (C->S, stream 0, req_id != 0) — empty `{}` object (no pagination in major 2).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct List {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionLifecycle {
    Running,
    Exited,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExitSummary {
    pub final_cursor: Cursor,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionEntry {
    /// 仅在双方协商 foreground_agent_v1 后发送，不包含启动参数或路径。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground_agent: Option<ForegroundAgent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_status: Option<AgentStatus>,
    pub session_id: Id128,
    pub session_epoch: Id128,
    pub name: String,
    pub lifecycle: SessionLifecycle,
    pub geometry: Geometry,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_summary: Option<ExitSummary>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForegroundAgent {
    Codex,
    Claude,
    Agy,
    Gemini,
    OpenCode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    Ready,
    Busy,
    Working,
    Waiting,
    Done,
}

impl ForegroundAgent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::Claude => "claude",
            Self::Agy => "agy",
            Self::Gemini => "gemini",
            Self::OpenCode => "opencode",
        }
    }
}

/// 0x04 SESSIONS (S->C, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Sessions {
    pub entries: Vec<SessionEntry>,
}

/// Finite negotiated terminal profile for `CREATE` (no arbitrary commands or env dicts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalProfile {
    pub term: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colorterm: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
}

impl Default for TerminalProfile {
    fn default() -> Self {
        Self {
            term: "xterm-256color".into(),
            colorterm: Some("truecolor".into()),
            locale: None,
        }
    }
}

impl TerminalProfile {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.term.is_empty()
            || self.term.len() > 64
            || !self
                .term
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'+' | b'.'))
        {
            return Err(ProtocolError::InvalidField {
                field: "terminal_profile.term",
                detail: "invalid TERM value".into(),
            });
        }
        if let Some(ct) = &self.colorterm {
            if !matches!(ct.as_str(), "truecolor" | "24bit") {
                return Err(ProtocolError::InvalidField {
                    field: "terminal_profile.colorterm",
                    detail: "unsupported COLORTERM value".into(),
                });
            }
        }
        if let Some(loc) = &self.locale {
            if loc.is_empty()
                || loc.len() > 64
                || !loc
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'@'))
            {
                return Err(ProtocolError::InvalidField {
                    field: "terminal_profile.locale",
                    detail: "invalid locale value".into(),
                });
            }
        }
        Ok(())
    }
}

/// 0x05 CREATE (C->S, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Create {
    pub op_id: Id128,
    pub name: String,
    pub cols: u16,
    pub rows: u16,
    pub terminal_profile: TerminalProfile,
}

impl Create {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        validate_session_name(&self.name)?;
        Geometry::new(self.cols, self.rows).validate()?;
        self.terminal_profile.validate()?;
        Ok(())
    }
}

/// 0x06 CREATED (S->C, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Created {
    pub session_id: Id128,
    pub session_epoch: Id128,
    pub initial_cursor: Cursor,
    pub geometry: Geometry,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaselineKind {
    Initial,
    WarmMemory,
    TrustedCheckpoint,
    None,
}

/// 0x07 ATTACH (C->S, new stream_id > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attach {
    pub session_id: Id128,
    pub session_epoch: Id128,
    pub resume_cursor: Option<Cursor>,
    pub baseline_kind: BaselineKind,
    pub baseline_geometry: Option<Geometry>,
}

impl Attach {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if let Some(g) = self.baseline_geometry {
            g.validate()?;
        }
        match self.baseline_kind {
            BaselineKind::None => {
                if self.resume_cursor.is_some() {
                    return Err(ProtocolError::InvalidField {
                        field: "resume_cursor",
                        detail: "resume_cursor must be null when baseline_kind is none".into(),
                    });
                }
            }
            BaselineKind::Initial => {
                if let Some(c) = self.resume_cursor {
                    if c != Cursor::ZERO {
                        return Err(ProtocolError::InvalidField {
                            field: "resume_cursor",
                            detail: "initial baseline requires cursor (0, 0)".into(),
                        });
                    }
                }
            }
            BaselineKind::WarmMemory | BaselineKind::TrustedCheckpoint => {
                if self.resume_cursor.is_none() {
                    return Err(ProtocolError::InvalidField {
                        field: "resume_cursor",
                        detail: "warm/checkpoint baseline requires non-null resume_cursor".into(),
                    });
                }
            }
        }
        Ok(())
    }
}

/// 0x08 ATTACHED (S->C, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Attached {
    pub attachment_id: Id128,
    pub session_id: Id128,
    pub session_epoch: Id128,
    pub retained_from: Cursor,
    pub current: Cursor,
    pub geometry: Geometry,
    pub recovery_options: Vec<String>,
}

/// 0x09 REPLAY_BEGIN (S->C, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplayBegin {
    pub attachment_id: Id128,
    pub from: Cursor,
    pub cutover: Cursor,
    pub geometry_at_from: Geometry,
}

/// 0x0B RESIZE_EVENT (S->C, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResizeEvent {
    pub attachment_id: Id128,
    pub event_seq: CanonicalU64,
    pub output_offset: CanonicalU64,
    pub cols: u16,
    pub rows: u16,
}

/// 0x0C REPLAY_END (S->C, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplayEnd {
    pub attachment_id: Id128,
    pub cutover: Cursor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GapReason {
    EvictedFromRing,
    CursorNotAligned,
    NoTrustedBaseline,
    SlowConsumerOverflow,
}

/// 0x0D REPLAY_GAP (S->C, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReplayGap {
    pub attachment_id: Id128,
    pub requested: Option<Cursor>,
    pub retained_from: Cursor,
    pub current: Cursor,
    pub reason: GapReason,
}

/// 0x0E OUTPUT_ACK (C->S, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OutputAck {
    pub attachment_id: Id128,
    pub applied_cursor: Cursor,
}

/// 0x0F STREAM_CREDIT (C->S, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StreamCredit {
    pub attachment_id: Id128,
    pub credit_total: CanonicalU64,
}

/// 0x10 ACQUIRE_WRITER (C->S, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AcquireWriter {
    pub attachment_id: Id128,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prev_control_epoch: Option<CanonicalU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub takeover_token: Option<TakeoverToken>,
}

/// 0x11 LEASE (S->C, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Lease {
    pub attachment_id: Id128,
    pub control_epoch: CanonicalU64,
    pub ttl_ms: u32,
    pub takeover_token: TakeoverToken,
}

/// 0x12 RENEW_WRITER (C->S, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RenewWriter {
    pub attachment_id: Id128,
    pub control_epoch: CanonicalU64,
}

/// 0x13 RENEWED (S->C, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Renewed {
    pub attachment_id: Id128,
    pub control_epoch: CanonicalU64,
    pub ttl_ms: u32,
}

/// 0x14 RELEASE_WRITER (C->S, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReleaseWriter {
    pub attachment_id: Id128,
    pub control_epoch: CanonicalU64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevokeReason {
    Released,
    Expired,
    SelfTakeover,
    Detached,
    SessionExited,
}

/// 0x15 REVOKED (S->C, stream > 0, req_id == 0 for async or != 0 as response to RELEASE_WRITER)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Revoked {
    pub attachment_id: Id128,
    pub control_epoch: CanonicalU64,
    pub reason: RevokeReason,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputStatus {
    Written,
    Partial,
    Unknown,
    Rejected,
}

/// 0x17 INPUT_RESULT (S->C, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InputResult {
    pub input_id: CanonicalU64,
    pub status: InputStatus,
    pub written_bytes: Option<u32>,
}

/// 0x18 RESIZE (C->S, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resize {
    pub attachment_id: Id128,
    pub control_epoch: CanonicalU64,
    pub cols: u16,
    pub rows: u16,
}

impl Resize {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        Geometry::new(self.cols, self.rows).validate()
    }
}

/// 0x19 RESIZED (S->C, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Resized {
    pub attachment_id: Id128,
    pub changed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_seq: Option<CanonicalU64>,
    pub geometry: Geometry,
}

/// 0x1A DETACH (C->S, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Detach {
    pub attachment_id: Id128,
}

/// 0x1B DETACHED (S->C, stream > 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Detached {
    pub attachment_id: Id128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminationPolicy {
    Graceful,
    GracefulThenKill,
    ForceKill,
}

/// 0x1C TERMINATE (C->S, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Terminate {
    pub op_id: Id128,
    pub session_id: Id128,
    pub session_epoch: Id128,
    pub termination_policy: TerminationPolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TerminateOutcome {
    Accepted,
    Exited,
    Unknown,
}

/// 0x1D TERMINATE_RESULT (S->C, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminateResult {
    pub session_id: Id128,
    pub session_epoch: Id128,
    pub outcome: TerminateOutcome,
}

/// 0x1E EXIT (S->C, stream > 0, req_id == 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Exit {
    pub attachment_id: Id128,
    pub final_cursor: Cursor,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
}

/// 0x1F PING (bidirectional, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Ping {
    pub nonce: Id128,
}

/// 0x20 PONG (bidirectional, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pong {
    pub nonce: Id128,
}

/// All 18 canonical wire error codes from WIRE-SPEC §8.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorCode {
    MalformedFrame,
    UnsupportedVersion,
    MissingCapability,
    Unauthorized,
    StreamNotFound,
    SessionNotFound,
    EpochMismatch,
    WriterBusy,
    LeaseExpired,
    CreditViolation,
    ReplayGap,
    StateBaselineRequired,
    ResourceLimit,
    UnknownOperation,
    OperationConflict,
    UnsupportedPlatform,
    InstallRequired,
    InternalError,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorScope {
    Connection,
    Stream,
    Request,
}

/// 0x21 ERROR (bidirectional, stream 0 or > 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorPayload {
    pub code: ErrorCode,
    pub scope: ErrorScope,
    pub retryable: bool,
    pub detail: String,
}

impl ErrorPayload {
    pub const MAX_DETAIL_BYTES: usize = 512;

    pub fn new(
        code: ErrorCode,
        scope: ErrorScope,
        retryable: bool,
        detail: impl Into<String>,
    ) -> Self {
        let mut detail = detail.into();
        if detail.len() > Self::MAX_DETAIL_BYTES {
            let mut end = Self::MAX_DETAIL_BYTES;
            while !detail.is_char_boundary(end) {
                end -= 1;
            }
            detail.truncate(end);
        }
        Self {
            code,
            scope,
            retryable,
            detail,
        }
    }
}

/// 0x22 QUERY_OP (C->S, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QueryOp {
    pub op_id: Id128,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OpOutcome {
    InProgress,
    Created(Created),
    Terminated(TerminateResult),
}

/// 0x23 OP_RESULT (S->C, stream 0, req_id != 0)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OpResult {
    pub op_id: Id128,
    pub outcome: OpOutcome,
}

/// 0x24 SNAPSHOT_REQUEST (C->S, stream > 0, req_id != 0, gated by `remote_screen_v1`)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SnapshotRequest {
    pub attachment_id: Id128,
}

/// 0x26 SNAPSHOT_END (S->C, stream > 0, req_id != 0, gated by `remote_screen_v1`)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SnapshotEnd {
    pub attachment_id: Id128,
    pub cutover: Cursor,
    pub geometry: Geometry,
    pub total_bytes: u32,
    pub alt_screen: bool,
}

/// Typed union of all protocol messages (35 core + 3 `remote_screen_v1` extension).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Message {
    Hello(Hello),
    HelloOk(HelloOk),
    List(List),
    Sessions(Sessions),
    Create(Create),
    Created(Created),
    Attach(Attach),
    Attached(Attached),
    ReplayBegin(ReplayBegin),
    Data(DataPayload),
    ResizeEvent(ResizeEvent),
    ReplayEnd(ReplayEnd),
    ReplayGap(ReplayGap),
    OutputAck(OutputAck),
    StreamCredit(StreamCredit),
    AcquireWriter(AcquireWriter),
    Lease(Lease),
    RenewWriter(RenewWriter),
    Renewed(Renewed),
    ReleaseWriter(ReleaseWriter),
    Revoked(Revoked),
    AgentInput(InputPayload),
    Input(InputPayload),
    InputResult(InputResult),
    Resize(Resize),
    Resized(Resized),
    Detach(Detach),
    Detached(Detached),
    Terminate(Terminate),
    TerminateResult(TerminateResult),
    Exit(Exit),
    Ping(Ping),
    Pong(Pong),
    Error(ErrorPayload),
    QueryOp(QueryOp),
    OpResult(OpResult),
    SnapshotRequest(SnapshotRequest),
    SnapshotChunk(SnapshotChunkPayload),
    SnapshotEnd(SnapshotEnd),
}

impl Message {
    pub const fn kind(&self) -> FrameKind {
        match self {
            Self::Hello(_) => FrameKind::Hello,
            Self::HelloOk(_) => FrameKind::HelloOk,
            Self::List(_) => FrameKind::List,
            Self::Sessions(_) => FrameKind::Sessions,
            Self::Create(_) => FrameKind::Create,
            Self::Created(_) => FrameKind::Created,
            Self::Attach(_) => FrameKind::Attach,
            Self::Attached(_) => FrameKind::Attached,
            Self::ReplayBegin(_) => FrameKind::ReplayBegin,
            Self::Data(_) => FrameKind::Data,
            Self::ResizeEvent(_) => FrameKind::ResizeEvent,
            Self::ReplayEnd(_) => FrameKind::ReplayEnd,
            Self::ReplayGap(_) => FrameKind::ReplayGap,
            Self::OutputAck(_) => FrameKind::OutputAck,
            Self::StreamCredit(_) => FrameKind::StreamCredit,
            Self::AcquireWriter(_) => FrameKind::AcquireWriter,
            Self::Lease(_) => FrameKind::Lease,
            Self::RenewWriter(_) => FrameKind::RenewWriter,
            Self::Renewed(_) => FrameKind::Renewed,
            Self::ReleaseWriter(_) => FrameKind::ReleaseWriter,
            Self::Revoked(_) => FrameKind::Revoked,
            Self::AgentInput(_) => FrameKind::AgentInput,
            Self::Input(_) => FrameKind::Input,
            Self::InputResult(_) => FrameKind::InputResult,
            Self::Resize(_) => FrameKind::Resize,
            Self::Resized(_) => FrameKind::Resized,
            Self::Detach(_) => FrameKind::Detach,
            Self::Detached(_) => FrameKind::Detached,
            Self::Terminate(_) => FrameKind::Terminate,
            Self::TerminateResult(_) => FrameKind::TerminateResult,
            Self::Exit(_) => FrameKind::Exit,
            Self::Ping(_) => FrameKind::Ping,
            Self::Pong(_) => FrameKind::Pong,
            Self::Error(_) => FrameKind::Error,
            Self::QueryOp(_) => FrameKind::QueryOp,
            Self::OpResult(_) => FrameKind::OpResult,
            Self::SnapshotRequest(_) => FrameKind::SnapshotRequest,
            Self::SnapshotChunk(_) => FrameKind::SnapshotChunk,
            Self::SnapshotEnd(_) => FrameKind::SnapshotEnd,
        }
    }

    /// Encode this message into a validated `RawFrame`.
    pub fn to_raw_frame(&self, stream_id: u32, request_id: u64) -> Result<RawFrame, ProtocolError> {
        validate_header_rules(self.kind(), stream_id, request_id)?;
        let payload = match self {
            Self::Hello(m) => encode_strict_json(m)?,
            Self::HelloOk(m) => encode_strict_json(m)?,
            Self::List(m) => encode_strict_json(m)?,
            Self::Sessions(m) => encode_strict_json(m)?,
            Self::Create(m) => {
                m.validate()?;
                encode_strict_json(m)?
            }
            Self::Created(m) => encode_strict_json(m)?,
            Self::Attach(m) => {
                m.validate()?;
                encode_strict_json(m)?
            }
            Self::Attached(m) => encode_strict_json(m)?,
            Self::ReplayBegin(m) => encode_strict_json(m)?,
            Self::Data(m) => m.encode()?,
            Self::ResizeEvent(m) => {
                Geometry::new(m.cols, m.rows).validate()?;
                encode_strict_json(m)?
            }
            Self::ReplayEnd(m) => encode_strict_json(m)?,
            Self::ReplayGap(m) => encode_strict_json(m)?,
            Self::OutputAck(m) => encode_strict_json(m)?,
            Self::StreamCredit(m) => encode_strict_json(m)?,
            Self::AcquireWriter(m) => encode_strict_json(m)?,
            Self::Lease(m) => encode_strict_json(m)?,
            Self::RenewWriter(m) => encode_strict_json(m)?,
            Self::Renewed(m) => encode_strict_json(m)?,
            Self::ReleaseWriter(m) => encode_strict_json(m)?,
            Self::Revoked(m) => encode_strict_json(m)?,
            Self::Input(m) | Self::AgentInput(m) => m.encode()?,
            Self::InputResult(m) => encode_strict_json(m)?,
            Self::Resize(m) => {
                m.validate()?;
                encode_strict_json(m)?
            }
            Self::Resized(m) => encode_strict_json(m)?,
            Self::Detach(m) => encode_strict_json(m)?,
            Self::Detached(m) => encode_strict_json(m)?,
            Self::Terminate(m) => encode_strict_json(m)?,
            Self::TerminateResult(m) => encode_strict_json(m)?,
            Self::Exit(m) => encode_strict_json(m)?,
            Self::Ping(m) => encode_strict_json(m)?,
            Self::Pong(m) => encode_strict_json(m)?,
            Self::Error(m) => encode_strict_json(m)?,
            Self::QueryOp(m) => encode_strict_json(m)?,
            Self::OpResult(m) => encode_strict_json(m)?,
            Self::SnapshotRequest(m) => encode_strict_json(m)?,
            Self::SnapshotChunk(m) => m.encode()?,
            Self::SnapshotEnd(m) => {
                m.geometry.validate()?;
                encode_strict_json(m)?
            }
        };
        Ok(RawFrame::new(self.kind(), stream_id, request_id, payload))
    }

    /// Decode and validate a `RawFrame` into a typed `Message`.
    pub fn from_raw_frame(frame: &RawFrame) -> Result<Self, ProtocolError> {
        validate_header_rules(
            frame.header.kind,
            frame.header.stream_id,
            frame.header.request_id,
        )?;
        let p = &frame.payload;
        let msg = match frame.header.kind {
            FrameKind::Hello => Self::Hello(decode_strict_json(p)?),
            FrameKind::HelloOk => Self::HelloOk(decode_strict_json(p)?),
            FrameKind::List => Self::List(decode_strict_json(p)?),
            FrameKind::Sessions => Self::Sessions(decode_strict_json(p)?),
            FrameKind::Create => {
                let m: Create = decode_strict_json(p)?;
                m.validate()?;
                Self::Create(m)
            }
            FrameKind::Created => Self::Created(decode_strict_json(p)?),
            FrameKind::Attach => {
                let m: Attach = decode_strict_json(p)?;
                m.validate()?;
                Self::Attach(m)
            }
            FrameKind::Attached => Self::Attached(decode_strict_json(p)?),
            FrameKind::ReplayBegin => Self::ReplayBegin(decode_strict_json(p)?),
            FrameKind::Data => Self::Data(DataPayload::decode(p)?),
            FrameKind::ResizeEvent => {
                let m: ResizeEvent = decode_strict_json(p)?;
                Geometry::new(m.cols, m.rows).validate()?;
                Self::ResizeEvent(m)
            }
            FrameKind::ReplayEnd => Self::ReplayEnd(decode_strict_json(p)?),
            FrameKind::ReplayGap => Self::ReplayGap(decode_strict_json(p)?),
            FrameKind::OutputAck => Self::OutputAck(decode_strict_json(p)?),
            FrameKind::StreamCredit => Self::StreamCredit(decode_strict_json(p)?),
            FrameKind::AcquireWriter => Self::AcquireWriter(decode_strict_json(p)?),
            FrameKind::Lease => Self::Lease(decode_strict_json(p)?),
            FrameKind::RenewWriter => Self::RenewWriter(decode_strict_json(p)?),
            FrameKind::Renewed => Self::Renewed(decode_strict_json(p)?),
            FrameKind::ReleaseWriter => Self::ReleaseWriter(decode_strict_json(p)?),
            FrameKind::Revoked => Self::Revoked(decode_strict_json(p)?),
            FrameKind::AgentInput => Self::AgentInput(InputPayload::decode(p)?),
            FrameKind::Input => Self::Input(InputPayload::decode(p)?),
            FrameKind::InputResult => Self::InputResult(decode_strict_json(p)?),
            FrameKind::Resize => {
                let m: Resize = decode_strict_json(p)?;
                m.validate()?;
                Self::Resize(m)
            }
            FrameKind::Resized => Self::Resized(decode_strict_json(p)?),
            FrameKind::Detach => Self::Detach(decode_strict_json(p)?),
            FrameKind::Detached => Self::Detached(decode_strict_json(p)?),
            FrameKind::Terminate => Self::Terminate(decode_strict_json(p)?),
            FrameKind::TerminateResult => Self::TerminateResult(decode_strict_json(p)?),
            FrameKind::Exit => Self::Exit(decode_strict_json(p)?),
            FrameKind::Ping => Self::Ping(decode_strict_json(p)?),
            FrameKind::Pong => Self::Pong(decode_strict_json(p)?),
            FrameKind::Error => Self::Error(decode_strict_json(p)?),
            FrameKind::QueryOp => Self::QueryOp(decode_strict_json(p)?),
            FrameKind::OpResult => Self::OpResult(decode_strict_json(p)?),
            FrameKind::SnapshotRequest => Self::SnapshotRequest(decode_strict_json(p)?),
            FrameKind::SnapshotChunk => Self::SnapshotChunk(SnapshotChunkPayload::decode(p)?),
            FrameKind::SnapshotEnd => {
                let m: SnapshotEnd = decode_strict_json(p)?;
                m.geometry.validate()?;
                Self::SnapshotEnd(m)
            }
        };
        Ok(msg)
    }
}

/// Enforce stream_id (0 vs >0) and request_id (0 vs !=0) rules from WIRE-SPEC §4.
pub fn validate_header_rules(
    kind: FrameKind,
    stream_id: u32,
    request_id: u64,
) -> Result<(), ProtocolError> {
    let require_stream_zero = matches!(
        kind,
        FrameKind::Hello
            | FrameKind::HelloOk
            | FrameKind::List
            | FrameKind::Sessions
            | FrameKind::Create
            | FrameKind::Created
            | FrameKind::Terminate
            | FrameKind::TerminateResult
            | FrameKind::Ping
            | FrameKind::Pong
            | FrameKind::QueryOp
            | FrameKind::OpResult
    );
    let require_stream_nonzero = !require_stream_zero && kind != FrameKind::Error;

    if require_stream_zero && stream_id != 0 {
        return Err(ProtocolError::InvalidStreamId {
            kind: kind.as_str(),
            stream_id,
        });
    }
    if require_stream_nonzero && stream_id == 0 {
        return Err(ProtocolError::InvalidStreamId {
            kind: kind.as_str(),
            stream_id,
        });
    }

    match kind {
        // Strictly async events: request_id MUST be 0.
        FrameKind::ReplayBegin
        | FrameKind::Data
        | FrameKind::ResizeEvent
        | FrameKind::ReplayEnd
        | FrameKind::ReplayGap
        | FrameKind::OutputAck
        | FrameKind::StreamCredit
        | FrameKind::Exit
        | FrameKind::SnapshotChunk => {
            if request_id != 0 {
                return Err(ProtocolError::InvalidRequestId {
                    kind: kind.as_str(),
                    request_id,
                });
            }
        }
        // REVOKED and ERROR can be either async (0) or request-correlated (!=0).
        FrameKind::Revoked | FrameKind::Error => {}
        // All request / response pairs require non-zero request_id.
        _ => {
            if request_id == 0 {
                return Err(ProtocolError::InvalidRequestId {
                    kind: kind.as_str(),
                    request_id,
                });
            }
        }
    }

    Ok(())
}

/// Compute negotiated capability intersection and verify all `REQUIRED_CAPS` are present.
pub fn negotiate_capabilities(
    client_caps: &[String],
    server_caps: &[String],
) -> Result<Vec<String>, ProtocolError> {
    let mut intersection = Vec::new();
    for cap in client_caps {
        if server_caps.iter().any(|s| s == cap) && !intersection.iter().any(|x| x == cap) {
            intersection.push(cap.clone());
        }
    }
    for req in REQUIRED_CAPS {
        if !intersection.iter().any(|c| c == req) {
            return Err(ProtocolError::MissingCapability((*req).to_string()));
        }
    }
    Ok(intersection)
}
