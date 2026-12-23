//! SSH 通路（russh 0.65）：持久 shell channel（PTY）+ 同连接 Fresh exec channel + SFTP + 持久会话无 PTY exec bridge 与安全上下文连接池。
//! 主机指纹 TOFU 记录；断线检测 + 重连；shell 集成由 core 在会话建立后注入。

pub mod pool;
pub use pool::{
    BridgeKey, BridgeKeyLocks, JumpKey, SshConnectionPool, BRIDGE_RUSSH_MAX_PACKET_SIZE,
    BRIDGE_RUSSH_WINDOW_SIZE,
};

use async_trait::async_trait;
use russh::client::{self, Handle};
use russh::keys::{decode_secret_key, PrivateKeyWithHashAlg};
use russh::Disconnect;
use russh::{Channel, ChannelMsg, ChannelWriteHalf};
use russh_sftp::protocol::StatusCode;
use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};
use session_api::ForwardStateCb;
use session_api::{
    AuthType, DirEntryS, EntryKind, EntryStat, Error, ExecOpts, ForwardId, ForwardInfo,
    ForwardSpec, PathResolved, PublishOutcome, Result,
};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, Mutex};

/// TOFU 主机指纹回调：异步（人类确认可能跨秒级等待）。None = 全接受（测试专用）。
pub type HostKeyCheck = Arc<
    dyn Fn(&str) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<bool>> + Send>>
        + Send
        + Sync,
>;

/// 2FA 人工应答门（路线图⑩）：keyboard-interactive 非密码类提示交人类应答。
/// Ok(None) = 人类取消/通道不可用（认证终止）。None 门 = 遇到非密码提示即失败。
pub type KbPromptCheck = Arc<
    dyn Fn(
            &str,
            bool,
        )
            -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Option<String>>> + Send>>
        + Send
        + Sync,
>;

/// russh Handler 的错误类型：桥接 session_api::Error 与 russh::Error（孤儿规则）。
#[derive(Debug, thiserror::Error)]
pub enum SshError {
    #[error(transparent)]
    Api(#[from] Error),
    #[error("ssh: {0}")]
    Raw(#[from] russh::Error),
}

const MAX_FORWARD_CONNECTIONS: usize = 128;

#[derive(Clone)]
struct RemoteRoute {
    target: (String, u16),
    cancel: CancellationToken,
    slots: Arc<tokio::sync::Semaphore>,
}
type RemoteRoutes = Arc<StdMutex<HashMap<u32, RemoteRoute>>>;

struct ClientHandler {
    host_key_check: Option<HostKeyCheck>,
    seen_fingerprint: Arc<Mutex<Option<String>>>,
    /// 指纹门正挂起等人类确认（TOFU 首连/变更告警/跳板确认）：CONNECT_PHASE_TIMEOUT
    /// 管的是「TCP/banner 无响应」，不能把人类读指纹的时间算进去（KI-064）。
    /// 连接侧据此滚动续窗；门自身仍受审批 DEFAULT_APPROVAL_TIMEOUT 限时。
    gate_pending: Arc<AtomicBool>,
    /// 远程转发回程路由（T42）：服务器监听端口 → 本地目标。与 SshChannel.forwards 同源注册。
    router: RemoteRoutes,
}

impl ClientHandler {
    fn fingerprint_of(key: &russh::keys::PublicKeyOrCertificate) -> String {
        match key {
            russh::keys::PublicKeyOrCertificate::PublicKey { key, .. } => key
                .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
                .to_string(),
            russh::keys::PublicKeyOrCertificate::Certificate(cert) => cert
                .public_key()
                .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
                .to_string(),
        }
    }

    /// 调人类指纹门，并在等待期间置 `gate_pending`：连接侧据此把「等人读指纹」
    /// 从 CONNECT_PHASE_TIMEOUT 的 TCP/banner 窗里摘出来（KI-064）。无论门的
    /// 结果（同意/拒绝/错误）都复位，避免一次门失败拖长后续连接的超时。
    async fn ask_human(
        &self,
        check: &HostKeyCheck,
        fp: &str,
    ) -> std::result::Result<bool, SshError> {
        self.gate_pending.store(true, Ordering::SeqCst);
        let r = check(fp).await;
        self.gate_pending.store(false, Ordering::SeqCst);
        Ok(r?)
    }
}

impl client::Handler for ClientHandler {
    type Error = SshError;

    async fn check_server_key(
        &mut self,
        server_public_key: &russh::keys::PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let fp = Self::fingerprint_of(server_public_key);
        let mut seen = self.seen_fingerprint.lock().await;
        match seen.as_ref() {
            None => {
                // 首连：交回调确认（TOFU 首连确认 / 变更告警在 core 层按 vault 记录分流）
                if let Some(check) = &self.host_key_check {
                    let ok = self.ask_human(check, &fp).await?;
                    if ok {
                        *seen = Some(fp);
                    }
                    Ok(ok)
                } else {
                    *seen = Some(fp);
                    Ok(true)
                }
            }
            Some(prev) if *prev == fp => Ok(true),
            Some(_) => {
                // 进程内已见过不同指纹：无回调一律拒绝（测试）；有回调走变更告警流程
                match &self.host_key_check {
                    Some(check) => {
                        let ok = self.ask_human(check, &fp).await?;
                        if ok {
                            *seen = Some(fp);
                        }
                        Ok(ok)
                    }
                    None => Ok(false),
                }
            }
        }
    }

    /// 远程转发的入站连接（T42 FR-8，-R）：按服务器监听端口查回程路由，
    /// 接通本地目标后双向泵；无路由（已停止/未知端口）则拒绝（丢弃 reply 即拒绝）。
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<russh::client::Msg>,
        _connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> std::result::Result<(), Self::Error> {
        let target = self.router.lock().unwrap().get(&connected_port).cloned();
        match target {
            Some(route) => {
                let Ok(slot) = route.slots.try_acquire_owned() else {
                    return Ok(());
                };
                if route.cancel.is_cancelled() {
                    return Ok(());
                }
                reply.accept().await;
                tokio::spawn(async move {
                    let _slot = slot;
                    let pump = async {
                        let Ok(mut tcp) = TcpStream::connect(route.target).await else {
                            return;
                        };
                        let mut stream = channel.into_stream();
                        let _ = tokio::io::copy_bidirectional(&mut tcp, &mut stream).await;
                    };
                    tokio::select! {
                        _ = route.cancel.cancelled() => (),
                        _ = pump => (),
                    }
                });
            }
            None => {
                // drop(reply) 自动拒绝
            }
        }
        Ok(())
    }
}

/// ProxyJump（FR-9）单跳参数：由 core 会话层从 vault 主机条目展平生成——
/// 凭据/TOFU/2FA 门都取自被引用主机自身配置（无内联凭据，信任归属单一）。
#[derive(Clone)]
pub struct JumpHop {
    pub address: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    /// password 或解密后的私钥 PEM（与 SshTarget.secret 同语义）
    pub secret: zeroize::Zeroizing<String>,
    pub host_key_check: Option<HostKeyCheck>,
    pub kb_prompt_check: Option<KbPromptCheck>,
    /// 失败归因标签（如「第1跳(bastion)」）。
    pub label: String,
}

pub struct SshTarget {
    pub address: String,
    pub port: u16,
    pub username: String,
    pub auth_type: AuthType,
    /// password 或解密后的私钥 PEM
    pub secret: zeroize::Zeroizing<String>,
    pub host_key_check: Option<HostKeyCheck>,
    /// keyboard-interactive 非密码类提示的人工应答门（2FA）。
    pub kb_prompt_check: Option<KbPromptCheck>,
    /// ProxyJump：跳板链（顺序=连接顺序，hops[0] 先连；最终目标经最后一跳的
    /// direct-tcpip 转发流握手）。空 = 直连（现行为）。
    pub hops: Vec<JumpHop>,
}

// 池只持弱引用。最后一个使用者释放传输时，显式断开 russh 主链与跳板。
impl Drop for SshChannel {
    fn drop(&mut self) {
        let handle = self.handle.get_mut().take();
        let hops = std::mem::take(self.hop_handles.get_mut());
        if handle.is_none() && hops.is_empty() {
            return;
        }
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let disconnects = handle.into_iter().chain(hops).map(|h| async move {
                    let _ = h
                        .disconnect(Disconnect::ByApplication, "last user closed", "EN")
                        .await;
                });
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(2),
                    futures::future::join_all(disconnects),
                )
                .await;
            });
        }
    }
}

pub struct SshChannel {
    bridge_only: bool,
    retired: AtomicBool,
    reconnecting: Mutex<()>,
    hop_fingerprints: Mutex<Vec<String>>,
    target: SshTarget,
    handle: Mutex<Option<Handle<ClientHandler>>>,
    /// ProxyJump：存活的跳板 Handle 链（顺序=连接顺序）。Handle 的 Drop 只打
    /// 日志不断连——close/force_close/reconnect 必须逐个显式 disconnect，
    /// 否则跳板 TCP 泄漏到进程退出。
    hop_handles: Mutex<Vec<Handle<ClientHandler>>>,
    shell: Mutex<Option<ChannelWriteHalf<russh::client::Msg>>>,
    output_tx: broadcast::Sender<Vec<u8>>,
    /// 保活订阅者：broadcast 零接收者时 send 即 Err，读泵会误判「无人听」而
    /// 永久退出（core 订阅晚于 establish 的窗口内到达的首包即触发——表现为
    /// 「连上了但终端无输出」，只能手动重连）。常驻一个永不 drop 的 Receiver
    /// 后 send 永不因零订阅失败；环形缓冲有界，不消费也无内存风险。
    #[allow(dead_code)]
    keepalive_rx: broadcast::Receiver<Vec<u8>>,
    alive: Arc<AtomicBool>,
    /// 连接代际（审查二轮 R2-2）：alive 跨重连代际共享，旧输出泵的临终
    /// `store(false)`（通道 EOF/Close）若落在新连接 establish 期间，会把
    /// 建康新连接永久判死 → pump 反复重连自翻搅。泵死亡只在代际未变时写 false。
    gen: Arc<AtomicU64>,
    size: Mutex<(u16, u16)>,
    seen_fingerprint: Arc<Mutex<Option<String>>>,
    // 端口转发（T42 FR-8）：条目表 + 远程转发回程路由（与 ClientHandler 共享）；
    // self_ref = 自身 Weak（监听任务需要 Arc 逐连接取 handle，sound 地从 &self 升回）
    forwards: StdMutex<HashMap<ForwardId, FwdEntry>>,
    router: RemoteRoutes,
    self_ref: StdMutex<Option<std::sync::Weak<SshChannel>>>,
    /// 转发状态变化回调（T44 真机冒烟补口）：装配层注入，写口触发——
    /// 见 insert_entry/mark_* 的 cb 参数。
    forward_cb: StdMutex<Option<ForwardStateCb>>,
    /// 按连接代际缓存 `hardlink@openssh.com` 扩展支持情况，避免每次上传多建一次探针通道。
    sftp_hardlink_supported: StdMutex<Option<(u64, bool)>>,
}

/// 转发条目：状态与取消令牌（local/dynamic 监听任务与 remote 的重注册都以 id 寻址）
struct FwdEntry {
    callback: Option<ForwardStateCb>,
    spec: ForwardSpec,
    /// ("Listening"|"Degraded"|"Failed", 原因)——Degraded 为数据面暂不可用（可恢复）
    state: StdMutex<(String, Option<String>)>,
    cancel: CancellationToken,
}

fn ssh_config() -> Arc<client::Config> {
    Arc::new(client::Config {
        inactivity_timeout: None,
        // 断线快速检测：5s 间隔 × 2 次无响应 ≈ 10s 内判死
        keepalive_interval: Some(std::time::Duration::from_secs(5)),
        keepalive_max: 2,
        ..Default::default()
    })
}

/// 持久会话 bridge 专用 SSH 配置（WIRE-SPEC §6 / TDD §1）：
/// 显式约束 `russh` 通道接收窗口为 256 KiB（而非默认 2 MiB），与应用层自适应
/// `STREAM_CREDIT` 联动，避免弱网 1 Mbps 下 SSH 层囤积数 MiB 缓冲拖垮 Ctrl-C 响应。
pub(crate) fn ssh_bridge_config() -> Arc<client::Config> {
    Arc::new(client::Config {
        inactivity_timeout: None,
        keepalive_interval: Some(std::time::Duration::from_secs(5)),
        keepalive_max: 2,
        window_size: BRIDGE_RUSSH_WINDOW_SIZE,
        maximum_packet_size: BRIDGE_RUSSH_MAX_PACKET_SIZE,
        ..Default::default()
    })
}

/// C4（R30）：SFTP 状态码 → 可区别错误（不存在/权限不足 → 专用变体），其余归 Io。
fn map_sftp_err(op: &str, path: &str, e: russh_sftp::client::error::Error) -> Error {
    if let russh_sftp::client::error::Error::Status(st) = &e {
        match st.status_code {
            StatusCode::NoSuchFile => return Error::SftpPathNotFound { path: path.into() },
            StatusCode::PermissionDenied => {
                return Error::SftpPermissionDenied { path: path.into() }
            }
            _ => {}
        }
    }
    Error::Io(format!("sftp {op} {path}: {e}"))
}

/// readdir 属性 / lstat 类型 → 条目种类（C4 R30）
fn kind_of(ft: russh_sftp::protocol::FileType) -> EntryKind {
    match ft {
        russh_sftp::protocol::FileType::Dir => EntryKind::Dir,
        russh_sftp::protocol::FileType::File => EntryKind::File,
        russh_sftp::protocol::FileType::Symlink => EntryKind::Symlink,
        russh_sftp::protocol::FileType::Other => EntryKind::Other,
    }
}

/// connect（TCP+banner 交换）阶段的有界窗。docker 等端口代理在容器死后仍接受
/// TCP（无 RST）——无超时则 banner 等待可挂任意久，「有限重试」退化为单次悬挂
/// （R26 §6.4：重试计数与停止重试都依赖 attempt 有界）。认证阶段不在此窗
/// （2FA 交互等待人的应答，不能限时）。
const CONNECT_PHASE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// 握手窗到点时若指纹门正挂着等人类（`gate_pending`），滚动续窗（KI-064：
/// 10s 窗本意只管 TCP/banner，此前却把用户读指纹的时间一起算——首连/指纹变更
/// 确认超过 10s 就报「host unreachable」，误导且不公平）。门自身受审批
/// DEFAULT_APPROVAL_TIMEOUT（120s）限时，续窗因此有界；无门挂起时行为与原
/// 10s 窗完全一致。
async fn connect_bounded<T, E>(
    fut: impl std::future::Future<Output = std::result::Result<T, E>>,
    gate_pending: &Arc<AtomicBool>,
) -> std::result::Result<std::result::Result<T, E>, ()> {
    let mut fut = Box::pin(fut);
    let mut deadline = tokio::time::Instant::now() + CONNECT_PHASE_TIMEOUT;
    loop {
        tokio::select! {
            // 边界确定性：同一轮里连接 future 与截止计时同时就绪时，必须让已完成的
            // 连接先赢（旧 timeout 实现即如此）。不用 biased 时 select! 随机选支，
            // 恰在 10s 边界的成功握手可能被误判超时并连 Handle 一起丢弃。
            biased;
            r = &mut fut => return Ok(r),
            _ = tokio::time::sleep_until(deadline) => {
                if gate_pending.load(Ordering::SeqCst) {
                    deadline = tokio::time::Instant::now() + CONNECT_PHASE_TIMEOUT;
                } else {
                    return Err(());
                }
            }
        }
    }
}

/// SFTP 单步网络等待的有界窗。服务器僵死（TCP 活着但对端不再应答）时 SFTP
/// 操作曾可无限悬挂：resolve/stat 的 `sftp_channel` guard 跨网络 await 持锁，
/// close/重连的 handle 锁随后被 indefinite 阻塞，传输抽屉的轮询任务也堆积。
/// 每步（非整操作）限时——大传输的总时长不受影响，只防「单步永远不来」。
const SFTP_STEP_SECS: u64 = 30;

/// SFTP 单步有界等待：内层错误交由调用方 mapper（保留 NotFound/Permission
/// 专用变体），超时统一映射为 Io（含窗口说明）。
async fn sftp_step<T, E, F, M>(fut: F, mapper: M) -> Result<T>
where
    F: std::future::Future<Output = std::result::Result<T, E>>,
    M: FnOnce(E) -> Error,
{
    match tokio::time::timeout(std::time::Duration::from_secs(SFTP_STEP_SECS), fut).await {
        Ok(r) => r.map_err(mapper),
        Err(_) => Err(Error::Io(format!(
            "sftp 步骤超时（{SFTP_STEP_SECS}s 无响应，连接可能已僵死）"
        ))),
    }
}

/// ProxyJump：逐跳失败归因——跳板上的失败包一层「第i跳(名):」便于定位；
/// 取消/门控制类错误原样透传（attempt 语义不能被包装改变）。
fn wrap_hop(hop: &JumpHop, e: Error) -> Error {
    match e {
        Error::ConnectFailed(_) | Error::AuthFailed | Error::HostKeyRejected(_) | Error::Io(_) => {
            Error::ConnectFailed(format!("{}: {}", hop.label, e))
        }
        other => other,
    }
}

impl SshChannel {
    fn forward_callback(&self) -> Option<ForwardStateCb> {
        self.forward_cb.lock().unwrap().clone()
    }

    /// 只在打开独立通道时占用共享 SSH 句柄，后续 RPC 由通道自行报告断线。
    async fn sftp_stream(
        &self,
    ) -> Result<impl tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static> {
        let guard = self.handle.lock().await;
        if guard.is_none() {
            return Err(Error::SessionClosed);
        }
        let handle = guard.as_ref().expect("checked above");
        let channel = sftp_step(handle.channel_open_session(), |e| {
            Error::ConnectFailed(format!("sftp channel: {e}"))
        })
        .await?;
        drop(guard);
        sftp_step(channel.request_subsystem(true, "sftp"), |e| {
            Error::ConnectFailed(format!("sftp subsystem: {e}"))
        })
        .await?;
        Ok(channel.into_stream())
    }

    async fn sftp_channel(&self) -> Result<russh_sftp::client::SftpSession> {
        let sftp = sftp_step(
            russh_sftp::client::SftpSession::new(self.sftp_stream().await?),
            |e| Error::ConnectFailed(format!("sftp init: {e}")),
        )
        .await?;
        Ok(sftp)
    }

    pub async fn connect(target: SshTarget, cols: u16, rows: u16) -> Result<Arc<Self>> {
        let seen = Arc::new(Mutex::new(None::<String>));
        let (output_tx, _) = broadcast::channel(4096);
        let keepalive_rx = output_tx.subscribe();
        let alive = Arc::new(AtomicBool::new(true));
        let gen = Arc::new(AtomicU64::new(0));
        let router = Arc::new(StdMutex::new(HashMap::new()));

        let chan = Arc::new(Self {
            handle: Mutex::new(None),
            hop_handles: Mutex::new(Vec::new()),
            shell: Mutex::new(None),
            output_tx,
            keepalive_rx,
            alive,
            gen,
            size: Mutex::new((cols, rows)),
            seen_fingerprint: seen.clone(),
            forwards: StdMutex::new(HashMap::new()),
            router,
            self_ref: StdMutex::new(None),
            forward_cb: StdMutex::new(None),
            sftp_hardlink_supported: StdMutex::new(None),
            bridge_only: false,
            retired: AtomicBool::new(false),
            reconnecting: Mutex::new(()),
            hop_fingerprints: Mutex::new(Vec::new()),
            target,
        });
        *chan.self_ref.lock().unwrap() = Some(Arc::downgrade(&chan));
        chan.establish().await?;
        Ok(chan)
    }

    /// 仅建立已认证 SSH 传输连接（不申请外层 PTY/Shell），用于持久会话 bridge 复用与连接池。
    /// 配置有界 256 KiB `russh` 接收窗口，且不占用额外 SSH session channel（支持 `MaxSessions=1`）。
    pub async fn connect_for_bridge(target: SshTarget) -> Result<Arc<Self>> {
        let (output_tx, keepalive_rx) = broadcast::channel(64);
        let alive = Arc::new(AtomicBool::new(true));
        let gen = Arc::new(AtomicU64::new(0));
        let seen = Arc::new(Mutex::new(None));
        let router = Arc::new(StdMutex::new(HashMap::new()));

        let chan = Arc::new(Self {
            handle: Mutex::new(None),
            hop_handles: Mutex::new(Vec::new()),
            shell: Mutex::new(None),
            output_tx,
            keepalive_rx,
            alive,
            gen,
            size: Mutex::new((80, 24)),
            seen_fingerprint: seen,
            forwards: StdMutex::new(HashMap::new()),
            router,
            self_ref: StdMutex::new(None),
            forward_cb: StdMutex::new(None),
            sftp_hardlink_supported: StdMutex::new(None),
            bridge_only: true,
            retired: AtomicBool::new(false),
            reconnecting: Mutex::new(()),
            hop_fingerprints: Mutex::new(Vec::new()),
            target,
        });
        *chan.self_ref.lock().unwrap() = Some(Arc::downgrade(&chan));
        let mut hops: Vec<Handle<ClientHandler>> = Vec::new();
        let r = chan
            .establish_chain_with_config(&mut hops, ssh_bridge_config(), false)
            .await;
        if r.is_err() {
            for h in hops.drain(..) {
                let _ = h
                    .disconnect(Disconnect::ByApplication, "bridge jump chain aborted", "EN")
                    .await;
            }
            return Err(r.unwrap_err());
        }
        *chan.hop_handles.lock().await = hops;
        Ok(chan)
    }

    /// 在已认证 SSH 连接上打开一条无 PTY `exec` 双向字节流通道（RFC 4254 §6.5），
    /// 供 `remote_daemon::client::BridgeClient` 承载 `TSSESS02` 持久会话复用协议。
    pub async fn open_exec_bridge(
        &self,
        command: &str,
    ) -> Result<russh::ChannelStream<russh::client::Msg>> {
        let guard = self.handle.lock().await;
        let handle = guard
            .as_ref()
            .ok_or_else(|| Error::ConnectFailed("ssh transport not connected".into()))?;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| Error::ConnectFailed(format!("open exec bridge channel: {e}")))?;
        drop(guard);

        channel
            .exec(true, command)
            .await
            .map_err(|e| Error::ConnectFailed(format!("exec bridge command: {e}")))?;

        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => break,
                Some(ChannelMsg::Failure) => {
                    return Err(Error::ConnectFailed(
                        "remote server rejected exec bridge request".into(),
                    ))
                }
                Some(_) => continue,
                None => {
                    return Err(Error::ConnectFailed(
                        "exec bridge channel closed before confirmation".into(),
                    ))
                }
            }
        }

        Ok(channel.into_stream())
    }

    /// 当前传输连接是否仍然存活（同步快速检查，供连接池查表用）。
    pub fn is_transport_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
            && self.handle.try_lock().map_or(true, |handle| {
                handle.as_ref().is_some_and(|h| !h.is_closed())
            })
    }

    /// 返回本次已核验通过的远端主机密钥指纹（供构建 `BridgeKey` 使用）。
    pub async fn seen_fingerprint(&self) -> Option<String> {
        self.seen_fingerprint.lock().await.clone()
    }

    /// 此次握手实际核验的跳板指纹，顺序与目标参数一致。
    pub async fn seen_hop_fingerprints(&self) -> Vec<String> {
        self.hop_fingerprints.lock().await.clone()
    }

    /// 连接 + 认证 + 打开持久 shell（PTY）。
    /// ProxyJump（FR-9）：hops 非空时逐跳建链——hop0 直接 TCP，第 i 跳经前一跳
    /// direct-tcpip 通道（into_stream 字节流）connect_stream 握手。每跳独立
    /// ClientHandler（独立 TOFU 记忆）与独立 10s 握手窗；认证/门失败归因到跳
    /// （「第i跳(名)」）。全链 Handle 存 hop_handles——Handle 的 Drop 只打日志
    /// 不断连，close/force_close/reconnect 显式拆；建链中途失败在此收口拆链。
    async fn establish(&self) -> Result<()> {
        // 代际推进不在 establish：首次连接无旧泵；reconnect 的推进已提前到
        // alive 再武装之前（闸窗口在武装与推进之间，见 reconnect）。
        let mut hops: Vec<Handle<ClientHandler>> = Vec::new();
        let r = self
            .establish_chain_with_config(
                &mut hops,
                if self.bridge_only {
                    ssh_bridge_config()
                } else {
                    ssh_config()
                },
                !self.bridge_only,
            )
            .await;
        if r.is_err() {
            for h in hops.drain(..) {
                let _ = h
                    .disconnect(Disconnect::ByApplication, "jump chain aborted", "EN")
                    .await;
            }
            return r;
        }
        *self.hop_handles.lock().await = hops;
        Ok(())
    }

    async fn establish_chain_with_config(
        &self,
        hops: &mut Vec<Handle<ClientHandler>>,
        cfg: Arc<client::Config>,
        open_pty_shell: bool,
    ) -> Result<()> {
        // —— 逐跳：hops[i] 握手成功后向下一节点（后续跳板或最终目标）开转发通道 ——
        let mut prev_stream: Option<russh::ChannelStream<russh::client::Msg>> = None;
        let mut fingerprints = Vec::new();
        for (i, hop) in self.target.hops.iter().enumerate() {
            let handler = ClientHandler {
                host_key_check: hop.host_key_check.clone(),
                seen_fingerprint: Arc::new(Mutex::new(None)),
                gate_pending: Arc::new(AtomicBool::new(false)),
                router: Arc::new(StdMutex::new(HashMap::new())),
            };
            let (next_addr, next_port) = match self.target.hops.get(i + 1) {
                Some(n) => (n.address.as_str(), n.port),
                None => (self.target.address.as_str(), self.target.port),
            };
            // handler 被 connect 消费，指纹门标志先克隆出来供超时判定共用。
            let hop_gate = handler.gate_pending.clone();
            let hop_fingerprint = handler.seen_fingerprint.clone();
            let mut handle = match prev_stream.take() {
                None => connect_bounded(
                    russh::client::connect(cfg.clone(), (hop.address.as_str(), hop.port), handler),
                    &hop_gate,
                )
                .await
                .map_err(|_| {
                    Error::ConnectFailed(format!(
                        "{}: connect timeout（10s 内未完成握手）",
                        hop.label
                    ))
                })?
                .map_err(|e| match e {
                    SshError::Api(e) => e,
                    other => Error::ConnectFailed(format!("{other}")),
                })?,
                Some(stream) => connect_bounded(
                    russh::client::connect_stream(cfg.clone(), stream, handler),
                    &hop_gate,
                )
                .await
                .map_err(|_| {
                    Error::ConnectFailed(format!(
                        "{}: connect timeout（10s 内未完成经跳板的握手）",
                        hop.label
                    ))
                })?
                .map_err(|e| match e {
                    SshError::Api(e) => e,
                    other => Error::ConnectFailed(format!("{other}")),
                })?,
            };
            if let Some(fp) = hop_fingerprint.lock().await.clone() {
                fingerprints.push(fp);
            }
            self.authenticate_node(
                &mut handle,
                &hop.username,
                &hop.auth_type,
                &hop.secret,
                &hop.kb_prompt_check,
            )
            .await
            .map_err(|e| wrap_hop(hop, e))?;
            // host 参数在跳板侧解析——写「跳板可达」的地址，不是本机可达性
            let channel = handle
                .channel_open_direct_tcpip(next_addr, next_port as u32, "127.0.0.1", 0)
                .await
                .map_err(|e| {
                    wrap_hop(
                        hop,
                        Error::ConnectFailed(format!(
                            "跳板拒绝/无法转发到 {next_addr}:{next_port}（direct-tcpip）: {e}"
                        )),
                    )
                })?;
            prev_stream = Some(channel.into_stream());
            hops.push(handle);
        }

        // —— 最终目标：无跳板=直接 TCP（原行为）；有跳板=经最后一跳转发流 ——
        let handler = ClientHandler {
            host_key_check: self.target.host_key_check.clone(),
            seen_fingerprint: self.seen_fingerprint.clone(),
            gate_pending: Arc::new(AtomicBool::new(false)),
            router: self.router.clone(),
        };
        let target_gate = handler.gate_pending.clone();
        let mut handle = match prev_stream.take() {
            None => {
                connect_bounded(
                    russh::client::connect(
                        cfg.clone(),
                        (self.target.address.as_str(), self.target.port),
                        handler,
                    ),
                    &target_gate,
                )
                .await
                .map_err(|_| {
                    Error::ConnectFailed("connect timeout（10s 内未完成 TCP/banner 交换）".into())
                })?
                .map_err(|e| match e {
                    // 指纹门拒绝等 Api 错误原样透传（UI 显示"主机指纹验证失败（…）"）
                    SshError::Api(e) => e,
                    other => Error::ConnectFailed(format!("{other}")),
                })?
            }
            Some(stream) => connect_bounded(
                russh::client::connect_stream(cfg, stream, handler),
                &target_gate,
            )
            .await
            .map_err(|_| {
                Error::ConnectFailed(
                    "connect timeout（10s 内未完成经跳板的 TCP/banner 交换）".into(),
                )
            })?
            .map_err(|e| match e {
                SshError::Api(e) => e,
                other => Error::ConnectFailed(format!("{other}")),
            })?,
        };

        self.authenticate_node(
            &mut handle,
            &self.target.username,
            &self.target.auth_type,
            &self.target.secret,
            &self.target.kb_prompt_check,
        )
        .await?;

        *self.hop_fingerprints.lock().await = fingerprints;
        if !open_pty_shell {
            *self.handle.lock().await = Some(handle);
            self.restore_remote_forwards().await;
            return Ok(());
        }

        // ---------- 认证完成，打开 PTY shell ----------

        let (cols, rows) = *self.size.lock().await;
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| Error::ConnectFailed(format!("open channel: {e}")))?;
        channel
            .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
            .await
            .map_err(|e| Error::ConnectFailed(format!("pty: {e}")))?;
        channel
            .request_shell(true)
            .await
            .map_err(|e| Error::ConnectFailed(format!("shell: {e}")))?;

        // 等待 shell 请求成功回包
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => break,
                Some(ChannelMsg::Failure) => {
                    return Err(Error::ConnectFailed("shell request failed".into()))
                }
                Some(_) => continue,
                None => return Err(Error::ConnectFailed("channel closed early".into())),
            }
        }

        // 输出泵：reader half 持续读取 → broadcast
        {
            let (mut read_half, write_half) = channel.split();
            let tx = self.output_tx.clone();
            let alive = self.alive.clone();
            let gen = self.gen.clone();
            // fetch_add 领独立号（与 transport-pty 同款）：reconnect 的 handle
            // 锁 take 后 establish 全程无锁，并发 establish 下 load 会让两个
            // 泵共享同号；fetch_add 单调递进，任何后到的新泵必使闸比较失配。
            let my_gen = gen.fetch_add(1, Ordering::SeqCst) + 1;
            tokio::spawn(async move {
                loop {
                    match read_half.wait().await {
                        Some(ChannelMsg::Data { ref data }) => {
                            if tx.send(data.to_vec()).is_err() {
                                break;
                            }
                        }
                        Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                            if tx.send(data.to_vec()).is_err() {
                                break;
                            }
                        }
                        Some(ChannelMsg::ExitStatus { .. }) => continue,
                        Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                            // 代际闸（R2-2）：只死亡自己这一代的连接——旧泵在
                            // disconnect 后才被调度时，不得撤销新连接的 alive=true
                            if gen.load(Ordering::SeqCst) == my_gen {
                                alive.store(false, Ordering::SeqCst);
                            }
                            break;
                        }
                        Some(_) => continue,
                    }
                }
            });
            *self.shell.lock().await = Some(write_half);
        }

        // 保存 shell channel 引用（写入经 data_bytes；信号写控制字节同路径）
        *self.handle.lock().await = Some(handle);
        // 重连恢复：远程转发随旧连接失效，本地/Dynamic 监听任务存活（逐连接取 handle）
        self.restore_remote_forwards().await;
        Ok(())
    }

    /// 单节点认证（ProxyJump 抽取）：跳板与最终目标共用同一套语义——密码拒绝
    /// 回落 keyboard-interactive（2FA 常见形态）、密钥/agent 通路、kb 人工门。
    async fn authenticate_node(
        &self,
        handle: &mut Handle<ClientHandler>,
        username: &str,
        auth_type: &AuthType,
        secret: &str,
        kb_gate: &Option<KbPromptCheck>,
    ) -> Result<()> {
        let auth = match auth_type {
            AuthType::Password => {
                let a = handle
                    .authenticate_password(username, secret)
                    .await
                    .map_err(|_e| Error::AuthFailed)?;
                if a.success() {
                    a
                } else {
                    // 2FA 服务器常见形态：拒绝 password 方法、只提供 keyboard-interactive
                    //（第一轮往往就是密码提示）。回落 kb 循环重试。
                    if !self.kb_loop(handle, username, secret, kb_gate).await? {
                        return Err(Error::AuthFailed);
                    }
                    russh::client::AuthResult::Success
                }
            }
            AuthType::KeyboardInteractive => {
                if !self.kb_loop(handle, username, secret, kb_gate).await? {
                    return Err(Error::AuthFailed);
                }
                russh::client::AuthResult::Success
            }
            AuthType::Key => {
                let key = decode_secret_key(secret, None).map_err(|_| Error::AuthFailed)?;
                let hash_alg = if key.algorithm().is_rsa() {
                    handle
                        .best_supported_rsa_hash()
                        .await
                        .ok()
                        .flatten()
                        .flatten()
                } else {
                    None
                };
                let with_hash = PrivateKeyWithHashAlg::new(Arc::new(key), hash_alg);
                handle
                    .authenticate_publickey(username, with_hash)
                    .await
                    .map_err(|_e| Error::AuthFailed)?
            }
            AuthType::Agent => {
                // 私钥不出 agent：逐个尝试 agent 中已加载的密钥（ssh 标准行为）。
                // 通道按平台：unix=SSH_AUTH_SOCK；windows=OpenSSH 服务命名管道
                // \\.\pipe\openssh-ssh-agent（TINYSSH_SSH_AGENT_PIPE 可覆盖，供测试/第三方 agent）。
                use russh::keys::agent::client::AgentClient;
                #[cfg(unix)]
                let mut agent = AgentClient::connect_env().await.map_err(|e| {
                    Error::ConnectFailed(format!("ssh-agent 不可达（检查 SSH_AUTH_SOCK）: {e}"))
                })?;
                #[cfg(windows)]
                let mut agent = {
                    let pipe = std::env::var("TINYSSH_SSH_AGENT_PIPE")
                        .unwrap_or_else(|_| r"\\.\pipe\openssh-ssh-agent".to_string());
                    AgentClient::connect_named_pipe(&pipe).await.map_err(|e| {
                        Error::ConnectFailed(format!(
                            "ssh-agent 不可达（命名管道 {pipe}；确认 OpenSSH Authentication \
                             Agent 服务已启动）: {e}"
                        ))
                    })?
                };
                let identities = agent
                    .request_identities()
                    .await
                    .map_err(|e| Error::ConnectFailed(format!("ssh-agent 列出密钥失败: {e}")))?;
                if identities.is_empty() {
                    return Err(Error::ConnectFailed(
                        "ssh-agent 中没有已加载的密钥（先 ssh-add）".into(),
                    ));
                }
                let best_rsa = handle
                    .best_supported_rsa_hash()
                    .await
                    .ok()
                    .flatten()
                    .flatten();
                let mut ok = false;
                for ident in &identities {
                    let key = ident.public_key().into_owned();
                    let hash_alg = if key.algorithm().is_rsa() {
                        best_rsa
                    } else {
                        None
                    };
                    match handle
                        .authenticate_publickey_with(username, key, hash_alg, &mut agent)
                        .await
                    {
                        Ok(r) if r.success() => {
                            ok = true;
                            break;
                        }
                        _ => continue,
                    }
                }
                if !ok {
                    return Err(Error::AuthFailed);
                }
                // authenticate_publickey_with 已完成认证；占位 AuthResult 满足类型
                russh::client::AuthResult::Success
            }
        };
        if !auth.success() {
            return Err(Error::AuthFailed);
        }
        Ok(())
    }

    /// 对 forwards 表中所有 Remote 条目重新请求服务器监听 + 重挂回程路由（重连后调用）。
    async fn restore_remote_forwards(&self) {
        let remotes: Vec<(ForwardId, String, u16, String, u16)> = {
            let m = self.forwards.lock().unwrap();
            m.iter()
                .filter_map(|(id, e)| match &e.spec {
                    ForwardSpec::Remote {
                        listen_addr,
                        listen_port,
                        target_host,
                        target_port,
                    } => Some((
                        id.clone(),
                        listen_addr.clone(),
                        *listen_port,
                        target_host.clone(),
                        *target_port,
                    )),
                    _ => None,
                })
                .collect()
        };
        for (id, addr, port, thost, tport) in remotes {
            // checked：快照后条目可能已被 stop 删除（审核中-5 幽灵监听防护）
            let r = self
                .request_remote_checked(&id, &addr, port, &thost, tport)
                .await;
            let mut m = self.forwards.lock().unwrap();
            if let Some(e) = m.get_mut(&id) {
                // 重连重注册：无条件写目标态（非 mark_* 条件翻转——Remote 条目
                // 的状态由重注册结果直接决定）；写后经 forward_cb 通知（全写口
                // 纪律，审核 Z1）。先 drop 再取 cb 锁：与 mark_* 的
                // forward_cb→forwards 取向严格同向，不引入反向嵌套
                match r {
                    Ok(()) => *e.state.lock().unwrap() = ("Listening".into(), None),
                    Err(msg) => *e.state.lock().unwrap() = ("Failed".into(), Some(msg)),
                }
                let callback = e.callback.clone();
                drop(m);
                if let Some(cb) = callback {
                    cb(&id);
                }
            }
        }
    }

    async fn request_remote(
        &self,
        id: &str,
        addr: &str,
        port: u16,
        thost: &str,
        tport: u16,
    ) -> std::result::Result<(), String> {
        let cancel = self
            .forwards
            .lock()
            .unwrap()
            .get(id)
            .ok_or("转发已停止")?
            .cancel
            .clone();
        let guard = self.handle.lock().await;
        let h = guard.as_ref().ok_or("会话未连接")?;
        h.tcpip_forward(addr.to_string(), port as u32)
            .await
            .map_err(|e| format!("服务器拒绝监听 {addr}:{port}：{e}"))?;
        self.router.lock().unwrap().insert(
            port as u32,
            RemoteRoute {
                target: (thost.to_string(), tport),
                cancel,
                slots: Arc::new(tokio::sync::Semaphore::new(MAX_FORWARD_CONNECTIONS)),
            },
        );
        Ok(())
    }

    /// request_remote + 停止竞态防护（审核中-5）：重连恢复与 stop_forward 并发时，
    /// 快照后条目可能已被 stop 删除——请求成功但条目不在 = 幽灵监听（服务器在听、
    /// 回程路由挂着、列表为空无从停）。此时立即撤回监听，不上路由。
    async fn request_remote_checked(
        &self,
        id: &str,
        addr: &str,
        port: u16,
        thost: &str,
        tport: u16,
    ) -> std::result::Result<(), String> {
        // 同端口查重（审查二轮 R2-4）：回程路由按端口单键索引（SSH 入站事件只带
        // 端口），两条 Remote 转发监听同端口（127.0.0.1:8080 与 0.0.0.0:8080）时
        // 后注册者会覆盖前者的回程目标——入站连接接错本地目标且无从察觉。注册前
        // 拒绝；自身重连恢复（同 id 重注册）不受影响。库内既有同端口配置在重连
        // 恢复时第二条以本错误转为 Failed 态，可见且不串台。
        {
            let m = self.forwards.lock().unwrap();
            let mut conflict: Option<String> = None;
            for (oid, e) in m.iter() {
                if oid == id {
                    continue; // 自身重连恢复：重注册同端口合法
                }
                if let ForwardSpec::Remote { listen_port, .. } = &e.spec {
                    if *listen_port == port {
                        conflict = Some(oid.clone());
                        break;
                    }
                }
            }
            if let Some(other_id) = conflict {
                return Err(format!(
                    "端口 {port} 已被另一条远程转发（{other_id}）占用——回程路由按端口索引，同端口多条远程转发会互相覆盖"
                ));
            }
        }
        let r = self.request_remote(id, addr, port, thost, tport).await;
        if r.is_ok() && self.forwards.lock().unwrap().get(id).is_none() {
            let guard = self.handle.lock().await;
            if let Some(h) = guard.as_ref() {
                let _ = h.cancel_tcpip_forward(addr.to_string(), port as u32).await;
            }
            self.router.lock().unwrap().remove(&(port as u32));
            return Err("转发已被停止（请求成功后撤销）".into());
        }
        r
    }

    /// keyboard-interactive 认证循环（路线图⑩ 2FA）。
    /// 应答策略：非回显且文本含 password/密码 的提示 → 自动用库内密码（省一次
    /// 重复输入，服务器要求的正是表单里那个密码）；其余提示（OTP/验证码等）→
    /// 人工门。无门且需要人工 → ConnectFailed 明说，不静默失败。
    async fn kb_loop(
        &self,
        handle: &mut russh::client::Handle<ClientHandler>,
        username: &str,
        secret: &str,
        kb_gate: &Option<KbPromptCheck>,
    ) -> Result<bool> {
        use russh::client::KeyboardInteractiveAuthResponse as R;
        let mut resp = handle
            .authenticate_keyboard_interactive_start(username, None)
            .await
            .map_err(|_| Error::AuthFailed)?;
        loop {
            match resp {
                R::Success => return Ok(true),
                R::Failure { .. } => return Ok(false),
                R::InfoRequest { prompts, .. } => {
                    let mut answers = Vec::with_capacity(prompts.len());
                    for p in &prompts {
                        let text = p.prompt.trim().to_lowercase();
                        let is_pw =
                            !p.echo && (text.contains("password") || p.prompt.contains("密码"));
                        let ans = if is_pw {
                            secret.to_string()
                        } else {
                            match kb_gate {
                                Some(gate) => gate(&p.prompt, p.echo).await?.ok_or_else(|| {
                                    Error::ConnectFailed(
                                        // 取消与超时同走 None：文案不得只说「被取消」冤枉超时，
                                        // 更不能落进 AuthFailed——把「取消认证」误报成凭据错误（PV R4）
                                        "服务器要求额外交互认证（2FA），人工应答被取消或超时"
                                            .into(),
                                    )
                                })?,
                                None => {
                                    return Err(Error::ConnectFailed(
                                        "服务器要求额外交互认证（2FA），但本连接未启用人工应答通道"
                                            .into(),
                                    ))
                                }
                            }
                        };
                        answers.push(ans);
                    }
                    resp = handle
                        .authenticate_keyboard_interactive_respond(answers)
                        .await
                        .map_err(|_| Error::AuthFailed)?;
                }
            }
        }
    }

    async fn write_bytes(&self, data: &[u8]) -> Result<()> {
        let guard = self.shell.lock().await;
        let w = guard.as_ref().ok_or(Error::SessionClosed)?;
        // 主 shell 写入与面板通道同款停滞护栏（审核轮 review-transport P1）：
        // russh 的 data_bytes 在窗口耗尽时只等 WINDOW_ADJUST——远端停读 stdin
        // /连接僵死时会无超时挂住，粘贴大输入尤甚（用户看到「发了没反应」）。
        // 分块 + 每块 20s 上限，与 PANE_WRITE_* 同口径；关会话/断连由外层
        // cancel 走另一条路，不必在块间查 alive（主 shell 无独立 alive 标志）。
        for chunk in data.chunks(PANE_WRITE_CHUNK) {
            match tokio::time::timeout(PANE_WRITE_STALL, w.data_bytes(chunk.to_vec())).await {
                Ok(r) => r.map_err(|e| Error::Io(format!("ssh write: {e}")))?,
                Err(_) => return Err(Error::Io("shell 写入停滞超时（远端未读取输入）".into())),
            }
        }
        Ok(())
    }

    pub async fn fingerprint(&self) -> Option<String> {
        self.seen_fingerprint.lock().await.clone()
    }
}

/// tmux 面板通道引导期积压上限：subscribe 前的字节暂存（attach 首屏绘制约几 KB，
/// 256KB 绰绰有余；超限丢最旧——积压只服务「开→订」的毫秒级窗口）。
const PANE_BOOTLOG_CAP: usize = 256 * 1024;
/// 面板通道收到 EOF 后等 Close / 迟到退出码的上限。
const PANE_EOF_GRACE: std::time::Duration = std::time::Duration::from_secs(2);
/// 面板写入分块与单块时限：远端停读（窗口耗尽）时 russh 的窗口等待只由
/// WINDOW_ADJUST 唤醒，连接恰在此时断开会永久挂住，并连带 close() 在写锁上排队。
/// 时限按「单块写完」计（不是严格的无进展计时：远端读得极慢、32KB 一块超过 20s
/// 也算超时——tmux 读 stdin 很快，实际只在窗口归零时触发）。超时/出错时已发出的
/// 块不撤回（部分写入），错误如实上报。
const PANE_WRITE_CHUNK: usize = 32 * 1024;
const PANE_WRITE_STALL: std::time::Duration = std::time::Duration::from_secs(20);

/// 面板通道打开失败的文案：sshd 单连接会话通道数有上限（MaxSessions，默认 10），
/// 主终端 + 5 格 + 文件面板 + 监控采样可能顶到——讲清原因而不是只给错误码。
fn pane_open_failure(e: &russh::Error) -> String {
    match e {
        russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::AdministrativelyProhibited) => {
            "服务器拒绝新开会话通道（可能已达 sshd 单连接会话上限 MaxSessions，默认 10）".into()
        }
        e => format!("pane channel: {e}"),
    }
}

/// tmux 面板的附加交互 PTY 通道（SshChannel::open_interactive_channel 产物）。
/// 自持读泵；不参与主通道的代际/重连——连接断开即死（alive=false），由 core
/// 按面板愿望清单重建新通道。bootlog 用 Arc 共享：读泵与返回给 core 的句柄
/// 必须看到同一份积压（先产后订窗口的补放依据）。
struct SshPaneChannel {
    write_half: Mutex<Option<ChannelWriteHalf<russh::client::Msg>>>,
    tx: broadcast::Sender<Vec<u8>>,
    /// 保活订阅者（主通道同款）：零接收者 send 即 Err，读泵会误判「无人听」退出。
    #[allow(dead_code)]
    #[allow(dead_code)]
    keepalive_rx: broadcast::Receiver<Vec<u8>>,
    /// 引导期积压（Some=尚无订阅者）：subscribe_output 首订时补放。积压推入、
    /// 广播与补放**同锁线性化**——否则落在「已订阅未取积压」空隙的块会收两次。
    bootlog: Arc<StdMutex<Option<PaneBootlog>>>,
    alive: Arc<AtomicBool>,
    /// 远端进程自行结束（收到 exit-status/exit-signal）；连接断开不置位。
    exited: Arc<AtomicBool>,
}

#[derive(Default)]
struct PaneBootlog {
    q: VecDeque<Vec<u8>>,
    bytes: usize,
}

/// 读泵单块推送：积压（尚无订阅者时）+ 广播，同一把锁内完成。
fn pane_push(
    bootlog: &StdMutex<Option<PaneBootlog>>,
    tx: &broadcast::Sender<Vec<u8>>,
    data: Vec<u8>,
) {
    let mut guard = bootlog.lock().unwrap();
    if let Some(boot) = guard.as_mut() {
        boot.bytes += data.len();
        boot.q.push_back(data.clone());
        while boot.bytes > PANE_BOOTLOG_CAP {
            match boot.q.pop_front() {
                Some(front) => boot.bytes = boot.bytes.saturating_sub(front.len()),
                None => break,
            }
        }
    }
    let _ = tx.send(data);
}

#[async_trait]
impl session_api::transport::InteractiveChannel for SshPaneChannel {
    async fn write(&self, data: &[u8]) -> Result<()> {
        let guard = self.write_half.lock().await;
        let w = guard.as_ref().ok_or(Error::SessionClosed)?;
        for chunk in data.chunks(PANE_WRITE_CHUNK) {
            // close() 先置 alive=false 再取写锁：块间见到即停——关格最多等一块的时限，
            // 不必等整段大粘贴写完（并发写者仍由写锁整段串行、不交错）
            if !self.alive.load(Ordering::SeqCst) {
                return Err(Error::SessionClosed);
            }
            match tokio::time::timeout(PANE_WRITE_STALL, w.data_bytes(chunk.to_vec())).await {
                Ok(r) => r.map_err(|e| Error::Io(format!("pane write: {e}")))?,
                Err(_) => return Err(Error::Io("面板写入超时（远端长时间未读取输入）".into())),
            }
        }
        Ok(())
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let guard = self.write_half.lock().await;
        if let Some(w) = guard.as_ref() {
            w.window_change(cols as u32, rows as u32, 0, 0)
                .await
                .map_err(|e| Error::Io(format!("pane resize: {e}")))?;
        }
        Ok(())
    }

    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
        let mut guard = self.bootlog.lock().unwrap();
        let rx = self.tx.subscribe();
        if let Some(boot) = guard.take() {
            for chunk in boot.q {
                let _ = self.tx.send(chunk);
            }
        }
        rx
    }

    async fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    fn exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    async fn close(&self) -> Result<()> {
        // 真关闭：发 CHANNEL_CLOSE（仅置旗标不够——远端 PTY 与 tmux client 会
        // 一直活到整条连接断开）。先置 alive=false：在途的分块写入块间即停、泵即刻
        // 判死，不必在写锁上排完整段写入；写半随后置 None，后续 write 快速失败。
        self.alive.store(false, Ordering::SeqCst);
        // 先 as_ref 发 Close、发送成功才 take（六轮 AR-2）：russh 的 close 是对
        // 有界出向 mpsc 的 send，取消落在挂起的 send 里时消息不进队——若此刻已把
        // 写半 take 走，弃尾补发臂的 take 拿到 None，CHANNEL_CLOSE 永远发不出，
        // 远端 PTY/tmux client 挂到整条连接关闭。as_ref 不 take：取消时槽位仍在，
        // 补发臂可重试；发送成功后才收走写半让后续 write 快速失败。
        let sent = {
            let guard = self.write_half.lock().await;
            match guard.as_ref() {
                Some(w) => w.close().await.is_ok(),
                None => true,
            }
        };
        if sent {
            self.write_half.lock().await.take();
        }
        Ok(())
    }
}

#[async_trait]
impl ChannelHandle for SshChannel {
    async fn open_exec_bridge_io(
        &self,
        cmd: &str,
    ) -> Result<Box<dyn session_api::transport::ExecBridgeIo>> {
        let stream = self.open_exec_bridge(cmd).await?;
        Ok(Box::new(stream))
    }

    async fn write(&self, data: &[u8]) -> Result<()> {
        self.write_bytes(data).await
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        *self.size.lock().await = (cols, rows);
        // resize 作用于 shell channel
        let guard = self.shell.lock().await;
        if let Some(ch) = guard.as_ref() {
            ch.window_change(cols as u32, rows as u32, 0, 0)
                .await
                .map_err(|e| Error::Io(format!("resize: {e}")))?;
        }
        Ok(())
    }

    async fn exec_fresh(
        &self,
        cmd: &str,
        opts: &ExecOpts,
        deadline: std::time::Instant,
        cancel: &CancellationToken,
    ) -> Result<FreshOutcome> {
        // 锁收窄（并发修复②）：handle 锁只罩 channel_open——此前 guard 全程持有
        // 到 exec 收尾，force_close/reconnect/close 与并发 sftp 全被单次 exec
        // 阻塞（挂死 IO 时恒等至 deadline）。通道开启后连接生命周期由 channel
        // 自持：close 抢到锁 disconnect，在途 exec 以连接错误快速失败（正确语义
        // ——关闭不再等执行，执行不再钉死关闭）。
        // cancel 即时性轮：开通道/exec 写入两个网络点也包 cancel——读环本就有
        // select 臂，此前前置段挂在死网络上时 cancel_exec 迟迟不可达。
        let mut channel = {
            let handle_guard = self.handle.lock().await;
            let handle = handle_guard.as_ref().ok_or(Error::SessionClosed)?;
            let opened = tokio::select! {
                c = handle.channel_open_session() => c,
                _ = cancel.cancelled() => return Err(Error::Cancelled),
            };
            opened.map_err(|e| Error::ConnectFailed(format!("fresh channel: {e}")))?
        };

        // env 注入：env K=V ... sh -c '<cmd>'
        // （直接 `env K=V cmd` 会让外层 shell 先展开 cmd 里的 $VAR，注入无效）
        let mut full = String::new();
        if !opts.env.is_empty() {
            full.push_str("env");
            for (k, v) in &opts.env {
                // 键白名单（审查二轮 R2-1）：键原样拼进远端 shell 命令行——`$(…)`/
                // 反引号即命令替换（发生在 env 收到参数之前）、`sh` 一类词整体改写
                // 执行结构。值转义（下两行，审计 S6）挡不住键里的替换。合法环境
                // 变量名本就只需 [A-Za-z_][A-Za-z0-9_]*，越界一律拒。
                let key_ok = k
                    .as_bytes()
                    .first()
                    .is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
                    && k.bytes()
                        .skip(1)
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_');
                if !key_ok {
                    return Err(Error::InvalidInput(format!(
                        "env 键不合法（仅允许字母/数字/下划线，首字符非数字）：{k}"
                    )));
                }
                // 值按 sh 单引号转义（与 cmd 同法；审计 S6）：env 是公共 ExecOpts
                // 字段，值含 `;`/`` ` ``/`$()` 时不转义会逃逸出 sh -c 边界——审批
                // 卡与审计只记 effective_cmd，逃逸即「审批记 A、执行 B」
                let vq = v.replace('\'', "'\\''");
                full.push_str(&format!(" {k}='{vq}'"));
            }
            let quoted = cmd.replace("'", "'\\''");
            full.push_str(&format!(" sh -c '{quoted}'"));
        } else {
            full.push_str(cmd);
        }
        let execed = tokio::select! {
            r = channel.exec(true, full.as_bytes()) => r,
            _ = cancel.cancelled() => return Err(Error::Cancelled),
        };
        execed.map_err(|e| Error::ConnectFailed(format!("exec: {e}")))?;

        let cap = opts.output_cap.unwrap_or(session_api::DEFAULT_OUTPUT_CAP);
        let mut stdout: Vec<u8> = Vec::new();
        let mut stderr: Vec<u8> = Vec::new();
        let mut truncated = false;
        let mut exit_code: Option<i32> = None;
        let mut completed = false;

        loop {
            tokio::select! {
                msg = channel.wait() => {
                    match msg {
                        Some(ChannelMsg::Data { ref data }) => {
                            if stdout.len() + data.len() <= cap {
                                stdout.extend_from_slice(data);
                            } else {
                                let take = cap.saturating_sub(stdout.len());
                                stdout.extend_from_slice(&data[..take]);
                                truncated = true;
                            }
                        }
                        Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                            if stderr.len() + data.len() <= cap {
                                stderr.extend_from_slice(data);
                            } else {
                                let take = cap.saturating_sub(stderr.len());
                                stderr.extend_from_slice(&data[..take]);
                                truncated = true;
                            }
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            exit_code = Some(exit_status as i32);
                        }
                        Some(ChannelMsg::Eof) => {
                            // EOF 后仍可能收到 ExitStatus/Close；继续等一拍
                            if exit_code.is_some() {
                                completed = true;
                                break;
                            }
                        }
                        Some(ChannelMsg::Close) => {
                            completed = exit_code.is_some();
                            break;
                        }
                        None => {
                            completed = exit_code.is_some();
                            break;
                        }
                        Some(_) => {}
                    }
                }
                _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => break,
                _ = cancel.cancelled() => break,
            }
        }
        // 收尾 close 必须有界（审核轮 review-transport P1）：russh ChannelWriteHalf::close
        // 走有界 mpsc——连接僵死且队列满时这个 await 永不返回，外层刚等到的
        // cancel/deadline 会在收尾这里重新悬挂。包 5s：到点不返回就放弃收尾，
        // 通道随 Drop 由 russh 侧尽力清。
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), channel.close()).await;

        Ok(FreshOutcome {
            exit_code,
            stdout,
            stderr,
            truncated,
            completed,
        })
    }

    async fn open_interactive_channel(
        &self,
        cmd: &str,
        cols: u16,
        rows: u16,
    ) -> Result<Box<dyn session_api::transport::InteractiveChannel>> {
        // 锁收窄（exec_fresh 同款纪律）：handle 锁只罩 channel_open。
        let mut channel = {
            let handle_guard = self.handle.lock().await;
            let handle = handle_guard.as_ref().ok_or(Error::SessionClosed)?;
            handle
                .channel_open_session()
                .await
                .map_err(|e| Error::ConnectFailed(pane_open_failure(&e)))?
        };
        let cols = cols.max(2);
        let rows = rows.max(2);
        let (tx, keepalive_rx) = broadcast::channel(1024);
        let alive = Arc::new(AtomicBool::new(true));
        let exited = Arc::new(AtomicBool::new(false));
        let bootlog = Arc::new(StdMutex::new(Some(PaneBootlog::default())));
        // 命令即通道引导期启动项（establish 的 request_shell 换成 request_exec）：
        // 远端在此 PTY 里直接跑 `tmux attach`，前台尚无交互程序，无注入难题。
        // pty-req 与 exec 各要一份回包，按请求顺序到达——只等第一份会把 exec 的
        // Failure 漏给读泵吞掉，留下不出字也不判死的空格。回包前先到的输出进积压。
        let setup: Result<()> = async {
            channel
                .request_pty(true, "xterm-256color", cols as u32, rows as u32, 0, 0, &[])
                .await
                .map_err(|e| Error::ConnectFailed(format!("pane pty: {e}")))?;
            channel
                .exec(true, cmd.as_bytes())
                .await
                .map_err(|e| Error::ConnectFailed(format!("pane exec: {e}")))?;
            let mut acked = 0;
            while acked < 2 {
                match channel.wait().await {
                    Some(ChannelMsg::Success) => acked += 1,
                    Some(ChannelMsg::Failure) => {
                        return Err(Error::ConnectFailed(if acked == 0 {
                            "远端拒绝为面板通道分配 PTY".into()
                        } else {
                            format!(
                                "远端拒绝执行：{}",
                                cmd.split_whitespace().next().unwrap_or("cmd")
                            )
                        }))
                    }
                    Some(ChannelMsg::Data { ref data })
                    | Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                        pane_push(&bootlog, &tx, data.to_vec());
                    }
                    Some(ChannelMsg::ExitStatus { .. }) | Some(ChannelMsg::ExitSignal { .. }) => {
                        exited.store(true, Ordering::SeqCst);
                    }
                    Some(_) => continue,
                    None => return Err(Error::ConnectFailed("pane channel closed early".into())),
                }
            }
            Ok(())
        }
        .await;
        if let Err(e) = setup {
            // 已开的通道必须关掉：russh 的 Channel 丢弃不发 CHANNEL_CLOSE，远端会话
            // 通道（连同已分配的 PTY）会一直挂到整条连接断开
            let _ = channel.close().await;
            return Err(e);
        }

        let (mut read_half, write_half) = channel.split();
        // 读泵：与主 shell 泵同构（Data/ExtendedData → 广播；Close/断开 → alive=false）。
        // 差异：无代际闸——面板通道不重连，死即死，core 按愿望清单重建新通道；
        // exit-status/exit-signal 记 exited（用户结束 ≠ 掉线，core 分流处置）。
        // EOF 不即刻判死：RFC 4254 不规定 EOF 与 exit-status 的先后，再收一拍
        // （≤2s，等 Close 或迟到的退出码），免得把用户 exit / C-b d 误判成掉线。
        // 宽限到点无 Close 不与真 Close 同臂判死（找茬四轮 A3）：重负载/慢链路下
        // Close 迟到 >2s 时，用户刚 exit 的格子会被误判掉线、自动重建复活出双
        // client——超时先续期一拍再判；两拍仍无 Close 才按掉线收（死网络自限 4s）。
        {
            let tx = tx.clone();
            let bootlog = bootlog.clone();
            let alive = alive.clone();
            let exited = exited.clone();
            tokio::spawn(async move {
                let mut eof_deadline: Option<tokio::time::Instant> = None;
                let mut eof_extends: u8 = 0;
                loop {
                    let msg = match eof_deadline {
                        None => read_half.wait().await,
                        Some(dl) => match tokio::time::timeout_at(dl, read_half.wait()).await {
                            Ok(m) => m,
                            Err(_) => {
                                if eof_extends < 1 {
                                    eof_extends += 1;
                                    eof_deadline =
                                        Some(tokio::time::Instant::now() + PANE_EOF_GRACE);
                                    continue;
                                }
                                None
                            }
                        },
                    };
                    match msg {
                        Some(ChannelMsg::Data { ref data }) => {
                            pane_push(&bootlog, &tx, data.to_vec());
                        }
                        Some(ChannelMsg::ExtendedData { ref data, .. }) => {
                            pane_push(&bootlog, &tx, data.to_vec());
                        }
                        Some(ChannelMsg::ExitStatus { .. })
                        | Some(ChannelMsg::ExitSignal { .. }) => {
                            exited.store(true, Ordering::SeqCst);
                        }
                        Some(ChannelMsg::Eof) => {
                            eof_extends = 0;
                            eof_deadline.get_or_insert_with(|| {
                                tokio::time::Instant::now() + PANE_EOF_GRACE
                            });
                        }
                        Some(ChannelMsg::Close) | None => {
                            alive.store(false, Ordering::SeqCst);
                            break;
                        }
                        Some(_) => continue,
                    }
                }
            });
        }
        Ok(Box::new(SshPaneChannel {
            write_half: Mutex::new(Some(write_half)),
            tx,
            keepalive_rx,
            bootlog,
            alive,
            exited,
        }))
    }

    async fn signal(&self, sig: TransportSignal) -> Result<()> {
        match sig {
            TransportSignal::Interrupt => self.write_bytes(&[0x03]).await,
            TransportSignal::Quit => self.write_bytes(&[0x1c]).await,
            TransportSignal::Terminate | TransportSignal::Kill => {
                // RFC 4254 §6.9 请求不带回执，成功只代表请求已提交。
                let signal = if sig == TransportSignal::Terminate {
                    russh::Sig::TERM
                } else {
                    russh::Sig::KILL
                };
                let guard = self.shell.lock().await;
                let shell = guard
                    .as_ref()
                    .ok_or_else(|| Error::Io("SSH shell 未连接".into()))?;
                shell
                    .signal(signal)
                    .await
                    .map_err(|e| Error::Io(format!("SSH signal: {e}")))
            }
        }
    }

    async fn force_close(&self) -> Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        if let Some(handle) = self.handle.lock().await.as_ref() {
            let _ = handle
                .disconnect(Disconnect::ByApplication, "force close", "EN")
                .await;
        }
        // ProxyJump：跳板链一并拆（Handle Drop 只打日志不断连）
        for h in self.hop_handles.lock().await.drain(..) {
            let _ = h
                .disconnect(Disconnect::ByApplication, "force close", "EN")
                .await;
        }
        Ok(())
    }

    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
        self.output_tx.subscribe()
    }

    async fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
            && self
                .handle
                .lock()
                .await
                .as_ref()
                .map(|h| !h.is_closed())
                .unwrap_or(false)
    }

    async fn reconnect(&self) -> Result<()> {
        let _guard = self.reconnecting.lock().await;
        if self.retired.load(Ordering::SeqCst) {
            return Err(Error::ConnectFailed(
                "主机认证信息已更新，请重新打开连接".into(),
            ));
        }
        // 同一连接上的多个会话可能同时发现断线。后到的重连不能拆掉刚恢复的桥。
        if self.bridge_only && self.is_alive().await {
            return Ok(());
        }
        // 断开旧连接，重建
        if let Some(old) = self.handle.lock().await.take() {
            let _ = old
                .disconnect(Disconnect::ByApplication, "reconnect", "EN")
                .await;
        }
        // ProxyJump：旧链先拆再重建（establish 只写不清——残留 Handle 泄漏）
        for h in self.hop_handles.lock().await.drain(..) {
            let _ = h
                .disconnect(Disconnect::ByApplication, "reconnect", "EN")
                .await;
        }
        // 代际推进必须先于 alive 再武装（与 transport-pty respawn 同款补口）：
        // 旧泵 teardown 的代际闸若恰在「武装后、establish 开头推进前」的窗口
        // 执行，gen 未变仍等于其 my_gen，会把刚武装的 alive=true 撤销。
        self.gen.fetch_add(1, Ordering::SeqCst);
        self.alive.store(true, Ordering::SeqCst);
        let result = self.establish().await;
        if result.is_err() {
            self.alive.store(false, Ordering::SeqCst);
        }
        result
    }

    async fn close(&self) -> Result<()> {
        self.alive.store(false, Ordering::SeqCst);
        // T42：关闭会话即停全部转发——本地/-D 监听任务持有 Arc<Self>，
        // 不取消会连监听 socket 一起泄漏（端口被占到进程退出）
        let entries: Vec<FwdEntry> = self
            .forwards
            .lock()
            .unwrap()
            .drain()
            .map(|(_, e)| e)
            .collect();
        self.router.lock().unwrap().clear();
        for e in entries {
            e.cancel.cancel();
        }
        if let Some(handle) = self.handle.lock().await.take() {
            let _ = handle
                .disconnect(Disconnect::ByApplication, "session closed", "EN")
                .await;
        }
        // ProxyJump：跳板链一并拆
        for h in self.hop_handles.lock().await.drain(..) {
            let _ = h
                .disconnect(Disconnect::ByApplication, "session closed", "EN")
                .await;
        }
        Ok(())
    }

    async fn upload(
        &self,
        local: &std::path::Path,
        remote: &str,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        // 锁收窄（并发修复②，upload/download/list_dir 同款）：handle 锁只罩
        // channel_open——大传输此前把锁拿在手里到传完，close/reconnect 与
        // sftp_list（文件面板）全被阻塞数分钟；sftp 会话自 channel 派生后
        // guard 即死重。close disconnect → 在途传输以连接错误快速失败。
        let channel = {
            let handle_guard = self.handle.lock().await;
            let handle = handle_guard.as_ref().ok_or(Error::SessionClosed)?;
            sftp_step(handle.channel_open_session(), |e| {
                Error::ConnectFailed(format!("sftp channel: {e}"))
            })
            .await?
        };
        sftp_step(channel.request_subsystem(true, "sftp"), |e| {
            Error::ConnectFailed(format!("sftp subsystem: {e}"))
        })
        .await?;
        let sftp = sftp_step(
            russh_sftp::client::SftpSession::new(channel.into_stream()),
            |e| Error::ConnectFailed(format!("sftp init: {e}")),
        )
        .await?;

        // 先开本地源、后 create 远端（审查二轮 R2-5）：create=CREATE|TRUNCATE|WRITE，
        // 顺序倒置时本地打不开会把远端既有文件清零。当前调用方都走 stage_plan 的
        // temp+hardlink 编排（失败 cleanup_temp）无实害，但这是契约层隐患——
        // 可失败的前置校验必须先于截断远端的副作用。
        let mut src = tokio::fs::File::open(local)
            .await
            .map_err(|e| Error::Io(format!("open {}: {e}", local.display())))?;
        let total_len = tokio::fs::metadata(local).await.ok().map(|m| m.len());
        let mut file = sftp_step(sftp.create(remote), |e| {
            Error::Io(format!("sftp create {remote}: {e}"))
        })
        .await?;
        let mut total = 0u64;
        let mut buf = [0u8; 65536];
        loop {
            if cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let n = sftp_step(src.read(&mut buf), |e| Error::Io(format!("read: {e}"))).await?;
            if n == 0 {
                break;
            }
            sftp_step(file.write_all(&buf[..n]), |e| {
                Error::Io(format!("sftp write: {e}"))
            })
            .await?;
            total += n as u64;
            progress(total, total_len);
        }
        // 收尾必须等远端确认全部在途 WRITE 与 CLOSE（六轮 AF-1）：russh-sftp 的
        // File::poll_write 管线化——write_all 即返 Ok，远端写失败（ENOSPC/配额/
        // 权限）滞留在 ack 队列，只在 flush/close 浮出。此前 flush().ok() 吞错 +
        // drop 不排 ack，尾部失败的传输按 Ok(total) 发布截断文件。close()=排干
        // ack + 发 CLOSE + 等远端 status（自带 SFTP_STEP_SECS 僵死护栏）。
        sftp_step(file.close(), |e| {
            Error::Io(format!("sftp close {remote}: {e}"))
        })
        .await?;
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        Ok(total)
    }

    async fn download(
        &self,
        remote: &str,
        local: &std::path::Path,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        // 锁收窄（并发修复②，upload/download/list_dir 同款）：handle 锁只罩
        // channel_open——大传输此前把锁拿在手里到传完，close/reconnect 与
        // sftp_list（文件面板）全被阻塞数分钟；sftp 会话自 channel 派生后
        // guard 即死重。close disconnect → 在途传输以连接错误快速失败。
        let channel = {
            let handle_guard = self.handle.lock().await;
            let handle = handle_guard.as_ref().ok_or(Error::SessionClosed)?;
            sftp_step(handle.channel_open_session(), |e| {
                Error::ConnectFailed(format!("sftp channel: {e}"))
            })
            .await?
        };
        sftp_step(channel.request_subsystem(true, "sftp"), |e| {
            Error::ConnectFailed(format!("sftp subsystem: {e}"))
        })
        .await?;
        let sftp = sftp_step(
            russh_sftp::client::SftpSession::new(channel.into_stream()),
            |e| Error::ConnectFailed(format!("sftp init: {e}")),
        )
        .await?;

        let mut file = sftp_step(sftp.open(remote), |e| {
            Error::Io(format!("sftp open {remote}: {e}"))
        })
        .await?;
        let total_len = sftp.metadata(remote).await.ok().and_then(|a| a.size);
        if let Some(parent) = local.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| Error::Io(format!("mkdir: {e}")))?;
        }
        let mut dst = tokio::fs::File::create(local)
            .await
            .map_err(|e| Error::Io(format!("create {}: {e}", local.display())))?;
        let mut total = 0u64;
        let mut buf = [0u8; 65536];
        loop {
            if cancel.is_cancelled() {
                return Err(Error::Cancelled);
            }
            let n = sftp_step(file.read(&mut buf), |e| {
                Error::Io(format!("sftp read: {e}"))
            })
            .await?;
            if n == 0 {
                break;
            }
            sftp_step(dst.write_all(&buf[..n]), |e| {
                Error::Io(format!("write: {e}"))
            })
            .await?;
            total += n as u64;
            progress(total, total_len);
        }
        drop(dst);
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        Ok(total)
    }

    /// 列目录（T41 FR-7）：临时 SFTP 通道 readdir（与上传下载同模式，无持久会话生命周期负担）。
    /// kind=条目自身类型（readdir 属性 lstat 语义）；size/mtime 未知为 None（§352 不伪造零值）。
    async fn list_dir(&self, path: &str) -> Result<Vec<DirEntryS>> {
        // 锁收窄（并发修复②，upload/download/list_dir 同款）：handle 锁只罩
        // channel_open——大传输此前把锁拿在手里到传完，close/reconnect 与
        // sftp_list（文件面板）全被阻塞数分钟；sftp 会话自 channel 派生后
        // guard 即死重。close disconnect → 在途传输以连接错误快速失败。
        let channel = {
            let handle_guard = self.handle.lock().await;
            let handle = handle_guard.as_ref().ok_or(Error::SessionClosed)?;
            sftp_step(handle.channel_open_session(), |e| {
                Error::ConnectFailed(format!("sftp channel: {e}"))
            })
            .await?
        };
        sftp_step(channel.request_subsystem(true, "sftp"), |e| {
            Error::ConnectFailed(format!("sftp subsystem: {e}"))
        })
        .await?;
        let sftp = sftp_step(
            russh_sftp::client::SftpSession::new(channel.into_stream()),
            |e| Error::ConnectFailed(format!("sftp init: {e}")),
        )
        .await?;

        let rd = sftp_step(sftp.read_dir(path), |e| map_sftp_err("readdir", path, e)).await?;
        let mut out: Vec<DirEntryS> = rd
            .filter(|e| !matches!(e.file_name().as_str(), "." | ".."))
            .map(|e| {
                let m = e.metadata();
                let name = e.file_name();
                DirEntryS {
                    name,
                    is_dir: m.is_dir(),
                    kind: Some(kind_of(m.file_type())),
                    size: m.size,
                    mtime: m.mtime.map(|v| v as i64),
                    hidden: e.file_name().starts_with('.'),
                }
            })
            .collect();
        // 目录在前、名称不区分大小写排序（浏览可预期性）
        out.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        Ok(out)
    }

    /// C4（R30）：路径规范化。path=None → SFTP 初始目录（canonicalize "."）。
    async fn resolve_path(&self, path: Option<&str>) -> Result<PathResolved> {
        let target = path.unwrap_or(".");
        let sftp = self.sftp_channel().await?;
        let canon = sftp_step(sftp.canonicalize(target), |e| {
            map_sftp_err("realpath", target, e)
        })
        .await?;
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        Ok(PathResolved { canonical: canon })
    }

    /// C4（R30）：条目元数据。kind/symlink_target=lstat 语义；is_dir/size/mtime=
    /// 跟随语义（链接取目标，失败回落链接本体）；canonical 悬空链接为 None（§352 不猜路径）。
    async fn stat_entry(&self, path: &str) -> Result<EntryStat> {
        let sftp = self.sftp_channel().await?;
        let lst = sftp_step(sftp.symlink_metadata(path), |e| {
            map_sftp_err("lstat", path, e)
        })
        .await?;
        let ft = lst.file_type();
        let kind = Some(kind_of(ft));
        let symlink_target = if ft.is_symlink() {
            sftp_step(sftp.read_link(path), |e| {
                Error::Io(format!("sftp readlink {path}: {e}"))
            })
            .await
            .ok()
        } else {
            None
        };
        let md = if ft.is_symlink() {
            match sftp_step(sftp.metadata(path), |e| {
                Error::Io(format!("sftp stat {path}: {e}"))
            })
            .await
            {
                Ok(m) => m,
                Err(_) => lst, // 悬空链接/超时等：回落链接本体，size/mtime 照服务器所报
            }
        } else {
            lst
        };
        let canonical = sftp_step(sftp.canonicalize(path), |e| {
            map_sftp_err("realpath", path, e)
        })
        .await
        .ok();
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        Ok(EntryStat {
            canonical,
            kind,
            is_dir: md.is_dir(),
            size: md.size,
            mtime: md.mtime.map(|v| v as i64),
            symlink_target,
        })
    }

    async fn supports_hardlink_publish(&self) -> Result<bool> {
        let gen = self.gen.load(Ordering::Acquire);
        if let Some((cached_gen, ok)) = *self.sftp_hardlink_supported.lock().unwrap() {
            if cached_gen == gen {
                return Ok(ok);
            }
        }
        let s = russh_sftp::client::RawSftpSession::new(self.sftp_stream().await?);
        let ver = sftp_step(s.init(), |e| {
            Error::ConnectFailed(format!("sftp init: {e}"))
        })
        .await?;
        let supported = ver
            .extensions
            .get("hardlink@openssh.com")
            .is_some_and(|v| v == "1");
        drop(s);
        *self.sftp_hardlink_supported.lock().unwrap() = Some((gen, supported));
        Ok(supported)
    }

    /// C6/R34 DF6.1：hardlink@openssh.com 原子 no-clobber 发布。
    /// Ok(false)=扩展未声明（init 探明）→ Unsupported；Status 应答=确定未提交
    /// （服务端已裁决失败，含目标已存在竞态）→ Rejected；IO/Timeout 等=请求已
    /// 发出、应答丢失/失稳 → Ambiguous（提交与否不可知，调用方落 OutcomeUnknown）。
    async fn publish_hardlink(&self, existing: &str, new: &str) -> Result<PublishOutcome> {
        let sftp = self.sftp_channel().await?;
        let r = match tokio::time::timeout(
            std::time::Duration::from_secs(SFTP_STEP_SECS),
            sftp.hardlink(existing, new),
        )
        .await
        {
            Ok(r) => r,
            // 请求已发出、30s 无应答——提交与否不可知，与 IO/Timeout 同口径
            Err(_) => return Ok(PublishOutcome::Ambiguous),
        };
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        match r {
            Ok(true) => Ok(PublishOutcome::Committed),
            Ok(false) => Ok(PublishOutcome::Unsupported),
            Err(russh_sftp::client::error::Error::Status(st)) => Ok(PublishOutcome::Rejected(
                format!("{} {}", st.status_code, st.error_message),
            )),
            Err(_e) => Ok(PublishOutcome::Ambiguous),
        }
    }

    async fn preview_bytes(&self, path: &str, limit: usize) -> Result<Vec<u8>> {
        text_file::Editor::open(self)
            .await?
            .bytes(path, limit)
            .await
            .map(|v| v.0)
    }
    async fn read_remote_text(&self, _path: &str) -> Result<TextSnapshot> {
        text_file::Editor::open(self).await?.read(_path).await
    }
    async fn replace_remote_text(
        &self,
        _path: &str,
        _expected: &str,
        _text: &str,
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<TextSnapshot> {
        text_file::Editor::open(self)
            .await?
            .replace(_path, _expected, _text, valid)
            .await
    }

    async fn upload_private_png(
        &self,
        path: &str,
        bytes: &[u8],
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<u32> {
        clipboard::upload(self, path, bytes, valid).await
    }

    async fn remove_private_png(
        &self,
        path: &str,
        uid: u32,
        size: u64,
        digest: [u8; 32],
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<()> {
        clipboard::remove(self, path, uid, size, digest, valid).await
    }

    /// C6/R34：远端文件删除（temp 清理；不存在=幂等 Ok）。
    async fn remove_file(&self, path: &str) -> Result<()> {
        let sftp = self.sftp_channel().await?;
        let r = match tokio::time::timeout(
            std::time::Duration::from_secs(SFTP_STEP_SECS),
            sftp.remove_file(path),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => {
                return Err(Error::Io(format!(
                    "sftp remove {path}: 超时（{SFTP_STEP_SECS}s 无响应）"
                )))
            }
        };
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        match r {
            Ok(()) => Ok(()),
            Err(russh_sftp::client::error::Error::Status(st))
                if st.status_code == StatusCode::NoSuchFile =>
            {
                Ok(())
            }
            Err(e) => Err(map_sftp_err("remove", path, e)),
        }
    }

    /// #29：远端重命名（no-clobber）。SFTP rename 在服务端多为 POSIX 语义会静默
    /// 覆盖既有目标，故先 lstat 目标——存在即拒绝，只有 NoSuchFile 才动手。
    /// 判存在与改名之间仍有外部进程竞态窗口（与本地实现同款口径，如实声明）。
    async fn rename_entry(&self, from: &str, to: &str) -> Result<()> {
        if from == to {
            return Err(Error::InvalidInput("新名称与原名称相同".into()));
        }
        let sftp = self.sftp_channel().await?;
        let probe = sftp_step(sftp.symlink_metadata(to), |e| map_sftp_err("lstat", to, e)).await;
        match probe {
            Ok(_) => {
                let _ = sftp_step(sftp.close(), |ce| Error::Io(format!("sftp close: {ce}"))).await;
                return Err(Error::InvalidInput(format!("目标已存在，未覆盖：{to}")));
            }
            Err(Error::SftpPathNotFound { .. }) => {}
            Err(e) => {
                let _ = sftp_step(sftp.close(), |ce| Error::Io(format!("sftp close: {ce}"))).await;
                return Err(e);
            }
        }
        let r = match tokio::time::timeout(
            std::time::Duration::from_secs(SFTP_STEP_SECS),
            sftp.rename(from, to),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => {
                return Err(Error::Io(format!(
                    "sftp rename {from} → {to}: 超时（{SFTP_STEP_SECS}s 无响应）"
                )))
            }
        };
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        match r {
            Ok(()) => Ok(()),
            Err(e) => Err(map_sftp_err("rename", from, e)),
        }
    }

    /// #29：远端目录删除（**不递归**——非空由服务端裁决失败，绝不连带子树；
    /// 不存在=幂等 Ok，与 remove_file 同口径）。
    async fn remove_dir(&self, path: &str) -> Result<()> {
        let sftp = self.sftp_channel().await?;
        let r = match tokio::time::timeout(
            std::time::Duration::from_secs(SFTP_STEP_SECS),
            sftp.remove_dir(path),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => {
                return Err(Error::Io(format!(
                    "sftp rmdir {path}: 超时（{SFTP_STEP_SECS}s 无响应）"
                )))
            }
        };
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        match r {
            Ok(()) => Ok(()),
            Err(russh_sftp::client::error::Error::Status(st))
                if st.status_code == StatusCode::NoSuchFile =>
            {
                Ok(())
            }
            Err(russh_sftp::client::error::Error::Status(st)) => Err(Error::Io(format!(
                "sftp rmdir {path}: {} {}",
                st.status_code, st.error_message
            ))),
            Err(e) => Err(map_sftp_err("rmdir", path, e)),
        }
    }

    /// #29：远端建目录（**不递归**——父目录不存在由服务端裁决失败；no-clobber）。
    /// SFTP mkdir 对已存在目标本就失败，但各服务端回的状态码不一（OpenSSH 回
    /// FAILURE 而非 SSH_FX_FILE_ALREADY_EXISTS，前端只会看到一条笼统 IO 错误），也
    /// 分不清「同名目录」「被文件占着」「悬空链接」——故先 lstat 目标，存在即给与
    /// 重命名同款的「未创建」提示，只有 NoSuchFile 才动手。判存在与建目录之间的
    /// 竞态由服务端 mkdir 自身兜底（已存在必失败，既有条目不受影响）。
    async fn make_dir(&self, path: &str) -> Result<()> {
        let sftp = self.sftp_channel().await?;
        let probe = sftp_step(sftp.symlink_metadata(path), |e| {
            map_sftp_err("lstat", path, e)
        })
        .await;
        match probe {
            Ok(_) => {
                let _ = sftp_step(sftp.close(), |ce| Error::Io(format!("sftp close: {ce}"))).await;
                return Err(Error::InvalidInput(format!("目标已存在，未创建：{path}")));
            }
            Err(Error::SftpPathNotFound { .. }) => {}
            Err(e) => {
                let _ = sftp_step(sftp.close(), |ce| Error::Io(format!("sftp close: {ce}"))).await;
                return Err(e);
            }
        }
        let r = match tokio::time::timeout(
            std::time::Duration::from_secs(SFTP_STEP_SECS),
            sftp.create_dir(path),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => {
                return Err(Error::Io(format!(
                    "sftp mkdir {path}: 超时（{SFTP_STEP_SECS}s 无响应）"
                )))
            }
        };
        let _ = sftp_step(sftp.close(), |e| Error::Io(format!("sftp close: {e}"))).await;
        match r {
            Ok(()) => Ok(()),
            Err(e) => Err(map_sftp_err("mkdir", path, e)),
        }
    }

    // ---- 端口转发（T42 FR-8）----

    async fn start_forward(&self, spec: ForwardSpec) -> Result<ForwardId> {
        let cb = self.forward_cb.lock().unwrap().clone();
        self.start_forward_for(spec, cb).await
    }

    async fn stop_forward(&self, id: &ForwardId) -> Result<()> {
        let entry = self.forwards.lock().unwrap().remove(id);
        let Some(e) = entry else {
            return Err(Error::InvalidInput("转发不存在或已停止".into()));
        };
        e.cancel.cancel();
        if let Some(cb) = e.callback.as_ref() {
            cb(id);
        }
        if let ForwardSpec::Remote {
            listen_addr,
            listen_port,
            ..
        } = &e.spec
        {
            self.router.lock().unwrap().remove(&(*listen_port as u32));
            let guard = self.handle.lock().await;
            if let Some(h) = guard.as_ref() {
                let _ = h
                    .cancel_tcpip_forward(listen_addr.clone(), *listen_port as u32)
                    .await;
            }
        }
        Ok(())
    }

    async fn list_forwards(&self) -> Result<Vec<ForwardInfo>> {
        let m = self.forwards.lock().unwrap();
        Ok(m.iter()
            .map(|(id, e)| {
                let (state, error) = e.state.lock().unwrap().clone();
                ForwardInfo {
                    id: id.clone(),
                    spec: e.spec.clone(),
                    state,
                    error,
                }
            })
            .collect())
    }

    fn set_forward_event_cb(&self, cb: ForwardStateCb) {
        *self.forward_cb.lock().unwrap() = Some(cb);
    }
}

impl SshChannel {
    /// 同一 SSH 传输可承载多个会话，各自订阅自己的转发状态。
    pub async fn start_forward_for(
        &self,
        spec: ForwardSpec,
        cb: Option<ForwardStateCb>,
    ) -> Result<ForwardId> {
        let id = format!("f-{}", uuid::Uuid::new_v4());
        match spec.clone() {
            ForwardSpec::Local {
                listen_addr,
                listen_port,
                target_host,
                target_port,
            } => {
                if listen_port == 0 {
                    return Err(Error::ForwardListenFailed {
                        field: "listen".into(),
                        reason: "监听端口须为 1–65535".into(),
                    });
                }
                if target_host.trim().is_empty() || target_port == 0 {
                    return Err(Error::ForwardListenFailed {
                        field: "target".into(),
                        reason: "目标主机与端口（1–65535）不能为空".into(),
                    });
                }
                validate_local_listen_addr(&listen_addr)?;
                let listener = TcpListener::bind((listen_addr.as_str(), listen_port))
                    .await
                    .map_err(|e| Error::ForwardListenFailed {
                        field: "listen".into(),
                        reason: format!("本地监听 {listen_addr}:{listen_port} 失败：{e}"),
                    })?;
                let cancel = CancellationToken::new();
                let arc = self.self_arc()?;
                // 目标在 spawn 时捕获（审核中-1）：条目 spec 从不变更，逐连接按端口反查
                // HashMap 只会引入同端口多绑定（127.0.0.1 与 0.0.0.0 可并存）的串台
                tokio::spawn(run_local_forward(
                    arc,
                    listener,
                    Some((target_host, target_port)),
                    id.clone(),
                    cancel.clone(),
                ));
                insert_entry(&self.forwards, &cb, &id, spec, cancel)?;
            }
            ForwardSpec::Remote {
                listen_addr,
                listen_port,
                target_host,
                target_port,
            } => {
                if listen_port == 0 {
                    return Err(Error::ForwardListenFailed {
                        field: "listen".into(),
                        reason: "监听端口须为 1–65535".into(),
                    });
                }
                if target_host.trim().is_empty() || target_port == 0 {
                    return Err(Error::ForwardListenFailed {
                        field: "target".into(),
                        reason: "目标主机与端口（1–65535）不能为空".into(),
                    });
                }
                let cancel = CancellationToken::new();
                insert_entry(&self.forwards, &cb, &id, spec, cancel)?;
                if let Err(msg) = self
                    .request_remote_checked(
                        &id,
                        &listen_addr,
                        listen_port,
                        &target_host,
                        target_port,
                    )
                    .await
                {
                    mark_failed(&self.forwards, &cb, &id, msg);
                }
            }
            ForwardSpec::Dynamic {
                listen_addr,
                listen_port,
            } => {
                if listen_port == 0 {
                    return Err(Error::ForwardListenFailed {
                        field: "listen".into(),
                        reason: "监听端口须为 1–65535".into(),
                    });
                }
                let listen_addr = dynamic_loopback(&listen_addr)?;

                let listener = TcpListener::bind((listen_addr.as_str(), listen_port))
                    .await
                    .map_err(|e| Error::ForwardListenFailed {
                        field: "listen".into(),
                        reason: format!("本地监听 {listen_addr}:{listen_port} 失败：{e}"),
                    })?;
                let cancel = CancellationToken::new();
                let arc = self.self_arc()?;
                tokio::spawn(run_local_forward(
                    arc,
                    listener,
                    None,
                    id.clone(),
                    cancel.clone(),
                ));
                insert_entry(&self.forwards, &cb, &id, spec, cancel)?;
            }
        }
        Ok(id)
    }
}

fn insert_entry(
    m: &StdMutex<HashMap<ForwardId, FwdEntry>>,
    cb: &Option<ForwardStateCb>,
    id: &str,
    spec: ForwardSpec,
    cancel: CancellationToken,
) -> Result<()> {
    let mut entries = m.lock().unwrap();
    if let ForwardSpec::Remote { listen_port, .. } = &spec {
        if entries.values().any(
            |e| matches!(&e.spec, ForwardSpec::Remote { listen_port: p, .. } if p == listen_port),
        ) {
            return Err(Error::ForwardListenFailed {
                field: "listen".into(),
                reason: format!("端口 {listen_port} 已有远程转发"),
            });
        }
    }
    entries.insert(
        id.to_string(),
        FwdEntry {
            callback: cb.clone(),
            spec,
            state: StdMutex::new(("Listening".into(), None)),
            cancel,
        },
    );
    drop(entries);
    if let Some(cb) = cb.as_ref() {
        cb(&id.to_string());
    }
    Ok(())
}

fn mark_failed(
    m: &StdMutex<HashMap<ForwardId, FwdEntry>>,
    cb: &Option<ForwardStateCb>,
    id: &str,
    msg: String,
) {
    transition_forward(m, cb, id, None, "Failed", Some(msg));
}

fn mark_degraded(
    m: &StdMutex<HashMap<ForwardId, FwdEntry>>,
    cb: &Option<ForwardStateCb>,
    id: &str,
    msg: &str,
) {
    transition_forward(
        m,
        cb,
        id,
        Some("Listening"),
        "Degraded",
        Some(msg.to_owned()),
    );
}

fn mark_recovered(
    m: &StdMutex<HashMap<ForwardId, FwdEntry>>,
    cb: &Option<ForwardStateCb>,
    id: &str,
) {
    transition_forward(m, cb, id, Some("Degraded"), "Listening", None);
}

fn transition_forward(
    m: &StdMutex<HashMap<ForwardId, FwdEntry>>,
    fallback: &Option<ForwardStateCb>,
    id: &str,
    from: Option<&str>,
    to: &str,
    reason: Option<String>,
) {
    let notify = {
        let entries = m.lock().unwrap();
        let Some(e) = entries.get(id) else { return };
        let mut state = e.state.lock().unwrap();
        if from.is_some_and(|required| state.0 != required) {
            return;
        }
        *state = (to.into(), reason);
        e.callback.clone().or_else(|| fallback.clone())
    };
    if let Some(cb) = notify {
        cb(&id.to_string());
    }
}

// SOCKS5 只有 NO AUTH，拒绝网卡地址和通配符。固定 localhost 避免解析漂移。
fn dynamic_loopback(addr: &str) -> Result<String> {
    if addr.eq_ignore_ascii_case("localhost") {
        return Ok("127.0.0.1".into());
    }
    if addr
        .parse::<std::net::IpAddr>()
        .is_ok_and(|ip| ip.is_loopback())
    {
        return Ok(addr.to_string());
    }
    Err(Error::InvalidInput("SOCKS5 仅允许监听本机回环地址".into()))
}
#[test]
fn unauthenticated_dynamic_is_local_only() {
    for a in ["0.0.0.0", "::", "192.0.2.1", "example.com"] {
        assert!(dynamic_loopback(a).is_err());
    }
    for a in ["127.0.0.1", "::1", "localhost"] {
        assert!(dynamic_loopback(a).is_ok());
    }
}

/// 本地转发监听地址校验（R40 §6.6）：地址是显式字段，默认回环。
/// 非回环（0.0.0.0/::/具体网卡 IP/主机名）**允许**——设计 §6.6 要求「非回环监听
/// 显示暴露范围，必须主动选择」，故「主动选择」由 FE 把关（默认 127.0.0.1 +
/// 暴露范围提示 + 显式确认），核心只拒绝空串/纯空白（bind 会因无效地址自然报错，
/// 由 start_forward 映射为 ForwardListenFailed{field:"listen"}）。
fn validate_local_listen_addr(addr: &str) -> Result<()> {
    if addr.trim().is_empty() {
        return Err(Error::InvalidInput(
            "监听地址不能为空（默认 127.0.0.1）".into(),
        ));
    }
    Ok(())
}

impl SshChannel {
    fn self_arc(&self) -> Result<Arc<Self>> {
        self.self_ref
            .lock()
            .unwrap()
            .as_ref()
            .and_then(std::sync::Weak::upgrade)
            .ok_or_else(|| Error::Io("通道已释放".into()))
    }
}

/// 本地/Dynamic 转发监听任务：accept → （SOCKS5 时先握手取目标，否则用 spawn 时
/// 捕获的固定目标）→ 每连接开 direct_tcpip 通道双向泵。逐连接取当前 handle——
/// 重连后自动用新连接，监听不中断。
async fn run_local_forward(
    this: Arc<SshChannel>,
    listener: TcpListener,
    // 固定目标（-L）。None = Dynamic（SOCKS5 按连接解析目标）
    fixed: Option<(String, u16)>,
    // 条目 id（Degraded 态回写，审核中-4）
    fwd_id: ForwardId,
    cancel: CancellationToken,
) {
    // JoinSet owns both pending handshakes and active streams. Stop aborts both.
    let mut streams = tokio::task::JoinSet::new();
    loop {
        let (mut tcp, _peer) = tokio::select! {
            biased;
            _ = cancel.cancelled() => break,
            _ = streams.join_next(), if !streams.is_empty() => continue,
            a = listener.accept() => match a {
                Ok(x) => x,
                Err(_) => {
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                    continue;
                }
            },
        };
        if streams.len() >= MAX_FORWARD_CONNECTIONS {
            continue;
        }
        let this2 = this.clone();
        let fixed2 = fixed.clone();
        let id2 = fwd_id.clone();
        streams.spawn(async move {
            // dynamic：先解析到目标（方法选择即时回）；CONNECT 应答延后到通道结果。
            // 握手 30s 窗（审查二轮 R2-3）：健康检查/误配探针连上不发字节此前会
            // 挂死一个永不退出的任务，可被缓慢堆高
            let ((host, port), socks5) = if let Some(t) = fixed2 {
                (t, false)
            } else {
                match tokio::time::timeout(
                    std::time::Duration::from_secs(30),
                    socks5_parse(&mut tcp),
                )
                .await
                {
                    Ok(Some(hp)) => (hp, true),
                    _ => return, // 握手失败/超时：直接断开（SOCKS 客户端会报错）
                }
            };
            pump_direct(&this2, tcp, (host, port), socks5, &id2).await;
        });
    }
}

async fn pump_direct(
    this: &Arc<SshChannel>,
    mut tcp: TcpStream,
    (host, port): (String, u16),
    socks5: bool,
    fwd_id: &str,
) {
    if host.is_empty() || port == 0 {
        return;
    }
    // 数据面失败可见性（审核中-4）：此前两处静默 return——断线期间 accept 的连接
    // 即断、通道开启失败无痕，UI 恒「监听中 ✓」。改为 Degraded 态 + tracing，
    // 下一连接成功即恢复 Listening（重连后 handle 换新）。
    let chan = {
        let guard = this.handle.lock().await;
        let Some(h) = guard.as_ref() else {
            tracing::warn!(forward = fwd_id, "会话未连接，转发连接被吞（等待重连）");
            // SOCKS5 失败应答一致性（复核低-1）：此路径也回 REP=1——
            // 否则 SOCKS 客户端拿到的是裸重置而非代理错误
            if socks5 {
                let _ = tcp.write_all(&[5, 1, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            }
            mark_degraded(
                &this.forwards,
                &this.forward_callback(),
                fwd_id,
                "会话未连接（重连后自动恢复）",
            );
            return;
        };
        // 通道开启 15s 窗（审查二轮 R2-6）：锁内 await 此前无界——僵死网络下
        // 由 keepalive 兜底 ~10s，close/stop_forward/exec 全部在该锁上排队。
        // 显式超时把排队上限钉死，超时按通道错误走下方 Degraded 分支。
        match tokio::time::timeout(
            std::time::Duration::from_secs(15),
            h.channel_open_direct_tcpip(host, port as u32, "127.0.0.1", 0),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => Err(russh::Error::ConnectionTimeout),
        }
    };
    match chan {
        Ok(chan) => {
            // SOCKS5 应答时序（审核中-3）：通道确认后才回 REP=0；失败回 REP=1
            // （general failure）——OpenSSH 同序，客户端能拿到代理错误而非裸重置
            if socks5 {
                let _ = tcp.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            }
            mark_recovered(&this.forwards, &this.forward_callback(), fwd_id);
            let mut stream = chan.into_stream();
            let copied = tokio::io::copy_bidirectional(&mut tcp, &mut stream)
                .await
                .map(|(c2s, s2c)| c2s + s2c)
                .unwrap_or(0);
            // Win32-OpenSSH 对「目标拒绝」回「通道开启成功→立即零字节关闭」而非
            // open-failure（容器/Alpine 走上面 Err 分支）——双向零字节即闭视为
            // 目标侧拒绝（T44 语义：文案指目标侧），下一次成功连接即恢复 Listening。
            if copied == 0 {
                tracing::info!(forward = fwd_id, "direct 通道零字节即闭——目标侧拒绝");
                mark_degraded(
                    &this.forwards,
                    &this.forward_callback(),
                    fwd_id,
                    "目标不可达或被拒绝（连接即断）",
                );
            }
        }
        Err(e) => {
            tracing::warn!(forward = fwd_id, error = %e, "direct_tcpip 通道开启失败");
            // REP 精细化（复核中-3，复审①修正）：russh 丢弃服务器描述串、Display 恒为
            // "Failed to open channel (枚举)"——字符串匹配 refused 永不命中（死代码）。
            // 改 match 枚举：ConnectFailed（SSH reason 2 = 目标拒绝/不可达）→
            // REP=5 connection refused，其余按 general failure REP=1
            let rep: u8 = if matches!(
                e,
                russh::Error::ChannelOpenFailure(russh::ChannelOpenFailure::ConnectFailed)
            ) {
                5
            } else {
                1
            };
            if socks5 {
                let _ = tcp.write_all(&[5, rep, 0, 1, 0, 0, 0, 0, 0, 0]).await;
            }
            // 语义区分（复核中-3）：会话仍在而通道被拒 → 目标侧不可达（隧道本身
            // 正常），文案不再误导为「隧道降级」；会话已断才是隧道侧问题
            let tunnel_down = this.handle.lock().await.is_none();
            let msg = if tunnel_down {
                "会话未连接（重连后自动恢复）".to_string()
            } else {
                format!("目标不可达或被拒绝：{e}")
            };
            mark_degraded(&this.forwards, &this.forward_callback(), fwd_id, &msg);
        }
    }
}

/// 最小 SOCKS5 服务端握手解析（RFC1928）：无认证 + CONNECT；IPv4/域名/IPv6 目标。
/// 方法选择即时应答；CONNECT 结果应答**不在本函数**——延后到通道开启结果（见
/// pump_direct，审核中-3）。失败返回 None（连接断开，由调用方放弃）。
async fn socks5_parse(tcp: &mut TcpStream) -> Option<(String, u16)> {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let mut hdr = [0u8; 2];
    tcp.read_exact(&mut hdr).await.ok()?;
    if hdr[0] != 5 {
        return None;
    }
    let mut methods = vec![0u8; hdr[1] as usize];
    tcp.read_exact(&mut methods).await.ok()?;
    tcp.write_all(&[5, 0]).await.ok()?; // 选定「无认证」
    let mut req = [0u8; 4];
    tcp.read_exact(&mut req).await.ok()?;
    if req[0] != 5 || req[1] != 1 {
        return None; // 仅支持 CONNECT
    }
    let host = match req[3] {
        1 => {
            let mut a = [0u8; 4];
            tcp.read_exact(&mut a).await.ok()?;
            format!("{}.{}.{}.{}", a[0], a[1], a[2], a[3])
        }
        3 => {
            let mut l = [0u8; 1];
            tcp.read_exact(&mut l).await.ok()?;
            let mut d = vec![0u8; l[0] as usize];
            tcp.read_exact(&mut d).await.ok()?;
            String::from_utf8(d).ok()?
        }
        4 => {
            let mut a = [0u8; 16];
            tcp.read_exact(&mut a).await.ok()?;
            let parts: Vec<String> = a
                .chunks(2)
                .map(|c| format!("{:02x}{:02x}", c[0], c[1]))
                .collect();
            parts.join(":")
        }
        _ => return None,
    };
    let mut p = [0u8; 2];
    tcp.read_exact(&mut p).await.ok()?;
    Some((host, u16::from_be_bytes(p)))
}

#[cfg(test)]
mod t44_tests {
    use super::*;

    #[test]
    fn certificate_fingerprints_follow_the_host_public_key() {
        use russh::keys::{
            ssh_key::{
                certificate::{Builder, CertType},
                private::Ed25519Keypair,
                PrivateKey,
            },
            PublicKeyOrCertificate,
        };
        let make_key = || PrivateKey::from(Ed25519Keypair::from_seed(&rand::random()));
        let ca = make_key();
        let certify = |host: &PrivateKey| {
            let mut builder = Builder::new(
                vec![1; 32],
                host.public_key().key_data().clone(),
                0,
                u64::MAX,
            )
            .unwrap();
            builder.cert_type(CertType::Host).unwrap();
            builder.valid_principal("localhost").unwrap();
            ClientHandler::fingerprint_of(&PublicKeyOrCertificate::Certificate(
                builder.sign(&ca).unwrap(),
            ))
        };
        let first = make_key();
        assert_eq!(
            certify(&first),
            first
                .public_key()
                .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
                .to_string()
        );
        assert_ne!(certify(&first), certify(&make_key()));
    }

    fn entry_with(state: &str) -> StdMutex<HashMap<ForwardId, FwdEntry>> {
        let mut m = HashMap::new();
        m.insert(
            "f-x".into(),
            FwdEntry {
                callback: None,
                spec: ForwardSpec::Dynamic {
                    listen_addr: "127.0.0.1".into(),
                    listen_port: 11080,
                },
                state: StdMutex::new((state.to_string(), None)),
                cancel: CancellationToken::new(),
            },
        );
        StdMutex::new(m)
    }
    fn state_of(m: &StdMutex<HashMap<ForwardId, FwdEntry>>) -> String {
        m.lock()
            .unwrap()
            .get("f-x")
            .unwrap()
            .state
            .lock()
            .unwrap()
            .0
            .clone()
    }

    // Degraded 状态机（审核中-4）：Listening → Degraded → Listening 可逆；
    // Failed 不被降级路径覆盖；Degraded 恢复不动 Failed
    #[test]
    fn degraded_state_transitions() {
        let m = entry_with("Listening");
        mark_degraded(&m, &None, "f-x", "隧道暂不可用");
        assert_eq!(state_of(&m), "Degraded");
        // 重复降级不重复写（已是 Degraded）
        mark_degraded(&m, &None, "f-x", "另一原因");
        assert_eq!(state_of(&m), "Degraded");
        mark_recovered(&m, &None, "f-x");
        assert_eq!(state_of(&m), "Listening");

        let f = entry_with("Failed");
        mark_degraded(&f, &None, "f-x", "不应覆盖");
        assert_eq!(state_of(&f), "Failed");
        mark_recovered(&f, &None, "f-x");
        assert_eq!(state_of(&f), "Failed");

        // 条目不存在：不 panic
        mark_degraded(&m, &None, "f-none", "x");
        mark_recovered(&m, &None, "f-none");
    }

    // 状态写口触发回调（T44 真机冒烟补口）：insert/degraded/recovered 各通知
    // 一次；条件写口状态未变（重复降级/重复恢复）与条目不存在时不通知
    #[test]
    fn forward_state_cb_fires_on_write_paths() {
        let hits: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
        let h2 = hits.clone();
        let m = Arc::new(StdMutex::new(HashMap::new()));
        let weak = Arc::downgrade(&m);
        let cb: ForwardStateCb = Arc::new(move |id| {
            assert!(
                weak.upgrade().unwrap().try_lock().is_ok(),
                "callback under forwards lock"
            );
            h2.lock().unwrap().push(id.to_string());
        });
        let cb = Some(cb);
        insert_entry(
            &m,
            &cb,
            "f-x",
            ForwardSpec::Dynamic {
                listen_addr: "127.0.0.1".into(),
                listen_port: 11080,
            },
            CancellationToken::new(),
        )
        .unwrap();
        mark_degraded(&m, &None, "f-x", "隧道暂不可用");
        mark_degraded(&m, &cb, "f-x", "已降级不重复通知");
        mark_recovered(&m, &None, "f-x");
        mark_recovered(&m, &cb, "f-x");
        mark_failed(&m, &cb, "f-none", "条目不存在".into());
        assert_eq!(*hits.lock().unwrap(), vec!["f-x", "f-x", "f-x"]);
    }

    // R40（§6.6）：监听地址是**显式字段**、默认回环；非回环（0.0.0.0/::/网卡 IP/
    // 主机名）**放行**——「主动选择 + 暴露范围告知」由 FE 把关（默认 127.0.0.1 +
    // 非回环警告 + 显式勾选），核心只拒空串/纯空白。此前的 T44「回环 only」约束
    // 随 §6.6 放宽（D01：地址是显式字段，用户可显式选择对外监听）。
    #[test]
    fn local_listen_addr_only_rejects_empty() {
        for ok in [
            "127.0.0.1",
            "127.8.8.7",
            "::1",
            "localhost",
            "LOCALHOST",
            "0.0.0.0",
            "::",
            "192.168.1.5",
            "8.8.8.8",
            "localhost.",
        ] {
            assert!(validate_local_listen_addr(ok).is_ok(), "{ok} 应放行");
        }
        for bad in ["", "   ", "\t"] {
            assert!(validate_local_listen_addr(bad).is_err(), "{bad:?} 应拒绝");
        }
    }
}

mod clipboard;
mod text_file;

use session_api::transport::TextSnapshot;
