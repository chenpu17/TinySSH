//! core-session：SessionApi 实现（L1 §2/§3.1）。
//! 双前端（GUI/MCP）唯一核心；审批在门面之后强制挂接（L0 ADR-5）。

// 平台装配开关（单向）：mobile = 由装配层注入平台能力；桌面 = 缺省。
// 移动端若漏开该 feature，会因 transport-pty 未编译而显式失败，不会静默降级。

pub mod agent_model;
mod brief;
mod charset;
mod fault;
mod handle;
mod local_metrics;
pub mod restore;
mod shell_probe;
mod ssh_config;
mod tmux_view;
mod transfer_registry;
pub mod triggers;

pub use handle::{is_whitelisted, DecisionMsg, ReconnectPlan, SessionHandle, SessionLogFile};
pub use shell_probe::{
    classify_shell_probe, parse_shell_probe, ssh_fish_integration_snippet, ssh_integration_snippet,
    windows_probe_error, RemoteShellFamily, ShellProbe, SSH_SHELL_PROBE,
};
pub use tmux_view::{
    list_clients_cmd, locate, parse_tmux_clients, plan_attach, probe_tty, AttachMove, Locate,
    TmuxBinding, TmuxClient, TmuxView, TMUX_CLIENTS_FMT,
};

use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::ChannelHandle;
use session_api::*;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex as StdMutex};
use tinyssh_approval::ApprovalEngine;
use tokio::sync::{broadcast, oneshot};
use transport_ssh::SshChannel;
use zeroize::Zeroizing;

/// C5（R32）：Unix 秒（TransferTask.created_at/finished_at 口径）。
fn now_unix() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// C9（R43）：协作 admission 门——状态 + 停用代次。所有 Agent 请求在**执行开始前**
/// 核对本门；人类请求不受影响。
pub struct CollabGate {
    pub state: CollabState,
    /// 停用代次：每次确认停用 / 显式重启用递增。旧代次请求不得继续（不因旧审批复活）。
    pub generation: u64,
}

impl CollabGate {
    pub fn new(enabled: bool) -> Self {
        Self {
            state: if enabled {
                CollabState::Enabled
            } else {
                CollabState::Disabled
            },
            generation: 0,
        }
    }
}

/// 审批中心：跨会话共享的引擎、条目表、决策通道、持久化。
pub struct ApprovalCenter {
    pub engine: ApprovalEngine,
    pub items: StdMutex<HashMap<ApprovalId, ApprovalItem>>,
    pub decisions: StdMutex<HashMap<ApprovalId, oneshot::Sender<DecisionMsg>>>,
    pub approvals_tx: broadcast::Sender<ApprovalEvent>,
    /// C9（R43）：协作启用/停用 admission 门（跨会话共享，单点封禁 Agent 入口）。
    pub collab: StdMutex<CollabGate>,
    /// 转发状态事件（T44 真机冒烟补口）：SessionHandle 构造时把 transport 写口
    /// 回调桥到本通道——UI 事件驱动刷新（WKWebView 节流 timer 时盲轮询会挂起）。
    pub forwards_tx: broadcast::Sender<ForwardEvent>,
    /// 主机指纹待决（路线图⑤ TOFU）：pending 表 + 决策通道 + 事件推送。
    pub hk_pending: StdMutex<HashMap<String, PendingHostKey>>,
    pub hk_decisions: StdMutex<HashMap<String, oneshot::Sender<bool>>>,
    pub hk_tx: broadcast::Sender<PendingHostKey>,
    /// 2FA 人工应答待决（路线图⑩）：pending 表（含应答通道）+ 事件推送。
    pub ap_pending: StdMutex<HashMap<String, (PendingAuthPrompt, oneshot::Sender<String>)>>,
    pub ap_tx: broadcast::Sender<PendingAuthPrompt>,
    /// C1 建连尝试事件（connection-event，沿 approval-event 桥模式）。
    pub conn_tx: broadcast::Sender<ConnectionEvent>,
    /// C3（R24）：shell 集成态事件（Ready/Unavailable；DC3.5）
    pub shell_tx: broadcast::Sender<ShellIntegrationEvent>,
    /// P2-b：输出触发器命中事件（notify→UI toast/铃；send 另有审批卡事件流）。
    pub trigger_tx: broadcast::Sender<session_api::TriggerEvent>,
    /// P2-b：输出触发器引擎（编译规则快照 + 每会话滚动行缓冲/冷却）。人类经
    /// save_triggers 热更；Agent 无权（规则能自动请求键序发送）。
    pub triggers: triggers::TriggerEngineCell,
    /// R26（§6.4）：会话状态事件（断线/自动重连次数/重确认）——UI 即时推送，
    /// 免 3s 列表轮询盲窗。
    pub state_tx: broadcast::Sender<SessionStateEvent>,
    /// 十七轮「快速连接」：内存态临时主机注册表（`quick-` 前缀 id）。主机与凭据
    /// 不落 vault（应用退出即失），主机列表/最近连接天然不含（vault 无行）。
    pub quick_hosts: StdMutex<HashMap<HostId, QuickHost>>,
    /// 进程内是否有能裁决「主机指纹确认」的人类（KI-071）。GUI 与既有嵌入方
    /// 默认 true（门挂 pending 等人读指纹）；无头入口（`tinyssh serve/agent`）
    /// 在 open 后显式置 false——否则没人消费 pending，只能等满审批超时才报错。
    pub human_observer: AtomicBool,
    pub vault: Arc<tinyssh_vault::Vault>,
    pub audit: Arc<tinyssh_audit::AuditStore>,
    /// ③ 执行记录（结构化、加密落盘、带输出摘录）：时间线回放/自查/后续评测。
    /// 写入失败一律吞（记录不得使动作失败）；密钥经 vault 闭包注入。
    pub records: Arc<tinyssh_records::RecordStore>,
    /// ② 自主模式授权表（agent_id → 到期时刻；None=手动关才失效）。
    /// **只存内存**：重启即回审批模式（失败安全——授权是高权限状态，宁可失忆）。
    pub autonomy: StdMutex<HashMap<AgentClientId, Option<chrono::DateTime<chrono::Utc>>>>,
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
    approvals_rx_gen: StdMutex<()>,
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
    /// MCP 端点实际地址（T43 §6-7 收口）：由装配层在 bind 后写入（GUI 进程内嵌
    /// 或 serve CLI）；未装配时为占位文案（L1 §3.5 端口递增，真实值以 bind 为准）。
    mcp_endpoint: StdMutex<String>,
    /// C5（R32）传输任务注册表：查询（list_transfers）/事件（transfer_tx）/
    /// journal 落库推进的唯一视图层。cancel 句柄索引仍挂 SessionHandle.transfers
    /// （接管/关闭的会话级取消路径沿用），此处只挂同一 token 的观察面。
    transfers: StdMutex<HashMap<TransferId, TransferRegEntry>>,
    /// C6/R34 DF6.4 同目标锁：canonical path（r:远端/l:本地前缀区分命名空间）→
    /// 任务级互斥。只串行本客户端任务（外部写入由预检/复检/发布原语防线兜底）。
    target_locks: StdMutex<HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    /// 十轮：重启恢复登记的远端 temp（上传任务恢复期无通道可清）——(任务, 连续
    /// 失败次数)。通道可用时（新传输启动前 / OutcomeUnknown 核实成功后）经
    /// `drain_pending_remote_temps` 补偿清理；连续失败 3 次作废并审计留痕。
    pending_remote_temps: StdMutex<HashMap<SessionId, Vec<(TransferTask, u8)>>>,
    /// tmux 视图认领临界区：主视图接入（tmux_attach）的「跨标签防呆核验 + 预占」
    /// 与开格的跨标签核验在此互斥（临界区内无 await）。同一 tmux 服务器上哪个标签
    /// 看哪个会话，只能有一个裁决点——各句柄各查各的会留下两边都放行的窗口。
    tmux_claims: StdMutex<()>,
    /// R35 §366 窗口全局并行传输闸（跨会话 4；每会话闸挂 SessionHandle.xfer_gate_session）。
    xfer_gate_global: std::sync::Arc<tokio::sync::Semaphore>,
    /// C5 事件通道（可丢 broadcast；漏收由 list_transfers 查询对账兜底——§547
    /// 「重挂 UI 后可对账」）。
    pub transfer_tx: broadcast::Sender<TransferTask>,
}

/// 注册表条目：任务快照 + cancel 句柄（与会话级 SessionHandle.transfers 同一
/// token 的第二索引）+ 节流水位（事件合并 ~5 次/秒/任务、journal ≥1s/行）。
/// R34：decision_tx=AwaitingDecision 决策通道（Some=等待人类裁决；决定/取消/
/// 拒绝即取走）；verified=提交窗口发布原语成功标记（journal 同步写，重启恢复
/// 与 OutcomeUnknown 复核的唯一绑定证据——DF5.2）。
struct TransferRegEntry {
    task: TransferTask,
    cancel: CancellationToken,
    last_emit: std::time::Instant,
    last_journal: std::time::Instant,
    decision_tx: Option<tokio::sync::oneshot::Sender<CollisionDecision>>,
    verified: bool,
}

/// C6/R34：staging 规划（canonical 目标 + 同目录 temp + 同目标锁键）。
struct StagePlan {
    /// canonical 目标目录（无尾 /）
    dir: String,
    /// 原始目标名
    name: String,
    /// canonical 完整目标路径（锁键与预检/复检/发布一律用它）
    target: String,
    /// 分片 temp（.tinyssh-part-<task_id>-<name>，与目标同目录同文件系统）
    temp: String,
    /// 同目标锁键（r:=远端命名空间 / l:=本地命名空间）
    lock_key: String,
}

/// attempts 登记上限（十轮防泄漏；收缩策略见 `SessionManager::gc_attempts`）。
const ATTEMPTS_CAP: usize = 256;

/// 稳定轮（余量项）：终态传输任务保留上限——注册表曾只进不出，完成/失败卡在
/// 长跑进程里无限堆积。清最旧终态条目；Queued/Running/Committing/Cancelling/
/// AwaitingDecision/OutcomeUnknown（活跃或待核实）一律不动。
const TRANSFER_TERMINAL_KEEP: usize = 50;

/// ③ 记录状态归一（发起侧）：Ok → "initiated"；审批/取消/危险各有专名。
fn record_outcome<T>(r: &Result<T>) -> (&'static str, Option<String>) {
    match r {
        Ok(_) => ("initiated", None),
        Err(Error::ApprovalDenied { reason }) => (
            match reason {
                DeniedReason::Denied => "denied",
                DeniedReason::ApprovalTimeout => "timeout",
                DeniedReason::DangerousPattern => "dangerous",
            },
            None,
        ),
        Err(Error::Cancelled) => ("cancelled", None),
        Err(e) => ("error", Some(e.to_string())),
    }
}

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
    fn list(&self) -> Option<&[TmuxClient]> {
        match self {
            TmuxClients::Listed(Some(list)) => Some(list),
            _ => None,
        }
    }
}

/// 主视图接入在途的预占守卫：构造时预占已写入（`tmux_attach` 在 `tmux_claims`
/// 临界区内完成检查与预占），析构时若预占仍是自己的就撤掉——流程以任何方式
/// 离开（出错、未确认、任务被丢弃）都不会留下幽灵预占拦住别的标签。
struct TmuxPending(Arc<SessionHandle>, TmuxBinding);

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
const TMUX_VERIFY_TICK: std::time::Duration = std::time::Duration::from_millis(300);
#[cfg(test)]
const TMUX_VERIFY_TICK: std::time::Duration = std::time::Duration::from_millis(20);
/// 核验窗口上限：等不到就如实回报未确认（记录不动），不无限期占着流程锁。
#[cfg(not(test))]
const TMUX_VERIFY_WINDOW: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(test)]
const TMUX_VERIFY_WINDOW: std::time::Duration = std::time::Duration::from_millis(600);
/// 身份未知时接入后的因果差分核验窗口（差分成立得越早越可信，不必久等）。
#[cfg(not(test))]
const TMUX_LEARN_WINDOW: std::time::Duration = std::time::Duration::from_millis(1500);
#[cfg(test)]
const TMUX_LEARN_WINDOW: std::time::Duration = std::time::Duration::from_millis(400);

/// 决策窗超时（决策窗原子化轮）：AwaitingDecision 最长钉住时长，超时按取消
/// 语义收尾（journal 终态行即留痕，与 cancel 不发审计同约定）。在场人类裁决
/// 以秒计，5 分钟足够宽裕；无界待决会永久占用同目标锁与 staging temp。
/// 测试构建 1s 短窗——超时回归（r34）不必等 5 分钟，生产行为同路径。
#[cfg(not(test))]
const DECISION_TTL: std::time::Duration = std::time::Duration::from_secs(300);
#[cfg(test)]
const DECISION_TTL: std::time::Duration = std::time::Duration::from_secs(1);

/// 单格关闭预算（找茬四轮 A4）：close 先置 alive=false 再等写锁，写者最迟在
/// 当前 20s 写停滞块超时后让锁。并发收格 + 每格预算把「5 格全卡关会话 ~100s」
/// 钳到 ~3s；超时弃尾安全——漏发的 CHANNEL_CLOSE 由随后的整条连接关闭兜底
/// （远端 PTY/tmux client 随连接回收），泵即刻判死、在途写块间见旗标即停。
const PANE_CLOSE_BUDGET: std::time::Duration = std::time::Duration::from_secs(3);

/// 冲突裁决走向（conflict_resolve 返回值）：终态路径（跳过/上传覆盖阻止/取消/
/// 作废/Agent 结构化失败）任务内部已收尾；RenameTo/Replace 由调用方继续编排
/// （Replace=人类下载覆盖获批，stat=批准所见那份——提交窗复检 CAS 比对一致
/// 才替换发布，变了重新裁决）。
enum ResolveOutcome {
    Terminal,
    RenameTo(String),
    Replace(TargetStat),
}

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
        let audit = Arc::new(tinyssh_audit::AuditStore::open(db_path)?);
        let (approvals_tx, _) = broadcast::channel(256);
        let (forwards_tx, _) = broadcast::channel(256);
        let (hk_tx, _) = broadcast::channel(16);
        let (ap_tx, _) = broadcast::channel(16);
        let (conn_tx, _) = broadcast::channel(64);
        let (shell_tx, _) = broadcast::channel(64);
        let (state_tx, _) = broadcast::channel(64);
        let (transfer_tx, _) = broadcast::channel(128);
        let (trigger_tx, _) = broadcast::channel(64);
        // C9（R43）：启动时的协作状态取自持久化期望态（V7 迁移保证键存在：
        // 新装 "0"=Disabled / 升级 "1"=Enabled）。读取失败按关闭处理（保守侧）。
        let collab_enabled = vault.collab_enabled().unwrap_or(false);
        let center = Arc::new(ApprovalCenter {
            engine: ApprovalEngine::new()?,
            items: StdMutex::new(HashMap::new()),
            decisions: StdMutex::new(HashMap::new()),
            approvals_tx,
            collab: StdMutex::new(CollabGate::new(collab_enabled)),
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
            triggers: StdMutex::new(triggers::TriggerEngine::new()),
            quick_hosts: StdMutex::new(HashMap::new()),
            human_observer: AtomicBool::new(true),
            records: {
                // ③ 记录目录 = 数据目录/records。保留期可设（vault 设置
                // collab.records.retention_days，0=永久），缺省 30 天；超期文件在
                // 启动 open 时清理，故改动在下次启动生效——UI 如实标注。
                let rec_dir = db_path.parent().unwrap_or(Path::new(".")).join("records");
                let retention = vault
                    .get_setting("collab.records.retention_days")
                    .ok()
                    .flatten()
                    .and_then(|v| v.trim().parse::<u32>().ok())
                    .unwrap_or(30);
                let vault_seal = vault.clone();
                let vault_open = vault.clone();
                Arc::new(
                    tinyssh_records::RecordStore::open(
                        &rec_dir,
                        retention,
                        tinyssh_records::Crypto {
                            seal: Box::new(move |b: &[u8]| vault_seal.seal_bytes(b)),
                            open: Box::new(move |b: &[u8]| {
                                vault_open.open_bytes(b).map_err(|e| e.to_string())
                            }),
                        },
                    )
                    .map_err(|e| Error::Storage(format!("records store: {e}")))?,
                )
            },
            vault,
            audit,
            autonomy: StdMutex::new(HashMap::new()),
        });
        // P2-b：启动装载触发器规则（坏配置不阻断启动——引擎空转，UI 读取显原样，重存即修复）
        triggers::load_from_vault(&center);
        let arc = Arc::new(Self {
            sessions: StdMutex::new(HashMap::new()),
            center,
            platform,
            approvals_rx_gen: StdMutex::new(()),
            attempts: StdMutex::new(HashMap::new()),
            merge_index: StdMutex::new(HashMap::new()),
            self_weak: StdMutex::new(None),
            #[cfg(test)]
            test_hooks: StdMutex::new(AttemptTestHooks::default()),
            data_dir: db_path.parent().unwrap_or(Path::new(".")).to_path_buf(),
            mcp_endpoint: StdMutex::new(
                "http://127.0.0.1:8722/mcp（被占递增；以端点装配方输出为准）".into(),
            ),
            transfers: StdMutex::new(HashMap::new()),
            target_locks: StdMutex::new(HashMap::new()),
            pending_remote_temps: StdMutex::new(HashMap::new()),
            tmux_claims: StdMutex::new(()),
            xfer_gate_global: Arc::new(tokio::sync::Semaphore::new(handle::TRANSFER_GLOBAL)),
            transfer_tx,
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
                            let _ = arc.center.audit.append(
                                &Actor::Human,
                                "transfer_recovered_succeeded",
                                Some(&t.session_id),
                                Some(&t.dest),
                                serde_json::json!({"transfer": t.id, "verified": true}),
                                None,
                            );
                        }
                        TransferStatus::Committing => {
                            t.status = TransferStatus::OutcomeUnknown;
                            t.error = Some(
                                "应用重启时提交结果未知（temp 保留；可在卡片「重新核实」）".into(),
                            );
                            t.finished_at = Some(now);
                            let _ = arc.center.audit.append(
                                &Actor::Human,
                                "transfer_outcome_unknown",
                                Some(&t.session_id),
                                Some(&t.dest),
                                serde_json::json!({"transfer": t.id, "phase": "restart"}),
                                None,
                            );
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
                            let _ = arc.center.audit.append(
                                &Actor::Human,
                                "transfer_interrupted",
                                Some(&t.session_id),
                                Some(&t.dest),
                                serde_json::json!({"transfer": t.id}),
                                None,
                            );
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

    pub fn audit(&self) -> &tinyssh_audit::AuditStore {
        &self.center.audit
    }

    /// create_session 主体（C1 抽取）：`attempt=None` 即 v1 同步兼容路径，
    /// 行为与抽 取前逐字节等价；`attempt=Some` 时相位经事件表达、门感知取消。
    async fn create_session_inner(
        &self,
        ctx: &Actor,
        req: CreateSessionReq,
        attempt: Option<&Arc<AttemptEntry>>,
    ) -> Result<SessionId> {
        // C9（R43）：协作 admission——停用期间拒绝 Agent 建会话（覆盖「无 session 的
        // create_session」这一无既有会话可依附的入口）。人类不受影响。
        if let Actor::Agent { client_id } = ctx {
            self.center.admit_agent(client_id)?;
        }
        let (host, kind) = if req.host_id == "local" {
            // 移动端无本地终端：明确拒绝，不静默降级成远端会话
            if !self.platform.local_terminal.supported() {
                return Err(Error::Unsupported("当前平台不提供本地终端".into()));
            }
            (self.ensure_local_host()?, "local".to_string())
        } else if let Some(qh) = self.center.quick_hosts.lock().unwrap().get(&req.host_id) {
            // 十七轮：内存态快速连接主机（vault 无行，注册表优先可见性一致）
            (qh.host.clone(), "ssh".to_string())
        } else {
            let host = self
                .center
                .vault
                .list_hosts()?
                .into_iter()
                .find(|h| h.id == req.host_id)
                .ok_or(Error::SessionNotFound)?;
            (host, "ssh".to_string())
        };

        // Agent 建远程会话：默认必审（L1 §4）。审批期 attempt 保持笼统 Connecting（DC1.4）；
        // 批准后进入 Authenticating。审批中取消由 cancel_connection 作废卡（Voided 路径）。
        if let Actor::Agent { client_id } = ctx {
            if kind == "ssh" {
                self.wait_create_session_approval(ctx, client_id, &host, attempt)
                    .await?;
                if let Some(a) = attempt {
                    let mut st = a.st.lock().await;
                    if !st.terminal() {
                        st.phase = AttemptPhase::Authenticating;
                        emit_conn(
                            &self.center,
                            &a.info.attempt_id,
                            AttemptPhase::Authenticating,
                            None,
                            None,
                        );
                    }
                }
            }
        }

        let sid = format!("s-{}", uuid::Uuid::new_v4());
        let cols = 120u16;
        let rows = 32u16;

        // ProxyJump（FR-9）：展平跳板链（快速连接主机无 vault 行恒直连；本机
        // kind="local" 无 jump_host_id）。每跳独立凭据/TOFU/2FA 门——门卡
        // jump_note 标注「第N跳」，指纹按各跳主机落 vault；失败文案归因到跳。
        let (jump_hops, jump_ids) = resolve_jump_hops(&self.center, ctx, attempt, &host)?;
        let channel: Arc<dyn ChannelHandle> = if kind == "local" {
            // 本地终端一等公民轮：shell override 从 attempt opts 带入（None=默认解析）；
            // override 随通路存续，重连 respawn 复用同一选择
            let shell = attempt.and_then(|a| a.local_shell.clone());
            let (ch, _cleanup) = self
                .platform
                .local_terminal
                .spawn(cols, rows, shell)
                .await?;
            ch
        } else {
            // 十七轮：快速连接主机凭据在注册表内存（注册时即席解出），不经 vault
            let (auth_type, secret) = match self.center.quick_hosts.lock().unwrap().get(&host.id) {
                Some(qh) => (host.auth_type, qh.secret.clone()),
                None => self.center.vault.host_secret(&host)?,
            };
            // TOFU 指纹门（路线图⑤）：闭包只捕获 ApprovalCenter，避免回指 SessionManager
            let center = self.center.clone();
            let gate_host = host.clone();
            let gate_ctx = ctx.clone();
            let gate_attempt = attempt.cloned();
            let gate: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
                let center = center.clone();
                let host = gate_host.clone();
                let ctx = gate_ctx.clone();
                let attempt = gate_attempt.clone();
                let fp = fp.to_string(); // owned 后再装箱：future 不借入参（HRTB 约束）
                Box::pin(async move {
                    host_key_gate(&center, &ctx, &host, &fp, attempt.as_ref(), None).await
                })
            });
            // 2FA 人工应答门（路线图⑩）：kb 非密码提示 → 挂起等人类（同指纹门模式）
            let kb_center = self.center.clone();
            let kb_host = host.clone();
            let kb_ctx = ctx.clone();
            let kb_attempt = attempt.cloned();
            let kb_gate: transport_ssh::KbPromptCheck = Arc::new(move |prompt, echo| {
                let center = kb_center.clone();
                let host = kb_host.clone();
                let ctx = kb_ctx.clone();
                let attempt = kb_attempt.clone();
                let prompt = prompt.to_string(); // owned 后再装箱（HRTB 约束，同上）
                Box::pin(async move {
                    auth_prompt_gate(&center, &ctx, &host, &prompt, echo, attempt.as_ref(), None)
                        .await
                })
            });
            let target = transport_ssh::SshTarget {
                address: host.address.clone(),
                port: host.port,
                username: host.username.clone(),
                auth_type,
                secret: secret.to_string(),
                host_key_check: Some(gate),
                kb_prompt_check: Some(kb_gate),
                hops: jump_hops,
            };
            SshChannel::connect(target, cols, rows).await?
        };

        let screen = term_core::Screen::new(term_core::ScreenConfig::default());
        // C2（B01）：owner 构造期确定——Human 默认 Human、Agent 沿原规则（含必审）
        let owner = match ctx {
            Actor::Agent { .. } => ControlOwner::Agent,
            _ => ControlOwner::Human,
        };
        let handle = SessionHandle::new(
            sid.clone(),
            host.clone(),
            kind.clone(),
            channel,
            screen,
            self.center.clone(),
            owner,
        );
        // 本地终端一等公民轮：记下本会话选的 shell（与上面 spawn 用的是同一个值），
        // 进 SessionInfo 与退出快照——工作空间存档按标签记，恢复时原样新开
        if kind == "local" {
            *handle.local_shell.lock().unwrap() = attempt.and_then(|a| a.local_shell.clone());
        }
        // 先订阅再注入：远端回显/首个标记提示符不得落入无订阅者窗口
        // （broadcast 无接收者即丢——并发回归中集成标记迟到 10s+ 的根因）
        let pump_rx = handle.channel.subscribe_output();
        spawn_pump(handle.clone(), pump_rx);
        // H2/N1：pending_sid 写入在 insert 之前（写入与 insert 间无 await 点）——
        // 取消 drop inner 只可能发生在写入完成前（insert 未发生=无幽灵可残留）
        // 或写入完成后（清扫必能拿到 sid），微窗完全关闭
        if let Some(a) = attempt {
            a.st.lock().await.pending_sid = Some(sid.clone());
        }
        self.sessions
            .lock()
            .unwrap()
            .insert(sid.clone(), handle.clone());

        // C3（R24）注入收敛单一入口（host_setting=false 不注入不等 OSC——P3/DC3.2）；
        // 注入后台化：create_session 不等集成（Ready 判据=通道建立），就绪经
        // shell-integration-event 表达（DC3.5）。注入失败（write Err）经 H2 幽灵清扫回收。
        // local 会话：PTY 启动时已注入，直接 Ready（不经片段注入路径）。
        if kind == "ssh" {
            if handle.inject_integration().await {
                let _ = self.center.audit.append(
                    ctx,
                    "shell_integration_inject",
                    Some(&sid),
                    Some("OSC133+OSC7"),
                    serde_json::json!({}),
                    None,
                );
                handle.spawn_integration_watcher(self.center.clone());
            }
            // tmux 联动：启动命令排在集成批次之后（PTY 行规程先进先出，
            // 片段清屏后于提示符处执行）；与集成开关无关，未开集成也注入。
            handle.inject_startup_command().await;
        } else {
            // local：注入在 PTY 启动时同步完成（rcfile/ZDOTDIR/-C/脚本），此处等的是
            // shell 启动耗时——建连返回即可键入的既有不变量（旧 10s 窗，全量回归下
            // 首个提示符实测 5s+，50ms×200 保同口径）。失败不阻断（事件照发，run_shell
            // 门内有界重查兜底）。SSH 侧维持契约：不等 OSC，就绪走事件（DC3.5）。
            // 先验 false（cmd/WSL/dash 等构造性不可注入）：标记永远不会来，白等只会
            // 让这类本机会话每次建连固定多挂 10s——跳过等待直接 Unavailable。
            let prior_unavailable = handle.channel.shell_integration_hint() == Some(false);
            if !prior_unavailable {
                for _ in 0..200 {
                    if handle.screen.lock().await.shell_integration_present() {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }
            let state = if handle.screen.lock().await.shell_integration_present() {
                IntegrationState::Ready
            } else {
                IntegrationState::Unavailable
            };
            *handle.integration.lock().unwrap() = state;
            let _ = self.center.shell_tx.send(ShellIntegrationEvent {
                session_id: sid.clone(),
                state,
            });
        }

        // record_session 失败（vault Err）：v1 直调路径同样不留半会话（R23 前置清单
        // 「v1 create_session 幽灵面」闭环——与 attempt 路径 N2 清扫同语义）。
        // 十七轮：快速主机不在 hosts 表（sessions.host_id FK 会拒）——记 NULL。
        let recorded = {
            #[cfg(test)]
            if self.test_hooks.lock().unwrap().force_record_fail {
                let _ = self.close_session(ctx, sid.clone()).await;
                return Err(Error::Io("test-injected record failure".into()));
            }
            let quick = self
                .center
                .quick_hosts
                .lock()
                .unwrap()
                .contains_key(&host.id);
            self.center.vault.record_session(
                &sid,
                if quick { None } else { Some(host.id.as_str()) },
                &kind,
            )
        };
        if let Err(e) = recorded {
            let _ = self.close_session(ctx, sid.clone()).await;
            return Err(e);
        }
        // C8：成功建连打点（host_metadata.last_connected_at；最近连接由 sessions
        // 表派生，此处只供元数据展示）
        let _ = self.center.vault.touch_host_connection(&host.id);
        // ProxyJump：经跳板建连的会话在审计里记跳板链（主机 id，不落地址/凭据）
        let mut created = serde_json::json!({"host": host.id, "kind": kind, "owner": match owner { ControlOwner::Agent => "Agent", ControlOwner::Human => "Human" }});
        if !jump_ids.is_empty() {
            created["jump"] = serde_json::json!(jump_ids);
        }
        let _ = self
            .center
            .audit
            .append(ctx, "session_created", Some(&sid), None, created, None);
        Ok(sid)
    }

    /// ProxyJump：upsert 侧跳板引用守卫——目标存在、非自引用、非本机、链不成环、
    /// 链深≤3（建连时 resolve_jump_hops 再验一次，防并发编辑的双保险）。
    fn validate_jump_ref(&self, draft: &HostDraft, jid: &str) -> Result<()> {
        if jid == "local" {
            return Err(Error::JumpChainInvalid("「本机」不能作为跳板机".into()));
        }
        if draft.id.as_deref() == Some(jid) {
            return Err(Error::JumpChainInvalid("跳板不能是主机自身".into()));
        }
        let hosts = self.center.vault.list_hosts()?;
        let mut cur = jid.to_string();
        for _ in 0..3 {
            let h = hosts.iter().find(|x| x.id == cur).ok_or_else(|| {
                Error::JumpChainInvalid(format!("跳板主机不存在或已删除（{cur}）"))
            })?;
            if h.id == "local" {
                return Err(Error::JumpChainInvalid("「本机」不能作为跳板机".into()));
            }
            match &h.jump_host_id {
                None => return Ok(()),
                Some(nx) => {
                    if draft.id.as_deref() == Some(nx.as_str()) {
                        return Err(Error::JumpChainInvalid(format!(
                            "跳板链成环（{} → {}）",
                            h.name, draft.name
                        )));
                    }
                    cur = nx.clone();
                }
            }
        }
        Err(Error::JumpChainInvalid("跳板链超过 3 层上限".into()))
    }

    /// 十七轮：注册快速连接主机（校验 + 凭据即席解析 + 入内存注册表）。
    /// 失败不产生注册表残留；成功返回的 Host id 为 `quick-` 前缀，仅存在于内存。
    fn register_quick_host(&self, draft: HostDraft) -> Result<Host> {
        let address = draft.address.trim().to_string();
        let username = draft.username.trim().to_string();
        if address.is_empty() || username.is_empty() {
            return Err(Error::InvalidInput("地址与用户名都不能为空".into()));
        }
        if address.len() > 253
            || !address
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return Err(Error::InvalidInput(
                "地址格式不对——应为 IP 或域名（不带端口与协议）".into(),
            ));
        }
        let port = draft.port.unwrap_or(22);
        if port == 0 {
            return Err(Error::InvalidInput("端口必须是 1–65535 的数字".into()));
        }
        let (auth_type, identity_id, secret) = match &draft.auth {
            AuthDraft::Password { password } => {
                if password.is_empty() {
                    return Err(Error::InvalidInput("请输入密码".into()));
                }
                (AuthType::Password, None, Zeroizing::new(password.clone()))
            }
            AuthDraft::Key { identity_id } => {
                // 引用凭据库已有密钥：明文即席解出到内存（未知/已删 identity 注册即败）
                let pem = self.center.vault.identity_secret(identity_id)?;
                (AuthType::Key, Some(identity_id.clone()), pem)
            }
            AuthDraft::Agent => (AuthType::Agent, None, Zeroizing::new(String::new())),
            AuthDraft::None => {
                return Err(Error::InvalidInput(
                    "快速连接需要显式认证方式（密码/密钥/Agent）".into(),
                ));
            }
        };
        let name = {
            let n = draft.name.trim();
            if n.is_empty() {
                // 默认名与标签显示同口径：user@host（非 22 端口带 :port）
                if port == 22 {
                    format!("{username}@{address}")
                } else {
                    format!("{username}@{address}:{port}")
                }
            } else {
                n.to_string()
            }
        };
        let host = Host {
            id: format!("quick-{}", uuid::Uuid::new_v4()),
            name,
            address,
            port,
            username,
            auth_type,
            identity_id,
            tags: vec![],
            fingerprint: None,
            shell_integration: draft.shell_integration.or(Some(true)),
            charset: draft.charset,
            jump_host_id: draft.jump_host_id.clone(),
            startup_command: draft.startup_command.clone(),
        };
        self.center.quick_hosts.lock().unwrap().insert(
            host.id.clone(),
            QuickHost {
                host: host.clone(),
                secret,
                fingerprint: StdMutex::new(None),
            },
        );
        Ok(host)
    }

    /// C1：发起建连 attempt（立即返回，连接后台推进；相位经 connection-event）。
    async fn begin_connection_on(
        &self,
        ctx: &Actor,
        host_id: HostId,
        opts: BeginConnectionOpts,
    ) -> Result<AttemptInfo> {
        // 主机存在性前置校验（无效主机不产生 attempt；kind 与 v1 create_session 同口径）。
        // 十七轮：内存态快速连接主机（quick- 前缀）同样可发起。
        let known = host_id == "local"
            || self
                .center
                .vault
                .list_hosts()?
                .iter()
                .any(|h| h.id == host_id)
            || self
                .center
                .quick_hosts
                .lock()
                .unwrap()
                .contains_key(&host_id);
        if !known {
            return Err(Error::SessionNotFound);
        }
        let domain = actor_domain(ctx);
        let key = (host_id.clone(), domain.clone());
        // 合并查询与登记同临界区（M3：并发 begin 幂等；term 原子位免 Std 锁跨 await）。
        // 命中后 snapshot 需 await，锁先落——命中条目此刻活跃（term 判定），快照相位即真相。
        let path: (bool, Arc<AttemptEntry>) = {
            // (merged?, entry)
            let mut mi = self.merge_index.lock().unwrap();
            let mut at = self.attempts.lock().unwrap();
            let merged = if !opts.new_session {
                mi.get(&key)
                    .and_then(|aid| at.get(aid))
                    .filter(|e| !e.term.load(AtomicOrdering::Acquire))
                    .cloned()
            } else {
                None
            };
            match merged {
                Some(e) => (true, e),
                None => {
                    let attempt_id = format!("at-{}", uuid::Uuid::new_v4());
                    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
                    let entry = Arc::new(AttemptEntry {
                        info: AttemptInfo {
                            attempt_id: attempt_id.clone(),
                            host_id: host_id.clone(),
                            actor: domain.clone(),
                            phase: AttemptPhase::Connecting,
                            session_id: None,
                            created_at: chrono::Utc::now(),
                            error: None,
                        },
                        st: tokio::sync::Mutex::new(AttemptState {
                            phase: AttemptPhase::Connecting,
                            session_id: None,
                            pending_sid: None,
                            error: None,
                            submitted: false,
                            delivered: false,
                            cancel_requested: false,
                        }),
                        cancel_tx,
                        cancel_rx,
                        term: AtomicBool::new(false),
                        local_shell: opts.local_shell.clone(),
                    });
                    at.insert(attempt_id.clone(), entry.clone());
                    Self::gc_attempts(&mut at, ATTEMPTS_CAP);
                    mi.insert(key.clone(), attempt_id);
                    (false, entry)
                }
            }
        };
        if path.0 {
            // merged：命中活跃 attempt——快照返回，不重复 spawn
            let e = &path.1;
            let st = e.st.lock().await;
            return Ok(e.snapshot(&st));
        }
        let entry = path.1.clone();
        // created：spawn 尝试任务（merged 不 spawn——任务已在跑）
        let snap = entry.info.clone();
        let weak = self.self_weak.lock().unwrap().clone();
        let this = weak
            .and_then(|w| w.upgrade())
            .ok_or_else(|| Error::Storage("SessionManager 未装配 Arc".into()))?;
        let ctx2 = ctx.clone();
        tokio::spawn(async move {
            this.run_attempt(entry, ctx2).await;
        });
        Ok(snap)
    }

    /// 取消落点结算：inner 被 drop 时若已过 sessions.insert 点（pending_sid 在案），
    /// 关闭幽灵会话再结算 Cancelled（H2——否则 handle/channel/pump 全泄漏，内存表出
    /// Connected 幽灵，违背契约序列 1「无 session 遗留」）。关闭失败 → CancelCloseFailed
    /// （会话保留=恢复入口）。返回 true=终态已在此结算（调用方跳过常规结算）。
    async fn settle_cancel_with_ghost(
        self: &Arc<Self>,
        entry: &Arc<AttemptEntry>,
        ctx: &Actor,
        attempt_id: &str,
    ) -> bool {
        let ghost = entry.st.lock().await.pending_sid.take();
        let Some(gsid) = ghost else {
            return false;
        };
        match self.close_session(ctx, gsid.clone()).await {
            Ok(()) => {
                let _ = self.center.audit.append(
                    ctx,
                    "connection_cancelled_closed",
                    None,
                    None,
                    serde_json::json!({"attempt_id": attempt_id, "session_id": gsid}),
                    None,
                );
            }
            Err(e) => {
                let payload = e.payload();
                let mut st = entry.st.lock().await;
                st.session_id = Some(gsid.clone());
                st.error = Some(payload.clone());
                entry.settle(&mut st, AttemptPhase::CancelCloseFailed);
                drop(st);
                let _ = self.center.audit.append(
                    ctx, "connection_cancel_close_failed", None, None,
                    serde_json::json!({"attempt_id": attempt_id, "session_id": gsid, "error": e.to_string()}), None);
                emit_conn(
                    &self.center,
                    attempt_id,
                    AttemptPhase::CancelCloseFailed,
                    Some(&gsid),
                    Some(&payload),
                );
                return true;
            }
        }
        false
    }

    /// 合并索引按键比较移除（M3：终态清理不得误删指向其他 attempt 的条目——
    /// 并发下 merge_index 可能已被更新的 attempt 覆盖）。
    fn merge_remove(&self, host_id: &HostId, domain: &str, attempt_id: &str) {
        let mut mi = self.merge_index.lock().unwrap();
        if mi
            .get(&(host_id.clone(), domain.to_string()))
            .map(String::as_str)
            == Some(attempt_id)
        {
            mi.remove(&(host_id.clone(), domain.to_string()));
        }
    }

    /// C1 取消受理与竞态结算（DC1.2/DC1.5；调用方必须持 Arc<Self>——见 begin_connection_on）。
    async fn cancel_connection_on(
        self: &Arc<Self>,
        ctx: &Actor,
        attempt_id: AttemptId,
    ) -> Result<CancelOutcome> {
        let entry = self
            .attempts
            .lock()
            .unwrap()
            .get(&attempt_id)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        // 跨 Actor 身份域：NotFound 不泄露存在性 + 审计留痕（契约序列 5）
        if entry.info.actor != actor_domain(ctx) {
            let _ = self.center.audit.append(
                ctx,
                "cross_actor_cancel_denied",
                None,
                None,
                serde_json::json!({"attempt_id": attempt_id, "caller_actor": actor_domain(ctx)}),
                None,
            );
            return Ok(CancelOutcome::NotFound);
        }
        let mut st = entry.st.lock().await;
        if st.terminal() || st.delivered {
            // 已投递（Ready 后迟到取消，无副作用）或已终态（含 CancelCloseFailed 后重复取消）
            return Ok(CancelOutcome::NotFound);
        }
        if st.cancel_requested {
            // 并发取消：首个受理者拥有结算权（M4——二次 close 会把「已关闭」误报成
            // CancelCloseFailed 的「会话保留」）；后续取消按 NotFound 处理，终态以事件为准
            return Ok(CancelOutcome::NotFound);
        }
        if st.submitted {
            // 已提交未投递窗口：核心立即关闭该刚创建且从未投递的会话（DC1.2）
            let sid = st.session_id.clone().ok_or(Error::SessionNotFound)?;
            st.cancel_requested = true;
            drop(st);
            entry.cancel_notify();
            #[cfg(test)]
            let close_result = if self.test_hooks.lock().unwrap().force_close_fail {
                Err(Error::Io("test-injected close failure".into()))
            } else {
                self.close_session(ctx, sid.clone()).await
            };
            #[cfg(not(test))]
            let close_result = self.close_session(ctx, sid.clone()).await;
            match close_result {
                Ok(()) => {
                    let mut st = entry.st.lock().await;
                    st.session_id = None;
                    st.error = None;
                    entry.settle(&mut st, AttemptPhase::Cancelled);
                    drop(st);
                    let _ = self.center.audit.append(
                        ctx,
                        "connection_cancelled_closed",
                        None,
                        None,
                        serde_json::json!({"attempt_id": attempt_id, "session_id": sid}),
                        None,
                    );
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Cancelled,
                        None,
                        None,
                    );
                    Ok(CancelOutcome::AlreadyReady { session_id: sid })
                }
                Err(e) => {
                    let payload = e.payload();
                    let mut st = entry.st.lock().await;
                    st.error = Some(payload.clone());
                    entry.settle(&mut st, AttemptPhase::CancelCloseFailed);
                    drop(st);
                    let _ = self.center.audit.append(
                        ctx, "connection_cancel_close_failed", None, None,
                        serde_json::json!({"attempt_id": attempt_id, "session_id": sid, "error": e.to_string()}), None);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::CancelCloseFailed,
                        Some(&sid),
                        Some(&payload),
                    );
                    Ok(CancelOutcome::CancelCloseFailed { session_id: sid })
                }
            }
        } else {
            // 提交前受理：置标志 + 作废门/审批卡（终态由 attempt 任务结算）
            st.cancel_requested = true;
            drop(st);
            entry.cancel_notify();
            // 作废该 attempt 的 TOFU/2FA 待决卡：移除待决表（UI 查询面不再返回死卡，
            // M1——hk_pending 不清会残留幽灵卡，decide 得 InvalidInput）+ 以拒绝结算门
            // （gate 收到 false/发送端丢弃走取消臂，attempt 终态由任务统一结算）
            let hk_ids: Vec<String> = {
                self.center
                    .hk_pending
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|p| p.attempt_id.as_deref() == Some(&attempt_id))
                    .map(|p| p.id.clone())
                    .collect()
            };
            for id in hk_ids {
                self.center.hk_pending.lock().unwrap().remove(&id);
                if let Some(tx) = self.center.hk_decisions.lock().unwrap().remove(&id) {
                    let _ = tx.send(false);
                }
            }
            let ap_ids: Vec<String> = {
                self.center
                    .ap_pending
                    .lock()
                    .unwrap()
                    .values()
                    .filter(|(p, _)| p.attempt_id.as_deref() == Some(&attempt_id))
                    .map(|(p, _)| p.id.clone())
                    .collect()
            };
            for id in ap_ids {
                if let Some((_, tx)) = self.center.ap_pending.lock().unwrap().remove(&id) {
                    let _ = tx.send(String::new());
                }
            }
            // 作废该 attempt 的建连审批卡（复用 T44 voided 留痕先例）
            let appr_ids: Vec<ApprovalId> = {
                self.center
                    .items
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(_, it)| {
                        it.attempt_id.as_deref() == Some(&attempt_id)
                            && it.status == ApprovalStatus::Pending
                    })
                    .map(|(id, _)| id.clone())
                    .collect()
            };
            for id in appr_ids {
                // 注意：快照先落 let——if let 守卫的 MutexGuard 临时活到块尾（2021 edition），
                // 块内再锁同锁会自死锁
                let snap = self.center.items.lock().unwrap().get(&id).cloned();
                if let Some(mut it) = snap {
                    it.status = ApprovalStatus::Voided;
                    let _ = self.center.vault.save_approval(&it);
                    // 内存表同步写回（mark_status 同口径）——只改快照不写回会让
                    // UI 列表与后续过滤器读到过期 Pending
                    if let Some(slot) = self.center.items.lock().unwrap().get_mut(&id) {
                        slot.status = ApprovalStatus::Voided;
                    }
                    let _ = self.center.audit.append(
                        ctx,
                        "approval_voided",
                        None,
                        Some(&it.command),
                        serde_json::json!({"reason": "connection_cancelled", "agent": it.agent_id}),
                        Some(&id),
                    );
                    let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
                }
                if let Some(tx) = self.center.decisions.lock().unwrap().remove(&id) {
                    let _ = tx.send(DecisionMsg::Voided);
                }
            }
            Ok(CancelOutcome::Cancelled)
        }
    }

    /// C1 attempt 任务体：跑建连、结算提交点竞态窗口与终态（契约序列 1-6）。
    async fn run_attempt(self: Arc<Self>, entry: Arc<AttemptEntry>, ctx: Actor) {
        let attempt_id = entry.info.attempt_id.clone();
        let host_id = entry.info.host_id.clone();
        let domain = entry.info.actor.clone();
        let req = CreateSessionReq {
            host_id: host_id.clone(),
        };
        // 取消兜底：非门 await 阶段（TCP/认证中）受理的取消经 select 即时结算——
        // drop inner 前门卡已由受理路径作废（hk/ap/审批结算），无表残留
        let r = tokio::select! {
            r = self.create_session_inner(&ctx, req, Some(&entry)) => r,
            _ = wait_cancelled(entry.cancel_rx.clone()) => Err(Error::Cancelled),
        };
        let mut st = entry.st.lock().await;
        if st.terminal() {
            // 取消受理路径已在窗口内结算终态（cancel_connection_on 持锁先到）
            drop(st);
            self.merge_remove(&host_id, &domain, &attempt_id);
            return;
        }
        match r {
            Ok(sid) => {
                // 提交点：create_session_inner 返回 Ok 即「已提交」——会话行已存在，
                // 状态从此刻携带 session_id（窗口取消依赖它定位待关闭会话）。
                st.pending_sid = None; // 提交点后幽灵清扫让位于 session_id 口径
                st.session_id = Some(sid.clone());
                st.submitted = true;
                if st.cancel_requested {
                    // 已提交未投递窗口：核心立即关闭刚创建且从未投递的会话
                    drop(st);
                    if let Err(e) = self.close_session(&ctx, sid.clone()).await {
                        // 关闭失败：CancelCloseFailed（会话保留=恢复入口），终态事件为准
                        let payload = e.payload();
                        let mut st = entry.st.lock().await;
                        st.session_id = Some(sid.clone());
                        st.error = Some(payload.clone());
                        entry.settle(&mut st, AttemptPhase::CancelCloseFailed);
                        drop(st);
                        let _ = self.center.audit.append(
                            &ctx, "connection_cancel_close_failed", None, None,
                            serde_json::json!({"attempt_id": attempt_id, "session_id": sid, "error": e.to_string()}), None);
                        emit_conn(
                            &self.center,
                            &attempt_id,
                            AttemptPhase::CancelCloseFailed,
                            Some(&sid),
                            Some(&payload),
                        );
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    let mut st = entry.st.lock().await;
                    st.session_id = None;
                    entry.settle(&mut st, AttemptPhase::Cancelled);
                    drop(st);
                    let _ = self.center.audit.append(
                        &ctx,
                        "connection_cancelled_closed",
                        None,
                        None,
                        serde_json::json!({"attempt_id": attempt_id, "session_id": sid}),
                        None,
                    );
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Cancelled,
                        None,
                        None,
                    );
                } else {
                    drop(st);
                    // 测试钩子：停在「已提交未投递」窗口，供 cancel_connection 驱动
                    // AlreadyReady/CancelCloseFailed 竞态（契约序列 2/3）
                    #[cfg(test)]
                    {
                        let (arrived, pause) = {
                            let h = self.test_hooks.lock().unwrap();
                            (h.arrived_after_submit.clone(), h.pause_after_submit.clone())
                        };
                        if let (Some(a), Some(p)) = (arrived, pause) {
                            a.notify_one();
                            p.notified().await;
                        }
                    }
                    let mut st = entry.st.lock().await;
                    if st.terminal() || st.cancel_requested {
                        // H1：取消已受理（窗口 close 进行中或已结算）——投递权让渡，
                        // 此处发出 Ready 会把已投递会话再被取消路径关闭、终态遭改写
                        drop(st);
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    // 投递点：Ready 事件广播即「已投递」；此后取消一律 NotFound
                    st.delivered = true;
                    st.session_id = Some(sid.clone());
                    entry.settle(&mut st, AttemptPhase::Ready);
                    drop(st);
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Ready,
                        Some(&sid),
                        None,
                    );
                }
            }
            Err(e) => {
                let cancelled = st.cancel_requested || matches!(e, Error::Cancelled);
                drop(st);
                if cancelled {
                    // H2：inner 被 drop 时若已过 insert 点，先关幽灵会话（可能改判 CCF）
                    if self
                        .settle_cancel_with_ghost(&entry, &ctx, &attempt_id)
                        .await
                    {
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    let mut st = entry.st.lock().await;
                    if st.terminal() {
                        drop(st);
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    st.session_id = None;
                    st.error = None;
                    entry.settle(&mut st, AttemptPhase::Cancelled);
                    drop(st);
                    let _ = self.center.audit.append(
                        &ctx,
                        "connection_cancelled",
                        None,
                        None,
                        serde_json::json!({"attempt_id": attempt_id}),
                        None,
                    );
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Cancelled,
                        None,
                        None,
                    );
                } else {
                    // N2：inner 失败（write/record_session Err）时若已过 insert 点，
                    // 半会话同样不留（attempt 路径；v1 直调同面缺陷另行登记）
                    let half = entry.st.lock().await.pending_sid.take();
                    if let Some(hsid) = half {
                        let _ = self.close_session(&ctx, hsid).await;
                    }
                    let payload = e.payload();
                    let mut st = entry.st.lock().await;
                    if st.terminal() {
                        drop(st);
                        self.merge_remove(&host_id, &domain, &attempt_id);
                        return;
                    }
                    st.session_id = None;
                    st.error = Some(payload.clone());
                    entry.settle(&mut st, AttemptPhase::Failed);
                    drop(st);
                    let _ = self.center.audit.append(
                        &ctx,
                        "connection_failed",
                        None,
                        None,
                        serde_json::json!({"attempt_id": attempt_id, "error": payload.kind}),
                        None,
                    );
                    emit_conn(
                        &self.center,
                        &attempt_id,
                        AttemptPhase::Failed,
                        None,
                        Some(&payload),
                    );
                }
            }
        }
        self.merge_remove(&host_id, &domain, &attempt_id);
    }

    /// 转发的人类可读描述（审批卡命令串与审计载荷同源；free fn 供 trait impl 与未来调用方共用）
    pub fn forward_desc(spec: &ForwardSpec) -> String {
        match spec {
            ForwardSpec::Local {
                listen_addr,
                listen_port,
                target_host,
                target_port,
            } => format!("端口转发 -L {listen_addr}:{listen_port} → {target_host}:{target_port}"),
            ForwardSpec::Remote {
                listen_addr,
                listen_port,
                target_host,
                target_port,
            } => format!(
                "端口转发 -R 远端 {listen_addr}:{listen_port} → 本地 {target_host}:{target_port}"
            ),
            ForwardSpec::Dynamic {
                listen_addr,
                listen_port,
            } => format!("端口转发 -D SOCKS5 {listen_addr}:{listen_port}"),
        }
    }

    /// 非 exec 类审批卡一律拒绝「编辑后批准」（T44 复审②扩展）：这类卡的参数
    /// 无法从人类编辑后的文本回解，静默按原文执行会让审计「记 edited、实执行
    /// 原文」失真——统一拦截并明确报错（调用方不执行任何动作）。exec 卡除外
    /// （handle.rs 尊重 edited）。
    pub fn reject_edited_approval(
        edited: &Option<String>,
        original: &str,
        what: &str,
    ) -> Result<()> {
        if let Some(e) = edited {
            if e != original {
                return Err(Error::InvalidInput(format!(
                    "{what}不支持编辑后批准——请直接批准或拒绝（参数无法从编辑文本回解）"
                )));
            }
        }
        Ok(())
    }

    /// MCP 端点描述：装配层 bind 后写入实际地址（T43）；未装配时为占位提示。
    pub fn mcp_endpoint(&self) -> String {
        self.mcp_endpoint.lock().unwrap().clone()
    }

    /// 装配层写口（GUI 进程内嵌端点 / serve CLI 在 bind 成功后调用）。
    pub fn set_mcp_endpoint(&self, url: impl Into<String>) {
        *self.mcp_endpoint.lock().unwrap() = url.into();
    }

    /// 无头入口登记（KI-071）：进程内没有能裁决主机指纹确认的人类时置 false。
    /// GUI 与测试保持默认 true（TOFU 门正常挂 pending 等人类读指纹）；CLI 的
    /// `serve/agent` 在 open 后显式关闭，指纹门改为立刻失败而不是空等审批超时。
    pub fn set_human_observer(&self, present: bool) {
        self.center
            .human_observer
            .store(present, AtomicOrdering::SeqCst);
    }

    /// 创建本地会话用的隐式主机记录。
    fn ensure_local_host(&self) -> Result<Host> {
        // Windows GUI 启动没有 USER（那是 MSYS 约定），系统变量是 USERNAME
        let real_user = || {
            std::env::var("USER")
                .or_else(|_| std::env::var("USERNAME"))
                .unwrap_or_else(|_| "user".into())
        };
        if let Some(h) = self
            .center
            .vault
            .list_hosts()?
            .into_iter()
            .find(|h| h.id == "local")
        {
            // 旧库可能在 USER 未设的环境落了占位名「user」——有真名就自愈一次
            if h.username == "user" {
                let real = real_user();
                if real != "user" {
                    let _ = self.center.vault.upsert_host(&HostDraft {
                        id: Some("local".into()),
                        name: "本机".into(),
                        address: "local".into(),
                        port: Some(0),
                        username: real,
                        auth: AuthDraft::None,
                        tags: vec![],
                        charset: Charset::Utf8,
                        shell_integration: None,
                        jump_host_id: None,
                        startup_command: None,
                    });
                    return self.ensure_local_host();
                }
            }
            return Ok(h);
        }
        let draft = HostDraft {
            id: Some("local".into()),
            name: "本机".into(),
            address: "local".into(),
            port: Some(0),
            username: real_user(),
            auth: AuthDraft::None,
            tags: vec![],
            charset: Charset::Utf8,
            shell_integration: None,
            jump_host_id: None,
            startup_command: None,
        };
        self.center.vault.upsert_host(&draft)?;
        Ok(Host {
            id: "local".into(),
            name: "本机".into(),
            address: "local".into(),
            port: 0,
            username: draft.username,
            auth_type: AuthType::Key,
            identity_id: None,
            tags: vec![],
            fingerprint: None,
            shell_integration: None,
            charset: Charset::Utf8,
            jump_host_id: None,
            startup_command: None,
        })
    }

    async fn wait_create_session_approval(
        &self,
        actor: &Actor,
        client: &AgentClientId,
        host: &Host,
        attempt: Option<&Arc<AttemptEntry>>,
    ) -> Result<()> {
        let eval = tinyssh_approval::Evaluation {
            verdict: tinyssh_approval::SegmentVerdict::NeedsApproval,
            segments: vec![SegmentReport {
                segment: format!("create_session {}", host.name),
                verdict: "pending: 远程会话默认必审".into(),
            }],
        };
        let item = ApprovalItem {
            id: format!("a-{}", uuid::Uuid::new_v4()),
            session_id: String::new(),
            agent_id: client.clone(),
            command: format!("create_session host={}", host.name),
            edited_command: None,
            target_summary: "建立远程会话".into(),
            segment_report: eval.segments.clone(),
            session_busy: false,
            editable: false, // 建会话参数无法从编辑文本回解（T44 复核中-2 同款口径）
            created_at: chrono::Utc::now(),
            status: ApprovalStatus::Pending,
            attempt_id: attempt.map(|a| a.info.attempt_id.clone()),
            // R42（§6.7）：建会话审批尚无会话，也就无从取得委托目标 → 明确缺失。
            purpose: None,
        };
        let (tx, rx) = oneshot::channel();
        self.center
            .decisions
            .lock()
            .unwrap()
            .insert(item.id.clone(), tx);
        self.center
            .items
            .lock()
            .unwrap()
            .insert(item.id.clone(), item.clone());
        let _ = self.center.vault.save_approval(&item);
        let _ = self
            .center
            .approvals_tx
            .send(ApprovalEvent::New(item.clone()));
        let _ = self.center.audit.append(
            actor,
            "approval_requested",
            None,
            Some(&item.command),
            serde_json::json!({}),
            Some(&item.id),
        );

        match tokio::time::timeout(DEFAULT_APPROVAL_TIMEOUT, rx).await {
            Ok(Ok(DecisionMsg::Decide(Decision::Approve))) => {
                // C9（R43）：批准后、执行前复核 admission——停用期间已批准未执行的
                // 建会话请求作废（不因旧审批决定继续执行）。
                if let Err(e) = self.center.admit_agent(client) {
                    if let Some(it) = self.center.items.lock().unwrap().get_mut(&item.id) {
                        it.status = ApprovalStatus::Voided;
                    }
                    let snap = self.center.items.lock().unwrap().get(&item.id).cloned();
                    if let Some(it) = snap {
                        let _ = self.center.vault.save_approval(&it);
                        let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
                    }
                    return Err(e);
                }
                if let Some(it) = self.center.items.lock().unwrap().get_mut(&item.id) {
                    it.status = ApprovalStatus::Approved;
                }
                Ok(())
            }
            Ok(Ok(DecisionMsg::Decide(Decision::ApproveEdited(_)))) => {
                // 主机参数无法从编辑文本回解（复审②）：拒绝执行。顺带补置卡状态
                // ——原实现漏置，ApproveEdited 后卡在 UI 恒 Pending。
                if let Some(it) = self.center.items.lock().unwrap().get_mut(&item.id) {
                    it.status = ApprovalStatus::ApprovedEdited;
                }
                Err(Error::InvalidInput(
                    "create_session 审批不支持编辑后批准——请直接批准或拒绝（主机参数无法从编辑文本回解）".into(),
                ))
            }
            Ok(Ok(DecisionMsg::Decide(Decision::Deny))) => {
                if let Some(it) = self.center.items.lock().unwrap().get_mut(&item.id) {
                    it.status = ApprovalStatus::Denied;
                }
                let snap = self.center.items.lock().unwrap().get(&item.id).cloned();
                if let Some(it) = snap {
                    let _ = self.center.vault.save_approval(&it);
                    let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
                }
                Err(Error::ApprovalDenied {
                    reason: DeniedReason::Denied,
                })
            }
            Ok(Ok(DecisionMsg::Voided)) | Ok(Err(_)) => Err(Error::ApprovalDenied {
                reason: DeniedReason::Denied,
            }),
            Err(_) => {
                if let Some(it) = self.center.items.lock().unwrap().get_mut(&item.id) {
                    it.status = ApprovalStatus::Timeout;
                }
                let snap = self.center.items.lock().unwrap().get(&item.id).cloned();
                if let Some(it) = snap {
                    let _ = self.center.vault.save_approval(&it);
                    let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
                }
                Err(Error::ApprovalDenied {
                    reason: DeniedReason::ApprovalTimeout,
                })
            }
        }
    }
}

// ---------------------------------------------------------------------------
// C1 建连尝试（R19）：attempt 状态机
// 状态转移仅核心可写；终态（Ready/Failed/Cancelled/CancelCloseFailed）后不再变化。
// 「已提交」= create_session_inner 返回 Ok；「已投递」= Ready 事件已广播（DC1.2
// 交付线性化点：取消与建连的竞态只在已提交未投递窗口内产生自动关闭）。
// ---------------------------------------------------------------------------

/// attempt 可变状态机（单把 tokio 锁内互斥；窗口/清扫的 close 一律先落锁再 await，
/// 锁上不做任何跨 await 操作——结算点重入只经重新 lock）。
#[derive(Debug)]
struct AttemptState {
    phase: AttemptPhase,
    session_id: Option<SessionId>,
    error: Option<ErrorPayload>,
    /// create_session_inner 已返回 Ok（会话已建立、已落库）。
    submitted: bool,
    /// inner 已过 sessions.insert 点但尚未返回（取消 drop inner 时的幽灵清扫依据，H2）。
    pending_sid: Option<SessionId>,
    /// Ready 事件已广播（投递点）。
    delivered: bool,
    /// cancel_connection 已受理（提交前受理路径）。
    cancel_requested: bool,
}

impl AttemptState {
    fn terminal(&self) -> bool {
        self.phase.is_terminal()
    }
}

#[derive(Debug)]
struct AttemptEntry {
    info: AttemptInfo,
    st: tokio::sync::Mutex<AttemptState>,
    /// 取消信号（watch 有记忆：门挂起前发生的取消在挂起后仍可观察到）。
    cancel_tx: tokio::sync::watch::Sender<bool>,
    cancel_rx: tokio::sync::watch::Receiver<bool>,
    /// 终态原子镜像（settle 置位，Release/Acquire 配对）：合并查询在 Std 锁临界区内
    /// 判活不跨 await（M3——tokio Mutex 的 phase 不可在 Std 锁内读）。
    term: AtomicBool,
    /// 本地会话指定 shell（本地终端一等公民轮）：从 opts 带到 create_session_inner。
    /// 合并命中时沿用首个 attempt 的选择（幂等合并语义自然延伸）。
    local_shell: Option<String>,
}

impl AttemptEntry {
    fn cancel_notify(&self) {
        let _ = self.cancel_tx.send(true);
    }
    /// 终态结算唯一入口：phase 与 term 原子镜像同锁内写（M3 查询侧判活依据）。
    fn settle(&self, st: &mut AttemptState, phase: AttemptPhase) {
        st.phase = phase;
        self.term
            .store(phase.is_terminal(), AtomicOrdering::Release);
    }
    fn snapshot(&self, st: &AttemptState) -> AttemptInfo {
        AttemptInfo {
            attempt_id: self.info.attempt_id.clone(),
            host_id: self.info.host_id.clone(),
            actor: self.info.actor.clone(),
            phase: st.phase,
            session_id: st.session_id.clone(),
            created_at: self.info.created_at,
            error: st.error.clone(),
        }
    }
}

/// C1 契约测试钩子：暂停/到达信号与强制关闭失败（驱动竞态序列 2/3）。
#[derive(Default)]
struct AttemptTestHooks {
    /// run_attempt 到达「已提交未投递」暂停点后 notify_one。
    arrived_after_submit: Option<Arc<tokio::sync::Notify>>,
    /// run_attempt 在暂停点 await（测试调 cancel 后 notify 放行）。
    pause_after_submit: Option<Arc<tokio::sync::Notify>>,
    /// 窗口关闭强制失败（驱动 CancelCloseFailed 路径）。
    force_close_fail: bool,
    /// v1 幽灵面回归网（R23）：强制 record_session 失败，驱动半会话清扫。
    force_record_fail: bool,
}

/// C1 合并与取消权限的身份域（DC1.5）：Human 单域；Agent 按 client_id。
fn actor_domain(ctx: &Actor) -> String {
    match ctx {
        Actor::Human => "human".to_string(),
        Actor::Agent { client_id } => format!("agent:{}", client_id),
    }
}

fn emit_conn(
    center: &ApprovalCenter,
    attempt_id: &str,
    phase: AttemptPhase,
    session_id: Option<&str>,
    error: Option<&ErrorPayload>,
) {
    let _ = center.conn_tx.send(ConnectionEvent {
        attempt_id: attempt_id.to_string(),
        phase,
        session_id: session_id.map(|s| s.to_string()),
        error: error.cloned(),
    });
}

/// ProxyJump（FR-9）：把 host.jump_host_id 链展平成逐跳连接参数。规则：跳板必须
/// 是既有 vault 主机（复用其凭据/TOFU/编辑/审计，无内联凭据）；深度≤3；禁自引用/
/// 环/指向「本机」/引用缺失。返回（逐跳参数，跳板主机 id 列表——后者供审计）。
/// upsert 侧 validate_jump_ref 已把关一遍，这里建连时再验（并发编辑的双保险）。
fn resolve_jump_hops(
    center: &Arc<ApprovalCenter>,
    ctx: &Actor,
    attempt: Option<&Arc<AttemptEntry>>,
    host: &Host,
) -> Result<(Vec<transport_ssh::JumpHop>, Vec<String>)> {
    let mut hops = Vec::new();
    let mut ids = Vec::new();
    let mut visited: Vec<String> = vec![host.id.clone()];
    let mut next = host.jump_host_id.clone();
    while let Some(jid) = next {
        if hops.len() >= 3 {
            return Err(Error::JumpChainInvalid("跳板链超过 3 层上限".into()));
        }
        if visited.iter().any(|v| v == &jid) {
            return Err(Error::JumpChainInvalid(format!("跳板链成环（{jid}）")));
        }
        let h = center
            .vault
            .list_hosts()?
            .into_iter()
            .find(|x| x.id == jid)
            .ok_or_else(|| Error::JumpChainInvalid(format!("跳板主机不存在或已删除（{jid}）")))?;
        if h.id == "local" {
            return Err(Error::JumpChainInvalid("「本机」不能作为跳板机".into()));
        }
        visited.push(h.id.clone());
        let (auth_type, secret) = center.vault.host_secret(&h)?;
        let hop_no = hops.len() + 1;
        let (kc, kbc) = hop_gates(center, ctx, attempt, &h, hop_no);
        hops.push(transport_ssh::JumpHop {
            address: h.address.clone(),
            port: h.port,
            username: h.username.clone(),
            auth_type,
            secret: secret.to_string(),
            host_key_check: Some(kc),
            kb_prompt_check: Some(kbc),
            label: format!("第{}跳({})", hop_no, h.name),
        });
        ids.push(h.id.clone());
        next = h.jump_host_id.clone();
    }
    Ok((hops, ids))
}

/// ProxyJump：单跳的门对（TOFU + 2FA）。归属信息由 hop Host 带入（卡面显示
/// 跳板自身名称/地址），jump_note 额外标注「第N跳」让用户知道这不是目标主机在问。
fn hop_gates(
    center: &Arc<ApprovalCenter>,
    ctx: &Actor,
    attempt: Option<&Arc<AttemptEntry>>,
    hop_host: &Host,
    hop_no: usize,
) -> (transport_ssh::HostKeyCheck, transport_ssh::KbPromptCheck) {
    let note = Some(format!("第{}跳", hop_no));
    let (c1, h1, x1, a1, n1) = (
        center.clone(),
        hop_host.clone(),
        ctx.clone(),
        attempt.cloned(),
        note.clone(),
    );
    let hk: transport_ssh::HostKeyCheck = Arc::new(move |fp| {
        let (center, host, ctx, attempt, note) =
            (c1.clone(), h1.clone(), x1.clone(), a1.clone(), n1.clone());
        let fp = fp.to_string(); // owned 后再装箱：future 不借入参（HRTB 约束）
        Box::pin(
            async move { host_key_gate(&center, &ctx, &host, &fp, attempt.as_ref(), note).await },
        )
    });
    let (c2, h2, x2, a2, n2) = (
        center.clone(),
        hop_host.clone(),
        ctx.clone(),
        attempt.cloned(),
        note,
    );
    let kb: transport_ssh::KbPromptCheck = Arc::new(move |prompt, echo| {
        let (center, host, ctx, attempt, note) =
            (c2.clone(), h2.clone(), x2.clone(), a2.clone(), n2.clone());
        let prompt = prompt.to_string(); // owned 后再装箱（HRTB 约束，同上）
        Box::pin(async move {
            auth_prompt_gate(&center, &ctx, &host, &prompt, echo, attempt.as_ref(), note).await
        })
    });
    (hk, kb)
}

/// TOFU 主机指纹门（路线图⑤）：vault 已信任且一致 → 静默放行；
/// 首连 → 确认弹窗；不一致 → 变更红色告警。人类放行后指纹入库。
/// 拒绝/超时返回 HostKeyRejected（经 russh 透传为 create_session 的错误）。
/// 取消等待臂：watch 有记忆，门挂起前受理的取消在挂起后仍被观察到（C1）。
async fn wait_cancelled(mut rx: tokio::sync::watch::Receiver<bool>) {
    while !*rx.borrow_and_update() {
        if rx.changed().await.is_err() {
            return;
        }
    }
}

async fn host_key_gate(
    center: &Arc<ApprovalCenter>,
    ctx: &Actor,
    host: &Host,
    fp: &str,
    attempt: Option<&Arc<AttemptEntry>>,
    jump_note: Option<String>,
) -> Result<bool> {
    // C1：门挂起前已受理取消 → 直接以取消结束（不新挂 pending 卡）
    if let Some(a) = attempt {
        if *a.cancel_rx.borrow() {
            return Err(Error::Cancelled);
        }
    }
    // 十七轮：快速连接主机的信任读内存注册表（vault 无行，直查会误报存储错误）
    let stored = match center.quick_hosts.lock().unwrap().get(&host.id) {
        Some(qh) => qh.fingerprint.lock().unwrap().clone(),
        None => center.vault.host_fingerprint(&host.id)?,
    };
    if stored.as_deref() == Some(fp) {
        return Ok(true);
    }
    // KI-071：无头进程（`tinyssh serve/agent`）没有任何消费者裁决指纹卡——
    // 挂 pending 只能等满 DEFAULT_APPROVAL_TIMEOUT 再报「确认超时」，把一次
    // 明确的「未信任」拖成 120s 卡顿。这里立刻失败并带上指纹，让用户在 GUI
    // 里核对信任（GUI 默认有人在看，行为不变）。
    if !center.human_observer.load(AtomicOrdering::SeqCst) {
        let issue_desc = if stored.is_some() {
            "已变更且无人可确认"
        } else {
            "尚未信任且无人可确认"
        };
        let _ = center.audit.append(
            ctx,
            "host_key_confirmation_unavailable",
            None,
            Some(&host.name),
            serde_json::json!({
                "issue": if stored.is_some() { "changed" } else { "first_seen" },
                "fingerprint": fp,
                "mode": "headless",
            }),
            None,
        );
        return Err(Error::HostKeyRejected(format!(
            "主机「{}」({}) 的主机指纹{issue_desc}（当前进程为无头模式）；\
             请先在 GUI 中连接并确认该主机，指纹：{fp}",
            host.name, host.address
        )));
    }
    let issue = if stored.is_some() {
        HostKeyIssue::Changed
    } else {
        HostKeyIssue::FirstSeen
    };
    let item = PendingHostKey {
        id: format!("hk-{}", uuid::Uuid::new_v4()),
        host_id: host.id.clone(),
        host_name: host.name.clone(),
        address: host.address.clone(),
        port: host.port,
        issue,
        fingerprint: fp.to_string(),
        previous_fingerprint: stored,
        created_at: chrono::Utc::now(),
        attempt_id: attempt.map(|a| a.info.attempt_id.clone()),
        jump_note,
    };
    let _ = center.audit.append(
        ctx,
        "host_key_confirm_requested",
        None,
        Some(&host.name),
        serde_json::json!({"id": item.id, "issue": format!("{issue:?}"), "fingerprint": fp}),
        None,
    );
    let (tx, rx) = oneshot::channel();
    center
        .hk_decisions
        .lock()
        .unwrap()
        .insert(item.id.clone(), tx);
    center
        .hk_pending
        .lock()
        .unwrap()
        .insert(item.id.clone(), item.clone());
    let _ = center.hk_tx.send(item.clone());
    if let Some(a) = attempt {
        let mut st = a.st.lock().await;
        if !st.terminal() {
            st.phase = AttemptPhase::TrustRequired;
            emit_conn(
                center,
                &a.info.attempt_id,
                AttemptPhase::TrustRequired,
                None,
                None,
            );
        }
    }
    let wait = tokio::time::timeout(DEFAULT_APPROVAL_TIMEOUT, rx);
    tokio::pin!(wait);
    let decided = tokio::select! {
        r = &mut wait => match r {
            Ok(Ok(true)) => Some(true),
            Ok(Ok(false)) => Some(false),
            Ok(Err(_)) => Some(false),
            Err(_) => None, // 超时
        },
        _ = async { match attempt { Some(a) => wait_cancelled(a.cancel_rx.clone()).await, None => std::future::pending().await } } => {
            // 取消受理：以「拒绝」结算决策通道（decide 路径自清 pending 表；
            // 任务侧按 cancel_requested 识别为取消而非失败）
            Some(false)
        }
    };
    match decided {
        Some(true) => {
            // 十七轮：快速连接的信任只进内存注册表（重启即忘，不落 vault）
            let quick_done = {
                let mut reg = center.quick_hosts.lock().unwrap();
                match reg.get_mut(&host.id) {
                    Some(qh) => {
                        *qh.fingerprint.lock().unwrap() = Some(fp.to_string());
                        true
                    }
                    None => false,
                }
            };
            if !quick_done {
                center.vault.set_host_fingerprint(&host.id, fp)?;
            }
            let _ = center.audit.append(
                ctx,
                "host_key_trusted",
                None,
                Some(&host.name),
                serde_json::json!({"fingerprint": fp, "transient": quick_done}),
                None,
            );
            if let Some(a) = attempt {
                let mut st = a.st.lock().await;
                if !st.terminal() {
                    st.phase = AttemptPhase::Authenticating;
                    emit_conn(
                        center,
                        &a.info.attempt_id,
                        AttemptPhase::Authenticating,
                        None,
                        None,
                    );
                }
            }
            Ok(true)
        }
        Some(false) => Err(Error::HostKeyRejected("用户拒绝连接".into())),
        None => {
            center.hk_pending.lock().unwrap().remove(&item.id);
            // decisions 的 oneshot 一并回收（审计 R13）：只删 pending 会让 sender
            // 滞留到进程结束（auth_prompt 门超时臂两表都删，此处原口径不一致）
            center.hk_decisions.lock().unwrap().remove(&item.id);
            if let Some(a) = attempt {
                let _ = center.audit.append(
                    ctx, "approval_voided", None, Some(&host.name),
                    serde_json::json!({"attempt_id": a.info.attempt_id, "reason": "gate_timeout", "gate": "host_key"}), None);
            }
            Err(Error::HostKeyRejected("确认超时".into()))
        }
    }
}

/// 2FA 人工应答门（路线图⑩）：keyboard-interactive 非密码类提示挂起等人类。
/// 应答串经 oneshot 送回 transport；取消/超时返回 None（transport 侧终止认证）。
async fn auth_prompt_gate(
    center: &Arc<ApprovalCenter>,
    ctx: &Actor,
    host: &Host,
    prompt: &str,
    echo: bool,
    attempt: Option<&Arc<AttemptEntry>>,
    jump_note: Option<String>,
) -> Result<Option<String>> {
    if let Some(a) = attempt {
        if *a.cancel_rx.borrow() {
            return Err(Error::Cancelled);
        }
    }
    let item = PendingAuthPrompt {
        id: format!("ap-{}", uuid::Uuid::new_v4()),
        host_id: host.id.clone(),
        host_name: host.name.clone(),
        name: String::new(),
        instructions: String::new(),
        prompt: prompt.to_string(),
        echo,
        created_at: chrono::Utc::now(),
        attempt_id: attempt.map(|a| a.info.attempt_id.clone()),
        jump_note,
    };
    let _ = center.audit.append(
        ctx,
        "auth_prompt_requested",
        None,
        Some(&host.name),
        serde_json::json!({"id": item.id, "prompt": prompt, "echo": echo}),
        None,
    );
    let (tx, rx) = oneshot::channel();
    center
        .ap_pending
        .lock()
        .unwrap()
        .insert(item.id.clone(), (item.clone(), tx));
    let _ = center.ap_tx.send(item.clone());
    if let Some(a) = attempt {
        let mut st = a.st.lock().await;
        if !st.terminal() {
            st.phase = AttemptPhase::ChallengeRequired;
            emit_conn(
                center,
                &a.info.attempt_id,
                AttemptPhase::ChallengeRequired,
                None,
                None,
            );
        }
    }
    let wait = tokio::time::timeout(DEFAULT_APPROVAL_TIMEOUT, rx);
    tokio::pin!(wait);
    let answered = tokio::select! {
        r = &mut wait => match r {
            Ok(Ok(answer)) => Some(Some(answer)),
            // 取消（空应答通道关闭）/ 待决项消失
            Ok(Err(_)) => Some(None),
            Err(_) => None, // 超时
        },
        _ = async { match attempt { Some(a) => wait_cancelled(a.cancel_rx.clone()).await, None => std::future::pending().await } } => {
            // 取消受理：空应答结算（transport 侧终止认证）
            Some(None)
        }
    };
    match answered {
        Some(Some(answer)) => {
            let _ = center.audit.append(
                ctx,
                "auth_prompt_answered",
                None,
                Some(&host.name),
                serde_json::json!({"id": item.id, "answer_len": answer.chars().count()}),
                None,
            );
            if answer.is_empty() {
                Ok(None)
            } else {
                Ok(Some(answer))
            }
        }
        Some(None) => {
            if let Some(a) = attempt {
                if *a.cancel_rx.borrow() {
                    return Err(Error::Cancelled);
                }
            }
            Ok(None)
        }
        None => {
            center.ap_pending.lock().unwrap().remove(&item.id);
            if let Some(a) = attempt {
                let _ = center.audit.append(
                    ctx, "approval_voided", None, Some(&host.name),
                    serde_json::json!({"attempt_id": a.info.attempt_id, "reason": "gate_timeout", "gate": "auth_prompt"}), None);
            }
            Ok(None)
        }
    }
}

fn spawn_pump(h: Arc<SessionHandle>, mut rx: tokio::sync::broadcast::Receiver<Vec<u8>>) {
    // 泵代际：本泵持有 spawn 时刻的号。手动重连（以及任何未来再拉泵的路径）
    // 都会经 spawn_pump 递增代际——旧泵从重连等长 await 醒来后发现代际已换，
    // 立即退出，不得再订阅/喂屏（双泵双写屏），更不得把健康会话判死。
    let my_gen = h.pump_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
    tokio::spawn(async move {
        // 会话级流式解码器（GBK）：多字节序列可跨 chunk 切开，须全程同一实例；
        // 解码后屏态与订阅广播只见 UTF-8（GBK 尾字节撞 ASCII，裸喂会腐蚀屏态）
        let mut decoder = charset::CharsetDecoder::new(h.host.charset);
        loop {
            let mut lost = false;
            loop {
                match tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()).await {
                    Ok(Ok(data)) => {
                        let data = decoder.feed(&data);
                        // 线性化点内部完成 seq/重放环/订阅广播（C10）
                        h.feed_output(&data).await;
                        // 十八轮：会话日志 tap——解码后 UTF-8 追加（后台输出不漏）
                        let text = String::from_utf8_lossy(&data);
                        h.log_append(&text);
                        // P2-b：输出触发器 tap（同点同字符集语义；引擎自持滚动行缓冲）
                        triggers::on_output(&h.center, &h, &text);
                    }
                    Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                        let _ = h.output_tx.send(OutputEvent::Resync { sid: h.id.clone() });
                    }
                    Ok(Err(broadcast::error::RecvError::Closed)) => {
                        // 通路关闭：冲刷悬空的半个多字节序列（尾字节永远不到 → U+FFFD 落屏）
                        let tail = decoder.flush();
                        if !tail.is_empty() {
                            h.feed_output(&tail).await;
                        }
                        lost = true;
                        break;
                    }
                    Err(_timeout) => {
                        // 静默期兜底：Windows 重绘尾窗等不到 B（如 exit 后无下一提示符）
                        // → 到龄收口并通知，exec 不必干等到超时
                        h.screen
                            .lock()
                            .await
                            .flush_stale_capture(std::time::Duration::from_millis(300));
                        h.log_flush();
                        if !h.channel.is_alive().await {
                            lost = true;
                            break;
                        }
                    }
                }
            }
            let _ = lost;
            // 通路关闭：本地 = 进程退出；SSH = 断线 → 重连 + 重确认
            if h.kind != "ssh" {
                *h.state.lock().await = SessionState::Disconnected;
                h.note_transition("本地 shell 退出（Disconnected）").await;
                h.emit_state(
                    SessionState::Disconnected,
                    None,
                    None,
                    Some("本地 shell 已退出".into()),
                )
                .await;
                return;
            }
            h.on_transport_reconnect().await;
            // Closed 与 Disconnected 同为终态出口：close_session 只置 Closed 不
            // 停泵，此处若放行 Closed，下方 reinject 会把状态改写回 Reconfirming
            // （P0 修复前）——已从会话表移除的会话下一轮 tick 被真实重连「复活」，
            // 留下带活连接的僵尸会话与永久任务。
            if matches!(
                *h.state.lock().await,
                SessionState::Disconnected | SessionState::Closed
            ) {
                return;
            }
            // 代际守卫：on_transport_reconnect 置 Disconnected 后有 note/emit 的
            // await 空窗，手动重连可趁隙拉起新泵（代际+1）。此泵若继续跑，旧
            // 订阅还在——双泵双写屏；后续它迟到的 is_alive=false 还会把健康
            // 会话重新打进重连（假断线）。
            if h.pump_gen.load(std::sync::atomic::Ordering::SeqCst) != my_gen {
                return;
            }
            // 先订阅新通道、再注入集成：远端回显与首个标记提示符不得落入
            // 无订阅者窗口（broadcast 无接收者即丢——并发回归中标记迟到 10s 的根因）
            rx = h.channel.subscribe_output();
            h.reinject_integration().await;
            // 外层循环：以新订阅继续泵
        }
    });
}

/// tmux 面板输出泵：transport 原始字节 → 字符集解码 → PaneMux 分发（单订阅者与
/// 积压）。与主泵刻意不同构：无屏幕写入、无重放环、无检查点、无代际闸——
/// 面板是纯流视图，死即死（Lagged=帧丢失终端状态不可信，同样判死）。死亡分流：
/// 用户结束（exited）→ 摘除本格与愿望清单条目；掉线 → dead 条目保留（快照
/// alive=false，前端蒙灰），重建成功原位换装。
fn spawn_pane_pump(
    h: Arc<SessionHandle>,
    pane: Arc<crate::handle::TmuxPane>,
    mut rx: tokio::sync::broadcast::Receiver<Vec<u8>>,
) {
    tokio::spawn(async move {
        // 会话级流式解码器（GBK）：与主泵同纪律，须全程同一实例
        let mut decoder = charset::CharsetDecoder::new(h.host.charset);
        loop {
            let mut dead = false;
            match tokio::time::timeout(std::time::Duration::from_millis(500), rx.recv()).await {
                Ok(Ok(data)) => {
                    let data = decoder.feed(&data);
                    if !data.is_empty() {
                        pane.push_decoded(&data);
                    }
                }
                Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => dead = true,
                Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => {
                    // 冲刷悬空的半个多字节序列（尾字节永远不到 → U+FFFD 落格子）
                    let tail = decoder.flush();
                    if !tail.is_empty() {
                        pane.push_decoded(&tail);
                    }
                    dead = true;
                }
                Err(_timeout) => {
                    if !pane.ch.is_alive().await {
                        dead = true;
                    }
                }
            }
            if dead {
                // 只处置仍在册的本格：显式关闭/重建换装后旧泵迟到的死亡不得
                // 误伤同名新格（用户关了又立刻重开同一会话）
                let registered = h
                    .panes
                    .lock()
                    .unwrap()
                    .get(&pane.id)
                    .is_some_and(|p| Arc::ptr_eq(p, &pane));
                if !registered {
                    break;
                }
                if pane.ch.exited() {
                    // 用户在格子里结束（C-b d / exit / 会话被 kill）：摘除本格；
                    // 同名无他格时清单一并摘（前端随 3s 快照对账收格）
                    h.panes.lock().unwrap().remove(&pane.id);
                    let name = pane.name();
                    let still = h.panes.lock().unwrap().values().any(|p| p.is_named(&name));
                    if !still {
                        h.pane_wishlist.lock().unwrap().retain(|n| n != &name);
                    }
                    let _ = h.center.audit.append(
                        &Actor::Human,
                        "tmux_pane_ended",
                        Some(&h.id),
                        Some(name.as_str()),
                        serde_json::json!({
                            "pane_id": pane.id,
                            "uptime_ms": pane.born.elapsed().as_millis() as u64,
                        }),
                        None,
                    );
                } else {
                    // 掉线死亡：保留 dead 条目（快照 alive=false），重建换装。
                    // Lagged 判死时通道其实还活着——显式关掉，不留孤儿 client
                    pane.dead.store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = pane.ch.close().await;
                    if h.channel.is_alive().await {
                        h.spawn_pane_rebuild();
                    }
                }
                break;
            }
        }
    });
}

// ---------------------------------------------------------------------------
// C9（R43）：协作启用生命周期的 admission 门与状态机
// ---------------------------------------------------------------------------

/// ⑤ 传输免审 opt-in 的 vault 设置键：值 `"1"` = 该设置开启且某 Agent 自主模式
/// 在效时，其传输跳过逐条审批；缺省/其他值 = 传输一律逐条审批（L1 §4 最保守侧）。
/// 免审 ≠ 免记：审计（transfer_autonomous）与动作记录照常落。
pub const SETTING_AUTONOMY_TRANSFERS: &str = "collab.autonomy.transfers";

/// 内置 Agent 的 actor id（与 crates/agent-host 的 `AGENT_CLIENT_ID` 同值）。
/// 内置 Agent 走同一套 core-session 审批/审计/控制权链，但**不受 MCP 协作
/// admission 门约束**：它由本进程内的模型服务配置直接驱动，不是外部 MCP
/// 端点；新装默认关闭协作时仍应可用（否则配置了模型却连 exec 都报
/// CollabDisabled）。外部 Agent 的 admission 语义不变。
pub const EMBEDDED_AGENT_CLIENT_ID: &str = "tinyssh-embedded";

impl ApprovalCenter {
    /// C9：Agent admission——外部 MCP Agent **仅** `Enabled` 开放；其余三态
    /// （含 `Disabling`/`DisableFailed`）一律拒绝新的 Agent 请求。人类请求与
    /// 内置 Agent 不经此门。这是「封 admission」的单点判定。
    pub fn admit_agent(&self, client_id: &str) -> Result<()> {
        if client_id == EMBEDDED_AGENT_CLIENT_ID
            || self.collab.lock().unwrap().state == CollabState::Enabled
        {
            Ok(())
        } else {
            Err(Error::CollabDisabled)
        }
    }

    /// ② 自主模式单点判定：授权在位且未过期（过期惰性清除）。
    pub fn autonomy_active(&self, agent_id: &str) -> bool {
        let mut g = self.autonomy.lock().unwrap();
        match g.get(agent_id) {
            None => false,
            Some(None) => true,
            Some(Some(exp)) => {
                if *exp > chrono::Utc::now() {
                    true
                } else {
                    g.remove(agent_id);
                    false
                }
            }
        }
    }

    pub fn collab_state(&self) -> CollabState {
        self.collab.lock().unwrap().state
    }

    pub fn collab_generation(&self) -> u64 {
        self.collab.lock().unwrap().generation
    }
}

impl SessionManager {
    /// 作废**全部**待审批卡（留痕 + 唤醒等待方），返回作废数。停用协作时调用：
    /// 覆盖无 session 的 create_session、已批准未执行、排队传输/转发等「尚未开始」的请求。
    fn void_all_pending(&self, reason: &str) -> usize {
        let ids: Vec<ApprovalId> = {
            let items = self.center.items.lock().unwrap();
            items
                .iter()
                .filter(|(_, it)| it.status == ApprovalStatus::Pending)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in &ids {
            // 快照先落 let——守卫 MutexGuard 临时活到块尾，块内再锁同锁会自死锁
            let snap = self.center.items.lock().unwrap().get(id).cloned();
            if let Some(mut it) = snap {
                it.status = ApprovalStatus::Voided;
                let _ = self.center.vault.save_approval(&it);
                if let Some(slot) = self.center.items.lock().unwrap().get_mut(id) {
                    slot.status = ApprovalStatus::Voided;
                }
                let _ = self.center.audit.append(
                    &Actor::Human,
                    "approval_voided",
                    Some(&it.session_id),
                    Some(&it.command),
                    serde_json::json!({"reason": reason, "agent": it.agent_id}),
                    Some(id),
                );
                let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
            }
            // 唤醒等待方（wait_approval 的 Voided 臂即作废返回，Agent 不再空等 120s）
            if let Some(tx) = self.center.decisions.lock().unwrap().remove(id) {
                let _ = tx.send(DecisionMsg::Voided);
            }
        }
        ids.len()
    }

    /// 把所有 Agent 持有控制权的会话转回 Human（保留 `ever_agent_owned` 历史）。
    /// 返回转换数。
    ///
    /// C9（R43）：转换时同时推进每个会话的**代际**——与接管同口径（`takeover`
    /// 亦 `generation += 1`）。这是「停用前已排队/未开始」动作的作废点：排队 exec
    /// 与排队传输都在开始读写前复核会话代际（`handle.rs` exec 步骤 2/4、
    /// `lib.rs` transfer 闸前/闸后），代际一变即作废（§9「覆盖排队传输及待启动动作」）。
    ///
    /// 十轮补充：**已过闸的在途传输也要取消**——代际复核只拦「未开始读写」的
    /// 任务，数据阶段按块检查取消 token，不再复核代际。exec 的「不停运行中
    /// 任务」是有意设计（前台进程随交接归人类），而传输无前台进程语义，停用
    /// 协作后继续写远端只会在人类不知情下改目标文件——与 `takeover`（本文件
    /// handle.rs 步骤 4）同口径排废。
    async fn convert_agent_sessions_to_human(&self) -> usize {
        let handles: Vec<Arc<SessionHandle>> =
            self.sessions.lock().unwrap().values().cloned().collect();
        let mut n = 0usize;
        for h in handles {
            let mut owner = h.owner.lock().await;
            if *owner == ControlOwner::Agent {
                *owner = ControlOwner::Human;
                h.generation
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                // C9 授权残留清理（审计 S3）：会话级 send_keys 授权随控制权交还一并
                // 失效——与 takeover 的 clear 同口径，防「停用→重启用→再交接」后
                // 旧授权无需审批即可继续键入
                h.send_keys_auth.lock().unwrap().clear();
                // 排队传输作废（与 takeover 步骤 4 同口径）：在途任务在下一块
                // IO 边界观察到取消即落 Cancelled 终态
                {
                    let mut transfers = h.transfers.lock().unwrap();
                    for (_, t) in transfers.iter_mut() {
                        t.cancel();
                    }
                }
                n += 1;
            }
        }
        n
    }

    /// 当前由 Agent 持有控制权的会话数（预览/状态共用）。
    async fn count_agent_owned(&self) -> usize {
        let handles: Vec<Arc<SessionHandle>> =
            self.sessions.lock().unwrap().values().cloned().collect();
        let mut n = 0usize;
        for h in handles {
            if *h.owner.lock().await == ControlOwner::Agent {
                n += 1;
            }
        }
        n
    }

    /// 内置 Agent「停止」的核心侧动作：取消该会话里在途的 exec/传输，并作废
    /// 该 Agent 的待审批卡（唤醒 120s 审批等待）。仅用于进程内嵌 Agent 的
    /// 停止按钮——外部 MCP Agent 的取消仍走各自的 cancel_exec/cancel_transfer。
    /// 返回实际取消/作废的动作数（0 = 当前只有模型流在途，靠 AgentHost 的
    /// cancel 标志收口）。
    pub async fn cancel_agent_work(&self, ctx: &Actor, sid: &str, client_id: &str) -> usize {
        let Some(h) = self.sessions.lock().unwrap().get(sid).cloned() else {
            return 0;
        };
        let mut n = 0usize;
        // 终端命令：取消令牌只唤醒本地等待，远端 shell 里的进程仍在跑——用户点了
        // 「停止」却看到命令继续输出。先按接管同口径 SIGINT→SIGQUIT（Shell），
        // Fresh 通道交给下面的令牌取消即可。
        let shells: Vec<(ExecId, handle::RunningExec)> = h
            .running
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, r)| r.mode == ExecMode::Shell)
            .map(|(id, r)| (id.clone(), r.clone()))
            .collect();
        for (id, r) in &shells {
            let _ = h.stop_one(id, r).await;
            n += 1;
        }
        // exec：live_execs 里每个运行都有取消令牌；工具线程的 exec 会被唤醒并
        // 以 Cancelled 收尾，Agent 随之在工具边界停止。
        let execs: Vec<session_api::transport::tokio_util_sync::CancellationToken> =
            h.live_execs.lock().unwrap().values().cloned().collect();
        for c in execs {
            c.cancel();
            n += 1;
        }
        // 传输：同上，取消令牌让 staging temp/发布窗按既有取消语义收尾。
        let xfers: Vec<session_api::transport::tokio_util_sync::CancellationToken> =
            h.transfers.lock().unwrap().values().cloned().collect();
        for c in xfers {
            c.cancel();
            n += 1;
        }
        // 审批卡：只作废本会话 + 本 Agent 的 pending；唤醒 wait_approval 的
        // Voided 臂，避免停止按钮后还空等 120s。
        let ids: Vec<ApprovalId> = {
            let items = self.center.items.lock().unwrap();
            items
                .iter()
                .filter(|(_, it)| {
                    it.session_id == sid
                        && it.agent_id == client_id
                        && it.status == ApprovalStatus::Pending
                })
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in ids {
            let snap = self.center.items.lock().unwrap().get(&id).cloned();
            if let Some(mut it) = snap {
                it.status = ApprovalStatus::Voided;
                let _ = self.center.vault.save_approval(&it);
                if let Some(slot) = self.center.items.lock().unwrap().get_mut(&id) {
                    slot.status = ApprovalStatus::Voided;
                }
                let _ = self.center.audit.append(
                    ctx,
                    "approval_voided",
                    Some(sid),
                    Some(&it.command),
                    serde_json::json!({"reason": "agent_cancelled", "agent": it.agent_id}),
                    Some(&id),
                );
                let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
            }
            if let Some(tx) = self.center.decisions.lock().unwrap().remove(&id) {
                let _ = tx.send(DecisionMsg::Voided);
            }
            n += 1;
        }
        n
    }
}

#[async_trait::async_trait]
impl SessionApi for SessionManager {
    // ---- 主机与凭据 ----
    async fn list_hosts(&self, _ctx: &Actor) -> Result<Vec<Host>> {
        // 移动端无本地终端：不生成「本机」条目（UI 能力表据此隐藏入口）
        if self.platform.local_terminal.supported() {
            self.ensure_local_host()?;
        }
        self.center.vault.list_hosts()
    }

    async fn upsert_host(&self, ctx: &Actor, host: HostDraft) -> Result<HostId> {
        // 本地终端一等公民轮：「本机」是内置条目，不可编辑。ensure_local_host 直调
        // vault.upsert_host 不走此门，复活机制不受影响；Agent/MCP 通路同被拦。
        if host.id.as_deref() == Some("local") {
            return Err(Error::LocalHostImmutable);
        }
        // ProxyJump：跳板引用守卫（存在/非自引用/非本机/不成环/不超深）
        if let Some(jid) = &host.jump_host_id {
            self.validate_jump_ref(&host, jid)?;
        }
        let id = self.center.vault.upsert_host(&host)?;
        let _ = self.center.audit.append(
            ctx,
            "host_upsert",
            None,
            None,
            serde_json::json!({"host": id, "name": host.name}),
            None,
        );
        Ok(id)
    }

    async fn delete_host(&self, ctx: &Actor, id: HostId) -> Result<()> {
        if id == "local" {
            return Err(Error::LocalHostImmutable);
        }
        // ProxyJump：仍被其他主机的跳板设置引用时不可删（仿 DF8.4，附引用主机名）
        let jump_refs = self.center.vault.jump_host_refs(&id)?;
        if !jump_refs.is_empty() {
            return Err(Error::JumpHostInUse {
                host_names: jump_refs,
            });
        }
        self.center.vault.delete_host(&id)?;
        let _ = self.center.audit.append(
            ctx,
            "host_delete",
            None,
            None,
            serde_json::json!({"host": id}),
            None,
        );
        Ok(())
    }

    async fn list_identities(&self, _ctx: &Actor) -> Result<Vec<IdentityMeta>> {
        self.center.vault.list_identities()
    }

    async fn create_identity(&self, ctx: &Actor, req: IdentityReq) -> Result<IdentityMeta> {
        let meta = self.center.vault.create_identity(&req)?;
        let _ = self.center.audit.append(
            ctx,
            "identity_create",
            None,
            None,
            serde_json::json!({"id": meta.id, "kind": format!("{:?}", meta.kind)}),
            None,
        );
        Ok(meta)
    }

    async fn delete_identity(&self, ctx: &Actor, id: IdentityId) -> Result<()> {
        // DF8.4：凭据被存活主机引用时拒绝（附主机名），不落删除
        let refs = self.center.vault.identity_host_refs(&id)?;
        if !refs.is_empty() {
            return Err(Error::IdentityInUse { host_names: refs });
        }
        self.center.vault.delete_identity(&id)?;
        let _ = self.center.audit.append(
            ctx,
            "identity_delete",
            None,
            None,
            serde_json::json!({"id": id}),
            None,
        );
        Ok(())
    }

    // ---- 偏好与主机元数据（C8/R15）----
    async fn get_workspace(&self, _ctx: &Actor) -> Result<Workspace> {
        self.center.vault.workspace()
    }

    async fn set_workspace(&self, ctx: &Actor, ws: Workspace) -> Result<()> {
        self.center.vault.set_workspace(&ws)?;
        let _ = self.center.audit.append(ctx, "workspace_set", None, None,
            serde_json::json!({"chrome": ws.chrome, "schema_version": ws.schema_version, "hostbar": ws.hostbar}), None);
        Ok(())
    }

    async fn set_host_favorite(&self, ctx: &Actor, host_id: HostId, favorite: bool) -> Result<()> {
        self.center.vault.set_host_favorite(&host_id, favorite)?;
        let _ = self.center.audit.append(
            ctx,
            "host_favorite",
            None,
            None,
            serde_json::json!({"host": host_id, "favorite": favorite}),
            None,
        );
        Ok(())
    }

    async fn list_host_metadata(&self, _ctx: &Actor) -> Result<Vec<HostMeta>> {
        self.center.vault.list_host_metadata()
    }

    async fn list_recent_hosts(&self, _ctx: &Actor) -> Result<Vec<RecentHost>> {
        // 上限 5（DF8.5）
        self.center.vault.list_recent_hosts(5)
    }

    // ---- 会话 ----
    async fn list_sessions(&self, _ctx: &Actor) -> Result<Vec<SessionInfo>> {
        let handles: Vec<Arc<SessionHandle>> = {
            let sessions = self.sessions.lock().unwrap();
            sessions.values().cloned().collect()
        };
        let mut out = Vec::new();
        for h in handles {
            let (tmux_attached, tmux_bound) = if h.kind == "ssh" {
                let v = h.tmux_view.lock().unwrap();
                (v.session.clone(), v.bound.as_ref().map(|b| b.name.clone()))
            } else {
                (None, None)
            };
            out.push(SessionInfo {
                id: h.id.clone(),
                host_id: h.host.id.clone(),
                host_name: h.host.name.clone(),
                kind: h.kind.clone(),
                state: *h.state.lock().await,
                control_owner: *h.owner.lock().await,
                created_at: h.created_at,
                integration: *h.integration.lock().unwrap(),
                ever_agent_owned: h.ever_agent_owned.load(std::sync::atomic::Ordering::SeqCst),
                logging: h.log_path.lock().unwrap().is_some(),
                tmux: if h.kind == "ssh" {
                    Some(h.tmux.lock().unwrap().clone())
                } else {
                    None
                },
                // tmux_attached=此刻接着的会话（事实记录）；tmux_bound=本视图上一次接着的
                // 会话（断线重连后恢复现场的依据，见 tmux_view.rs）。一次加锁取齐。
                tmux_attached,
                tmux_bound,
                // tmux 面板：按愿望清单顺序产出（与重建顺序一致=前端堆叠序）。
                // 清单里无条目（重建在途/已死）不产出格子；掉线死亡条目保留
                // 但 alive=false（前端蒙灰，重建换装以新 pane_id 呈现）。
                panes: if h.kind == "ssh" {
                    let panes = h.panes.lock().unwrap();
                    h.pane_wishlist
                        .lock()
                        .unwrap()
                        .iter()
                        .filter_map(|n| {
                            panes
                                .values()
                                .find(|p| p.is_named(n))
                                .map(|p| session_api::PaneInfo {
                                    pane_id: p.id,
                                    tmux_session: p.name(),
                                    alive: !p.dead.load(std::sync::atomic::Ordering::SeqCst),
                                })
                        })
                        .collect()
                } else {
                    Vec::new()
                },
                // 本机标签用的 shell（仅 local 且有显式选择）；前端存档按标签记
                local_shell: if h.kind == "local" {
                    h.local_shell.lock().unwrap().clone()
                } else {
                    None
                },
                // 标签自定名与主视图身份：WebView 重载后前端内存态全丢，靠这两项
                // 把名字与存档认回活会话（KI-103 / view_id 全链路）
                tab_name: h.tab_name.lock().unwrap().clone(),
                view_id: h.view_id.lock().unwrap().clone(),
            });
        }
        // #51/#43：基础标签序=真实创建序。恢复建连会生成随机 UUID；若这里按 id
        // 排序，快照采集即使已按 created_at 排好，刷新列表后仍会再次随机重排。
        // 同刻用 id 只求确定；前端手拖后的 tabOrderRef 仍覆盖这份基础序。
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at).then(a.id.cmp(&b.id)));
        Ok(out)
    }

    /// R41（§6.6/S09）连接详情：连接时 Host 快照（handle 持有构造期副本，主机配置此后
    /// 被编辑/删除都不影响）+ 真实创建时刻 + 运行时态。
    async fn session_detail(
        &self,
        _ctx: &Actor,
        sid: SessionId,
    ) -> Result<session_api::SessionDetail> {
        let h = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(&sid).cloned()
        }
        .ok_or(Error::SessionNotFound)?;
        // 先取运行时态再组装：async 锁守卫不能跨到返回表达式末尾
        let state = *h.state.lock().await;
        let owner = *h.owner.lock().await;
        let integration = *h.integration.lock().unwrap();
        Ok(session_api::SessionDetail {
            id: h.id.clone(),
            host_id: h.host.id.clone(),
            host_name: h.host.name.clone(),
            kind: h.kind.clone(),
            state,
            control_owner: owner,
            created_at: h.created_at,
            integration,
            address: h.host.address.clone(),
            port: h.host.port,
            username: h.host.username.clone(),
            auth_type: h.host.auth_type,
            fingerprint: h.host.fingerprint.clone(),
            charset: h.host.charset,
        })
    }

    async fn create_session(&self, ctx: &Actor, req: CreateSessionReq) -> Result<SessionId> {
        // v1 兼容路径（C1）：同步语义不变，不经 attempt 注册表。
        self.create_session_inner(ctx, req, None).await
    }

    async fn begin_connection(
        &self,
        ctx: &Actor,
        host_id: HostId,
        opts: BeginConnectionOpts,
    ) -> Result<AttemptInfo> {
        self.begin_connection_on(ctx, host_id, opts).await
    }

    async fn begin_connection_draft(
        &self,
        ctx: &Actor,
        draft: HostDraft,
        opts: BeginConnectionOpts,
    ) -> Result<AttemptInfo> {
        // 快速连接是人类 UI 特性：Agent 一律走已存主机路径（凭据引用可审计、
        // 目标可追责——一次性目标不该成为 Agent 的隐蔽入口）
        if !ctx.is_human() {
            return Err(Error::InvalidInput("快速连接仅供人类入口使用".into()));
        }
        let host = self.register_quick_host(draft)?;
        self.begin_connection_on(ctx, host.id, opts).await
    }

    async fn connection_status(&self, ctx: &Actor, attempt_id: AttemptId) -> Result<AttemptInfo> {
        let entry = self
            .attempts
            .lock()
            .unwrap()
            .get(&attempt_id)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        // 跨 Actor 域不可见（DC1.5 互不可见；与 cancel 同口径 NotFound 不泄露存在性）
        if entry.info.actor != actor_domain(ctx) {
            return Err(Error::SessionNotFound);
        }
        let st = entry.st.lock().await;
        Ok(entry.snapshot(&st))
    }

    async fn set_session_logging(
        &self,
        ctx: &Actor,
        sid: SessionId,
        enabled: bool,
    ) -> Result<Option<String>> {
        let h = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(&sid).cloned()
        }
        .ok_or(Error::SessionNotFound)?;
        if enabled {
            let existing = h.log_path.lock().unwrap().clone();
            if let Some(p) = existing {
                return Ok(Some(p.to_string_lossy().into_owned()));
            }
            // 文件名：主机名清 Windows 非法字符 + 开启时刻（本地时区）；追加式
            let safe: String = h
                .host
                .name
                .chars()
                .map(|c| {
                    if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                        '_'
                    } else {
                        c
                    }
                })
                .collect();
            let dir = self.data_dir.join("logs");
            std::fs::create_dir_all(&dir).map_err(|e| Error::Io(e.to_string()))?;
            let path = dir.join(format!(
                "{}_{}.log",
                safe,
                chrono::Local::now().format("%Y%m%d-%H%M%S")
            ));
            let file = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
                .map_err(|e| Error::Io(e.to_string()))?;
            *h.log_path.lock().unwrap() = Some(path.clone());
            *h.log_file.lock().unwrap() = Some(handle::SessionLogFile::new(file, path.clone()));
            let _ = self.center.audit.append(
                ctx,
                "session_logging_on",
                Some(&sid),
                Some(&h.host.name),
                serde_json::json!({"path": path.to_string_lossy()}),
                None,
            );
            Ok(Some(path.to_string_lossy().into_owned()))
        } else {
            // 收口：先冲净 BufWriter 再关；路径一并清（SessionInfo.logging 归假）
            let closed = {
                let mut g = h.log_file.lock().unwrap();
                if let Some(l) = g.as_mut() {
                    let _ = std::io::Write::flush(&mut l.writer);
                }
                g.take()
            };
            let path = h.log_path.lock().unwrap().take();
            if let (Some(_), Some(p)) = (closed, path) {
                let _ = self.center.audit.append(
                    ctx,
                    "session_logging_off",
                    Some(&sid),
                    Some(&h.host.name),
                    serde_json::json!({"path": p.to_string_lossy()}),
                    None,
                );
                return Ok(None);
            }
            Ok(None)
        }
    }

    async fn session_log_path(&self, _ctx: &Actor, sid: SessionId) -> Result<Option<String>> {
        let h = {
            let sessions = self.sessions.lock().unwrap();
            sessions.get(&sid).cloned()
        }
        .ok_or(Error::SessionNotFound)?;
        let p = h.log_path.lock().unwrap().clone();
        Ok(p.map(|q| q.to_string_lossy().into_owned()))
    }

    async fn cancel_connection(&self, ctx: &Actor, attempt_id: AttemptId) -> Result<CancelOutcome> {
        let weak = self.self_weak.lock().unwrap().clone();
        let this = weak
            .and_then(|w| w.upgrade())
            .ok_or_else(|| Error::Storage("SessionManager 未装配 Arc".into()))?;
        this.cancel_connection_on(ctx, attempt_id).await
    }

    fn subscribe_connections(&self) -> broadcast::Receiver<ConnectionEvent> {
        self.center.conn_tx.subscribe()
    }

    fn subscribe_shell_integration(&self) -> broadcast::Receiver<ShellIntegrationEvent> {
        self.center.shell_tx.subscribe()
    }

    async fn close_session(&self, ctx: &Actor, sid: SessionId) -> Result<()> {
        let h = self
            .sessions
            .lock()
            .unwrap()
            .get(&sid)
            .cloned()
            .ok_or(Error::SessionNotFound)?;
        if !ctx.is_human() && *h.owner.lock().await == ControlOwner::Human {
            return Err(Error::ControlTakenByHuman);
        }
        *h.state.lock().await = SessionState::Closed;
        // 泵代际+1：正在 on_transport_reconnect 重试环里的旧泵醒后即退，
        // 不再对已关闭会话续跑 3 轮重试（只置 Closed 时它要到重试结束才自检）。
        h.pump_gen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // tmux 面板收口：先清注册表/愿望清单再关主通道——面板泵死亡路径的
        // 自愈重建会被「状态门 Closed + 空清单」双重拦下，不会复活。
        {
            let panes: Vec<Arc<crate::handle::TmuxPane>> =
                h.panes.lock().unwrap().drain().map(|(_, v)| v).collect();
            h.pane_wishlist.lock().unwrap().clear();
            // 并发收格 + 每格预算（找茬四轮 A4）：串行 close 在写停滞时逐格吃
            // PANE_WRITE_STALL（20s/格），5 格全卡 = 关会话 ~100s（Tauri 命令直
            // await 无超时）。并发后最坏 = 单格预算。
            let joins: Vec<_> = panes
                .into_iter()
                .map(|p| {
                    tokio::spawn(async move {
                        let _ = tokio::time::timeout(PANE_CLOSE_BUDGET, p.ch.close()).await;
                    })
                })
                .collect();
            for j in joins {
                let _ = j.await;
            }
        }
        // F2：探针任务持有会话 Arc，close 后仍可空转到判型窗口结束——收掉。
        h.abort_probe_task();
        h.channel.close().await?;
        // 关闭成功才广播：外部 MCP/CLI 关闭会话时，GUI 侧内置 Agent 宿主据此
        // 撤槽/取消在途运行。关闭失败（上面的 ? 提前返回）不清 Agent 上下文，
        // 与 Tauri close_session 的「失败保留标签」口径一致。
        h.emit_state(SessionState::Closed, None, None, None).await;
        self.sessions.lock().unwrap().remove(&sid);
        // P2-b：触发器引擎清该会话的滚动行缓冲与冷却记录（防缓慢泄漏）
        self.center.triggers.lock().unwrap().drop_session(&sid);
        // 会话关闭即作废其待决审批卡（T44 复核中-1）：否则 Agent 的 forward 卡在
        // 会话关闭后仍可被批准，而 transport 层 Local/Dynamic 分支 bind 不查会话
        // 状态——会造出 forwards_list 已查不到、也无入口可停的僵尸监听（泄漏到进程
        // 退出）。与接管的作废口径一致，只是触发源是关闭。
        let voided: Vec<ApprovalId> = {
            let items = self.center.items.lock().unwrap();
            items
                .iter()
                .filter(|(_, it)| it.session_id == sid && it.status == ApprovalStatus::Pending)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in voided {
            let it = self.center.items.lock().unwrap().get(&id).cloned();
            if let Some(mut it) = it {
                it.status = ApprovalStatus::Voided;
                let _ = self.center.vault.save_approval(&it);
                // 内存表同步写回（mark_status 同口径）——同 get().cloned() 只改副本的坑
                if let Some(slot) = self.center.items.lock().unwrap().get_mut(&id) {
                    slot.status = ApprovalStatus::Voided;
                }
                // 作废必须留痕（五人走查·老周）：卡片凭空消失而审计无对应条目，
                // 事后无法回答「这张卡为何没了」。与接管的作废口径一致。
                let _ = self.center.audit.append(
                    ctx,
                    "approval_voided",
                    Some(&sid),
                    Some(&it.command),
                    serde_json::json!({"reason": "session_closed", "agent": it.agent_id}),
                    Some(&id),
                );
                let _ = self.center.approvals_tx.send(ApprovalEvent::Updated(it));
            }
            // 唤醒等待方（wait_approval 的 Voided 臂即作废返回，Agent 不再空等 120s）
            if let Some(tx) = self.center.decisions.lock().unwrap().remove(&id) {
                let _ = tx.send(DecisionMsg::Voided);
            }
        }
        self.center.vault.close_session_row(&sid)?;
        let _ = self.center.audit.append(
            ctx,
            "session_closed",
            Some(&sid),
            None,
            serde_json::json!({}),
            None,
        );
        Ok(())
    }

    async fn resize(&self, _ctx: &Actor, sid: SessionId, cols: u16, rows: u16) -> Result<()> {
        let h = self.get(&sid)?;
        {
            let mut s = h.screen.lock().await;
            s.resize(cols, rows);
        }
        h.channel.resize(cols, rows).await
    }

    // ---- exec ----
    async fn exec(
        &self,
        ctx: &Actor,
        sid: SessionId,
        cmd: &str,
        opts: ExecOpts,
    ) -> Result<ExecResult> {
        let h = self.get(&sid)?;
        // Agent 策略刷新（vault → 引擎）
        if let Actor::Agent { client_id } = ctx {
            // C9（R43）：协作 admission——停用期间拒绝外部 Agent 执行（副作用前）；
            // 内置 Agent 由本进程模型配置驱动，不受 MCP 协作门约束。
            self.center.admit_agent(client_id)?;
            let policy = self.center.vault.load_policy(client_id);
            self.center.engine.set_policy(client_id, policy);
        }
        h.exec(ctx, cmd, opts).await
    }

    async fn cancel_exec(&self, ctx: &Actor, sid: SessionId, exec_id: ExecId) -> Result<()> {
        let h = self.get(&sid)?;
        let found = h.live_execs.lock().unwrap().get(&exec_id).cloned();
        match found {
            Some(c) => {
                c.cancel();
                let _ = self.center.audit.append(
                    ctx,
                    "exec_cancel",
                    Some(&sid),
                    None,
                    serde_json::json!({"exec": exec_id}),
                    None,
                );
                Ok(())
            }
            None => Err(Error::InvalidInput("exec not found or finished".into())),
        }
    }

    // ---- 交互式 ----
    async fn read_screen(&self, _ctx: &Actor, sid: SessionId) -> Result<ScreenSnapshot> {
        let h = self.get(&sid)?;
        // tmux 联动二：会话 attach 在 tmux 里时 PTY 画面是 tmux client 的全屏 UI
        //（状态栏/窗格框线），对模型是噪音——改走 capture-pane 抓「attach 会话当前
        // 窗格」的净文本（用户此刻看到的现场，去掉 tmux 铬件）。这是「不可见执行」
        // 之后读屏可靠性的质变：不依赖窗格是否被渲染进 PTY。失败（通道/超时）退回
        // PTY 画面，行为不劣于联动前。
        if h.kind == "ssh" {
            let attached = h.tmux_view.lock().unwrap().session.clone();
            if let Some(sess) = attached {
                let version = h.tmux.lock().unwrap().version.clone();
                let sel = Self::tmux_selector(version.as_deref(), &sess);
                // 目标尾冒号：capture-pane 是 **pane 类**目标，`=name` 会被当 pane
                // 名直查报 can't find pane（真机 3.4 实测坑 81）；`=name:` =
                // 精确会话 + 当前窗格。失败（含通道异常）退回 PTY 画面兜底。
                let cmd = format!(
                    "tmux capture-pane -p -t {}:",
                    crate::handle::sh_single_quote(&sel)
                );
                if let Some((text, Some(0))) = Self::tmux_exec(&h, &cmd, 64 * 1024).await {
                    let s = h.screen.lock().await;
                    return Ok(ScreenSnapshot {
                        cols: s.config().cols,
                        rows: s.config().rows,
                        text,
                        cursor_row: 0,
                        cursor_col: 0,
                        alt_screen: false,
                    });
                }
            }
        }
        let s = h.screen.lock().await;
        let (row, col) = s.cursor();
        Ok(ScreenSnapshot {
            cols: s.config().cols,
            rows: s.config().rows,
            text: s.screen_only_text(),
            cursor_row: row,
            cursor_col: col,
            alt_screen: s.alt_screen(),
        })
    }

    // 五轮架构：FE 尺寸对账专用轻探针（trait 默认实现返回不支持，这里覆盖）。
    // 只取 screen config 里的 cols/rows，不走整屏网格序列化。
    async fn pty_size(&self, _ctx: &Actor, sid: SessionId) -> Result<(u16, u16)> {
        let h = self.get(&sid)?;
        let s = h.screen.lock().await;
        Ok((s.config().cols, s.config().rows))
    }

    async fn send_keys(&self, ctx: &Actor, sid: SessionId, keys: &str) -> Result<()> {
        let h = self.get(&sid)?;
        match ctx {
            Actor::Human => {
                *h.last_human_input.lock().await = Some(std::time::Instant::now());
                // 人类键入同样要登记：否则 B→C 键入捕获缺失，命令块 command 为空（简报/交接失明）。
                // ESC 开头的 meta/导航序列（⌥← 发 \x1bb、⌥⌫ 发 \x17 等）不是命令文本——
                // 登记的话裸 ESC 后的字母会残留在简报里（"…ddd"+\x1bb+Z 显示成 "dddbZ"）。
                if !keys.contains('\x1b') {
                    let mut s = h.screen.lock().await;
                    s.register_outgoing(keys.as_bytes(), term_core::BlockSource::Human);
                }
                let r = h
                    .channel
                    .write(&charset::encode(h.host.charset, keys))
                    .await;
                // 重连后人类在终端里回车提交命令：写成功即证明新连接可用，
                // 退出 Reconfirming（KI-002；此前只覆盖 exec/命令框路径）。
                if r.is_ok() && SessionHandle::is_command_submit(keys) {
                    h.complete_reconfirm().await;
                }
                // tmux：带「待恢复的现场」重连回来、用户不等恢复自己开始敲键（写成功
                // 才算——没发出去的按键不代表用户接管了视图）= 本轮连接不恢复，
                // 绑定随之作废（`TmuxView::user_takes_over`）。只认人类键入：Agent
                // 接管里敲的命令不代表用户对恢复现场表过态。
                if r.is_ok() && h.kind == "ssh" {
                    h.tmux_view.lock().unwrap().user_takes_over();
                }
                r
            }
            Actor::Agent { client_id } => {
                // C9（R43）：协作 admission——停用期间拒绝外部 Agent 键入（副作用前）；
                // 内置 Agent 不受 MCP 协作门约束。
                self.center.admit_agent(client_id)?;
                if *h.owner.lock().await == ControlOwner::Human {
                    return Err(Error::ControlTakenByHuman);
                }
                // 重确认期间 Agent 仅开放 exec 白名单核实（与 exec 同口径，L1 §3.1）
                if *h.state.lock().await == SessionState::Reconfirming {
                    return Err(Error::ReconfirmingPending);
                }
                // 危险模式门与 exec 同口径（审计 S2）：会话级授权只免**审批**不免
                // **检查**——首次键序良性不能推及后续任意键序（sudo/su 提示符处
                // 键入、直接键入 `rm -rf …` 都会绕过 exec 侧 deny 引擎）。
                // 键序可一次含多行/CR，必须逐行逐段检查，不能只看整串。
                if let Some(reason) = self.center.engine.deny_reason_any(client_id, keys) {
                    let _ = self.center.audit.append(
                        ctx,
                        "send_keys_denied",
                        Some(&sid),
                        Some(keys),
                        serde_json::json!({"reason": reason}),
                        None,
                    );
                    return Err(Error::ApprovalDenied {
                        reason: DeniedReason::DangerousPattern,
                    });
                }
                // 会话级授权：一次审批，接管或会话结束失效
                if !h.send_keys_auth.lock().unwrap().contains(client_id) {
                    let eval = tinyssh_approval::Evaluation {
                        verdict: tinyssh_approval::SegmentVerdict::NeedsApproval,
                        segments: vec![SegmentReport {
                            segment: format!("send_keys {keys:?}"),
                            verdict: "pending: 会话级授权（一次审批，本次会话内有效）".into(),
                        }],
                    };
                    let (trace, edited) = h
                        .wait_approval(
                            ctx,
                            client_id,
                            &"send_keys".to_string(),
                            &format!("send_keys {keys:?}"),
                            &eval,
                            false,
                            false,
                            None,
                            CancellationToken::new(),
                        )
                        .await?;
                    let _ = trace;
                    // 键序列无法从编辑文本回解（复审②：静默按原文执行 = 审计失真）
                    SessionManager::reject_edited_approval(
                        &edited,
                        &format!("send_keys {keys:?}"),
                        "send_keys 审批",
                    )?;
                    let _ = trace;
                    // 审批期间可能接管/重连：批准只对批准时的现场有效，现场已变则
                    // 作废，且不把会话级授权落表（否则后续按键会绕过新现场核实）。
                    if *h.owner.lock().await == ControlOwner::Human {
                        return Err(Error::ControlTakenByHuman);
                    }
                    if *h.state.lock().await == SessionState::Reconfirming {
                        return Err(Error::ReconfirmingPending);
                    }
                    h.send_keys_auth.lock().unwrap().insert(client_id.clone());
                    // 授权后本次按键照常执行（逐次写入留痕）
                }
                // 人类输入优先：2s 内有人类输入 → 延迟排队
                let wait = {
                    let last = *h.last_human_input.lock().await;
                    match last {
                        Some(t) => HUMAN_INPUT_PRIORITY_WINDOW
                            .checked_sub(t.elapsed())
                            .unwrap_or_default(),
                        None => std::time::Duration::ZERO,
                    }
                };
                if !wait.is_zero() {
                    tokio::time::sleep(wait).await;
                }
                let _ = self.center.audit.append(
                    ctx,
                    "send_keys",
                    Some(&sid),
                    Some(keys),
                    serde_json::json!({}),
                    None,
                );
                h.channel
                    .write(&charset::encode(h.host.charset, keys))
                    .await
            }
        }
    }

    async fn wait_output(
        &self,
        _ctx: &Actor,
        sid: SessionId,
        opts: WaitOpts,
    ) -> Result<OutputChunk> {
        let h = self.get(&sid)?;
        let timeout_d = opts.timeout.unwrap_or(DEFAULT_WAIT_TIMEOUT);
        let quiet_ms = opts.quiet_ms.unwrap_or(DEFAULT_QUIET_MS);
        let re = match &opts.regex {
            Some(r) => Some(
                regex::Regex::new(r).map_err(|e| Error::InvalidInput(format!("bad regex: {e}")))?,
            ),
            None => None,
        };
        let deadline = tokio::time::Instant::now() + timeout_d;
        let (watermark, notify) = {
            let s = h.screen.lock().await;
            // 绝对水位（淘汰基数 + 存活长度）：deque 下标随环淘汰整体前滑，相对
            // 下标水位会把水位与队头之间从未消费的输出静默跳过——漏匹配 → 假
            // 超时（违背 ADR-7「有界环形缓冲杜绝丢块漏匹配」，十轮修复）。
            (s.lossless_abs(), s.lossless_notify())
        };
        loop {
            {
                let s = h.screen.lock().await;
                let text = s.text_since_abs(watermark);
                // 水位之前仍有存活前已淘汰 → 本次返回不完整（调用方可感知截断，
                // 不再恒 false 伪装无损）
                let truncated = s.lossless_evicted() > watermark;
                let matched = re.as_ref().map(|r| r.is_match(&text)).unwrap_or(false);
                if matched {
                    return Ok(OutputChunk {
                        text,
                        matched: true,
                        truncated_to_cap: truncated,
                    });
                }
                let quiet = std::time::Duration::from_millis(quiet_ms);
                let is_quiet = s
                    .tail_ts()
                    .map(|t| (chrono::Utc::now() - t).to_std().unwrap_or_default() >= quiet)
                    .unwrap_or(false);
                if is_quiet && !text.is_empty() {
                    return Ok(OutputChunk {
                        text,
                        matched: false,
                        truncated_to_cap: truncated,
                    });
                }
            }
            tokio::select! {
                _ = notify.notified() => {}
                _ = tokio::time::sleep(std::time::Duration::from_millis(50)) => {}
                _ = tokio::time::sleep_until(deadline) => return Err(Error::ExecTimeout),
            }
        }
    }

    async fn set_control(
        &self,
        ctx: &Actor,
        sid: SessionId,
        owner: ControlOwner,
        opts: ControlOpts,
    ) -> Result<TakeoverReport> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let h = self.get(&sid)?;
        match owner {
            ControlOwner::Human => h.takeover(opts).await,
            ControlOwner::Agent => h.handback().await,
        }
    }

    /// C2（DC2.2）：首次委托——人类把会话交 Agent 并附目标。内部走既有 handback
    /// 受控转换（接管/作废语义不变）+ 独立审计 session_delegated；取消对话框不产生
    /// 任何调用（无 cancel 路径依赖）。仅 Human 可调。
    async fn delegate_session(
        &self,
        ctx: &Actor,
        sid: SessionId,
        goal: Option<String>,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let h = self.get(&sid)?;
        h.handback().await?;
        if let Some(g) = &goal {
            *h.goal.lock().unwrap() = Some(g.clone());
        }
        let _ = self.center.audit.append(
            ctx,
            "session_delegated",
            Some(&sid),
            None,
            serde_json::json!({"goal_present": goal.is_some()}),
            None,
        );
        Ok(())
    }

    /// C3（DC3.3）：能力只读快照，任何 Actor 可查。
    async fn shell_capability(&self, _ctx: &Actor, sid: SessionId) -> Result<ShellCapability> {
        let h = self.get(&sid)?;
        let s = h.screen.lock().await;
        Ok(ShellCapability {
            integration_present: s.shell_integration_present(),
            prompt_ready: s.prompt_ready(),
            host_setting: h.host.shell_integration == Some(true),
        })
    }

    // ---- 传输 ----
    async fn upload(
        &self,
        ctx: &Actor,
        sid: SessionId,
        local: &Path,
        remote: &str,
        collision: Option<CollisionDecision>,
    ) -> Result<TransferHandle> {
        // ③ 记录发起（actor 在手）；结局由 transfer_finish 另记（按 transfer id 关联）
        let r = self
            .transfer(
                ctx,
                sid.clone(),
                local.to_path_buf(),
                remote.to_string(),
                true,
                collision,
                None,
            )
            .await;
        let (status, err) = record_outcome(&r);
        if let Ok(h) = self.get(&sid) {
            h.record_action(
                ctx,
                tinyssh_records::RecordKind::Transfer,
                &format!("upload {} → {}", local.display(), remote),
                status,
                None,
                None,
                None,
                serde_json::json!({ "transfer": r.as_ref().ok().map(|h| h.id.clone()), "error": err }),
            );
        }
        r
    }

    async fn download(
        &self,
        ctx: &Actor,
        sid: SessionId,
        remote: &str,
        local: &Path,
        collision: Option<CollisionDecision>,
    ) -> Result<TransferHandle> {
        let r = self
            .transfer(
                ctx,
                sid.clone(),
                local.to_path_buf(),
                remote.to_string(),
                false,
                collision,
                None,
            )
            .await;
        let (status, err) = record_outcome(&r);
        if let Ok(h) = self.get(&sid) {
            h.record_action(
                ctx,
                tinyssh_records::RecordKind::Transfer,
                &format!("download {} → {}", remote, local.display()),
                status,
                None,
                None,
                None,
                serde_json::json!({ "transfer": r.as_ref().ok().map(|h| h.id.clone()), "error": err }),
            );
        }
        r
    }

    async fn cancel_transfer(&self, _ctx: &Actor, t: TransferId) -> Result<()> {
        // 取句柄：终态幂等返回（重复点取消/晚到取消无害）；进行中 → Cancelling 可见
        // 再置位 token（传输循环尽快返回 Cancelled，终态由任务收尾统一落账）。
        let (cancel, sid) = {
            let reg = self.transfers.lock().unwrap();
            let e = reg
                .get(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status.is_terminal() {
                return Ok(());
            }
            (e.cancel.clone(), e.task.session_id.clone())
        };
        let _ = self.center.audit.append(
            &Actor::Human,
            "transfer_cancel",
            Some(&sid),
            None,
            serde_json::json!({ "transfer": t }),
            None,
        );
        self.transfer_apply(&t, |task| {
            if !task.status.is_terminal() {
                task.status = TransferStatus::Cancelling;
            }
        });
        cancel.cancel();
        Ok(())
    }

    /// C6/R34：冲突裁决提交（仅人类 UI；仅 AwaitingDecision 可调）。
    /// 乐观锁：revision 不匹配 → StaleDecision{当前 revision}（任务不因本次
    /// 提交推进）；重复提交/非待决态 → InvalidTransferState。生效 = 冲突通道
    /// 投递决定 + collision_decision 落账（revision+1 事件帧出），任务按唯一
    /// 发布决策表推进。
    async fn submit_collision_decision(
        &self,
        ctx: &Actor,
        t: TransferId,
        decision: CollisionDecision,
        expect_revision: u64,
    ) -> Result<TransferTask> {
        if !ctx.is_human() {
            // Agent 任务/调用方均不在此裁决（DF6.2：Agent 冲突走结构化错误）
            let state = self
                .transfers
                .lock()
                .unwrap()
                .get(&t)
                .map(|e| e.task.status)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            return Err(Error::InvalidTransferState { task_id: t, state });
        }
        let (snapshot, tx) = {
            let mut reg = self.transfers.lock().unwrap();
            let e = reg
                .get_mut(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status != TransferStatus::AwaitingDecision {
                return Err(Error::InvalidTransferState {
                    task_id: t,
                    state: e.task.status,
                });
            }
            if e.task.revision != expect_revision {
                return Err(Error::StaleDecision {
                    expect_revision: e.task.revision,
                });
            }
            let Some(tx) = e.decision_tx.take() else {
                return Err(Error::InvalidTransferState {
                    task_id: t,
                    state: e.task.status,
                });
            };
            e.task.collision_decision = Some(decision);
            e.task.revision += 1;
            let _ = self.transfer_tx.send(e.task.clone());
            (e.task.clone(), tx)
        };
        let _ = self.center.audit.append(
            &Actor::Human,
            "transfer_decision",
            Some(&snapshot.session_id),
            Some(&snapshot.dest),
            serde_json::json!({ "transfer": t, "decision": decision }),
            None,
        );
        // 投递失败=等待端已消失（取消竞窗）：任务终态已落，本次提交按过期处置
        if tx.send(decision).is_err() {
            return Err(Error::StaleDecision {
                expect_revision: snapshot.revision,
            });
        }
        Ok(snapshot)
    }

    /// C5/R34：人类 UI 显式作废过期决策卡。AwaitingDecision → 作废为 Cancelled
    ///（temp 确未提交即清，审计 transfer_decision_rejected）；否则幂等 no-op。
    async fn reject_expired_decision(&self, ctx: &Actor, t: TransferId) -> Result<()> {
        if !ctx.is_human() {
            let state = self
                .transfers
                .lock()
                .unwrap()
                .get(&t)
                .map(|e| e.task.status)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            return Err(Error::InvalidTransferState { task_id: t, state });
        }
        let sid = {
            let mut reg = self.transfers.lock().unwrap();
            let e = reg
                .get_mut(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status != TransferStatus::AwaitingDecision {
                return Ok(()); // 幂等：不在待决态即无卡可作废
            }
            e.decision_tx.take(); // 等待端收到通道关闭 → 作废收尾
            e.task.session_id.clone()
        };
        let _ = self.center.audit.append(
            &Actor::Human,
            "transfer_decision_rejected",
            Some(&sid),
            None,
            serde_json::json!({ "transfer": t }),
            None,
        );
        Ok(())
    }

    /// C6/R34：OutcomeUnknown 复核（仅人类 UI）。唯一绑定证据=journal verified
    /// 标记：true → Succeeded{verified}；false → 保持 OutcomeUnknown（同大小/
    /// temp 消失/摘要等单独不足以判定——契约明文；不自动重发/覆盖/清理）。
    async fn verify_transfer_outcome(&self, ctx: &Actor, t: TransferId) -> Result<TransferTask> {
        if !ctx.is_human() {
            let state = self
                .transfers
                .lock()
                .unwrap()
                .get(&t)
                .map(|e| e.task.status)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            return Err(Error::InvalidTransferState { task_id: t, state });
        }
        let (sid, now_verified) = {
            let reg = self.transfers.lock().unwrap();
            let e = reg
                .get(&t)
                .ok_or(Error::InvalidInput("transfer not found".into()))?;
            if e.task.status != TransferStatus::OutcomeUnknown {
                return Err(Error::InvalidTransferState {
                    task_id: t,
                    state: e.task.status,
                });
            }
            (e.task.session_id.clone(), e.verified)
        };
        let journal = self.center.vault.transfer_journal_get(&t)?;
        let verified = now_verified || journal.map(|(_, v)| v).unwrap_or(false);
        let now = now_unix();
        if verified {
            // 「已确认提交归成功」——journal 证据绑定本次发布（发布原语成功后落账）
            {
                let mut reg = self.transfers.lock().unwrap();
                if let Some(e) = reg.get_mut(&t) {
                    e.verified = true; // 与 journal 同步（restart 场景 journal 已为 true）
                }
            }
            self.transfer_apply(&t, |task| {
                task.status = TransferStatus::Succeeded;
                task.error = None;
                if task.finished_at.is_none() {
                    task.finished_at = Some(now);
                }
            });
            let _ = self.center.audit.append(
                &Actor::Human,
                "transfer_outcome_verified",
                Some(&sid),
                None,
                serde_json::json!({ "transfer": t, "verified": true }),
                None,
            );
            // 十轮：已确认提交 → temp 冗余可清（与重启恢复 Succeeded{verified} 同
            // 口径）——上传=远端 temp（会话在场才清）；下载=本地 temp。顺带清重启
            // 登记的旧 temp。
            if let Ok(h) = self.get(&sid) {
                Self::drain_pending_remote_temps(self, &h).await;
                let task = self
                    .transfers
                    .lock()
                    .unwrap()
                    .get(&t)
                    .map(|e| e.task.clone());
                if let Some(task) = task {
                    if let Some(temp) = Self::remote_temp_of(&h, &task).await {
                        if let Err(e) = h.channel.remove_file(&temp).await {
                            let _ = self.center.audit.append(
                                &Actor::Human,
                                "transfer_temp_clean_failed",
                                Some(&sid),
                                Some(&temp),
                                serde_json::json!({"transfer": t, "error": e.to_string()}),
                                None,
                            );
                        }
                    } else if task.kind == TransferKind::Download {
                        Self::cleanup_local_temp(&task);
                    }
                }
            }
        } else {
            // 无绑定证据：保持未知（journal 行保持 Committing/verified=false 编码，
            // 重启恢复面继续可见；本次仅刷新复核说明，revision+1 事件帧出）
            {
                let mut reg = self.transfers.lock().unwrap();
                if let Some(e) = reg.get_mut(&t) {
                    e.task.error = Some(
                        "重新核实：无绑定证据（verified=false），保持结果未知——temp 与恢复资料保留"
                            .into(),
                    );
                    e.task.revision += 1;
                    let snapshot = e.task.clone();
                    let _ = self.transfer_tx.send(snapshot.clone());
                }
            }
            let _ = self.center.audit.append(
                &Actor::Human,
                "transfer_outcome_reverify",
                Some(&sid),
                None,
                serde_json::json!({ "transfer": t, "verified": false }),
                None,
            );
        }
        let reg = self.transfers.lock().unwrap();
        reg.get(&t)
            .map(|e| e.task.clone())
            .ok_or(Error::InvalidInput("transfer not found".into()))
    }

    // C5（§547）：注册表全量快照（创建倒序）。事件可丢，查询是权威对账面。
    // 稳定轮：随查询顺带收最旧终态条目（TRANSFER_TERMINAL_KEEP），注册表不再只进不出。
    async fn list_transfers(&self, _ctx: &Actor) -> Result<Vec<TransferTask>> {
        let mut reg = self.transfers.lock().unwrap();
        Self::gc_transfers_terminal(&mut reg, TRANSFER_TERMINAL_KEEP);
        let mut v: Vec<TransferTask> = reg.values().map(|e| e.task.clone()).collect();
        v.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
        Ok(v)
    }

    /// C5/R35：失败重试（编排面同 transfer；见 retry_transfer 文档）。
    async fn retry_transfer(&self, ctx: &Actor, task_id: TransferId) -> Result<TransferHandle> {
        SessionManager::retry_transfer(self, ctx, &task_id).await
    }

    // 人类浏览远端目录（FR-7）：只读、不经审批、不入审计（浏览非动作）；
    // Agent 无此入口（MCP 无 list 工具——上传下载仍走 upload/download 必审口径）
    async fn sftp_list(&self, ctx: &Actor, sid: SessionId, path: &str) -> Result<Vec<DirEntryS>> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_list 仅人类浏览入口".into()));
        }
        let h = self.get(&sid)?;
        h.channel.list_dir(path).await
    }

    // C4（R30）：路径规范化（canonical path / 初始目录）。Human 浏览口径同 sftp_list。
    async fn sftp_resolve_path(
        &self,
        ctx: &Actor,
        sid: SessionId,
        path: Option<String>,
    ) -> Result<PathResolved> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput(
                "sftp_resolve_path 仅人类浏览入口".into(),
            ));
        }
        let h = self.get(&sid)?;
        h.channel.resolve_path(path.as_deref()).await
    }

    // C4（R30）：条目元数据（kind/symlink/未知字段）。Human 浏览口径同 sftp_list。
    async fn sftp_stat(&self, ctx: &Actor, sid: SessionId, path: String) -> Result<EntryStat> {
        // R34：Agent 放行（只读元数据）——DF6.2 MCP collision=fail 预检结构化
        // ConflictDetected 需目标 stat；浏览面（sftp_list）仍仅人类（R30 语义不变）
        let h = self.get(&sid)?;
        let st = h.channel.stat_entry(&path).await?;
        if !ctx.is_human() {
            let _ = self.center.audit.append(
                ctx,
                "sftp_stat",
                Some(&sid),
                Some(&path),
                serde_json::json!({ "remote": path }),
                None,
            );
        }
        Ok(st)
    }

    // #29 文件管理：删除条目。人类专属入口（UI 二次确认后才到这里）；按 lstat
    // 种类分流——目录走**不递归** rmdir（非空即失败），文件/链接/其他走 remove_file
    // （删链接本身，绝不跟随目标误删目录）。破坏性动作入审计（只读浏览面不入）。
    async fn sftp_delete(&self, ctx: &Actor, sid: SessionId, path: String) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_delete 仅人类文件管理入口".into()));
        }
        let h = self.get(&sid)?;
        let st = h.channel.stat_entry(&path).await?;
        let is_dir = st.kind == Some(session_api::EntryKind::Dir);
        let r = if is_dir {
            h.channel.remove_dir(&path).await
        } else {
            h.channel.remove_file(&path).await
        };
        let _ = self.center.audit.append(
            ctx,
            "sftp_delete",
            Some(&sid),
            Some(&path),
            serde_json::json!({ "path": path, "is_dir": is_dir, "ok": r.is_ok() }),
            None,
        );
        r
    }

    // #29 文件管理：同目录重命名（no-clobber）。new_name 是基名——显式拒绝路径
    // 分隔符与 . / ..，不借改名做路径穿越；目标路径由服务端父目录拼出，前端不猜。
    async fn sftp_rename(
        &self,
        ctx: &Actor,
        sid: SessionId,
        path: String,
        new_name: String,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_rename 仅人类文件管理入口".into()));
        }
        let n = new_name.trim();
        if n.is_empty() || n == "." || n == ".." || n.contains('/') || n.contains('\\') {
            return Err(Error::InvalidInput(format!("新名称无效：{new_name}")));
        }
        let h = self.get(&sid)?;
        let sep = h.channel.path_separator();
        let trimmed = trim_path_end(&path, sep);
        let (dir, old) = split_path_child(trimmed, sep)
            .ok_or_else(|| Error::InvalidInput(format!("路径无效：{path}")))?;
        if old == n {
            return Err(Error::InvalidInput("新名称与原名称相同".into()));
        }
        let to = join_path_segment(dir, sep, n);
        let r = h.channel.rename_entry(trimmed, &to).await;
        let _ = self.center.audit.append(
            ctx,
            "sftp_rename",
            Some(&sid),
            Some(trimmed),
            serde_json::json!({ "from": trimmed, "to": to, "ok": r.is_ok() }),
            None,
        );
        r
    }

    // #29 文件管理：在 dir 下新建文件夹（不递归、no-clobber）。name 是基名——与
    // 重命名同一套校验（显式拒绝空名、. / .. 与路径分隔符，不借建目录做路径穿越）。
    // 目标路径由当前目录拼出，dir 须为绝对路径（相对路径会落到进程/SFTP 初始目录，
    // 不是用户看到的那一层）。写入动作入审计。
    async fn sftp_mkdir(
        &self,
        ctx: &Actor,
        sid: SessionId,
        dir: String,
        name: String,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidInput("sftp_mkdir 仅人类文件管理入口".into()));
        }
        let n = name.trim();
        if n.is_empty() || n == "." || n == ".." || n.contains('/') || n.contains('\\') {
            return Err(Error::InvalidInput(format!("文件夹名称无效：{name}")));
        }
        // dir 须为绝对路径：POSIX 以 `/` 开头；本机 Windows 会话的目录是 canonicalize
        // 给出的 `\\?\C:\…` 形态（盘符 `C:\`、UNC `\\server\share` 同理），同样算绝对。
        // 只带盘符的 `C:foo` 是「C 盘当前目录」下的相对路径，照拒。
        let b = dir.as_bytes();
        let drive_abs = b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && matches!(b[2], b'/' | b'\\');
        if !(dir.starts_with('/') || dir.starts_with(r"\\") || drive_abs) {
            return Err(Error::InvalidInput(format!("路径无效：{dir}")));
        }
        let h = self.get(&sid)?;
        // 路径语法属于通路（远端恒 POSIX，本机随平台）：分隔符向通道要，基名是单段
        // 字面量，直接接在目录后面
        let sep = h.channel.path_separator();
        let base = dir.trim_end_matches(['/', sep]);
        let to = if base.is_empty() {
            format!("{sep}{n}")
        } else {
            format!("{base}{sep}{n}")
        };
        let r = h.channel.make_dir(&to).await;
        let _ = self.center.audit.append(
            ctx,
            "sftp_mkdir",
            Some(&sid),
            Some(&to),
            serde_json::json!({ "path": to, "ok": r.is_ok() }),
            None,
        );
        r
    }

    // ---- 端口转发（FR-8，T42/T44）：人类直建；Agent 经逐段审批（V1 收口）；
    // 查询任何 Actor 可用（PRD「MCP 可查询状态」）。转发是持续存在的动作，审计留痕。----
    async fn list_forwards(&self, _ctx: &Actor, sid: SessionId) -> Result<Vec<ForwardInfo>> {
        let h = self.get(&sid)?;
        h.channel.list_forwards().await
    }

    async fn start_forward(
        &self,
        ctx: &Actor,
        sid: SessionId,
        spec: ForwardSpec,
    ) -> Result<ForwardId> {
        let h = self.get(&sid)?;
        // 审计可核对性（复核低-5）：forward_start 事件挂 approval_id（与 exec 同款）；
        // 人类直建时为 None
        let mut approval_id: Option<String> = None;
        if let Actor::Agent { client_id } = ctx {
            // C9（R43）：协作 admission——停用期间拒绝外部 Agent 新开隧道（副作用前）；
            // 内置 Agent 不受 MCP 协作门约束。
            self.center.admit_agent(client_id)?;
            // 接管期间 Agent 不得新开隧道（复核低-6，与 exec 的 ControlTakenByHuman 同语义）
            if *h.owner.lock().await == ControlOwner::Human {
                return Err(Error::ControlTakenByHuman);
            }
            // Agent 建隧道 = 网络暴露面（T44 V1 收口）：与 exec/传输同款逐段审批，
            // 单段即转发描述本身；拒绝/超时/接管作废由 wait_approval 语义统一处理
            let desc = SessionManager::forward_desc(&spec);
            let eval = tinyssh_approval::Evaluation {
                verdict: tinyssh_approval::SegmentVerdict::NeedsApproval,
                segments: vec![SegmentReport {
                    segment: desc.clone(),
                    verdict: "pending: 端口转发（建立网络隧道）".into(),
                }],
            };
            let (trace, edited) = h
                .wait_approval(
                    ctx,
                    client_id,
                    &"forward_start".to_string(),
                    &desc,
                    &eval,
                    false,
                    false,
                    None,
                    CancellationToken::new(),
                )
                .await?;
            approval_id = trace.approval_id;
            // 编辑后批准不支持（复核中-2，复审②统一拦截）：ForwardSpec 无法从人类
            // 编辑后的中文描述回解——出现编辑即拒绝，审计不会出现「记了 edited、
            // 实建原始」的失真
            SessionManager::reject_edited_approval(&edited, &desc, "端口转发审批")?;
            // 审批等待期间会话被关闭的极窄竞窗（复核中-1 双保险；主修在 close_session
            // 作废待决卡）：close 与 decide 并发时卡已生效、bind 仍会执行——此处复查
            if !self.sessions.lock().unwrap().contains_key(&sid) {
                return Err(Error::SessionNotFound);
            }
        }
        let fid = h.channel.start_forward(spec.clone()).await?;
        let _ = h.center.audit.append(
            ctx,
            "forward_start",
            Some(&sid),
            None,
            serde_json::json!({ "forward": fid, "spec": spec }),
            approval_id.as_deref(),
        );
        Ok(fid)
    }

    async fn stop_forward(&self, ctx: &Actor, sid: SessionId, fid: ForwardId) -> Result<()> {
        let h = self.get(&sid)?;
        let mut approval_id: Option<String> = None;
        if let Actor::Agent { client_id } = ctx {
            // C9（R43）：协作 admission——停用期间拒绝外部 Agent 转发调用（含停止）；
            // 内置 Agent 不受 MCP 协作门约束。
            self.center.admit_agent(client_id)?;
            // 接管期间 Agent 不得停隧道（复核低-6；停隧道可能断生产链路，人类主权）
            if *h.owner.lock().await == ControlOwner::Human {
                return Err(Error::ControlTakenByHuman);
            }
            // 停隧道可能断生产链路：Agent 同样走审批（人类停转发放行，风险自担）。
            // 卡面 command 加「停止」前缀（复核低-5）：与建卡的 desc 同源文本在
            // 审批时间线上不可区分建/停
            let current = h.channel.list_forwards().await?;
            let desc = match current.iter().find(|f| f.id == fid) {
                Some(f) => format!("停止 {}", SessionManager::forward_desc(&f.spec)),
                None => format!("停止端口转发 {fid}"),
            };
            let eval = tinyssh_approval::Evaluation {
                verdict: tinyssh_approval::SegmentVerdict::NeedsApproval,
                segments: vec![SegmentReport {
                    segment: desc.clone(),
                    verdict: "pending: 停止端口转发（可能中断链路）".into(),
                }],
            };
            let (trace, edited) = h
                .wait_approval(
                    ctx,
                    client_id,
                    &"forward_stop".to_string(),
                    &desc,
                    &eval,
                    false,
                    false,
                    None,
                    CancellationToken::new(),
                )
                .await?;
            approval_id = trace.approval_id;
            SessionManager::reject_edited_approval(&edited, &desc, "停止端口转发审批")?;
        }
        h.channel.stop_forward(&fid).await?;
        let _ = h.center.audit.append(
            ctx,
            "forward_stop",
            Some(&sid),
            None,
            serde_json::json!({ "forward": fid }),
            approval_id.as_deref(),
        );
        Ok(())
    }

    // ---- 审批 ----
    async fn list_approvals(&self, _ctx: &Actor, f: ApprovalFilter) -> Result<Vec<ApprovalItem>> {
        // R42（§6.7）「可用目的」按会话**当前**目标投影：人类在请求之后补写任务目标，
        // 复核时也应看得到（目的缺失就是缺失，不拿旧快照冒充当前意图）。
        let goals: HashMap<SessionId, Option<String>> = self
            .sessions
            .lock()
            .unwrap()
            .iter()
            .map(|(sid, h)| (sid.clone(), h.goal.lock().unwrap().clone()))
            .collect();
        let items = self.center.items.lock().unwrap();
        Ok(items
            .values()
            .filter(|it| {
                f.session_id
                    .as_ref()
                    .map(|s| &it.session_id == s)
                    .unwrap_or(true)
                    && f.agent_id
                        .as_ref()
                        .map(|a| &it.agent_id == a)
                        .unwrap_or(true)
                    && (!f.pending_only || it.status == ApprovalStatus::Pending)
            })
            .map(|it| {
                let mut out = it.clone();
                // 严格按会话**当前**目标投影：会话已不在列表（已关闭）则无当前目标 → 明确缺失，
                // 不拿创建期快照冒充当前意图。
                out.purpose = goals.get(&it.session_id).cloned().flatten();
                out
            })
            .collect())
    }

    fn subscribe_approvals(&self) -> broadcast::Receiver<ApprovalEvent> {
        self.center.approvals_tx.subscribe()
    }

    fn subscribe_forwards(&self) -> broadcast::Receiver<session_api::ForwardEvent> {
        self.center.forwards_tx.subscribe()
    }

    async fn decide_approval(&self, ctx: &Actor, id: ApprovalId, d: Decision) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let status = self.center.vault.approval_status(&id)?;
        if matches!(status, Some(ApprovalStatus::Voided)) {
            return Err(Error::InvalidInput(
                "审批已作废（接管或会话关闭），不可再生效".into(),
            ));
        }
        let tx = self.center.decisions.lock().unwrap().remove(&id);
        match tx {
            Some(tx) => {
                // 审计必须自证「实际放行了什么」：编辑后批准以 edited 文本为准，
                // 否则时间线上只有「审批决定」四个字，追责时无从核对（PV R1）。
                let item = self.center.items.lock().unwrap().get(&id).cloned();
                let (sid, cmd, decision_key) = match &d {
                    Decision::Approve => (
                        item.as_ref().map(|i| i.session_id.clone()),
                        item.as_ref().map(|i| i.command.clone()),
                        "approve",
                    ),
                    Decision::ApproveEdited(c) => (
                        item.as_ref().map(|i| i.session_id.clone()),
                        Some(c.clone()),
                        "approve_edited",
                    ),
                    // 拒绝同样自证「拒的是什么」：审计留痕对称（五人走查·陈工）——
                    // 只有批准带命令全文而拒绝不带，追责时无法核对被拒内容
                    Decision::Deny => (
                        item.as_ref().map(|i| i.session_id.clone()),
                        item.as_ref().map(|i| i.command.clone()),
                        "deny",
                    ),
                };
                let _ = self.center.audit.append(
                    ctx,
                    "approval_decision",
                    sid.as_deref(),
                    cmd.as_deref(),
                    serde_json::json!({"decision": decision_key}),
                    Some(&id),
                );
                tx.send(DecisionMsg::Decide(d))
                    .map_err(|_| Error::Storage("decision receiver dropped".into()))
            }
            None => Err(Error::InvalidInput(
                "no pending approval with this id".into(),
            )),
        }
    }

    /// 「批准并记住」（审批减摩擦①）：只写 vault 策略，不动卡、不发决定——
    /// 决定仍走 decide_approval。策略在 Agent 下次 exec 时由 exec 入口刷新进引擎，
    /// 因此这里无需触碰 ApprovalEngine。
    async fn remember_approval(
        &self,
        ctx: &Actor,
        id: ApprovalId,
        scope: RememberScope,
    ) -> Result<Vec<String>> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let item = self.center.items.lock().unwrap().get(&id).cloned();
        let item = item.ok_or_else(|| Error::InvalidInput("no such approval".into()))?;
        let scope_tag = match &scope {
            RememberScope::Ttl { minutes } => format!("ttl_{minutes}m"),
            RememberScope::Persistent { .. } => "persistent".to_string(),
        };
        let mut written = Vec::new();
        match scope {
            RememberScope::Ttl { minutes } => {
                let minutes = minutes.clamp(1, 24 * 60);
                // 只记未命中段（已命中 allow/TTL 的段重复记忆是噪音）；空报告退整条命令
                let segs: Vec<String> = if item.segment_report.is_empty() {
                    vec![item.command.trim().to_string()]
                } else {
                    item.segment_report
                        .iter()
                        .filter(|s| s.verdict.starts_with("pending:"))
                        .map(|s| s.segment.clone())
                        .collect()
                };
                if segs.is_empty() {
                    return Err(Error::InvalidInput(
                        "卡上没有待审段（全部已命中放行规则），无需记忆".into(),
                    ));
                }
                let expires = chrono::Utc::now() + chrono::Duration::minutes(i64::from(minutes));
                for seg in segs {
                    self.center
                        .vault
                        .add_ttl_window(&item.agent_id, &seg, expires)?;
                    written.push(seg);
                }
            }
            RememberScope::Persistent { pattern } => {
                let pattern = pattern.trim();
                if pattern.is_empty() || pattern.len() > 512 {
                    return Err(Error::InvalidInput("pattern 为空或超长（>512）".into()));
                }
                self.center
                    .vault
                    .add_allow_pattern(&item.agent_id, pattern, "审批卡快捷放行")?;
                written.push(pattern.to_string());
            }
        }
        let _ = self.center.audit.append(
            ctx,
            "approval_remember",
            Some(&item.session_id),
            Some(&item.command),
            serde_json::json!({"scope": scope_tag, "patterns": written}),
            Some(&id),
        );
        Ok(written)
    }

    // ---- 执行记录（③）----

    async fn query_records(
        &self,
        ctx: &Actor,
        mut f: tinyssh_records::RecordFilter,
    ) -> Result<Vec<tinyssh_records::RecordEvent>> {
        // 权限边界在查询面强制：Agent 恒只见自己的记录（不信任调用方传的过滤）
        if let Actor::Agent { client_id } = ctx {
            f.agent_id = Some(client_id.clone());
        }
        self.center
            .records
            .query(&f)
            .map_err(|e| Error::Storage(format!("records query: {e}")))
    }

    async fn export_records(
        &self,
        ctx: &Actor,
        f: tinyssh_records::RecordFilter,
        to: &Path,
    ) -> Result<u64> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let n = self
            .center
            .records
            .export_jsonl(&f, to)
            .map_err(|e| Error::Storage(format!("records export: {e}")))?;
        // 明文导出是敏感动作：审计留痕（导到哪、导了多少、按什么过滤）
        let _ = self.center.audit.append(
            ctx,
            "records_export",
            None,
            None,
            serde_json::json!({
                "to": to.display().to_string(),
                "count": n,
                "agent_id": f.agent_id,
                "kind": f.kind,
            }),
            None,
        );
        Ok(n)
    }

    // ---- 自主模式（②）----

    async fn set_autonomy(
        &self,
        ctx: &Actor,
        agent_id: AgentClientId,
        enable: bool,
        ttl_minutes: Option<u32>,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let mut g = self.center.autonomy.lock().unwrap();
        if enable {
            let expires = ttl_minutes.map(|m| {
                let m = m.clamp(1, 24 * 60);
                chrono::Utc::now() + chrono::Duration::minutes(i64::from(m))
            });
            g.insert(agent_id.clone(), expires);
        } else {
            g.remove(&agent_id);
        }
        drop(g);
        // 审批模型变更必须留痕（谁何时给的/收了什么权限）
        let _ = self.center.audit.append(
            ctx,
            "autonomy_set",
            None,
            None,
            serde_json::json!({"agent": agent_id, "enable": enable, "ttl_minutes": ttl_minutes}),
            None,
        );
        Ok(())
    }

    async fn autonomy_list(&self, ctx: &Actor) -> Result<Vec<AutonomyGrant>> {
        let g = self.center.autonomy.lock().unwrap();
        let now = chrono::Utc::now();
        let mut out: Vec<AutonomyGrant> = g
            .iter()
            .filter(|(_, exp)| exp.map_or(true, |e| e > now))
            .map(|(a, e)| AutonomyGrant {
                agent_id: a.clone(),
                expires_at: *e,
            })
            .collect();
        drop(g);
        if let Actor::Agent { client_id } = ctx {
            out.retain(|gr| &gr.agent_id == client_id);
        }
        Ok(out)
    }

    // ---- 主机指纹门（路线图⑤ TOFU）----
    async fn pending_host_keys(&self, _ctx: &Actor) -> Result<Vec<PendingHostKey>> {
        Ok(self
            .center
            .hk_pending
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect())
    }

    fn subscribe_host_keys(&self) -> broadcast::Receiver<PendingHostKey> {
        self.center.hk_tx.subscribe()
    }

    async fn decide_host_key(&self, ctx: &Actor, id: &str, accept: bool) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let tx = self.center.hk_decisions.lock().unwrap().remove(id);
        let item = self.center.hk_pending.lock().unwrap().remove(id);
        match (tx, item) {
            (Some(tx), Some(item)) => {
                let _ = self.center.audit.append(
                    ctx, "host_key_decision", None, Some(&item.host_name),
                    serde_json::json!({"accept": accept, "issue": format!("{:?}", item.issue), "fingerprint": item.fingerprint}), None);
                tx.send(accept)
                    .map_err(|_| Error::Storage("host key gate receiver dropped".into()))
            }
            _ => Err(Error::InvalidInput(
                "no pending host key with this id".into(),
            )),
        }
    }

    // ---- 2FA 人工应答门（路线图⑩）----
    async fn pending_auth_prompts(&self, _ctx: &Actor) -> Result<Vec<PendingAuthPrompt>> {
        Ok(self
            .center
            .ap_pending
            .lock()
            .unwrap()
            .values()
            .map(|(item, _)| item.clone())
            .collect())
    }

    fn subscribe_auth_prompts(&self) -> broadcast::Receiver<PendingAuthPrompt> {
        self.center.ap_tx.subscribe()
    }

    async fn answer_auth_prompt(&self, ctx: &Actor, id: &str, answer: &str) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let (item, tx) = self
            .center
            .ap_pending
            .lock()
            .unwrap()
            .remove(id)
            .ok_or_else(|| Error::InvalidInput("no pending auth prompt with this id".into()))?;
        // 空串 = 取消：oneshot 关闭让 gate 返回 None；非空送应答
        if answer.is_empty() {
            let _ = self.center.audit.append(
                ctx,
                "auth_prompt_answered",
                None,
                Some(&item.host_name),
                serde_json::json!({"id": item.id, "cancelled": true}),
                None,
            );
            drop(tx);
            Ok(())
        } else {
            tx.send(answer.to_string())
                .map_err(|_| Error::Storage("auth prompt gate receiver dropped".into()))
        }
    }

    // ---- 审计 ----
    async fn query_audit(&self, _ctx: &Actor, f: AuditFilter) -> Result<AuditPage> {
        self.center.audit.query(&f)
    }

    async fn export_audit(&self, _ctx: &Actor, f: AuditFilter, to: &Path) -> Result<()> {
        self.center.audit.export(&f, to)?;
        Ok(())
    }

    // ---- 简报 ----
    async fn get_session_brief(&self, _ctx: &Actor, sid: SessionId) -> Result<SessionBrief> {
        let h = self.get(&sid)?;
        Ok(brief::compute(&h).await)
    }

    // ---- 命令块（FR-10 V2 / P1-b：块面板与交接引用块的数据面）----
    async fn read_blocks(
        &self,
        _ctx: &Actor,
        sid: SessionId,
        limit: u32,
    ) -> Result<Vec<BlockInfo>> {
        let h = self.get(&sid)?;
        let s = h.screen.lock().await;
        // 上限截断：面板/交接用不到更多；200 条天花板防误传大值拖序列化
        let n = limit.clamp(1, 200) as usize;
        Ok(s.blocks
            .last_blocks(n)
            .into_iter()
            .map(|b| BlockInfo {
                command: b.command.clone(),
                start: b.start,
                end: b.end,
                exit_code: b.exit_code,
                source: b.source.describe(),
                exec_id: b.exec_id.clone(),
                // 块输出文本（采集窗在 term-core Screen 内已保尾 8KB，这里直通；
                // 空串 = 无输出源/空输出，如实透传不虚构）
                output: b.output.clone(),
                output_truncated: b.output_truncated,
            })
            .collect())
    }

    // ---- P2-b 输出触发器（人类专属：规则能自动请求键序发送，Agent 无权）----
    async fn read_triggers(&self, ctx: &Actor) -> Result<Vec<TriggerRule>> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        match self
            .center
            .vault
            .get_setting(session_api::TRIGGERS_KV_KEY)?
        {
            None => Ok(Vec::new()),
            Some(raw) => serde_json::from_str(&raw)
                .map_err(|e| Error::InvalidInput(format!("触发器配置损坏（重存即可修复）：{e}"))),
        }
    }

    async fn save_triggers(
        &self,
        ctx: &Actor,
        rules: Vec<TriggerRule>,
    ) -> Result<Vec<TriggerRule>> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        // 校验+归一+编译快照热更（任一规则非法即整体拒绝，旧快照不动）
        let norm = self.center.triggers.lock().unwrap().set_rules(rules)?;
        self.center.vault.set_setting(
            session_api::TRIGGERS_KV_KEY,
            &serde_json::to_string(&norm)
                .map_err(|e| Error::Storage(format!("serialize triggers: {e}")))?,
        )?;
        let _ = self.center.audit.append(
            ctx,
            "triggers_saved",
            None,
            None,
            serde_json::json!({
                "count": norm.len(),
                "send_actions": norm.iter().filter(|r| r.action == TriggerAction::SendKeys).count(),
            }),
            None,
        );
        Ok(norm)
    }

    // ---- 任务目标/交接留言（R9：人类→Agent 委托入口）----
    async fn set_session_goal(
        &self,
        ctx: &Actor,
        sid: SessionId,
        goal: Option<String>,
    ) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let h = self.get(&sid)?;
        // 空串归一 None（清除语义）
        let goal = goal.and_then(|g| {
            let t = g.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        });
        *h.goal.lock().unwrap() = goal.clone();
        let _ = self.center.audit.append(
            ctx,
            "goal_set",
            Some(&sid),
            goal.as_deref(),
            serde_json::json!({ "cleared": goal.is_none() }),
            None,
        );
        h.note_transition(match &goal {
            Some(_) => "人类更新任务目标（Agent 读简报可见）",
            None => "人类清除任务目标",
        })
        .await;
        Ok(())
    }

    // ---- C9（R43）协作启用生命周期 ----
    async fn collab_status(&self, ctx: &Actor) -> Result<CollabStatus> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let (state, generation) = {
            let g = self.center.collab.lock().unwrap();
            (g.state, g.generation)
        };
        let configured_agents = self
            .center
            .vault
            .list_agents()
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, _, revoked)| revoked.is_none())
            .count();
        let pending = {
            let items = self.center.items.lock().unwrap();
            items
                .values()
                .filter(|it| it.status == ApprovalStatus::Pending)
                .count()
        };
        let agent_owned = self.count_agent_owned().await;
        Ok(CollabStatus {
            state,
            generation,
            configured_agents,
            active_requests: pending + agent_owned,
            // 仅 Enabled 才对外播报端点地址；停用/停用中/停用失败一律空串
            //（不让「未启动」被误读为可用监听）。
            endpoint: if state == CollabState::Enabled {
                self.mcp_endpoint()
            } else {
                String::new()
            },
        })
    }

    async fn collab_disable_preview(&self, ctx: &Actor) -> Result<DisableImpact> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let pending = {
            let items = self.center.items.lock().unwrap();
            items
                .values()
                .filter(|it| it.status == ApprovalStatus::Pending)
                .count()
        };
        let configured_agents = self
            .center
            .vault
            .list_agents()
            .unwrap_or_default()
            .into_iter()
            .filter(|(_, _, revoked)| revoked.is_none())
            .count();
        Ok(DisableImpact {
            agent_owned_sessions: self.count_agent_owned().await,
            pending_approvals: pending,
            configured_agents,
        })
    }

    async fn collab_disable(&self, ctx: &Actor) -> Result<DisableReport> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        // 1. 原子封 admission + 递增代次（先封新请求，再收敛存量——不等待逐个接管）
        let gen = {
            let mut g = self.center.collab.lock().unwrap();
            if g.state == CollabState::Disabled {
                return Ok(DisableReport::default());
            }
            g.state = CollabState::Disabling;
            g.generation += 1;
            g.generation
        };
        // 2. 作废全部尚未开始的请求（含无 session 的 create_session、已批准未执行、
        //    排队传输/转发），留痕且不可复活
        let voided = self.void_all_pending("collab_disabled");
        // 3. 所有 Agent 持有会话转回 Human（不停止运行中任务）
        let converted = self.convert_agent_sessions_to_human().await;
        // 4. 持久化期望态=关闭（重启后仍停用）
        let _ = self.center.vault.set_collab_enabled(false);
        let _ = self.center.audit.append(
            ctx,
            "collab_disabled",
            None,
            None,
            serde_json::json!({"generation": gen, "voided": voided, "converted": converted}),
            None,
        );
        Ok(DisableReport {
            voided_approvals: voided,
            converted_sessions: converted,
        })
    }

    async fn collab_mark_endpoint_stopped(&self, ctx: &Actor) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        let mut g = self.center.collab.lock().unwrap();
        if g.state == CollabState::Disabling {
            g.state = CollabState::Disabled;
        }
        Ok(())
    }

    async fn collab_mark_disable_failed(&self, ctx: &Actor, reason: String) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        {
            let mut g = self.center.collab.lock().unwrap();
            if g.state == CollabState::Disabling {
                g.state = CollabState::DisableFailed;
            }
        }
        let _ = self.center.audit.append(
            ctx,
            "collab_disable_failed",
            None,
            None,
            serde_json::json!({"reason": reason}),
            None,
        );
        Ok(())
    }

    async fn collab_enable(&self, ctx: &Actor) -> Result<()> {
        if !ctx.is_human() {
            return Err(Error::InvalidActor);
        }
        {
            let mut g = self.center.collab.lock().unwrap();
            if g.state == CollabState::Enabled {
                return Ok(());
            }
            // 仅当旧停用处理已收敛（Disabled）方可重开；Disabling（收敛中）与
            // DisableFailed（收敛失败）都**未收敛**，不得重开——§9「由核心确认旧
            // 停用处理已收敛再重新开启 gate」。DisableFailed 请先「重试停用收敛」
            // （再次 collab_disable），收敛为 Disabled 后再启用。
            if g.state != CollabState::Disabled {
                return Err(Error::InvalidInput("停用处理尚未收敛，无法重新启用".into()));
            }
            g.state = CollabState::Enabled;
            g.generation += 1;
        }
        let _ = self.center.vault.set_collab_enabled(true);
        let _ = self.center.audit.append(
            ctx,
            "collab_enabled",
            None,
            None,
            serde_json::json!({}),
            None,
        );
        Ok(())
    }
}

impl SessionManager {
    fn get(&self, sid: &str) -> Result<Arc<SessionHandle>> {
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
        n
    }

    /// 手动重连（GUI「重连」按钮；不在 SessionApi/MCP 面——断线恢复是人的基础设施动作）。
    /// 前置：会话处于 Disconnected（pump 已退出，自动重连耗尽或本地 shell 已死）。
    /// 与自动重连同构，但泵已不在：先订阅（broadcast 不因重连更换，UI 既有订阅继续有效）
    /// → 重建传输（SSH 原地重连保留 TOFU 指纹；本地重启新 shell）→ 重启泵 → 现场重置 → 重注入。
    pub async fn reconnect_session(&self, sid: &str) -> Result<()> {
        let h = self.get(sid)?;
        {
            let st = *h.state.lock().await;
            match st {
                SessionState::Disconnected => {
                    *h.state.lock().await = SessionState::Reconnecting;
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
        let mut last_err = None;
        // R04：与自动重连共用同一调度（默认 5 次 / 1-2-4-8s）。手动是用户明示的
        // 重试意图，不加抖动、也不因 retry_stop 提前退出（那是自动循环的停止键）。
        let plan = h.reconnect_plan.lock().unwrap().clone();
        let max = plan.max_attempts.max(1);
        for attempt in 1..=max {
            h.emit_state(SessionState::Reconnecting, Some(attempt), Some(max), None)
                .await;
            match h.channel.reconnect().await {
                Ok(()) => {
                    last_err = None;
                    break;
                }
                Err(e) => {
                    tracing::warn!(session = %sid, attempt, "manual reconnect: {e}");
                    // 认证失败/指纹拒绝重试无意义（与自动路同一判定）
                    let non_retryable = matches!(e, Error::AuthFailed | Error::HostKeyRejected(_));
                    last_err = Some(e);
                    if non_retryable {
                        break;
                    }
                    if attempt < max {
                        tokio::time::sleep(std::time::Duration::from_millis(
                            plan.delay_ms(attempt),
                        ))
                        .await;
                    }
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
        h.reset_scene_after_reconnect().await;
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
        let _ = self.center.audit.append(
            &Actor::Human,
            "session_reconnect",
            Some(sid),
            None,
            serde_json::json!({}),
            None,
        );
        Ok(())
    }

    /// R26（§6.4「可停止重试」）：置停止旗标，自动重连循环在下一检查点（≤250ms）
    /// 落 Disconnected。幂等：不在重连期调用是合法 no-op（旗标复位由新断线周期
    /// 与手动重连入口负责，此处不复位）。UI 的停止动作，不进 SessionApi/MCP 面。
    pub async fn stop_auto_reconnect(&self, sid: &str) -> Result<()> {
        let h = self.get(sid)?;
        h.retry_stop
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = self.center.audit.append(
            &Actor::Human,
            "session_reconnect_stop",
            Some(sid),
            None,
            serde_json::json!({}),
            None,
        );
        Ok(())
    }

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
    fn tmux_probe_cmd() -> String {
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
    fn parse_tmux_probe(out: &str) -> session_api::TmuxStatus {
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
    fn tmux_wall_cmd(targets: &[session_api::TmuxWallTarget], version: Option<&str>) -> String {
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
    fn parse_tmux_wall(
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
    fn tmux_wall_input_cmd(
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
    fn tmux_wall_fit_cmd(fits: &[session_api::TmuxWallFit], version: Option<&str>) -> String {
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
    fn parse_tmux_wall_fit(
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
    fn tmux_wall_restore_cmd(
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
    fn tmux_session_name_ok(name: &str) -> bool {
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
    fn tmux_session_name_normalize(name: &str) -> Option<String> {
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
    fn tmux_session_has_cmd(version: Option<&str>, name: &str) -> String {
        let sel = Self::tmux_selector(version, name);
        Self::tmux_sh(&format!(
            "tmux has-session -t {} 2>/dev/null && printf '@@HAS\\n'; echo",
            Self::tmux_sq(&sel)
        ))
    }

    /// 创建命令：分离创建（`-d`，不抢任何屏幕）；rc 走 `@@RC|N` 标记回传
    /// （exec 复合命令的 exit_code 不可靠，标记紧贴 $? 才是真值）。
    fn tmux_session_create_cmd(name: &str) -> String {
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
                    let _ = self.center.audit.append(
                        &Actor::Human,
                        "tmux_session_create",
                        Some(sid),
                        Some(name.as_str()),
                        serde_json::json!({}),
                        None,
                    );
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
    fn tmux_reconcile_names(h: &SessionHandle, status: &session_api::TmuxStatus) {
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
    fn tmux_reconcile_view(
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
    fn tmux_reconcile_attached(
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
        let _ = self.center.audit.append(
            &Actor::Human,
            "tmux_restore",
            Some(sid),
            target.as_ref().map(|t| t.name.as_str()),
            serde_json::json!({ "sessions": status.sessions.len() }),
            None,
        );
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
    fn tmux_learn_tty(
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
                self.tmux_audit_attach(sid, &out, auto);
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
        self.tmux_audit_attach(sid, &out, auto);
        Ok(out)
    }

    fn tmux_audit_attach(&self, sid: &str, out: &session_api::TmuxAttachOutcome, auto: bool) {
        let _ = self.center.audit.append(
            &Actor::Human,
            "tmux_attach",
            Some(sid),
            Some(out.session.as_str()),
            serde_json::json!({ "auto": auto, "confirmed": out.confirmed }),
            None,
        );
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
        let _ = self.center.audit.append(
            &Actor::Human,
            "tmux_detach",
            Some(sid),
            Some(cur.as_str()),
            serde_json::json!({}),
            None,
        );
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
        let _ = self.center.audit.append(
            &Actor::Human,
            "tmux_pane_close",
            Some(sid),
            Some(pname.as_str()),
            serde_json::json!({ "pane_id": pane_id }),
            None,
        );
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
    ) -> Result<tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>> {
        let h = self.get(sid)?;
        let pane = h
            .panes
            .lock()
            .unwrap()
            .get(&pane_id)
            .cloned()
            .ok_or_else(|| Error::InvalidInput("面板窗格不存在".into()))?;
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let mut mux = pane.mux.lock().unwrap();
        let backlog = std::mem::take(&mut mux.backlog);
        mux.backlog_bytes = 0;
        for chunk in backlog {
            let _ = tx.send(chunk);
        }
        mux.sub = Some(tx);
        Ok(rx)
    }

    /// C5/C6 传输编排（R34：staging + 唯一发布决策表 + 取消线性化）。
    ///
    /// 流程（上传/下载对称）：canonical 目标规划 → 同目标锁（DF6.4，排队保持
    /// Queued）→ 预检（数据阶段前——冲突先裁决，不白传字节）→ temp 分片写
    ///（.tinyssh-part-<tid>-<name>，同目录）→ temp 长度核对 → Committing →
    /// 复检（存在性+size+mtime，不一致一律按新冲突 DF6.3）→ 原子 no-clobber
    /// 发布（hardlink temp→目标；竞态失败=目标被抢建按冲突重裁决）→ journal
    /// verified 证据 → temp 清理 → Succeeded。
    ///
    /// DF6.1 冻结矩阵（G3）：no-clobber=hardlink（远端 hardlink@openssh.com
    /// 扩展声明 + 发布尝试即行为验证——链接要么原子建立要么失败且绝不改动
    /// 目标；本地 std::fs::hard_link 同语义）；覆盖发布所需「目标版本约束」
    ///（CAS）在 SFTP v3+OpenSSH 扩展集与本地 syscall 均无原语 → overwrite
    /// 一律 ReplaceUnsupported 阻止（原目标零改动、无双重命名降级/bak/回滚）。
    /// 发布应答丢失/通路失稳 → Ambiguous → OutcomeUnknown（temp 保留；journal
    /// 行保持 Committing 编码供重启恢复分类；不自动重发/覆盖/清理）。
    /// 取消线性化：publish 前检查点生效（确未提交，temp 清理+Cancelled）；
    /// publish 之后提交不可逆，收尾 Succeeded 对晚到取消幂等（取消不回滚）。
    async fn transfer(
        &self,
        ctx: &Actor,
        sid: SessionId,
        local: PathBuf,
        remote: String,
        is_upload: bool,
        collision: Option<CollisionDecision>,
        retry_of: Option<TransferId>,
    ) -> Result<TransferHandle> {
        let h = self.get(&sid)?;
        // C9（R43）：协作 admission——停用期间拒绝 Agent 传输（排队动作在开始前即被拒）。
        if let Actor::Agent { client_id } = ctx {
            self.center.admit_agent(client_id)?;
        }
        if !ctx.is_human() && *h.owner.lock().await == ControlOwner::Human {
            return Err(Error::ControlTakenByHuman);
        }
        // 重确认期间 Agent 动作被拒（L1 §3.1：普通动作不开放）
        if !ctx.is_human() && *h.state.lock().await == SessionState::Reconfirming {
            return Err(Error::ReconfirmingPending);
        }
        // C6/R34：collision 仅 Agent 路径（DF6.2；人类冲突一律 AwaitingDecision 决策卡）
        if ctx.is_human() && collision.is_some() {
            return Err(Error::InvalidInput(
                "collision 仅 Agent 传输参数（人类冲突经决策卡裁决）".into(),
            ));
        }
        // Agent 传输必审（L1 §4）；collision=overwrite 审批卡明示（DF6.2）。
        // ⑤ 传输免审 opt-in：默认必审；仅当该 Agent 自主模式在效**且**人类显式打开
        // SETTING_AUTONOMY_TRANSFERS 才跳过逐条审批（决定权与关闭权始终在人类）。
        let mut edited: Option<String> = None;
        if let Actor::Agent { client_id } = ctx {
            let op = if is_upload { "upload" } else { "download" };
            let transfers_free = self.center.autonomy_active(client_id)
                && self
                    .center
                    .vault
                    .get_setting(SETTING_AUTONOMY_TRANSFERS)
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some("1");
            if transfers_free {
                let brief = format!("{op} {} → {remote}", local.display());
                let _ = self.center.audit.append(
                    ctx,
                    "transfer_autonomous",
                    Some(&sid),
                    Some(&brief),
                    serde_json::json!({"agent": client_id, "autonomous": true}),
                    None,
                );
            } else {
                let mut segment = format!("{op} → {remote}");
                if collision == Some(CollisionDecision::Overwrite) {
                    // rev-r34 低-2：DF6.1 冻结后覆盖发布必被能力阻止——审批卡如实告知，
                    // 不误导审批人放行一个注定失败的写请求
                    segment.push_str(
                        "（覆盖已存在目标——将被能力阻止：传输不提供目标版本约束，原文件零改动）",
                    );
                }
                let eval = tinyssh_approval::Evaluation {
                    verdict: tinyssh_approval::SegmentVerdict::NeedsApproval,
                    segments: vec![SegmentReport {
                        segment,
                        verdict: "pending: 传输必审".into(),
                    }],
                };
                let (trace, e) = h
                    .wait_approval(
                        ctx,
                        client_id,
                        &"transfer".to_string(),
                        // rev-r47：display() 而非 Debug——审批卡上人读的是干净路径
                        //（Debug 的引号/转义徒增误读）
                        &format!("{op} {} → {remote}", local.display()),
                        &eval,
                        false,
                        false,
                        None,
                        CancellationToken::new(),
                    )
                    .await?;
                let _ = trace;
                // 传输路径无法从编辑文本回解（复审②：静默按原文执行 = 审计失真）
                SessionManager::reject_edited_approval(
                    &e,
                    &format!("{op} {} → {remote}", local.display()),
                    "传输审批",
                )?;
            }
        }
        let _ = edited.take();
        // 审批期间可能接管/重连：批准的是批准时的现场，现场已变则作废，
        // 不因旧批准继续向远端写数据（与入口门同口径）。
        if !ctx.is_human() {
            if *h.owner.lock().await == ControlOwner::Human {
                return Err(Error::ControlTakenByHuman);
            }
            if *h.state.lock().await == SessionState::Reconfirming {
                return Err(Error::ReconfirmingPending);
            }
        }

        let tid = format!("t-{}", uuid::Uuid::new_v4());
        let handle = TransferHandle {
            id: tid.clone(),
            session_id: sid.clone(),
            kind: if is_upload {
                TransferKind::Upload
            } else {
                TransferKind::Download
            },
            local: local.clone(),
            remote: remote.clone(),
        };
        let cancel = CancellationToken::new();
        h.transfers
            .lock()
            .unwrap()
            .insert(tid.clone(), cancel.clone());

        // C5（§560）：创建先注册返回任务 ID 再开始读写——Queued 即注册表/journal/事件可见
        let task = TransferTask {
            id: tid.clone(),
            session_id: sid.clone(),
            kind: handle.kind,
            source: if is_upload {
                local.display().to_string()
            } else {
                remote.clone()
            },
            dest: if is_upload {
                remote.clone()
            } else {
                local.display().to_string()
            },
            status: TransferStatus::Queued,
            bytes_done: 0,
            total: None,
            revision: 1,
            created_at: now_unix(),
            finished_at: None,
            error: None,
            retry_of: retry_of.clone(),
            collision_decision: None,
            decision_prompt: None,
        };
        let _ = self.center.vault.transfer_journal_insert(&task);
        self.transfer_register(task, cancel.clone());

        // 执行任务（串行化并入 exec 队列之外的独立通道；MVP 直接执行）
        let h2 = h.clone();
        let sid2 = sid.clone();
        let tid2 = tid.clone();
        let ctx2 = ctx.clone();
        let gen = h.generation.load(std::sync::atomic::Ordering::SeqCst);
        let remote2 = remote.clone();
        let local2 = local.clone();
        let mgr = self
            .self_weak
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|w| w.upgrade())
            .ok_or(Error::SessionClosed)?;
        tokio::spawn(async move {
            if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                // 交接作废：任务从未开始读写——按 Cancelled 落账（§6.5 人类主权）
                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("接管作废".into()));
                let _ = h2.center.audit.append(
                    &ctx2,
                    "transfer_voided",
                    Some(&sid2),
                    Some(&remote2),
                    serde_json::json!({"transfer": tid2, "reason": "voided_by_handback"}),
                    None,
                );
                h2.transfers.lock().unwrap().remove(&tid2);
                return;
            }
            // R35 §366 并发闸：窗口全局 4、每会话 2，其余保持 Queued 排队。
            // 闸先于同目标锁（排队不占锁）；排队中取消/交接即时响应。
            // 先会话后全局：全局许可只发给已持会话槽、即将开跑的任务——避免「全局
            // 许可被卡在会话槽上的任务白占」的队首阻塞（否则单会话多排队会饿死他会话）。
            let gate_s = tokio::select! {
                s = h2.xfer_gate_session.clone().acquire_owned() => s,
                _ = cancel.cancelled() => {
                    mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消（排队中）".into()));
                    let _ = h2.center.audit.append(
                        &ctx2, "transfer_failed", Some(&sid2), Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": "已取消"}), None);
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
            };
            let gate_g = tokio::select! {
                g = mgr.xfer_gate_global.clone().acquire_owned() => g,
                _ = cancel.cancelled() => {
                    mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消（排队中）".into()));
                    let _ = h2.center.audit.append(
                        &ctx2, "transfer_failed", Some(&sid2), Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": "已取消"}), None);
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
            };
            // 闸后复查交接（排队期间接管=从未开始，按作废落账）
            if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                drop((gate_g, gate_s));
                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("接管作废".into()));
                let _ = h2.center.audit.append(
                    &ctx2,
                    "transfer_voided",
                    Some(&sid2),
                    Some(&remote2),
                    serde_json::json!({"transfer": tid2, "reason": "voided_by_handback_gated"}),
                    None,
                );
                h2.transfers.lock().unwrap().remove(&tid2);
                return;
            }
            // R35：目录明确不支持（源侧判别；上传源=本地、下载源=远端）。
            // NotFound 同样在此如实失败（优于后续 File::open 的含糊 IO 文案）。
            let src_path = if is_upload {
                local2.display().to_string()
            } else {
                remote2.clone()
            };
            match SessionManager::ns_stat(&h2, !is_upload, &src_path).await {
                Ok(st) if st.is_dir => {
                    let msg = "目录传输不支持：仅支持单文件（目录请先打包）".to_string();
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg.clone()));
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": msg}),
                        None,
                    );
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
                Err(Error::SftpPathNotFound { .. }) => {
                    let msg = format!("源文件不存在：{src_path}");
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg.clone()));
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": msg}),
                        None,
                    );
                    h2.transfers.lock().unwrap().remove(&tid2);
                    return;
                }
                _ => {} // 其余 stat 错误不拦截——数据阶段以真实读写错误落账
            }
            let human_path = ctx2.is_human();
            // C6/R34：canonical 目标规划（预检前置）。失败=确未提交，直接失败。
            // 十轮：通道已就绪——补偿清理重启恢复登记的远端 temp（尽力而为，
            // 失败保留登记下次再试；Queued 未起传任务推导的 temp 不存在，连续
            // 失败 3 次自动作废）
            mgr.drain_pending_remote_temps(&h2).await;
            let plan =
                match SessionManager::stage_plan(&h2, is_upload, &local2, &remote2, &tid2).await {
                    Ok(p) => p,
                    Err(e) => {
                        mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                        let _ = h2.center.audit.append(
                            &ctx2,
                            "transfer_failed",
                            Some(&sid2),
                            Some(&remote2),
                            serde_json::json!({"transfer": tid2, "error": e.to_string()}),
                            None,
                        );
                        h2.transfers.lock().unwrap().remove(&tid2);
                        return;
                    }
                };
            // 同目标串行（DF6.4）：排队保持 Queued，持锁至终态（统一收尾释放）。
            // 锁内复查交接（排队期间接管=从未开始，按作废落账）。
            let lock = mgr.target_lock(&plan.lock_key);
            let _guard = lock.lock().await;
            if h2.generation.load(std::sync::atomic::Ordering::SeqCst) != gen {
                mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("接管作废".into()));
                let _ = h2.center.audit.append(
                    &ctx2,
                    "transfer_voided",
                    Some(&sid2),
                    Some(&remote2),
                    serde_json::json!({"transfer": tid2, "reason": "voided_by_handback_locked"}),
                    None,
                );
                h2.transfers.lock().unwrap().remove(&tid2);
                return;
            }
            let cancel2 = cancel.clone();
            // 统一收尾（锁释放 + 会话级句柄清理）；显式调用保证每条路径只走一次
            struct Guard {
                h: Arc<SessionHandle>,
                tid: String,
            }
            impl Guard {
                fn done(self) {} // 消费即放弃显式清理（drop 仍兜底）
            }
            impl Drop for Guard {
                fn drop(&mut self) {
                    self.h.transfers.lock().unwrap().remove(&self.tid);
                }
            }
            let g = Guard {
                h: h2.clone(),
                tid: tid2.clone(),
            };

            // ---- 预检（数据阶段前；冲突先裁决不白传字节）----
            let mut intent: Option<String> = None; // None=原目标名（新文件）；Some=keep-both 候选名
                                                   // 人类下载覆盖获批（2026-10-30）：Some(stat)=批准所见那份，提交窗复检
                                                   // CAS 比对一致才替换发布（变了重新裁决——覆盖授权只针对看到的文件）
            let mut replace_approved: Option<TargetStat> = None;
            match SessionManager::ns_stat(&h2, is_upload, &plan.target).await {
                Ok(st) => {
                    let tstat = Some(TargetStat {
                        size: st.size,
                        mtime: st.mtime,
                    });
                    match SessionManager::conflict_resolve(
                        &mgr,
                        &h2,
                        &tid2,
                        &cancel2,
                        human_path,
                        collision,
                        is_upload,
                        &plan.target,
                        tstat,
                        "target_exists",
                        &plan.dir,
                        &plan.name,
                        &plan.temp,
                        "preflight",
                    )
                    .await
                    {
                        ResolveOutcome::RenameTo(cand) => intent = Some(cand),
                        ResolveOutcome::Replace(st) => replace_approved = Some(st),
                        ResolveOutcome::Terminal => {
                            g.done();
                            return;
                        } // 终态已落（跳过/阻止/结构化失败）
                    }
                }
                Err(Error::SftpPathNotFound { .. }) => {} // 新文件路径
                Err(e) => {
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": e.to_string()}),
                        None,
                    );
                    g.done();
                    return;
                }
            }

            // ---- 数据阶段（temp staging）----
            // rev-r32 低-2 沿袭：仅 Queued→Running（取消竞窗不回跳）；
            // R34：预检决策完成回 Running（决策卡关闭，提示载荷留待 finish 清）
            mgr.transfer_apply(&tid2, |t| {
                if t.status == TransferStatus::Queued {
                    t.status = TransferStatus::Running;
                } else if t.status == TransferStatus::AwaitingDecision {
                    t.status = TransferStatus::Running;
                }
            });
            let p_tid = tid2.clone();
            let p_mgr = mgr.clone();
            let progress = move |done: u64, total: Option<u64>| {
                p_mgr.transfer_apply(&p_tid, |t| {
                    t.bytes_done = done;
                    t.total = total;
                });
            };
            let temp_path = std::path::PathBuf::from(&plan.temp);
            // cancel 即时性轮（挂死 IO）：编排层 select 包传输——此前裸 await，
            // 取消只靠传输环内分片间检查，死网络上单个 write_all 挂死=「取消中」
            // 永不收敛（同目标锁+会话槽全被钉住）。select 掉 future=IO await 点
            // 即断（russh sftp 请求丢弃安全，连接由 close 收尾），挂死传输秒级
            // 转 Cancelled。
            let r = if is_upload {
                tokio::select! {
                    r = h2.channel.upload(&local2, &plan.temp, &cancel2, &progress) => r,
                    _ = cancel2.cancelled() => Err(Error::Cancelled),
                }
            } else {
                tokio::select! {
                    r = h2.channel.download(&remote2, &temp_path, &cancel2, &progress) => r,
                    _ = cancel2.cancelled() => Err(Error::Cancelled),
                }
            };
            let staged_bytes = match r {
                Ok(b) => b,
                Err(Error::Cancelled) => {
                    // 确未提交：temp 清理（尽力；失败审计留痕不阻塞终态）
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(&tid2, TransferStatus::Cancelled, 0, Some("已取消".into()));
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": "已取消"}),
                        None,
                    );
                    g.done();
                    return;
                }
                Err(e) => {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(e.to_string()));
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": e.to_string()}),
                        None,
                    );
                    g.done();
                    return;
                }
            };
            // temp 长度核对（契约：stat 临时文件核对长度；不符=staging 不完整）
            match SessionManager::ns_stat(&h2, is_upload, &plan.temp).await {
                Ok(st) if st.size == Some(staged_bytes) => {}
                other => {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    let msg = format!(
                        "temp 长度核对不符（写 {staged_bytes}，stat {:?}）——未提交",
                        other.ok().and_then(|s| s.size)
                    );
                    mgr.transfer_finish(&tid2, TransferStatus::Failed, 0, Some(msg.clone()));
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": msg}),
                        None,
                    );
                    g.done();
                    return;
                }
            }

            // ---- 提交窗口（Committing）：复检 → 发布 → 证据 → 清理 ----
            mgr.transfer_apply(&tid2, |t| {
                if !t.status.is_terminal() {
                    t.status = TransferStatus::Committing;
                }
            });
            let mut rounds = 0u32;
            loop {
                rounds += 1;
                if rounds > 16 {
                    // 病态竞态回环防线：每轮复检不一致都真实重裁决，16 轮远超正常
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(
                        &tid2,
                        TransferStatus::Failed,
                        0,
                        Some("发布复检竞态回环超限，已阻止提交".into()),
                    );
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": "recheck loop bound"}),
                        None,
                    );
                    g.done();
                    return;
                }
                let final_name = intent.clone().unwrap_or_else(|| plan.name.clone());
                // 上传也按会话通路取分隔符：远端 SFTP 是 '/'，本机 Windows 是 '\'。
                // Windows canonicalize 的 \\?\ 前缀下不能混入 '/'。
                let final_path = if is_upload {
                    join_path_segment(&plan.dir, h2.channel.path_separator(), &final_name)
                } else {
                    std::path::Path::new(&plan.dir)
                        .join(&final_name)
                        .to_string_lossy()
                        .into_owned()
                };
                // 复检（DF6.3 存在性+size+mtime）：发布路径一律复检；不一致一律按
                // 新冲突（L3：显式 overwrite 只针对批准所见那份——覆盖获批时 stat
                // 一致即 CAS 通过直接替换发布，变了才重新裁决）
                match SessionManager::ns_stat(&h2, is_upload, &final_path).await {
                    Ok(st) => {
                        let tstat = Some(TargetStat {
                            size: st.size,
                            mtime: st.mtime,
                        });
                        if replace_approved.as_ref() != tstat.as_ref() {
                            match SessionManager::conflict_resolve(
                                &mgr,
                                &h2,
                                &tid2,
                                &cancel2,
                                human_path,
                                collision,
                                is_upload,
                                &final_path,
                                tstat,
                                "stat_changed_since_preflight",
                                &plan.dir,
                                &plan.name,
                                &plan.temp,
                                "recheck",
                            )
                            .await
                            {
                                ResolveOutcome::RenameTo(cand) => {
                                    // 换道 keep-both 即放弃覆盖授权：不清会泄漏到
                                    // cand 路径（授权只属于被批准的那份目标）
                                    replace_approved = None;
                                    intent = Some(cand);
                                    continue;
                                }
                                ResolveOutcome::Replace(st) => {
                                    // CAS 闭环：批准所见=刚复检的这份，但决策窗内
                                    // 目标仍可能被外部改动——必须回环重 stat 复验，
                                    // 一致才落发布，变了重新裁决（与预检路径同编排）
                                    replace_approved = Some(st);
                                    continue;
                                }
                                ResolveOutcome::Terminal => {
                                    g.done();
                                    return;
                                }
                            }
                        }
                    }
                    Err(Error::SftpPathNotFound { .. }) => {} // 复检一致：目标不存在
                    Err(e) => {
                        // 复检通路失败=无法判定（提交未开始，确未提交）
                        SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                        mgr.transfer_finish(
                            &tid2,
                            TransferStatus::Failed,
                            0,
                            Some(format!("复检失败（未提交）：{e}")),
                        );
                        let _ = h2.center.audit.append(
                            &ctx2,
                            "transfer_failed",
                            Some(&sid2),
                            Some(&remote2),
                            serde_json::json!({"transfer": tid2, "error": e.to_string()}),
                            None,
                        );
                        g.done();
                        return;
                    }
                }
                // 取消检查点（线性化点=下方 publish）：publish 前 → 确未提交
                if cancel2.is_cancelled() {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(
                        &tid2,
                        TransferStatus::Cancelled,
                        0,
                        Some("已取消（提交窗口内）".into()),
                    );
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": "已取消"}),
                        None,
                    );
                    g.done();
                    return;
                }
                if fault::active("pre_publish") {
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "fault_inject",
                        Some(&sid2),
                        None,
                        serde_json::json!({"transfer": tid2, "point": "pre_publish"}),
                        None,
                    );
                }
                fault::pause("pre_publish").await;
                // 暂停窗内到达的取消仍线性化在 publish 前（线性化点=publish 本身，
                // 不是暂停起点——否则「取消」后目标仍被写入）
                if cancel2.is_cancelled() {
                    SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                    mgr.transfer_finish(
                        &tid2,
                        TransferStatus::Cancelled,
                        0,
                        Some("已取消（提交窗口内）".into()),
                    );
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "transfer_failed",
                        Some(&sid2),
                        Some(&remote2),
                        serde_json::json!({"transfer": tid2, "error": "已取消"}),
                        None,
                    );
                    g.done();
                    return;
                }
                let publish_res = if fault::active("drop_link_response") && is_upload {
                    let _ = h2.center.audit.append(
                        &ctx2,
                        "fault_inject",
                        Some(&sid2),
                        None,
                        serde_json::json!({"transfer": tid2, "point": "drop_link_response"}),
                        None,
                    );
                    // C13 注入（分离续跑）：请求照发——服务端真实提交；应答弃收，
                    // 本侧按 Ambiguous 归一（提交与否不可知）。仅远端通路可注入
                    // （本地 syscall 无「应答丢失」形态）。
                    let h3 = h2.clone();
                    let t3 = plan.temp.clone();
                    let f3 = final_path.clone();
                    tokio::spawn(async move {
                        let _ = h3.channel.publish_hardlink(&t3, &f3).await;
                    });
                    Ok(PublishOutcome::Ambiguous)
                } else if !is_upload && replace_approved.is_some() {
                    // 人类下载覆盖获批（复检 CAS 已过——目标仍是批准所见那份）：
                    // 本地 rename 原子替换。Rejected（目标被占用等）→ 确未提交，
                    // 走下方 Rejected 臂重裁决
                    Ok(session_api::local_publish_replace(&plan.temp, &final_path))
                } else {
                    SessionManager::ns_publish(&h2, is_upload, &plan.temp, &final_path).await
                };
                match publish_res {
                    Ok(PublishOutcome::Committed) => {
                        // 证据先行（DF5.2/C13）：verified 落 journal——此点之后崩溃
                        // 重启可判「已确认提交归成功」
                        mgr.transfer_mark_verified(&tid2);
                        if fault::active("post_verified") {
                            let _ = h2.center.audit.append(
                                &ctx2,
                                "fault_inject",
                                Some(&sid2),
                                None,
                                serde_json::json!({"transfer": tid2, "point": "post_verified"}),
                                None,
                            );
                        }
                        fault::pause("post_verified").await;
                        // temp 已提交为冗余：清理（失败非致命，审计留痕）
                        if let Err(e) = SessionManager::ns_remove(&h2, is_upload, &plan.temp).await
                        {
                            let _ = h2.center.audit.append(
                                &ctx2, "transfer_temp_clean_failed", Some(&sid2), None,
                                serde_json::json!({"transfer": tid2, "temp": plan.temp, "error": e.to_string()}), None);
                        }
                        // 覆盖发布留痕（破坏性动作可追责）：记录批准所见 stat——
                        // 与决策卡展示的那份对账
                        if let Some(approved) = &replace_approved {
                            let _ = h2.center.audit.append(
                                &ctx2,
                                "transfer_overwrite_published",
                                Some(&sid2),
                                Some(&remote2),
                                serde_json::json!({"transfer": tid2, "target": final_path, "approved_stat": {"size": approved.size, "mtime": approved.mtime}}),
                                None,
                            );
                        }
                        // keepboth 发布名与请求目标不同：任务 dest 回写实际发布路径
                        // （账实相符——卡面/对账面不显示旧目标）
                        if final_name != plan.name {
                            let fp = final_path.clone();
                            mgr.transfer_apply(&tid2, |t| {
                                if !t.status.is_terminal() {
                                    t.dest = fp;
                                }
                            });
                        }
                        mgr.transfer_finish(&tid2, TransferStatus::Succeeded, staged_bytes, None);
                        let _ = h2.center.audit.append(
                            &ctx2, "transfer_done", Some(&sid2), Some(&remote2),
                            serde_json::json!({"transfer": tid2, "bytes": staged_bytes, "verified": true}), None);
                        g.done();
                        return;
                    }
                    Ok(PublishOutcome::Unsupported) => {
                        // DF6.1：无经验证 no-clobber 能力 → 阻止发布（确未提交）
                        SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                        let msg = Error::ReplaceUnsupported {
                            capability: "hardlink".into(),
                        }
                        .to_string();
                        mgr.transfer_finish(
                            &tid2,
                            TransferStatus::Failed,
                            staged_bytes,
                            Some(msg.clone()),
                        );
                        let _ = h2.center.audit.append(
                            &ctx2,
                            "transfer_publish_blocked",
                            Some(&sid2),
                            Some(&remote2),
                            serde_json::json!({"transfer": tid2, "capability": "hardlink"}),
                            None,
                        );
                        g.done();
                        return;
                    }
                    Ok(PublishOutcome::Rejected(reason)) => {
                        // 链接失败绝不改动目标（原子 create-or-fail）→ 确定未提交；
                        // 目标此刻存在=竞态抢建 → 按冲突重裁决，否则真实错误
                        match SessionManager::ns_stat(&h2, is_upload, &final_path).await {
                            Ok(st) => {
                                let tstat = Some(TargetStat {
                                    size: st.size,
                                    mtime: st.mtime,
                                });
                                match SessionManager::conflict_resolve(
                                    &mgr,
                                    &h2,
                                    &tid2,
                                    &cancel2,
                                    human_path,
                                    collision,
                                    is_upload,
                                    &final_path,
                                    tstat,
                                    "stat_changed_since_preflight",
                                    &plan.dir,
                                    &plan.name,
                                    &plan.temp,
                                    "publish_raced",
                                )
                                .await
                                {
                                    ResolveOutcome::RenameTo(cand) => {
                                        // 同 recheck 臂：keep-both 清覆盖授权
                                        replace_approved = None;
                                        intent = Some(cand);
                                        continue;
                                    }
                                    ResolveOutcome::Replace(st) => {
                                        replace_approved = Some(st);
                                        continue;
                                    }
                                    ResolveOutcome::Terminal => {
                                        g.done();
                                        return;
                                    }
                                }
                            }
                            Err(_) => {
                                SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                                mgr.transfer_finish(
                                    &tid2,
                                    TransferStatus::Failed,
                                    staged_bytes,
                                    Some(format!("发布被拒（未提交）：{reason}")),
                                );
                                let _ = h2.center.audit.append(
                                    &ctx2,
                                    "transfer_failed",
                                    Some(&sid2),
                                    Some(&remote2),
                                    serde_json::json!({"transfer": tid2, "error": reason}),
                                    None,
                                );
                                g.done();
                                return;
                            }
                        }
                    }
                    Ok(PublishOutcome::Ambiguous) => {
                        // C13：请求已发出、应答丢失——提交与否不可知。OutcomeUnknown
                        // 终态；temp 保留（唯一恢复资料）；journal 行保持 Committing
                        // 编码（重启恢复分类继续可见）；不自动重发/覆盖/清理。
                        mgr.transfer_apply(&tid2, |t| {
                            if !t.status.is_terminal() {
                                t.status = TransferStatus::OutcomeUnknown;
                                t.error = Some(
                                    "发布应答丢失，提交结果未知（temp 保留；可在卡片「重新核实」）"
                                        .into(),
                                );
                                if t.finished_at.is_none() {
                                    t.finished_at = Some(now_unix());
                                }
                            }
                        });
                        let _ = h2.center.audit.append(
                            &ctx2,
                            "transfer_outcome_unknown",
                            Some(&sid2),
                            Some(&remote2),
                            serde_json::json!({"transfer": tid2, "phase": "live"}),
                            None,
                        );
                        g.done();
                        return;
                    }
                    Err(e) => {
                        // 发布调用未发出（通路失败）→ 确定未提交
                        SessionManager::cleanup_temp(&h2, is_upload, &plan.temp).await;
                        mgr.transfer_finish(
                            &tid2,
                            TransferStatus::Failed,
                            staged_bytes,
                            Some(e.to_string()),
                        );
                        let _ = h2.center.audit.append(
                            &ctx2,
                            "transfer_failed",
                            Some(&sid2),
                            Some(&remote2),
                            serde_json::json!({"transfer": tid2, "error": e.to_string()}),
                            None,
                        );
                        g.done();
                        return;
                    }
                }
            }
        });
        Ok(handle)
    }

    /// C5/R35 失败重试（§364）：以原参数创建**新任务**（retry_of=旧任务），
    /// 重新走完整 transfer 编排——连接、源文件与冲突全部重校验；不承诺断点
    /// 续传；重试不带 collision（不自动重试已授权覆盖，冲突重新裁决）。
    /// 仅终态 Failed/Cancelled/Skipped/Interrupted 可重试：OutcomeUnknown
    /// 只能「重新核实」（§374 通用重试绝不作为默认动作）；Succeeded 无重试
    /// 语义；Queued/Running/Cancelling/Committing/AwaitingDecision 未终态。
    /// keepboth 已发布成功会改写 dest——但 Succeeded 不可重试，可重试状态的
    /// dest 均为原始请求目标（skip/failed/cancelled 不改写），无需额外记录。
    async fn retry_transfer(&self, ctx: &Actor, task_id: &TransferId) -> Result<TransferHandle> {
        let old = {
            let reg = self.transfers.lock().unwrap();
            let e = reg
                .get(task_id)
                .ok_or_else(|| Error::InvalidInput(format!("transfer not found: {task_id}")))?;
            e.task.clone()
        };
        match old.status {
            TransferStatus::Failed
            | TransferStatus::Cancelled
            | TransferStatus::Skipped
            | TransferStatus::Interrupted => {}
            TransferStatus::OutcomeUnknown => {
                // §374：通用重试绝不作为 unknown 的默认动作——只能「重新核实」
                return Err(Error::InvalidTransferState {
                    task_id: task_id.clone(),
                    state: old.status,
                });
            }
            other => {
                return Err(Error::InvalidTransferState {
                    task_id: task_id.clone(),
                    state: other,
                });
            }
        }
        let sid = old.session_id.clone();
        let (local, remote, is_upload) = if old.kind == TransferKind::Upload {
            (
                std::path::PathBuf::from(&old.source),
                old.dest.clone(),
                true,
            )
        } else {
            (
                std::path::PathBuf::from(&old.dest),
                old.source.clone(),
                false,
            )
        };
        let h = self.get(&sid)?;
        if !ctx.is_human() && *h.owner.lock().await == ControlOwner::Human {
            return Err(Error::ControlTakenByHuman);
        }
        let handle = self
            .transfer(
                ctx,
                sid,
                local,
                remote,
                is_upload,
                None,
                Some(task_id.clone()),
            )
            .await?;
        let _ = self.center.audit.append(
            ctx,
            "transfer_retry",
            Some(&old.session_id),
            Some(&old.dest),
            serde_json::json!({"retry_of": task_id, "new": handle.id}),
            None,
        );
        Ok(handle)
    }

    /// C6/R34：staging 规划——canonical 目标、temp（同目录 .tinyssh-part-<tid>-<name>）、
    /// 同目标锁键。上传=远端父目录 realpath+基名（基名不解析，服务端语义归一归父目录
    /// 层）；下载=本地父目录 canonicalize+基名。
    // ---- rev-r34 高-1：提交窗口文件系统操作的命名空间分流 ----
    // 下载任务的预检/temp 核对/复检/发布/清理全落在**本地**路径上（stage_plan
    // 下载分支产本地 canonical），绝不经 ChannelHandle 路由——SSH 通路的这些
    // 方法是远端 SFTP 语义，本地路径会恒 NotFound（temp 核对必失败、下载冲突
    // 面失效）。本地语义唯一源=session_api::local_*（transport-pty 同源委托）。
    async fn ns_stat(h: &Arc<SessionHandle>, is_upload: bool, path: &str) -> Result<EntryStat> {
        if is_upload {
            h.channel.stat_entry(path).await
        } else {
            session_api::local_stat_entry(path)
        }
    }

    async fn ns_publish(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        temp: &str,
        target: &str,
    ) -> Result<PublishOutcome> {
        if is_upload {
            h.channel.publish_hardlink(temp, target).await
        } else {
            Ok(session_api::local_publish_hardlink(temp, target))
        }
    }

    async fn ns_remove(h: &Arc<SessionHandle>, is_upload: bool, path: &str) -> Result<()> {
        if is_upload {
            h.channel.remove_file(path).await
        } else {
            session_api::local_remove_file(path)
        }
    }

    async fn stage_plan(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        local: &Path,
        remote: &str,
        tid: &str,
    ) -> Result<StagePlan> {
        if is_upload {
            let sep = h.channel.path_separator();
            let trimmed = trim_path_end(remote, sep);
            if trimmed.is_empty() {
                return Err(Error::InvalidInput(format!("上传目标无效：{remote}")));
            }
            if remote.ends_with('/') || remote.ends_with(sep) {
                return Err(Error::InvalidInput(format!(
                    "上传目标以分隔符结尾：{remote}"
                )));
            }
            let (dir, name) = match split_path_child(trimmed, sep) {
                Some((d, n)) => (d.to_string(), n.to_string()),
                None => (".".to_string(), trimmed.to_string()),
            };
            let canon = h.channel.resolve_path(Some(&dir)).await?.canonical;
            let dir_c = trim_path_end(&canon, sep).to_string();
            let target = join_path_segment(&dir_c, sep, &name);
            Ok(StagePlan {
                dir: dir_c.clone(),
                name: name.clone(),
                target: target.clone(),
                temp: join_path_segment(&dir_c, sep, &format!(".tinyssh-part-{tid}-{name}")),
                lock_key: if sep == '/' {
                    format!("r:{target}")
                } else {
                    format!("l:{target}")
                },
            })
        } else {
            let path = std::path::Path::new(local);
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or_else(|| Error::InvalidInput(format!("下载目标缺文件名：{remote}")))?
                .to_string();
            let dir = path
                .parent()
                .ok_or_else(|| Error::InvalidInput(format!("下载目标缺目录：{remote}")))?;
            tokio::fs::create_dir_all(dir)
                .await
                .map_err(|e| Error::Io(format!("mkdir {}: {e}", dir.display())))?;
            let canon = tokio::fs::canonicalize(dir)
                .await
                .map_err(|e| Error::Io(format!("canonicalize {}: {e}", dir.display())))?;
            // 本地分支以平台分隔符拼（Windows canonicalize 产 \\?\ 前缀，其下 '/'
            // 不再归一化，字符串拼 '/' 恒 ERROR_INVALID_NAME）；dir/target/temp 全走
            // PathBuf::join。远端分支（上方）保持 POSIX '/'。
            let dir_c = canon.to_string_lossy().into_owned();
            let target = canon.join(&name).to_string_lossy().into_owned();
            let temp = canon
                .join(format!(".tinyssh-part-{tid}-{name}"))
                .to_string_lossy()
                .into_owned();
            Ok(StagePlan {
                dir: dir_c.clone(),
                name: name.clone(),
                target: target.clone(),
                temp,
                lock_key: format!("l:{target}"),
            })
        }
    }

    /// C6/R34：temp 清理（确未提交路径专用；尽力而为，失败由调用方审计留痕）。
    async fn cleanup_temp(h: &Arc<SessionHandle>, is_upload: bool, temp: &str) {
        if !is_upload {
            // 本地 temp 直接删（不占通路；不存在=幂等）
            let _ = tokio::fs::remove_file(temp).await;
            return;
        }
        let _ = h.channel.remove_file(temp).await;
    }

    /// C6/R34：重启恢复的本地 temp 清理（下载任务确未提交/已确认提交）。temp 名
    /// 与提交路径同源，不存在=幂等。上传侧远端 temp 走 [`Self::drain_pending_remote_temps`]。
    fn cleanup_local_temp(t: &TransferTask) {
        if t.kind != TransferKind::Download {
            return;
        }
        let dest = std::path::Path::new(&t.dest);
        let Some(dir) = dest.parent() else { return };
        let Some(name) = dest.file_name().and_then(|n| n.to_str()) else {
            return;
        };
        let tmp = dir.join(format!(".tinyssh-part-{}-{}", t.id, name));
        if tmp.exists() {
            let _ = std::fs::remove_file(&tmp);
        }
    }

    /// 由持久化任务记录推导远端 temp（十轮补偿清理）：与 `stage_plan` 上传分支
    /// 同构——dest → (dir, name) → canonical dir。目标目录已不存在等推导失败 →
    /// None（temp 也必然不存在，条目作废即可）。
    async fn remote_temp_of(h: &Arc<SessionHandle>, t: &TransferTask) -> Option<String> {
        if t.kind != TransferKind::Upload {
            return None;
        }
        let sep = h.channel.path_separator();
        let trimmed = trim_path_end(&t.dest, sep);
        if trimmed.is_empty() {
            return None;
        }
        let (dir, name) = match split_path_child(trimmed, sep) {
            Some((d, n)) => (d.to_string(), n.to_string()),
            None => (".".to_string(), trimmed.to_string()),
        };
        let canon = h.channel.resolve_path(Some(&dir)).await.ok()?.canonical;
        Some(join_path_segment(
            trim_path_end(&canon, sep),
            sep,
            &format!(".tinyssh-part-{}-{}", t.id, name),
        ))
    }

    /// 补偿清理（十轮）：清理重启恢复登记的远端 temp。仅在通道可用时调用（新
    /// 传输启动前 / OutcomeUnknown 核实成功后）；remove 失败保留登记下次再试，
    /// 连续 3 次失败作废并审计留痕（防「远端已无此文件」类死循环重登）。
    async fn drain_pending_remote_temps(&self, h: &Arc<SessionHandle>) {
        let mut tasks: Vec<(TransferTask, u8)> = {
            let mut map = self.pending_remote_temps.lock().unwrap();
            map.remove(&h.id).unwrap_or_default()
        };
        for (t, mut fails) in tasks.drain(..) {
            let Some(temp) = Self::remote_temp_of(h, &t).await else {
                continue;
            };
            match h.channel.remove_file(&temp).await {
                Ok(_) => {
                    let _ = self.center.audit.append(
                        &Actor::Human,
                        "transfer_remote_temp_cleaned",
                        Some(&h.id),
                        Some(&temp),
                        serde_json::json!({"transfer": t.id, "phase": "compensation"}),
                        None,
                    );
                }
                Err(e) => {
                    fails += 1;
                    if fails < 3 {
                        self.pending_remote_temps
                            .lock()
                            .unwrap()
                            .entry(h.id.clone())
                            .or_default()
                            .push((t, fails));
                    } else {
                        let _ = self.center.audit.append(
                            &Actor::Human,
                            "transfer_remote_temp_clean_failed",
                            Some(&h.id),
                            Some(&temp),
                            serde_json::json!({"transfer": t.id, "error": e.to_string()}),
                            None,
                        );
                    }
                }
            }
        }
    }

    /// C6/R34：keep-both 候选名探位——name.tinyssh-N.ext（无扩展名则 name.tinyssh-N），
    /// N 递增至首个不存在位（上限 9999）；候选位竞态由发布原语 no-clobber 兜底
    ///（链接失败 → 冲突重裁决自然进位）。
    async fn keep_both_candidate(
        h: &Arc<SessionHandle>,
        is_upload: bool,
        dir: &str,
        name: &str,
    ) -> Result<String> {
        let (stem, ext) = match name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !e.is_empty() => (s, Some(e)),
            _ => (name, None),
        };
        for n in 1..=9999u32 {
            let cand = match ext {
                Some(e) => format!("{stem}.tinyssh-{n}.{e}"),
                None => format!("{name}.tinyssh-{n}"),
            };
            // 上传也向会话通路取分隔符；下载走本地 PathBuf（同 stage_plan）。
            let p = if is_upload {
                join_path_segment(dir, h.channel.path_separator(), &cand)
            } else {
                std::path::Path::new(dir)
                    .join(&cand)
                    .to_string_lossy()
                    .into_owned()
            };
            match SessionManager::ns_stat(h, is_upload, &p).await {
                Err(Error::SftpPathNotFound { .. }) => return Ok(cand),
                Ok(_) => continue, // 已占用 → 下一位
                Err(e) => return Err(e),
            }
        }
        Err(Error::InvalidInput(format!(
            "keep-both 候选名耗尽（{name}）"
        )))
    }

    /// C6/R34：冲突共径（预检/复检/发布竞态三入口）。人类 → AwaitingDecision
    /// 决策卡；Agent → collision 处置（skip=Skipped / overwrite=ReplaceUnsupported
    /// 阻止 / fail（None）=ConflictDetected 结构化失败——永不进入待决态）。
    /// 返回 RenameTo(候选名)=KeepBoth 探位成功继续发布；Replace(stat)=人类下载覆盖
    /// 获批（stat=批准所见那份，提交窗复检 CAS 比对一致才替换发布）；Terminal=已
    /// 终态收尾。
    #[allow(clippy::too_many_arguments)]
    async fn conflict_resolve(
        mgr: &Arc<SessionManager>,
        h: &Arc<SessionHandle>,
        tid: &TransferId,
        cancel: &CancellationToken,
        human: bool,
        agent_collision: Option<CollisionDecision>,
        is_upload: bool,
        target_path: &str,
        target_stat: Option<TargetStat>,
        reason: &str,
        dir: &str,
        orig_name: &str,
        temp: &str,
        _phase: &str,
    ) -> ResolveOutcome {
        if human {
            match mgr
                .transfer_await_decision(tid, target_path, target_stat.clone(), reason, cancel)
                .await
            {
                None => ResolveOutcome::Terminal, // 取消/作废：终态已落
                Some(CollisionDecision::Skip) => {
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    mgr.transfer_finish(tid, TransferStatus::Skipped, 0, None);
                    ResolveOutcome::Terminal
                }
                Some(CollisionDecision::Overwrite) => {
                    if is_upload {
                        // DF6.1（上传面维持冻结）：远端无原子替换原语（SFTP v3 rename
                        // 目标存在即败、posix-rename 扩展不在 russh-sftp 面）——覆盖
                        // 发布阻止，原目标零改动；确未提交 → temp 清理
                        SessionManager::cleanup_temp(h, is_upload, temp).await;
                        let msg = Error::ReplaceUnsupported {
                            capability: "target_version_constraint".into(),
                        }
                        .to_string();
                        mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                        ResolveOutcome::Terminal
                    } else {
                        // 下载覆盖解冻（2026-10-30 用户拍板）：本地 rename 原子替换。
                        // 信任模型不降级——覆盖只针对批准所见那份（stat 随决策卡展示），
                        // 提交窗复检 CAS 比对一致才发、变化则重新裁决（调用方编排）。
                        match target_stat {
                            Some(st) => ResolveOutcome::Replace(st),
                            None => {
                                // 防御：决策卡只在目标存在时出现，stat 缺失按阻止收尾
                                SessionManager::cleanup_temp(h, is_upload, temp).await;
                                let msg = Error::ReplaceUnsupported {
                                    capability: "target_version_constraint".into(),
                                }
                                .to_string();
                                mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                                ResolveOutcome::Terminal
                            }
                        }
                    }
                }
                Some(CollisionDecision::KeepBoth) => {
                    match SessionManager::keep_both_candidate(h, is_upload, dir, orig_name).await {
                        Ok(c) => ResolveOutcome::RenameTo(c),
                        Err(e) => {
                            SessionManager::cleanup_temp(h, is_upload, temp).await;
                            mgr.transfer_finish(
                                tid,
                                TransferStatus::Failed,
                                0,
                                Some(e.to_string()),
                            );
                            ResolveOutcome::Terminal
                        }
                    }
                }
            }
        } else {
            match agent_collision {
                Some(CollisionDecision::Skip) => {
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    mgr.transfer_finish(tid, TransferStatus::Skipped, 0, None);
                    ResolveOutcome::Terminal
                }
                Some(CollisionDecision::Overwrite) => {
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    let msg = Error::ReplaceUnsupported {
                        capability: "target_version_constraint".into(),
                    }
                    .to_string();
                    mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                    ResolveOutcome::Terminal
                }
                _ => {
                    // fail（MCP 缺省）：结构化冲突——预检所见那份的 stat 随错误返回
                    SessionManager::cleanup_temp(h, is_upload, temp).await;
                    let msg = Error::ConflictDetected {
                        target_path: target_path.to_string(),
                        target_stat: target_stat.clone(),
                    }
                    .to_string();
                    mgr.transfer_finish(tid, TransferStatus::Failed, 0, Some(msg));
                    ResolveOutcome::Terminal
                }
            }
        }
    }
}

#[cfg(test)]
mod t44_tests {
    use super::*;

    /// 编辑后批准统一拦截（复审②）：None（普通批准）/等文本编辑 → 放行；
    /// 异文本编辑 → 拒。四类卡（转发/停转发/send_keys/传输）共用此口径。
    #[test]
    fn reject_edited_approval_gates_non_exec_cards() {
        let orig = "端口转发 -L 127.0.0.1:8080 → 10.0.0.1:22";
        assert!(SessionManager::reject_edited_approval(&None, orig, "端口转发审批").is_ok());
        assert!(SessionManager::reject_edited_approval(
            &Some(orig.to_string()),
            orig,
            "端口转发审批"
        )
        .is_ok());
        let err = SessionManager::reject_edited_approval(
            &Some("端口转发 -L 127.0.0.1:9999 → 别处:22".to_string()),
            orig,
            "端口转发审批",
        )
        .unwrap_err();
        let msg = err.to_string();
        assert!(msg.contains("不支持编辑后批准"), "{msg}");
        assert!(msg.contains("端口转发审批"), "报错应指明卡类：{msg}");
    }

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
#[path = "r42_tests.rs"]
mod r42_tests;

#[cfg(test)]
#[path = "log_tests.rs"]
mod log_tests;
#[cfg(test)]
#[path = "quick_tests.rs"]
mod quick_tests;
#[cfg(test)]
#[path = "r43_tests.rs"]
mod r43_tests;
#[cfg(test)]
mod c10_tests {
    //! C10 订阅恢复与生命周期（R11）。不建真 PTY：手工装配 SessionHandle
    //! （屏幕/环/注册表全 pub 字段），以 handle::feed_output 走唯一线性化点。

    use super::*;
    use crate::handle::{ReplayRing, REPLAY_CAP_BYTES};
    use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};

    struct StubChannel;
    #[async_trait::async_trait]
    impl ChannelHandle for StubChannel {
        async fn write(&self, _data: &[u8]) -> Result<()> {
            Err(Error::InvalidInput("stub".into()))
        }
        async fn resize(&self, _cols: u16, _rows: u16) -> Result<()> {
            Ok(())
        }
        async fn exec_fresh(
            &self,
            _cmd: &str,
            _opts: &ExecOpts,
            _deadline: std::time::Instant,
            _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
        ) -> Result<FreshOutcome> {
            Err(Error::InvalidInput("stub".into()))
        }
        async fn signal(&self, _sig: TransportSignal) -> Result<()> {
            Ok(())
        }
        async fn force_close(&self) -> Result<()> {
            Ok(())
        }
        fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
            broadcast::channel(1).1
        }
        async fn is_alive(&self) -> bool {
            false
        }
        async fn reconnect(&self) -> Result<()> {
            Err(Error::InvalidInput("stub".into()))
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
            Err(Error::InvalidInput("stub".into()))
        }
        async fn download(
            &self,
            _remote: &str,
            _local: &std::path::Path,
            _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
            _progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
        ) -> Result<u64> {
            Err(Error::InvalidInput("stub".into()))
        }
        async fn list_dir(&self, _path: &str) -> Result<Vec<DirEntryS>> {
            Err(Error::InvalidInput("stub".into()))
        }
    }

    fn mgr() -> Arc<SessionManager> {
        // 主密钥走 env（vault 解析序 env > OS 钥匙串）：测试二进制重编译后签名
        // 变化会使钥匙串 ACL 失效，触发授权弹窗阻塞整个测试进程。
        if std::env::var("TINYSSH_MASTER_KEY").is_err() {
            std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
        }
        let dir = std::env::temp_dir().join(format!("c10-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        SessionManager::open(&dir.join("t.db")).unwrap()
    }

    fn mk_handle(center: Arc<ApprovalCenter>) -> Arc<SessionHandle> {
        mk_handle_id(center, "s-c10")
    }

    /// 指定会话 id 的手装句柄（mk_handle 是它固定 "s-c10" 的常用形态）。
    fn mk_handle_id(center: Arc<ApprovalCenter>, id: &str) -> Arc<SessionHandle> {
        let host = Host {
            id: "local".into(),
            name: "c10".into(),
            address: "local".into(),
            port: 0,
            username: "t".into(),
            auth_type: AuthType::Key,
            identity_id: None,
            tags: vec![],
            fingerprint: None,
            charset: Charset::Utf8,
            shell_integration: None,
            jump_host_id: None,
            startup_command: None,
        };
        let screen = term_core::Screen::new(term_core::ScreenConfig {
            cols: 80,
            rows: 24,
            scrollback: 100,
            lossless_cap: 1 << 20,
        });
        SessionHandle::new(
            id.into(),
            host,
            "local".into(),
            Arc::new(StubChannel),
            screen,
            center,
            ControlOwner::Agent,
        )
    }

    /// 注册一个手装会话（绕过 create_session 的真实传输）。
    fn register(m: &SessionManager, h: Arc<SessionHandle>) {
        m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
    }

    fn mk_attempt(id: &str, phase: AttemptPhase, age_secs: i64) -> Arc<AttemptEntry> {
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        Arc::new(AttemptEntry {
            info: AttemptInfo {
                attempt_id: id.into(),
                host_id: "h".into(),
                actor: "human".into(),
                phase,
                session_id: None,
                created_at: chrono::Utc::now() - chrono::Duration::seconds(age_secs),
                error: None,
            },
            st: tokio::sync::Mutex::new(AttemptState {
                phase,
                session_id: None,
                pending_sid: None,
                error: None,
                submitted: false,
                delivered: false,
                cancel_requested: false,
            }),
            cancel_tx,
            cancel_rx,
            term: AtomicBool::new(phase.is_terminal()),
            local_shell: None,
        })
    }

    /// 十轮：attempts 超限收缩——终态优先、同组最旧先淘汰。
    #[test]
    fn attempts_gc_evicts_terminal_oldest_first() {
        let mut map = HashMap::new();
        map.insert("t0".to_string(), mk_attempt("t0", AttemptPhase::Failed, 40));
        map.insert("t1".to_string(), mk_attempt("t1", AttemptPhase::Failed, 30));
        map.insert(
            "t2".to_string(),
            mk_attempt("t2", AttemptPhase::Cancelled, 20),
        );
        map.insert(
            "a0".to_string(),
            mk_attempt("a0", AttemptPhase::Connecting, 10),
        );
        map.insert(
            "a1".to_string(),
            mk_attempt("a1", AttemptPhase::Connecting, 5),
        );
        SessionManager::gc_attempts(&mut map, 4);
        assert_eq!(map.len(), 4, "超限 1 条：只淘汰最旧终态");
        assert!(!map.contains_key("t0"), "终态最旧先淘汰");
        assert!(
            map.contains_key("t1")
                && map.contains_key("t2")
                && map.contains_key("a0")
                && map.contains_key("a1")
        );
        // 未超限不动
        SessionManager::gc_attempts(&mut map, 8);
        assert_eq!(map.len(), 4);
    }

    /// 十轮：target_locks 无外部持有者条目在下次取锁时回收。
    #[test]
    fn target_locks_reaped_when_unheld() {
        let m = mgr();
        let l = m.target_lock("r:/a");
        {
            let locks = m.target_locks.lock().unwrap();
            assert_eq!(locks.len(), 1);
            assert_eq!(Arc::strong_count(&l), 2, "map + 本地克隆");
        }
        drop(l);
        let l2 = m.target_lock("r:/b");
        {
            let locks = m.target_locks.lock().unwrap();
            assert_eq!(locks.len(), 1, "无持有者的 r:/a 条目应被回收");
            assert!(locks.contains_key("r:/b"));
        }
        // 仍被持有（克隆在外）的条目不回收
        let hold = l2.clone();
        let _l3 = m.target_lock("r:/c");
        {
            let locks = m.target_locks.lock().unwrap();
            assert_eq!(locks.len(), 2, "r:/b 持有中不得回收");
        }
        drop(hold);
        drop(_l3);
        drop(l2);
        let _l4 = m.target_lock("r:/d");
        {
            let locks = m.target_locks.lock().unwrap();
            assert_eq!(locks.len(), 1, "克隆放还后 r:/b、r:/c 在下次回收摘除");
        }
    }

    /// 十轮：brief 反映会话态——断线运行中任务不可观测、控制权变迁、goal 透传。
    #[tokio::test]
    async fn brief_reflects_state_transitions_and_goal() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        *h.state.lock().await = session_api::SessionState::Disconnected;
        h.transitions
            .lock()
            .await
            .push((chrono::Utc::now(), "测试接管".into()));
        *h.goal.lock().unwrap() = Some("排查磁盘".into());
        let b = crate::brief::compute(&h).await;
        // 断线 → 运行中任务状态未知（nohup/systemd 可能仍在跑，不得当作已结束）
        let run_fact = b
            .facts
            .iter()
            .find(|f| f.subject == "运行中任务")
            .expect("断线态应有「运行中任务未知」事实");
        assert_eq!(run_fact.status, session_api::Epistemic::Unobservable);
        // 控制权变迁进 facts
        assert!(b
            .facts
            .iter()
            .any(|f| f.subject == "控制权" && f.detail.contains("测试接管")));
        assert_eq!(b.goal.as_deref(), Some("排查磁盘"));
        // fresh handle 无 cwd → 无 cwd 事实
        assert!(b.cwd.is_none());
        assert!(b.facts.iter().all(|f| f.subject != "cwd"));
    }

    #[tokio::test]
    async fn attach_watermark_includes_last_event() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        let s1 = h.feed_output(b"one").await;
        let s2 = h.feed_output(b"two").await;
        assert_eq!((s1, s2), (1, 2));
        let (attach, _rx, _cancel) = m.subscribe_output_channel("s-c10".into()).await.unwrap();
        // 水位 = 最后已包含事件的序号（包含）
        assert_eq!(attach.start_seq, 2);
        // 检查点包含末事件内容（不能截到已推进 seq、尚未应用到屏幕）
        let joined: String = attach.checkpoint.buffers[0]
            .lines
            .iter()
            .flatten()
            .map(|r| r.text.as_str())
            .collect();
        assert!(
            joined.contains("one") && joined.contains("two"),
            "{joined:?}"
        );
        assert_eq!(m.debug_subscriptions().active_count, 1);
    }

    /// KI-148：活跃度快照——没订阅的会话前端收不到帧，「距上次输出多久」由核心报。
    /// 没有输出时从各自的建连算起（「建连算一次活动」）；每出一帧归零重计；不依赖订阅。
    #[tokio::test]
    async fn output_activity_counts_from_last_output_or_birth() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        let idle_of = |id: &str| {
            m.output_activity()
                .into_iter()
                .find(|a| a.session_id == id)
                .unwrap_or_else(|| panic!("在册会话 {id} 应出现在快照里"))
                .idle_ms
        };
        // 尚无输出：从建连算起——不是 0，也不是「自古以来」（先让时间走过，读数才分得开）
        std::thread::sleep(std::time::Duration::from_millis(40));
        let born = idle_of("s-c10");
        assert!(born >= 30 && born < 5_000, "建连即算一次活动：{born}");
        h.feed_output(b"one").await;
        let just = idle_of("s-c10");
        assert!(just + 30 <= born, "输出应把计时重置：{born} → {just}");
        std::thread::sleep(std::time::Duration::from_millis(40));
        let later = idle_of("s-c10");
        assert!(
            later >= just + 30 && later - just < 5_000,
            "应随时间增长：{just} → {later}"
        );
        // 「从建连算起」数的是各自会话的建连，不是进程启动后的某个共同起点：晚建立的会话
        // 读数更小，差的正是两者相隔的时间（应用开了半小时再连的会话不该一上来就「闲置」）
        std::thread::sleep(std::time::Duration::from_millis(40));
        let late = mk_handle_id(m.center.clone(), "s-c10-late");
        register(&m, late);
        let gap = idle_of("s-c10") as i64 - idle_of("s-c10-late") as i64;
        assert!(
            gap >= 30 && gap < 5_000,
            "晚建立的会话应从它自己的建连算起：{gap}"
        );
        assert_eq!(m.output_activity().len(), 2, "每个在册会话各报一项");
        // 全程没有订阅者：快照不依赖订阅
        assert_eq!(m.debug_subscriptions().active_count, 0);
    }

    #[tokio::test]
    async fn resync_replay_and_exactly_at_watermark() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        for i in 1..=3 {
            h.feed_output(format!("c{i}").as_bytes()).await;
        }
        let (attach, _, _) = m.subscribe_output_channel("s-c10".into()).await.unwrap();
        let sub = attach.subscription_id;
        // attach 已在 seq3 捕获检查点：from=1 早于检查点 →「检查点更近」走 checkpoint（契约字面）
        assert!(matches!(
            m.resync_output("s-c10".into(), &sub, Some(1))
                .await
                .unwrap(),
            ResyncOutput::Checkpointed { .. }
        ));
        // attach 后新事件 seq4：from=3（恰为水位）→ 重放 [4]；水位包含末事件
        h.feed_output(b"c4").await;
        match m
            .resync_output("s-c10".into(), &sub, Some(3))
            .await
            .unwrap()
        {
            ResyncOutput::Replayed {
                events, end_seq, ..
            } => {
                assert_eq!(events.len(), 1);
                assert_eq!(events[0].seq, 4);
                assert_eq!(end_seq, 4);
            }
            other => panic!("expected replay, got {other:?}"),
        }
        // seq 恰等于水位（4=cur）：不重放（空 events）
        match m
            .resync_output("s-c10".into(), &sub, Some(4))
            .await
            .unwrap()
        {
            ResyncOutput::Replayed {
                events, end_seq, ..
            } => {
                assert!(events.is_empty());
                assert_eq!(end_seq, 4);
            }
            other => panic!("expected empty replay, got {other:?}"),
        }
        // UI 领先核心（不可能态）：同样空重放
        match m
            .resync_output("s-c10".into(), &sub, Some(9))
            .await
            .unwrap()
        {
            ResyncOutput::Replayed { events, .. } => assert!(events.is_empty()),
            other => panic!("expected empty replay, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn expired_subscription_rejected_without_fallback() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        h.feed_output(b"x").await;
        let old = m
            .subscribe_output_channel("s-c10".into())
            .await
            .unwrap()
            .0
            .subscription_id;
        m.unsubscribe_output("s-c10".into(), &old).await.unwrap();
        // 过期订阅：拒绝（不改任何状态），且不得回落到同 session 新订阅
        assert!(m
            .resync_output("s-c10".into(), &old, Some(1))
            .await
            .is_err());
        let new = m
            .subscribe_output_channel("s-c10".into())
            .await
            .unwrap()
            .0
            .subscription_id;
        assert_ne!(old, new);
        assert!(m
            .resync_output("s-c10".into(), &old, Some(1))
            .await
            .is_err());
        // 新订阅正常
        assert!(m.resync_output("s-c10".into(), &new, Some(1)).await.is_ok());
        // 退订幂等：重复/旧身份 no-op
        m.unsubscribe_output("s-c10".into(), &old).await.unwrap();
        m.unsubscribe_output("s-c10".into(), &new).await.unwrap();
        assert_eq!(m.debug_subscriptions().active_count, 0);
        // 会话不存在同样 no-op（UI 收尾可能晚于 close_session）
        m.unsubscribe_output("s-gone".into(), &old).await.unwrap();
    }

    #[tokio::test]
    async fn eviction_and_alt_screen_fall_back_to_checkpoint() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        for i in 1..=3 {
            h.feed_output(format!("c{i}").as_bytes()).await;
        }
        let sub = m
            .subscribe_output_channel("s-c10".into())
            .await
            .unwrap()
            .0
            .subscription_id;
        h.feed_output(b"post-attach").await;
        // 淘汰：清空重放环（模拟窗口滑出）→ checkpoint 路径
        h.replay.lock().unwrap().q.clear();
        match m
            .resync_output("s-c10".into(), &sub, Some(1))
            .await
            .unwrap()
        {
            ResyncOutput::Checkpointed {
                end_seq,
                checkpoint,
                ..
            } => {
                assert_eq!(end_seq, 4);
                let joined: String = checkpoint.buffers[0]
                    .lines
                    .iter()
                    .flatten()
                    .map(|r| r.text.as_str())
                    .collect();
                assert!(joined.contains("post-attach"));
            }
            other => panic!("expected checkpoint, got {other:?}"),
        }
        // alt_screen 活跃 → checkpoint 路径（C-03）
        h.replay.lock().unwrap().q.clear();
        h.feed_output(b"\x1b[?1049h\x1b[2J\x1b[Halt-on").await;
        match m
            .resync_output("s-c10".into(), &sub, Some(2))
            .await
            .unwrap()
        {
            ResyncOutput::Checkpointed { checkpoint, .. } => {
                assert_eq!(checkpoint.active_buffer, 1);
            }
            other => panic!("expected checkpoint for alt screen, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn checkpoint_nearer_beats_replay() {
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        h.feed_output(b"a").await; // seq 1
        let (attach, _, _) = m.subscribe_output_channel("s-c10".into()).await.unwrap();
        assert_eq!(attach.start_seq, 1); // attach 已捕获检查点 @1
        h.feed_output(b"b").await; // seq 2
                                   // from=0：检查点(@1) 比 from 更近 → checkpoint 路径（契约字面）
        match m
            .resync_output("s-c10".into(), &attach.subscription_id, Some(0))
            .await
            .unwrap()
        {
            ResyncOutput::Checkpointed { end_seq, .. } => assert_eq!(end_seq, 2),
            other => panic!("expected checkpoint, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn silent_session_sub_persists_until_explicit_unsubscribe() {
        // C-03：静默会话不得依赖 send 失败清理——stub 通道恒死，
        // 订阅仍须存活直至显式退订/会话关闭。
        let m = mgr();
        let h = mk_handle(m.center.clone());
        register(&m, h.clone());
        let _ = m.subscribe_output_channel("s-c10".into()).await.unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(m.debug_subscriptions().active_count, 1);
        // 会话关闭即自动清理
        m.sessions.lock().unwrap().remove("s-c10");
        assert_eq!(m.debug_subscriptions().active_count, 0);
    }

    #[test]
    fn replay_ring_eviction_semantics() {
        let mut ring = ReplayRing::default();
        for i in 1..=5u64 {
            ring.push(i, vec![i as u8]);
        }
        assert!(ring.covers_from(4)); // 首帧1 <= 5 → (4,∞) 可重放
        assert!(ring.covers_from(0));
        // 淘汰 1、2 → (1,∞) 不可重放，(2,∞) 可
        ring.q.pop_front();
        assert!(!ring.covers_from(0));
        assert!(ring.covers_from(1));
        ring.q.pop_front();
        assert!(!ring.covers_from(1));
        assert!(ring.covers_from(2));
        // 字节数上限淘汰
        let mut big = ReplayRing::default();
        big.push(1, vec![0u8; REPLAY_CAP_BYTES + 1]);
        big.push(2, vec![1u8]);
        assert_eq!(big.q.len(), 1); // 帧1被挤出
        assert_eq!(big.bytes, 1);
    }
}
