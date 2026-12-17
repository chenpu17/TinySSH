//! Experimental Route B lightweight remote headless terminal state (`alacritty_terminal`).
//!
//! Built behind the `remote-screen` Cargo feature so M2 can measure exact binary size delta,
//! high-throughput log parsing CPU, RSS, and Gap/Cold/Fresh recovery fidelity vs A1+A2.

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line, Point};
use alacritty_terminal::term::cell::Flags as CellFlags;
use alacritty_terminal::term::{Config as TermConfig, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, NamedColor, Processor};
use remote_protocol::id::Geometry;

#[derive(Clone, Default)]
struct NoopListener;

impl EventListener for NoopListener {
    fn send_event(&self, _event: Event) {}
}

#[derive(Clone, Copy)]
struct TermDims {
    cols: usize,
    rows: usize,
}

impl Dimensions for TermDims {
    fn total_lines(&self) -> usize {
        self.rows
    }

    fn screen_lines(&self) -> usize {
        self.rows
    }

    fn columns(&self) -> usize {
        self.cols
    }
}

/// Snapshot of a single screen buffer (grid + cursor) used to preserve the primary buffer
/// across `alacritty_terminal`'s alt-screen transitions (closing the inactive-buffer gap).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenGridSnapshot {
    pub cols: u16,
    pub rows: u16,
    pub cursor_col: u16,
    pub cursor_row: u16,
    pub rendered_vt: Vec<u8>,
}

/// Tracked terminal mode bitmask exported alongside the screen grid.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TrackedModes {
    pub alt_screen: bool,
    pub app_cursor: bool,
    pub app_keypad: bool,
    pub bracketed_paste: bool,
    pub show_cursor: bool,
    pub focus_in_out: bool,
    pub mouse_report_click: bool,
    pub mouse_drag: bool,
    pub mouse_motion: bool,
    pub sgr_mouse: bool,
    pub alternate_scroll: bool,
    pub line_wrap: bool,
}

impl TrackedModes {
    fn from_term_mode(m: TermMode) -> Self {
        Self {
            alt_screen: m.contains(TermMode::ALT_SCREEN),
            app_cursor: m.contains(TermMode::APP_CURSOR),
            app_keypad: m.contains(TermMode::APP_KEYPAD),
            bracketed_paste: m.contains(TermMode::BRACKETED_PASTE),
            show_cursor: m.contains(TermMode::SHOW_CURSOR),
            focus_in_out: m.contains(TermMode::FOCUS_IN_OUT),
            mouse_report_click: m.contains(TermMode::MOUSE_REPORT_CLICK),
            mouse_drag: m.contains(TermMode::MOUSE_DRAG),
            mouse_motion: m.contains(TermMode::MOUSE_MOTION),
            sgr_mouse: m.contains(TermMode::SGR_MOUSE),
            alternate_scroll: m.contains(TermMode::ALTERNATE_SCROLL),
            line_wrap: m.contains(TermMode::LINE_WRAP),
        }
    }

    fn write_vt(&self, out: &mut Vec<u8>) {
        let mut emit = |code: &str, on: bool| {
            out.extend_from_slice(b"\x1b[?");
            out.extend_from_slice(code.as_bytes());
            out.push(if on { b'h' } else { b'l' });
        };
        emit("1", self.app_cursor);
        emit("7", self.line_wrap);
        emit("25", self.show_cursor);
        // RIS already disabled mouse tracking. In xterm.js resetting *any*
        // of these mutually exclusive protocols clears the selected one.
        if self.mouse_motion {
            emit("1003", true);
        } else if self.mouse_drag {
            emit("1002", true);
        } else if self.mouse_report_click {
            emit("1000", true);
        }
        emit("1004", self.focus_in_out);
        emit("1006", self.sgr_mouse);
        emit("1007", self.alternate_scroll);
        emit("2004", self.bracketed_paste);
        if self.app_keypad {
            out.extend_from_slice(b"\x1b=");
        } else {
            out.extend_from_slice(b"\x1b>");
        }
    }
}

/// Lightweight headless terminal state for Route B (remote authoritative snapshot).
///
/// Key properties:
/// - Shares the exact `alacritty_terminal` parser with TinySSH's `term-core`.
/// - Zero DA/DSR query replies generated (strictly passive observer).
/// - Snapshots the primary buffer right before alt-screen entry so exiting Vim/htop/Claude Code
///   after a Gap/Cold/Fresh recovery restores the original primary screen accurately!
pub struct RemoteScreen {
    geometry: Geometry,
    term: Term<NoopListener>,
    parser: Processor,
    pending_alt: Vec<u8>,
    saved_primary: Option<ScreenGridSnapshot>,
}

impl RemoteScreen {
    pub fn new(geometry: Geometry, scrolling_history: usize) -> Self {
        let cfg = TermConfig {
            scrolling_history,
            ..TermConfig::default()
        };
        let dims = TermDims {
            cols: geometry.cols as usize,
            rows: geometry.rows as usize,
        };
        let term = Term::new(cfg, &dims, NoopListener);
        Self {
            geometry,
            term,
            parser: Processor::new(),
            pending_alt: Vec::new(),
            saved_primary: None,
        }
    }

    pub fn geometry(&self) -> Geometry {
        self.geometry
    }

    /// Feed raw PTY output bytes into the headless terminal.
    /// Detects alt-screen entry to preserve a faithful primary-buffer snapshot.
    pub fn feed(&mut self, bytes: &[u8]) {
        // PTY 读取边界可能落在 DECSET 内。只暂存未完成的短前缀。
        let mut joined;
        let bytes = if self.pending_alt.is_empty() {
            bytes
        } else {
            joined = std::mem::take(&mut self.pending_alt);
            joined.extend_from_slice(bytes);
            &joined
        };
        let mut rest = bytes;
        while let Some(pos) = rest.iter().position(|&b| b == 0x1b) {
            self.parser.advance(&mut self.term, &rest[..pos]);
            rest = &rest[pos..];
            let Some(len) = alt_entry_len(rest) else {
                self.pending_alt.extend_from_slice(rest);
                break;
            };
            if len > 1 && !self.modes().alt_screen {
                self.saved_primary = Some(self.capture_active_grid());
            }
            self.parser.advance(&mut self.term, &rest[..len]);
            rest = &rest[len..];
        }
        if self.pending_alt.is_empty() {
            self.parser.advance(&mut self.term, rest);
        }
        if !self.modes().alt_screen {
            self.saved_primary = None;
        }
    }

    pub fn resize(&mut self, geometry: Geometry) {
        self.geometry = geometry;
        let dims = TermDims {
            cols: geometry.cols as usize,
            rows: geometry.rows as usize,
        };
        self.term.resize(dims);
    }

    pub fn modes(&self) -> TrackedModes {
        TrackedModes::from_term_mode(*self.term.mode())
    }

    pub fn cursor(&self) -> (u16, u16) {
        let p = self.term.grid().cursor.point;
        (p.column.0 as u16, p.line.0.max(0) as u16)
    }

    /// Extract visible plain-text rows (trimmed right) for exact oracle comparison.
    pub fn visible_lines(&self) -> Vec<String> {
        let grid = self.term.grid();
        let rows = self.geometry.rows as usize;
        let cols = self.geometry.cols as usize;
        let mut out = Vec::with_capacity(rows);
        for r in 0..rows {
            let mut line = String::with_capacity(cols);
            for c in 0..cols {
                let cell = &grid[Point::new(Line(r as i32), Column(c))];
                if cell.flags.contains(CellFlags::WIDE_CHAR_SPACER) {
                    continue;
                }
                line.push(cell.c);
            }
            out.push(line.trim_end().to_string());
        }
        out
    }

    /// Synthesize a complete, self-contained VT resync byte stream that reconstructs
    /// both buffers (primary + active alt-screen if active), SGR colors/attributes,
    /// cursor position, and tracked terminal modes on a fresh client terminal.
    pub fn export_resync_vt(&self) -> Vec<u8> {
        let modes = self.modes();
        let mut out = Vec::with_capacity(4096);

        // Full reset (RIS) to clean baseline, hide cursor during paint to avoid flicker.
        out.extend_from_slice(b"\x1bc\x1b[?25l");

        if modes.alt_screen {
            // 1. Restore saved primary buffer first so exiting TUI restores pre-TUI screen!
            if let Some(primary) = &self.saved_primary {
                out.extend_from_slice(&primary.rendered_vt);
                out.extend_from_slice(
                    format!(
                        "\x1b[{};{}H",
                        primary.cursor_row + 1,
                        primary.cursor_col + 1
                    )
                    .as_bytes(),
                );
            }
            // 2. Enter alternate screen buffer and paint active TUI screen
            out.extend_from_slice(b"\x1b[?1049h\x1b[2J\x1b[H");
            let active = self.capture_active_grid();
            out.extend_from_slice(&active.rendered_vt);
            out.extend_from_slice(
                format!("\x1b[{};{}H", active.cursor_row + 1, active.cursor_col + 1).as_bytes(),
            );
        } else {
            let active = self.capture_active_grid();
            out.extend_from_slice(&active.rendered_vt);
            out.extend_from_slice(
                format!("\x1b[{};{}H", active.cursor_row + 1, active.cursor_col + 1).as_bytes(),
            );
        }

        // 3. Restore SGR reset + tracked terminal modes (including final cursor visibility)
        out.extend_from_slice(b"\x1b[0m");
        modes.write_vt(&mut out);
        out
    }

    fn capture_active_grid(&self) -> ScreenGridSnapshot {
        let grid = self.term.grid();
        let rows = self.geometry.rows as usize;
        let cols = self.geometry.cols as usize;
        let mut out = Vec::with_capacity(rows * 32);

        let mut cur_fg = Color::Named(NamedColor::Foreground);
        let mut cur_bg = Color::Named(NamedColor::Background);
        let mut cur_bold = false;
        let mut cur_underline = false;
        let mut cur_inverse = false;

        for r in 0..rows {
            // Find last non-default cell on this row to keep snapshot compact.
            let mut last_non_empty = None;
            for c in (0..cols).rev() {
                let cell = &grid[Point::new(Line(r as i32), Column(c))];
                if cell.c != ' '
                    || cell.fg != Color::Named(NamedColor::Foreground)
                    || cell.bg != Color::Named(NamedColor::Background)
                    || cell
                        .flags
                        .intersects(CellFlags::BOLD | CellFlags::UNDERLINE | CellFlags::INVERSE)
                {
                    last_non_empty = Some(c);
                    break;
                }
            }

            let Some(end_c) = last_non_empty else {
                continue;
            };
            out.extend_from_slice(format!("\x1b[{};1H", r + 1).as_bytes());
            for c in 0..=end_c {
                let cell = &grid[Point::new(Line(r as i32), Column(c))];
                if cell.flags.contains(CellFlags::WIDE_CHAR_SPACER) {
                    continue;
                }
                let bold = cell.flags.contains(CellFlags::BOLD);
                let underline = cell.flags.contains(CellFlags::UNDERLINE);
                let inverse = cell.flags.contains(CellFlags::INVERSE);

                if cell.fg != cur_fg
                    || cell.bg != cur_bg
                    || bold != cur_bold
                    || underline != cur_underline
                    || inverse != cur_inverse
                {
                    emit_sgr(&mut out, cell.fg, cell.bg, bold, underline, inverse);
                    cur_fg = cell.fg;
                    cur_bg = cell.bg;
                    cur_bold = bold;
                    cur_underline = underline;
                    cur_inverse = inverse;
                }
                let mut utf8 = [0u8; 4];
                out.extend_from_slice(cell.c.encode_utf8(&mut utf8).as_bytes());
            }
        }

        let (cursor_col, cursor_row) = self.cursor();
        ScreenGridSnapshot {
            cols: self.geometry.cols,
            rows: self.geometry.rows,
            cursor_col,
            cursor_row,
            rendered_vt: out,
        }
    }
}

// None 表示 DECSET 尚未收全。限制前缀长度，防止畸形参数无限截留终端输出。
fn alt_entry_len(bytes: &[u8]) -> Option<usize> {
    const PREFIX: &[u8] = b"\x1b[?";
    if PREFIX.starts_with(bytes) {
        return None;
    }
    let Some(params) = bytes.strip_prefix(PREFIX) else {
        return Some(1);
    };
    let Some(end) = params
        .iter()
        .take(128)
        .position(|b| !b.is_ascii_digit() && *b != b';')
    else {
        return (params.len() >= 128).then_some(1);
    };
    if params[end] == b'h'
        && params[..end]
            .split(|&b| b == b';')
            .any(|mode| matches!(mode, b"1049" | b"1047" | b"47"))
    {
        Some(PREFIX.len() + end + 1)
    } else {
        Some(1)
    }
}

#[test]
fn snapshot_preserves_wheel_policy_and_exclusive_mouse_protocol() {
    for protocol in ["1000", "1002", "1003", "none"] {
        for scroll in ['h', 'l'] {
            let mut src = RemoteScreen::new(Geometry::new(80, 24), 0);
            src.feed(b"\x1b[?1049h\x1b[?1006h");
            src.feed(format!("\x1b[?1007{scroll}").as_bytes());
            if protocol != "none" {
                src.feed(format!("\x1b[?{protocol}h").as_bytes());
            }
            let vt = src.export_resync_vt();
            let mut restored = RemoteScreen::new(Geometry::new(80, 24), 0);
            restored.feed(&vt);
            assert_eq!(src.modes(), restored.modes());
            assert_eq!(restored.modes().alternate_scroll, scroll == 'h');
            // Alacritty and xterm.js differ on resetting inactive protocols.
            let vt = String::from_utf8(vt).unwrap();
            for code in ["1000", "1002", "1003"] {
                assert!(!vt.contains(&format!("\x1b[?{code}l")));
                assert_eq!(vt.contains(&format!("\x1b[?{code}h")), code == protocol);
            }
        }
    }
}

#[test]
fn split_alt_entry_preserves_primary_after_restore() {
    for marker in [
        b"\x1b[?1049h".as_slice(),
        b"\x1b[?1049;2004h",
        b"\x1b[?2004;1049h",
    ] {
        for at in 0..=marker.len() {
            let mut src = RemoteScreen::new(Geometry::new(80, 24), 0);
            src.feed(b"BEFORE");
            src.feed(&marker[..at]);
            src.feed(&marker[at..]);
            src.feed(b"EDITOR");
            let mut restored = RemoteScreen::new(Geometry::new(80, 24), 0);
            restored.feed(&src.export_resync_vt());
            assert!(restored.visible_lines().join("").contains("EDITOR"));
            restored.feed(b"\x1b[?1049l");
            assert!(
                restored.visible_lines().join("").contains("BEFORE"),
                "split at {at}"
            );
        }
    }
}

fn emit_sgr(out: &mut Vec<u8>, fg: Color, bg: Color, bold: bool, underline: bool, inverse: bool) {
    out.extend_from_slice(b"\x1b[0");
    if bold {
        out.extend_from_slice(b";1");
    }
    if underline {
        out.extend_from_slice(b";4");
    }
    if inverse {
        out.extend_from_slice(b";7");
    }
    emit_color(out, fg, true);
    emit_color(out, bg, false);
    out.push(b'm');
}

fn emit_color(out: &mut Vec<u8>, color: Color, is_fg: bool) {
    match color {
        Color::Named(NamedColor::Foreground) if is_fg => {}
        Color::Named(NamedColor::Background) if !is_fg => {}
        Color::Named(n) => {
            let code = named_to_sgr(n, is_fg);
            if let Some(c) = code {
                out.extend_from_slice(format!(";{c}").as_bytes());
            }
        }
        Color::Indexed(idx) => {
            let prefix = if is_fg { 38 } else { 48 };
            out.extend_from_slice(format!(";{prefix};5;{idx}").as_bytes());
        }
        Color::Spec(rgb) => {
            let prefix = if is_fg { 38 } else { 48 };
            out.extend_from_slice(format!(";{prefix};2;{};{};{}", rgb.r, rgb.g, rgb.b).as_bytes());
        }
    }
}

fn named_to_sgr(n: NamedColor, is_fg: bool) -> Option<u8> {
    let base = if is_fg { 30 } else { 40 };
    let bright = if is_fg { 90 } else { 100 };
    match n {
        NamedColor::Black => Some(base),
        NamedColor::Red => Some(base + 1),
        NamedColor::Green => Some(base + 2),
        NamedColor::Yellow => Some(base + 3),
        NamedColor::Blue => Some(base + 4),
        NamedColor::Magenta => Some(base + 5),
        NamedColor::Cyan => Some(base + 6),
        NamedColor::White => Some(base + 7),
        NamedColor::BrightBlack => Some(bright),
        NamedColor::BrightRed => Some(bright + 1),
        NamedColor::BrightGreen => Some(bright + 2),
        NamedColor::BrightYellow => Some(bright + 3),
        NamedColor::BrightBlue => Some(bright + 4),
        NamedColor::BrightMagenta => Some(bright + 5),
        NamedColor::BrightCyan => Some(bright + 6),
        NamedColor::BrightWhite => Some(bright + 7),
        _ => None,
    }
}
