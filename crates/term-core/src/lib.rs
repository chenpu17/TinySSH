//! term-core：屏幕网格 + 命令块双真源（L0 ADR-9，L1 §3.2）。
//!
//! 字节流同时进入三个消费端：
//! 1. alacritty_terminal `Term` 网格（渲染快照的真源）；
//! 2. OSC 133 / OSC 7 扫描器 → `BlockIndex`（命令边界、退出码、cwd）；
//! 3. 可丢 broadcast 流（UI 渲染）+ 无损环形缓冲（wait_output / 审批卡片）。

mod block;
// 2.1 协议原型只运行单元测试，2.0 没有接入实际终端。
#[cfg(test)]
pub mod kitty_keys;
mod osc;
mod render;
mod screen;
#[cfg(test)]
pub mod sync_output;
mod wait;

pub use block::{BlockIndex, BlockSource, CommandBlock};
#[cfg(test)]
pub use kitty_keys::{encode_key, KeyModifiers, KittyKeyboardFlags, LogicalKey};
pub use osc::{NotificationSource, OscEvent, OscScanner};
pub use screen::{Screen, ScreenConfig, TerminalNotice};
#[cfg(test)]
pub use sync_output::SyncOutputCoalescer;
pub use wait::{ScreenWaitErr, ScreenWaitOk};

/// 跨 feed 的 ANSI/UTF-8 增量解码器。传输分片可能落在多字节字符中间，
/// 不能逐片 `from_utf8_lossy`；仅保留末尾至多 3 字节的合法 UTF-8 前缀，
/// 下一片到达后再交给同一 ANSI 剥离逻辑。
#[derive(Debug, Default)]
pub struct AnsiTextDecoder {
    state: EscapeState,
    carry: Vec<u8>,
}

// 不缓存 OSC/DCS 正文，任意长度、任意切包下只保存解析状态。
#[derive(Debug, Default, Clone, Copy)]
enum EscapeState {
    #[default]
    Plain,
    Esc,
    Csi,
    String {
        osc: bool,
        escape: bool,
    },
}
impl AnsiTextDecoder {
    pub fn strip(&mut self, input: &[u8]) -> String {
        let mut data = std::mem::take(&mut self.carry);
        use EscapeState::*;
        if matches!(self.state, Plain) && !input.contains(&0x1b) {
            data.extend_from_slice(input);
        } else {
            for &b in input {
                self.state = match (self.state, b) {
                    (Plain, 0x1b) => Esc,
                    (Plain, _) => {
                        data.push(b);
                        Plain
                    }
                    (_, 0x18 | 0x1a) => Plain,
                    (Esc, b'[') => Csi,
                    (Esc, b']' | b'P' | b'X' | b'^' | b'_') => String {
                        osc: b == b']',
                        escape: false,
                    },
                    (Esc | Csi, 0x1b) => Esc,
                    (Esc, 0x20..=0x2f) => Esc,
                    (Esc, _) | (Csi, 0x40..=0x7e) => Plain,
                    (Csi, _) => Csi,
                    (String { osc: true, .. }, 7) | (String { escape: true, .. }, b'\\') => Plain,
                    (String { osc, .. }, _) => String {
                        osc,
                        escape: b == 0x1b,
                    },
                };
            }
        }
        let mut split = data.len();
        // 只需检查末尾 4 字节：error_len=None 表示语法合法但未完整，
        // 非法字节（error_len=Some）仍按原规则立即输出 U+FFFD。
        for start in data.len().saturating_sub(3)..data.len() {
            if matches!(data[start], 0xc2..=0xf4)
                && matches!(std::str::from_utf8(&data[start..]), Err(e) if e.error_len().is_none())
            {
                split = start;
                break;
            }
        }
        self.carry.extend_from_slice(&data[split..]);
        strip_ansi(&data[..split])
    }
}

/// 跨 feed 的安全 SGR ANSI/UTF-8 增量解码器（2.0 Stream Console 彩色回合卡片用）。
/// 仅保留安全 CSI SGR 样式码（`\x1b[<digits;>*m`），剥离光标移动/清屏/OSC/DCS 等
/// 所有副作用控制序列；跨 chunk 自动缓冲不完整 UTF-8 与末尾未闭合 SGR 序列。
#[derive(Debug, Default)]
pub struct SgrAnsiDecoder {
    carry: Vec<u8>,
}

const SGR_CARRY_CAP: usize = 48;

impl SgrAnsiDecoder {
    pub fn sanitize(&mut self, input: &[u8]) -> String {
        let mut data = std::mem::take(&mut self.carry);
        data.extend_from_slice(input);
        let mut split = data.len();

        // 1. 检查末尾是否落在未闭合的 ESC / CSI SGR 序列中间
        if let Some(esc_pos) = data
            .iter()
            .rposition(|&b| b == 0x1b)
            .filter(|&p| data.len() - p <= SGR_CARRY_CAP)
        {
            let tail = &data[esc_pos..];
            let incomplete_sgr = tail.len() == 1
                || (tail.len() >= 2
                    && tail[1] == b'['
                    && tail[2..].iter().all(|&b| b.is_ascii_digit() || b == b';'));
            if incomplete_sgr {
                split = esc_pos;
            }
        }

        // 2. 若未在 ESC 处切分，再检查末尾至多 3 字节的合法多字节 UTF-8 前缀
        if split == data.len() {
            for start in data.len().saturating_sub(3)..data.len() {
                if matches!(data[start], 0xc2..=0xf4)
                    && matches!(std::str::from_utf8(&data[start..]), Err(e) if e.error_len().is_none())
                {
                    split = start;
                    break;
                }
            }
        }

        self.carry.extend_from_slice(&data[split..]);
        sanitize_sgr_ansi(&data[..split])
    }
}

/// 清洗终端字节流：仅保留安全 CSI SGR 颜色/粗体/斜体/下划线序列（`\x1b[...m`），
/// 其余 CSI/OSC/DCS/BEL/BS 一律剥离；`\r\n` 归一为 `\n`，独立 `\r` 原样保留供进度条覆写规约。
pub fn sanitize_sgr_ansi(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let n = input.len();
    while i < n {
        let b = input[i];
        if b == 0x1b {
            if i + 1 < n && input[i + 1] == b'[' {
                let start = i;
                i += 2;
                let param_start = i;
                while i < n && !(0x40..=0x7e).contains(&input[i]) {
                    i += 1;
                }
                if i < n && input[i] == b'm' {
                    let params = &input[param_start..i];
                    if params.len() <= 32 && params.iter().all(|&c| c.is_ascii_digit() || c == b';')
                    {
                        if let Ok(seq) = std::str::from_utf8(&input[start..=i]) {
                            out.push_str(seq);
                        }
                    }
                }
                i = (i + 1).min(n);
            } else if i + 1 < n && input[i + 1] == b']' {
                i += 2;
                while i < n {
                    if input[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if input[i] == 0x1b && i + 1 < n && input[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            } else if i + 1 < n
                && (input[i + 1] == b'P'
                    || input[i + 1] == b'X'
                    || input[i + 1] == b'^'
                    || input[i + 1] == b'_')
            {
                i += 2;
                while i < n {
                    if input[i] == 0x1b && i + 1 < n && input[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            } else {
                i += 2;
            }
        } else if b == 0x07 || b == 0x08 {
            i += 1;
        } else if b == b'\r' {
            if i + 1 < n && input[i + 1] == b'\n' {
                out.push('\n');
                i += 2;
            } else {
                out.push('\r');
                i += 1;
            }
        } else {
            let win = &input[i..(i + 4).min(n)];
            let s = String::from_utf8_lossy(win);
            let ch = s.chars().next().unwrap_or('\u{fffd}');
            if ch == '\u{fffd}' {
                out.push(ch);
                i += 1;
            } else {
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out
}

/// 剥离 ANSI 转义序列（渲染后文本域，wait_output 匹配与 ExecResult 输出用）。
pub fn strip_ansi(input: &[u8]) -> String {
    strip_ansi_inner(input, false)
}

fn strip_ansi_inner(input: &[u8], preserve_cr: bool) -> String {
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let n = input.len();
    while i < n {
        let b = input[i];
        if b == 0x1b {
            // ESC [ ... 终符 @-~ ；ESC ] ... BEL/ST ；DCS/SOS/PM/APC 直到 ST
            if i + 1 < n && input[i + 1] == b'[' {
                i += 2;
                while i < n && !(0x40..=0x7e).contains(&input[i]) {
                    i += 1;
                }
                i = (i + 1).min(n);
            } else if i + 1 < n && input[i + 1] == b']' {
                i += 2;
                while i < n {
                    if input[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if input[i] == 0x1b && i + 1 < n && input[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            } else if i + 1 < n
                && (input[i + 1] == b'P'
                    || input[i + 1] == b'X'
                    || input[i + 1] == b'^'
                    || input[i + 1] == b'_')
            {
                i += 2;
                while i < n {
                    if input[i] == 0x1b && i + 1 < n && input[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            } else {
                i += 2;
            }
        } else if b == 0x07 {
            i += 1;
        } else if b == b'\r' {
            if i + 1 < n && input[i + 1] == b'\n' {
                out.push('\n');
                i += 1;
            } else if preserve_cr {
                out.push('\r');
            }
            i += 1;
        } else if b == 0x08 {
            i += 1;
        } else {
            // 单字符增量解码。原实现在此对「剩余整片」做 from_utf8_lossy 且每
            // 字节一次——O(n²)：8KB chunk 平均 4000 万次字节校验，`cat` 大文件
            // 时泵消费速率被压到几百 KB/s。窗口限 4 字节（UTF-8 单字符上限）
            // 后单字符成本恒定；非法/不完整序列一律 U+FFFD 且只前进 1 字节
            // （多吐一个替换符无害，绝不吞掉后续字节）。
            let win = &input[i..(i + 4).min(n)];
            let s = String::from_utf8_lossy(win);
            let ch = s.chars().next().unwrap_or('\u{fffd}');
            if ch == '\u{fffd}' {
                out.push(ch);
                i += 1;
            } else {
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{strip_ansi, AnsiTextDecoder};

    #[test]
    fn strips_basic_sequences() {
        assert_eq!(strip_ansi(b"\x1b[31mred\x1b[0m plain"), "red plain");
        assert_eq!(strip_ansi(b"\x1b]0;title\x07after"), "after");
        assert_eq!(strip_ansi(b"a\r\nb\rc"), "a\nbc");
    }

    /// 稳定轮（P1-1）：多字节文本照保——增量解码不改变正常路径语义。
    #[test]
    fn keeps_multibyte_text() {
        assert_eq!(strip_ansi("中文abc✓".as_bytes()), "中文abc✓");
        assert_eq!(strip_ansi("\x1b[31m中文\x1b[0m".as_bytes()), "中文");
    }

    /// 非法字节逐个替换且不吞后续文本（旧实现 FFFD 前进 3 字节会吃掉后面内容）。
    #[test]
    fn invalid_bytes_dont_swallow_text() {
        let out = strip_ansi(&[0x80, b'a', b'b', 0xFF, b'c']);
        assert_eq!(
            out.chars().filter(|&c| c != '\u{fffd}').collect::<String>(),
            "abc"
        );
    }

    #[test]
    fn streaming_decoder_carries_utf8_across_every_split() {
        let raw = "中文✓abc".as_bytes();
        for split in 0..=raw.len() {
            let mut decoder = AnsiTextDecoder::default();
            let out = decoder.strip(&raw[..split]) + &decoder.strip(&raw[split..]);
            assert_eq!(out, "中文✓abc", "split={split}");
        }
    }

    /// 不完整前缀可等待；确定的非法字节仍立即替换，不被 carry 吞掉。
    #[test]
    fn streaming_decoder_rejects_invalid_bytes_without_delay() {
        let mut decoder = AnsiTextDecoder::default();
        assert_eq!(decoder.strip(&[0xff, b'a', 0xe4, 0xb8]), "\u{fffd}a");
        assert_eq!(decoder.strip(&[0xad, b'b']), "中b");
    }

    /// 大输入必须线性：旧实现对每字节校验整个剩余切片（O(n²)），1MB 要跑
    /// 分钟级；本用例在旧实现下等价于挂死，作为性能回归的哨兵。
    #[test]
    fn plain_megabyte_is_linear() {
        let chunk = "hello world, 你好世界\r\n".repeat(40_000);
        let out = strip_ansi(chunk.as_bytes());
        assert_eq!(out.lines().count(), 40_000);
    }

    #[test]
    fn sgr_decoder_keeps_colors_strips_controls_and_carries_splits() {
        use super::{sanitize_sgr_ansi, SgrAnsiDecoder};

        let raw = b"\x1b]0;win\x07\x1b[2J\x1b[1;32mPASS\x1b[0m \x1b[31mFAIL\x1b[0m\r\n";
        assert_eq!(
            sanitize_sgr_ansi(raw),
            "\x1b[1;32mPASS\x1b[0m \x1b[31mFAIL\x1b[0m\n"
        );

        // Split right in the middle of an SGR sequence and a UTF-8 char
        let split_src = "\x1b[32m成功\x1b[0m".as_bytes();
        for cut in 0..=split_src.len() {
            let mut dec = SgrAnsiDecoder::default();
            let combined = dec.sanitize(&split_src[..cut]) + &dec.sanitize(&split_src[cut..]);
            assert_eq!(combined, "\x1b[32m成功\x1b[0m", "cut={cut}");
        }
    }
}

#[test]
fn split_control_strings_never_leak_into_plain_text() {
    let input =
        "中\x1b[38;5;66mA\x1b]8;;file:///tmp/private\x1b\\B\x1b]0;title\x07C\x1bPdata\x1b\\文"
            .as_bytes();
    for size in 1..=input.len() {
        let mut d = AnsiTextDecoder::default();
        let s: String = input.chunks(size).map(|bytes| d.strip(bytes)).collect();
        assert_eq!(s, "中ABC文");
    }
}
