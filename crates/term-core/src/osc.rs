//! OSC 扫描器：从字节流中提取 OSC 133（shell integration）与 OSC 7（cwd）事件。
//! 独立于 alacritty 的 vte 处理器（alacritty 不外露这些 OSC），
//! 以旁路状态机实现，不消费原始流。

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotificationSource {
    /// OSC 9;<message> (iTerm2 / ConEmu notification; excludes OSC 9;4 progress)
    Osc9,
    /// OSC 99;<params>;<payload> (Kitty notification protocol)
    Osc99,
    /// OSC 777;notify;<title>;<body> (rxvt / VTE / Claude Code)
    Osc777,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OscEvent {
    /// OSC 133;A — 提示符开始。
    PromptStart,
    /// OSC 133;B — 提示符结束 / 命令键入开始。
    CommandStart,
    /// OSC 133;C — 命令输出开始。
    OutputStart,
    /// OSC 133;D;exit — 命令结束（exit 可缺失）。
    CommandDone { exit: Option<i32> },
    /// OSC 7;file://host/path — cwd 报告。
    Cwd { path: String },
    /// OSC 9 / 99 / 777 终端桌面/标签提醒（用于 Claude Code / Codex 任务完成或待确认提醒）。
    Notification {
        source: NotificationSource,
        title: Option<String>,
        body: String,
    },
}

#[derive(Debug, Default)]
pub struct OscScanner {
    state: State,
    buf: Vec<u8>,
    /// 当前（或上一 feed 分片中的）标记 ESC 字节偏移——事件跨度起点。
    /// 块输出采集靠它把「标记前的正文」与「标记字节」切开（只收标记前文本）；
    /// 标记跨 feed 分片时 ESC 落在上一个分片，本分片内按 0 计。
    esc_at: usize,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
enum State {
    #[default]
    Ground,
    /// 收到 ESC，等待 [ 或 ]
    Esc,
    /// OSC 已开始（ESC ]），等待终止符
    Osc,
    /// OSC 终止符一半（ESC \ 中的 ESC）
    OscEsc,
}

impl OscScanner {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂入字节，返回本轮提取到的完整 OSC 事件及其标记跨度
    /// `(事件, 起始偏移, 终止符后偏移)`——起始是标记 ESC 的位置（标记跨 feed
    /// 分片时 ESC 在上一分片，本分片内按 0 计），终止后偏移即旧语义的 end。
    pub fn feed(&mut self, data: &[u8]) -> Vec<(OscEvent, usize, usize)> {
        // 分片中途开场：ESC 在上一分片，本分片内的跨度从 0 起
        if !matches!(self.state, State::Ground) {
            self.esc_at = 0;
        }
        let mut events: Vec<(OscEvent, usize, usize)> = Vec::new();
        for (i, &b) in data.iter().enumerate() {
            match std::mem::replace(&mut self.state, State::Ground) {
                State::Ground => {
                    if b == 0x1b {
                        self.state = State::Esc;
                        self.esc_at = i;
                    }
                }
                State::Esc => {
                    if b == b']' {
                        self.state = State::Osc;
                        self.buf.clear();
                    } else if b == 0x1b {
                        self.state = State::Esc;
                        self.esc_at = i;
                    }
                }
                State::Osc => {
                    if b == 0x07 {
                        // BEL 终止
                        if let Some(ev) = Self::parse(&self.buf) {
                            events.push((ev, self.esc_at, i + 1));
                        }
                        self.buf.clear();
                    } else if b == 0x1b {
                        self.state = State::OscEsc;
                    } else if self.buf.len() < 4096 {
                        self.buf.push(b);
                        self.state = State::Osc;
                    } else {
                        // 异常长的 OSC：丢弃保护
                        self.buf.clear();
                        self.state = State::Ground;
                    }
                }
                State::OscEsc => {
                    if b == b'\\' {
                        if let Some(ev) = Self::parse(&self.buf) {
                            events.push((ev, self.esc_at, i + 1));
                        }
                        self.buf.clear();
                        self.state = State::Ground;
                    } else {
                        // 非 ST：把 ESC 和当前字节当普通数据放回（近似处理）
                        if self.buf.len() < 4090 {
                            self.buf.push(0x1b);
                            self.buf.push(b);
                        }
                        self.state = State::Osc;
                    }
                }
            }
        }
        events
    }

    fn parse(payload: &[u8]) -> Option<OscEvent> {
        let s = String::from_utf8_lossy(payload);
        let mut parts = s.splitn(2, ';');
        let code = parts.next()?;
        let rest = parts.next().unwrap_or("");
        match code {
            "133" => {
                let mut sub = rest.splitn(2, ';');
                let kind = sub.next()?;
                let arg = sub.next().unwrap_or("");
                match kind {
                    "A" => Some(OscEvent::PromptStart),
                    "B" => Some(OscEvent::CommandStart),
                    "C" => Some(OscEvent::OutputStart),
                    "D" => {
                        let exit = arg.trim().parse::<i32>().ok();
                        Some(OscEvent::CommandDone { exit })
                    }
                    _ => None,
                }
            }
            "7" => {
                // file://host/path → 取 path 部分
                if let Some(idx) = rest.find("file://") {
                    let after = &rest[idx + 7..];
                    let path = match after.find('/') {
                        Some(p) => &after[p..],
                        None => "/",
                    };
                    let path = percent_decode(path);
                    return Some(OscEvent::Cwd { path });
                }
                None
            }
            "9" => {
                // ConEmu progress sequences (`OSC 9;4;state;progress`) are NOT user notifications.
                if rest.starts_with("4;") || rest == "4" || rest.trim().is_empty() {
                    return None;
                }
                Some(OscEvent::Notification {
                    source: NotificationSource::Osc9,
                    title: None,
                    body: rest.trim().to_string(),
                })
            }
            "99" => {
                // Kitty notification protocol: `OSC 99;<metadata>;<payload>`
                let mut sub = rest.splitn(2, ';');
                let meta = sub.next().unwrap_or("");
                let payload = sub.next().unwrap_or("").trim();
                if payload.is_empty() {
                    return None;
                }
                let is_title = meta.split(':').any(|kv| kv == "p=title");
                Some(OscEvent::Notification {
                    source: NotificationSource::Osc99,
                    title: if is_title {
                        Some(payload.to_string())
                    } else {
                        None
                    },
                    body: payload.to_string(),
                })
            }
            "777" => {
                // `OSC 777;notify;<title>;<body>`
                let mut sub = rest.splitn(3, ';');
                let verb = sub.next()?;
                if verb != "notify" {
                    return None;
                }
                let title = sub.next().unwrap_or("").trim();
                let body = sub.next().unwrap_or("").trim();
                if title.is_empty() && body.is_empty() {
                    return None;
                }
                Some(OscEvent::Notification {
                    source: NotificationSource::Osc777,
                    title: if title.is_empty() {
                        None
                    } else {
                        Some(title.to_string())
                    },
                    body: if body.is_empty() {
                        title.to_string()
                    } else {
                        body.to_string()
                    },
                })
            }
            _ => None,
        }
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len() + 1
            && i + 2 < bytes.len() + 1
            && i + 2 < bytes.len()
        {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_133_sequence() {
        let mut sc = OscScanner::new();
        let evs = sc.feed(b"hello\x1b]133;D;0\x07world");
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].0, OscEvent::CommandDone { exit: Some(0) });
    }

    #[test]
    fn parses_st_terminated() {
        let mut sc = OscScanner::new();
        let evs = sc.feed(b"\x1b]133;C\x1b\\");
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].0, OscEvent::OutputStart);
    }

    #[test]
    fn parses_cwd() {
        let mut sc = OscScanner::new();
        let evs = sc.feed(b"\x1b]7;file://myhost/tmp/a%20b\x07");
        assert_eq!(evs.len(), 1);
        assert_eq!(
            evs[0].0,
            OscEvent::Cwd {
                path: "/tmp/a b".into()
            }
        );
    }

    #[test]
    fn split_across_feeds() {
        let mut sc = OscScanner::new();
        assert!(sc.feed(b"\x1b]133;").is_empty());
        // 跨 feed 边界：分片续喂后事件应产出（原 `== false || true` 恒真，clippy E0）
        assert!(!sc.feed(b"A\x07").is_empty());
        // 重新构造：事件应跨 feed 边界依然产出
        let mut sc = OscScanner::new();
        assert!(sc.feed(b"\x1b]13").is_empty());
        let evs = sc.feed(b"3;B\x07");
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].0, OscEvent::CommandStart);
    }

    #[test]
    fn parses_osc_9_99_777_notifications_and_skips_progress() {
        let mut sc = OscScanner::new();
        // OSC 9;4 progress bar is ignored
        assert!(sc.feed(b"\x1b]9;4;1;50\x07").is_empty());

        let e9 = sc.feed(b"\x1b]9;Claude finished editing\x07");
        assert_eq!(e9.len(), 1);
        assert_eq!(
            e9[0].0,
            OscEvent::Notification {
                source: NotificationSource::Osc9,
                title: None,
                body: "Claude finished editing".into(),
            }
        );

        let e777 = sc.feed(b"\x1b]777;notify;Codex;Waiting for approval\x1b\\");
        assert_eq!(e777.len(), 1);
        assert_eq!(
            e777[0].0,
            OscEvent::Notification {
                source: NotificationSource::Osc777,
                title: Some("Codex".into()),
                body: "Waiting for approval".into(),
            }
        );

        let e99 = sc.feed(b"\x1b]99;i=1:d=0:p=body;Build green\x1b\\");
        assert_eq!(e99.len(), 1);
        assert_eq!(
            e99[0].0,
            OscEvent::Notification {
                source: NotificationSource::Osc99,
                title: None,
                body: "Build green".into(),
            }
        );
    }

    #[test]
    fn spans_delimit_marker_bytes() {
        // 跨度语义：start 指向标记 ESC，end 在终止符之后——两者之间就是标记本体，
        // 块输出采集据此只收「标记前正文」，分片再碎也不把标记残片当输出文本。
        let mut sc = OscScanner::new();
        let data: &[u8] = b"pre\x1b]133;C\x07post";
        let evs = sc.feed(data);
        assert_eq!(evs.len(), 1);
        let (_, s, e) = &evs[0];
        assert_eq!(&data[*s..*e], &b"\x1b]133;C\x07"[..]);
        assert_eq!(&data[..*s], b"pre");
        // 标记跨分片：start 收敛为 0（ESC 在上一分片），不把上一分片偏移错用到本分片
        let mut sc = OscScanner::new();
        assert!(sc.feed(b"\x1b]133;D;").is_empty());
        let data2: &[u8] = b"0\x07tail";
        let evs2 = sc.feed(data2);
        assert_eq!(evs2.len(), 1);
        let (_, s2, e2) = &evs2[0];
        assert_eq!(*s2, 0);
        assert_eq!(&data2[*s2..*e2], &b"0\x07"[..]);
    }
}
