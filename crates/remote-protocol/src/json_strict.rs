use std::collections::HashSet;

use serde::de::DeserializeOwned;
use serde::Serialize;

use crate::error::ProtocolError;
use crate::{
    MAX_JSON_ARRAY_LEN, MAX_JSON_DEPTH, MAX_JSON_PAYLOAD_LEN, MAX_JSON_STRING_BYTES,
};

/// Encode a JSON control payload, enforcing size and structural bounds.
pub fn encode_strict_json<T: Serialize>(value: &T) -> Result<Vec<u8>, ProtocolError> {
    let bytes = serde_json::to_vec(value).map_err(|e| ProtocolError::InvalidJson(e.to_string()))?;
    validate_strict_json_object(&bytes)?;
    Ok(bytes)
}

/// Strictly validate and deserialize a JSON control payload.
///
/// Enforces all WIRE-SPEC §2 rules before `serde_json` deserialization:
/// - Total payload length `<= 65536` bytes
/// - Valid UTF-8
/// - Top-level value MUST be a JSON object `{ ... }` with no trailing tokens
/// - Duplicate object keys rejected at every nesting level (after JSON string unescaping)
/// - Nesting depth `<= 16`
/// - Array length `<= 100`
/// - Decoded string length `<= 4096` UTF-8 bytes
pub fn decode_strict_json<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, ProtocolError> {
    validate_strict_json_object(bytes)?;
    serde_json::from_slice(bytes).map_err(|e| ProtocolError::InvalidJson(e.to_string()))
}

/// Validate raw bytes against the strict wire JSON structural rules.
pub fn validate_strict_json_object(bytes: &[u8]) -> Result<(), ProtocolError> {
    if bytes.len() > MAX_JSON_PAYLOAD_LEN {
        return Err(ProtocolError::InvalidJson(format!(
            "JSON payload length {} exceeds max {}",
            bytes.len(),
            MAX_JSON_PAYLOAD_LEN
        )));
    }
    let s = std::str::from_utf8(bytes)
        .map_err(|e| ProtocolError::InvalidJson(format!("invalid UTF-8: {e}")))?;

    let mut parser = StrictJsonValidator::new(s.as_bytes());
    parser.skip_ws();
    if parser.peek() != Some(b'{') {
        return Err(ProtocolError::InvalidJson(
            "top-level control payload must be a JSON object".into(),
        ));
    }
    parser.parse_object(1)?;
    parser.skip_ws();
    if parser.pos != parser.input.len() {
        return Err(ProtocolError::InvalidJson(
            "trailing bytes after top-level JSON object".into(),
        ));
    }
    Ok(())
}

struct StrictJsonValidator<'a> {
    input: &'a [u8],
    pos: usize,
}

impl<'a> StrictJsonValidator<'a> {
    fn new(input: &'a [u8]) -> Self {
        Self { input, pos: 0 }
    }

    fn peek(&self) -> Option<u8> {
        self.input.get(self.pos).copied()
    }

    fn next_byte(&mut self) -> Result<u8, ProtocolError> {
        match self.input.get(self.pos).copied() {
            Some(b) => {
                self.pos += 1;
                Ok(b)
            }
            None => Err(ProtocolError::InvalidJson("unexpected end of JSON".into())),
        }
    }

    fn skip_ws(&mut self) {
        while let Some(b) = self.peek() {
            match b {
                b' ' | b'\t' | b'\r' | b'\n' => self.pos += 1,
                _ => break,
            }
        }
    }

    fn parse_value(&mut self, depth: usize) -> Result<(), ProtocolError> {
        self.skip_ws();
        match self.peek() {
            Some(b'{') => self.parse_object(depth + 1),
            Some(b'[') => self.parse_array(depth + 1),
            Some(b'"') => {
                let _ = self.parse_string()?;
                Ok(())
            }
            Some(b't') => self.expect_literal(b"true"),
            Some(b'f') => self.expect_literal(b"false"),
            Some(b'n') => self.expect_literal(b"null"),
            Some(b'-' | b'0'..=b'9') => self.parse_number(),
            Some(b) => Err(ProtocolError::InvalidJson(format!(
                "unexpected byte 0x{b:02x} at offset {}",
                self.pos
            ))),
            None => Err(ProtocolError::InvalidJson("unexpected end of JSON".into())),
        }
    }

    fn parse_object(&mut self, depth: usize) -> Result<(), ProtocolError> {
        if depth > MAX_JSON_DEPTH {
            return Err(ProtocolError::InvalidJson(format!(
                "JSON nesting depth exceeds max {MAX_JSON_DEPTH}"
            )));
        }
        let open = self.next_byte()?;
        debug_assert_eq!(open, b'{');
        self.skip_ws();

        let mut keys = HashSet::new();
        if self.peek() == Some(b'}') {
            self.pos += 1;
            return Ok(());
        }

        loop {
            self.skip_ws();
            if self.peek() != Some(b'"') {
                return Err(ProtocolError::InvalidJson(
                    "expected string key in JSON object".into(),
                ));
            }
            let key = self.parse_string()?;
            if !keys.insert(key.clone()) {
                return Err(ProtocolError::InvalidJson(format!(
                    "duplicate JSON object key: {key:?}"
                )));
            }
            self.skip_ws();
            if self.next_byte()? != b':' {
                return Err(ProtocolError::InvalidJson(
                    "expected ':' after JSON object key".into(),
                ));
            }
            self.parse_value(depth)?;
            self.skip_ws();
            match self.next_byte()? {
                b',' => continue,
                b'}' => return Ok(()),
                other => {
                    return Err(ProtocolError::InvalidJson(format!(
                        "expected ',' or '}}' in JSON object, got 0x{other:02x}"
                    )))
                }
            }
        }
    }

    fn parse_array(&mut self, depth: usize) -> Result<(), ProtocolError> {
        if depth > MAX_JSON_DEPTH {
            return Err(ProtocolError::InvalidJson(format!(
                "JSON nesting depth exceeds max {MAX_JSON_DEPTH}"
            )));
        }
        let open = self.next_byte()?;
        debug_assert_eq!(open, b'[');
        self.skip_ws();
        if self.peek() == Some(b']') {
            self.pos += 1;
            return Ok(());
        }

        let mut count = 0usize;
        loop {
            count += 1;
            if count > MAX_JSON_ARRAY_LEN {
                return Err(ProtocolError::InvalidJson(format!(
                    "JSON array length exceeds max {MAX_JSON_ARRAY_LEN}"
                )));
            }
            self.parse_value(depth)?;
            self.skip_ws();
            match self.next_byte()? {
                b',' => continue,
                b']' => return Ok(()),
                other => {
                    return Err(ProtocolError::InvalidJson(format!(
                        "expected ',' or ']' in JSON array, got 0x{other:02x}"
                    )))
                }
            }
        }
    }

    fn parse_string(&mut self) -> Result<String, ProtocolError> {
        let quote = self.next_byte()?;
        if quote != b'"' {
            return Err(ProtocolError::InvalidJson("expected '\"'".into()));
        }
        let mut out = String::new();
        loop {
            let b = self.next_byte()?;
            match b {
                b'"' => return Ok(out),
                0x00..=0x1F => {
                    return Err(ProtocolError::InvalidJson(
                        "unescaped control character in JSON string".into(),
                    ))
                }
                b'\\' => {
                    let esc = self.next_byte()?;
                    match esc {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{0008}'),
                        b'f' => out.push('\u{000C}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let code1 = self.parse_hex4()?;
                            if (0xD800..=0xDBFF).contains(&code1) {
                                // High surrogate must be followed by \uXXXX low surrogate
                                if self.next_byte()? != b'\\' || self.next_byte()? != b'u' {
                                    return Err(ProtocolError::InvalidJson(
                                        "unpaired high surrogate in JSON string".into(),
                                    ));
                                }
                                let code2 = self.parse_hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&code2) {
                                    return Err(ProtocolError::InvalidJson(
                                        "invalid low surrogate in JSON string".into(),
                                    ));
                                }
                                let combined = 0x10000
                                    + (((code1 as u32 - 0xD800) << 10) | (code2 as u32 - 0xDC00));
                                let ch = char::from_u32(combined).ok_or_else(|| {
                                    ProtocolError::InvalidJson("invalid surrogate scalar".into())
                                })?;
                                out.push(ch);
                            } else if (0xDC00..=0xDFFF).contains(&code1) {
                                return Err(ProtocolError::InvalidJson(
                                    "unpaired low surrogate in JSON string".into(),
                                ));
                            } else {
                                let ch = char::from_u32(code1 as u32).ok_or_else(|| {
                                    ProtocolError::InvalidJson("invalid unicode escape".into())
                                })?;
                                out.push(ch);
                            }
                        }
                        _ => {
                            return Err(ProtocolError::InvalidJson(format!(
                                "invalid escape sequence \\x{esc:02x}"
                            )))
                        }
                    }
                }
                _ => {
                    // Validated UTF-8 at input boundary; copy full UTF-8 character slice.
                    let start = self.pos - 1;
                    let rest = std::str::from_utf8(&self.input[start..]).map_err(|_| {
                        ProtocolError::InvalidJson("invalid UTF-8 sequence in string".into())
                    })?;
                    let ch = rest.chars().next().ok_or_else(|| {
                        ProtocolError::InvalidJson("unexpected end of UTF-8 string".into())
                    })?;
                    self.pos = start + ch.len_utf8();
                    out.push(ch);
                }
            }
            if out.len() > MAX_JSON_STRING_BYTES {
                return Err(ProtocolError::InvalidJson(format!(
                    "JSON string exceeds max {MAX_JSON_STRING_BYTES} UTF-8 bytes"
                )));
            }
        }
    }

    fn parse_hex4(&mut self) -> Result<u16, ProtocolError> {
        let mut val: u16 = 0;
        for _ in 0..4 {
            let b = self.next_byte()?;
            let d = match b {
                b'0'..=b'9' => (b - b'0') as u16,
                b'a'..=b'f' => (b - b'a' + 10) as u16,
                b'A'..=b'F' => (b - b'A' + 10) as u16,
                _ => {
                    return Err(ProtocolError::InvalidJson(
                        "invalid hex digit in \\uXXXX escape".into(),
                    ))
                }
            };
            val = (val << 4) | d;
        }
        Ok(val)
    }

    fn expect_literal(&mut self, lit: &[u8]) -> Result<(), ProtocolError> {
        if self.input.len() - self.pos < lit.len()
            || &self.input[self.pos..self.pos + lit.len()] != lit
        {
            return Err(ProtocolError::InvalidJson(format!(
                "invalid literal at offset {}",
                self.pos
            )));
        }
        self.pos += lit.len();
        Ok(())
    }

    fn parse_number(&mut self) -> Result<(), ProtocolError> {
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        match self.peek() {
            Some(b'0') => self.pos += 1,
            Some(b'1'..=b'9') => {
                self.pos += 1;
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.pos += 1;
                }
            }
            _ => {
                return Err(ProtocolError::InvalidJson(
                    "invalid number syntax in JSON".into(),
                ))
            }
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(ProtocolError::InvalidJson(
                    "invalid fractional number in JSON".into(),
                ));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err(ProtocolError::InvalidJson(
                    "invalid exponent in JSON number".into(),
                ));
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.pos += 1;
            }
        }
        Ok(())
    }
}
