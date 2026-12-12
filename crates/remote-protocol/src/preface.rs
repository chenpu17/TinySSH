use rand::RngCore;

use crate::error::ProtocolError;
use crate::{MAX_PREFACE_PREFIX_SCAN, MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR, PREFACE_MAGIC};

/// Fixed byte length of both client and server prefaces.
pub const PREFACE_LEN: usize = 32;

/// Client-to-server preface sent over stdin (never in exec argv).
///
/// Layout (32 bytes):
/// - `[0..8]`: ASCII magic `"TSSESS02"`
/// - `[8..10]`: `min_major` (u16 BE)
/// - `[10..12]`: `max_major` (u16 BE)
/// - `[12..16]`: `reserved` (u32 BE, must be 0)
/// - `[16..32]`: `handshake_nonce` (16 CSPRNG bytes)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientPreface {
    pub min_major: u16,
    pub max_major: u16,
    pub nonce: [u8; 16],
}

impl ClientPreface {
    pub fn new_random(min_major: u16, max_major: u16) -> Result<Self, ProtocolError> {
        if min_major == 0 || min_major > max_major {
            return Err(ProtocolError::InvalidMajorRange {
                min: min_major,
                max: max_major,
            });
        }
        let mut nonce = [0u8; 16];
        rand::rng().fill_bytes(&mut nonce);
        Ok(Self {
            min_major,
            max_major,
            nonce,
        })
    }

    pub fn default_random() -> Self {
        Self::new_random(MIN_SUPPORTED_MAJOR, MAX_SUPPORTED_MAJOR)
            .expect("default supported major range is valid")
    }

    pub fn encode(&self) -> Result<[u8; PREFACE_LEN], ProtocolError> {
        if self.min_major == 0 || self.min_major > self.max_major {
            return Err(ProtocolError::InvalidMajorRange {
                min: self.min_major,
                max: self.max_major,
            });
        }
        let mut out = [0u8; PREFACE_LEN];
        out[0..8].copy_from_slice(&PREFACE_MAGIC);
        out[8..10].copy_from_slice(&self.min_major.to_be_bytes());
        out[10..12].copy_from_slice(&self.max_major.to_be_bytes());
        // out[12..16] = 0 (reserved)
        out[16..32].copy_from_slice(&self.nonce);
        Ok(out)
    }

    pub fn decode(bytes: &[u8; PREFACE_LEN]) -> Result<Self, ProtocolError> {
        if bytes[0..8] != PREFACE_MAGIC {
            return Err(ProtocolError::InvalidMagic);
        }
        let min_major = u16::from_be_bytes([bytes[8], bytes[9]]);
        let max_major = u16::from_be_bytes([bytes[10], bytes[11]]);
        let reserved = u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
        if reserved != 0 {
            return Err(ProtocolError::InvalidPrefaceReserved);
        }
        if min_major == 0 || min_major > max_major {
            return Err(ProtocolError::InvalidMajorRange {
                min: min_major,
                max: max_major,
            });
        }
        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(&bytes[16..32]);
        Ok(Self {
            min_major,
            max_major,
            nonce,
        })
    }
}

/// Server-to-client preface sent over stdout after validating `ClientPreface`.
///
/// Layout (32 bytes):
/// - `[0..8]`: ASCII magic `"TSSESS02"`
/// - `[8..24]`: echoed `handshake_nonce` (16 bytes)
/// - `[24..26]`: `min_major` (u16 BE)
/// - `[26..28]`: `max_major` (u16 BE)
/// - `[28..32]`: `reserved` (u32 BE, must be 0)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServerPreface {
    pub nonce: [u8; 16],
    pub min_major: u16,
    pub max_major: u16,
}

impl ServerPreface {
    pub fn encode(&self) -> Result<[u8; PREFACE_LEN], ProtocolError> {
        if self.min_major == 0 || self.min_major > self.max_major {
            return Err(ProtocolError::InvalidMajorRange {
                min: self.min_major,
                max: self.max_major,
            });
        }
        let mut out = [0u8; PREFACE_LEN];
        out[0..8].copy_from_slice(&PREFACE_MAGIC);
        out[8..24].copy_from_slice(&self.nonce);
        out[24..26].copy_from_slice(&self.min_major.to_be_bytes());
        out[26..28].copy_from_slice(&self.max_major.to_be_bytes());
        // out[28..32] = 0 (reserved)
        Ok(out)
    }

    pub fn decode(bytes: &[u8; PREFACE_LEN]) -> Result<Self, ProtocolError> {
        if bytes[0..8] != PREFACE_MAGIC {
            return Err(ProtocolError::InvalidMagic);
        }
        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(&bytes[8..24]);
        let min_major = u16::from_be_bytes([bytes[24], bytes[25]]);
        let max_major = u16::from_be_bytes([bytes[26], bytes[27]]);
        let reserved = u32::from_be_bytes([bytes[28], bytes[29], bytes[30], bytes[31]]);
        if reserved != 0 {
            return Err(ProtocolError::InvalidPrefaceReserved);
        }
        if min_major == 0 || min_major > max_major {
            return Err(ProtocolError::InvalidMajorRange {
                min: min_major,
                max: max_major,
            });
        }
        Ok(Self {
            nonce,
            min_major,
            max_major,
        })
    }
}

/// Select the highest mutually supported protocol major version.
pub fn negotiate_major(
    client_min: u16,
    client_max: u16,
    server_min: u16,
    server_max: u16,
) -> Result<u16, ProtocolError> {
    if client_min == 0 || client_min > client_max {
        return Err(ProtocolError::InvalidMajorRange {
            min: client_min,
            max: client_max,
        });
    }
    if server_min == 0 || server_min > server_max {
        return Err(ProtocolError::InvalidMajorRange {
            min: server_min,
            max: server_max,
        });
    }
    let lo = client_min.max(server_min);
    let hi = client_max.min(server_max);
    if lo > hi {
        return Err(ProtocolError::UnsupportedVersion {
            client_min,
            client_max,
            server_min,
            server_max,
        });
    }
    Ok(hi)
}

/// Result of feeding bytes into `BoundedPrefixAligner`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AlignStatus {
    /// Need more bytes from stdout.
    NeedMore,
    /// Successfully aligned and validated `ServerPreface`.
    Aligned {
        preface: ServerPreface,
        /// Count of noisy stdout bytes skipped before the preface (sanitized diagnostic only).
        skipped_prefix_bytes: usize,
        /// Remaining bytes in the chunk immediately following the 32-byte server preface.
        trailing_bytes: Vec<u8>,
    },
}

/// Stateful streaming aligner that locates `TSSESS02 || handshake_nonce` within at most
/// `max_prefix_bytes` (default 8 KiB) of noisy remote stdout (e.g. `.bashrc`/`.zshenv` pollution).
///
/// Guarantees:
/// - Handles arbitrary 1-byte or multi-kilobyte chunk splits.
/// - Never matches a forged magic without the exact 128-bit `handshake_nonce`.
/// - Fails immediately once skipped prefix exceeds `max_prefix_bytes`.
#[derive(Debug, Clone)]
pub struct BoundedPrefixAligner {
    marker: [u8; 24],
    max_prefix_bytes: usize,
    buf: Vec<u8>,
    discarded_prefix: usize,
    marker_found_at: Option<usize>,
    done: bool,
}

impl BoundedPrefixAligner {
    pub fn new(expected_nonce: [u8; 16]) -> Self {
        Self::with_limit(expected_nonce, MAX_PREFACE_PREFIX_SCAN)
    }

    pub fn with_limit(expected_nonce: [u8; 16], max_prefix_bytes: usize) -> Self {
        let mut marker = [0u8; 24];
        marker[0..8].copy_from_slice(&PREFACE_MAGIC);
        marker[8..24].copy_from_slice(&expected_nonce);
        Self {
            marker,
            max_prefix_bytes,
            buf: Vec::with_capacity(256),
            discarded_prefix: 0,
            marker_found_at: None,
            done: false,
        }
    }

    pub fn feed(&mut self, chunk: &[u8]) -> Result<AlignStatus, ProtocolError> {
        if self.done {
            return Err(ProtocolError::InvalidField {
                field: "preface",
                detail: "aligner already completed".into(),
            });
        }
        if !chunk.is_empty() {
            self.buf.extend_from_slice(chunk);
        }

        if self.marker_found_at.is_none() {
            if let Some(pos) = find_subslice(&self.buf, &self.marker) {
                let total_skipped = self.discarded_prefix + pos;
                if total_skipped > self.max_prefix_bytes {
                    return Err(ProtocolError::PrefacePrefixExceeded {
                        limit: self.max_prefix_bytes,
                    });
                }
                self.marker_found_at = Some(pos);
            } else {
                // Keep at most 23 trailing bytes in case the 24-byte marker spans chunk boundaries.
                if self.buf.len() >= self.marker.len() {
                    let drop_len = self.buf.len() - (self.marker.len() - 1);
                    self.buf.drain(..drop_len);
                    self.discarded_prefix += drop_len;
                }
                if self.discarded_prefix > self.max_prefix_bytes {
                    return Err(ProtocolError::PrefacePrefixExceeded {
                        limit: self.max_prefix_bytes,
                    });
                }
                return Ok(AlignStatus::NeedMore);
            }
        }

        let pos = self.marker_found_at.expect("marker found");
        if self.buf.len() < pos + PREFACE_LEN {
            return Ok(AlignStatus::NeedMore);
        }

        let mut raw = [0u8; PREFACE_LEN];
        raw.copy_from_slice(&self.buf[pos..pos + PREFACE_LEN]);
        let preface = ServerPreface::decode(&raw)?;
        let skipped_prefix_bytes = self.discarded_prefix + pos;
        let trailing_bytes = self.buf[pos + PREFACE_LEN..].to_vec();
        self.buf.clear();
        self.done = true;

        Ok(AlignStatus::Aligned {
            preface,
            skipped_prefix_bytes,
            trailing_bytes,
        })
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}
