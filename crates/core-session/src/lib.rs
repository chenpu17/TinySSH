//! core-session：SessionApi 实现（v2.0）。

// 平台装配开关（单向）：mobile = 由装配层注入平台能力；桌面 = 缺省。
// 移动端若漏开该 feature，会因 transport-pty 未编译而显式失败，不会静默降级。

mod charset;
mod fault;
mod handle;
pub mod installer;
mod local_metrics;
#[cfg(not(feature = "mobile"))]
pub mod local_ssh_sync;
pub mod manifest;
pub mod paste_guard;
pub mod persistent;
pub mod persistent_channel;
mod project_git;
pub mod restore;
mod shell_probe;
mod ssh_config;
mod tmux_view;
mod transfer_registry;
pub mod triggers;
pub use project_git::{GitAction, GitRequest, GitResponse};
mod workspace_dir;
pub use workspace_dir::{ProjectAction, ProjectLaunch};

mod connection;
mod session_api_impl;
mod tmux;
mod transfer;

use connection::*;
pub use handle::{is_whitelisted, SessionHandle, SessionLogFile};
pub use shell_probe::{
    classify_shell_probe, parse_shell_probe, ssh_fish_integration_snippet, ssh_integration_snippet,
    windows_probe_error, RemoteShellFamily, ShellProbe, SSH_SHELL_PROBE,
};
use tmux::*;
pub use tmux_view::{
    list_clients_cmd, locate, parse_tmux_clients, plan_attach, probe_tty, AttachMove, Locate,
    TmuxBinding, TmuxClient, TmuxView, TMUX_CLIENTS_FMT,
};
use transfer::*;

use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::ChannelHandle;
use session_api::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::sync::{broadcast, oneshot};
use transport_ssh::SshChannel;
use zeroize::Zeroizing;

/// C5（R32）：Unix 秒（TransferTask.created_at/finished_at 口径）。
pub(crate) fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// 会话共享中心：跨会话共享的 TOFU/2FA 交互门、事件广播、触发器、快速连接与存储。
pub struct ApprovalCenter {
    /// 转发状态事件：SessionHandle 构造时把 transport 写口回调桥到本通道。
    pub forwards_tx: broadcast::Sender<ForwardEvent>,
    /// 主机指纹待决（路线图⑤ TOFU）：pending 表 + 决策通道 + 事件推送。
    pub hk_pending: StdMutex<HashMap<String, PendingHostKey>>,
    pub hk_decisions: StdMutex<HashMap<String, oneshot::Sender<bool>>>,
    pub hk_tx: broadcast::Sender<PendingHostKey>,
    /// 2FA 人工应答待决（路线图⑩）：pending 表（含应答通道）+ 事件推送。
    pub ap_pending: StdMutex<HashMap<String, (PendingAuthPrompt, oneshot::Sender<String>)>>,
    pub ap_tx: broadcast::Sender<PendingAuthPrompt>,
    /// C1 建连尝试事件（connection-event）。
    pub conn_tx: broadcast::Sender<ConnectionEvent>,
    /// C3（R24）：shell 集成态事件（Ready/Unavailable；DC3.5）
    pub shell_tx: broadcast::Sender<ShellIntegrationEvent>,
    /// P2-b：输出触发器命中事件（notify→UI toast/铃）。
    pub trigger_tx: broadcast::Sender<session_api::TriggerEvent>,
    /// 2.0 终端桌面/标签提醒事件（OSC 9 / 99 / 777；面向 Claude Code / Codex 长驻任务）。
    pub notice_tx: broadcast::Sender<session_api::TerminalNotificationEvent>,
    /// P2-b：输出触发器引擎（编译规则快照 + 每会话滚动行缓冲/冷却）。
    pub triggers: triggers::TriggerEngineCell,
    /// R26（§6.4）：会话状态事件（断线/自动重连次数/重确认）。
    pub state_tx: broadcast::Sender<SessionStateEvent>,
    /// 十七轮「快速连接」：内存态临时主机注册表（`quick-` 前缀 id）。
    pub quick_hosts: StdMutex<HashMap<HostId, QuickHost>>,
    /// 进程内是否有能裁决「主机指纹确认」的人类（KI-071）。
    pub human_observer: AtomicBool,
    pub vault: Arc<tinyssh_vault::Vault>,
}

/// 快速连接的内存态主机（十七轮）：Host 全量 + 注册时即席解出的明文凭据 +
/// 内存 TOFU 指纹。注册即解析（Key 引用的 vault identity 未知则注册即败）；
/// 明文 Zeroizing 持有；信任只留本进程（快速连接不记忆信任，重启即忘）。
pub struct QuickHost {
    pub host: Host,
    pub secret: Zeroizing<String>,
    pub fingerprint: StdMutex<Option<String>>,
}

pub struct SessionManager {
    sessions: StdMutex<HashMap<SessionId, Arc<SessionHandle>>>,
    pub center: Arc<ApprovalCenter>,
    /// 平台能力（主密钥托管 / 本地终端）：装配层注入，核心域不认具体平台。
    platform: tinyssh_platform_api::Platform,
    /// C1 活跃 attempt 表（终态后保留供 connection_status 查询；超 [`ATTEMPTS_CAP`]
    /// 按终态优先、最旧先淘汰——十轮防泄漏）。
    attempts: StdMutex<HashMap<AttemptId, Arc<AttemptEntry>>>,
    /// C1 幂等合并索引：(host_id, actor 域) → 活跃 attempt（DC1.5）。
    merge_index: StdMutex<HashMap<(HostId, String), AttemptId>>,
    /// 自引用（spawn attempt 任务需 'static Arc<Self>；open 装配时回填）。
    self_weak: StdMutex<Option<std::sync::Weak<SessionManager>>>,
    /// C1 契约测试钩子（仅测试构建存在；驱动「已提交未投递」窗口时序）。
    #[cfg(test)]
    test_hooks: StdMutex<AttemptTestHooks>,
    pub data_dir: PathBuf,
    /// C5（R32）传输任务注册表：查询（list_transfers）/事件（transfer_tx）/
    /// journal 落库推进的唯一视图层。
    transfers: StdMutex<HashMap<TransferId, TransferRegEntry>>,
    /// C6/R34 DF6.4 同目标锁：canonical path（r:远端/l:本地前缀区分命名空间）→
    /// 任务级互斥。
    target_locks: StdMutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// 十轮：重启恢复登记的远端 temp（上传任务恢复期无通道可清）——(任务, 连续失败次数)。
    pending_remote_temps: StdMutex<HashMap<SessionId, Vec<(TransferTask, u8)>>>,
    helper_install: tokio::sync::Mutex<()>,
    persistent_opening: StdMutex<std::collections::HashSet<(String, String, String)>>,
    persistent_refs_lock: StdMutex<()>,
    /// tmux 视图认领临界区。
    tmux_claims: StdMutex<()>,
    /// R35 §366 窗口全局并行传输闸（跨会话 4；每会话闸挂 SessionHandle.xfer_gate_session）。
    xfer_gate_global: std::sync::Arc<tokio::sync::Semaphore>,
    /// C5 事件通道（可丢 broadcast；漏收由 list_transfers 查询对账兜底）。
    pub transfer_tx: broadcast::Sender<TransferTask>,
    /// 2.0 安全上下文级 SSH 连接池（按 BridgeKey 严格隔离）。
    pub ssh_pool: Arc<transport_ssh::SshConnectionPool>,
    // 主机删除或更改认证设置后，旧连接仍可交互，但不能用旧身份发起重连。
    host_revisions: StdMutex<HashMap<HostId, u64>>,
    /// 2.0 原生持久会话 Bridge 注册表与内存态 takeover_token 缓存。
    pub persistent: Arc<persistent::PersistentBridgeRegistry>,
}

/// attempts 登记上限（十轮防泄漏；收缩策略见 `SessionManager::gc_attempts`）。
pub(crate) const ATTEMPTS_CAP: usize = 256;

impl SessionManager {
    /// 桌面便捷装配：OS 钥匙串托管 + portable-pty 本地终端。
    ///
    /// 移动端不编译（本地终端不存在，密钥托管由平台 crate 注入），走 [`Self::open_with`]。
    #[cfg(not(feature = "mobile"))]
    pub fn open(db_path: &Path) -> Result<Arc<Self>> {
        Self::open_with(
            db_path,
            tinyssh_platform_api::Platform::new(
                tinyssh_vault::desktop_secret_store(),
                Arc::new(transport_pty::PortablePty),
            ),
        )
    }

    /// 平台能力由装配层注入（移动端 / 测试）。
    pub fn open_with(
        db_path: &Path,
        platform: tinyssh_platform_api::Platform,
    ) -> Result<Arc<Self>> {
        let vault = Arc::new(tinyssh_vault::Vault::open_with(
            db_path,
            platform.secrets.as_ref(),
        )?);
        let (forwards_tx, _) = broadcast::channel(256);
        let (hk_tx, _) = broadcast::channel(16);
        let (ap_tx, _) = broadcast::channel(16);
        let (conn_tx, _) = broadcast::channel(64);
        let (shell_tx, _) = broadcast::channel(64);
        let (state_tx, _) = broadcast::channel(64);
        let (transfer_tx, _) = broadcast::channel(512);
        let (trigger_tx, _) = broadcast::channel(64);
        let (notice_tx, _) = broadcast::channel(64);
        let center = Arc::new(ApprovalCenter {
            forwards_tx,
            hk_pending: StdMutex::new(HashMap::new()),
            hk_decisions: StdMutex::new(HashMap::new()),
            hk_tx,
            ap_pending: StdMutex::new(HashMap::new()),
            ap_tx,
            conn_tx,
            shell_tx,
            state_tx,
            trigger_tx,
            notice_tx,
            triggers: StdMutex::new(triggers::TriggerEngine::new()),
            quick_hosts: StdMutex::new(HashMap::new()),
            human_observer: AtomicBool::new(true),
            vault,
        });
        // P2-b：启动装载触发器规则（坏配置不阻断启动——引擎空转，UI 读取显原样，重存即修复）
        triggers::load_from_vault(&center);
        let arc = Arc::new(Self {
            sessions: StdMutex::new(HashMap::new()),
            center,
            platform,
            attempts: StdMutex::new(HashMap::new()),
            merge_index: StdMutex::new(HashMap::new()),
            self_weak: StdMutex::new(None),
            #[cfg(test)]
            test_hooks: StdMutex::new(AttemptTestHooks::default()),
            data_dir: db_path.parent().unwrap_or(Path::new(".")).to_path_buf(),
            transfers: StdMutex::new(HashMap::new()),
            target_locks: StdMutex::new(HashMap::new()),
            pending_remote_temps: StdMutex::new(HashMap::new()),
            helper_install: tokio::sync::Mutex::new(()),
            persistent_opening: StdMutex::new(std::collections::HashSet::new()),
            persistent_refs_lock: StdMutex::new(()),
            tmux_claims: StdMutex::new(()),
            xfer_gate_global: Arc::new(tokio::sync::Semaphore::new(handle::TRANSFER_GLOBAL)),
            transfer_tx,
            host_revisions: StdMutex::new(HashMap::new()),
            ssh_pool: Arc::new(transport_ssh::SshConnectionPool::new()),
            persistent: Arc::new(persistent::PersistentBridgeRegistry::new()),
        });
        *arc.self_weak.lock().unwrap() = Some(Arc::downgrade(&arc));
        // C5（§560）+ C6（R34）重启恢复：journal 活动行按提交语义分类——
        // Committing+verified=true → Succeeded{verified}（发布原语成功已落账，
        // 「已确认提交归成功」）；Committing → OutcomeUnknown（提交与否不可知，
        // temp 保留、不自动重试/覆盖/清理）；Queued/Running/AwaitingDecision/
        // Cancelling → Interrupted（提交前确未提交；可新建重试，retry_of 归 R35）。
        // 本地 temp（下载侧）确未提交即删；远端 temp 清理需通道，登记延后。
        match arc.center.vault.transfer_journal_load_active() {
            Ok(rows) => {
                let now = now_unix();
                let mut reg = arc.transfers.lock().unwrap();
                for (mut t, verified) in rows {
                    match t.status {
                        TransferStatus::Committing if verified => {
                            t.status = TransferStatus::Succeeded;
                            t.error = None;
                            t.finished_at = Some(now);
                            // 已确认提交：本地 temp 残留可清（链接已建立，temp 冗余）
                            Self::cleanup_local_temp(&t);
                        }
                        TransferStatus::Committing => {
                            t.status = TransferStatus::OutcomeUnknown;
                            t.error = Some(
                                "应用重启时提交结果未知（temp 保留；可在卡片「重新核实」）".into(),
                            );
                            t.finished_at = Some(now);
                        }
                        _ => {
                            t.status = TransferStatus::Interrupted;
                            t.error = Some("应用重启时传输中断".into());
                            t.finished_at = Some(now);
                            // 提交前中断=确未提交：本地 temp 清理（下载侧直接删；
                            // 上传侧远端 temp 需通道——十轮起登记补偿清理，不再
                            // 「登记延后」无下文）
                            Self::cleanup_local_temp(&t);
                            if t.kind == TransferKind::Upload {
                                arc.pending_remote_temps
                                    .lock()
                                    .unwrap()
                                    .entry(t.session_id.clone())
                                    .or_default()
                                    .push((t.clone(), 0));
                            }
                        }
                    }
                    t.revision += 1;
                    let _ = arc.center.vault.transfer_journal_update(&t, None);
                    reg.insert(
                        t.id.clone(),
                        TransferRegEntry {
                            task: t,
                            cancel: CancellationToken::new(),
                            last_emit: std::time::Instant::now(),
                            last_journal: std::time::Instant::now(),
                            decision_tx: None,
                            verified: false,
                        },
                    );
                }
            }
            Err(_) => {} // journal 不可读不炸启动（传输查询退化为空表）
        }
        Ok(arc)
    }
}

impl SessionManager {
    pub(crate) fn get(&self, sid: &str) -> Result<Arc<SessionHandle>> {
        self.sessions
            .lock()
            .unwrap()
            .get(sid)
            .cloned()
            .ok_or(Error::SessionNotFound)
    }

    /// 监控条采样脚本（监控条轮）：一次 Fresh 通道读全五类样本。只用 POSIX 基元
    /// （cat/df/tail），无 bashism（dash/ash 登录壳兼容）；缺 /proc 的远端
    /// （BSD/macOS）输出缺 cpu 行 → 前端判「不可用」整条隐藏。本地 Windows
    /// 会话不经此脚本——probe_metrics 按 kind 分支走 local_metrics 原生快照。
    const METRICS_SCRIPT: &str = "cat /proc/stat /proc/meminfo /proc/uptime /proc/loadavg /proc/net/dev 2>/dev/null; echo ==DF==; df -kP / 2>/dev/null | tail -n 1";

    /// 监控条采样（命令框退役轮）：FinalShell 式底部资源条的人类专属只读数据源。
    /// **直连通路** Fresh 通道执行固定脚本——不经 exec 管线：无审批/无审计/无队列/
    /// 无镜像回放。原因：3s 轮询不能刷审计流；样本字节也绝不能写回终端现场
    /// （run_fresh 的镜像回放桥会把 stdout 打到屏幕上）。3s 超时 deadline/cancel
    /// 双闸兜底；输出上限 32 KiB 远大于脚本产物（proc 全文通常 <8 KiB）。
    /// 本机监控轮：local 会话无远端可执行脚本——原生直读本机计数器
    ///（local_metrics::snapshot，同形状文本），前端解析零改动。
    pub async fn probe_metrics(&self, ctx: &Actor, sid: &str) -> Result<String> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("监控采样仅人类 GUI 入口".into()));
        }
        let h = self.get(sid)?;
        if h.kind == "local" {
            return Ok(local_metrics::snapshot());
        }
        let opts = ExecOpts {
            mode: ExecMode::Fresh,
            timeout: Some(std::time::Duration::from_secs(3)),
            output_cap: Some(32 * 1024),
            env: Default::default(),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let cancel = CancellationToken::new();
        let outcome = h
            .channel
            .exec_fresh(Self::METRICS_SCRIPT, &opts, deadline, &cancel)
            .await?;
        Ok(String::from_utf8_lossy(&outcome.stdout).into_owned())
    }

    /// NPU 采样脚本（监控面板轮）：与 METRICS_SCRIPT 同款直连通路。有 npu-smi 则
    /// 打 ==NPU== 标记后输出完整默认表格（stderr 并入，权限不足时前端可见原始报错），
    /// 无则 NO_NPU——前端区分「无工具（隐藏 NPU 区）」与「有工具但表头未识别」。
    const NPU_SCRIPT: &str = "if command -v npu-smi >/dev/null 2>&1; then echo ==NPU==; npu-smi info 2>&1; else echo NO_NPU; fi";

    /// NPU 采样（监控面板轮）：Ascend 服务器 npu-smi 原文采样，解析放在前端——
    /// 各 CANN 版本表格列略有差异，原文过通道便于前端防御性解析与真机校准。
    /// 同 probe_metrics：人类专属、直连 Fresh 通道、无审批/无审计/无镜像回放。
    /// npu-smi 首次调用可能偏慢（驱动初始化），超时放宽到 5s。
    pub async fn probe_npu_metrics(&self, ctx: &Actor, sid: &str) -> Result<String> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("监控采样仅人类 GUI 入口".into()));
        }
        let h = self.get(sid)?;
        if h.kind == "local" {
            // 本机无 npu-smi 通路：NO_NPU 语义=前端隐藏 NPU 区（GPU 监控另立案）
            return Ok("NO_NPU".into());
        }
        let opts = ExecOpts {
            mode: ExecMode::Fresh,
            timeout: Some(std::time::Duration::from_secs(5)),
            output_cap: Some(32 * 1024),
            env: Default::default(),
        };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let cancel = CancellationToken::new();
        let outcome = h
            .channel
            .exec_fresh(Self::NPU_SCRIPT, &opts, deadline, &cancel)
            .await?;
        Ok(String::from_utf8_lossy(&outcome.stdout).into_owned())
    }

    /// 受控退出收口（稳定轮余量项）：逐会话走 close_session 同口径（审计、
    /// 审批作废、会话行收口、传输取消），远端 shell 得到干净断开而非等服务端
    /// 超时清扫。单会话卡住按 1.5s 上限强制摘表（进程即将退出，不陪网络悬挂）；
    /// 整体 4s 预算，退出不被大会话数拖住。返回成功收口数。
    pub async fn shutdown_all(&self) -> usize {
        let sids: Vec<String> = self.sessions.lock().unwrap().keys().cloned().collect();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        let mut n = 0usize;
        for sid in sids {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                self.sessions.lock().unwrap().remove(&sid);
                continue;
            }
            let fut = self.close_session(&Actor::Human, sid.clone());
            match tokio::time::timeout(left.min(std::time::Duration::from_millis(1500)), fut).await
            {
                Ok(Ok(())) => n += 1,
                _ => {
                    self.sessions.lock().unwrap().remove(&sid);
                }
            }
        }
        self.persistent.clear();
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        let _ = tokio::time::timeout(remaining, self.ssh_pool.shutdown()).await;
        n
    }

    /// 手动重连（GUI「重连」按钮；不在 SessionApi/MCP 面——断线恢复是人的基础设施动作）。
    /// 前置：会话处于 Disconnected（pump 已退出，自动重连 3 次均已失败或本地 shell 已死）。
    /// 与自动重连同构，但泵已不在：先订阅（broadcast 不因重连更换，UI 既有订阅继续有效）
    /// → 重建传输（SSH 原地重连保留 TOFU 指纹；本地重启新 shell）→ 重启泵 → 现场重置 → 重注入。
    pub async fn reconnect_session(&self, sid: &str) -> Result<()> {
        let h = self.get(sid)?;
        {
            let mut st = h.state.lock().await;
            match *st {
                SessionState::Disconnected => {
                    *st = SessionState::Reconnecting;
                }
                SessionState::Reconnecting => {
                    return Err(Error::InvalidInput("重连已在进行中".into()));
                }
                _ => return Err(Error::InvalidInput("会话未处于断开状态，无需重连".into())),
            }
        }
        h.note_transition("手动重连：重建连接").await;
        h.retry_stop
            .store(false, std::sync::atomic::Ordering::SeqCst);
        // 先订阅：新传输的输出不得落入无订阅者窗口（§6.1-11 同源根因）
        let rx = h.channel.subscribe_output();
        h.invalidate_transfer_epoch();
        let mut last_err = None;
        for attempt in 1..=3 {
            h.emit_state(SessionState::Reconnecting, Some(attempt), Some(3), None)
                .await;
            match h.channel.reconnect().await {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    tracing::warn!(session = %sid, attempt, "manual reconnect: {e}");
                    last_err = Some(e);
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        }
        if let Some(e) = last_err {
            *h.state.lock().await = SessionState::Disconnected;
            h.note_transition("手动重连失败（仍断开，可再试）").await;
            h.emit_state(
                SessionState::Disconnected,
                None,
                None,
                Some(format!("手动重连失败：{e}")),
            )
            .await;
            return Err(e);
        }
        if !h.channel.is_persistent() {
            h.reset_scene_after_reconnect().await;
        }
        spawn_pump(h.clone(), rx);
        if h.kind == "ssh" {
            h.reinject_integration().await;
        } else {
            // 本地重连 = 新 shell（rcfile 已带集成，无需注入）；现场事实同样降级
            h.verification_hits
                .store(0, std::sync::atomic::Ordering::SeqCst);
            *h.state.lock().await = SessionState::Reconfirming;
            h.note_transition("重连成功，进入重确认（仅内置只读白名单可用）")
                .await;
            h.emit_state(SessionState::Reconfirming, None, None, None)
                .await;
        }
        Ok(())
    }

    /// R26（§6.4「可停止重试」）：置停止旗标，自动重连循环在下一检查点（≤250ms）
    /// 落 Disconnected。幂等：不在重连期调用是合法 no-op（旗标复位由新断线周期
    /// 与手动重连入口负责，此处不复位）。UI 的停止动作，不进 SessionApi/MCP 面。
    pub async fn stop_auto_reconnect(&self, sid: &str) -> Result<()> {
        let h = self.get(sid)?;
        h.retry_stop
            .store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
}

#[cfg(test)]
#[path = "c1_tests.rs"]
mod c1_tests;

#[cfg(test)]
#[path = "r24_tests.rs"]
mod r24_tests;

#[cfg(test)]
#[path = "p1_tests.rs"]
mod p1_tests;

#[cfg(test)]
#[path = "triggers_tests.rs"]
mod triggers_tests;

#[cfg(test)]
#[path = "restore_tests.rs"]
mod restore_tests;

#[cfg(test)]
#[path = "r26_tests.rs"]
mod r26_tests;

#[cfg(test)]
#[path = "r29_tests.rs"]
mod r29_tests;

#[cfg(test)]
#[path = "r30_tests.rs"]
mod r30_tests;

#[cfg(test)]
#[path = "pane_tests.rs"]
mod pane_tests;
#[cfg(test)]
#[path = "r32_tests.rs"]
mod r32_tests;
#[cfg(test)]
#[path = "r34_tests.rs"]
mod r34_tests;
#[cfg(test)]
#[path = "r35_tests.rs"]
mod r35_tests;
#[cfg(test)]
#[path = "r40_tests.rs"]
mod r40_tests;
#[cfg(test)]
#[path = "r41_tests.rs"]
mod r41_tests;

#[cfg(test)]
#[path = "log_tests.rs"]
mod log_tests;
#[cfg(test)]
#[path = "quick_tests.rs"]
mod quick_tests;

#[cfg(test)]
#[path = "c10_tests.rs"]
mod c10_tests;
