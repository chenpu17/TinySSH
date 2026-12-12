use thiserror::Error;

use crate::messages::{ErrorCode, ErrorScope};

/// Protocol-level errors for framing, preface alignment, JSON validation,
/// flow control, and state-machine invariants.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ProtocolError {
    #[error("invalid preface magic")]
    InvalidMagic,

    #[error("non-zero reserved field in preface")]
    InvalidPrefaceReserved,

    #[error("invalid major version range: min={min}, max={max}")]
    InvalidMajorRange { min: u16, max: u16 },

    #[error("unsupported protocol major version: client={client_min}..={client_max}, server={server_min}..={server_max}")]
    UnsupportedVersion {
        client_min: u16,
        client_max: u16,
        server_min: u16,
        server_max: u16,
    },

    #[error("remote stdout exceeded bounded prefix alignment limit ({limit} bytes) before valid preface")]
    PrefacePrefixExceeded { limit: usize },

    #[error("preface truncated or stream closed before alignment")]
    PrefaceTruncated,

    #[error("frame length {len} outside valid range [{min}, {max}]")]
    FrameLengthOutOfRange { len: u32, min: u32, max: u32 },

    #[error("non-zero frame flags: 0x{flags:02x}")]
    NonZeroFlags { flags: u8 },

    #[error("non-zero frame reserved field: 0x{reserved:04x}")]
    NonZeroReserved { reserved: u16 },

    #[error("unknown frame kind: 0x{kind:02x}")]
    UnknownFrameKind { kind: u8 },

    #[error("malformed binary payload for {kind}: {detail}")]
    MalformedBinaryPayload { kind: &'static str, detail: String },

    #[error("invalid JSON payload: {0}")]
    InvalidJson(String),

    #[error("invalid field value ({field}): {detail}")]
    InvalidField { field: &'static str, detail: String },

    #[error("invalid stream_id {stream_id} for frame kind {kind}")]
    InvalidStreamId { kind: &'static str, stream_id: u32 },

    #[error("invalid request_id {request_id} for frame kind {kind}")]
    InvalidRequestId { kind: &'static str, request_id: u64 },

    #[error("missing required capability: {0}")]
    MissingCapability(String),

    #[error("credit violation: {0}")]
    CreditViolation(String),

    #[error("resource limit exceeded: {0}")]
    ResourceLimit(String),
}

impl ProtocolError {
    /// Map protocol error to canonical wire `ErrorCode`.
    pub fn wire_code(&self) -> ErrorCode {
        match self {
            ProtocolError::UnsupportedVersion { .. } | ProtocolError::InvalidMajorRange { .. } => {
                ErrorCode::UnsupportedVersion
            }
            ProtocolError::MissingCapability(_) => ErrorCode::MissingCapability,
            ProtocolError::CreditViolation(_) => ErrorCode::CreditViolation,
            ProtocolError::ResourceLimit(_) => ErrorCode::ResourceLimit,
            _ => ErrorCode::MalformedFrame,
        }
    }

    /// Whether this error invalidates the entire bridge connection vs a single stream.
    pub fn scope(&self) -> ErrorScope {
        match self {
            ProtocolError::CreditViolation(_) => ErrorScope::Stream,
            _ => ErrorScope::Connection,
        }
    }
}
