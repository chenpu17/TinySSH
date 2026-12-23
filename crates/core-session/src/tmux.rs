//! tmux 联动与多面板编排：探针解析、大屏快照、主视图接入/切换/分离、多面板窗格管理。

use super::*;

/// tmux_exec_raw 的三臂结果（找茬四轮 A2）：「命令已派发但收尾丢失」与
/// 「根本没送达」必须分家——send-keys 类有副作用的命令在前者上重发即双发
/// （传输管线 OutcomeUnknown 同款纪律）。
pub(crate) enum TmuxExecOut {
    /// 完整走完（收尾标记在）：输出可用。
    Done(Vec<u8>, Option<i32>, Vec<u8>),
    /// exec 已写入远端但没等到收尾（deadline/cancel/通道中断）：**结果未知**，
    /// 命令可能已生效。输出不可用。
    Dispatched,
    /// 通道未建立/exec 写入失败：命令**未送达**。
    NotDispatched,
}

/// 全量客户端清单快照。两处「读不到」必须分家，否则会把不可用读成「零客户端」
/// 而对着已在 tmux 里的主 PTY 再注入一次 attach：
/// - `Listed(None)`：命令跑完，但清单不带 tty 段（tmux < 2.1 没有 `#{client_tty}`）
///   → **身份不可用**（有客户端，只是认不出哪个是自己的）；
/// - `Unavailable`：通道失败/超时/未完成 → 什么都不说明。
/// `Listed(Some(..))` 里的空表是「确实没有客户端」（非零退出的「no server running」
/// 也归这里）。
#[derive(Debug, Clone)]
pub(crate) enum TmuxClients {
    Listed(Option<Vec<TmuxClient>>),
    Unavailable,
}

impl TmuxClients {
    /// 可用于身份判定的清单；None = 身份不可用或读不到。
    pub(crate) fn list(&self) -> Option<&[TmuxClient]> {
        match self {
            TmuxClients::Listed(Some(list)) => Some(list),
            _ => None,
        }
    }
}

/// 主视图接入在途的预占守卫：构造时预占已写入（`tmux_attach` 在 `tmux_claims`
/// 临界区内完成检查与预占），析构时若预占仍是自己的就撤掉——流程以任何方式
/// 离开（出错、未确认、任务被丢弃）都不会留下幽灵预占拦住别的标签。
pub(crate) struct TmuxPending(Arc<SessionHandle>, TmuxBinding);

impl Drop for TmuxPending {
    fn drop(&mut self) {
        let mut v = self.0.tmux_view.lock().unwrap();
        if v.pending.as_ref().is_some_and(|p| p.is_same(&self.1)) {
            v.pending = None;
        }
    }
}

/// 注入首次 attach 后等服务器把本视图的客户端登记进清单的核验窗口与节拍。
/// 测试构建节拍缩短（假 exec 即时应答，不必真等 300ms 一拍）。
#[cfg(not(test))]
pub(crate) const TMUX_VERIFY_TICK: std::time::Duration = std::time::Duration::from_millis(300);
#[cfg(test)]
pub(crate) const TMUX_VERIFY_TICK: std::time::Duration = std::time::Duration::from_millis(20);
/// 核验窗口上限：等不到就如实回报未确认（记录不动），不无限期占着流程锁。
#[cfg(not(test))]
pub(crate) const TMUX_VERIFY_WINDOW: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(test)]
pub(crate) const TMUX_VERIFY_WINDOW: std::time::Duration = std::time::Duration::from_millis(600);
/// 身份未知时接入后的因果差分核验窗口（差分成立得越早越可信，不必久等）。
#[cfg(not(test))]
pub(crate) const TMUX_LEARN_WINDOW: std::time::Duration = std::time::Duration::from_millis(1500);
#[cfg(test)]
pub(crate) const TMUX_LEARN_WINDOW: std::time::Duration = std::time::Duration::from_millis(400);

/// 单格关闭预算（找茬四轮 A4）：close 先置 alive=false 再等写锁，写者最迟在
/// 当前 20s 写停滞块超时后让锁。并发收格 + 每格预算把「5 格全卡关会话 ~100s」
/// 钳到 ~3s；超时弃尾安全——漏发的 CHANNEL_CLOSE 由随后的整条连接关闭兜底
/// （远端 PTY/tmux client 随连接回收），泵即刻判死、在途写块间见旗标即停。
pub(crate) const PANE_CLOSE_BUDGET: std::time::Duration = std::time::Duration::from_secs(3);

impl SessionManager {
    // ---- tmux 联动（GUI 专用，不进 SessionApi/MCP 面——同 reconnect_session 口径）----
    // 产品立场：tmux 是「远端现场不丢」的兑现路径。探测/补史走 exec_fresh 独立通道
    // （零屏污染、零审批纠缠）；attach 走 PTY 注入（人类归属，与探针片段同门控）。

    /// 探针命令：版本行 + 会话清单。刻意**零重定向零复合**——Windows 远端 cmd 解析
    /// `2>/dev/null` 会真的创建 \dev\null 文件、`||` 也不可用；无 tmux 时两条命令
    /// 各自报错到 stderr，stdout 为空 → available=false，对远端零副作用。
    /// 坑 80（真机 3.4 实测）：tmux format **不展开** `\t`——`ls -F` 吐的是字面
    /// 反斜杠 t，按真 tab 分列永得空清单（单测喂真 tab 假绿，坑 74 同类）。
    /// 分隔符改 `|`。tmux 会话名只禁 `:` 与 `.`——`|` 与「名叫 `tmux 5`」都合法，
    /// 解析必须容忍（见 parse_tmux_probe：从右侧取数值段，版本行加形状闸）。
    /// 尾段是 `#{session_id}`（`$N`，改名不换）：改名跟随对账按它认会话（见
    /// tmux_reconcile_names）。极老 tmux 无此变量 → 空段 → id 留空，退化按名认。
    ///
    /// 第三段是全量客户端清单（`list-clients`，见 `tmux_view.rs`）：主视图接着哪个
    /// 会话从此按「tty 等于主 PTY 的 tty 的那个客户端」认，是服务器回包里的事实。
    /// 客户端行带 `client:` 标记，排在会话清单**之前**——输出被 64KB 帽截断时丢的
    /// 是无界的会话清单，客户端清单（身份判定的依据）不会读成「零客户端」。
    pub(crate) fn tmux_probe_cmd() -> String {
        format!(
            "tmux -V; {}; tmux ls -F '{}'",
            list_clients_cmd(),
            concat!(
                "#{session_name}|#{session_windows}|#{session_attached}|",
                "#{session_id}|#{pid}"
            ),
        )
    }

    /// 解析探针输出：`tmux X.Y` 版本行（**无 `|` 且不以数值段结尾**——会话名叫
    /// `tmux 5` 产生的 `tmux 5|2|1|$4` 不得当版本）→ available+version；其余行
    /// `名|窗口|附着|id` **从右侧解析**（rsplitn）：id/窗口/附着恒为末三段且
    /// 窗口/附着为数值、id 合法形状是 `$数值`，会话名含 `|` 也不破。id 形状不
    /// 合（极老 tmux 的空段）留空串——对账退化按名认。解析失败=无 tmux
    ///（available=false）。客户端行（`client:` 打头）由 `parse_tmux_clients` 另解。
    pub(crate) fn parse_tmux_probe(out: &str) -> session_api::TmuxStatus {
        let mut status = session_api::TmuxStatus {
            available: false,
            version: None,
            sessions: Vec::new(),
        };
        for line in out.lines() {
            let line = line.trim_end_matches('\r');
            if line.starts_with(tmux_view::TMUX_CLIENTS_MARK) {
                continue;
            }
            if status.version.is_none() {
                if let Some(rest) = line.strip_prefix("tmux ") {
                    if !rest.is_empty() && !rest.contains('|') {
                        status.available = true;
                        status.version = Some(rest.to_string());
                        continue;
                    }
                }
            }
            if !status.available || line.is_empty() {
                continue;
            }
            let mut it = line.rsplitn(5, '|');
            let (Some(pid), Some(id), Some(a), Some(w), Some(name)) =
                (it.next(), it.next(), it.next(), it.next(), it.next())
            else {
                continue;
            };
            let (Ok(windows), Ok(attached)) = (w.trim().parse::<u32>(), a.trim().parse::<u32>())
            else {
                continue;
            };
            let server_pid = pid.trim().parse::<u32>().unwrap_or(0);
            let name = name.trim();
            if name.is_empty() {
                continue;
            }
            // id 形状闸：只认 `$数值`（tmux 1.6+ 都有 #{session_id}；空/怪形状=拿不到）
            let id = id.trim();
            let id = id
                .strip_prefix('$')
                .filter(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
                .map(|rest| format!("${rest}"))
                .unwrap_or_default();
            status.sessions.push(session_api::TmuxSession {
                name: name.to_string(),
                windows,
                attached,
                id,
                server_pid,
            });
        }
        status
    }

    /// exec_fresh 轻包装：独立 SSH 通道执行、不镜像回放、不进审批/记录。
    /// 返回 None = 通道失败/超时/未完成（调用方按「探测不可用」降级）。
    pub(crate) async fn tmux_exec(
        h: &SessionHandle,
        cmd: &str,
        cap: usize,
    ) -> Option<(String, Option<i32>)> {
        match Self::tmux_exec_raw(h, cmd, cap).await {
            TmuxExecOut::Done(raw, rc, _) => Some((String::from_utf8_lossy(&raw).into_owned(), rc)),
            _ => None,
        }
    }

    /// 同 tmux_exec，但带回出错时的文本：tmux 把报错写在 stderr（「can't find
    /// client …」「no such session」），只看 stdout 的包装永远只能报「未知错误」。
    /// `(首行报错文本, 退出码)`；非零退出优先取 stderr、stdout 兜底。
    pub(crate) async fn tmux_exec_diag(
        h: &SessionHandle,
        cmd: &str,
        cap: usize,
    ) -> Option<(String, Option<i32>)> {
        match Self::tmux_exec_raw(h, cmd, cap).await {
            TmuxExecOut::Done(out, rc, err) => {
                let pick = |b: Vec<u8>| String::from_utf8_lossy(&b).into_owned();
                let (stdout, stderr) = (pick(out), pick(err));
                let text = if stderr.trim().is_empty() {
                    stdout
                } else {
                    stderr
                };
                Some((text, rc))
            }
            _ => None,
        }
    }

    /// 字节域变体：帧协议按远端 wc -c 的**原始字节数**切片，解析必须同在字节域
    /// （String 的 from_utf8_lossy 会把一个坏字节膨胀成 3 字节 U+FFFD，切片错位
    /// ——内容含非法 UTF-8 时帧界即错）。行标记是 ASCII，逐格内容再 lossy。
    /// cancel 接线（找茬四轮 A1）：token 此前建而不用，exec_fresh 的开通道/exec
    /// 写入两个 select 臂是死闸——死网络上前置段无界悬挂还钉住 handle 锁。把
    /// token 绑到同一 8s 预算上：到点即 cancel，前置段以 Cancelled 快速失败
    /// （读环 deadline 臂不变，谁先到谁生效）。
    pub(crate) async fn tmux_exec_raw(h: &SessionHandle, cmd: &str, cap: usize) -> TmuxExecOut {
        const TMUX_EXEC_BUDGET: std::time::Duration = std::time::Duration::from_secs(8);
        let cancel = session_api::transport::tokio_util_sync::CancellationToken::new();
        let waker = tokio::spawn({
            let cancel = cancel.clone();
            async move {
                tokio::time::sleep(TMUX_EXEC_BUDGET).await;
                cancel.cancel();
            }
        });
        let opts = session_api::ExecOpts {
            mode: session_api::ExecMode::Fresh,
            timeout: Some(TMUX_EXEC_BUDGET),
            output_cap: Some(cap),
            env: Default::default(),
        };
        let deadline = std::time::Instant::now() + TMUX_EXEC_BUDGET;
        let out = h.channel.exec_fresh(cmd, &opts, deadline, &cancel).await;
        waker.abort();
        match out {
            Ok(out) if out.completed => TmuxExecOut::Done(out.stdout, out.exit_code, out.stderr),
            Ok(_) => TmuxExecOut::Dispatched,
            Err(_) => TmuxExecOut::NotDispatched,
        }
    }

    /// shell 单引号转义（POSIX 通用）：所有进远端 shell 的名字/选择器/键名/文本
    /// **一律经此**——名字是显示数据（远端改名跟随、清单回包都可控），绝不裸拼
    /// 进命令。与 handle.rs 的 sh_single_quote 同法，散置内联闭包统一到这里。
    pub(crate) fn tmux_sq(s: &str) -> String {
        format!("'{}'", s.replace('\'', "'\\''"))
    }

    /// 复合命令统一经 `sh -c` 送达：exec 通道空 env 时命令**直落用户 login
    /// shell**（fish/csh 解析不了 POSIX 复合串——for/$()/case 全线炸，整特性
    /// 静默失效）；sh 在探针可达的域必然存在，单命令形态 fish 也能执行。整串
    /// 转义后作单命令，嵌套引号由 tmux_sq 处理。
    pub(crate) fn tmux_sh(cmd: &str) -> String {
        format!("sh -c {}", Self::tmux_sq(cmd))
    }

    /// 会话名选择器：tmux ≥3.1 用 `=name` 精确匹配（防 `work` 前缀误中
    /// `workshop`）；更老版本没有 `=` 语法，退回普通名字（tmux 自身按前缀
    /// 匹配——老版本唯一选择，探测报告里版本可见，文档如实标注）。
    pub(crate) fn tmux_selector(version: Option<&str>, name: &str) -> String {
        let modern = version.map_or(true, |v| {
            let mut it = v
                .split(|c: char| !c.is_ascii_digit())
                .filter_map(|p| p.parse::<u32>().ok());
            match (it.next(), it.next()) {
                (Some(maj), Some(min)) => maj > 3 || (maj == 3 && min >= 1),
                (Some(maj), None) => maj > 3,
                _ => true,
            }
        });
        if modern {
            format!("={name}")
        } else {
            name.to_string()
        }
    }

    /// capture-pane 抓目标会话当前窗格近史（尾 400 行，带 ANSI 属性）。
    /// `-e` 老版本可能不支持：失败退一次不带 `-e` 的朴素捕获（丢色不丢史）。
    async fn tmux_capture_history(
        h: &SessionHandle,
        version: Option<&str>,
        name: &str,
    ) -> Option<String> {
        let sel = Self::tmux_selector(version, name);
        // 尾冒号坑 81（真机 3.4 实测）：capture-pane 是 **pane 类**目标，`=name`
        // 被当 pane 名直查必报 can't find pane；`=name:` = 精确会话+当前窗格。
        let with_color = format!(
            "tmux capture-pane -p -e -S -400 -t {}",
            Self::tmux_sq(&format!("{sel}:"))
        );
        let plain = format!(
            "tmux capture-pane -p -S -400 -t {}",
            Self::tmux_sq(&format!("{sel}:"))
        );
        for cmd in [&with_color, &plain] {
            if let Some((out, Some(0))) = Self::tmux_exec(h, cmd, 512 * 1024).await {
                if !out.trim().is_empty() {
                    return Some(out);
                }
            }
        }
        None
    }

    /// 大屏目标选择器：id 在手用 id（改名不跟丢，`$数值` 形状闸同探针）；缺了
    /// 退化按名（tmux ≥3.1 精确 `=名`）。坑 81：capture/send-keys 都是 pane 类
    /// 目标，调用方必须在选择器后统一跟尾冒号。
    fn tmux_wall_selector(t: &session_api::TmuxWallTarget, version: Option<&str>) -> String {
        if t.id.starts_with('$') && t.id.len() > 1 && t.id[1..].bytes().all(|b| b.is_ascii_digit())
        {
            t.id.clone()
        } else {
            Self::tmux_selector(version, &t.name)
        }
    }

    /// send-keys 键名白名单：tmux 键名字符集（字母开头，字母/数字/短横线，≤12；
    /// 单个字母数字也放行；`M-` + 单个可打印字符放行——readline 词操作 M-b/M-f/
    /// yank-last-arg M-. 等）。键名按白名单过、字面文本走 -l 单引号转义，注入面归零。
    fn tmux_wall_key_ok(k: &str) -> bool {
        let b = k.as_bytes();
        (b.len() == 1 && b[0].is_ascii_alphanumeric())
            || (b.len() >= 2
                && b.len() <= 12
                && b[0].is_ascii_alphabetic()
                && b[1..]
                    .iter()
                    .all(|&c| c.is_ascii_alphanumeric() || c == b'-'))
            || (b.len() == 3 && b[0] == b'M' && b[1] == b'-' && b[2].is_ascii_graphic())
    }

    /// 会话大屏抓取命令：**一次 exec 抓全部目标**（快照轮询的远端成本=每周期
    /// 一条命令）。帧协议防碰撞（坑 80/81 同族教训：pane 内容是任意字节，绝不
    /// 能靠「内容里不会有标记行」赌帧界——用户屏幕上完全可能打出分隔串）：
    ///
    ///   @@WALL|<目标下标>|<字节数>|<pane 高度>\n <恰好 n 字节快照> … @@WALL|END\n
    ///
    /// 快照先落 shell 变量再对**同一份**变量计字节数（wc -c 恒字节数，与
    /// locale 无关；哨兵 x 保尾换行，`${out%x}` 只摘哨兵——内容自身以 x 结尾
    /// 时摘掉的也是哨兵那一个，内容的 x 原样保留）。解析按数取字节，绝不在
    /// 内容里找标记——内容长什么样都破不了帧（碰撞由单测钉死）。`-e`（带色）
    /// 不支持时 case 空串回落朴素捕获（POSIX case，无 `||` 无重定向）。
    /// pane 高度（`#{pane_height}`）用 display-message 顺带取——前端「当前屏
    /// 完整可见」高度约束的度量源（快照恒多抓 40 行历史，没有它就不知道哪段
    /// 是当前屏）；display-message 失败/非数字落 0=前端退化按宽缩放，绝不拖累
    /// 本格快照。Windows cmd 跑不了这串（$()/case），但大屏入口只在探测到
    /// tmux 的主机出现=天然 POSIX 域；探针那种「全平台零复合」约束（见
    /// tmux_probe_cmd 注释）在此不适用。
    pub(crate) fn tmux_wall_cmd(
        targets: &[session_api::TmuxWallTarget],
        version: Option<&str>,
    ) -> String {
        let mut sels: Vec<String> = Vec::new();
        for t in targets {
            sels.push(Self::tmux_sq(&Self::tmux_wall_selector(t, version)));
        }
        // 整条复合串经 sh -c 送达（fish/csh 的 login shell 解析不了 POSIX 复合
        // 语法——Wall 入口对探测到 tmux 的主机开放，不能假设 POSIX shell）
        Self::tmux_sh(&format!(
            "i=0; for t in {}; do out=$(tmux capture-pane -p -e -t \"$t:\" -S -40; printf x); \
             out=${{out%x}}; case \"$out\" in \"\") out=$(tmux capture-pane -p -t \"$t:\" -S -40; \
             printf x); out=${{out%x}};; esac; n=$(printf %s \"$out\" | wc -c); \
             h=$(tmux display-message -p -t \"$t:\" '#{{pane_height}}' 2>/dev/null); \
             case \"$h\" in \"\"|*[!0-9]*) h=0;; esac; \
             printf '@@WALL|%s|%s|%s\\n' \"$i\" \"$n\" \"$h\"; printf %s \"$out\"; i=$((i+1)); done; \
             printf '@@WALL|END\\n'",
            sels.join(" ")
        ))
    }

    /// 解析大屏帧载荷（协议见 tmux_wall_cmd）。返回与 targets 对齐的格子数组；
    /// 缺 END=载荷被截断（通道中断/超限）——**整包作废**（宁可整帧不留，不可
    /// 半真半假），调用方保留上一帧。字节数越过载荷末尾同样整包作废。
    pub(crate) fn parse_tmux_wall(
        out: &[u8],
        want: usize,
    ) -> std::result::Result<Vec<session_api::TmuxWallCell>, String> {
        let mut cells: Vec<session_api::TmuxWallCell> = (0..want)
            .map(|_| session_api::TmuxWallCell {
                ok: false,
                text: String::new(),
                rows: 0,
            })
            .collect();
        let b = out;
        let mut pos = 0usize;
        let mut end = false;
        while pos < b.len() {
            let Some(nl) = b[pos..].iter().position(|&c| c == b'\n') else {
                break;
            };
            // 帧标记行是 ASCII；非 ASCII（坏字节所在行）落到 None → 游散行跳过
            let line = std::str::from_utf8(&b[pos..pos + nl])
                .ok()
                .map(|s| s.trim_end_matches('\r'))
                .unwrap_or("");
            if line == "@@WALL|END" {
                end = true;
                break;
            }
            if let Some(rest) = line.strip_prefix("@@WALL|") {
                // 第三段=pane 高度（前端「当前屏完整」高度约束的度量源）；缺席/
                // 非数字落 0=前端退化按宽缩放（老帧兼容天然成立，无需版本协商）
                let mut it = rest.splitn(3, '|');
                let (Some(idx), Some(nstr), Some(rstr)) = (it.next(), it.next(), it.next()) else {
                    pos += nl + 1;
                    continue;
                };
                let (Ok(i), Ok(n)) = (idx.trim().parse::<usize>(), nstr.trim().parse::<usize>())
                else {
                    pos += nl + 1;
                    continue;
                };
                let rows = rstr.trim().parse::<u32>().unwrap_or(0);
                let start = pos + nl + 1;
                let Some(stop) = start.checked_add(n).filter(|v| *v <= b.len()) else {
                    break;
                };
                if let Some(c) = cells.get_mut(i) {
                    *c = session_api::TmuxWallCell {
                        ok: n > 0,
                        text: String::from_utf8_lossy(&b[start..stop]).into_owned(),
                        rows,
                    };
                }
                pos = stop;
            } else {
                pos += nl + 1; // 游散行：帧界靠字节数不靠行扫描，跳过即可
            }
        }
        if !end {
            return Err("大屏载荷不完整（通道中断或超限）".into());
        }
        Ok(cells)
    }

    /// 探测远端 tmux（SSH 会话专用）。失败/超时**保留上次结果**——断线后

    /// exec_fresh 必失败，而断线横幅要展示的恰是断线前仍在运行的会话清单。
    pub async fn tmux_probe(&self, sid: &str) -> Result<session_api::TmuxStatus> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 探测仅支持 SSH 会话".into()));
        }
        // 探针发出时刻：校正按「快照请求时刻」判 attach 是否已稳定（见 tmux_reconcile_attached）
        let probe_start = std::time::Instant::now();
        if let Some((out, _)) = Self::tmux_exec(&h, &Self::tmux_probe_cmd(), 64 * 1024).await {
            let status = Self::parse_tmux_probe(&out);
            let clients = parse_tmux_clients(&out);
            *h.tmux.lock().unwrap() = status.clone();
            // 先按 id 对账改名（名牌/格子标题/清单跟着远端实况走），再校 attach 残留
            //（同一次快照里既有新名也有客户端数，顺序不能反——按名找旧记录会先误判）
            Self::tmux_reconcile_names(&h, &status);
            Self::tmux_reconcile_view(&h, &status, clients.as_deref(), probe_start);
            return Ok(status);
        }
        let last = h.tmux.lock().unwrap().clone();
        Ok(last)
    }
    /// 会话大屏（监控墙）：全部 tmux 会话的只读快照墙。与面板格子的本质区别：
    /// 格子=每格一条活 PTY 通道（attach 客户端，可交互）；大屏=每周期**一次**
    /// exec 抓全部当前屏（capture-pane，零客户端零 PTY）——16 格毫无压力，
    /// 这正是「监控墙看、工作台用」的分工（用户原话：像监控多个摄像头）。
    /// Err 时前端保留上一帧继续呈现（照片墙容忍单拍失败，不闪空白）。
    pub async fn tmux_wall_snapshot(
        &self,
        sid: &str,
        mut targets: Vec<session_api::TmuxWallTarget>,
    ) -> Result<Vec<session_api::TmuxWallCell>> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 大屏仅支持 SSH 会话".into()));
        }
        targets.retain(|t| !t.id.trim().is_empty() || !t.name.trim().is_empty());
        if targets.is_empty() {
            return Ok(Vec::new());
        }
        // 上限防御：载荷有 4MB 帽，目标超限截断（GUI 清单来自探针到不了 32；
        // 直调 API 打歪了也只截断不炸）
        targets.truncate(32);
        let version = h.tmux.lock().unwrap().version.clone();
        let cmd = Self::tmux_wall_cmd(&targets, version.as_deref());
        match Self::tmux_exec_raw(&h, &cmd, 4 * 1024 * 1024).await {
            TmuxExecOut::Done(out, _, _) => {
                Self::parse_tmux_wall(&out, targets.len()).map_err(Error::InvalidInput)
            }
            _ => Err(Error::InvalidInput("capture 通道未完成".into())),
        }
    }

    /// 大屏单格输入命令构造：tmux send-keys（服务端 API，**零客户端**——小格
    /// 不挂 attach 客户端就不拽会话窗口尺寸，坑 84 教训的正解：无扰操作走服务
    /// 端 API 不走键入）+ 同一 exec 立即补拍单格（发送+取证一趟往返，反馈
    /// ~200ms，不等节拍）。lit=字面文本（`-l` + `--` 终结选项，负号开头的
    /// 文本也不被 getopt 吃成旗标）；keys=tmux 键名（Enter/BSpace/C-c…，入此
    /// 前已过 tmux_wall_key_ok 白名单）。捕获段与 tmux_wall_cmd 的循环体同款
    /// （含 pane 高度段），帧协议同款（下标恒 0，复用 parse_tmux_wall 取 0 号格）。
    pub(crate) fn tmux_wall_input_cmd(
        target: &session_api::TmuxWallTarget,
        lit: &str,
        keys: &[String],
        version: Option<&str>,
    ) -> String {
        let mut s = format!(
            "t={}; ",
            Self::tmux_sq(&Self::tmux_wall_selector(target, version))
        );
        if !lit.is_empty() {
            s += &format!("tmux send-keys -t \"$t:\" -l -- {}; ", Self::tmux_sq(lit));
        }
        for k in keys {
            s += &format!("tmux send-keys -t \"$t:\" {}; ", Self::tmux_sq(k));
        }
        s += "out=$(tmux capture-pane -p -e -t \"$t:\" -S -40; printf x); out=${out%x}; \
              case \"$out\" in \"\") out=$(tmux capture-pane -p -t \"$t:\" -S -40; \
              printf x); out=${out%x};; esac; n=$(printf %s \"$out\" | wc -c); \
              h=$(tmux display-message -p -t \"$t:\" '#{pane_height}' 2>/dev/null); \
              case \"$h\" in \"\"|*[!0-9]*) h=0;; esac; \
              printf '@@WALL|%s|%s|%s\\n' 0 \"$n\" \"$h\"; printf %s \"$out\"; \
              printf '@@WALL|END\\n'";
        Self::tmux_sh(&s)
    }

    /// 大屏 pane 贴格子命令构造：`resize-window -x -y` 把 pane 调成格子字符预算
    /// （TUI 收 SIGWINCH 重绘满格——contain 适配对宽高比失衡的格子只能 letterbox，
    /// htop 缩块沉底，用户复验判「没全屏」；让 pane 长成格子形状是唯一真解）。
    /// **守卫**：`list-panes` 单窗格（多窗格 workspace 是用户的活布局，绝不
    /// reshape）。零客户端守卫**真机证伪后拆除**：主视图 attach+大屏同看是主
    /// 场景（真机 list-clients 恒有自家客户端），而 resize-window 有客户端在场
    /// 照样成功——代价（attach 端画面随墙缩放）由「关墙恢复」支付：resize 前
    /// 记录原窗口尺寸+window-size 选项，emit `@@FIT|<下标>|<ow>|<oh>|<ws>` 行
    /// （下标对齐请求 targets；ws 空段=原本未设；ow/oh 非数字=极老 tmux 不回执
    /// 该目标）。**resize-window 会把 window-size 钉成 manual 粘住**（真机实证：
    /// 选项恒 manual、attach 客户端此后不再跟随），不还原=用户布局永久变形，
    /// 故恢复是本机制的一半而非可选项。目标/列/行按 `set --` 三元组传参（名字
    /// 任意字符不破循环形状，sq 转义同抓取命令）；列/行钳位成纯数字（注入面归
    /// 零）。老 tmux 无 resize-window 时命令失败被 2>/dev/null 吞——前端 contain
    /// 兜底照常呈现。
    pub(crate) fn tmux_wall_fit_cmd(
        fits: &[session_api::TmuxWallFit],
        version: Option<&str>,
    ) -> String {
        let mut setargs = String::new();
        for f in fits {
            let t = session_api::TmuxWallTarget {
                id: f.id.clone(),
                name: f.name.clone(),
            };
            let sel = Self::tmux_sq(&Self::tmux_wall_selector(&t, version));
            let c = f.cols.clamp(12, 400);
            let r = f.rows.clamp(5, 200);
            setargs += &format!(" {} {} {}", sel, c, r);
        }
        Self::tmux_sh(&format!(
            "i=0; set --{}; while [ \"$#\" -ge 3 ]; do t=$1; c=$2; r=$3; shift 3; \
             np=$(tmux list-panes -t \"$t:\" 2>/dev/null | wc -l); \
             if [ \"$np\" -eq 1 ]; then \
             ow=$(tmux display-message -p -t \"$t:\" '#{{window_width}}' 2>/dev/null); \
             oh=$(tmux display-message -p -t \"$t:\" '#{{window_height}}' 2>/dev/null); \
             case \"$ow\" in \"\"|*[!0-9]*) ow=0;; esac; \
             case \"$oh\" in \"\"|*[!0-9]*) oh=0;; esac; \
             ws=$(tmux show-options -t \"$t:\" window-size 2>/dev/null | cut -d' ' -f2); \
             tmux resize-window -t \"$t:\" -x \"$c\" -y \"$r\" 2>/dev/null; \
             printf '@@FIT|%s|%s|%s|%s\\n' \"$i\" \"$ow\" \"$oh\" \"$ws\"; fi; \
             i=$((i+1)); done; printf '@@FIT|END\\n'",
            setargs
        ))
    }

    /// 解析贴格子回执（协议见 tmux_wall_fit_cmd）：`@@FIT|<下标>|<原宽>|<原高>|
    /// <原 window-size>`，缺 END=载荷截断整包作废（同快照契约）。下标对齐请求
    /// targets 取名（名字不进帧=| 碰撞免疫）；尺寸取不到（0）=原始态未知、恢复
    /// 无法进行，不回执该目标；ws 空段=原本未设（恢复时 unset 回去）。
    pub(crate) fn parse_tmux_wall_fit(
        out: &[u8],
        fits: &[session_api::TmuxWallFit],
    ) -> std::result::Result<Vec<session_api::TmuxWallFitResult>, String> {
        let mut outv: Vec<Option<session_api::TmuxWallFitResult>> =
            (0..fits.len()).map(|_| None).collect();
        let mut end = false;
        let mut pos = 0usize;
        while pos < out.len() {
            let Some(nl) = out[pos..].iter().position(|&c| c == b'\n') else {
                break;
            };
            let line = std::str::from_utf8(&out[pos..pos + nl])
                .ok()
                .map(|s| s.trim_end_matches('\r'))
                .unwrap_or("");
            if line == "@@FIT|END" {
                end = true;
                break;
            }
            if let Some(rest) = line.strip_prefix("@@FIT|") {
                let mut it = rest.splitn(4, '|');
                let (Some(idx), Some(ow), Some(oh)) = (it.next(), it.next(), it.next()) else {
                    pos += nl + 1;
                    continue;
                };
                let ws = it.next().unwrap_or("");
                let (Ok(i), Ok(w), Ok(hh)) = (
                    idx.trim().parse::<usize>(),
                    ow.trim().parse::<u32>(),
                    oh.trim().parse::<u32>(),
                ) else {
                    pos += nl + 1;
                    continue;
                };
                // 尺寸取不到（0）=原始态未知，恢复无法进行——不回执该目标（不恢复）
                if w > 0 && hh > 0 {
                    if let (Some(slot), Some(f)) = (outv.get_mut(i), fits.get(i)) {
                        *slot = Some(session_api::TmuxWallFitResult {
                            id: f.id.clone(),
                            name: f.name.clone(),
                            orig_w: w,
                            orig_h: hh,
                            orig_ws: ws.trim_end_matches('\r').to_string(),
                        });
                    }
                }
            }
            pos += nl + 1;
        }
        if !end {
            return Err("贴格子载荷不完整（通道中断或超限）".into());
        }
        Ok(outv.into_iter().flatten().collect())
    }

    /// 大屏 pane 贴格子：把 pane 调成格子字符预算并回执原样（见
    /// tmux_wall_fit_cmd）。失败（老 tmux/守卫拦截/通道抖动）由前端 contain 兜底
    /// 吸收，绝不拖累快照链路；300ms 节拍的 pane_height 就是「贴上了没」的反馈环。
    pub async fn tmux_wall_fit(
        &self,
        sid: &str,
        mut fits: Vec<session_api::TmuxWallFit>,
    ) -> Result<Vec<session_api::TmuxWallFitResult>> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 大屏仅支持 SSH 会话".into()));
        }
        fits.retain(|f| !f.id.trim().is_empty() || !f.name.trim().is_empty());
        if fits.is_empty() {
            return Ok(Vec::new());
        }
        fits.truncate(32);
        let version = h.tmux.lock().unwrap().version.clone();
        let cmd = Self::tmux_wall_fit_cmd(&fits, version.as_deref());
        match Self::tmux_exec_raw(&h, &cmd, 64 * 1024).await {
            TmuxExecOut::Done(out, _, _) => {
                Self::parse_tmux_wall_fit(&out, &fits).map_err(Error::InvalidInput)
            }
            // 歧义态（找茬四轮 A2 同族）：resize 可能已生效而回执丢失——原样
            // 没记录下来=该格关墙无法恢复，window-size 的 manual 粘住无人解开。
            // 文案点破「可能已生效 + 该格不恢复」，绝不谎报纯失败。
            TmuxExecOut::Dispatched => Err(Error::InvalidInput(
                "resize 已发出但回执丢失：贴格可能已生效，此格关墙将无法恢复原尺寸/选项".into(),
            )),
            _ => Err(Error::InvalidInput("resize 通道未完成".into())),
        }
    }

    /// 关大屏恢复命令构造：resize 回原尺寸 + window-size 选项原样交还（UNSET=
    /// unset 回去；KEEP=只恢复尺寸不动选项）。ws 白名单外的值（前端透传脏数据）
    /// 在 case 里没有臂=什么都不做，sq 转义兜底保证它只是死字符串。
    ///
    /// **manual 一律解钉成 UNSET**（找茬五轮 A-3）：resize-window 把 window-size
    /// 钉成 manual 粘住，回执里的 manual 无从区分「用户本就手动钉了」与「本机制
    /// /崩溃残留钉上的」——原样交还 manual 等于把贴格变形（或崩溃残留）永久化，
    /// attach 客户端永不再跟随；unset 让窗口重新按在场客户端重算（tmux 的
    /// options_push_changes 收尾必走 recalculate_sizes），才是可自愈终态。
    ///
    /// **恢复尺寸不套贴格预算钳**（找茬五轮 A-1）：orig 是 fit 回执带回的真实
    /// 原窗口尺寸，4K/带鱼屏小字体轻松超 400 列——按 fit 预算钳会把「恢复原样」
    /// 变成「恢复成 400 列」。钳位域改用 tmux 自身接受域 1..=10000（其
    /// WINDOW_MAXIMUM），防注入只需纯数字，range 只防荒诞值。
    pub(crate) fn tmux_wall_restore_cmd(
        items: &[session_api::TmuxWallRestoreItem],
        version: Option<&str>,
    ) -> String {
        let mut setargs = String::new();
        for it in items {
            // id 优先寻址（fit 回执带回）：墙开着期间会话改名后按旧名恢复会
            // 静默落空（2>/dev/null 吞掉=布局不还原）；老 tmux 无 id 按名退化
            let t = session_api::TmuxWallTarget {
                id: it.id.clone(),
                name: it.name.clone(),
            };
            let sel = Self::tmux_sq(&Self::tmux_wall_selector(&t, version));
            let c = it.cols.clamp(1, 10000);
            let r = it.rows.clamp(1, 10000);
            let ws = match it.ws.as_str() {
                "" | "manual" => "UNSET",
                v @ ("latest" | "largest" | "smallest") => v,
                _ => "KEEP",
            };
            setargs += &format!(" {} {} {} {}", sel, c, r, Self::tmux_sq(ws));
        }
        Self::tmux_sh(&format!(
            "set --{}; while [ \"$#\" -ge 4 ]; do t=$1; ow=$2; oh=$3; ws=$4; shift 4; \
             tmux resize-window -t \"$t:\" -x \"$ow\" -y \"$oh\" 2>/dev/null; \
             case \"$ws\" in UNSET) tmux set-window-option -u -t \"$t:\" window-size 2>/dev/null;; \
             manual|latest|largest|smallest) tmux set-window-option -t \"$t:\" window-size \"$ws\" 2>/dev/null;; esac; done",
            setargs
        ))
    }

    /// 关大屏恢复：把贴格子借走的窗口几何与 window-size 选项原样交还（见
    /// tmux_wall_fit_cmd 恢复段）。前端在墙卸载时发起；项为空=无事发生。
    pub async fn tmux_wall_fit_restore(
        &self,
        sid: &str,
        mut items: Vec<session_api::TmuxWallRestoreItem>,
    ) -> Result<()> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 大屏仅支持 SSH 会话".into()));
        }
        items.retain(|it| !it.id.trim().is_empty() || !it.name.trim().is_empty());
        if items.is_empty() {
            return Ok(());
        }
        items.truncate(32);
        let version = h.tmux.lock().unwrap().version.clone();
        let cmd = Self::tmux_wall_restore_cmd(&items, version.as_deref());
        match Self::tmux_exec_raw(&h, &cmd, 16 * 1024).await {
            TmuxExecOut::Done(_, _, _) => Ok(()),
            _ => Err(Error::InvalidInput("恢复通道未完成".into())),
        }
    }

    /// 大屏单格输入：字面文本/键名送达指定会话并立即补拍（见 tmux_wall_input_cmd）。
    /// 校验：SSH 会话、目标非空、键名白名单、键数/字面长度帽、字面控制字符闸
    /// （只放行 \n\r\t——send-keys -l 会原样送达，终端里即换行/回车/制表）。
    pub async fn tmux_wall_input(
        &self,
        sid: &str,
        target: session_api::TmuxWallTarget,
        lit: String,
        keys: Vec<String>,
    ) -> Result<session_api::TmuxWallCell> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 大屏输入仅支持 SSH 会话".into()));
        }
        if target.id.trim().is_empty() && target.name.trim().is_empty() {
            return Err(Error::InvalidInput(
                "大屏输入缺少目标（id/name 至少其一）".into(),
            ));
        }
        if keys.len() > 16 {
            return Err(Error::InvalidInput("单次输入键数超限（≤16）".into()));
        }
        for k in &keys {
            if !Self::tmux_wall_key_ok(k) {
                return Err(Error::InvalidInput(format!("非法键名：{k}")));
            }
        }
        if lit.chars().count() > 8192 {
            return Err(Error::InvalidInput("字面输入超限（≤8192 字符）".into()));
        }
        if lit
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t')
        {
            return Err(Error::InvalidInput("字面输入含非法控制字符".into()));
        }
        let version = h.tmux.lock().unwrap().version.clone();
        let cmd = Self::tmux_wall_input_cmd(&target, &lit, &keys, version.as_deref());
        match Self::tmux_exec_raw(&h, &cmd, 4 * 1024 * 1024).await {
            TmuxExecOut::Done(out, _, _) => {
                let mut cells = Self::parse_tmux_wall(&out, 1).map_err(Error::InvalidInput)?;
                // 墙视图里人类回车提交命令，同样证明新连接可用（与主终端同口径）。
                if SessionHandle::is_command_submit(&lit) || SessionHandle::is_tmux_submit(&keys) {
                    h.complete_reconfirm().await;
                }
                Ok(cells.swap_remove(0))
            }
            // 歧义态（找茬四轮 A2）：send-keys 与补拍是同一条远端命令，链路在
            // send-keys 之后断开时键入**可能已生效**——按失败报会让用户重发双发。
            // 文案点破「结果未知 + 勿重发」，出路是画面下一拍（2s 快照自带自证）。
            TmuxExecOut::Dispatched => Err(Error::InvalidInput(
                "键入已发出但通道中断：结果未知，请以画面下一拍为准，勿立即重发".into(),
            )),
            TmuxExecOut::NotDispatched => Err(Error::InvalidInput(
                "键入送达失败：通道不稳，画面保持上一拍".into(),
            )),
        }
    }

    /// 规范化后的 tmux 会话名白名单：字母/数字/下划线开头，后接字母/数字/
    /// 下划线/短横线，1–64 字节。白名单免去引号/注入顾虑（创建命令照旧单引号
    /// 包裹，双保险）；空格仍不收。长度按 UTF-8 字节算。
    pub(crate) fn tmux_session_name_ok(name: &str) -> bool {
        if name.is_empty() || name.len() > 64 {
            return false;
        }
        let mut chars = name.chars();
        let Some(first) = chars.next() else {
            return false;
        };
        (first.is_alphanumeric() || first == '_')
            && chars.all(|c| c.is_alphanumeric() || c == '_' || c == '-')
    }

    /// 输入名先按 tmux 3.2–3.5 的传统规则把 `.`/`:` 清理为 `_`：这些版本并
    /// 非拒绝点号，而是创建成下划线名；后续版本对此规则又有变化。应用统一采用
    /// 此兼容口径，前端同步预告实际名称，避免静默改名或远端版本行为漂移。
    pub(crate) fn tmux_session_name_normalize(name: &str) -> Option<String> {
        let normalized: String = name
            .trim()
            .chars()
            .map(|c| if c == '.' || c == ':' { '_' } else { c })
            .collect();
        Self::tmux_session_name_ok(&normalized).then_some(normalized)
    }

    /// 同名预检：tmux ≥3.1 用 `=name` 精确选择器（防 work 前缀误中 workshop），
    /// 老版本退回普通名（tmux 自身前缀匹配——保守误报「已存在」好过静默撞车）。
    /// 结果走 `@@HAS` 输出标记（compound 的 rc 被 echo 抹平，不能靠 exit_code）。
    pub(crate) fn tmux_session_has_cmd(version: Option<&str>, name: &str) -> String {
        let sel = Self::tmux_selector(version, name);
        Self::tmux_sh(&format!(
            "tmux has-session -t {} 2>/dev/null && printf '@@HAS\\n'; echo",
            Self::tmux_sq(&sel)
        ))
    }

    /// 创建命令：分离创建（`-d`，不抢任何屏幕）；rc 走 `@@RC|N` 标记回传
    /// （exec 复合命令的 exit_code 不可靠，标记紧贴 $? 才是真值）。
    pub(crate) fn tmux_session_create_cmd(name: &str) -> String {
        Self::tmux_sh(&format!(
            "tmux new-session -d -s {}; printf '@@RC|%s\\n' $?; echo",
            Self::tmux_sq(name)
        ))
    }

    /// 新建 tmux 会话：远端 `tmux new-session -d -s <名>`。同名预检先行（tmux 对
    /// 重复名的报错走 stderr，exec 通道只回 stdout——预检把最常见的「已存在」翻
    /// 成可读错误；预检与创建之间的竞态由 new-session 自身 rc 兜底）。创建本身
    /// 只落一个后台会话，接入走前端既有链路（探针刷新清单 → attach/switch）。
    pub async fn tmux_session_create(&self, sid: &str, name: &str) -> Result<()> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 仅支持 SSH 会话".into()));
        }
        {
            // 状态门与 tmux_attach/tmux_restore 同族对齐（demo 镜像此前比核心
            // 严——断连时 demo 报「会话未连接」、核心报「创建通道未完成」，错误面
            // 劈叉；统一收在核心）
            let st = *h.state.lock().await;
            if matches!(st, SessionState::Disconnected | SessionState::Closed) {
                return Err(Error::InvalidInput(
                    "会话未连接：请先重连再建 tmux 会话".into(),
                ));
            }
        }
        let Some(name) = Self::tmux_session_name_normalize(name) else {
            return Err(Error::InvalidInput(
                "非法的 tmux 会话名：1–64 字节，首字符为字母/数字/中文/下划线，其余可含连字符；点号和冒号会转为下划线"
                    .into(),
            ));
        };
        let version = h.tmux.lock().unwrap().version.clone();
        if let Some((out, _)) = Self::tmux_exec(
            &h,
            &Self::tmux_session_has_cmd(version.as_deref(), &name),
            4 * 1024,
        )
        .await
        {
            if out.contains("@@HAS") {
                return Err(Error::InvalidInput(format!("tmux 会话 {name} 已存在")));
            }
        }
        match Self::tmux_exec(&h, &Self::tmux_session_create_cmd(&name), 4 * 1024).await {
            Some((out, _)) => {
                let rc = out
                    .lines()
                    .find_map(|l| l.strip_prefix("@@RC|"))
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if rc == "0" {
                    // 审计与 tmux_attach 同级对齐（创建是一次远端变更动作；demo
                    // 镜像早就有此事件——审计对账口径一致）
                    Ok(())
                } else {
                    Err(Error::InvalidInput(if rc.is_empty() {
                        "创建未确认（远端未回传结果）".into()
                    } else {
                        format!("创建失败（tmux rc={rc}）——可能同名会话刚出现，或远端 tmux 拒绝")
                    }))
                }
            }
            None => Err(Error::InvalidInput("创建通道未完成".into())),
        }
    }

    /// 改名跟随对账（探针后调用）：tmux 侧改了会话名（C-b $ / 别处 rename-session）
    /// 后，格子是 attach 在同一会话上的 client 照常工作，但按名记的标题/清单/主视
    /// 图名牌会与实况脱节——去重、两路视图防呆、重建全按名认，脱节即防呆失效。
    /// 面板按**不可变 session_id**（`$N`，改名不换）认会话：探针快照里有 id 的会话，
    /// 同 id 不同名即改名——格子显示名、愿望清单、主视图名牌一并原位刷新（保序）。
    /// id 缺失（极老 tmux）退化按名认，行为同旧版。
    pub(crate) fn tmux_reconcile_names(h: &SessionHandle, status: &session_api::TmuxStatus) {
        if !status.available {
            return;
        }
        let by_id: HashMap<&str, &session_api::TmuxSession> = status
            .sessions
            .iter()
            .filter(|s| !s.id.is_empty())
            .map(|s| (s.id.as_str(), s))
            .collect();
        // 锁序同 list_sessions/pane_open_inner：panes → wishlist → tmux_view
        let panes = h.panes.lock().unwrap();
        let mut wish = h.pane_wishlist.lock().unwrap();
        let mut view = h.tmux_view.lock().unwrap();
        // 纪元闸：id 只在 tmux 服务器一生内唯一，服务器重启后从 $0 重排——快照的
        // server_pid 与记录落账时不同即跨纪元，同 id 是别的会话，一切按 id 的跟随
        // 都不可信（名字不动；摘除/重建按名另有人管）。任一侧 pid 未知（0）不拦。
        let epoch_ok = |born: u32, now: u32| born == 0 || now == 0 || born == now;
        // 第一遍：格子名原位刷新并**收集改名对**。清单不能在循环里逐条改——连环改名
        // （b→c 且 a→b 同轮）会让后处理的格子按「旧名」find 命中先处理格子刚写入的
        // 条目，清单错绑（关格误删别人的项 → 死后不重建、格子静默丢失）。
        let mut renames: Vec<(String, String)> = Vec::new();
        for p in panes.values() {
            if p.tmux_sid.is_empty() {
                continue; // 老记录拿不到 id：保持按名（下次重建换装补上 id）
            }
            let Some(fresh) = by_id.get(p.tmux_sid.as_str()) else {
                continue; // 不在快照里：可能刚掉线，名字不动（重建/摘除另有人管）
            };
            if !epoch_ok(p.born_server_pid, fresh.server_pid) {
                continue;
            }
            let old = p.name();
            if old != fresh.name {
                p.set_name(fresh.name.clone());
            }
            renames.push((old, fresh.name.clone()));
        }
        // 第二遍：清单一次性替换，**每个清单条目至多消费一个未消费的改名对**——
        // 顺序无关（a→b、b→c 时先改完的条目不再被下一个改名对吞掉）
        if !renames.is_empty() {
            let mut consumed = vec![false; renames.len()];
            for w in wish.iter_mut() {
                if let Some((i, (_, to))) = renames
                    .iter()
                    .enumerate()
                    .find(|(i, (from, _))| !consumed[*i] && w.as_str() == from.as_str())
                {
                    consumed[i] = true;
                    *w = to.clone();
                }
            }
        }
        // 主视图记录按 id 跟随改名——格子独占与「格子也在看」同一条规则（此前格子
        // 循环各改各的，纯主视图场景改名后名牌停在旧名，快接钮面/切换逻辑全部跟着
        // 错）。绑定指向同一会话时一并换名（tmux_bound 下发的是当下名）。跨纪元不跟
        // （同 id 已是别的会话）。身份已知时这一步与 tmux_reconcile_view 落事实重复，
        // 留给身份未知。
        if let Some(id) = view.session_id.clone().filter(|i| !i.is_empty()) {
            if let Some(fresh) = by_id
                .get(id.as_str())
                .filter(|s| epoch_ok(view.server_pid, s.server_pid))
            {
                if view.session.as_deref() != Some(fresh.name.as_str()) {
                    view.session = Some(fresh.name.clone());
                }
                if let Some(b) = view.bound.as_mut().filter(|b| b.id == id) {
                    b.name = fresh.name.clone();
                }
            }
        }
    }

    /// 会话在清单里的 tmux 服务器 pid（纪元）：id 在手按 id，否则按名；找不到=0（未知）。
    fn tmux_session_pid(sessions: &[session_api::TmuxSession], id: &str, name: &str) -> u32 {
        sessions
            .iter()
            .find(|s| {
                (!id.is_empty() && s.id == id)
                    || (id.is_empty() && !s.name.is_empty() && s.name == name)
            })
            .map(|s| s.server_pid)
            .unwrap_or(0)
    }

    /// 客户端所接会话的绑定（名字取回包里的当下名，纪元取会话清单）。
    fn tmux_client_fact(h: &SessionHandle, c: &TmuxClient) -> TmuxBinding {
        let server_pid = Self::tmux_session_pid(
            &h.tmux.lock().unwrap().sessions,
            &c.session_id,
            &c.session_name,
        );
        TmuxBinding {
            name: c.session_name.clone(),
            id: c.session_id.clone(),
            server_pid,
        }
    }

    /// 主视图记录对齐服务器事实（探针后调用）。身份已知（主 PTY 的 tty 在手、回包
    /// 带 tty 段、恰好一个客户端命中）时，记录**就是**「tty 等于主 PTY 的 tty 的那个
    /// 客户端所接的会话」：有就落账（含用户在 tmux 里 C-b s 切到的会话与改名），
    /// 没有就清（用户 C-b d、会话结束、别处 detach）——不靠窗口、不靠双拍，陈旧
    /// 记录当场消失。接入在途（`pending`）时不按「没有我的客户端」清：注入的 attach
    /// 行还没被 shell 读到时客户端本来就不在。
    /// 「回到 shell」对绑定的作用只有一条规则，在 `TmuxView::seen_in_shell`：绑定
    /// 待恢复（重连后、接回去之前）时保留，否则随记录一起清。
    /// 身份未知时退回启发式（tmux_reconcile_attached）。
    pub(crate) fn tmux_reconcile_view(
        h: &SessionHandle,
        status: &session_api::TmuxStatus,
        clients: Option<&[TmuxClient]>,
        probe_start: std::time::Instant,
    ) {
        if !status.available {
            return;
        }
        let tty = h.tmux_view.lock().unwrap().tty.clone();
        // 清单不带 tty 段（None）= 身份不可用：读成「零客户端」会把记录当残留清掉
        let located = clients
            .map(|list| locate(list, tty.as_deref()))
            .unwrap_or(Locate::Unknown);
        match located {
            Locate::Known(None) => {
                let mut v = h.tmux_view.lock().unwrap();
                if v.pending.is_none() {
                    v.seen_in_shell();
                }
            }
            Locate::Known(Some(c)) => {
                let fact = TmuxBinding {
                    name: c.session_name.clone(),
                    id: c.session_id.clone(),
                    server_pid: Self::tmux_session_pid(
                        &status.sessions,
                        &c.session_id,
                        &c.session_name,
                    ),
                };
                let mut v = h.tmux_view.lock().unwrap();
                let settled = v.attached().is_some_and(|a| a.is_same(&fact))
                    && v.session.as_deref() == Some(fact.name.as_str())
                    && v.pending.is_none();
                if !settled {
                    v.set_attached(&fact);
                }
            }
            Locate::Unknown => Self::tmux_reconcile_attached(h, status, probe_start),
        }
    }

    /// 身份未知时的主视图记录校正（启发式，只在别无证据时使用）。记录是下发时
    /// 按假设落下的，此后只做一件事：探针**证伪**它。会话已不存在即判残留清掉；
    /// 有任何客户端（可能是他机）时保守不动——所以同一主机的别的标签正看着那个
    /// 会话时，残留记录永远清不掉，这正是身份必须已知的理由（`tmux_view.rs`）。
    /// 快照只能证伪「探针发出前已稳定」的 attach：注入晚于探针发出（快照必然看不到
    /// 它的客户端）或发出前 5s 内刚注入（client 可能还没连上）都不校正——按**探针
    /// 发出时刻**比，不按返回时刻算年龄：exec 慢回（高负载 sshd 数秒）时年龄已过期，
    /// 快照却仍是注入前的旧景，会把合法 attach 清掉（审查轮二 P2）。
    /// 零客户端臂另要双拍确认（找茬四轮 A5）：「会话不存在/跨纪元」是确定残留，
    /// 立即清；「会话在但 attached==0」是歧义——注入行悬在输入缓冲时 client 注册
    /// 可以晚于 fresh 窗任意久，单拍误清后「已在主视图」防呆失效、可二次明文注入。
    /// 第一拍只武装，第二拍仍零才清；中间见到客户端即解除。
    pub(crate) fn tmux_reconcile_attached(
        h: &SessionHandle,
        status: &session_api::TmuxStatus,
        probe_start: std::time::Instant,
    ) {
        if !status.available {
            return;
        }
        let mut v = h.tmux_view.lock().unwrap();
        let fresh = v
            .issued_at
            .is_some_and(|t| t + std::time::Duration::from_secs(5) > probe_start);
        if fresh {
            return;
        }
        // 校正判「已不存在/零客户端」：id 在手按 id 认（改名不当残留清）；id 缺失
        // 退化按名。跨纪元（server_pid 对不上，tmux 服务器重启=所有 client 已死）
        // 记录必失效，直接清。
        let stale: Option<bool> = v.session.as_deref().and_then(|cur| {
            let found = v
                .session_id
                .as_deref()
                .filter(|i| !i.is_empty())
                .and_then(|i| status.sessions.iter().find(|s| s.id == i))
                .or_else(|| status.sessions.iter().find(|s| s.name == cur));
            match found {
                // 会话没了：确定残留。
                None => Some(true),
                Some(s)
                    if v.server_pid != 0 && s.server_pid != 0 && v.server_pid != s.server_pid =>
                {
                    // 跨纪元：确定残留。
                    Some(true)
                }
                Some(s) if s.attached == 0 => Some(false),
                Some(_) => None,
            }
        });
        match stale {
            // 确定残留（会话没了/跨纪元）：立即清 + 解除双拍臂。
            Some(true) => v.seen_in_shell(),
            // 零客户端（歧义）：双拍确认——上一拍已武装才清，本拍只武装。
            Some(false) => {
                if v.zero_arm {
                    v.seen_in_shell();
                } else {
                    v.zero_arm = true;
                }
            }
            // 会话在且有客户端：解除武装，保守不动。
            None => v.zero_arm = false,
        }
    }

    /// 绑定在当下会话清单里的落点：id 在手按 id 认（改名不跟丢；纪元不同=服务器
    /// 重启过，同号是别的会话，不认），对不上或没有 id 再按名。
    fn tmux_binding_in<'a>(
        status: &'a session_api::TmuxStatus,
        b: &TmuxBinding,
    ) -> Option<&'a session_api::TmuxSession> {
        if !b.id.is_empty() {
            let same_epoch = |pid: u32| b.server_pid == 0 || pid == 0 || b.server_pid == pid;
            if let Some(s) = status
                .sessions
                .iter()
                .find(|s| s.id == b.id && same_epoch(s.server_pid))
            {
                return Some(s);
            }
        }
        status.sessions.iter().find(|s| s.name == b.name)
    }

    /// 恢复现场：断线会话先走既有手动重连全机器（状态事件照常推进），再探针
    /// 解析目标并 capture-pane 抓近史。attach 由前端经 tmux_attach 二段式下发
    /// （先写 history 进本地 scrollback 再挂 tmux 重绘——顺序在前端才成立）。
    ///
    /// 不给会话名（自动恢复）时**只恢复本视图接着过的会话**（绑定，`TmuxView::bound`），
    /// 没有绑定就不接。此前是「服务器上恰好一个会话就接」：同一主机的两个标签共用
    /// 一个 tmux 服务器，没接着 tmux 的那个标签在重连/重启恢复时抢先把唯一的会话
    /// 认作「自己的现场」，真正接着它的标签随后被两路视图防呆拒之门外。想接哪个
    /// 由用户在断线横幅上显式点（带名调用）。
    pub async fn tmux_restore(
        &self,
        sid: &str,
        session: Option<String>,
    ) -> Result<session_api::TmuxRestorePlan> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("恢复现场仅支持 SSH 会话".into()));
        }
        {
            let st = *h.state.lock().await;
            match st {
                SessionState::Disconnected => self.reconnect_session(sid).await?,
                SessionState::Connected | SessionState::Reconfirming => {}
                _ => return Err(Error::InvalidInput("会话状态不支持恢复现场".into())),
            }
        }
        let status = self.tmux_probe(sid).await?;
        let (attached, bound) = {
            let v = h.tmux_view.lock().unwrap();
            (v.attached(), v.bound.clone())
        };
        let requested = session.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let target = match requested {
            Some(name) => status
                .sessions
                .iter()
                .find(|s| s.name == name)
                .cloned()
                .or_else(|| {
                    // 清单里没有这个名字，但它正是本视图记着/绑定着的会话：离开期间被
                    // 改了名——按 id 找回（界面拿到的仍是当下规范名）
                    [attached.as_ref(), bound.as_ref()]
                        .into_iter()
                        .flatten()
                        .find(|b| b.name == name)
                        .and_then(|b| Self::tmux_binding_in(&status, b))
                        .cloned()
                }),
            None => bound
                .as_ref()
                .and_then(|b| Self::tmux_binding_in(&status, b))
                .cloned(),
        };
        // 准入预检：这次接入下发后注定被拒的，在抓近史**之前**就拒。前端是先补史再
        // 下发的——等到 tmux_attach 才拒，被拒会话的近史已经写进了本地 scrollback
        //（没接上，却留下「像是接过」的痕迹）。预检通过不是放行凭证：tmux_attach
        // 下发前仍按当下的清单复查一遍。拒绝是规则而不是失败（`ViewConflict`）：
        // 待恢复标记与绑定原样保留——现场仍欠着，别的标签放手后下一次恢复照常。
        if let Some(t) = &target {
            let want = TmuxBinding {
                name: t.name.clone(),
                id: t.id.clone(),
                server_pid: t.server_pid,
            };
            if let Some(why) = self.tmux_restore_admission(&h, &want).await {
                return Err(Error::ViewConflict(why));
            }
        }
        let mut history = None;
        if let Some(t) = &target {
            history = Self::tmux_capture_history(&h, status.version.as_deref(), &t.name).await;
        }
        // 恢复这件事对本次连接有了结论：待恢复标记结束（视图落到会话上时绑定随之
        // 同步）。自动恢复却发现绑定着的会话已不在 = 没有现场可恢复，绑定一并清，
        // 此后不再自动尝试。
        {
            let mut v = h.tmux_view.lock().unwrap();
            v.restore_due = false;
            if requested.is_none() && target.is_none() {
                v.bound = None;
            }
        }
        Ok(session_api::TmuxRestorePlan {
            sessions: status.sessions,
            target,
            history,
        })
    }

    /// 全量客户端清单快照：`list-clients`（不按会话过滤）。
    async fn tmux_clients_snapshot(h: &SessionHandle) -> TmuxClients {
        match Self::tmux_exec_raw(h, &list_clients_cmd(), 64 * 1024).await {
            // 非零退出=没有 tmux 服务器：零客户端同样是事实
            TmuxExecOut::Done(raw, _, _) => {
                TmuxClients::Listed(parse_tmux_clients(&String::from_utf8_lossy(&raw)))
            }
            _ => TmuxClients::Unavailable,
        }
    }

    /// 在快照里定位本视图的客户端。清单不可用于身份判定（读不到 / 不带 tty 段）时
    /// 一律 `Locate::Unknown`——绝不能把「读不到」当成「零客户端」读成 Known(None)
    /// （那会对着已在 tmux 里的主 PTY 再注入一行明文 attach）。
    fn tmux_locate<'a>(snap: &'a TmuxClients, tty: Option<&str>) -> Locate<'a> {
        match snap.list() {
            Some(list) => locate(list, tty),
            None => Locate::Unknown,
        }
    }

    /// 读「本视图的客户端此刻接在哪」：Ok(Some)=接在这个会话上，Ok(None)=本视图没有
    /// 客户端（主 PTY 在 shell 里），Err=读不到事实（清单不可用/身份不可用）。
    async fn tmux_where_is_mine(
        h: &SessionHandle,
        tty: &str,
    ) -> std::result::Result<Option<TmuxBinding>, ()> {
        match Self::tmux_clients_snapshot(h).await.list() {
            Some(list) => match locate(list, Some(tty)) {
                Locate::Known(Some(c)) => Ok(Some(Self::tmux_client_fact(h, c))),
                Locate::Known(None) => Ok(None),
                Locate::Unknown => Err(()),
            },
            None => Err(()),
        }
    }

    /// 同一主机上其它活着的 SSH 会话句柄——跨标签防呆的检查对象。断线的句柄不在
    /// 其列：它们的记录是断线前的休眠快照，不代表此刻有客户端在会话上。
    async fn tmux_siblings(&self, h: &SessionHandle) -> Vec<Arc<SessionHandle>> {
        if h.kind != "ssh" {
            return Vec::new();
        }
        let others: Vec<Arc<SessionHandle>> = self
            .sessions
            .lock()
            .unwrap()
            .values()
            .filter(|o| o.id != h.id && o.kind == "ssh" && o.host.id == h.host.id)
            .cloned()
            .collect();
        let mut out = Vec::new();
        for o in others {
            if matches!(
                *o.state.lock().await,
                SessionState::Connected | SessionState::Reconfirming
            ) {
                out.push(o);
            }
        }
        out
    }

    /// 本标签的面板格（活着的，或断线后待重建的愿望清单里）是不是已经在看 target。
    /// 与 [`Self::tmux_attach`] 登记段里的判定是同一条——那里三把锁都握着做「核验 +
    /// 预占」，不能再来锁一次，所以各写各的取值、共用 [`Self::tmux_admission_why`] 的规则。
    fn tmux_in_own_pane(h: &SessionHandle, target: &TmuxBinding) -> bool {
        let in_panes = h
            .panes
            .lock()
            .unwrap()
            .values()
            .any(|p| !p.dead.load(AtomicOrdering::SeqCst) && p.binding().is_same(target));
        in_panes
            || h.pane_wishlist
                .lock()
                .unwrap()
                .iter()
                .any(|n| n == &target.name)
    }

    /// 新认领的准入规则（恢复现场的规划期预检与 [`Self::tmux_attach`] 下发前的复查
    /// 共用）：本标签的面板格里已有它，或同一主机的别的活着标签正看着它 → 返回给
    /// 用户看的拒绝理由。`live` 是刚读到的全量客户端清单（读不到=None，只按记录判）。
    fn tmux_admission_why(
        own_pane: bool,
        siblings: &[Arc<SessionHandle>],
        target: &TmuxBinding,
        live: Option<&[TmuxClient]>,
    ) -> Option<String> {
        if own_pane {
            return Some(format!(
                "会话 {} 已在面板窗格中——同一会话不做两路视图",
                target.name
            ));
        }
        Self::tmux_cross_tab_conflict(siblings, target, live)
    }

    /// 身份未知时旧式切换的拒绝理由：记录所在会话上「恰好一个客户端」视作本视图的，
    /// 同一主机的另一个活着的标签也自称在该会话上时归属不明——绝不代切。
    fn tmux_legacy_unclear_why(cur: &TmuxBinding) -> String {
        format!(
            "无法确认 tmux 会话 {} 的客户端属于本标签（同一主机的另一个标签也在查看它）——请在 tmux 内切换（C-b s）",
            cur.name
        )
    }

    /// 恢复现场的准入预检（规划期，抓近史之前）。返回拒绝理由，None = 放行到抓近史。
    ///
    /// - 与下发前复查同一份规则（[`Self::tmux_admission_why`]）；
    /// - 身份未知且要切到别的会话、而记录所在的会话归属不明：旧式路径到时也只会
    ///   拒（[`Self::tmux_attach_legacy`]），提前拒；
    /// - 记录说别的标签正看着目标时，对方的记录可能已经陈旧（它刚在 tmux 里离开、
    ///   探针还没校正）——读一次服务器清单再核，口径与复查一致。
    ///
    /// 只在拒绝路径上多一次往返。本视图的锁一律先取值后放手，再去碰别的标签的
    ///（绝不握着自己的视图等别人的）。
    async fn tmux_restore_admission(
        &self,
        h: &Arc<SessionHandle>,
        target: &TmuxBinding,
    ) -> Option<String> {
        let siblings = self.tmux_siblings(h).await;
        let legacy = {
            let (tty_known, cur) = {
                let v = h.tmux_view.lock().unwrap();
                (v.tty.is_some(), v.attached())
            };
            match cur {
                Some(cur)
                    if !tty_known
                        && !cur.is_same(target)
                        && siblings
                            .iter()
                            .any(|o| o.tmux_view.lock().unwrap().holds(&cur)) =>
                {
                    Some(Self::tmux_legacy_unclear_why(&cur))
                }
                _ => None,
            }
        };
        if legacy.is_some() {
            return legacy;
        }
        let own_pane = Self::tmux_in_own_pane(h, target);
        if Self::tmux_admission_why(own_pane, &siblings, target, None).is_none() {
            return None;
        }
        let snap = Self::tmux_clients_snapshot(h).await;
        Self::tmux_admission_why(own_pane, &siblings, target, snap.list())
    }

    /// 跨标签防呆：别的标签（同一 tmux 服务器上）此刻是否真的在看着 target。
    /// 返回给用户看的拒绝理由。`live` 是刚读到的全量客户端清单（读不到=None）。
    ///
    /// - 别的标签的**面板格**是独立通道上的硬事实：活着就算。
    /// - 别的标签的**主视图**：接入在途（pending）恒算；已落的记录只认身份已知的
    ///   （`TmuxView::occupies`），并拿 `live` 再核一遍它的客户端此刻确实接在目标上
    ///   ——对方刚在 tmux 里离开、还没来得及探针时不误拦。
    fn tmux_cross_tab_conflict(
        siblings: &[Arc<SessionHandle>],
        target: &TmuxBinding,
        live: Option<&[TmuxClient]>,
    ) -> Option<String> {
        let why = |where_: &str| format!("会话 {} {where_}——同一会话不做两路视图", target.name);
        for o in siblings {
            let pane_hit = {
                let panes = o.panes.lock().unwrap();
                panes
                    .values()
                    .find(|p| !p.dead.load(AtomicOrdering::SeqCst) && p.binding().is_same(target))
                    .map(|p| p.name())
            };
            if pane_hit.is_some() {
                return Some(why("已在同一主机的另一个标签的面板窗格中"));
            }
            let v = o.tmux_view.lock().unwrap();
            if v.pending.as_ref().is_some_and(|p| p.is_same(target)) {
                return Some(why("正由同一主机的另一个标签接入"));
            }
            if let (Some(their), Some(att)) = (v.tty.clone(), v.attached()) {
                if att.is_same(target) {
                    let still_there = live.is_none_or(|list| {
                        list.iter()
                            .any(|c| c.tty == their && c.binding().is_same(target))
                    });
                    if still_there {
                        return Some(why("正由同一主机的另一个标签的主视图查看"));
                    }
                }
            }
        }
        None
    }

    /// 服务器已确认本视图落在 `fact` 上：落记录与绑定。
    fn tmux_landed(h: &SessionHandle, fact: &TmuxBinding) -> session_api::TmuxAttachOutcome {
        h.tmux_view.lock().unwrap().set_attached(fact);
        session_api::TmuxAttachOutcome {
            confirmed: true,
            session: fact.name.clone(),
            note: None,
        }
    }

    fn tmux_unconfirmed(session: &str, note: &str) -> session_api::TmuxAttachOutcome {
        session_api::TmuxAttachOutcome {
            confirmed: false,
            session: session.to_string(),
            note: Some(note.to_string()),
        }
    }

    /// 向主 PTY 注入首次 attach（人类归属；与探针片段同一写通道，回显进命令块门控）。
    /// 行首空格：bash/zsh 默认 HISTCONTROL 忽略空格前缀命令、fish 同理——恢复动作
    /// 不该进用户 history。只有「主 PTY 在 shell 里」才允许注入：已 attach 的 shell 里
    /// 再注入会被拒绝，前台 vim/claude 会把文本当输入吃掉（真机实测 claude code 把
    /// 注入的 switch-client 当成自己的待执行命令）。前台是交互程序的首次 attach 场景
    /// 立案未修（台账坑 84 段）。
    async fn tmux_inject_attach(h: &Arc<SessionHandle>, sel_t: &str) -> Result<()> {
        let text = format!(" tmux attach -t {}\r", Self::tmux_sq(sel_t));
        {
            let mut s = h.screen.lock().await;
            s.register_outgoing(text.as_bytes(), term_core::BlockSource::Human);
        }
        h.channel
            .write(&charset::encode(h.host.charset, &text))
            .await
    }

    /// 身份已知 · 我的客户端在别的会话上：指挥**它**切到目标（独立 SSH 通道，服务器
    /// 同步执行，零字节进窗格——cat 占前台时 client 照常切）。客户端名来自 tmux 回包，
    /// 是精确寻址键；本地记录写了什么不参与。rc=0 是服务器回执，再读一次清单把记录
    /// 落到**事实**上（目标改名、瞬时移动都以回包为准）；读「我的客户端已不在」
    /// （切换瞬间客户端退场）= 主 PTY 已回到 shell，转首次接入。
    async fn tmux_attach_switch(
        h: &Arc<SessionHandle>,
        tty: &str,
        mine: &TmuxClient,
        target: &TmuxBinding,
        sel_t: &str,
    ) -> Result<session_api::TmuxAttachOutcome> {
        let sw = format!(
            "tmux switch-client -c {} -t {}",
            Self::tmux_sq(&mine.name),
            Self::tmux_sq(sel_t)
        );
        match Self::tmux_exec_diag(h, &sw, 4096).await {
            Some((_, Some(0))) => {}
            Some((err, _)) => {
                return Err(Error::InvalidInput(format!(
                    "tmux 切换失败：{}",
                    err.trim().lines().next().unwrap_or("未知错误")
                )))
            }
            None => return Err(Error::InvalidInput("切换命令未送达（连接不稳）".into())),
        }
        match Self::tmux_where_is_mine(h, tty).await {
            Ok(Some(fact)) => Ok(Self::tmux_landed(h, &fact)),
            Ok(None) => Self::tmux_attach_inject(h, tty, target, sel_t).await,
            Err(()) => Ok(Self::tmux_landed(h, target)),
        }
    }

    /// 身份已知 · 我没有客户端（主 PTY 在 shell 里）：注入首次 attach，然后等服务器
    /// 把我的客户端登记到清单上。窗口内等不到 = 如实回报未确认，记录不动（身份已知
    /// 的视图记录只写事实；迟到的接入由下一次探针对齐）。
    async fn tmux_attach_inject(
        h: &Arc<SessionHandle>,
        tty: &str,
        target: &TmuxBinding,
        sel_t: &str,
    ) -> Result<session_api::TmuxAttachOutcome> {
        Self::tmux_inject_attach(h, sel_t).await?;
        let deadline = std::time::Instant::now() + TMUX_VERIFY_WINDOW;
        loop {
            tokio::time::sleep(TMUX_VERIFY_TICK).await;
            let expired = std::time::Instant::now() >= deadline;
            match Self::tmux_where_is_mine(h, tty).await {
                Ok(Some(fact)) => return Ok(Self::tmux_landed(h, &fact)),
                Ok(None) if !expired => continue,
                Ok(None) => {
                    return Ok(Self::tmux_unconfirmed(
                        &target.name,
                        "接入命令已发出，tmux 尚未确认本视图接入（前台有程序占着提示符时，退出后才会接入）",
                    ))
                }
                Err(()) if !expired => continue,
                Err(()) => {
                    return Ok(Self::tmux_unconfirmed(
                        &target.name,
                        "接入命令已发出，但读不到 tmux 的客户端清单，暂未确认",
                    ))
                }
            }
        }
    }

    /// 因果差分学习（身份未知 → 已知）：本视图的接入/切换让清单多出的那个客户端，
    /// tty 就是主 PTY 的 tty——对主 PTY 只有我们注入过 attach。别的活着的标签已经
    /// 以同一个 tty 为身份时不学（那是它的）；已有身份与学到的不同也不覆盖。
    pub(crate) fn tmux_learn_tty(
        &self,
        h: &SessionHandle,
        siblings: &[Arc<SessionHandle>],
        tty: &str,
    ) -> bool {
        if tty.is_empty()
            || siblings
                .iter()
                .any(|o| o.tmux_view.lock().unwrap().tty.as_deref() == Some(tty))
        {
            return false;
        }
        let mut v = h.tmux_view.lock().unwrap();
        if v.tty.as_deref().is_some_and(|t| t != tty) {
            return false;
        }
        v.tty = Some(tty.to_string());
        true
    }

    /// 身份未知时的接入（启发式，只在别无证据时使用）：按记录判主 PTY 在不在 tmux
    /// 里、数会话上的客户端。记录照旧按假设落（启发式的世界没有更好的依据，残留由
    /// tmux_reconcile_attached 证伪）；但回给前端的「是否确认」只认证据：目标会话上
    /// 接入前后恰好多出一个客户端 = 确认，并经因果差分把 tty 学出来（此后身份已知）；
    /// 读不到可用的清单 = 无从核验，维持旧口径按已下发论。
    async fn tmux_attach_legacy(
        &self,
        h: &Arc<SessionHandle>,
        target: &TmuxBinding,
        sel_t: &str,
        siblings: &[Arc<SessionHandle>],
        live: Option<&[TmuxClient]>,
    ) -> Result<session_api::TmuxAttachOutcome> {
        let on_target = |list: &[TmuxClient]| -> Vec<TmuxClient> {
            list.iter()
                .filter(|c| c.binding().is_same(target))
                .cloned()
                .collect()
        };
        // 记录先拷出来再进 await：`if let Some(cur) = h.tmux_view.lock()….attached()` 会
        // 让 std 锁守卫活到整个 if 体——体内有 await（命令往返可达数秒），期间同一
        // 句柄上任何读视图的调用（清单、探针对账、跨标签防呆）都会卡住所在线程，
        // future 也不再是 Send（Tauri 命令层直接编译失败）。
        let cur = h.tmux_view.lock().unwrap().attached();
        if let Some(cur) = cur {
            if cur.is_same(target) {
                return Ok(Self::tmux_landed(h, &cur));
            }
            // 旧式切换：记录所在会话上的**唯一**客户端视作本视图的。同一主机的另一个
            // 活着的标签也自称在该会话上时归属不明——绝不代切（切错就是把别人的标签
            // 切走，正是本轮重构要消灭的现象），交还用户在 tmux 内切。
            if siblings
                .iter()
                .any(|o| o.tmux_view.lock().unwrap().holds(&cur))
            {
                return Err(Error::ViewConflict(Self::tmux_legacy_unclear_why(&cur)));
            }
            let client = Self::tmux_switch_client(h, &cur.name, sel_t).await?;
            if let Some(list) = Self::tmux_clients_snapshot(h).await.list() {
                if let Some(tty) = list
                    .iter()
                    .find(|c| c.name == client && !c.tty.is_empty())
                    .map(|c| c.tty.clone())
                {
                    self.tmux_learn_tty(h, siblings, &tty);
                }
            }
            return Ok(Self::tmux_landed(h, target));
        }
        // 首次接入：明文注入
        let before = live.map(on_target).unwrap_or_default();
        Self::tmux_inject_attach(h, sel_t).await?;
        let deadline = std::time::Instant::now() + TMUX_LEARN_WINDOW;
        let mut seen = false; // 是否拿得到证据
        let mut arrived = false;
        loop {
            tokio::time::sleep(TMUX_VERIFY_TICK).await;
            let listed = match Self::tmux_clients_snapshot(h).await.list() {
                // 清单不带 tty 段（tmux < 2.1）或读不到：无从核验，也不必空等
                None => break,
                Some(list) => on_target(list),
            };
            seen = true;
            if listed.len() > before.len() {
                arrived = true;
                if listed.len() == before.len() + 1 {
                    if let Some(tty) = listed
                        .iter()
                        .find(|c| !before.iter().any(|b| b.tty == c.tty && b.name == c.name))
                        .filter(|c| !c.tty.is_empty())
                        .map(|c| c.tty.clone())
                    {
                        self.tmux_learn_tty(h, siblings, &tty);
                    }
                }
                break;
            }
            if std::time::Instant::now() >= deadline {
                break;
            }
        }
        if seen && !arrived {
            return Ok(Self::tmux_unconfirmed(
                &target.name,
                "接入命令已发出，但 tmux 会话上没有出现新的客户端（前台有程序占着提示符时，退出后才会接入）",
            ));
        }
        Ok(Self::tmux_landed(h, target))
    }

    /// 旧式切换（身份未知专用）：`cur` 会话上**恰好一个**客户端时指挥它切到 `sel`，
    /// 返回所用的客户端名。多客户端（可能含他机同会话、别的标签）绝不代切，如实
    /// 报错交还用户——这是旧实现出错的地方（此前只数个数不认归属，现在归属由
    /// 调用方的身份判定与跨标签防呆保证，这里只保留「唯一才动」的闸）。
    async fn tmux_switch_client(h: &SessionHandle, cur: &str, sel: &str) -> Result<String> {
        let cur_sel = Self::tmux_selector(h.tmux.lock().unwrap().version.as_deref(), cur);
        // cur 来自记录（改名跟随会把**远端可控**的新名写进来）、client 名来自 tmux
        // 回包——两侧都是显示数据，进命令一律单引号转义（审查轮 P0）
        let list_cmd = format!(
            "tmux list-clients -t {} -F '#{{client_name}}'",
            Self::tmux_sq(&cur_sel)
        );
        let clients: Vec<String> = match Self::tmux_exec(h, &list_cmd, 4096).await {
            Some((o, Some(0))) => o
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(String::from)
                .collect(),
            // 通道失败≠「0 个客户端」——如实让用户稍后再试（此前吞成空清单，
            // 错误文案误报「有 0 个客户端接入」）
            None => {
                return Err(Error::InvalidInput(
                    "连接不稳，无法确认该会话的客户端（稍后再试）".into(),
                ));
            }
            Some((_, _)) => Vec::new(), // 非零退出=目标不在/无客户端：按 0 客户端走
        };
        if clients.len() != 1 {
            return Err(Error::InvalidInput(format!(
                "该 tmux 会话有 {} 个客户端接入（可能含其他终端），切换需在 tmux 内直接进行（C-b s）",
                clients.len()
            )));
        }
        let client = clients[0].clone();
        let sw = format!(
            "tmux switch-client -c {} -t {}",
            Self::tmux_sq(&client),
            Self::tmux_sq(sel)
        );
        match Self::tmux_exec_diag(h, &sw, 4096).await {
            Some((_, Some(0))) => Ok(client),
            Some((err, _)) => Err(Error::InvalidInput(format!(
                "tmux 切换失败：{}",
                err.trim().lines().next().unwrap_or("未知错误")
            ))),
            None => Err(Error::InvalidInput("切换命令未送达（连接不稳）".into())),
        }
    }

    /// 主视图接入 tmux 会话（GUI 专用）。三条不变量的落点（模型见 `tmux_view.rs`）：
    ///
    /// 1. **只指挥自己的客户端**。身份已知（主 PTY 的 tty 在手）时，怎么接入只看
    ///    「tty 等于它的那个客户端此刻在哪」：已在目标=无事可做；在别的会话=
    ///    `switch-client -c <它>`；没有=主 PTY 在 shell 里，注入首次 attach。本地记录
    ///    写了什么不参与决策（陈旧记录当场被事实覆盖），别的标签、别处终端的客户端
    ///    绝不被碰。
    /// 2. **记录跟随事实**。身份已知时记录只在服务器清单确认后才落，下发与确认之间
    ///    只占 `pending`（供其它标签防呆）；确认不到如实回报 `confirmed=false`。
    /// 3. **新认领不跨标签撞车**。同一 tmux 服务器上，别的活着标签的面板格、接入
    ///    在途、或（身份已知的）主视图正看着目标 → 拒绝并说明（面板重建是恢复既有
    ///    视图，不经此路）。
    ///
    /// 身份未知（主机关了 Shell 集成、远端没有 `tty`、tmux < 2.1 不提供
    /// `#{client_tty}`）退回旧启发式（tmux_attach_legacy），并在首次成功接入后经因果
    /// 差分把身份学出来。
    ///
    /// auto=true（断线自动恢复）时用户 2s 内刚敲过键则静默跳过——与 fish 补写同纪律，
    /// 不插队进正在输入的命令行。同一视图的接入/分离经 `tmux_flow` 串行：后一次等
    /// 前一次落定后按事实决策，不会对着刚接上的 tmux 再注入一行明文。
    pub async fn tmux_attach(
        &self,
        sid: &str,
        session: &str,
        auto: bool,
    ) -> Result<session_api::TmuxAttachOutcome> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux attach 仅支持 SSH 会话".into()));
        }
        let name = session.trim();
        // 闸只拒控制字符（sq 全覆盖后引号/反斜杠是合法 tmux 名——远端改名跟随
        // 会把这类名字带回来，闸比命令构造严只会让合法名字功能残废）
        if name.is_empty() || name.chars().any(|c| c.is_control()) {
            return Err(Error::InvalidInput("非法的 tmux 会话名".into()));
        }
        if auto {
            if let Some(t) = *h.last_human_input.lock().await {
                if t.elapsed() < std::time::Duration::from_secs(2) {
                    return Ok(Self::tmux_unconfirmed(name, "正在输入，本次未接入"));
                }
            }
        }
        {
            let st = *h.state.lock().await;
            if matches!(st, SessionState::Disconnected | SessionState::Closed) {
                return Err(Error::InvalidInput("会话未连接：请先重连再挂 tmux".into()));
            }
        }
        let _flow = h.tmux_flow.lock().await;
        {
            let st = *h.state.lock().await;
            if matches!(st, SessionState::Disconnected | SessionState::Closed) {
                return Err(Error::InvalidInput("会话未连接：请先重连再挂 tmux".into()));
            }
        }
        // 目标：探针缓存里有就取 id 与纪元（id 只在服务器一生内唯一，重启后重排——
        // 之后一切按 id 的对账先比 pid）；id 缺失现解一次，解析回的名字即当下规范名。
        let version = h.tmux.lock().unwrap().version.clone();
        let sel = Self::tmux_selector(version.as_deref(), name);
        let mut target = h
            .tmux
            .lock()
            .unwrap()
            .sessions
            .iter()
            .find(|s| s.name == name)
            .map(|s| TmuxBinding {
                name: s.name.clone(),
                id: s.id.clone(),
                server_pid: s.server_pid,
            })
            .unwrap_or_else(|| TmuxBinding::named(name));
        if target.id.is_empty() {
            match h.tmux_session_resolve(&sel).await {
                Some(Some((id, cur_name, pid))) => {
                    target = TmuxBinding {
                        name: cur_name,
                        id,
                        server_pid: pid,
                    };
                }
                Some(None) => {
                    return Err(Error::InvalidInput(format!("tmux 会话不存在：{name}")));
                }
                // 无法判定（连接不稳）：带着按名的目标继续，下发后核验
                None => {}
            }
        }
        // 目标选择器 id 在手用 id（改名与接入竞态也不切错对象）
        let sel_t = if target.id.is_empty() {
            Self::tmux_selector(version.as_deref(), &target.name)
        } else {
            target.id.clone()
        };
        // 事实：服务器此刻的全量客户端清单，与我在其中的位置
        let snap = Self::tmux_clients_snapshot(&h).await;
        let tty = h.tmux_view.lock().unwrap().tty.clone();
        let located = Self::tmux_locate(&snap, tty.as_deref());
        if let Locate::Known(Some(c)) = located {
            if c.binding().is_same(&target) {
                // 已在目标上（含用户在 tmux 里自己切过来的）：记录对齐事实即无事可做
                let fact = Self::tmux_client_fact(&h, c);
                let out = Self::tmux_landed(&h, &fact);
                let _ = auto;
                return Ok(out);
            }
        }
        // 防呆 + 预占同一临界区（无 await）：并发开格/并发接入/另一标签的认领互斥
        let siblings = self.tmux_siblings(&h).await;
        let claim = {
            let _claims = self.tmux_claims.lock().unwrap();
            // 锁序同 pane_open_inner 的登记段：panes → wishlist → tmux_view。三把都拿着
            // 做「核验 + 预占」，开格的登记段就插不进这两步之间（它也按同一临界区
            // 重查 holds）。同一会话不做两路视图——tmux 多客户端共享当前窗口，两格
            // 同步翻页让人看不懂。
            let panes = h.panes.lock().unwrap();
            let wish = h.pane_wishlist.lock().unwrap();
            let mut view = h.tmux_view.lock().unwrap();
            let own_pane = panes
                .values()
                .any(|p| !p.dead.load(AtomicOrdering::SeqCst) && p.binding().is_same(&target))
                || wish.iter().any(|n| n == &target.name);
            let why = Self::tmux_admission_why(own_pane, &siblings, &target, snap.list());
            if why.is_none() {
                view.pending = Some(target.clone());
            }
            why
        };
        if let Some(why) = claim {
            return Err(Error::ViewConflict(why));
        }
        // 流程以任何方式离开（出错、未确认、任务被丢弃）都撤掉自己的预占
        let _pending = TmuxPending(h.clone(), target.clone());
        let out = match located {
            Locate::Known(Some(c)) => {
                Self::tmux_attach_switch(&h, tty.as_deref().unwrap_or(""), c, &target, &sel_t)
                    .await?
            }
            Locate::Known(None) => {
                Self::tmux_attach_inject(&h, tty.as_deref().unwrap_or(""), &target, &sel_t).await?
            }
            Locate::Unknown => {
                self.tmux_attach_legacy(&h, &target, &sel_t, &siblings, snap.list())
                    .await?
            }
        };
        let _ = auto;
        Ok(out)
    }

    /// 只拆一个客户端（按名精确寻址——`detach-client -t` 的目标是客户端本身；
    /// 不用 `-s`：`-s` 是会话目标，找不到同名会话时 tmux 会退化成按客户端查找，
    /// 命中后拆的是**那个会话上的全部客户端**，且找不到时静默成功）。返回 false=
    /// 读不到命令结果。
    async fn tmux_detach_client(h: &SessionHandle, client: &str) -> Result<bool> {
        let cmd = format!("tmux detach-client -t {}", Self::tmux_sq(client));
        match Self::tmux_exec_diag(h, &cmd, 4096).await {
            Some((_, Some(0))) => Ok(true),
            Some((err, _)) => Err(Error::InvalidInput(format!(
                "tmux 分离失败：{}",
                err.trim().lines().next().unwrap_or("未知错误")
            ))),
            None => Err(Error::InvalidInput("分离命令未送达（连接不稳）".into())),
        }
    }

    /// 主视图从 tmux 分离（统一视图语义：× 只关闭当前视图，不关闭标签）。
    /// 只拆主 PTY 上的 tmux 客户端回到 shell；tmux 会话与面板格子都不受影响。
    /// 身份已知：拆 `tty` 等于主 PTY 的那个客户端，别的客户端（别处终端、别的标签）
    /// 一概不碰；清单里已经没有它（用户已在 tmux 里 detach）= 只收记录。
    /// 身份未知退回旧启发式：记录所在会话上唯一客户端按名精确 detach；多客户端
    /// （可能含用户在别处开的终端）退回向主 PTY 发前缀 d（tmux 默认 C-b，与主视图
    /// 输入法前缀同口径）——只拆本视图、不碰别人的客户端。
    /// 显式分离同时清绑定：这个视图是用户关掉的，断线重连后不该再自动接回去。
    pub async fn tmux_detach(&self, sid: &str) -> Result<()> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux detach 仅支持 SSH 会话".into()));
        }
        let _flow = h.tmux_flow.lock().await;
        let (tty, cur) = {
            let v = h.tmux_view.lock().unwrap();
            (v.tty.clone(), v.session.clone())
        };
        let Some(cur) = cur else {
            // 没有记录=没有客户端可拆。「显式分离」的语义照样成立：绑定与待恢复标记
            // 一并清——用户说这个视图不再是 tmux 视图，重连后不该再自动接回去。
            h.tmux_view.lock().unwrap().detach();
            return Ok(());
        };
        {
            let st = *h.state.lock().await;
            if matches!(st, SessionState::Disconnected | SessionState::Closed) {
                return Err(Error::InvalidInput("会话未连接：无法分离 tmux".into()));
            }
        }
        let snap = Self::tmux_clients_snapshot(&h).await;
        let result = match Self::tmux_locate(&snap, tty.as_deref()) {
            Locate::Known(None) => Ok(true), // 本视图的客户端已不在：只收记录
            Locate::Known(Some(c)) => Self::tmux_detach_client(&h, &c.name).await,
            Locate::Unknown => Self::tmux_detach_legacy(&h, &cur).await,
        };
        if let Err(e) = result {
            // 读不到事实（通道失败）时不留下半截状态：清单不可用时记录保持原样，
            // 由调用方如实报错；这里只需把错误交回去。
            return Err(e);
        }
        // 成功即清记录与绑定（不等下一拍探针）：名牌立即回主机名、× 收起、快接菜单
        // 解除「当前」
        h.tmux_view.lock().unwrap().detach();
        Ok(())
    }

    /// 身份未知的分离（旧启发式）：`list-clients -t <记录所在会话>`。
    async fn tmux_detach_legacy(h: &Arc<SessionHandle>, cur: &str) -> Result<bool> {
        let version = h.tmux.lock().unwrap().version.clone();
        let sel = Self::tmux_selector(version.as_deref(), cur);
        let list_cmd = format!(
            "tmux list-clients -t {} -F '#{{client_name}}'",
            Self::tmux_sq(&sel)
        );
        let clients: Vec<String> = match Self::tmux_exec(h, &list_cmd, 4096).await {
            Some((o, Some(0))) => o
                .lines()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(String::from)
                .collect(),
            None => {
                return Err(Error::InvalidInput(
                    "连接不稳，无法确认该会话的客户端（稍后再试）".into(),
                ));
            }
            Some((_, _)) => Vec::new(), // 会话不在/无客户端：状态清理即可
        };
        match clients.as_slice() {
            [] => Ok(true),
            [client] => Self::tmux_detach_client(h, client).await,
            _ => h.channel.write(b"\x02d").await.map(|_| true),
        }
    }

    // ---- tmux 面板（一标签多 tmux 会话）：同连接附加交互 PTY 通道 ----
    // 与 tmux_attach 的明文注入互补：面板格是独立通道各跑各的 `tmux attach`，
    // 主 PTY 零字节扰动（坑 84 的教训在此处的形态=根本不碰主通道）。

    /// 打开面板格：同连接开一路附加交互 PTY 通道跑 `tmux attach -t '<会话>'`。
    /// 防呆（同会话两路视图/同名格去重/会话存在性核验）与审计都在
    /// pane_open_inner。cols/rows 为格子的初始 PTY 尺寸（前端开格后立即 fit 微调）。
    ///
    /// 跨标签防呆在此（pane_open_inner 只看得见本句柄）：同一 tmux 服务器上别的
    /// 活着的标签正看着这个会话（面板格/接入在途/身份已知的主视图）就不开第二路
    /// 视图。开格要 await（远端核验 + 起通道），另一个标签的接入可能恰好插在中间
    /// ——所以开格前核一次，登记后在 `tmux_claims` 临界区里**再核一次**，不过即撤掉
    /// 刚开的格子；与 tmux_attach 的「核验 + 预占」同一把锁，谁先落定谁赢。
    /// 重连后的面板重建（rebuild）不经此路：恢复的是用户已有的布局。
    pub async fn tmux_pane_open(
        &self,
        sid: &str,
        session: &str,
        cols: u16,
        rows: u16,
    ) -> Result<session_api::PaneInfo> {
        let h = self.get(sid)?;
        if h.kind != "ssh" {
            return Err(Error::InvalidInput("tmux 面板仅支持 SSH 会话".into()));
        }
        let name = session.trim();
        let siblings = self.tmux_siblings(&h).await;
        if !siblings.is_empty() {
            let snap = Self::tmux_clients_snapshot(&h).await;
            let why = {
                let _claims = self.tmux_claims.lock().unwrap();
                Self::tmux_cross_tab_conflict(&siblings, &TmuxBinding::named(name), snap.list())
            };
            if let Some(why) = why {
                return Err(Error::ViewConflict(why));
            }
        }
        let pane_id = h
            .pane_open_inner(name, cols, rows, false)
            .await
            .map_err(|e| e.into_error())?;
        // 回报登记后的**当下**名（解析期间被改名时与清单/格子标题一致）
        let registered = h
            .panes
            .lock()
            .unwrap()
            .get(&pane_id)
            .map(|p| p.binding())
            .unwrap_or_else(|| TmuxBinding::named(name));
        if !siblings.is_empty() {
            let snap = Self::tmux_clients_snapshot(&h).await;
            let why = {
                let _claims = self.tmux_claims.lock().unwrap();
                Self::tmux_cross_tab_conflict(&siblings, &registered, snap.list())
            };
            if let Some(why) = why {
                // 撤掉刚开的格子（关格走既有路径：只拆这一路客户端通道）
                let _ = self.tmux_pane_close(sid, pane_id).await;
                return Err(Error::ViewConflict(why));
            }
        }
        Ok(session_api::PaneInfo {
            pane_id,
            tmux_session: registered.name,
            alive: true,
        })
    }

    /// 关闭面板格：只拆客户端通道（detach 语义）——远端 tmux 会话与其中的
    /// 进程不受影响，这是面板关闭的安全边界。愿望清单同步摘除。
    pub async fn tmux_pane_close(&self, sid: &str, pane_id: u32) -> Result<()> {
        let h = self.get(sid)?;
        let pane = h
            .panes
            .lock()
            .unwrap()
            .remove(&pane_id)
            .ok_or_else(|| Error::InvalidInput("面板窗格不存在".into()))?;
        let pname = pane.name();
        h.pane_wishlist.lock().unwrap().retain(|n| n != &pname);
        // 同款预算（找茬四轮 A4）：写停滞时 close 至多等一个 20s 写块让锁——
        // 用户「关格」不该为此干等。超时弃尾≠放弃（找茬五轮 A-4）：取消点落在
        // 写锁/出向队列挂起中时 CHANNEL_CLOSE 可能还没发出，而 russh 丢弃
        // Channel 不补发（协议上远端收不到 CLOSE 就不拆会话通道）——alive=false
        // 只死本地泵，「整条连接关闭兜底」只对 close_session 成立，单格关闭路径
        // 没有。转后台补发：写锁让出来总会轮到这发；连接先死则 close 自然终结。
        // 重复 CLOSE 对已关通道无害（对端忽略）。
        if tokio::time::timeout(PANE_CLOSE_BUDGET, pane.ch.close())
            .await
            .is_err()
        {
            tokio::spawn(async move {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(20), // 与传输泵写停滞预算同界
                    pane.ch.close(),
                )
                .await;
            });
        }
        Ok(())
    }

    /// 面板格 PTY 尺寸（window_change——tmux client 按格子重绘）。
    pub async fn tmux_pane_resize(
        &self,
        sid: &str,
        pane_id: u32,
        cols: u16,
        rows: u16,
    ) -> Result<()> {
        let h = self.get(sid)?;
        let pane = h
            .panes
            .lock()
            .unwrap()
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| Error::InvalidInput("面板窗格不存在".into()))?;
        *pane.size.lock().unwrap() = (cols.max(2), rows.max(2));
        pane.ch.resize(cols.max(2), rows.max(2)).await
    }

    /// 面板格按键（人类键盘直写该通道；与主终端人类输入同口径，不过审批）。
    pub async fn tmux_pane_input(&self, sid: &str, pane_id: u32, keys: &str) -> Result<()> {
        let h = self.get(sid)?;
        let pane = h
            .panes
            .lock()
            .unwrap()
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| Error::InvalidInput("面板窗格不存在".into()))?;
        let r = pane.ch.write(&charset::encode(h.host.charset, keys)).await;
        // 面板格子里回车提交命令，同样说明新连接可用（与主终端同口径）。
        if r.is_ok() && SessionHandle::is_command_submit(keys) {
            h.complete_reconfirm().await;
        }
        r
    }

    /// 面板输出订阅：订阅即接走积压（PaneMux 单订阅者模型）。格子 xterm 换装
    /// /关闭后订阅者消失，分发自动回落积压，无需显式退订。
    pub fn tmux_pane_subscribe(
        &self,
        sid: &str,
        pane_id: u32,
    ) -> Result<tokio::sync::mpsc::Receiver<Vec<u8>>> {
        let h = self.get(sid)?;
        let pane = h
            .panes
            .lock()
            .unwrap()
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| Error::InvalidInput("面板窗格不存在".into()))?;
        let (tx, rx) = tokio::sync::mpsc::channel(128);
        let mut mux = pane.mux.lock().unwrap();
        let backlog = std::mem::take(&mut mux.backlog);
        mux.backlog_bytes = 0;
        if !backlog.is_empty() {
            let _ = tx.try_send(backlog.into_iter().flatten().collect());
        }
        mux.sub = Some(tx);
        Ok(rx)
    }
}

#[cfg(test)]
mod t44_tests {
    use super::*;

    /// tmux 探针输出解析：版本行 + 制表符分列；stderr 报错行/空行/坏行一律忽略；
    /// 无版本行 → available=false（无 tmux 二进制）。会话名可含空格（tmux 允许，
    /// `|` 分列才安全——坑 80：tmux format 不展开 `\t`，真机产物是 `|` 分隔）。
    #[test]
    fn parse_tmux_probe_happy_and_garbage() {
        let out = "tmux 3.2a\nwork|2|1|$1|4242\nmy sess|1|0|$2|4242\n";
        let st = SessionManager::parse_tmux_probe(out);
        assert!(st.available);
        assert_eq!(st.version.as_deref(), Some("3.2a"));
        assert_eq!(st.sessions.len(), 2);
        assert_eq!(st.sessions[0].name, "work");
        assert_eq!(st.sessions[0].id, "$1");
        assert_eq!((st.sessions[0].windows, st.sessions[0].attached), (2, 1));
        assert_eq!(st.sessions[1].name, "my sess");
        assert_eq!(st.sessions[1].id, "$2");
        assert_eq!(
            st.sessions[0].server_pid, 4242,
            "尾段 server_pid（纪元闸用）"
        );
        // 坑 80 回归钉：字面反斜杠 t 的行（旧版探针真实产物）不得解析出任何会话
        let stale = SessionManager::parse_tmux_probe("tmux 3.4\nwalkthrough\\t1\\t0\n");
        assert!(stale.available);
        assert!(stale.sessions.is_empty());
        // 无 tmux：命令报错走 stderr，stdout 只有无版本行噪音 → 不可用
        let none = SessionManager::parse_tmux_probe("no server running on /tmp/tmux-0/default");
        assert!(!none.available);
        assert!(none.sessions.is_empty());
        // 会话清单行先于版本行（不可能但防御）：忽略，不误判可用
        let odd = SessionManager::parse_tmux_probe("work|1|0|$1|9\ntmux 3.3\n");
        assert!(odd.available);
        assert!(odd.sessions.is_empty());
        // 坏行（非数字窗口数）跳过不炸
        let mixed = SessionManager::parse_tmux_probe("tmux next-3.4\nbad|X|Y|$1|9\nok|3|2|$2|9\n");
        assert!(mixed.available);
        assert_eq!(mixed.sessions.len(), 1);
        assert_eq!(mixed.sessions[0].name, "ok");
        // 名叫 `tmux 5` 的合法会话（tmux 只禁 `:` 与 `.`）：行形 `tmux 5|2|1`，
        // 含 `|` 不得吃成版本行；老解析把它当版本 → 会话凭空消失 + version 被污染
        let tricky = SessionManager::parse_tmux_probe("tmux 3.4\ntmux 5|2|1|$4|9\nwork|1|0|$5|9\n");
        assert!(tricky.available);
        assert_eq!(tricky.version.as_deref(), Some("3.4"));
        assert_eq!(tricky.sessions.len(), 2);
        assert_eq!(tricky.sessions[0].name, "tmux 5");
        assert_eq!(tricky.sessions[0].id, "$4");
        assert_eq!(
            (tricky.sessions[0].windows, tricky.sessions[0].attached),
            (2, 1)
        );
        // 会话名含 `|`（同样合法）：从右侧取 id/数值段，名字完整保留
        let piped = SessionManager::parse_tmux_probe("tmux 3.4\na|b|3|0|$7|9\n");
        assert_eq!(piped.sessions.len(), 1);
        assert_eq!(piped.sessions[0].name, "a|b");
        assert_eq!(piped.sessions[0].id, "$7");
        assert_eq!(
            (piped.sessions[0].windows, piped.sessions[0].attached),
            (3, 0)
        );
        // id 形状闸：非 `$数值`（极老 tmux 的空段/怪输出）→ id 留空，会话照常收录
        let legacy = SessionManager::parse_tmux_probe("tmux 2.6\nold|1|0||\nodd|2|0|x9|\n");
        assert_eq!(legacy.sessions.len(), 2);
        assert!(legacy.sessions[0].id.is_empty());
        assert!(legacy.sessions[1].id.is_empty());
        assert_eq!(
            legacy.sessions[0].server_pid, 0,
            "pid 空段=未知（0），纪元闸不拦"
        );
    }

    /// 探针三段输出：客户端行（身份判定的依据）排在会话清单之前——会话解析跳过
    /// 它，客户端解析只认它。会话名不许含 `:`，`client:` 打头的行只可能是客户端行；
    /// 两侧的名字都可以含 `|`，各按各的切法完整保留。
    #[test]
    fn tmux_probe_three_parts_split_cleanly() {
        let cmd = SessionManager::tmux_probe_cmd();
        assert!(
            cmd.starts_with("tmux -V; tmux list-clients -F 'client:|"),
            "客户端清单在前：64KB 帽截断时丢的是无界的会话清单，不是身份依据：{cmd}"
        );
        let out = concat!(
            "tmux 3.4\n",
            "client:|/dev/pts/3|/dev/pts/3|$1|work\n",
            "client:|/dev/pts/9|/dev/pts/9|$2|a|b\n",
            "work|2|1|$1|4242\n",
            "a|b|1|1|$2|4242\n",
        );
        let st = SessionManager::parse_tmux_probe(out);
        assert_eq!(st.version.as_deref(), Some("3.4"));
        assert_eq!(
            st.sessions
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>(),
            vec!["work", "a|b"],
            "客户端行不得混进会话清单"
        );
        let clients = parse_tmux_clients(out).unwrap();
        assert_eq!(
            clients
                .iter()
                .map(|c| (c.tty.as_str(), c.name.as_str(), c.session_name.as_str()))
                .collect::<Vec<_>>(),
            vec![
                ("pts/3", "/dev/pts/3", "work"),
                ("pts/9", "/dev/pts/9", "a|b"),
            ],
            "tty 归一（去 /dev/）、会话名含 | 完整保留"
        );
        // 老 tmux 把不认识的变量展开为空：有客户端却全无 tty 段 → 整份清单不可用于
        // 身份判定（绝不能读成「零客户端」）
        assert_eq!(
            parse_tmux_clients("tmux 2.0\nclient:||/dev/pts/3|$1|work\n"),
            None
        );
    }

    /// 会话大屏帧协议：快乐路径/碰撞帧/空捕获/截断/越界/命令构造。碰撞是本协议
    /// 的存在理由（坑 80/81 同族）：pane 内容里出现标记行必须被当**字节**消费，
    /// 绝不能被当帧界——帧界只由字节数决定，内容长什么样都破不了帧。
    #[test]
    fn tmux_wall_parse_frames() {
        let mk = |i: usize, n: usize, body: &str| format!("@@WALL|{i}|{n}|24\n{body}");
        // 快乐路径：三目标；目标 0 内容含伪标记行、伪 END、伪帧头——字节计数帧
        // 下它们只是内容
        let evil = "@@WALL|1|99\n@@WALL|END\n@@WALL|0|1\n";
        let payload = format!(
            "{}{}{}@@WALL|END\n",
            mk(0, evil.len(), evil),
            mk(1, 3, "ok\n"),
            mk(2, 1, "\n"), // 空屏捕获=单换行
        );
        let cells = SessionManager::parse_tmux_wall(payload.as_bytes(), 3).unwrap();
        assert_eq!(cells.len(), 3);
        assert!(cells[0].ok);
        assert_eq!(cells[0].text, evil, "伪标记行按字节消费，帧界不受扰");
        assert_eq!(cells[0].rows, 24, "pane 高度随帧头透传");
        assert!(cells[1].ok && cells[1].text == "ok\n");
        assert!(cells[2].ok && cells[2].text == "\n", "空屏非失败");
        // 高度非数字：格子照收，rows=0（前端退化按宽缩放）；帧头缺第三段=坏帧
        // 跳过 → 后续字节流错位 → 整包作废（本协议前后端同进程同版本，第三段
        // 恒在——缺席只可能是异常载荷，宁缺勿错）
        let legacy = "@@WALL|0|3|hi\nabc@@WALL|END\n";
        let cells = SessionManager::parse_tmux_wall(legacy.as_bytes(), 1).unwrap();
        assert!(cells[0].ok && cells[0].text == "abc" && cells[0].rows == 0);
        let short = "@@WALL|0|3\nabc@@WALL|END\n";
        assert!(
            SessionManager::parse_tmux_wall(short.as_bytes(), 1).is_err(),
            "缺高度段的帧头按坏帧跳过，整包作废"
        );
        // 捕获失败（n=0，tmux 报错走 stderr）→ ok=false，前端呈现离线遮罩
        let failed = format!("{}@@WALL|END\n", mk(0, 0, ""));
        let cells = SessionManager::parse_tmux_wall(failed.as_bytes(), 1).unwrap();
        assert!(!cells[0].ok && cells[0].text.is_empty());
        // 越界下标（陈旧载荷）忽略不炸
        let odd = format!("{}@@WALL|7|2|0\nhi@@WALL|END\n", mk(0, 2, "hi"));
        let cells = SessionManager::parse_tmux_wall(odd.as_bytes(), 1).unwrap();
        assert!(cells[0].ok);
        // 无 END（通道中断/截断）→ 整包作废；字节数越过载荷末尾同样整包作废
        let truncated = mk(0, 4, "abcd");
        assert!(SessionManager::parse_tmux_wall(truncated.as_bytes(), 1).is_err());
        let overrun = format!("{}@@WALL|END\n", mk(0, 999, "abc"));
        assert!(SessionManager::parse_tmux_wall(overrun.as_bytes(), 1).is_err());
        // exec 通道可能的 \r\n：标记行容忍尾 \r，内容按字节原样
        let crlf = "@@WALL|0|2|24\r\nhi\r\n@@WALL|END\r\n";
        let cells = SessionManager::parse_tmux_wall(crlf.as_bytes(), 1).unwrap();
        assert!(cells[0].ok);
        // 非法 UTF-8（老 tmux 非 UTF-8 locale / 程序吐二进制）：字节域切片必须
        // 不错位——坏字节膨胀成 U+FFFD 只发生在格内文本，帧界不受扰（此前 String
        // 域按膨胀后的字节数切，错位吞帧）
        let mut raw: Vec<u8> = b"@@WALL|0|4|24\na\xffb\xc3".to_vec();
        raw.extend_from_slice(b"\n@@WALL|END\n");
        let cells = SessionManager::parse_tmux_wall(&raw, 1).unwrap();
        assert!(cells[0].ok, "坏字节帧照样成帧");
        assert_eq!(cells[0].text, "a\u{FFFD}b\u{FFFD}", "4 原始字节逐段 lossy");
    }

    /// 大屏命令构造：id 在手用 id 选择器（改名不跟丢）；缺 id 退化按名（≥3.1
    /// 精确 `=`）；名字含单引号按 shell 单引号转义；老版本退普通名；哨兵/回落
    /// /帧标记逐段在位。
    #[test]
    fn tmux_wall_cmd_selectors() {
        let mk = |id: &str, name: &str| session_api::TmuxWallTarget {
            id: id.into(),
            name: name.into(),
        };
        let cmd = SessionManager::tmux_wall_cmd(
            &[mk("$1", "work"), mk("", "it's"), mk("", "logs")],
            Some("3.4"),
        );
        // 复合串整体经 sh -c 送达（fish/csh login shell 解析不了 POSIX 复合语法）；
        // 内层嵌套引号由 sq 的 '\'' 转义承载——剥壳还原后必须与原复合串逐字一致
        assert!(cmd.starts_with("sh -c '"), "{cmd}");
        let inner = unwrap_sh_c(&cmd);
        assert!(
            inner.contains("for t in '$1' '=it'\\''s' '=logs'"),
            "{inner}"
        );
        assert!(
            inner.contains("capture-pane -p -e -t \"$t:\" -S -40"),
            "-e 带色优先"
        );
        assert!(
            inner.contains("case \"$out\" in \"\")"),
            "-e 不支持时朴素回落"
        );
        assert!(
            inner.contains("printf '@@WALL|%s|%s|%s\\n'"),
            "帧头（含 pane 高度段）"
        );
        assert!(
            inner.contains("display-message -p -t \"$t:\" '#{pane_height}'"),
            "pane 高度随拍取（当前屏行数=前端高度约束的度量源）"
        );
        assert!(
            inner.contains("case \"$h\" in \"\"|*[!0-9]*) h=0;; esac"),
            "高度取不到落 0（前端退化按宽缩放），不拖累本格快照"
        );
        assert!(inner.contains("printf '@@WALL|END\\n'"), "帧尾");
        assert!(inner.contains("${out%x}"), "哨兵只摘 x");
        // 老版本（<3.1）：无 id 目标退普通名（不带 =）
        let old = SessionManager::tmux_wall_cmd(&[mk("", "logs")], Some("3.0"));
        assert!(unwrap_sh_c(&old).contains("for t in 'logs'"), "{old}");
        // 空目标构造不炸（tmux_wall_snapshot 先 retain+判空拦在前）
        let none = SessionManager::tmux_wall_cmd(&[], None);
        assert!(
            unwrap_sh_c(&none).starts_with("i=0; for t in ; do"),
            "{none}"
        );
    }

    /// 大屏输入命令构造：send-keys（-l + `--` 终结选项）与补拍段按序拼链；选择
    /// 器/转义/帧协议与抓取命令同口径；键名白名单逐例。
    #[test]
    fn tmux_wall_input_cmd_shape() {
        let mk = |id: &str, name: &str| session_api::TmuxWallTarget {
            id: id.into(),
            name: name.into(),
        };
        // 字面 + 特殊键链发：-l -- 段在前、键名段在后，补拍收尾（整串经 sh -c，
        // 剥壳还原后断言内层形状）
        let cmd = SessionManager::tmux_wall_input_cmd(
            &mk("$1", "work"),
            "echo hi",
            &["Enter".to_string()],
            Some("3.4"),
        );
        let inner = unwrap_sh_c(&cmd);
        assert!(inner.starts_with("t='$1'; "), "{inner}");
        assert!(
            inner.contains("tmux send-keys -t \"$t:\" -l -- 'echo hi'; "),
            "{inner}"
        );
        assert!(
            inner.contains("tmux send-keys -t \"$t:\" 'Enter'; "),
            "{inner}"
        );
        assert!(
            inner.contains("capture-pane -p -e -t \"$t:\" -S -40")
                && inner.contains("printf '@@WALL|%s|%s|%s\\n' 0")
                && inner.contains("display-message -p -t \"$t:\" '#{pane_height}'")
                && inner.contains("printf '@@WALL|END\\n'"),
            "补拍走同款帧协议（含 pane 高度段） {inner}"
        );
        // 无字面只有键名；单引号转义；键名同样引号包裹（白名单已保证形状，引号是纵深）
        let only = SessionManager::tmux_wall_input_cmd(&mk("", "it's"), "", &["C-c".into()], None);
        let only_in = unwrap_sh_c(&only);
        assert!(only_in.starts_with("t='=it'\\''s'; "), "{only_in}");
        assert!(!only_in.contains("-l --"), "{only_in}");
        assert!(
            only_in.contains("tmux send-keys -t \"$t:\" 'C-c'; "),
            "{only_in}"
        );
        // M- + 可打印标点放行（readline M-. yank-last-arg）；键名照旧转义
        assert!(SessionManager::tmux_wall_key_ok("M-."));
        assert!(SessionManager::tmux_wall_key_ok("M-b") && SessionManager::tmux_wall_key_ok("M-f"));
        assert!(!SessionManager::tmux_wall_key_ok("C-."));
        // 老版本（<3.1）：退普通名
        let old = SessionManager::tmux_wall_input_cmd(&mk("", "logs"), "x", &[], Some("3.0"));
        assert!(unwrap_sh_c(&old).starts_with("t='logs'; "), "{old}");
        // 空字面空键 = 纯补拍（防御：前端不会这么调，构造不炸）
        let bare = SessionManager::tmux_wall_input_cmd(&mk("", "w"), "", &[], None);
        assert!(!bare.contains("send-keys"), "{bare}");
        // 键名白名单：tmux 键名字符集放行，形状外的全拒
        for ok in [
            "Enter",
            "BSpace",
            "C-c",
            "C-Shift-Tab",
            "F5",
            "Up",
            "a",
            "5",
        ] {
            assert!(SessionManager::tmux_wall_key_ok(ok), "{ok} 应放行");
        }
        for bad in [
            "",
            "-bad",
            "bad key",
            "echo;rm",
            "键",
            "9lives",
            " thirteen-chars",
        ] {
            assert!(!SessionManager::tmux_wall_key_ok(bad), "{bad} 应拒绝");
        }
    }

    /// 大屏 pane 贴格子命令构造：守卫（单窗格；零客户端守卫真机证伪后拆除）+
    /// **先取原样（宽/高/window-size 选项）再 resize**（顺序反了会把 resize 自己
    /// 钉上的 manual 当原值）；三元组 set -- 传参；列/行钳位成纯数字（注入面归零）。
    #[test]
    fn tmux_wall_fit_cmd_shape() {
        let mk = |id: &str, name: &str, c: u32, r: u32| session_api::TmuxWallFit {
            id: id.into(),
            name: name.into(),
            cols: c,
            rows: r,
        };
        let cmd = SessionManager::tmux_wall_fit_cmd(
            &[mk("$1", "work", 92, 26), mk("", "it's", 3000, 0)],
            Some("3.4"),
        );
        assert!(cmd.starts_with("sh -c '"), "{cmd}");
        let inner = unwrap_sh_c(&cmd);
        assert!(
            inner.starts_with("i=0; set -- '$1' 92 26 '=it'\\''s' 400 5;"),
            "三元组按序传参 + 钳位成纯数字（3000/0 → 400/5） {inner}"
        );
        assert!(!inner.contains("3000") && !inner.contains(" 0;"), "{inner}");
        assert!(
            !inner.contains("list-clients"),
            "零客户端守卫已拆除（主视图 attach+大屏同看是主场景，真机证伪） {inner}"
        );
        assert!(
            inner.contains("list-panes -t \"$t:\" 2>/dev/null | wc -l"),
            "单窗格守卫（多窗格 workspace 是用户的活布局） {inner}"
        );
        // 原样记录必须先于 resize（resize-window 会把 window-size 钉成 manual，
        // 事后取到的 manual 是新值不是原值——真机踩过的顺序坑）
        let ws_pos = inner
            .find("show-options -t \"$t:\" window-size")
            .expect("ws 记录段在位");
        let resize_pos = inner
            .find("resize-window -t \"$t:\" -x \"$c\" -y \"$r\"")
            .expect("resize 在位");
        assert!(ws_pos < resize_pos, "ws 记录先于 resize {inner}");
        assert!(
            inner.contains("display-message -p -t \"$t:\" '#{window_width}'")
                && inner.contains("display-message -p -t \"$t:\" '#{window_height}'"),
            "原窗口尺寸随拍 {inner}"
        );
        assert!(
            inner.contains("printf '@@FIT|%s|%s|%s|%s\\n' \"$i\" \"$ow\" \"$oh\" \"$ws\"")
                && inner.contains("printf '@@FIT|END\\n'"),
            "回执帧（下标对齐 targets，名字不进帧=| 碰撞免疫） {inner}"
        );
        // 空清单构造不炸（入口先 retain+判空拦在前）
        let none = SessionManager::tmux_wall_fit_cmd(&[], None);
        assert!(
            unwrap_sh_c(&none).starts_with("i=0; set --; while"),
            "{none}"
        );
    }

    /// 大屏 pane 贴格子真 sh 往返：恶意名（含分号/引号的命令形状）经 sq → set --
    /// 三元组切分 → t=$1 变量间接 → 守卫 → resize-window 实参，全程当字符串活着；
    /// 多窗格守卫拦截不落 resize 也不落回执帧。假 tmux 以 shell 函数注入（Windows
    /// 无 exec 位，PATH 垫片不可靠；函数注入测的是同一条内层脚本）。
    #[cfg(unix)]
    #[test]
    fn tmux_wall_fit_roundtrip_in_real_sh() {
        let mk = |id: &str, name: &str, c: u32, r: u32| session_api::TmuxWallFit {
            id: id.into(),
            name: name.into(),
            cols: c,
            rows: r,
        };
        let cmd = SessionManager::tmux_wall_fit_cmd(
            // id 留空——恶意名必须走「按名选择器」路径（id 在手时名字不进命令）
            &[mk("", "x'; touch /tmp/pwned; '", 3000, 0)],
            Some("3.4"),
        );
        let inner = unwrap_sh_c(&cmd);
        // stub：display-message 按 format 参吐宽/高；show-options 吐「window-size
        // manual」形态；list-panes 出 M 行（守卫读数是 `| wc -l`，stub 吐数字本身
        // 就是一行）；resize-window 及其余回显实参
        let run = |panes: usize| {
            let pl = (0..panes).map(|_| "echo p").collect::<Vec<_>>().join("; ");
            let pl = if pl.is_empty() { ":".into() } else { pl };
            let harness = format!(
                "tmux() {{ case \"$1\" in \
                 display-message) case \"$*\" in *window_width*) echo 189;; *window_height*) echo 42;; esac;; \
                 show-options) echo 'window-size manual';; \
                 list-panes) {};; \
                 *) echo \"RESIZE:$*\";; esac; }}; {}",
                pl, inner
            );
            let o = std::process::Command::new("sh")
                .args(["-c", &harness])
                .output()
                .expect("sh 可用（CI/本机均有 POSIX sh）");
            assert!(
                o.status.success(),
                "sh 退出 {:?} stderr={:?}",
                o.status.code(),
                String::from_utf8_lossy(&o.stderr)
            );
            String::from_utf8_lossy(&o.stdout).into_owned()
        };
        // 钳位 3000/0 → 400/5；名字活着到 resize 实参；回执帧=下标+原样（ws 取于
        // resize 前=stub 的 manual 原值）
        let out = run(1);
        assert!(
            out.contains("RESIZE:resize-window -t =x'; touch /tmp/pwned; ': -x 400 -y 5"),
            "{out}"
        );
        assert!(out.contains("@@FIT|0|189|42|manual"), "{out}");
        assert!(out.contains("@@FIT|END"), "{out}");
        // 多窗格：守卫拦截，不落 resize 也不落回执帧（该目标不恢复=未被碰）
        let blocked = run(3);
        assert!(!blocked.contains("RESIZE"), "单窗格守卫失守 {blocked}");
        assert!(!blocked.contains("@@FIT|0|"), "{blocked}");
        // 解析：帧 → 回执（名字按 targets 下标对齐）
        let fits = [mk("$1", "bench", 400, 5)];
        let parsed = SessionManager::parse_tmux_wall_fit(
            format!("@@FIT|0|189|42|manual\n@@FIT|END\n").as_bytes(),
            &fits,
        )
        .expect("解析");
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "$1");
        assert_eq!(parsed[0].name, "bench");
        assert_eq!(parsed[0].orig_w, 189);
        assert_eq!(parsed[0].orig_h, 42);
        assert_eq!(parsed[0].orig_ws, "manual");
        // ws 空段（unset）与载荷截断整包作废
        let unset = SessionManager::parse_tmux_wall_fit(b"@@FIT|0|189|42|\n@@FIT|END\n", &fits)
            .expect("解析");
        assert_eq!(unset[0].orig_ws, "");
        assert!(SessionManager::parse_tmux_wall_fit(b"@@FIT|0|189|42|manual\n", &fits).is_err());
    }

    /// 关大屏恢复命令构造：id 优先寻址（改名跟随——墙开着改名后按旧名恢复会
    /// 静默落空）+ resize 回原尺寸 + window-size 原样交还（UNSET=unset、白名单
    /// 四值=原样、其余=KEEP 只恢复尺寸不动选项）；ws 经 sq 死字符串化。
    #[cfg(unix)]
    #[test]
    fn tmux_wall_restore_cmd_shape() {
        let mk =
            |id: &str, name: &str, c: u32, r: u32, ws: &str| session_api::TmuxWallRestoreItem {
                id: id.into(),
                name: name.into(),
                cols: c,
                rows: r,
                ws: ws.into(),
            };
        let cmd = SessionManager::tmux_wall_restore_cmd(
            &[
                // 480×120=4K 域原尺寸（找茬五轮 A-1：不套贴格预算钳 400/200）；
                // manual 一律解钉 UNSET（A-3：本机制/崩溃残留钉的 manual 无从
                // 区分用户原意，原样交还=变形永久化，unset 走 recalculate_sizes 自愈）
                mk("$5", "work", 480, 120, "manual"),
                mk("", "work2", 80, 24, ""),
                mk("", "work3", 100, 30, "totally-bogus"),
            ],
            Some("3.4"),
        );
        let inner = unwrap_sh_c(&cmd);
        assert!(
            inner.contains("set -- '$5' 480 120 'UNSET' '=work2' 80 24 'UNSET'"),
            "id 优先寻址 + manual 解钉 UNSET + 空串 UNSET + 越界不钳 {inner}"
        );
        assert!(
            !inner.contains("totally-bogus") && inner.contains("'KEEP'"),
            "脏 ws 在 core 侧就映射 KEEP（比 shell case 更早消毒，sq 兜底） {inner}"
        );
        assert!(
            inner.contains("tmux resize-window -t \"$t:\" -x \"$ow\" -y \"$oh\" 2>/dev/null"),
            "{inner}"
        );
        assert!(
            inner.contains("UNSET) tmux set-window-option -u -t \"$t:\" window-size 2>/dev/null;;"),
            "{inner}"
        );
        assert!(
            inner.contains("manual|latest|largest|smallest) tmux set-window-option -t \"$t:\" window-size \"$ws\" 2>/dev/null;;"),
            "{inner}"
        );
        // 真 sh 往返：manual/空串都走 unset（A-3）、KEEP 两不沾
        let harness = format!("tmux() {{ echo \"TMX:$*\"; }}; {}", unwrap_sh_c(&cmd));
        let o = std::process::Command::new("sh")
            .args(["-c", &harness])
            .output()
            .expect("sh 可用");
        assert!(
            o.status.success(),
            "{:?}",
            String::from_utf8_lossy(&o.stderr)
        );
        let so = String::from_utf8_lossy(&o.stdout);
        assert!(
            so.contains("resize-window -t $5: -x 480 -y 120"),
            "原尺寸原样发出（无 400/200 钳，A-1）{so}"
        );
        assert!(
            so.contains("set-window-option -u -t $5: window-size"),
            "manual 解钉成 unset（A-3）{so}"
        );
        assert!(
            so.contains("set-window-option -u -t =work2: window-size"),
            "{so}"
        );
        assert!(
            !so.contains("window-size manual"),
            "回执 manual 不再原样交还（A-3）{so}"
        );
        assert_eq!(
            so.matches("set-window-option").count(),
            2,
            "KEEP 目标不动选项 {so}"
        );
        assert!(so.matches("resize-window").count() == 3, "{so}");
    }

    /// 新建 tmux 会话：名字白名单 + 预检/创建命令形状（标记协议、`=` 选择器、
    /// 分离创建、单引号纵深）
    #[test]
    fn tmux_session_create_cmd_shape() {
        // 名字白名单逐例（数字开头也合法——tmux 自身不禁）
        for ok in [
            "work", "dev-1", "_x", "a", "W9_", "9lives", "工作", "项目-1", "中文_2",
        ] {
            assert!(SessionManager::tmux_session_name_ok(ok), "{ok} 应放行");
        }
        let long64 = "a".repeat(64);
        let long65 = "a".repeat(65);
        for bad in ["", "-x", "a b", "a.b", "a'b", long65.as_str()] {
            assert!(!SessionManager::tmux_session_name_ok(bad), "{bad} 应拒绝");
        }
        for (input, actual) in [
            ("NMG-Qwen3.5-2B", "NMG-Qwen3_5-2B"),
            ("model:Qwen3.5", "model_Qwen3_5"),
            (".leading", "_leading"),
        ] {
            assert_eq!(
                SessionManager::tmux_session_name_normalize(input).as_deref(),
                Some(actual),
                "{input} 应按 tmux 传统兼容规则规范化"
            );
        }
        for bad in ["", "-x", "a b", "a'b", long65.as_str()] {
            assert_eq!(
                SessionManager::tmux_session_name_normalize(bad),
                None,
                "{bad} 规范化后仍应被白名单拒绝"
            );
        }
        assert!(
            SessionManager::tmux_session_name_ok(&long64),
            "64 字节恰好在限"
        );
        // 预检：modern 用 = 选择器、stderr 静默、@@HAS 标记收尾带换行（复合命令
        // 统一经 sh -c——剥壳还原后与原 POSIX 串逐字一致）
        let has = SessionManager::tmux_session_has_cmd(Some("3.4"), "work");
        assert!(has.starts_with("sh -c '"), "{has}");
        assert_eq!(
            unwrap_sh_c(&has),
            "tmux has-session -t '=work' 2>/dev/null && printf '@@HAS\\n'; echo"
        );
        // 老版本：退普通名（仍单引号包裹）
        let has_old = SessionManager::tmux_session_has_cmd(Some("3.0"), "work");
        assert!(
            unwrap_sh_c(&has_old).contains("tmux has-session -t 'work'"),
            "{has_old}"
        );
        // 创建：分离 -d、名字单引号、rc 标记紧贴 $?
        let mk = SessionManager::tmux_session_create_cmd("dev-1");
        assert_eq!(
            unwrap_sh_c(&mk),
            "tmux new-session -d -s 'dev-1'; printf '@@RC|%s\\n' $?; echo"
        );
        // 中文名：单引号转义按字节透传，不能被截断/改写（KI-003 真机路径）
        let mk_cn = SessionManager::tmux_session_create_cmd("工作");
        assert_eq!(
            unwrap_sh_c(&mk_cn),
            "tmux new-session -d -s '工作'; printf '@@RC|%s\\n' $?; echo"
        );
        let has_cn = SessionManager::tmux_session_has_cmd(Some("3.4"), "项目-1");
        assert_eq!(
            unwrap_sh_c(&has_cn),
            "tmux has-session -t '=项目-1' 2>/dev/null && printf '@@HAS\\n'; echo"
        );
    }

    /// sh -c 外壳剥除 + '\'' 反转义（测试 helper）：嵌套转义正确性的判定基准。
    fn unwrap_sh_c(cmd: &str) -> String {
        let body = cmd.strip_prefix("sh -c '").expect("sh -c 前缀");
        let body = body.strip_suffix('\'').expect("尾单引号");
        body.replace("'\\''", "'")
    }

    /// 注入回归（审查轮 P0）：名字/客户端名是**显示数据**（远端改名跟随、tmux
    /// 回包都可控），sq 转义后经真实 sh 解析必须逐字节还原原文——恶意形
    /// `x'; touch /tmp/pwned; '` 只能当字符串活着，绝不落成第二条命令。
    #[cfg(unix)]
    #[test]
    fn tmux_sq_roundtrip_in_real_sh() {
        let cases = [
            "work",
            "it's",
            "x'; touch /tmp/pwned; '",
            "a b\"c$d`id`\\e",
            "'$(reboot)'",
            "=logs:",
            "工作",
            "项目-1",
        ];
        for name in cases {
            // sh -c 'printf %s <sq(name)>'：外层 tmux_sh 嵌 tmux_sq，双层转义
            let wrapped =
                SessionManager::tmux_sh(&format!("printf %s {}", SessionManager::tmux_sq(name)));
            let out = std::process::Command::new("sh")
                .args(["-c", &wrapped])
                .output()
                .expect("sh 可用（CI/本机均有 POSIX sh）");
            assert!(
                out.status.success(),
                "{name}: sh 退出 {:?} stderr={:?}",
                out.status.code(),
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(String::from_utf8_lossy(&out.stdout), name, "{name} 往返");
        }
    }

    /// 会话名选择器：≥3.1 用 `=` 精确匹配；3.0 及更老/版本不可知退普通名
    /// （不可知按 modern 兜底——新版本占绝大多数，老版本 capture/attach 失败
    /// 只丢史不误挂；反过来老版本上 `=` 是必失败）。
    #[test]
    fn tmux_selector_version_branch() {
        assert_eq!(SessionManager::tmux_selector(Some("3.2a"), "work"), "=work");
        assert_eq!(SessionManager::tmux_selector(Some("3.1"), "work"), "=work");
        assert_eq!(SessionManager::tmux_selector(Some("3.1b"), "work"), "=work");
        assert_eq!(SessionManager::tmux_selector(Some("3.0a"), "work"), "work");
        assert_eq!(SessionManager::tmux_selector(Some("2.9"), "work"), "work");
        assert_eq!(SessionManager::tmux_selector(Some("1.8"), "work"), "work");
        // 无版本（未探测成功）：按 modern 兜底
        assert_eq!(SessionManager::tmux_selector(None, "work"), "=work");
        // 主版本 4+
        assert_eq!(SessionManager::tmux_selector(Some("4.0"), "w"), "=w");
    }
}
