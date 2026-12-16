//! 命令块索引（L0 ADR-9）：{命令文本, 起止时间, exit_code, 输出区间, 来源}。
//! Shell 模式 exec 边界、现场简报、操作记录、审计同源于此。

use crate::osc::OscEvent;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

/// 块来源（v2.0 仅人类交互）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum BlockSource {
    Human,
}

impl BlockSource {
    pub fn describe(&self) -> String {
        match self {
            BlockSource::Human => "human".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandBlock {
    /// B→C 区间内键入的字节（启发式/受管块模式下可能为空或由 core 填写）。
    pub command: String,
    pub start: Option<DateTime<Utc>>,
    pub end: Option<DateTime<Utc>>,
    /// OSC 133 D;exit 提供的退出码；断线强制收尾时可能缺失。
    pub exit_code: Option<i32>,
    /// 输出行区间（grid 绝对行号快照，仅供索引展示）。
    pub output_line_range: Option<(i32, i32)>,
    pub source: BlockSource,
    /// 关联的 exec（Shell 模式 exec 写入时登记）。
    pub exec_id: Option<String>,
    /// 块输出文本（「块输出文本」增量）：Screen 按 C→D 主窗 + D→B 尾窗逐段采集
    /// 的渲染后文本（已剥 ANSI）。截断保留**末尾 8KB**（报错/堆栈通常在尾部）；
    /// 无输出源（窗口为空/旧索引）为空串——不虚构。
    #[serde(default)]
    pub output: String,
    /// 2.0 Stream Console 彩色渲染文本（仅保留安全 CSI SGR `\x1b[...m`，无彩色时为 None）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_ansi: Option<String>,
    /// output 相对完整输出是否有丢失（8KB 窗截断丢弃了头部）。
    #[serde(default)]
    pub output_truncated: bool,
    /// 主屏上的全屏交互程序（例如 Linux procps top），实时画面由终端网格呈现。
    #[serde(default)]
    pub interactive_screen: bool,
}

/// 索引当前打开块的状态机位置。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum BlockPhase {
    /// 上一个块已收尾，等待提示符（A）。
    #[default]
    Idle,
    /// A→B：提示符渲染中。
    Prompt,
    /// B→C：命令键入中。
    Typing,
    /// C→D：输出中（块已开）。
    Output,
}

/// 当前打开块的临时状态。
#[derive(Debug, Default)]
struct OpenState {
    start: Option<DateTime<Utc>>,
    /// C 之前键入的命令字节（B→C 之间 write 的内容）。
    typed: Vec<u8>,
    /// B→C 键入来源归因（Agent 提交命令时由 core 设置）。
    typed_source: Option<BlockSource>,
    /// B 前挂起的登记（Windows ConPTY 流序：A 与 B 可分片到达，B 前的键入登记
    /// 若直接丢弃，B 的 typed.clear() 后命令文本归空——挂起到 B/C 收养）。
    pending: Vec<u8>,
    pending_source: Option<BlockSource>,
    /// C 时刻的 grid 绝对行号。
    output_start_line: Option<i32>,
    /// 打开块来源（受管块直接指定）。
    managed_source: Option<BlockSource>,
    managed_exec: Option<String>,
}

impl OpenState {
    // 只归约行尾直接编辑。受管命令已经是完整文本，不解释其内容。
    fn command_text(&self) -> String {
        let raw = String::from_utf8_lossy(&self.typed);
        if self.managed_exec.is_some() {
            return raw.trim().to_owned();
        }
        let mut text = String::with_capacity(raw.len());
        let mut chars = raw.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '\x7f' | '\x08' => {
                    text.pop();
                }
                '\x15' => text.truncate(text.rfind('\n').map_or(0, |at| at + 1)),
                '\x03' => text.clear(),
                '\r' => {
                    chars.next_if_eq(&'\n');
                    text.push('\n');
                }
                '\t' | '\n' => text.push(c),
                c if !c.is_control() => text.push(c),
                _ => {}
            }
        }
        text.trim().to_owned()
    }
}

#[derive(Debug, Default)]
pub struct BlockIndex {
    pub blocks: Vec<CommandBlock>,
    pub phase: BlockPhase,
    open: OpenState,
}

/// 稳定轮：键入/挂起命令文本的累计上限（保头）。无 shell 集成的会话里 Idle
/// 态 write 永远落在 pending、永不被收养——大体积回显（cat 大文件）曾可把
/// pending 喂到任意大。64KB 装得下任何合理命令行，超限部分对块面板无意义。
const TYPED_CAP: usize = 64 * 1024;
/// 收尾块保留上限（read_blocks 的面板上限 200 的 2.5 倍），最旧先淘汰。
/// 长跑会话的 blocks 曾无上限增长（每块含 8KB 输出尾），月级进程可堆百 MB。
const BLOCKS_CAP: usize = 500;

fn extend_capped(buf: &mut Vec<u8>, data: &[u8]) {
    if buf.len() >= TYPED_CAP {
        return;
    }
    let room = TYPED_CAP - buf.len();
    buf.extend_from_slice(&data[..data.len().min(room)]);
}

fn trim_blocks(blocks: &mut Vec<CommandBlock>) {
    if blocks.len() > BLOCKS_CAP {
        let over = blocks.len() - BLOCKS_CAP;
        blocks.drain(..over);
    }
}

impl BlockIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// 通路 write 的回调：捕获 B→C 之间的键入命令文本。
    pub fn on_write(&mut self, data: &[u8]) {
        match self.phase {
            BlockPhase::Typing => extend_capped(&mut self.open.typed, data),
            // B 前的键入属于下一个命令：挂起待 B/C 收养（直接丢弃会被 B 的清空抹归因）
            BlockPhase::Idle | BlockPhase::Prompt => extend_capped(&mut self.open.pending, data),
            BlockPhase::Output => {}
        }
    }

    /// 键入归因：Agent 在 B→C 阶段写入命令时调用。
    pub fn attribute_write(&mut self, source: BlockSource) {
        match self.phase {
            BlockPhase::Typing => self.open.typed_source = Some(source),
            BlockPhase::Idle | BlockPhase::Prompt => self.open.pending_source = Some(source),
            BlockPhase::Output => {}
        }
    }

    pub fn on_osc(&mut self, ev: &OscEvent, now: DateTime<Utc>, current_line: i32) {
        match ev {
            OscEvent::PromptStart => {
                // A：块若仍开着（如交互程序中），不重复打开
                if self.phase == BlockPhase::Idle {
                    self.phase = BlockPhase::Prompt;
                }
            }
            OscEvent::CommandStart => {
                // B
                if matches!(self.phase, BlockPhase::Prompt | BlockPhase::Idle) {
                    self.phase = BlockPhase::Typing;
                    // 收养 B 前挂起的登记（先到的键入属于本命令）
                    self.open.typed = std::mem::take(&mut self.open.pending);
                    self.open.typed_source = self.open.pending_source.take();
                }
            }
            OscEvent::OutputStart => {
                // C：块正式开始（尚未打开才打开；受管块已在 Output 态则跳过）
                if matches!(
                    self.phase,
                    BlockPhase::Typing | BlockPhase::Prompt | BlockPhase::Idle
                ) {
                    // 兜底收养：异常流序下 C 先于 B 到达时挂起登记不丢
                    if !self.open.pending.is_empty() {
                        let mut p = std::mem::take(&mut self.open.pending);
                        p.extend_from_slice(&self.open.typed);
                        self.open.typed = p;
                        self.open.typed_source = self
                            .open
                            .pending_source
                            .take()
                            .or(self.open.typed_source.take());
                    }
                    self.open.start = Some(now);
                    self.open.output_start_line = Some(current_line);
                    self.phase = BlockPhase::Output;
                }
            }
            OscEvent::CommandDone { exit } => {
                // D：收尾块
                if self.phase == BlockPhase::Output {
                    let source = self
                        .open
                        .managed_source
                        .take()
                        .or_else(|| self.open.typed_source.take())
                        .unwrap_or(BlockSource::Human);
                    // 受管块（replay/exec）的命令文本由 core 在 open_managed 时写入
                    // typed——统一从 typed 取，与普通块同形态（审计 R10：原 is_some
                    // 判定在 take() 之后恒 false，是死分支）
                    let command = self.open.command_text();
                    self.blocks.push(CommandBlock {
                        command,
                        start: self.open.start.take(),
                        end: Some(now),
                        exit_code: *exit,
                        output_line_range: self.open.output_start_line.map(|s| (s, current_line)),
                        source,
                        exec_id: self.open.managed_exec.take(),
                        // 输出文本由 Screen 的采集窗在 D（主窗）/B（尾窗合并）时回填
                        output: String::new(),
                        output_ansi: None,
                        output_truncated: false,
                        interactive_screen: false,
                    });
                    trim_blocks(&mut self.blocks);
                    self.open.typed.clear();
                    self.phase = BlockPhase::Idle;
                }
            }
            // cwd 事件由 Screen 直接处理，不进块索引
            OscEvent::Cwd { .. } | OscEvent::Notification { .. } => {}
        }
    }

    /// 打开一个受管块（Shell 模式 exec / 镜像回放）：直接置 Output 态。
    pub fn open_managed(
        &mut self,
        command: &str,
        source: BlockSource,
        exec_id: Option<String>,
        now: DateTime<Utc>,
        current_line: i32,
    ) {
        self.open = OpenState {
            start: Some(now),
            typed: {
                let mut t = command.as_bytes().to_vec();
                t.truncate(TYPED_CAP);
                t
            },
            typed_source: None,
            pending: Vec::new(),
            pending_source: None,
            output_start_line: Some(current_line),
            managed_source: Some(source),
            managed_exec: exec_id,
        };
        self.phase = BlockPhase::Output;
    }

    /// 断线等场景：强制收尾打开块（诚实标注 exit 未知）。
    pub fn force_close_open(&mut self, now: DateTime<Utc>) {
        if self.phase == BlockPhase::Output {
            let source = self
                .open
                .managed_source
                .take()
                .or_else(|| self.open.typed_source.take())
                .unwrap_or(BlockSource::Human);
            self.blocks.push(CommandBlock {
                command: self.open.command_text(),
                start: self.open.start.take(),
                end: Some(now),
                exit_code: None,
                output_line_range: self
                    .open
                    .output_start_line
                    .map(|s| (s, self.open.output_start_line.unwrap_or(s))),
                source,
                exec_id: self.open.managed_exec.take(),
                output: String::new(),
                output_ansi: None,
                output_truncated: false,
                interactive_screen: false,
            });
            trim_blocks(&mut self.blocks);
        }
        self.open = OpenState::default();
        self.phase = BlockPhase::Idle;
    }

    pub fn has_open_block(&self) -> bool {
        self.phase == BlockPhase::Output
    }

    /// 2.0 实时运行中命令块只读投影（C→D 进行中，尚未闭合）。
    pub fn open_block_snapshot(&self) -> Option<CommandBlock> {
        if self.phase != BlockPhase::Output {
            return None;
        }
        let source = self
            .open
            .managed_source
            .clone()
            .or_else(|| self.open.typed_source.clone())
            .unwrap_or(BlockSource::Human);
        Some(CommandBlock {
            command: self.open.command_text(),
            start: self.open.start,
            end: None,
            exit_code: None,
            output_line_range: self.open.output_start_line.map(|s| (s, s)),
            source,
            exec_id: self.open.managed_exec.clone(),
            output: String::new(),
            output_ansi: None,
            output_truncated: false,
            interactive_screen: false,
        })
    }

    pub fn last_blocks(&self, n: usize) -> Vec<&CommandBlock> {
        self.blocks.iter().rev().take(n).rev().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::osc::OscScanner;

    /// OSC 133 全生命周期：A→B→（键入）→C→（输出）→D;exit
    #[test]
    fn full_block_lifecycle() {
        let mut idx = BlockIndex::new();
        let t0 = Utc::now();
        let mut scanner = OscScanner::new();

        // 提示符与 B 先到（shell 打印 PS1）
        let evs = scanner.feed(b"\x1b]133;A\x07$ \x1b]133;B\x07");
        for (ev, _, _) in evs {
            idx.on_osc(&ev, t0, 0);
        }
        // 人类键入命令（B→C 之间）
        idx.on_write(b"echo hi\r\n");
        // C、输出、D
        let evs = scanner.feed(b"\x1b]133;C\x07hi\n\x1b]133;D;0\x07$ ");
        for (i, (ev, _, _)) in evs.iter().enumerate() {
            idx.on_osc(ev, t0, i as i32);
        }

        assert_eq!(idx.blocks.len(), 1);
        let b = &idx.blocks[0];
        assert_eq!(b.command, "echo hi");
        assert_eq!(b.exit_code, Some(0));
        assert_eq!(b.source, BlockSource::Human);
    }

    #[test]
    fn pending_registration_adopted_at_b() {
        // Windows 流序：A 与 B 分片，登记落在 A 后 B 前——B 的收养不得丢命令文本
        let mut idx = BlockIndex::new();
        let t0 = Utc::now();
        let mut scanner = OscScanner::new();
        for (ev, _, _) in scanner.feed(b"\x1b]133;A\x07") {
            idx.on_osc(&ev, t0, 0);
        }
        idx.attribute_write(BlockSource::Human);
        idx.on_write(b"echo pre\r");
        for (ev, _, _) in scanner.feed(b"\x1b]133;B\x07\x1b]133;C\x07out\x1b]133;D;0\x07") {
            idx.on_osc(&ev, t0, 1);
        }
        assert_eq!(idx.blocks.len(), 1);
        assert_eq!(idx.blocks[0].command, "echo pre");
        assert_eq!(idx.blocks[0].exit_code, Some(0));
    }

    #[test]
    fn managed_block() {
        let mut idx = BlockIndex::new();
        let t0 = Utc::now();
        idx.open_managed("docker ps", BlockSource::Human, None, t0, 0);
        idx.on_osc(&crate::osc::OscEvent::CommandDone { exit: Some(0) }, t0, 5);
        assert_eq!(idx.blocks.len(), 1);
        assert_eq!(idx.blocks[0].command, "docker ps");
        assert_eq!(idx.blocks[0].source, BlockSource::Human);
    }
}

/// 稳定轮（余量清单）回归：BlockIndex 的三处无界增长点。
#[cfg(test)]
mod stability_tests {
    use super::*;
    use crate::OscScanner;

    /// 无集成会话的 Idle 态 write 永远落 pending 且不被收养——大体积回显曾可
    /// 把 pending 喂到任意大。现在累计钳在 64KB（保头）。
    #[test]
    fn pending_write_capped() {
        let mut idx = BlockIndex::new();
        // 1MB 单字节写（128 字节块 ×8192），Idle 态全部落 pending
        let chunk = [b'x'; 128];
        for _ in 0..8192 {
            idx.on_write(&chunk);
        }
        assert!(idx.blocks.is_empty());
        let capped = std::mem::take(&mut idx.open.pending);
        assert_eq!(capped.len(), 64 * 1024, "pending 必须钳在 TYPED_CAP");
        assert!(capped.starts_with(b"xxxx"), "保头不保尾");
    }

    /// 收尾块无上限增长——501 个块后最旧被淘汰，恒 500。
    #[test]
    fn blocks_trimmed_to_cap() {
        let mut idx = BlockIndex::new();
        let t0 = Utc::now();
        let mut scanner = OscScanner::new();
        for i in 0..501i32 {
            for (ev, _, _) in scanner.feed(b"\x1b]133;A\x07\x1b]133;B\x07") {
                idx.on_osc(&ev, t0, 0);
            }
            idx.on_write(format!("cmd {i}").as_bytes());
            for (ev, _, _) in scanner.feed(b"\x1b]133;C\x07\x1b]133;D;0\x07") {
                idx.on_osc(&ev, t0, i);
            }
        }
        assert_eq!(idx.blocks.len(), 500, "blocks 必须钳在 BLOCKS_CAP");
        assert_eq!(idx.blocks[0].command, "cmd 1", "最旧的 cmd 0 被淘汰");
        assert_eq!(idx.blocks[499].command, "cmd 500");
    }
}
