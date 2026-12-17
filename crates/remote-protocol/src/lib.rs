//! Wire protocol v2 (`TSSESS02`), strict JSON/binary framing, flow control,
//! and deterministic reference state machines for TinySSH persistent sessions.
//!
//! Designed with **zero** UI, vault, desktop, or async runtime assumptions so
//! desktop, Linux daemon, and Batch-2 Android clients share the exact same crate.

pub mod agent;
#[cfg(feature = "async-client")]
pub mod client;
pub mod error;
pub mod flow;
pub mod frame;
pub mod id;
pub mod json_strict;
pub mod messages;
pub mod preface;
pub mod state;

/// Wire magic bytes (8-byte ASCII, no NUL).
pub const PREFACE_MAGIC: [u8; 8] = *b"TSSESS02";

/// Current wire protocol major version (independent of TinySSH product version).
pub const PROTOCOL_MAJOR: u16 = 2;
/// Minimum protocol major supported by this build (`N`..`N-1` window once stable N+1 ships).
pub const MIN_SUPPORTED_MAJOR: u16 = 2;
/// Maximum protocol major supported by this build.
pub const MAX_SUPPORTED_MAJOR: u16 = 2;

/// Maximum remote stdout prefix bytes scanned while aligning `TSSESS02 || handshake_nonce`.
pub const MAX_PREFACE_PREFIX_SCAN: usize = 8 * 1024;

/// Fixed frame header length following the 4-byte `len` prefix.
pub const FRAME_HEADER_LEN: usize = 16;
/// Maximum `len` field value: 16B header + 32B DATA/INPUT subheader + 65536B body.
pub const MAX_FRAME_LEN: usize = 65_584;
/// Maximum raw bytes carried in a single `DATA` or `INPUT` frame body.
pub const MAX_DATA_BODY_LEN: usize = 65_536;
/// Preferred chunk size for fair multi-stream multiplexing.
pub const PREFERRED_DATA_CHUNK_LEN: usize = 16 * 1024;

/// Strict JSON control payload limits (WIRE-SPEC §2).
pub const MAX_JSON_PAYLOAD_LEN: usize = 65_536;
pub const MAX_JSON_DEPTH: usize = 16;
pub const MAX_JSON_ARRAY_LEN: usize = 100;
pub const MAX_JSON_STRING_BYTES: usize = 4_096;
pub const MAX_SESSION_NAME_BYTES: usize = 128;

/// Terminal geometry bounds (WIRE-SPEC §4).
pub const MIN_COLS: u16 = 1;
pub const MAX_COLS: u16 = 512;
pub const MIN_ROWS: u16 = 1;
pub const MAX_ROWS: u16 = 256;

/// Flow control & control-plane bounds (WIRE-SPEC §0, §6).
pub const DEFAULT_SINGLE_STREAM_CREDIT_INITIAL: usize = 64 * 1024;
pub const MAX_SINGLE_STREAM_CREDIT: usize = 256 * 1024;
pub const MAX_BRIDGE_OUTSTANDING_CREDIT: usize = 4 * 1024 * 1024;
pub const MAX_INFLIGHT_REQUESTS: usize = 64;
pub const MAX_CONTROL_QUEUE_BYTES: usize = 256 * 1024;

/// Single-writer lease & pipelined input bounds (WIRE-SPEC §0, §7).
pub const DEFAULT_WRITER_TTL_MS: u32 = 15_000;
pub const DEFAULT_WRITER_RENEW_MS: u32 = 5_000;
pub const MAX_INPUT_INFLIGHT_FRAMES: usize = 16;
pub const MAX_INPUT_INFLIGHT_BYTES: usize = 64 * 1024;

/// Session ring, session table & op ledger defaults (WIRE-SPEC §0, §8, TDD §3).
pub const DEFAULT_SESSION_RING_BYTES: usize = 8 * 1024 * 1024;
pub const DEFAULT_UID_RING_BYTES: usize = 256 * 1024 * 1024;
pub const MAX_LIVE_SESSIONS: usize = 50;
pub const MAX_EXITED_SUMMARIES: usize = 50;
pub const DEFAULT_OP_LEDGER_CAP: usize = 4_096;
pub const DEFAULT_OP_LEDGER_TTL_SECS: u64 = 24 * 3_600;

/// Maximum total bytes accepted for a single Route B authoritative screen snapshot.
pub const MAX_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;

pub use error::ProtocolError;
pub use flow::{AdaptiveCreditController, CreditTracker, DrrScheduler};
pub use frame::{
    DataPayload, FrameDecoder, FrameHeader, FrameKind, InputPayload, RawFrame, SnapshotChunkPayload,
};
pub use id::{validate_session_name, CanonicalU64, Cursor, Geometry, Id128, TakeoverToken};
pub use messages::{
    negotiate_capabilities, ErrorCode, ErrorPayload, ErrorScope, Message, NegotiatedLimits,
    REQUIRED_CAPS,
};
pub use preface::{
    negotiate_major, AlignStatus, BoundedPrefixAligner, ClientPreface, ServerPreface, PREFACE_LEN,
};
pub use state::{
    AttachPlan, EventRing, InputPipelineWindow, LeaseGrant, OpBegin, OpLedger, PtyWriteOutcome,
    RevokeNotice, RingEvent, WriterError, WriterLeaseManager,
};
