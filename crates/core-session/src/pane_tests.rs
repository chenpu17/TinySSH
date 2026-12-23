//! tmux 面板（一标签多 tmux 会话）核心状态机：开格防呆矩阵、积压补放与输出分流、
//! 输入/尺寸直达格子通道、关格 detach、用户结束摘格（exited 臂）、掉线保留 dead +
//! 重建原位换装（新 pane_id、顺序不变）、Gone 摘除 / Transient 保留、反向 attach
//! 防呆、会话关闭连带收格。手装 handle + 可脚本化 mock 连接（同 r26 工艺）。

use super::*;
use session_api::transport::{ChannelHandle, FreshOutcome, InteractiveChannel, TransportSignal};
use session_api::{AuthType, Charset, Error, Host};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

fn mgr() -> Arc<SessionManager> {
    if std::env::var("TINYSSH_MASTER_KEY").is_err() {
        std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
    }
    let dir = std::env::temp_dir().join(format!("pane-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    SessionManager::open(&dir.join("t.db")).unwrap()
}

fn ssh_host() -> Host {
    Host {
        id: "h-pane".into(),
        name: "pane-host".into(),
        address: "10.0.0.9".into(),
        port: 22,
        username: "ops".into(),
        auth_type: AuthType::Password,
        identity_id: None,
        tags: vec![],
        fingerprint: None,
        charset: Charset::Utf8,
        shell_integration: Some(false),
        jump_host_id: None,
        startup_command: None,
    }
}

/// mock 面板通道的共享状态（测试侧持有同一 Arc 驱动「远端」行为）。
struct PaneState {
    cmd: String,
    tx: StdMutex<Option<tokio::sync::broadcast::Sender<Vec<u8>>>>,
    alive: AtomicBool,
    exited: AtomicBool,
    closed: AtomicBool,
    writes: StdMutex<Vec<u8>>,
    size: StdMutex<(u16, u16)>,
}

impl PaneState {
    /// 远端输出一块字节（订阅者经 core 面板泵解码分发）。
    fn emit(&self, s: &str) {
        if let Some(tx) = self.tx.lock().unwrap().as_ref() {
            let _ = tx.send(s.as_bytes().to_vec());
        }
    }
    /// 通道消亡：exited=true 模拟远端进程自行结束（exit-status），false 模拟掉线。
    fn kill(&self, exited: bool) {
        self.exited.store(exited, Ordering::SeqCst);
        self.alive.store(false, Ordering::SeqCst);
        self.tx.lock().unwrap().take();
    }
}

struct MockPane(Arc<PaneState>);

#[async_trait::async_trait]
impl InteractiveChannel for MockPane {
    async fn write(&self, data: &[u8]) -> Result<()> {
        if !self.0.alive.load(Ordering::SeqCst) {
            return Err(Error::SessionClosed);
        }
        self.0.writes.lock().unwrap().extend_from_slice(data);
        Ok(())
    }
    async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        *self.0.size.lock().unwrap() = (cols, rows);
        Ok(())
    }
    fn subscribe_output(&self) -> tokio::sync::broadcast::Receiver<Vec<u8>> {
        match self.0.tx.lock().unwrap().as_ref() {
            Some(tx) => tx.subscribe(),
            None => tokio::sync::broadcast::channel(1).1,
        }
    }
    async fn is_alive(&self) -> bool {
        self.0.alive.load(Ordering::SeqCst)
    }
    fn exited(&self) -> bool {
        self.0.exited.load(Ordering::SeqCst)
    }
    async fn close(&self) -> Result<()> {
        self.0.closed.store(true, Ordering::SeqCst);
        self.0.alive.store(false, Ordering::SeqCst);
        Ok(())
    }
}

/// 可脚本化 mock 连接：会话解析按 `sessions` 判存在（`=名` 认名、`$N` 认 id——
/// id=序号+1，改名测试原地换名号不变；unknown=true 时解析通道失败=无法判定；
/// exit_override 强制退出码；delay_ms 拖慢解析以制造开格两次 await 之间的交错
/// 窗口）；open_interactive_channel 产出 MockPane 并登记到 `panes`。
struct PaneConn {
    tx: tokio::sync::broadcast::Sender<Vec<u8>>,
    sessions: StdMutex<Vec<String>>,
    unknown: AtomicBool,
    exit_override: StdMutex<Option<i32>>,
    delay_ms: std::sync::atomic::AtomicU64,
    conn_alive: AtomicBool,
    panes: StdMutex<Vec<Arc<PaneState>>>,
    /// 手工 id 表（非空时按序号应答，可喂空段/怪形状——形状闸与跳号用例）；
    /// 空=id 按序号 $1..$n
    ids: StdMutex<Vec<String>>,
    /// tmux 服务器 pid（纪元）：改它=模拟服务器重启，id 从头重排
    server_pid: AtomicU32,
    /// list-clients 应答（身份未知路径的客户端定位）：空=无客户端
    clients: StdMutex<Vec<String>>,
    /// 收到的 exec 命令（断言 detach-client 精确寻址）
    exec_cmds: StdMutex<Vec<String>>,
    /// 全量客户端清单原文（`list-clients -F 'client:|…'`，兼作探针三段的客户端段）：
    /// 每行 `client:|<tty>|<客户端名>|$<id>|<会话名>`；可喂无 tty 段的老 tmux 形态
    full: StdMutex<String>,
    /// 主 PTY 的 tty：Some=注入 attach 后服务器登记这个客户端（`landed`）；
    /// None=注入不被执行（前台有程序占着提示符的形态）
    main_tty: StdMutex<Option<String>>,
    /// 主 PTY 注入 attach 后服务器登记的客户端：(tty, 会话 id, 会话名)
    landed: StdMutex<Option<(String, String, String)>>,
    /// 主 PTY 收到的字节（断言注入 attach 的内容与次数）
    main_writes: StdMutex<Vec<u8>>,
    /// switch-client / detach-client 的应答覆写：(退出码, stderr)；None=成功
    cmd_rc: StdMutex<Option<(i32, String)>>,
}

impl PaneConn {
    fn new(sessions: &[&str]) -> Arc<Self> {
        let (tx, _) = tokio::sync::broadcast::channel(16);
        Arc::new(Self {
            tx,
            sessions: StdMutex::new(sessions.iter().map(|s| s.to_string()).collect()),
            unknown: AtomicBool::new(false),
            exit_override: StdMutex::new(None),
            delay_ms: std::sync::atomic::AtomicU64::new(0),
            conn_alive: AtomicBool::new(true),
            panes: StdMutex::new(Vec::new()),
            ids: StdMutex::new(Vec::new()),
            server_pid: AtomicU32::new(4242),
            clients: StdMutex::new(Vec::new()),
            exec_cmds: StdMutex::new(Vec::new()),
            full: StdMutex::new(String::new()),
            main_tty: StdMutex::new(None),
            landed: StdMutex::new(None),
            main_writes: StdMutex::new(Vec::new()),
            cmd_rc: StdMutex::new(None),
        })
    }
    fn pane(&self, i: usize) -> Arc<PaneState> {
        self.panes.lock().unwrap()[i].clone()
    }
    fn opened(&self) -> usize {
        self.panes.lock().unwrap().len()
    }
    /// 设全量客户端清单（`[(tty, 客户端名, 会话 id, 会话名)]`；tty 空串=无 tty 段）
    fn set_full(&self, rows: &[(&str, &str, &str, &str)]) {
        *self.full.lock().unwrap() = rows
            .iter()
            .map(|(tty, name, id, sess)| format!("client:|{tty}|{name}|{id}|{sess}\n"))
            .collect();
    }
    /// 此刻的全量客户端清单 = 配置的行 + 注入 attach 后登记的那个客户端
    fn clients_text(&self) -> String {
        let mut text = self.full.lock().unwrap().clone();
        if let Some((tty, id, name)) = self.landed.lock().unwrap().clone() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&format!("client:|{tty}|/dev/{tty}|{id}|{name}\n"));
        }
        text
    }
    /// 选择器 → (会话 id, 当下名)：`$N` 认 id，其余按名（`=` 精确前缀去掉）
    fn resolve(&self, sel: &str) -> Option<(String, String)> {
        let sess = self.sessions.lock().unwrap();
        let ids = self.ids.lock().unwrap();
        let id_of = |idx: usize| {
            if ids.is_empty() {
                format!("${}", idx + 1)
            } else {
                ids.get(idx).cloned().unwrap_or_default()
            }
        };
        let sel = sel.strip_prefix('=').unwrap_or(sel);
        let idx = match sel.strip_prefix('$') {
            Some(num) => num.parse::<usize>().ok()?.checked_sub(1)?,
            None => sess.iter().position(|s| s == sel)?,
        };
        Some((id_of(idx), sess.get(idx)?.clone()))
    }
    /// 命令里 `'…'` 包裹的一个参数（flag 后那个）：这些用例的名字不含引号。flag 前带
    /// 空格匹配——`switch-client`/`list-clients` 自身就含 `-c`，裸 `-c` 会命中子串
    fn arg_after(cmd: &str, flag: &str) -> Option<String> {
        let rest = cmd.split_once(&format!(" {flag} '"))?.1;
        Some(rest.split('\'').next()?.to_string())
    }
}

#[async_trait::async_trait]
impl ChannelHandle for PaneConn {
    /// 主 PTY：记下收到的字节；注入了首次 attach（` tmux attach -t '<sel>'`）且这个
    /// 连接配了主 PTY 的 tty → 服务器登记上本视图的客户端（此后清单里多出它）。
    async fn write(&self, data: &[u8]) -> Result<()> {
        self.main_writes.lock().unwrap().extend_from_slice(data);
        let text = String::from_utf8_lossy(data);
        if std::env::var_os("TINYSSH_PANE_TRACE").is_some() {
            eprintln!("[pane-mock] main write: {text:?}");
        }
        if let Some(sel) = text
            .split(" tmux attach -t '")
            .nth(1)
            .and_then(|r| r.split('\'').next())
        {
            let landed = self
                .main_tty
                .lock()
                .unwrap()
                .clone()
                .zip(self.resolve(sel))
                .map(|(tty, (id, name))| (tty, id, name));
            if landed.is_some() {
                *self.landed.lock().unwrap() = landed;
            }
        }
        Ok(())
    }
    async fn resize(&self, _cols: u16, _rows: u16) -> Result<()> {
        Ok(())
    }
    async fn exec_fresh(
        &self,
        cmd: &str,
        _opts: &ExecOpts,
        _deadline: std::time::Instant,
        _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
    ) -> Result<FreshOutcome> {
        self.exec_cmds.lock().unwrap().push(cmd.to_string());
        if std::env::var_os("TINYSSH_PANE_TRACE").is_some() {
            eprintln!("[pane-mock] exec: {cmd}");
        }
        let delay = self.delay_ms.load(Ordering::SeqCst);
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        if self.unknown.load(Ordering::SeqCst) {
            return Err(Error::Io("mock: 通道失败".into()));
        }
        let ok = |stdout: String| FreshOutcome {
            exit_code: Some(0),
            stdout: stdout.into_bytes(),
            stderr: Vec::new(),
            truncated: false,
            completed: true,
        };
        // 探针三段：版本行 + 全量客户端清单 + 会话清单（名|窗口|附着数|id|pid，
        // 附着数=清单里接在该会话上的客户端数）
        if cmd.starts_with("tmux -V; ") {
            let text = self.clients_text();
            let sess = self.sessions.lock().unwrap().clone();
            let mut out = format!("tmux 3.4\n{text}");
            for (i, name) in sess.iter().enumerate() {
                let (id, attached) = match self.resolve(&format!("${}", i + 1)) {
                    Some((id, _)) => {
                        let n = text
                            .lines()
                            .filter(|l| l.split('|').nth(3) == Some(id.as_str()))
                            .count();
                        (id, n)
                    }
                    None => continue,
                };
                out.push_str(&format!(
                    "{name}|1|{attached}|{id}|{}\n",
                    self.server_pid.load(Ordering::SeqCst)
                ));
            }
            return Ok(ok(out));
        }
        // 全量客户端清单（身份判定的事实来源）
        if cmd.starts_with("tmux list-clients -F '") {
            let text = self.clients_text();
            if std::env::var_os("TINYSSH_PANE_TRACE").is_some() {
                eprintln!("[pane-mock] list-clients -> {text:?}");
            }
            return Ok(ok(text));
        }
        if cmd.starts_with("tmux switch-client -c '") || cmd.starts_with("tmux detach-client -t '")
        {
            // 应答覆写：模拟服务器拒绝（出错文案走 stderr）
            if let Some((code, err)) = self.cmd_rc.lock().unwrap().clone() {
                return Ok(FreshOutcome {
                    exit_code: Some(code),
                    stdout: Vec::new(),
                    stderr: err.into_bytes(),
                    truncated: false,
                    completed: true,
                });
            }
        }
        // 指挥本视图的客户端切会话：清单里它的会话段随之改写（服务器同步执行）
        if cmd.starts_with("tmux switch-client -c '") {
            let client = Self::arg_after(cmd, "-c").unwrap_or_default();
            let target = Self::arg_after(cmd, "-t").and_then(|t| self.resolve(&t));
            if let Some((id, name)) = target {
                let mut full = self.full.lock().unwrap();
                *full = full
                    .lines()
                    .map(|l| match l.split('|').nth(2) {
                        Some(c) if c == client => format!(
                            "client:|{}|{c}|{id}|{name}",
                            l.split('|').nth(1).unwrap_or("")
                        ),
                        _ => l.to_string(),
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                full.push('\n');
            }
        }
        // 按客户端名精确分离：清单里去掉它
        if cmd.starts_with("tmux detach-client -t '") {
            let client = Self::arg_after(cmd, "-t").unwrap_or_default();
            let mut full = self.full.lock().unwrap();
            *full = full
                .lines()
                .filter(|l| l.split('|').nth(2) != Some(client.as_str()))
                .map(|l| format!("{l}\n"))
                .collect();
        }
        if cmd.starts_with("tmux switch-client -c '") || cmd.starts_with("tmux detach-client -t '")
        {
            return Ok(ok(String::new()));
        }
        // 存在性/解析（pane_open_inner）：`display-message -p -t '<sel>:' '格式'`。
        // 选择器 `=名` 按名认（id=序号+1，$1 起）；`$N` 按 id 认（重建走 id——id 在
        // 改名后不变，测试里改名=原地换名，号不变）。命中回 stdout「id|名」。
        let mut stdout: Vec<u8> = Vec::new();
        let exit = if let Some(rest) = cmd.strip_prefix("tmux display-message -p -t '") {
            // 目标段止于 `:' <格式>`；`=名` 是 tmux ≥3.1 精确匹配（此处语义等同裸名），
            // `$N` 按 id 认（重建走 id——id 在改名后不变，测试里改名=原地换名，号不变）
            let target_end = rest.find(":' ").unwrap_or(rest.len());
            let sel = &rest[..target_end];
            let sel = sel.strip_prefix('=').unwrap_or(sel);
            // 命令串里的名字经 sq 转义（shell 视角）——mock 按「tmux 收到的参数」
            // 认名，先还原 '\'' 转义再比对（普通名无转义段，还原是无操作）
            let sel = sel.replace("'\\''", "'");
            let override_code = *self.exit_override.lock().unwrap();
            let sess = self.sessions.lock().unwrap();
            let ids = self.ids.lock().unwrap().clone();
            let id_of = |idx: usize| {
                if ids.is_empty() {
                    format!("${idx}")
                } else {
                    ids.get(idx - 1).cloned().unwrap_or_default()
                }
            };
            let hit = match sel.strip_prefix('$') {
                Some(_) if !ids.is_empty() => {
                    ids.iter().position(|x| x.as_str() == sel).map(|i| i + 1)
                }
                Some(num) => num
                    .parse::<usize>()
                    .ok()
                    .filter(|i| (1..=sess.len()).contains(i)),
                None => sess.iter().position(|s| s.as_str() == sel).map(|i| i + 1),
            };
            match (override_code, hit) {
                (Some(code), _) => code,
                (None, Some(idx)) => {
                    let pid = self.server_pid.load(Ordering::SeqCst);
                    stdout = format!("{}|{pid}|{}", id_of(idx), sess[idx - 1]).into_bytes();
                    0
                }
                (None, None) => 1,
            }
        } else if cmd.starts_with("tmux list-clients -t '") {
            let clients = self.clients.lock().unwrap();
            stdout = clients.join("\n").into_bytes();
            0
        } else {
            0
        };
        Ok(FreshOutcome {
            exit_code: Some(exit),
            stdout,
            stderr: Vec::new(),
            truncated: false,
            completed: true,
        })
    }
    async fn signal(&self, _sig: TransportSignal) -> Result<()> {
        Ok(())
    }
    async fn force_close(&self) -> Result<()> {
        Ok(())
    }
    fn subscribe_output(&self) -> tokio::sync::broadcast::Receiver<Vec<u8>> {
        self.tx.subscribe()
    }
    async fn is_alive(&self) -> bool {
        self.conn_alive.load(Ordering::SeqCst)
    }
    async fn reconnect(&self) -> Result<()> {
        Ok(())
    }
    async fn close(&self) -> Result<()> {
        Ok(())
    }
    async fn upload(
        &self,
        _local: &std::path::Path,
        _remote: &str,
        _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
        _progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        Err(Error::SessionClosed)
    }
    async fn download(
        &self,
        _remote: &str,
        _local: &std::path::Path,
        _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
        _progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        Err(Error::SessionClosed)
    }
    async fn list_dir(&self, _path: &str) -> Result<Vec<session_api::DirEntryS>> {
        Err(Error::SessionClosed)
    }
    async fn open_interactive_channel(
        &self,
        cmd: &str,
        cols: u16,
        rows: u16,
    ) -> Result<Box<dyn InteractiveChannel>> {
        let (tx, _) = tokio::sync::broadcast::channel(64);
        let st = Arc::new(PaneState {
            cmd: cmd.to_string(),
            tx: StdMutex::new(Some(tx)),
            alive: AtomicBool::new(true),
            exited: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            writes: StdMutex::new(Vec::new()),
            size: StdMutex::new((cols, rows)),
        });
        self.panes.lock().unwrap().push(st.clone());
        Ok(Box::new(MockPane(st)))
    }
}

fn install(m: &SessionManager, kind: &str, conn: Arc<PaneConn>) -> Arc<SessionHandle> {
    let screen = term_core::Screen::new(term_core::ScreenConfig {
        cols: 80,
        rows: 24,
        scrollback: 100,
        lossless_cap: 1 << 20,
    });
    let h = SessionHandle::new(
        format!("s-pane-{}", uuid::Uuid::new_v4()),
        ssh_host(),
        kind.into(),
        conn,
        screen,
        m.center.clone(),
    );
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
    h
}

async fn panes_of(m: &SessionManager, sid: &str) -> Vec<session_api::PaneInfo> {
    m.list_sessions(&Actor::Human)
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == sid)
        .map(|s| s.panes)
        .unwrap_or_default()
}

/// 轮询至谓词成立（面板泵 500ms tick + spawn 任务异步落地）。
async fn eventually<F, Fut>(mut f: F, what: &str)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    for _ in 0..60 {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("等待超时：{what}");
}

#[tokio::test]
async fn pane_open_snapshot_backlog_and_split_output() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "logs"]);
    let h = install(&m, "ssh", conn.clone());
    let info = m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    assert_eq!(info.pane_id, 1);
    assert!(info.alive);
    // 命令即引导期启动项；-u 强制 UTF-8；解析带回 id → attach 直接按 id 认会话
    //（$2=清单第 2 项 logs——改名不换 id，重建/去重全跟 id 走）
    assert_eq!(conn.pane(0).cmd, "tmux -u attach -t '$2'");
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(snap.len(), 1);
    assert_eq!(snap[0].tmux_session, "logs");
    assert!(snap[0].alive);
    // 订阅前产出 → 积压；订阅即接走积压（attach 首屏不丢）
    conn.pane(0).emit("BOOT-FRAME");
    tokio::time::sleep(Duration::from_millis(150)).await;
    let mut rx = m.tmux_pane_subscribe(&h.id, 1).unwrap();
    let first = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first, b"BOOT-FRAME");
    // 订阅后直播
    conn.pane(0).emit("LIVE");
    let live = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(live, b"LIVE");
    // 输出分流：格子字节绝不进主屏
    let main = h.screen.lock().await.snapshot_text();
    assert!(!main.contains("BOOT-FRAME") && !main.contains("LIVE"));
}

#[tokio::test]
async fn pane_guard_matrix() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "a", "b", "c", "d", "e", "f"]);
    let h = install(&m, "ssh", conn.clone());
    // 非法名（闸只拒控制字符——引号/反斜杠是合法 tmux 名，命令构造侧 sq 兜住）
    let e = m.tmux_pane_open(&h.id, "x\ny", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("非法"), "{e}");
    // 远端确认不存在
    let e = m.tmux_pane_open(&h.id, "ghost", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("不存在"), "{e}");
    // 撞主视图
    h.tmux_view.lock().unwrap().session = Some("work".into());
    let e = m.tmux_pane_open(&h.id, "work", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("两路视图"), "{e}");
    // 同名格
    m.tmux_pane_open(&h.id, "a", 80, 24).await.unwrap();
    let e = m.tmux_pane_open(&h.id, "a", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("面板已包含"), "{e}");
    // 上限（PANE_MAX=5）
    for n in ["b", "c", "d", "e"] {
        m.tmux_pane_open(&h.id, n, 80, 24).await.unwrap();
    }
    let e = m.tmux_pane_open(&h.id, "f", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("最多"), "{e}");
    assert_eq!(conn.opened(), 5, "被拒的请求不得开通道");
    // 无法判定（探测通道失败）：如实报连接不稳，不开通道
    let m2 = mgr();
    let conn2 = PaneConn::new(&["x"]);
    let h2 = install(&m2, "ssh", conn2.clone());
    conn2.unknown.store(true, Ordering::SeqCst);
    let e = m2.tmux_pane_open(&h2.id, "x", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("无法确认"), "{e}");
    assert_eq!(conn2.opened(), 0);
    // 本地会话不支持
    let m3 = mgr();
    let h3 = install(&m3, "local", PaneConn::new(&["x"]));
    assert!(m3.tmux_pane_open(&h3.id, "x", 80, 24).await.is_err());
    // 未连接状态门
    *h2.state.lock().await = SessionState::Disconnected;
    conn2.unknown.store(false, Ordering::SeqCst);
    let e = m2.tmux_pane_open(&h2.id, "x", 80, 24).await.unwrap_err();
    assert!(format!("{e}").contains("未连接"), "{e}");
}

#[tokio::test]
async fn pane_input_resize_and_close_detach() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    let p = m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    m.tmux_pane_input(&h.id, p.pane_id, "ls\r").await.unwrap();
    assert_eq!(&*conn.pane(0).writes.lock().unwrap(), b"ls\r");
    m.tmux_pane_resize(&h.id, p.pane_id, 100, 40).await.unwrap();
    assert_eq!(*conn.pane(0).size.lock().unwrap(), (100, 40));
    // 关格：通道关闭（detach 语义）+ 清单摘除 + 审计；远端会话不受影响（mock 无 kill）
    m.tmux_pane_close(&h.id, p.pane_id).await.unwrap();
    assert!(conn.pane(0).closed.load(Ordering::SeqCst));
    assert!(panes_of(&m, &h.id).await.is_empty());
    assert!(h.pane_wishlist.lock().unwrap().is_empty());
    // 关闭后的旧泵迟到死亡不得触发重建（未在册即静默退出）
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(conn.opened(), 1, "关格后不得被重建");
    // 不存在的格子
    assert!(m.tmux_pane_input(&h.id, 99, "x").await.is_err());
}

#[tokio::test]
async fn pane_user_exit_removes_without_rebuild() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    conn.pane(0).kill(true); // 用户在格子里 exit / C-b d
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move { panes_of(&mm, &sid).await.is_empty() }
        },
        "用户结束后格子摘除",
    )
    .await;
    assert!(h.pane_wishlist.lock().unwrap().is_empty(), "清单同步摘除");
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(conn.opened(), 1, "用户结束不得被强行拉回");
}

#[tokio::test]
async fn pane_connection_death_keeps_dead_then_rebuilds_in_place() {
    let m = mgr();
    let conn = PaneConn::new(&["logs", "build"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    m.tmux_pane_open(&h.id, "build", 90, 30).await.unwrap();
    // 掉线：连接判死 + 两格通道无 exit-status 消亡
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(0).kill(false);
    conn.pane(1).kill(false);
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                let s = panes_of(&mm, &sid).await;
                s.len() == 2 && s.iter().all(|p| !p.alive)
            }
        },
        "掉线后两格保留且 alive=false",
    )
    .await;
    assert_eq!(conn.opened(), 2, "连接已死不得原地重开");
    // 重连成功（重注入尾触发重建）：原位换装，新号、顺序不变、尺寸沿用
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                let s = panes_of(&mm, &sid).await;
                s.len() == 2 && s.iter().all(|p| p.alive)
            }
        },
        "重建后两格复活",
    )
    .await;
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(
        snap.iter()
            .map(|p| p.tmux_session.as_str())
            .collect::<Vec<_>>(),
        vec!["logs", "build"],
        "格子顺序=愿望清单顺序"
    );
    assert!(snap.iter().all(|p| p.pane_id > 2), "重建换新号：{snap:?}");
    assert_eq!(conn.opened(), 4);
    assert_eq!(
        *conn.pane(3).size.lock().unwrap(),
        (90, 30),
        "重建沿用旧尺寸"
    );
    assert_eq!(h.panes.lock().unwrap().len(), 2, "死条目已让位");
}

#[tokio::test]
async fn pane_rebuild_drops_gone_keeps_transient() {
    let m = mgr();
    let conn = PaneConn::new(&["logs", "build"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    m.tmux_pane_open(&h.id, "build", 80, 24).await.unwrap();
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(0).kill(false);
    conn.pane(1).kill(false);
    let hh = h.clone();
    eventually(
        || {
            let hh = hh.clone();
            async move {
                hh.panes
                    .lock()
                    .unwrap()
                    .values()
                    .all(|p| p.dead.load(Ordering::SeqCst))
            }
        },
        "两格判死",
    )
    .await;
    // 重连期间 build 会话已在远端结束（Gone）→ 摘除；logs 仍在 → 重建
    conn.sessions.lock().unwrap().retain(|s| s != "build");
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                let s = panes_of(&mm, &sid).await;
                s.len() == 1 && s[0].tmux_session == "logs" && s[0].alive
            }
        },
        "Gone 摘除、存活者重建",
    )
    .await;
    assert_eq!(*h.pane_wishlist.lock().unwrap(), vec!["logs".to_string()]);
    // Transient：探测通道失败时死格保留在清单（等下一次触发），绝不误摘
    let live = conn.opened() - 1;
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(live).kill(false);
    let hh = h.clone();
    eventually(
        || {
            let hh = hh.clone();
            async move {
                hh.panes
                    .lock()
                    .unwrap()
                    .values()
                    .all(|p| p.dead.load(Ordering::SeqCst))
            }
        },
        "logs 再次判死",
    )
    .await;
    conn.unknown.store(true, Ordering::SeqCst);
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        *h.pane_wishlist.lock().unwrap(),
        vec!["logs".to_string()],
        "瞬时失败不得摘清单"
    );
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(snap.len(), 1);
    assert!(!snap[0].alive, "瞬时失败保持 dead 待下次触发");
}

#[tokio::test]
async fn pane_reverse_attach_guard_and_session_close_cleanup() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    let e = m.tmux_attach(&h.id, "logs", false).await.unwrap_err();
    assert!(format!("{e}").contains("已在面板窗格中"), "{e}");
    // 会话关闭：格子通道全部关闭、清单清空、之后不重建
    m.close_session(&Actor::Human, h.id.clone()).await.unwrap();
    assert!(conn.pane(0).closed.load(Ordering::SeqCst));
    assert!(h.pane_wishlist.lock().unwrap().is_empty());
    assert!(h.panes.lock().unwrap().is_empty());
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(conn.opened(), 1, "关会话后不得重建");
}

/// 审查轮 C2：去重与上限的前置检查在 has-session/开通道两次 await 之前，并发开格
/// 双方都会放行——登记必须在同一临界区复核，落败一路已开的通道必须关掉。
#[tokio::test]
async fn pane_concurrent_open_respects_dedup_and_cap() {
    let m = mgr();
    let conn = PaneConn::new(&["a", "b", "c", "d", "e", "f"]);
    let h = install(&m, "ssh", conn.clone());
    conn.delay_ms.store(200, Ordering::SeqCst);
    let (r1, r2) = tokio::join!(
        m.tmux_pane_open(&h.id, "a", 80, 24),
        m.tmux_pane_open(&h.id, "a", 80, 24)
    );
    assert!(
        r1.is_ok() != r2.is_ok(),
        "同名并发只能成一路：{r1:?} / {r2:?}"
    );
    assert_eq!(panes_of(&m, &h.id).await.len(), 1);
    assert_eq!(h.panes.lock().unwrap().len(), 1, "表内不得出现清单外条目");
    let closed = (0..conn.opened())
        .filter(|&i| conn.pane(i).closed.load(Ordering::SeqCst))
        .count();
    assert_eq!(closed, 1, "落败一路开出的通道必须关掉（远端不留 client）");

    conn.delay_ms.store(0, Ordering::SeqCst);
    for n in ["b", "c", "d"] {
        m.tmux_pane_open(&h.id, n, 80, 24).await.unwrap();
    }
    conn.delay_ms.store(200, Ordering::SeqCst);
    let (r5, r6) = tokio::join!(
        m.tmux_pane_open(&h.id, "e", 80, 24),
        m.tmux_pane_open(&h.id, "f", 80, 24)
    );
    assert!(
        r5.is_ok() != r6.is_ok(),
        "冲上限只能成一路：{r5:?} / {r6:?}"
    );
    let err = format!("{}", r5.err().or(r6.err()).unwrap());
    assert!(err.contains("最多"), "{err}");
    assert_eq!(panes_of(&m, &h.id).await.len(), crate::handle::PANE_MAX);
    assert_eq!(h.panes.lock().unwrap().len(), crate::handle::PANE_MAX);
}

/// 审查轮二 P2：开格（has-session 途中）与主视图 attach 同名会话并发——两道防呆此前
/// 各自在 await 前核验、await 后登记/置位，可被同时穿过（同一会话主视图 + 格子两路
/// 视图）。修后「核验 + 登记/预占」在同序临界区：只能成一路，落败的开格通道要关掉。
#[tokio::test]
async fn pane_open_racing_main_attach_one_view_only() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    conn.delay_ms.store(200, Ordering::SeqCst);
    let (r_open, r_att) = tokio::join!(
        m.tmux_pane_open(&h.id, "work", 80, 24),
        m.tmux_attach(&h.id, "work", false)
    );
    assert!(
        r_open.is_ok() != r_att.is_ok(),
        "同名只能成一路：{r_open:?} / {r_att:?}"
    );
    let attached = h.tmux_view.lock().unwrap().session.clone();
    if r_open.is_ok() {
        assert_eq!(attached, None, "格子赢：主视图不得记为已 attach");
    } else {
        assert_eq!(attached.as_deref(), Some("work"));
        assert!(
            h.panes.lock().unwrap().is_empty(),
            "主视图赢：不得留格子条目"
        );
        assert!(
            h.pane_wishlist.lock().unwrap().is_empty(),
            "主视图赢：清单不得登记"
        );
        let closed = (0..conn.opened())
            .filter(|&i| conn.pane(i).closed.load(Ordering::SeqCst))
            .count();
        assert_eq!(closed, conn.opened(), "落败一路开出的通道必须关掉");
    }
}

/// 审查轮 C1：重建在 has-session 途中用户关掉了这个死格——重建开出的新通道
/// 不得以清单外条目登记（界面看不见、关不掉的孤儿），且要关掉。
#[tokio::test]
async fn pane_rebuild_abandons_when_closed_meanwhile() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    let p = m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    conn.delay_ms.store(400, Ordering::SeqCst);
    conn.pane(0).kill(false); // 连接健康 → 单格掉线即触发重建
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move { panes_of(&mm, &sid).await.first().is_some_and(|x| !x.alive) }
        },
        "掉线后格子 dead",
    )
    .await;
    m.tmux_pane_close(&h.id, p.pane_id).await.unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(panes_of(&m, &h.id).await.is_empty());
    assert!(
        h.panes.lock().unwrap().is_empty(),
        "重建不得留下清单外的孤儿条目"
    );
    assert_eq!(conn.opened(), 2, "重建确实开过新通道");
    assert!(
        conn.pane(1).closed.load(Ordering::SeqCst),
        "放弃的重建通道必须关掉"
    );
}

/// 审查轮：开格途中会话被关闭——close_session 先置 Closed 再收格，登记落在收格
/// 之后的那一路必须撤回并关通道，不能在已关会话里留活条目。
#[tokio::test]
async fn pane_open_racing_session_close_leaves_nothing() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    conn.delay_ms.store(300, Ordering::SeqCst);
    let closer = async {
        tokio::time::sleep(Duration::from_millis(100)).await;
        m.close_session(&Actor::Human, h.id.clone()).await
    };
    let (r, c) = tokio::join!(m.tmux_pane_open(&h.id, "logs", 80, 24), closer);
    c.unwrap();
    assert!(r.is_err(), "关闭途中的开格必须失败：{r:?}");
    assert!(h.panes.lock().unwrap().is_empty());
    assert!(h.pane_wishlist.lock().unwrap().is_empty());
    assert!(
        conn.pane(0).closed.load(Ordering::SeqCst),
        "已开出的通道必须关掉"
    );
}

/// 审查轮 C4：has-session 退出 127（shell 找不到 tmux——PATH 变化/被卸载）说明不了
/// 会话在不在，不能按「确认不存在」摘清单。
#[tokio::test]
async fn pane_has_session_127_is_unknown_not_gone() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    *conn.exit_override.lock().unwrap() = Some(127);
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(0).kill(false);
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move { panes_of(&mm, &sid).await.first().is_some_and(|x| !x.alive) }
        },
        "掉线后格子 dead",
    )
    .await;
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(*h.pane_wishlist.lock().unwrap(), vec!["logs".to_string()]);
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(snap.len(), 1, "127 不得摘格");
    assert!(!snap[0].alive);
    // 新开同样不把 127 误报成「会话不存在」
    let e = m.tmux_pane_open(&h.id, "other", 80, 24).await.unwrap_err();
    assert!(!format!("{e}").contains("不存在"), "{e}");
}

/// 审查轮 S3：重建遇瞬时失败不能只等下一次断线——限次退避重试，恢复后原位换装。
#[tokio::test]
async fn pane_rebuild_retries_after_transient_failure() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    let first = m
        .tmux_pane_open(&h.id, "logs", 80, 24)
        .await
        .unwrap()
        .pane_id;
    conn.unknown.store(true, Ordering::SeqCst); // 探测通道失败 → 无法判定 → Transient
    conn.pane(0).kill(false); // 连接健康 → 立即触发重建（首轮必失败）
    tokio::time::sleep(Duration::from_millis(250)).await;
    let snap = panes_of(&m, &h.id).await;
    assert!(
        snap.len() == 1 && !snap[0].alive,
        "首轮瞬时失败保持 dead：{snap:?}"
    );
    conn.unknown.store(false, Ordering::SeqCst);
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                let s = panes_of(&mm, &sid).await;
                s.len() == 1 && s[0].alive && s[0].pane_id != first
            }
        },
        "退避重试后原位换装",
    )
    .await;
}

/// 审查轮 S5：主视图在 tmux 里手动 detach 后，「注入过 attach」的记录残留会误拦
/// 「＋面板」并让快接切换去找不存在的客户端——探针按客户端数校正，但刚注入
/// （client 未连上）与仍有客户端（可能是他机）时不动。
#[tokio::test]
async fn tmux_reconcile_attached_clears_stale_only() {
    let m = mgr();
    let conn = PaneConn::new(&[]);
    let h = install(&m, "ssh", conn);
    let status = |name: &str, attached: u32| session_api::TmuxStatus {
        available: true,
        version: Some("3.4".into()),
        sessions: vec![session_api::TmuxSession {
            name: name.into(),
            windows: 1,
            attached,
            id: "$1".into(),
            server_pid: 0,
        }],
    };
    fn att(h: &SessionHandle) -> Option<String> {
        h.tmux_view.lock().unwrap().session.clone()
    }
    // 探针发出时刻（默认「此刻」）：校正只认快照请求之前已稳定的 attach
    let now = std::time::Instant::now;
    h.tmux_view.lock().unwrap().session = Some("work".into());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 1), now());
    assert_eq!(att(&h).as_deref(), Some("work"), "仍有客户端：不动");
    h.tmux_view.lock().unwrap().issued_at = Some(now());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 0), now());
    assert_eq!(att(&h).as_deref(), Some("work"), "刚注入：不动");
    // 审查轮二 P2：探针 T0 发出、T0+1s 注入 attach、exec 慢回到 T0+6.5s——按返回时刻算
    // 年龄（5.5s）会误判已稳定、拿注入前的旧快照把合法 attach 清掉；按发出时刻比则不动
    h.tmux_view.lock().unwrap().issued_at = now().checked_sub(Duration::from_millis(5500));
    SessionManager::tmux_reconcile_attached(
        &h,
        &status("work", 0),
        now().checked_sub(Duration::from_millis(6500)).unwrap(),
    );
    assert_eq!(att(&h).as_deref(), Some("work"), "快照请求早于注入：不动");
    h.tmux_view.lock().unwrap().issued_at = now().checked_sub(Duration::from_secs(10));
    // 找茬四轮 A5：零客户端是歧义（client 注册可晚于 fresh 窗任意久，单拍误清
    // 后「已在主视图」防呆失效、可二次明文注入）——双拍确认。
    SessionManager::tmux_reconcile_attached(&h, &status("work", 0), now());
    assert_eq!(
        att(&h).as_deref(),
        Some("work"),
        "零客户端第一拍：只武装不清"
    );
    SessionManager::tmux_reconcile_attached(&h, &status("work", 0), now());
    assert_eq!(att(&h), None, "零客户端第二拍：判残留清掉");
    // 中间见到客户端即解除武装：重起两拍
    h.tmux_view.lock().unwrap().session = Some("work".into());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 0), now());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 1), now());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 0), now());
    assert_eq!(
        att(&h).as_deref(),
        Some("work"),
        "中间见到客户端：武装解除，重起两拍"
    );
    SessionManager::tmux_reconcile_attached(&h, &status("work", 0), now());
    assert_eq!(att(&h), None, "重起后的第二拍：清掉");
    h.tmux_view.lock().unwrap().session = Some("gone".into());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 1), now());
    assert_eq!(att(&h), None, "会话已不存在：清掉");
    // 改名跟随（id 对账）：id 对上、名字已变——不当残留清（旧版按名找会误清，
    // 主视图前缀武装随之停用）；id 缺失退化按名（下面 work-old 仍按名清）
    h.tmux_view.lock().unwrap().session_id = Some("$1".into());
    h.tmux_view.lock().unwrap().session = Some("work-old".into());
    SessionManager::tmux_reconcile_attached(&h, &status("work", 1), now());
    assert_eq!(
        att(&h).as_deref(),
        Some("work-old"),
        "id 对上：改名不当残留清"
    );
    h.tmux_view.lock().unwrap().session_id = None;
    SessionManager::tmux_reconcile_attached(&h, &status("renamed", 1), now());
    assert_eq!(att(&h), None, "id 缺失：退化按名，找不到仍清");
    h.tmux_view.lock().unwrap().session = Some("work".into());
    let unavailable = session_api::TmuxStatus {
        available: false,
        version: None,
        sessions: vec![],
    };
    SessionManager::tmux_reconcile_attached(&h, &unavailable, now());
    assert_eq!(att(&h).as_deref(), Some("work"), "探测不可用：不动");
    // 清掉之后同名会话可以并入面板（不再被「已在主视图」误拦）
    let conn2 = PaneConn::new(&["work"]);
    let h2 = install(&m, "ssh", conn2);
    h2.tmux_view.lock().unwrap().session = Some("work".into());
    SessionManager::tmux_reconcile_attached(&h2, &status("work", 0), now());
    // A5 双拍：第一拍武装，第二拍清。
    SessionManager::tmux_reconcile_attached(&h2, &status("work", 0), now());
    m.tmux_pane_open(&h2.id, "work", 80, 24).await.unwrap();
}

/// 改名跟随：探针按不可变 session_id（$N，改名不换）对账——格子名/愿望清单/
/// 主视图名牌原位刷新（保序）；快照里没有该 id、或 id 缺失（极老 tmux 空段）
/// 时名字不动（重建/摘除另有人管，退化按名认）。
#[tokio::test]
async fn tmux_reconcile_names_follows_rename_by_id() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "logs"]);
    let h = install(&m, "ssh", conn);
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    // 主视图正挂着 logs（id 落账——真实侧 tmux_attach 同口径）
    h.tmux_view.lock().unwrap().session_id = Some("$2".into());
    h.tmux_view.lock().unwrap().session = Some("logs".into());
    let st = |sess: Vec<(&str, &str, u32)>| session_api::TmuxStatus {
        available: true,
        version: Some("3.4".into()),
        sessions: sess
            .into_iter()
            .map(|(name, id, attached)| session_api::TmuxSession {
                name: name.into(),
                windows: 1,
                attached,
                id: id.into(),
                server_pid: 0,
            })
            .collect(),
    };
    // 远端把 logs 改成 prod（id $2 不换）
    SessionManager::tmux_reconcile_names(&h, &st(vec![("work", "$1", 1), ("prod", "$2", 1)]));
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(snap[0].tmux_session, "prod", "格子名随 id 刷新");
    assert_eq!(
        *h.pane_wishlist.lock().unwrap(),
        vec!["prod".to_string()],
        "清单原位换名、保序"
    );
    assert_eq!(
        h.tmux_view.lock().unwrap().session.as_deref(),
        Some("prod"),
        "主视图名牌跟随（id 对上才动）"
    );
    // 别的会话改名不误伤；快照里没有本格 id（比如刚掉线）名字不动
    SessionManager::tmux_reconcile_names(&h, &st(vec![("prod2", "$1", 0)]));
    assert_eq!(panes_of(&m, &h.id).await[0].tmux_session, "prod");
    // id 缺失（极老 tmux 空段）：退化按名认，一律不动
    let legacy = session_api::TmuxStatus {
        available: true,
        version: Some("2.6".into()),
        sessions: vec![session_api::TmuxSession {
            name: "zzz".into(),
            windows: 1,
            attached: 1,
            id: String::new(),
            server_pid: 0,
        }],
    };
    SessionManager::tmux_reconcile_names(&h, &legacy);
    assert_eq!(panes_of(&m, &h.id).await[0].tmux_session, "prod");
}

/// 纯主视图（attach 的会话不在任何格子里）改名跟随：格子循环覆盖不到它——
/// 对账按 id 直接刷新 tmux_attached（此前停旧名：名牌/快接钮面/切换全跟着错）。
#[tokio::test]
async fn tmux_reconcile_names_follows_main_view_only_rename() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn);
    // 主视图挂 work（$1），面板空——没有任何格子看着它
    h.tmux_view.lock().unwrap().session_id = Some("$1".into());
    h.tmux_view.lock().unwrap().session = Some("work".into());
    let st = session_api::TmuxStatus {
        available: true,
        version: Some("3.4".into()),
        sessions: vec![session_api::TmuxSession {
            name: "prod".into(),
            windows: 2,
            attached: 1,
            id: "$1".into(),
            server_pid: 0,
        }],
    };
    SessionManager::tmux_reconcile_names(&h, &st);
    assert_eq!(
        h.tmux_view.lock().unwrap().session.as_deref(),
        Some("prod"),
        "纯主视图 attach 记录按 id 跟随改名"
    );
    // id 对不上（别的会话改名）不动；id 缺失不动
    h.tmux_view.lock().unwrap().session_id = Some("$9".into());
    h.tmux_view.lock().unwrap().session = Some("prod".into());
    let other = session_api::TmuxStatus {
        available: true,
        version: Some("3.4".into()),
        sessions: vec![session_api::TmuxSession {
            name: "zzz".into(),
            windows: 1,
            attached: 1,
            id: "$2".into(),
            server_pid: 0,
        }],
    };
    SessionManager::tmux_reconcile_names(&h, &other);
    assert_eq!(h.tmux_view.lock().unwrap().session.as_deref(), Some("prod"));
}

/// 掉线期间远端改名：重建按死条目记下的 id 解析（`ls -t '$N'`），原位换名重建、
/// 清单跟随；id 失效（tmux 服务器重启重排）回落按名。
#[tokio::test]
async fn pane_rebuild_follows_rename_by_dead_pane_id() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    // 掉线：连接判死 + 格子通道无 exit-status 消亡（同 pane_connection_death 范式——
    // 连接活着时泵会立即原地重建，制造不出「掉线死亡保留」）
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(0).kill(false);
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                panes_of(&mm, &sid)
                    .await
                    .first()
                    .map_or(false, |p| !p.alive)
            }
        },
        "掉线死亡保留",
    )
    .await;
    // 掉线期间远端改名（探针没跑过、清单还是旧名）→ 重连重建
    *conn.sessions.lock().unwrap() = vec!["prod".to_string()];
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move { panes_of(&mm, &sid).await.first().map_or(false, |p| p.alive) }
        },
        "重建复活",
    )
    .await;
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(snap[0].tmux_session, "prod", "按 id 重建并跟随新名");
    assert_eq!(*h.pane_wishlist.lock().unwrap(), vec!["prod".to_string()]);
    // 换装后的新格再掉线、远端再改名：重建仍按 id 跟随（死条目 id 随对账保持最新）
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(1).kill(false);
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                panes_of(&mm, &sid)
                    .await
                    .first()
                    .map_or(false, |p| !p.alive)
            }
        },
        "再次掉线死亡",
    )
    .await;
    *conn.sessions.lock().unwrap() = vec!["prod2".to_string()];
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                panes_of(&mm, &sid)
                    .await
                    .first()
                    .map_or(false, |p| p.alive && p.tmux_session == "prod2")
            }
        },
        "id 重建再次跟随改名",
    )
    .await;
}
/// 连环改名（P1 审查修复）：b→c 且 a→b 同轮（快照 b($1)/c($2)）——清单**二段式**
/// 替换（每个条目至多消费一个改名对），逐条 find 会把后处理格子的旧名命中先处理
/// 格子刚写入的条目（清单错绑 → 关格误删别人的项 → 死后不重建、格子静默丢失）。
/// HashMap 迭代顺序不定，8 个新 handle 覆盖两种处理顺序。
#[tokio::test]
async fn tmux_reconcile_names_chain_rename_no_wishlist_crossbind() {
    for round in 0..8 {
        // 每轮独立 manager：同 manager 里上一轮的句柄是「同一主机的另一个标签」，它的
        // 格子会让本轮的开格撞上跨标签防呆（那是另一条规则，不归这条用例管）
        let m = mgr();
        let conn = PaneConn::new(&["a", "b"]);
        let h = install(&m, "ssh", conn);
        m.tmux_pane_open(&h.id, "a", 80, 24).await.unwrap();
        m.tmux_pane_open(&h.id, "b", 80, 24).await.unwrap();
        let st = session_api::TmuxStatus {
            available: true,
            version: Some("3.4".into()),
            sessions: vec![
                session_api::TmuxSession {
                    name: "b".into(),
                    windows: 1,
                    attached: 1,
                    id: "$1".into(),
                    server_pid: 0,
                },
                session_api::TmuxSession {
                    name: "c".into(),
                    windows: 1,
                    attached: 1,
                    id: "$2".into(),
                    server_pid: 0,
                },
            ],
        };
        SessionManager::tmux_reconcile_names(&h, &st);
        let snap = panes_of(&m, &h.id).await;
        assert_eq!(
            snap.iter()
                .map(|p| p.tmux_session.as_str())
                .collect::<Vec<_>>(),
            vec!["b", "c"],
            "round {round}: 格子名随各自 id 刷新"
        );
        assert_eq!(
            *h.pane_wishlist.lock().unwrap(),
            vec!["b".to_string(), "c".to_string()],
            "round {round}: 清单与格子逐位对应（不错绑）"
        );
    }
}

/// tmux 服务器重启纪元（P1 审查修复）：id 只在服务器一生内唯一，重启后从 $0 重排——
/// 旧 id 会**成功**解析成新纪元的别的会话。①对账跨纪元不跟改名；②重建按死条目 id 解析
/// 后比 server_pid，对不上回落按名（绑回真身而不是同名冒充者）。
#[tokio::test]
async fn pane_rebuild_epoch_guard_falls_back_by_name() {
    let m = mgr();
    let conn = PaneConn::new(&["logs"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    // ①跨纪元对账：格子 born pid=4242，快照 pid=5151 同 id 改名——名字不动
    let cross = session_api::TmuxStatus {
        available: true,
        version: Some("3.4".into()),
        sessions: vec![session_api::TmuxSession {
            name: "imposter".into(),
            windows: 1,
            attached: 1,
            id: "$1".into(),
            server_pid: 5151,
        }],
    };
    SessionManager::tmux_reconcile_names(&h, &cross);
    assert_eq!(
        panes_of(&m, &h.id).await[0].tmux_session,
        "logs",
        "跨纪元同 id 是别的会话：不跟改名"
    );
    // ②掉线死亡 + 服务器重启（pid 变、会话重排：$1 现在叫 other，logs 变 $2）
    conn.conn_alive.store(false, Ordering::SeqCst);
    conn.pane(0).kill(false);
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                panes_of(&mm, &sid)
                    .await
                    .first()
                    .map_or(false, |p| !p.alive)
            }
        },
        "掉线死亡保留",
    )
    .await;
    conn.server_pid.store(5151, Ordering::SeqCst);
    *conn.sessions.lock().unwrap() = vec!["other".to_string(), "logs".to_string()];
    conn.conn_alive.store(true, Ordering::SeqCst);
    h.spawn_pane_rebuild();
    let (mm, sid) = (m.clone(), h.id.clone());
    eventually(
        || {
            let (mm, sid) = (mm.clone(), sid.clone());
            async move {
                panes_of(&mm, &sid)
                    .await
                    .first()
                    .map_or(false, |p| p.alive && p.tmux_session == "logs")
            }
        },
        "id 跨纪元回落按名：重建绑回 logs 而非 $1 的冒充者 other",
    )
    .await;
    assert_eq!(
        *h.pane_wishlist.lock().unwrap(),
        vec!["logs".to_string()],
        "清单不被改写成冒充者名字"
    );
}

/// id 形状闸/跳号（P2 审查修复）：手工 id 表喂怪形状（$0 跳号 + x9 非法）——
/// 开格按名解析带回非法 id 时形状闸置空，attach 退化按名（=名），格子无 id
/// （改名跟随对其停用，行为同极老 tmux）。
#[tokio::test]
async fn pane_open_with_odd_id_table_degrades_to_by_name() {
    let m = mgr();
    let conn = PaneConn::new(&["x", "logs"]);
    *conn.ids.lock().unwrap() = vec!["$0".to_string(), "x9".to_string()];
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "logs", 80, 24).await.unwrap();
    assert_eq!(
        conn.pane(0).cmd,
        "tmux -u attach -t '=logs'",
        "id 形状不合 → attach 退化按名"
    );
    let snap = panes_of(&m, &h.id).await;
    assert_eq!(snap[0].tmux_session, "logs");
    // 名字照常解析（探测数据过期被改名也以此为准），仅 id 缺失
}

// 审查轮 P2：开格闸与命令构造面语义对齐——闸只拒控制字符，引号/反斜杠是合法
// tmux 名（远端改名跟随会把这类名字写进愿望清单，闸过严=重建时格子无声蒸发）；
// 注入由命令构造侧 tmux_sq 全覆盖兜住（pane cmd 形状见下）。
#[tokio::test]
async fn pane_quote_name_allowed() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "it's", "c", "d", "e", "f"]);
    let h = install(&m, "ssh", conn.clone());
    m.tmux_pane_open(&h.id, "it's", 80, 24).await.unwrap();
    let opened = conn.pane(0).cmd.clone();
    assert!(
        opened.contains("attach -t ") && opened.starts_with("tmux -u attach -t '"),
        "引号名经 sq 包裹进开格命令: {opened}"
    );
}

/// 统一视图语义：主视图 × = 只分离 tmux 客户端回 shell。标签、面板格子与远端
/// tmux 会话都不动；唯一客户端按 client 名精确 detach（`-t` 寻址客户端本身；不误伤
/// 别处终端）。
#[tokio::test]
async fn tmux_detach_clears_attach_and_targets_client() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    // 未挂 tmux：幂等 no-op
    m.tmux_detach(&h.id).await.unwrap();
    assert!(h.tmux_view.lock().unwrap().session.is_none());

    // 主视图挂着 work（id/pid 与真实 tmux_attach 同口径落账）
    h.tmux_view.lock().unwrap().session = Some("work".into());
    h.tmux_view.lock().unwrap().session_id = Some("$1".into());
    h.tmux_view.lock().unwrap().server_pid = 4242;
    *conn.clients.lock().unwrap() = vec!["/dev/pts/7".into()];
    m.tmux_detach(&h.id).await.unwrap();
    assert!(h.tmux_view.lock().unwrap().session.is_none());
    assert!(h.tmux_view.lock().unwrap().session_id.is_none());
    assert_eq!(h.tmux_view.lock().unwrap().server_pid, 0);
    let cmds = conn.exec_cmds.lock().unwrap().clone();
    assert!(
        cmds.iter()
            .any(|c| c == "tmux list-clients -t '=work' -F '#{client_name}'"),
        "{cmds:?}"
    );
    assert!(
        cmds.iter()
            .any(|c| c == "tmux detach-client -t '/dev/pts/7'"),
        "{cmds:?}"
    );
}

// ---- tmux 视图模型（Stage B）：客户端身份 / 记录跟随事实 / 绑定属于视图 ----
// 真实侧的身份来自登录探针带回的 tty；这些用例直接给句柄落 tty（with_tty）。

/// 给句柄落主 PTY 的 tty（真实侧由登录探针带回）。
fn with_tty(h: &SessionHandle, tty: &str) {
    h.tmux_view.lock().unwrap().tty = Some(tty.into());
}

/// 主视图记录快照。
#[derive(Debug, PartialEq, Eq)]
struct ViewSnap {
    session: Option<String>,
    id: Option<String>,
    bound: Option<String>,
    pending: Option<String>,
    restore_due: bool,
}

fn snap(h: &SessionHandle) -> ViewSnap {
    let v = h.tmux_view.lock().unwrap();
    ViewSnap {
        session: v.session.clone(),
        id: v.session_id.clone(),
        bound: v.bound.as_ref().map(|b| b.name.clone()),
        pending: v.pending.as_ref().map(|b| b.name.clone()),
        restore_due: v.restore_due,
    }
}

fn nothing() -> ViewSnap {
    ViewSnap {
        session: None,
        id: None,
        bound: None,
        pending: None,
        restore_due: false,
    }
}

/// 主 PTY 收到的注入（按行）。
fn injected(conn: &PaneConn) -> Vec<String> {
    let bytes = conn.main_writes.lock().unwrap().clone();
    String::from_utf8_lossy(&bytes)
        .split('\r')
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect()
}

fn exec_cmds(conn: &PaneConn) -> Vec<String> {
    conn.exec_cmds.lock().unwrap().clone()
}

fn bound(name: &str) -> TmuxBinding {
    TmuxBinding::named(name)
}

/// 身份已知 · 没有客户端：注入首次 attach（只进自己的主 PTY，按 id 寻址），等服务器
/// 把本视图的客户端登记进清单才落记录、才回「已确认」。
#[tokio::test]
async fn tmux_attach_injects_into_own_pty_and_confirms_from_server() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "new"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    *conn.main_tty.lock().unwrap() = Some("pts/3".into());
    let out = m.tmux_attach(&h.id, "new", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);
    assert_eq!(out.session, "new");
    assert_eq!(
        injected(&conn),
        vec![" tmux attach -t '$2'"],
        "只给自己的主 PTY 注入一次，按 id 寻址（改名与接入竞态也不接错）"
    );
    assert_eq!(
        snap(&h),
        ViewSnap {
            session: Some("new".into()),
            id: Some("$2".into()),
            bound: Some("new".into()),
            pending: None,
            restore_due: false,
        }
    );
    assert!(conn
        .clients_text()
        .contains("client:|pts/3|/dev/pts/3|$2|new"));
}

/// 核验窗口内服务器没登记本视图的客户端（前台有程序占着提示符，注入没被执行）：
/// 如实回「未确认」，记录不落——文案不能先于事实。
#[tokio::test]
async fn tmux_attach_unconfirmed_leaves_record_alone() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3"); // 没配 main_tty：注入不被执行
    let out = m.tmux_attach(&h.id, "work", false).await.unwrap();
    assert!(!out.confirmed);
    assert!(
        out.note.as_deref().unwrap().contains("尚未确认"),
        "{:?}",
        out.note
    );
    assert_eq!(
        snap(&h),
        nothing(),
        "未确认：记录与绑定都不落，在途预占撤掉"
    );
    assert_eq!(injected(&conn).len(), 1, "只注入一次，不重发");
}

/// 身份已知 · 我的客户端在别的会话上：只指挥**它**切过去（零字节进窗格），别处
/// 终端的客户端一概不碰。
#[tokio::test]
async fn tmux_attach_switches_only_my_client() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "new", "logs"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    // 本视图接着 work；别处终端接着 logs
    conn.set_full(&[
        ("pts/3", "/dev/pts/3", "$1", "work"),
        ("ttyS0", "/dev/ttyS0", "$3", "logs"),
    ]);
    let out = m.tmux_attach(&h.id, "new", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);
    assert_eq!(out.session, "new");
    assert!(
        exec_cmds(&conn)
            .iter()
            .any(|c| c == "tmux switch-client -c '/dev/pts/3' -t '$2'"),
        "{:?}",
        exec_cmds(&conn)
    );
    assert!(injected(&conn).is_empty(), "已在 tmux 里：不注入明文");
    assert!(
        conn.clients_text()
            .contains("client:|ttyS0|/dev/ttyS0|$3|logs"),
        "别人的客户端不动"
    );
    assert_eq!(snap(&h).session.as_deref(), Some("new"));

    // 服务器拒绝：如实带回 stderr 首行，记录保持原样
    *conn.cmd_rc.lock().unwrap() = Some((1, "can't find session: $1\n".into()));
    let e = m.tmux_attach(&h.id, "work", false).await.unwrap_err();
    let msg = format!("{e}");
    assert!(
        msg.contains("切换失败") && msg.contains("can't find session: $1"),
        "{msg}"
    );
    assert_eq!(snap(&h).session.as_deref(), Some("new"));
    assert_eq!(snap(&h).pending, None, "出错的流程不留预占");
    assert!(
        conn.clients_text()
            .contains("client:|pts/3|/dev/pts/3|$2|new"),
        "切换失败：客户端原地不动"
    );
}

/// 本地记录陈旧、服务器事实是「我的客户端已经在目标上」（用户在 tmux 里自己切过）：
/// 无事可做，记录对齐事实。
#[tokio::test]
async fn tmux_attach_already_on_target_rewrites_stale_record() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "new"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    h.tmux_view.lock().unwrap().set_attached(&bound("work"));
    conn.set_full(&[("pts/3", "/dev/pts/3", "$2", "new")]);
    let out = m.tmux_attach(&h.id, "new", false).await.unwrap();
    assert!(out.confirmed);
    assert_eq!(snap(&h).session.as_deref(), Some("new"));
    assert_eq!(snap(&h).bound.as_deref(), Some("new"));
    assert!(injected(&conn).is_empty());
    assert!(!exec_cmds(&conn).iter().any(|c| c.contains("switch-client")));
}

/// KI-159 现象 2 的核心态：同一主机两个标签共用一个 tmux 服务器。标签 2 正看着
/// work；标签 1 没接着 tmux（本地却留着一条陈旧的「接着 work」记录——旧实现据此把
/// 标签 2 的客户端当成自己的）。标签 1 新建并接入 new 之后各归其位：只有标签 1
/// 自己的主 PTY 被注入 attach，标签 2 一动不动。
#[tokio::test]
async fn two_tabs_same_host_each_lands_on_its_own_session() {
    let m = mgr();
    let c1 = PaneConn::new(&["work", "new"]);
    let c2 = PaneConn::new(&["work", "new"]);
    let t1 = install(&m, "ssh", c1.clone());
    let t2 = install(&m, "ssh", c2.clone());
    with_tty(&t1, "pts/3");
    with_tty(&t2, "pts/9");
    *c1.main_tty.lock().unwrap() = Some("pts/3".into());
    // 标签 1 的陈旧记录；标签 2 确实接着 work
    t1.tmux_view.lock().unwrap().set_attached(&bound("work"));
    t2.tmux_view.lock().unwrap().set_attached(&bound("work"));
    // 服务器事实：work 上只有标签 2 的客户端
    c1.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    c2.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);

    let out = m.tmux_attach(&t1.id, "new", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);
    assert_eq!(out.session, "new");
    assert_eq!(injected(&c1), vec![" tmux attach -t '$2'"]);
    assert!(injected(&c2).is_empty(), "标签 2 的主 PTY 零字节");
    assert!(
        !c1.exec_cmds
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.contains("switch-client")),
        "绝不指挥别人的客户端：{:?}",
        exec_cmds(&c1)
    );
    assert_eq!(snap(&t1).session.as_deref(), Some("new"));
    assert_eq!(
        snap(&t2).session.as_deref(),
        Some("work"),
        "标签 2 还在 work 上"
    );
}

/// 跨标签防呆：同一主机的另一个标签正看着这个会话（身份已知的主视图）→ 拒绝并
/// 说明在哪个标签；对方身份未知时它的记录只是假设，不拦（否则可能永久误拦）。
#[tokio::test]
async fn tmux_attach_rejects_session_another_tab_is_viewing() {
    let m = mgr();
    let c1 = PaneConn::new(&["work"]);
    let c2 = PaneConn::new(&["work"]);
    let t1 = install(&m, "ssh", c1.clone());
    let t2 = install(&m, "ssh", c2.clone());
    with_tty(&t1, "pts/3");
    with_tty(&t2, "pts/9");
    *c1.main_tty.lock().unwrap() = Some("pts/3".into());
    c1.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    c2.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    t2.tmux_view.lock().unwrap().set_attached(&TmuxBinding {
        name: "work".into(),
        id: "$1".into(),
        server_pid: 4242,
    });

    let e = m.tmux_attach(&t1.id, "work", false).await.unwrap_err();
    let msg = format!("{e}");
    assert!(msg.contains("另一个标签") && msg.contains("work"), "{msg}");
    assert!(injected(&c1).is_empty());
    assert_eq!(snap(&t1), nothing(), "被拒：不注入、不留预占");

    // 对方刚在 tmux 里离开、记录还没被探针校正：此刻的清单证实它不在目标上，不拦
    c1.set_full(&[]);
    let out = m.tmux_attach(&t1.id, "work", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);

    // 对方身份未知：记录只是启发式假设，不拿来拦人
    let c3 = PaneConn::new(&["work"]);
    let t3 = install(&m, "ssh", c3.clone());
    with_tty(&t3, "pts/5");
    *c3.main_tty.lock().unwrap() = Some("pts/5".into());
    t2.tmux_view.lock().unwrap().tty = None;
    c3.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    let out = m.tmux_attach(&t3.id, "work", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);
}

/// 面板格与别的主视图同会话（跨标签）：开格与接入两个方向都拒。
#[tokio::test]
async fn tmux_pane_and_other_tab_main_view_never_share_a_session() {
    let m = mgr();
    let c1 = PaneConn::new(&["work", "new"]);
    let c2 = PaneConn::new(&["work", "new"]);
    let t1 = install(&m, "ssh", c1.clone());
    let t2 = install(&m, "ssh", c2.clone());
    with_tty(&t2, "pts/9");
    c1.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    c2.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    t2.tmux_view.lock().unwrap().set_attached(&TmuxBinding {
        name: "work".into(),
        id: "$1".into(),
        server_pid: 4242,
    });
    let e = m.tmux_pane_open(&t1.id, "work", 80, 24).await.unwrap_err();
    let msg = format!("{e}");
    assert!(msg.contains("另一个标签") && msg.contains("work"), "{msg}");
    assert_eq!(c1.opened(), 0, "被拒不得开通道");

    // 反向：标签 1 的格子看着 new，标签 2 的主视图接不进 new
    m.tmux_pane_open(&t1.id, "new", 80, 24).await.unwrap();
    let e = m.tmux_attach(&t2.id, "new", false).await.unwrap_err();
    let msg = format!("{e}");
    assert!(msg.contains("另一个标签") && msg.contains("面板"), "{msg}");
    assert_eq!(
        snap(&t2).session.as_deref(),
        Some("work"),
        "标签 2 原地不动"
    );
}

/// 身份未知且归属不明（同一主机的另一个标签也自称在该会话上）：旧式切换绝不代切
/// ——切错就是把别人的标签切走。
#[tokio::test]
async fn tmux_attach_legacy_refuses_to_switch_ambiguous_client() {
    let m = mgr();
    let c1 = PaneConn::new(&["work", "new"]);
    let c2 = PaneConn::new(&["work", "new"]);
    let t1 = install(&m, "ssh", c1.clone());
    let t2 = install(&m, "ssh", c2.clone());
    t1.tmux_view.lock().unwrap().set_attached(&bound("work"));
    t2.tmux_view.lock().unwrap().set_attached(&bound("work"));
    // 会话 work 上恰好只有一个客户端——是标签 2 的
    *c1.clients.lock().unwrap() = vec!["/dev/pts/9".into()];
    let e = m.tmux_attach(&t1.id, "new", false).await.unwrap_err();
    let msg = format!("{e}");
    assert!(
        msg.contains("无法确认") && msg.contains("另一个标签"),
        "{msg}"
    );
    assert!(
        !exec_cmds(&c1).iter().any(|c| c.contains("switch-client")),
        "{msg}"
    );
    assert!(injected(&c1).is_empty(), "{msg}");
    assert_eq!(snap(&t1).session.as_deref(), Some("work"));
}

/// 身份未知时的首次接入：目标会话上恰好多出一个客户端 = 确认，并经因果差分把身份
/// 学出来（此后按身份已知行事）。
#[tokio::test]
async fn tmux_attach_legacy_learns_identity_by_causal_diff() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    *conn.main_tty.lock().unwrap() = Some("pts/3".into());
    let out = m.tmux_attach(&h.id, "work", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);
    assert_eq!(out.session, "work");
    assert_eq!(
        h.tmux_view.lock().unwrap().tty.as_deref(),
        Some("pts/3"),
        "目标会话上多出的那个客户端就是本视图的"
    );
    assert_eq!(snap(&h).session.as_deref(), Some("work"));

    // 不学规则：别的活着标签已以同一个 tty 为身份（那是它的）；已有身份与学到的不同
    let sib = install(&m, "ssh", PaneConn::new(&[]));
    with_tty(&sib, "pts/9");
    let h2 = install(&m, "ssh", PaneConn::new(&[]));
    assert!(!m.tmux_learn_tty(&h2, &[sib], "pts/9"));
    assert_eq!(h2.tmux_view.lock().unwrap().tty, None);
    with_tty(&h2, "pts/7");
    assert!(!m.tmux_learn_tty(&h2, &[], "pts/3"));
    assert_eq!(h2.tmux_view.lock().unwrap().tty.as_deref(), Some("pts/7"));
    assert!(!m.tmux_learn_tty(&h2, &[], ""), "空 tty 不学");
}

/// 老 tmux（清单不带 tty 段）：身份不可用，走旧启发式，按已下发论。
#[tokio::test]
async fn tmux_attach_without_client_tty_column_falls_back_to_legacy() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    conn.set_full(&[("", "/dev/ttyS0", "$1", "work")]);
    let out = m.tmux_attach(&h.id, "work", false).await.unwrap();
    assert!(out.confirmed, "{:?}", out.note);
    assert_eq!(
        injected(&conn),
        vec![" tmux attach -t '$1'"],
        "id 在手仍按 id 寻址"
    );
    assert_eq!(snap(&h).session.as_deref(), Some("work"));
}

/// auto=true 且用户 2s 内敲过键：静默让路，本次不接入。
#[tokio::test]
async fn tmux_attach_auto_yields_to_typing_user() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    *h.last_human_input.lock().await = Some(std::time::Instant::now());
    let out = m.tmux_attach(&h.id, "work", true).await.unwrap();
    assert!(!out.confirmed);
    assert!(
        out.note.as_deref().unwrap().contains("正在输入"),
        "{:?}",
        out.note
    );
    assert!(injected(&conn).is_empty());
    assert_eq!(snap(&h), nothing());
}

/// 恢复现场不传会话名 = 自动恢复：只恢复**本视图绑定过的**会话。「服务器上恰好一个
/// 会话就接」是把别人的现场认作自己的（KI-159 现象 2 的另一半）。
#[tokio::test]
async fn tmux_restore_follows_view_binding_not_single_session() {
    let m = mgr();
    // 服务器上只有一个会话，但这个标签从没接着 tmux：不是它的现场
    let only = PaneConn::new(&["only"]);
    let h_only = install(&m, "ssh", only);
    let plan = m.tmux_restore(&h_only.id, None).await.unwrap();
    assert_eq!(plan.sessions.len(), 1);
    assert!(plan.target.is_none(), "没有绑定就不接到任何会话上");

    // 断线前接着 work：只恢复 work（清单里还有 logs，也不挑错）
    let conn = PaneConn::new(&["work", "logs"]);
    let h = install(&m, "ssh", conn.clone());
    {
        let mut v = h.tmux_view.lock().unwrap();
        v.bound = Some(bound("work"));
        v.restore_due = true;
    }
    let plan = m.tmux_restore(&h.id, None).await.unwrap();
    assert_eq!(plan.target.as_ref().map(|t| t.name.as_str()), Some("work"));
    assert_eq!(plan.sessions.len(), 2);
    assert!(
        !h.tmux_view.lock().unwrap().restore_due,
        "恢复计划已交付：待恢复结束"
    );
    assert_eq!(snap(&h).bound.as_deref(), Some("work"));

    // 绑定着的会话已不在：没有现场可恢复，绑定一并清（此后不再自动尝试）
    let gone = PaneConn::new(&["logs"]);
    let h_gone = install(&m, "ssh", gone);
    {
        let mut v = h_gone.tmux_view.lock().unwrap();
        v.bound = Some(bound("gone"));
        v.restore_due = true;
    }
    let plan = m.tmux_restore(&h_gone.id, None).await.unwrap();
    assert!(plan.target.is_none());
    assert_eq!(snap(&h_gone), nothing());

    // 离开期间被改名：按 id 找回，界面拿到的是当下规范名
    let renamed = PaneConn::new(&["prod"]);
    let h_ren = install(&m, "ssh", renamed);
    h_ren.tmux_view.lock().unwrap().bound = Some(TmuxBinding {
        name: "work".into(),
        id: "$1".into(),
        server_pid: 4242,
    });
    let plan = m
        .tmux_restore(&h_ren.id, Some("work".into()))
        .await
        .unwrap();
    assert_eq!(plan.target.as_ref().map(|t| t.name.as_str()), Some("prod"));
}

/// 恢复现场的准入预检：下发后注定被拒的接入，在抓近史**之前**就拒——前端是先补史
/// 再下发的，等到 tmux_attach 才拒，被拒会话的近史已经写进了本地 scrollback。
#[tokio::test]
async fn tmux_restore_refuses_before_capturing_history() {
    let m = mgr();
    let c1 = PaneConn::new(&["work", "new"]);
    let c2 = PaneConn::new(&["work", "new"]);
    let t1 = install(&m, "ssh", c1.clone());
    let t2 = install(&m, "ssh", c2.clone());
    with_tty(&t2, "pts/9");
    c1.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    c2.set_full(&[("pts/9", "/dev/pts/9", "$1", "work")]);
    t2.tmux_view.lock().unwrap().set_attached(&TmuxBinding {
        name: "work".into(),
        id: "$1".into(),
        server_pid: 4242,
    });

    // 同一主机的另一个标签正看着 work：规划期就拒，近史一行都没抓
    let e = m
        .tmux_restore(&t1.id, Some("work".into()))
        .await
        .unwrap_err();
    assert!(matches!(e, Error::ViewConflict(_)), "{e:?}");
    let msg = format!("{e}");
    assert!(msg.contains("另一个标签") && msg.contains("work"), "{msg}");
    assert!(
        !exec_cmds(&c1).iter().any(|c| c.contains("capture-pane")),
        "被拒不抓近史：{:?}",
        exec_cmds(&c1)
    );
    assert_eq!(snap(&t1), nothing(), "被拒：不留记录、不留预占");

    // 对方的记录陈旧（它刚在 tmux 里离开、探针还没校正）：读一次清单再核，不误拦
    c1.set_full(&[]);
    let plan = m.tmux_restore(&t1.id, Some("work".into())).await.unwrap();
    assert_eq!(plan.target.as_ref().map(|t| t.name.as_str()), Some("work"));
    assert!(
        exec_cmds(&c1).iter().any(|c| c.contains("capture-pane")),
        "放行才抓近史：{:?}",
        exec_cmds(&c1)
    );

    // 本标签的面板格里已有它：同样在规划期拒
    m.tmux_pane_open(&t1.id, "new", 80, 24).await.unwrap();
    let e = m
        .tmux_restore(&t1.id, Some("new".into()))
        .await
        .unwrap_err();
    let msg = format!("{e}");
    assert!(msg.contains("面板") && msg.contains("new"), "{msg}");

    // 身份未知、要切到别的会话，而记录所在会话归属不明（同一主机的另一个标签也自称
    // 在它上面）：旧式路径到时只会拒——同样提前拒，近史不白抓
    let c3 = PaneConn::new(&["work", "new"]);
    let c4 = PaneConn::new(&["work", "new"]);
    let t3 = install(&m, "ssh", c3.clone());
    let t4 = install(&m, "ssh", c4.clone());
    t3.tmux_view.lock().unwrap().set_attached(&bound("work"));
    t4.tmux_view.lock().unwrap().set_attached(&bound("work"));
    let e = m
        .tmux_restore(&t3.id, Some("new".into()))
        .await
        .unwrap_err();
    let msg = format!("{e}");
    assert!(
        msg.contains("无法确认") && msg.contains("另一个标签"),
        "{msg}"
    );
    assert!(
        !exec_cmds(&c3).iter().any(|c| c.contains("capture-pane")),
        "被拒不抓近史：{:?}",
        exec_cmds(&c3)
    );
    // 目标就是记录所在的会话：无事可决，不受这条约束
    let plan = m.tmux_restore(&t3.id, Some("work".into())).await.unwrap();
    assert_eq!(plan.target.as_ref().map(|t| t.name.as_str()), Some("work"));

    // 自动恢复（不点名）被拒：规则拒绝不是「恢复有了结论」——待恢复标记与绑定原样
    // 保留，对方放手后下一次恢复照常接回；错误类型是 ViewConflict（规则拒绝，不是
    // 操作失败——前端据此在自动恢复里也如实说一句，不并入失败）
    let c5 = PaneConn::new(&["work", "new"]);
    let c6 = PaneConn::new(&["work", "new"]);
    let t5 = install(&m, "ssh", c5.clone());
    let t6 = install(&m, "ssh", c6.clone());
    with_tty(&t6, "pts/8");
    c5.set_full(&[("pts/8", "/dev/pts/8", "$1", "work")]);
    t6.tmux_view.lock().unwrap().set_attached(&TmuxBinding {
        name: "work".into(),
        id: "$1".into(),
        server_pid: 4242,
    });
    t5.tmux_view.lock().unwrap().set_attached(&bound("work"));
    t5.tmux_view.lock().unwrap().new_connection();
    let e = m.tmux_restore(&t5.id, None).await.unwrap_err();
    assert!(matches!(e, Error::ViewConflict(_)), "{e:?}");
    assert!(
        !exec_cmds(&c5).iter().any(|c| c.contains("capture-pane")),
        "被拒不抓近史：{:?}",
        exec_cmds(&c5)
    );
    let s = snap(&t5);
    assert_eq!(s.bound.as_deref(), Some("work"), "现场仍欠着：绑定保留");
    assert!(s.restore_due, "被拒不是结论：待恢复标记保留");
    // 对方放手（它的客户端离开了 work）：同一份绑定照常恢复，计划交付后待恢复结束
    c5.set_full(&[]);
    let plan = m.tmux_restore(&t5.id, None).await.unwrap();
    assert_eq!(plan.target.as_ref().map(|t| t.name.as_str()), Some("work"));
    assert!(!t5.tmux_view.lock().unwrap().restore_due);
}

/// 探针对账（身份已知）：记录就是「tty 等于主 PTY 的那个客户端所接的会话」——
/// 陈旧记录当场被事实覆盖；用户自己离开（C-b d）记录当场清。
#[tokio::test]
async fn tmux_probe_reconciles_record_with_server_fact() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "logs"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    // 陈旧记录还写着 logs；事实：本视图的客户端在 work 上
    h.tmux_view.lock().unwrap().set_attached(&bound("logs"));
    conn.set_full(&[
        ("pts/3", "/dev/pts/3", "$1", "work"),
        ("pts/9", "/dev/pts/9", "$2", "logs"),
    ]);
    let st = m.tmux_probe(&h.id).await.unwrap();
    assert_eq!(st.sessions.len(), 2, "客户端行不得混进会话清单");
    assert_eq!(st.sessions[0].attached, 1);
    let s = snap(&h);
    assert_eq!(
        (s.session.as_deref(), s.id.as_deref()),
        (Some("work"), Some("$1"))
    );
    assert_eq!(s.bound.as_deref(), Some("work"), "绑定跟着视图走");
    let info = m
        .list_sessions(&Actor::Human)
        .await
        .unwrap()
        .into_iter()
        .find(|x| x.id == h.id)
        .unwrap();
    assert_eq!(info.tmux_attached.as_deref(), Some("work"));
    assert_eq!(info.tmux_bound.as_deref(), Some("work"));

    // 用户在 tmux 里 C-b d：我的客户端没了 → 记录当场清；不在待恢复期，绑定一并清
    conn.set_full(&[("pts/9", "/dev/pts/9", "$2", "logs")]);
    m.tmux_probe(&h.id).await.unwrap();
    assert_eq!(snap(&h), nothing());

    // 待恢复期间（重连后、接回去之前）「我没有客户端」是常态：绑定必须留着——
    // 恢复流程自己就是先探针后读绑定
    {
        let mut v = h.tmux_view.lock().unwrap();
        v.bound = Some(bound("work"));
        v.restore_due = true;
    }
    m.tmux_probe(&h.id).await.unwrap();
    assert_eq!(snap(&h).bound.as_deref(), Some("work"));
    assert!(h.tmux_view.lock().unwrap().restore_due);
}

/// 分离（身份已知）：只拆 tty 等于主 PTY 的那个客户端，别的客户端（别处终端）不碰；
/// 服务器拒绝时如实带回文案、记录不动；没有记录时显式分离照样清绑定。
#[tokio::test]
async fn tmux_detach_only_my_client() {
    let m = mgr();
    let conn = PaneConn::new(&["work"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    conn.set_full(&[
        ("pts/3", "/dev/pts/3", "$1", "work"),
        ("pts/9", "/dev/pts/9", "$1", "work"),
    ]);
    h.tmux_view.lock().unwrap().set_attached(&bound("work"));
    // 服务器拒绝：记录不动
    *conn.cmd_rc.lock().unwrap() = Some((1, "can't find client: /dev/pts/3".into()));
    let e = m.tmux_detach(&h.id).await.unwrap_err();
    assert!(format!("{e}").contains("can't find client"), "{e}");
    assert_eq!(snap(&h).session.as_deref(), Some("work"));
    // 成功：只拆自己的
    *conn.cmd_rc.lock().unwrap() = None;
    m.tmux_detach(&h.id).await.unwrap();
    let cmds = exec_cmds(&conn);
    assert!(
        cmds.iter()
            .any(|c| c == "tmux detach-client -t '/dev/pts/3'"),
        "{cmds:?}"
    );
    assert!(
        !cmds.iter().any(|c| c.starts_with("tmux list-clients -t")),
        "身份已知：不数会话上的客户端"
    );
    assert!(
        conn.clients_text().contains("/dev/pts/9"),
        "别处终端的客户端不动"
    );
    assert_eq!(snap(&h), nothing(), "显式分离：记录与绑定一并清");

    // 视图在 shell 里（没有记录）时显式分离：绑定与待恢复标记照样清
    {
        let mut v = h.tmux_view.lock().unwrap();
        v.bound = Some(bound("work"));
        v.restore_due = true;
    }
    m.tmux_detach(&h.id).await.unwrap();
    assert_eq!(snap(&h), nothing());
}

/// 「仅重连」之后用户一直在 shell 里干活：带「待恢复」标记的绑定原本会活过整段
/// 连接（探针看见「我在 shell 里」也不敢清），下次断线横幅照样把它当现场。用户
/// 在重连后的视图里敲下第一个键 = 本轮连接不恢复：绑定作废，自动恢复无从恢复。
#[tokio::test]
async fn tmux_typing_after_reconnect_retires_suspended_scene() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "logs"]);
    let h = install(&m, "ssh", conn.clone());
    with_tty(&h, "pts/3");
    {
        let mut v = h.tmux_view.lock().unwrap();
        v.set_attached(&bound("work"));
        v.new_connection(); // 重连成功：记录作废，绑定保留并待恢复
    }
    assert_eq!(snap(&h).bound.as_deref(), Some("work"));
    assert!(snap(&h).restore_due);

    // 人类敲键（写成功）：待恢复结束，绑定作废
    m.send_keys(&Actor::Human, h.id.clone(), "ls\r")
        .await
        .unwrap();
    assert_eq!(snap(&h), nothing());

    // 自动恢复此后无从恢复：不接到任何会话上（哪怕服务器上有会话）——除用户自己
    // 敲的那一行，主 PTY 没有被注入任何 attach
    let plan = m.tmux_restore(&h.id, None).await.unwrap();
    assert_eq!(plan.sessions.len(), 2);
    assert!(plan.target.is_none());
    assert_eq!(
        injected(&conn),
        vec!["ls"],
        "用户敲键照常进主 PTY，tmux attach 一行都没有"
    );

    // 视图正接着会话时（不在待恢复期）敲键：绑定与记录原样
    {
        let mut v = h.tmux_view.lock().unwrap();
        v.set_attached(&bound("logs"));
    }
    m.send_keys(&Actor::Human, h.id.clone(), "vim\r")
        .await
        .unwrap();
    assert_eq!(snap(&h).bound.as_deref(), Some("logs"));
    assert_eq!(snap(&h).session.as_deref(), Some("logs"));
}

/// 这些 future 必须是 Send：Tauri 命令层（桌面与 Android 共用同一份 lib.rs）和
/// CLI 的 tokio::spawn 都要求，而 core 自己的测试跑在 current_thread 运行时上不查
/// 这一条——std 锁守卫跨 await 会一路绿到壳层才炸（实测：`if let Some(cur) =
/// h.tmux_view.lock().unwrap().attached()` 让守卫活到整个 if 体，体内有 await）。
/// 这里只做类型检查、一个都不执行（async fn 首次 poll 前零副作用）。
#[test]
fn tmux_api_futures_are_send() {
    fn send<F: std::future::Future + Send>(_f: F) {}
    let m = mgr();
    let t = install(&m, "ssh", PaneConn::new(&["work"]));
    let sid = t.id.clone();
    send(m.tmux_probe(&sid));
    send(m.tmux_restore(&sid, None));
    send(m.tmux_attach(&sid, "work", false));
    send(m.tmux_detach(&sid));
    send(m.tmux_session_create(&sid, "new"));
    send(m.tmux_pane_open(&sid, "work", 80, 24));
    send(m.tmux_pane_close(&sid, 1));
    send(m.list_sessions(&Actor::Human));
    send(m.send_keys(&Actor::Human, sid.clone(), "ls\r"));
    send(m.reconnect_session(&sid));
    send(m.close_session(&Actor::Human, sid.clone()));
    drop(t);
}

#[tokio::test]
async fn pane_slow_reader_backpressures_and_resumes_in_order() {
    let m = mgr();
    let conn = PaneConn::new(&["work", "logs"]);
    let h = install(&m, "ssh", conn);
    let id = m
        .tmux_pane_open(&h.id, "logs", 80, 24)
        .await
        .unwrap()
        .pane_id;
    let mut rx = m.tmux_pane_subscribe(&h.id, id).unwrap();
    let pane = h.panes.lock().unwrap()[&id].clone();
    let cap = rx.max_capacity();
    for n in 0..cap {
        assert!(pane.push_decoded(&n.to_le_bytes()).await);
    }
    let p = pane.clone();
    let task = tokio::spawn(async move { p.push_decoded(b"end").await });
    tokio::task::yield_now().await;
    assert!(!task.is_finished());
    for n in 0..cap {
        assert_eq!(rx.recv().await.unwrap(), n.to_le_bytes());
    }
    assert!(task.await.unwrap());
    assert_eq!(rx.recv().await.unwrap(), b"end");
    drop(rx);
    assert!(pane.push_decoded(b"backlog").await);
    let mut next = m.tmux_pane_subscribe(&h.id, id).unwrap();
    assert_eq!(next.recv().await.unwrap(), b"backlog");
}
