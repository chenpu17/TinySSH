use std::collections::VecDeque;

use crate::error::ProtocolError;
use crate::id::Id128;
use crate::{FRAME_HEADER_LEN, MAX_DATA_BODY_LEN, MAX_FRAME_LEN};

/// All 35 message kinds defined in WIRE-SPEC v0.3 §4 (major 2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum FrameKind {
    Hello = 0x01,
    HelloOk = 0x02,
    List = 0x03,
    Sessions = 0x04,
    Create = 0x05,
    Created = 0x06,
    Attach = 0x07,
    Attached = 0x08,
    ReplayBegin = 0x09,
    Data = 0x0A,
    ResizeEvent = 0x0B,
    ReplayEnd = 0x0C,
    ReplayGap = 0x0D,
    OutputAck = 0x0E,
    StreamCredit = 0x0F,
    AcquireWriter = 0x10,
    Lease = 0x11,
    RenewWriter = 0x12,
    Renewed = 0x13,
    ReleaseWriter = 0x14,
    Revoked = 0x15,
    AgentInput = 0x28,
    Input = 0x16,
    InputResult = 0x17,
    Resize = 0x18,
    Resized = 0x19,
    Detach = 0x1A,
    Detached = 0x1B,
    Terminate = 0x1C,
    TerminateResult = 0x1D,
    Exit = 0x1E,
    Ping = 0x1F,
    Pong = 0x20,
    Error = 0x21,
    QueryOp = 0x22,
    OpResult = 0x23,
    /// Audited `remote_screen_v1` extension (Route B authoritative snapshot).
    SnapshotRequest = 0x24,
    SnapshotChunk = 0x25,
    SnapshotEnd = 0x26,
}

impl FrameKind {
    pub fn from_u8(v: u8) -> Result<Self, ProtocolError> {
        match v {
            0x01 => Ok(Self::Hello),
            0x02 => Ok(Self::HelloOk),
            0x03 => Ok(Self::List),
            0x04 => Ok(Self::Sessions),
            0x05 => Ok(Self::Create),
            0x06 => Ok(Self::Created),
            0x07 => Ok(Self::Attach),
            0x08 => Ok(Self::Attached),
            0x09 => Ok(Self::ReplayBegin),
            0x0A => Ok(Self::Data),
            0x0B => Ok(Self::ResizeEvent),
            0x0C => Ok(Self::ReplayEnd),
            0x0D => Ok(Self::ReplayGap),
            0x0E => Ok(Self::OutputAck),
            0x0F => Ok(Self::StreamCredit),
            0x10 => Ok(Self::AcquireWriter),
            0x11 => Ok(Self::Lease),
            0x12 => Ok(Self::RenewWriter),
            0x13 => Ok(Self::Renewed),
            0x14 => Ok(Self::ReleaseWriter),
            0x15 => Ok(Self::Revoked),
            0x28 => Ok(Self::AgentInput),
            0x16 => Ok(Self::Input),
            0x17 => Ok(Self::InputResult),
            0x18 => Ok(Self::Resize),
            0x19 => Ok(Self::Resized),
            0x1A => Ok(Self::Detach),
            0x1B => Ok(Self::Detached),
            0x1C => Ok(Self::Terminate),
            0x1D => Ok(Self::TerminateResult),
            0x1E => Ok(Self::Exit),
            0x1F => Ok(Self::Ping),
            0x20 => Ok(Self::Pong),
            0x21 => Ok(Self::Error),
            0x22 => Ok(Self::QueryOp),
            0x23 => Ok(Self::OpResult),
            0x24 => Ok(Self::SnapshotRequest),
            0x25 => Ok(Self::SnapshotChunk),
            0x26 => Ok(Self::SnapshotEnd),
            other => Err(ProtocolError::UnknownFrameKind { kind: other }),
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hello => "HELLO",
            Self::HelloOk => "HELLO_OK",
            Self::List => "LIST",
            Self::Sessions => "SESSIONS",
            Self::Create => "CREATE",
            Self::Created => "CREATED",
            Self::Attach => "ATTACH",
            Self::Attached => "ATTACHED",
            Self::ReplayBegin => "REPLAY_BEGIN",
            Self::Data => "DATA",
            Self::ResizeEvent => "RESIZE_EVENT",
            Self::ReplayEnd => "REPLAY_END",
            Self::ReplayGap => "REPLAY_GAP",
            Self::OutputAck => "OUTPUT_ACK",
            Self::StreamCredit => "STREAM_CREDIT",
            Self::AcquireWriter => "ACQUIRE_WRITER",
            Self::Lease => "LEASE",
            Self::RenewWriter => "RENEW_WRITER",
            Self::Renewed => "RENEWED",
            Self::ReleaseWriter => "RELEASE_WRITER",
            Self::Revoked => "REVOKED",
            Self::AgentInput => "AGENT_INPUT",
            Self::Input => "INPUT",
            Self::InputResult => "INPUT_RESULT",
            Self::Resize => "RESIZE",
            Self::Resized => "RESIZED",
            Self::Detach => "DETACH",
            Self::Detached => "DETACHED",
            Self::Terminate => "TERMINATE",
            Self::TerminateResult => "TERMINATE_RESULT",
            Self::Exit => "EXIT",
            Self::Ping => "PING",
            Self::Pong => "PONG",
            Self::Error => "ERROR",
            Self::QueryOp => "QUERY_OP",
            Self::OpResult => "OP_RESULT",
            Self::SnapshotRequest => "SNAPSHOT_REQUEST",
            Self::SnapshotChunk => "SNAPSHOT_CHUNK",
            Self::SnapshotEnd => "SNAPSHOT_END",
        }
    }

    /// Whether this frame kind is charged against `STREAM_CREDIT` (WIRE-SPEC §6).
    pub const fn consumes_stream_credit(self) -> bool {
        matches!(self, Self::Data | Self::ResizeEvent)
    }
}

/// 16-byte binary header immediately following the 4-byte `len` prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameHeader {
    pub kind: FrameKind,
    pub flags: u8,
    pub reserved: u16,
    pub stream_id: u32,
    pub request_id: u64,
}

impl FrameHeader {
    pub const fn new(kind: FrameKind, stream_id: u32, request_id: u64) -> Self {
        Self {
            kind,
            flags: 0,
            reserved: 0,
            stream_id,
            request_id,
        }
    }
}

/// Length-prefixed raw frame on the wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawFrame {
    pub header: FrameHeader,
    pub payload: Vec<u8>,
}

impl RawFrame {
    pub fn new(kind: FrameKind, stream_id: u32, request_id: u64, payload: Vec<u8>) -> Self {
        Self {
            header: FrameHeader::new(kind, stream_id, request_id),
            payload,
        }
    }

    /// Total encoded wire length including the 4-byte `len` prefix.
    /// Used as the exact cost charged to `STREAM_CREDIT` for DATA / RESIZE_EVENT.
    pub fn encoded_len(&self) -> usize {
        4 + FRAME_HEADER_LEN + self.payload.len()
    }

    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        if self.header.flags != 0 {
            return Err(ProtocolError::NonZeroFlags {
                flags: self.header.flags,
            });
        }
        if self.header.reserved != 0 {
            return Err(ProtocolError::NonZeroReserved {
                reserved: self.header.reserved,
            });
        }
        let body_len = FRAME_HEADER_LEN.checked_add(self.payload.len()).ok_or(
            ProtocolError::FrameLengthOutOfRange {
                len: u32::MAX,
                min: FRAME_HEADER_LEN as u32,
                max: MAX_FRAME_LEN as u32,
            },
        )?;
        if body_len < FRAME_HEADER_LEN || body_len > MAX_FRAME_LEN {
            return Err(ProtocolError::FrameLengthOutOfRange {
                len: body_len as u32,
                min: FRAME_HEADER_LEN as u32,
                max: MAX_FRAME_LEN as u32,
            });
        }

        let mut out = Vec::with_capacity(4 + body_len);
        out.extend_from_slice(&(body_len as u32).to_be_bytes());
        out.push(self.header.kind as u8);
        out.push(self.header.flags);
        out.extend_from_slice(&self.header.reserved.to_be_bytes());
        out.extend_from_slice(&self.header.stream_id.to_be_bytes());
        out.extend_from_slice(&self.header.request_id.to_be_bytes());
        out.extend_from_slice(&self.payload);
        Ok(out)
    }

    pub fn decode_single(bytes: &[u8]) -> Result<Self, ProtocolError> {
        let mut dec = FrameDecoder::new();
        dec.push(bytes)?;
        let frame = dec
            .next_frame()
            .ok_or_else(|| ProtocolError::InvalidField {
                field: "frame",
                detail: "incomplete frame".into(),
            })?;
        if !dec.is_empty() {
            return Err(ProtocolError::InvalidField {
                field: "frame",
                detail: "trailing bytes after single frame".into(),
            });
        }
        Ok(frame)
    }
}

/// Incremental streaming frame decoder supporting arbitrary 1-byte fragmentation and coalesced frames.
///
/// Validates `len` in `[16, 65584]` BEFORE allocating frame payload memory, and rejects
/// unknown kinds and non-zero `flags`/`reserved` immediately.
#[derive(Debug, Default)]
pub struct FrameDecoder {
    buf: Vec<u8>,
    ready: VecDeque<RawFrame>,
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty() && self.ready.is_empty()
    }

    pub fn buffered_bytes(&self) -> usize {
        self.buf.len()
    }

    pub fn next_frame(&mut self) -> Option<RawFrame> {
        self.ready.pop_front()
    }

    /// Feed arbitrary bytes into the decoder, extracting all complete frames.
    pub fn push(&mut self, chunk: &[u8]) -> Result<(), ProtocolError> {
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }

        loop {
            if self.buf.len() < 4 {
                break;
            }
            let len = u32::from_be_bytes([self.buf[0], self.buf[1], self.buf[2], self.buf[3]]);
            if (len as usize) < FRAME_HEADER_LEN || (len as usize) > MAX_FRAME_LEN {
                self.buf.clear();
                return Err(ProtocolError::FrameLengthOutOfRange {
                    len,
                    min: FRAME_HEADER_LEN as u32,
                    max: MAX_FRAME_LEN as u32,
                });
            }

            // Validate header eagerly once the first 20 bytes are present.
            if self.buf.len() >= 4 + FRAME_HEADER_LEN {
                let kind = FrameKind::from_u8(self.buf[4])?;
                let flags = self.buf[5];
                if flags != 0 {
                    self.buf.clear();
                    return Err(ProtocolError::NonZeroFlags { flags });
                }
                let reserved = u16::from_be_bytes([self.buf[6], self.buf[7]]);
                if reserved != 0 {
                    self.buf.clear();
                    return Err(ProtocolError::NonZeroReserved { reserved });
                }

                let total_len = 4 + (len as usize);
                if self.buf.len() < total_len {
                    break;
                }

                let stream_id =
                    u32::from_be_bytes([self.buf[8], self.buf[9], self.buf[10], self.buf[11]]);
                let request_id = u64::from_be_bytes([
                    self.buf[12],
                    self.buf[13],
                    self.buf[14],
                    self.buf[15],
                    self.buf[16],
                    self.buf[17],
                    self.buf[18],
                    self.buf[19],
                ]);
                let payload = self.buf[20..total_len].to_vec();
                self.buf.drain(..total_len);
                self.ready.push_back(RawFrame {
                    header: FrameHeader {
                        kind,
                        flags,
                        reserved,
                        stream_id,
                        request_id,
                    },
                    payload,
                });
            } else {
                break;
            }
        }
        Ok(())
    }
}

/// Binary payload for `DATA` (0x0A):
/// `attachment_id(16) || event_seq(u64 BE) || output_offset(u64 BE) || bytes(1..=65536)`
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DataPayload {
    pub attachment_id: Id128,
    pub event_seq: u64,
    pub output_offset: u64,
    pub data: Vec<u8>,
}

impl DataPayload {
    pub const SUBHEADER_LEN: usize = 32;

    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        if self.data.is_empty() || self.data.len() > MAX_DATA_BODY_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "DATA",
                detail: format!(
                    "DATA body length {} must be in 1..={}",
                    self.data.len(),
                    MAX_DATA_BODY_LEN
                ),
            });
        }
        let mut out = Vec::with_capacity(Self::SUBHEADER_LEN + self.data.len());
        out.extend_from_slice(self.attachment_id.as_bytes());
        out.extend_from_slice(&self.event_seq.to_be_bytes());
        out.extend_from_slice(&self.output_offset.to_be_bytes());
        out.extend_from_slice(&self.data);
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, ProtocolError> {
        if bytes.len() <= Self::SUBHEADER_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "DATA",
                detail: format!(
                    "DATA payload length {} must be > {}",
                    bytes.len(),
                    Self::SUBHEADER_LEN
                ),
            });
        }
        let body_len = bytes.len() - Self::SUBHEADER_LEN;
        if body_len > MAX_DATA_BODY_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "DATA",
                detail: format!("DATA body length {body_len} exceeds {MAX_DATA_BODY_LEN}"),
            });
        }
        let mut id = [0u8; 16];
        id.copy_from_slice(&bytes[0..16]);
        let event_seq = u64::from_be_bytes(bytes[16..24].try_into().unwrap());
        let output_offset = u64::from_be_bytes(bytes[24..32].try_into().unwrap());
        Ok(Self {
            attachment_id: Id128::from_bytes(id),
            event_seq,
            output_offset,
            data: bytes[32..].to_vec(),
        })
    }
}

/// Binary payload for `INPUT` (0x16):
/// `attachment_id(16) || control_epoch(u64 BE) || input_id(u64 BE) || bytes(1..=65536)`
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputPayload {
    pub attachment_id: Id128,
    pub control_epoch: u64,
    pub input_id: u64,
    pub data: Vec<u8>,
}

impl InputPayload {
    pub const SUBHEADER_LEN: usize = 32;

    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        if self.input_id == 0 {
            return Err(ProtocolError::InvalidField {
                field: "input_id",
                detail: "input_id must start at 1 (non-zero)".into(),
            });
        }
        if self.data.is_empty() || self.data.len() > MAX_DATA_BODY_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "INPUT",
                detail: format!(
                    "INPUT body length {} must be in 1..={}",
                    self.data.len(),
                    MAX_DATA_BODY_LEN
                ),
            });
        }
        let mut out = Vec::with_capacity(Self::SUBHEADER_LEN + self.data.len());
        out.extend_from_slice(self.attachment_id.as_bytes());
        out.extend_from_slice(&self.control_epoch.to_be_bytes());
        out.extend_from_slice(&self.input_id.to_be_bytes());
        out.extend_from_slice(&self.data);
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, ProtocolError> {
        if bytes.len() <= Self::SUBHEADER_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "INPUT",
                detail: format!(
                    "INPUT payload length {} must be > {}",
                    bytes.len(),
                    Self::SUBHEADER_LEN
                ),
            });
        }
        let body_len = bytes.len() - Self::SUBHEADER_LEN;
        if body_len > MAX_DATA_BODY_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "INPUT",
                detail: format!("INPUT body length {body_len} exceeds {MAX_DATA_BODY_LEN}"),
            });
        }
        let mut id = [0u8; 16];
        id.copy_from_slice(&bytes[0..16]);
        let control_epoch = u64::from_be_bytes(bytes[16..24].try_into().unwrap());
        let input_id = u64::from_be_bytes(bytes[24..32].try_into().unwrap());
        if input_id == 0 {
            return Err(ProtocolError::InvalidField {
                field: "input_id",
                detail: "input_id must be >= 1".into(),
            });
        }
        Ok(Self {
            attachment_id: Id128::from_bytes(id),
            control_epoch,
            input_id,
            data: bytes[32..].to_vec(),
        })
    }
}

/// Binary payload for `SNAPSHOT_CHUNK` (0x25, gated by `remote_screen_v1`):
/// `attachment_id(16) || chunk_index(u32 BE) || total_bytes(u32 BE) || bytes(1..=65536)`
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotChunkPayload {
    pub attachment_id: Id128,
    pub chunk_index: u32,
    pub total_bytes: u32,
    pub data: Vec<u8>,
}

impl SnapshotChunkPayload {
    pub const SUBHEADER_LEN: usize = 24;

    pub fn encode(&self) -> Result<Vec<u8>, ProtocolError> {
        if self.data.is_empty() || self.data.len() > MAX_DATA_BODY_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "SNAPSHOT_CHUNK",
                detail: format!(
                    "SNAPSHOT_CHUNK body length {} must be in 1..={}",
                    self.data.len(),
                    MAX_DATA_BODY_LEN
                ),
            });
        }
        let mut out = Vec::with_capacity(Self::SUBHEADER_LEN + self.data.len());
        out.extend_from_slice(self.attachment_id.as_bytes());
        out.extend_from_slice(&self.chunk_index.to_be_bytes());
        out.extend_from_slice(&self.total_bytes.to_be_bytes());
        out.extend_from_slice(&self.data);
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, ProtocolError> {
        if bytes.len() <= Self::SUBHEADER_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "SNAPSHOT_CHUNK",
                detail: format!(
                    "SNAPSHOT_CHUNK payload length {} must be > {}",
                    bytes.len(),
                    Self::SUBHEADER_LEN
                ),
            });
        }
        let body_len = bytes.len() - Self::SUBHEADER_LEN;
        if body_len > MAX_DATA_BODY_LEN {
            return Err(ProtocolError::MalformedBinaryPayload {
                kind: "SNAPSHOT_CHUNK",
                detail: format!(
                    "SNAPSHOT_CHUNK body length {body_len} exceeds {MAX_DATA_BODY_LEN}"
                ),
            });
        }
        let mut id = [0u8; 16];
        id.copy_from_slice(&bytes[0..16]);
        let chunk_index = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
        let total_bytes = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
        Ok(Self {
            attachment_id: Id128::from_bytes(id),
            chunk_index,
            total_bytes,
            data: bytes[24..].to_vec(),
        })
    }
}
