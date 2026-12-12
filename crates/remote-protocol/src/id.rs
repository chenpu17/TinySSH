use std::fmt;
use std::str::FromStr;

use rand::RngCore;
use serde::{de, Deserialize, Deserializer, Serialize, Serializer};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::ProtocolError;
use crate::{MAX_COLS, MAX_ROWS, MAX_SESSION_NAME_BYTES, MIN_COLS, MIN_ROWS};

/// 128-bit random identifier encoded as 16 raw bytes in binary frames
/// and strictly lowercase 32-character hex in JSON control frames.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Id128(pub [u8; 16]);

impl Id128 {
    pub const ZERO: Self = Self([0u8; 16]);

    pub fn random() -> Self {
        let mut buf = [0u8; 16];
        rand::rng().fill_bytes(&mut buf);
        Self(buf)
    }

    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    pub fn to_hex(&self) -> String {
        hex::encode(self.0)
    }

    pub fn parse_strict_hex(s: &str) -> Result<Self, ProtocolError> {
        if s.len() != 32 {
            return Err(ProtocolError::InvalidField {
                field: "id128",
                detail: format!("expected 32 lowercase hex chars, got length {}", s.len()),
            });
        }
        if !s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(ProtocolError::InvalidField {
                field: "id128",
                detail: "id128 must be strictly lowercase hex [0-9a-f]".into(),
            });
        }
        let mut out = [0u8; 16];
        hex::decode_to_slice(s, &mut out).map_err(|e| ProtocolError::InvalidField {
            field: "id128",
            detail: e.to_string(),
        })?;
        Ok(Self(out))
    }
}

impl fmt::Display for Id128 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_hex())
    }
}

impl fmt::Debug for Id128 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Id128({})", self.to_hex())
    }
}

impl FromStr for Id128 {
    type Err = ProtocolError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::parse_strict_hex(s)
    }
}

impl Serialize for Id128 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.to_hex())
    }
}

impl<'de> Deserialize<'de> for Id128 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct IdVisitor;
        impl<'de> de::Visitor<'de> for IdVisitor {
            type Value = Id128;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a 32-character lowercase hex string")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                Id128::parse_strict_hex(v).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(IdVisitor)
    }
}

/// One-time 128-bit memory-only token issued in `LEASE` for same-instance writer self-takeover.
///
/// Never persisted to disk or vault; compared strictly in constant time and zeroized on drop.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct TakeoverToken([u8; 16]);

impl TakeoverToken {
    pub fn random() -> Self {
        let mut buf = [0u8; 16];
        rand::rng().fill_bytes(&mut buf);
        Self(buf)
    }

    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }

    /// Constant-time equality comparison across all 16 bytes.
    pub fn ct_eq(&self, other: &Self) -> bool {
        let mut diff: u8 = 0;
        for i in 0..16 {
            // Use black_box to prevent compiler short-circuiting.
            diff |= std::hint::black_box(self.0[i] ^ other.0[i]);
        }
        std::hint::black_box(diff) == 0
    }
}

impl PartialEq for TakeoverToken {
    fn eq(&self, other: &Self) -> bool {
        self.ct_eq(other)
    }
}

impl Eq for TakeoverToken {}

impl fmt::Debug for TakeoverToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("TakeoverToken([REDACTED])")
    }
}

impl Serialize for TakeoverToken {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&hex::encode(self.0))
    }
}

impl<'de> Deserialize<'de> for TakeoverToken {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let id = Id128::deserialize(deserializer)?;
        Ok(Self(id.0))
    }
}

/// Unsigned 64-bit integer encoded in JSON as a canonical unsigned decimal string
/// (`"0"` or `[1-9][0-9]*`). Rejects JSON numbers, signs, leading zeros, whitespace, and overflow.
#[derive(Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CanonicalU64(pub u64);

impl CanonicalU64 {
    pub const ZERO: Self = Self(0);

    pub const fn value(self) -> u64 {
        self.0
    }

    pub fn parse_canonical(s: &str) -> Result<Self, ProtocolError> {
        if s.is_empty() {
            return Err(ProtocolError::InvalidField {
                field: "u64",
                detail: "empty string is not a canonical u64".into(),
            });
        }
        if s.len() > 1 && s.as_bytes()[0] == b'0' {
            return Err(ProtocolError::InvalidField {
                field: "u64",
                detail: format!("leading zeros not allowed in canonical u64: {s:?}"),
            });
        }
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ProtocolError::InvalidField {
                field: "u64",
                detail: format!("non-digit characters in canonical u64: {s:?}"),
            });
        }
        let v = s.parse::<u64>().map_err(|_| ProtocolError::InvalidField {
            field: "u64",
            detail: format!("u64 overflow: {s:?}"),
        })?;
        Ok(Self(v))
    }
}

impl From<u64> for CanonicalU64 {
    fn from(v: u64) -> Self {
        Self(v)
    }
}

impl From<CanonicalU64> for u64 {
    fn from(v: CanonicalU64) -> Self {
        v.0
    }
}

impl fmt::Debug for CanonicalU64 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl fmt::Display for CanonicalU64 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl Serialize for CanonicalU64 {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.0.to_string())
    }
}

impl<'de> Deserialize<'de> for CanonicalU64 {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct U64StrVisitor;
        impl<'de> de::Visitor<'de> for U64StrVisitor {
            type Value = CanonicalU64;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a canonical unsigned decimal string representing u64")
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Self::Value, E> {
                CanonicalU64::parse_canonical(v).map_err(E::custom)
            }
        }
        deserializer.deserialize_str(U64StrVisitor)
    }
}

/// Exact position in a session's linearized event & raw output byte log.
/// Represents the *next* expected event sequence and *next* expected output byte offset.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cursor {
    pub next_event: CanonicalU64,
    pub next_byte: CanonicalU64,
}

impl Cursor {
    pub const ZERO: Self = Self {
        next_event: CanonicalU64(0),
        next_byte: CanonicalU64(0),
    };

    pub const fn new(next_event: u64, next_byte: u64) -> Self {
        Self {
            next_event: CanonicalU64(next_event),
            next_byte: CanonicalU64(next_byte),
        }
    }

    pub const fn event(self) -> u64 {
        self.next_event.0
    }

    pub const fn byte(self) -> u64 {
        self.next_byte.0
    }
}

/// Terminal viewport geometry in columns and rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Geometry {
    pub cols: u16,
    pub rows: u16,
}

impl Geometry {
    pub const fn new(cols: u16, rows: u16) -> Self {
        Self { cols, rows }
    }

    pub fn validate(&self) -> Result<(), ProtocolError> {
        if !(MIN_COLS..=MAX_COLS).contains(&self.cols) {
            return Err(ProtocolError::InvalidField {
                field: "cols",
                detail: format!(
                    "cols {} out of range {}..={}",
                    self.cols, MIN_COLS, MAX_COLS
                ),
            });
        }
        if !(MIN_ROWS..=MAX_ROWS).contains(&self.rows) {
            return Err(ProtocolError::InvalidField {
                field: "rows",
                detail: format!(
                    "rows {} out of range {}..={}",
                    self.rows, MIN_ROWS, MAX_ROWS
                ),
            });
        }
        Ok(())
    }
}

/// Validate session display name: <= 128 UTF-8 bytes, no ASCII or C1 control characters.
pub fn validate_session_name(name: &str) -> Result<(), ProtocolError> {
    if name.len() > MAX_SESSION_NAME_BYTES {
        return Err(ProtocolError::InvalidField {
            field: "name",
            detail: format!(
                "session name length {} exceeds {} UTF-8 bytes",
                name.len(),
                MAX_SESSION_NAME_BYTES
            ),
        });
    }
    if name.chars().any(|c| c.is_control()) {
        return Err(ProtocolError::InvalidField {
            field: "name",
            detail: "session name must not contain control characters".into(),
        });
    }
    Ok(())
}
