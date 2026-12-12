//! Kitty Keyboard Protocol (`CSI u`) key encoder and progressive enhancement flags.
//!
//! Enables unambiguous encoding of modern coding-TUI shortcuts (`Shift+Enter`, `Ctrl+Enter`,
//! `Alt+Enter`, `Ctrl+I` vs `Tab`, `Ctrl+M` vs `Enter`, `Escape`) when negotiated by apps
//! like Claude Code, Codex CLI, Neovim, and Helix.

/// Kitty progressive enhancement flags (`CSI > flags u`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct KittyKeyboardFlags(u8);

impl KittyKeyboardFlags {
    pub const NONE: Self = Self(0);
    /// Bit 1: Disambiguate escape codes (Esc, Ctrl+key, Shift+Enter, etc. -> CSI u).
    pub const DISAMBIGUATE: Self = Self(1 << 0);
    /// Bit 2: Report key press/repeat/release event types.
    pub const REPORT_EVENT_TYPES: Self = Self(1 << 1);
    /// Bit 3: Report alternate (shifted/base) keys.
    pub const REPORT_ALTERNATE_KEYS: Self = Self(1 << 2);
    /// Bit 4: Report all keys as escape codes.
    pub const REPORT_ALL_KEYS: Self = Self(1 << 3);

    pub const fn from_bits(bits: u8) -> Self {
        Self(bits & 0x1f)
    }

    pub const fn bits(self) -> u8 {
        self.0
    }

    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    pub const fn is_active(self) -> bool {
        self.0 != 0
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct KeyModifiers {
    pub shift: bool,
    pub alt: bool,
    pub ctrl: bool,
    pub super_key: bool,
}

impl KeyModifiers {
    /// Kitty / xterm modifier parameter value: `1 + bitmask` (shift=1, alt=2, ctrl=4, super=8).
    pub const fn kitty_param(self) -> u8 {
        let mut mask = 0u8;
        if self.shift {
            mask |= 1;
        }
        if self.alt {
            mask |= 2;
        }
        if self.ctrl {
            mask |= 4;
        }
        if self.super_key {
            mask |= 8;
        }
        1 + mask
    }

    pub const fn is_empty(self) -> bool {
        !self.shift && !self.alt && !self.ctrl && !self.super_key
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogicalKey {
    Enter,
    Tab,
    Backspace,
    Escape,
    Delete,
    Up,
    Down,
    Left,
    Right,
    Char(char),
}

/// Encode a logical key + modifiers according to the active Kitty keyboard flags.
///
/// Falls back cleanly to standard legacy xterm/VT sequences when Kitty flags are `NONE`.
pub fn encode_key(key: LogicalKey, mods: KeyModifiers, flags: KittyKeyboardFlags) -> Vec<u8> {
    let kitty = flags.contains(KittyKeyboardFlags::DISAMBIGUATE)
        || flags.contains(KittyKeyboardFlags::REPORT_ALL_KEYS);
    let m = mods.kitty_param();

    match key {
        LogicalKey::Enter => {
            if !mods.is_empty() && kitty {
                format!("\x1b[13;{m}u").into_bytes()
            } else if flags.contains(KittyKeyboardFlags::REPORT_ALL_KEYS) {
                b"\x1b[13u".to_vec()
            } else if mods.alt {
                b"\x1b\r".to_vec()
            } else {
                b"\r".to_vec()
            }
        }
        LogicalKey::Tab => {
            if !mods.is_empty() && kitty {
                format!("\x1b[9;{m}u").into_bytes()
            } else if mods.shift {
                b"\x1b[Z".to_vec()
            } else {
                b"\t".to_vec()
            }
        }
        LogicalKey::Escape => {
            if kitty {
                if mods.is_empty() {
                    b"\x1b[27u".to_vec()
                } else {
                    format!("\x1b[27;{m}u").into_bytes()
                }
            } else {
                b"\x1b".to_vec()
            }
        }
        LogicalKey::Backspace => {
            if !mods.is_empty() && kitty {
                format!("\x1b[127;{m}u").into_bytes()
            } else if mods.alt {
                b"\x1b\x7f".to_vec()
            } else {
                b"\x7f".to_vec()
            }
        }
        LogicalKey::Delete => {
            if mods.is_empty() {
                b"\x1b[3~".to_vec()
            } else {
                format!("\x1b[3;{m}~").into_bytes()
            }
        }
        LogicalKey::Up => encode_arrow(b'A', mods),
        LogicalKey::Down => encode_arrow(b'B', mods),
        LogicalKey::Right => encode_arrow(b'C', mods),
        LogicalKey::Left => encode_arrow(b'D', mods),
        LogicalKey::Char(ch) => {
            let cp = ch.to_ascii_lowercase() as u32;
            if kitty && (mods.ctrl || mods.alt || mods.super_key) {
                return format!("\x1b[{cp};{m}u").into_bytes();
            }
            if mods.ctrl && ch.is_ascii_alphabetic() {
                let ctrl_byte = (ch.to_ascii_lowercase() as u8) - b'a' + 1;
                return if mods.alt {
                    vec![0x1b, ctrl_byte]
                } else {
                    vec![ctrl_byte]
                };
            }
            let mut buf = Vec::with_capacity(5);
            if mods.alt {
                buf.push(0x1b);
            }
            let mut utf8 = [0u8; 4];
            buf.extend_from_slice(ch.encode_utf8(&mut utf8).as_bytes());
            buf
        }
    }
}

fn encode_arrow(letter: u8, mods: KeyModifiers) -> Vec<u8> {
    if mods.is_empty() {
        vec![0x1b, b'[', letter]
    } else {
        format!("\x1b[1;{}{}", mods.kitty_param(), letter as char).into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_modern_coding_tui_shortcuts_under_kitty_mode() {
        let kitty = KittyKeyboardFlags::DISAMBIGUATE;
        let shift = KeyModifiers {
            shift: true,
            ..Default::default()
        };
        let ctrl = KeyModifiers {
            ctrl: true,
            ..Default::default()
        };

        // Shift+Enter -> ESC[13;2u (multi-line newline in Claude Code / Codex!)
        assert_eq!(encode_key(LogicalKey::Enter, shift, kitty), b"\x1b[13;2u");
        // Ctrl+Enter -> ESC[13;5u
        assert_eq!(encode_key(LogicalKey::Enter, ctrl, kitty), b"\x1b[13;5u");
        // Ctrl+I unambiguously distinct from Tab!
        assert_eq!(
            encode_key(LogicalKey::Char('i'), ctrl, kitty),
            b"\x1b[105;5u"
        );
        assert_eq!(
            encode_key(LogicalKey::Tab, KeyModifiers::default(), kitty),
            b"\t"
        );
        // Escape disambiguated as ESC[27u
        assert_eq!(
            encode_key(LogicalKey::Escape, KeyModifiers::default(), kitty),
            b"\x1b[27u"
        );
    }

    #[test]
    fn falls_back_cleanly_in_legacy_mode() {
        let legacy = KittyKeyboardFlags::NONE;
        let ctrl = KeyModifiers {
            ctrl: true,
            ..Default::default()
        };
        assert_eq!(
            encode_key(LogicalKey::Enter, KeyModifiers::default(), legacy),
            b"\r"
        );
        assert_eq!(encode_key(LogicalKey::Char('c'), ctrl, legacy), b"\x03");
        assert_eq!(
            encode_key(LogicalKey::Escape, KeyModifiers::default(), legacy),
            b"\x1b"
        );
    }
}
