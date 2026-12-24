//! 通路抽象（L1 §3.1）：`transport-ssh` 与 `transport-pty` 各实现一套。
//! core-session 只面向本 trait 编排，不感知具体协议。

use crate::{ExecOpts, Result};
use async_trait::async_trait;
use tokio::sync::broadcast;

/// 传输层信号（尽力停止的升级阶梯）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportSignal {
    /// SIGINT（PTY 通路写 0x03 控制字节）。
    Interrupt,
    /// SIGQUIT（PTY 通路写 0x1C 控制字节）。
    Quit,
    /// SIGTERM（Fresh 通路向子进程/通道发送；PTY shell 通路尽力映射）。
    Terminate,
    /// SIGKILL（Fresh 通路强杀子进程；Shell 通路等价于关闭）。
    Kill,
}

/// Fresh 模式执行结果（独立通道，退出码可靠）。
#[derive(Debug, Clone)]
pub struct FreshOutcome {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    /// 触达输出上限被截断。
    pub truncated: bool,
    /// true=正常收尾（exit status/EOF）；false=因超时/取消中途放弃。
    pub completed: bool,
}

/// 预览时的文件版本。权限、属主或内容改变时需要重新确认。
pub struct TextSnapshot {
    pub text: String,
    pub revision: String,
    pub editable: bool,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub mode: u32,
}

/// 持久 shell 通路（本地 PTY 或 SSH shell channel）+ 同连接上的 Fresh 通道能力。
#[async_trait]
pub trait ChannelHandle: Send + Sync {
    /// 写入持久 shell（人类或 Agent 的按键）。
    async fn write(&self, data: &[u8]) -> Result<()>;

    /// Human keyboard input can be coalesced while awaiting a prior confirmation.
    async fn write_keys(&self, data: &[u8]) -> Result<()> {
        self.write(data).await
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<()>;

    /// Fresh 执行：同连接上开独立通道（本地为隐藏子进程 `$SHELL -c`），
    /// 退出码可靠；deadline 为放行时刻起算的绝对时刻；cancel 由 cancel_exec 触发。
    async fn exec_fresh(
        &self,
        cmd: &str,
        opts: &ExecOpts,
        deadline: std::time::Instant,
        cancel: &tokio_util_sync::CancellationToken,
    ) -> Result<FreshOutcome>;

    /// 对持久 shell 通路发信号（尽力停止用）。
    async fn signal(&self, sig: TransportSignal) -> Result<()>;

    /// 强拆通路（SIGKILL 级别的兜底）。
    async fn force_close(&self) -> Result<()>;

    /// 原始输出字节流（可丢块 broadcast；消费方 term-core）。
    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>>;

    /// 通路对 shell 集成的**先验**（构造期已知的事实，非观测）：
    /// `None` = 通路不表态（SSH：注入与否由 host_setting 决定，且只有注入回流后
    /// 才有观测）；`Some(true)` = 启动期已注入集成片段（本地 PTY 的
    /// rcfile/ZDOTDIR/-C/脚本四族）；`Some(false)` = 该 shell 无法注入（本地 cmd、
    /// WSL 的 wsl.exe、dash/ksh 等无 preexec 钩子者）。
    /// run_shell 入口据此对 `Some(false)` **立即**如实拒绝 Shell 模式：不白等观测窗口，
    /// 也不把「本地 shell 不支持」误报成「主机未启用集成」。
    fn shell_integration_hint(&self) -> Option<bool> {
        None
    }

    /// 本机实际启动了支持项目启动语法的 Bash/Zsh。未知通路一律回落手动启动。
    fn supports_project_shell(&self) -> bool {
        false
    }

    /// 通路是否存活。
    async fn is_alive(&self) -> bool;

    /// SSH 断线后重连；本地实现为 no-op（进程存活即通路存活）。
    async fn reconnect(&self) -> Result<()>;

    async fn close(&self) -> Result<()>;

    /// 上传（SFTP / 本地拷贝），返回传输字节数。cancel_token 置位后尽快中止。
    /// progress（C5 R32）：数据阶段周期回调（done=累计字节、total=总字节可未知），
    /// 由传输注册表节流合并；实现不得依赖回调时序（纯观察面）。
    async fn upload(
        &self,
        local: &std::path::Path,
        remote: &str,
        cancel: &tokio_util_sync::CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64>;

    /// 下载（SFTP / 本地拷贝），返回传输字节数。progress 语义同 upload。
    async fn download(
        &self,
        remote: &str,
        local: &std::path::Path,
        cancel: &tokio_util_sync::CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64>;

    /// 列目录（SFTP readdir / 本地 read_dir，T41 FR-7 浏览器）。
    /// 过滤 `.`/`..`；目录在前、按名称排序；kind=条目自身类型（readdir 属性为
    /// lstat 语义，符号链接照实报 Symlink）；size/mtime 未知为 None（§352 不伪造零值）。
    async fn list_dir(&self, path: &str) -> Result<Vec<crate::DirEntryS>>;

    /// C4（R30）：路径规范化（SFTP realpath / 本地 canonicalize）。
    /// path=None → 连接初始目录（SFTP "."，即服务端登录起始目录）。
    /// 不存在/权限不足返回可区别错误；悬空符号链接 canonical 不可得 → 错误呈现，
    /// 前端不猜路径（§352）。
    async fn resolve_path(&self, _path: Option<&str>) -> Result<crate::PathResolved> {
        Err(crate::Error::InvalidInput(
            "该通路不支持路径解析（仅 SSH 会话）".into(),
        ))
    }

    /// C4（R30）：条目元数据。kind/symlink_target 为 lstat 语义（链接本身）；
    /// is_dir/size/mtime 为跟随语义（符号链接取目标，取不到回落链接本体）。
    async fn stat_entry(&self, _path: &str) -> Result<crate::EntryStat> {
        Err(crate::Error::InvalidInput(
            "该通路不支持元数据查询（仅 SSH 会话）".into(),
        ))
    }

    // ---- 端口转发（T42 FR-8）。默认不支持（本地 PTY 无 SSH 连接可承载）----
    async fn start_forward(&self, _spec: crate::ForwardSpec) -> Result<crate::ForwardId> {
        Err(crate::Error::InvalidInput(
            "该通路不支持端口转发（仅 SSH 会话）".into(),
        ))
    }
    async fn stop_forward(&self, _id: &crate::ForwardId) -> Result<()> {
        Err(crate::Error::InvalidInput(
            "该通路不支持端口转发（仅 SSH 会话）".into(),
        ))
    }
    async fn list_forwards(&self) -> Result<Vec<crate::ForwardInfo>> {
        Ok(Vec::new())
    }

    /// 注入转发状态变化回调（T44 真机冒烟补口）：start/stop/Degraded/恢复/
    /// Failed 状态写口触发。默认 no-op（本地 PTY 不支持转发，无需通知）。
    fn set_forward_event_cb(&self, _cb: crate::ForwardStateCb) {}

    /// C6/R34 DF6.1 唯一发布原语：原子 no-clobber 硬链接发布（existing=本任务
    /// temp，new=最终目标，须同目录同文件系统）。语义：
    /// Committed=链接已原子建立（new 此前不存在，现在内容=existing）；
    /// Unsupported=通路/服务端无硬链接能力（扩展未声明）——调用方按
    /// ReplaceUnsupported 阻止发布；Rejected(reason)=确定未提交（含目标已存在
    /// 的竞态失败——链接失败绝不改动 new）；Ambiguous=请求已发出但应答丢失/
    /// 传输层失稳——提交与否不可知，调用方必须落 OutcomeUnknown（C13）。
    /// 本地实现走 std::fs::hard_link（本地路径传绝对路径字符串）。
    /// 预检服务端是否支持 `hardlink@openssh.com` 原子 no-clobber 发布。
    /// 返回 `Ok(false)` 时上传在数据阶段前即快速失败，避免传完 100% 字节后才在提交窗口报错。
    /// 默认 `Ok(true)`（本地通路及未覆盖的测试桩均保持既有提交阶段验证语义）。
    async fn supports_hardlink_publish(&self) -> Result<bool> {
        Ok(true)
    }

    async fn publish_hardlink(&self, existing: &str, new: &str) -> Result<crate::PublishOutcome> {
        let _ = (existing, new);
        Err(crate::Error::InvalidInput("该通路不支持原子发布".into()))
    }

    /// C6/R34：删除远端/本地文件（temp 清理专用；不递归、不存在=Ok 幂等）。
    async fn remove_file(&self, path: &str) -> Result<()> {
        let _ = path;
        Err(crate::Error::InvalidInput("该通路不支持文件删除".into()))
    }

    /// #29 文件管理：重命名/移动条目。**no-clobber**——目标已存在即失败，绝不
    /// 静默覆盖（与 DF6.1 发布面同一口径）；源不存在=SftpPathNotFound。
    /// 默认不支持（SSH=SFTP rename，本地=std::fs::rename）。
    async fn rename_entry(&self, from: &str, to: &str) -> Result<()> {
        let _ = (from, to);
        Err(crate::Error::InvalidInput("该通路不支持重命名".into()))
    }

    /// #29 文件管理：删除目录。**不递归**——非空即失败（如实提示，不做「连子树
    /// 一起删」的隐式破坏）；不存在=Ok 幂等。默认不支持。
    async fn remove_dir(&self, path: &str) -> Result<()> {
        let _ = path;
        Err(crate::Error::InvalidInput("该通路不支持目录删除".into()))
    }

    /// 只读预览，通路必须先核对普通文件及大小，且限制实际读取量。
    async fn preview_bytes(&self, _path: &str, _limit: usize) -> Result<Vec<u8>> {
        Err(crate::Error::InvalidInput("该通路不支持文件预览".into()))
    }
    async fn read_remote_text(&self, _path: &str) -> Result<TextSnapshot> {
        Err(crate::Error::InvalidInput("不支持文本预览".into()))
    }
    async fn replace_remote_text(
        &self,
        _path: &str,
        _expected: &str,
        _text: &str,
        _valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<TextSnapshot> {
        Err(crate::Error::InvalidInput("不支持文本编辑".into()))
    }

    /// 经人类确认的桌面截图。排他创建私有目录和文件，检查权限后写入，返回属主。
    async fn upload_private_png(
        &self,
        _path: &str,
        _bytes: &[u8],
        _valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<u32> {
        Err(crate::Error::InvalidInput("该通路不支持图片上传".into()))
    }

    /// 仅删除上传时登记的图片和它的空目录，不递归删除。
    async fn remove_private_png(
        &self,
        _path: &str,
        _uid: u32,
        _size: u64,
        _digest: [u8; 32],
        _valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<()> {
        Err(crate::Error::InvalidInput("该通路不支持图片删除".into()))
    }

    /// #29 文件管理：建目录。**不递归**——父目录不存在即失败（不借建目录隐式造出
    /// 整条路径）；**no-clobber**——目标已存在（文件/目录/符号链接皆算）即失败，
    /// 绝不静默复用。默认不支持。
    async fn make_dir(&self, path: &str) -> Result<()> {
        let _ = path;
        Err(crate::Error::InvalidInput("该通路不支持建目录".into()))
    }

    /// #29 文件管理：该通路的路径分隔符——核心把「目录 + 基名」拼成子条目全路径时
    /// 用它。SFTP 等远端通路恒为 POSIX 的 `/`（与会话所在主机的平台无关）；本机
    /// 通路覆写为平台分隔符——Windows 上会话目录是 canonicalize 给出的 `\\?\C:\…`
    /// 形态，这种路径只认 `\`。
    fn path_separator(&self) -> char {
        '/'
    }

    /// tmux 面板（一标签多 tmux 会话）：同连接上开**附加交互 PTY 通道**并执行
    /// cmd（request_pty + request_exec——与主 shell 的 request_shell 区分，命令
    /// 即通道引导期启动项，前台尚无交互程序，天然无注入难题）。通道生命周期
    /// 独立于主 shell：连接断开即死（core 按面板愿望清单重建），不参与主通道
    /// 的代际/重连。默认不支持（本地 PTY 无远端 tmux 面板能力；本地 tmux 属
    /// 未来扩展）。与 exec_fresh 同款锁纪律：实现里 handle 锁只罩 channel_open。
    async fn open_interactive_channel(
        &self,
        _cmd: &str,
        _cols: u16,
        _rows: u16,
    ) -> Result<Box<dyn InteractiveChannel>> {
        Err(crate::Error::InvalidInput(
            "该通路不支持面板通道（仅 SSH 会话）".into(),
        ))
    }

    /// 2.0 原生持久会话（tinyssh-sessiond）标识。
    /// 返回 true 时，重连不重置远端现场（保留 cwd/块/屏幕，由回放或 Route B 快照接续），
    /// 且不向正在运行的远端 PTY 重复注入 bash 片段。
    fn is_persistent(&self) -> bool {
        false
    }

    fn persistent_read_only(&self) -> bool {
        false
    }

    /// 尝试将只读观察中的持久会话升级为可写控制态。
    /// 返回 `Ok(true)` 表示已取得写租约；`Ok(false)` 表示另一客户端仍持有写租约（`WriterBusy`）。
    async fn acquire_persistent_writer(&self) -> Result<bool> {
        Ok(false)
    }

    async fn launch_persistent_agent(&self, _claude: bool) -> Result<()> {
        Err(crate::Error::Unsupported("需要持久会话".into()))
    }

    async fn verify_persistent_writer(&self) -> Result<()> {
        Err(crate::Error::Unsupported("无持久会话写入权".into()))
    }

    /// 2.0 原生持久会话最近一次接入/重连的诚实恢复质量报告。
    fn persistent_resume_report(&self) -> Option<crate::PersistentResumeReport> {
        None
    }

    /// 2.0 原生持久会话显式终止远端会话（区别于 `close()` 的纯 DETACH）。
    async fn terminate_persistent(&self, _force: bool) -> Result<()> {
        self.force_close().await
    }

    /// 在已建立的 SSH 传输上打开无 PTY `exec` 桥接字节流（不新建 SSH 连接、不弹窗认证）。
    async fn open_exec_bridge_io(&self, _cmd: &str) -> Result<Box<dyn ExecBridgeIo>> {
        Err(crate::Error::Unsupported(
            "该通路不支持远端持久会话桥接".into(),
        ))
    }
}

/// 双向异步字节流（供 `exec` 桥接复用既有 SSH 会话）。
pub trait ExecBridgeIo: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + ?Sized> ExecBridgeIo for T {}

/// tmux 面板的单条附加交互 PTY 通道（`open_interactive_channel` 的产物）。
/// 输出走可丢 broadcast + 引导期积压（subscribe_output 首订补放订阅前的字节
/// ——attach 首屏绘制不得落入「先产后订」窗口）。
#[async_trait]
pub trait InteractiveChannel: Send + Sync {
    /// 向通道写按键（已按会话字符集编码的原始字节）。
    async fn write(&self, data: &[u8]) -> Result<()>;

    /// window_change（tmux client 按 PTY 尺寸重绘）。
    async fn resize(&self, cols: u16, rows: u16) -> Result<()>;

    /// 订阅原始输出字节。实现须保证：订阅时刻之前产生的字节一并补放。
    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>>;

    /// 通道是否存活（远端进程退出/连接断开 = false）。
    async fn is_alive(&self) -> bool;

    /// 远端进程是否**自行结束**（收到 exit-status/exit-signal：用户在格子里
    /// `C-b d`/`exit`、会话被 kill 等）。连接断开导致的死亡 = false。core 据此
    /// 区分「用户结束 → 摘除格子」与「掉线 → 保留格子待重连重建」。
    fn exited(&self) -> bool;

    /// 关闭通道（发 CHANNEL_CLOSE：远端 PTY 消亡 → tmux client 随之退出即
    /// detach 语义；tmux 会话与其中的进程不受影响——「只拆客户端，不动会话」
    /// 是面板关闭的安全边界）。
    async fn close(&self) -> Result<()>;
}

/// tokio_util 的 CancellationToken 的最小本地别名层：避免 session-api 直接依赖
/// tokio-util（保持轻依赖），由各 transport 使用真实类型实现；这里用 opaque 方式。
pub mod tokio_util_sync {
    /// 极简取消令牌（session-api 内部实现，避免额外依赖）。
    #[derive(Debug, Clone, Default)]
    pub struct CancellationToken {
        inner: std::sync::Arc<tokio::sync::Notify>,
        flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }

    impl CancellationToken {
        pub fn new() -> Self {
            Self::default()
        }
        pub fn cancel(&self) {
            self.flag.store(true, std::sync::atomic::Ordering::SeqCst);
            self.inner.notify_waiters();
        }
        pub fn is_cancelled(&self) -> bool {
            self.flag.load(std::sync::atomic::Ordering::SeqCst)
        }
        pub async fn cancelled(&self) {
            if self.is_cancelled() {
                return;
            }
            // 先注册、后复查（审核低-11）：Notified 在首次 poll 前不注册，旧的
            // 「创建 + 复查」序列在复查通过与首次 poll 之间留有窗口——跨线程
            // cancel() 的 notify_waiters() 落在窗口内即无人可唤醒，本等待永挂
            // （监听任务不退、端口不释放）。enable() 原子完成注册：true = 注册
            // 前已收到通知直接完成；false = 注册已生效，复查 flag 后等待——此后
            // 任何 cancel() 的 notify_waiters() 必命中已注册的本 waiter。
            let mut notified = std::pin::pin!(self.inner.notified());
            if !notified.as_mut().enable() {
                if self.is_cancelled() {
                    return;
                }
                notified.await;
            }
        }
    }
}
