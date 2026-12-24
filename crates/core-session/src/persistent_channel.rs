//! 2.0 Native Persistent Session `ChannelHandle` backed by `tinyssh-sessiond`.
//!
//! Bridges `SessionManager` (`ChannelHandle` trait) onto:
//! - Pooled `SshChannel` (for SFTP, `exec_fresh`, port forwarding, and SSH exec bridge transport)
//! - `PersistentBridgeRegistry` (`BridgeClient` multiplexing + memory-only `TakeoverToken` self-takeover)
//! - A0 warm replay + G1-approved Route B authoritative remote screen snapshot (`remote_screen_v1`)
//!
//! Iron rules preserved:
//! - `close()` sends `DETACH` ONLY — closing a tab or losing Wi-Fi NEVER kills the remote PTY.
//! - Explicit termination requires `terminate_persistent()` / `signal(Terminate|Kill)`.
//! - Never auto-replays unconfirmed `INPUT` whose remote status is `Unknown`.

mod typing;
use std::collections::HashSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use remote_protocol::client::{BridgeClient, ClientError, StreamEvent};
use remote_protocol::flow::AdaptiveCreditController;
use remote_protocol::id::{Cursor, Geometry, Id128};
use remote_protocol::messages::{
    Attach, BaselineKind, ErrorCode, InputStatus, ReplayGap, TerminalProfile, TerminationPolicy,
    CAP_REMOTE_SCREEN_V1,
};
use remote_protocol::state::InputPipelineWindow;
use remote_protocol::{MAX_BRIDGE_OUTSTANDING_CREDIT, MAX_DATA_BODY_LEN, MAX_SNAPSHOT_BYTES};
use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::{ChannelHandle, FreshOutcome, InteractiveChannel, TransportSignal};
use session_api::{
    DirEntryS, EntryStat, Error, ExecOpts, ForwardId, ForwardInfo, ForwardSpec, ForwardStateCb,
    PathResolved, PersistentResumeQuality, PersistentResumeReport, PublishOutcome, Result,
};
use tokio::sync::{broadcast, mpsc, Mutex as AsyncMutex};
use transport_ssh::{BridgeKey, SshChannel};

use crate::persistent::PersistentBridgeRegistry;

/// Default remote command to launch the user-space `tinyssh-sessiond` bridge over SSH `exec`.
pub const DEFAULT_REMOTE_BRIDGE_CMD: &str =
    "exec \"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\" bridge";

/// Read-only discovery bridge command: attaches ONLY to an already-running daemon without
/// spawning a new background daemon process on hosts that do not currently run one.
pub const DEFAULT_REMOTE_BRIDGE_NO_AUTOSPAWN_CMD: &str =
    "exec \"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\" bridge --no-autospawn";

/// Async callback used by `PersistentChannelHandle::reconnect()` to obtain a fresh `BridgeClient`.
pub type BridgeReconnectFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Result<Arc<BridgeClient>>> + Send>> + Send + Sync>;

type ReplaceBridgeFn = Arc<
    dyn Fn(Arc<BridgeClient>) -> Pin<Box<dyn Future<Output = Result<Arc<BridgeClient>>> + Send>>
        + Send
        + Sync,
>;

struct ActiveStream {
    client: Arc<BridgeClient>,
    stream_id: u32,
    attachment_id: Id128,
    control_epoch: u64,
    inputs: InputPipelineWindow,
    pump_task: Option<tokio::task::JoinHandle<()>>,
    renew_task: Option<tokio::task::JoinHandle<()>>,
}

// 首次接入和只读会话后续取得写权限，共用相同的租约生命周期。
fn start_renewal(
    client: &Arc<BridgeClient>,
    alive: &Arc<AtomicBool>,
    stream_id: u32,
    attachment_id: Id128,
    control_epoch: u64,
) -> Option<tokio::task::JoinHandle<()>> {
    // Spawn periodic writer lease renewer.
    let renew_interval_ms = client
        .hello_ok()
        .limits
        .writer_renew_interval_ms
        .clamp(1_000, 10_000) as u64;
    if control_epoch > 0 {
        let renew_client = Arc::clone(client);
        let renew_alive = Arc::clone(alive);
        Some(tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(renew_interval_ms));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                if !renew_alive.load(Ordering::SeqCst) || renew_client.is_closed() {
                    break;
                }
                if renew_client
                    .renew_writer(stream_id, attachment_id, control_epoch)
                    .await
                    .is_err()
                {
                    break;
                }
            }
        }))
    } else {
        None
    }
}

impl ActiveStream {
    async fn stop(&mut self) {
        for task in [&mut self.pump_task, &mut self.renew_task]
            .into_iter()
            .flatten()
        {
            task.abort();
            let _ = task.await;
        }
        self.pump_task = None;
        self.renew_task = None;
        if !self.client.is_closed() {
            // 限时 detach，避免单流故障触发 BridgeClient::receive 的 15s 整桥熔断而误伤同主机其他持久会话。
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                self.client.detach(self.stream_id, self.attachment_id),
            )
            .await;
        }
    }

    fn abort_tasks(&mut self) {
        if let Some(t) = self.pump_task.take() {
            t.abort();
        }
        if let Some(t) = self.renew_task.take() {
            t.abort();
        }
    }
}

/// First-class `ChannelHandle` backed by a persistent `tinyssh-sessiond` session.
pub struct PersistentChannelHandle {
    ssh: Option<Arc<SshChannel>>,
    forward_ids: AsyncMutex<Option<HashSet<ForwardId>>>,
    forward_cb: StdMutex<Option<ForwardStateCb>>,
    registry: Arc<PersistentBridgeRegistry>,
    reconnect_bridge: Option<ReplaceBridgeFn>,
    session_id: Id128,
    session_epoch: Id128,
    geometry: StdMutex<Geometry>,
    applied_cursor: Arc<StdMutex<Cursor>>,
    last_report: Arc<StdMutex<Option<PersistentResumeReport>>>,
    alive: Arc<AtomicBool>,
    remote_exited: Arc<AtomicBool>,
    gap_resync_gen: Arc<AtomicU64>,
    gap_resync_notify: Arc<tokio::sync::Notify>,
    out_tx: broadcast::Sender<Vec<u8>>,
    output: Arc<AsyncMutex<PersistentOutput>>,
    backlog: Arc<StdMutex<Option<Vec<u8>>>>,
    stream: AsyncMutex<ActiveStream>,
    typeahead: typing::Typeahead,
}

impl PersistentChannelHandle {
    /// Connect (or attach) a persistent session over an authenticated `SshChannel`,
    /// reusing any live `BridgeClient` under the exact security-context `BridgeKey`.
    #[allow(clippy::too_many_arguments)]
    pub async fn connect_over_ssh(
        ssh: Arc<SshChannel>,
        bridge_key: BridgeKey,
        exec_command: String,
        registry: Arc<PersistentBridgeRegistry>,
        existing_session: Option<(Id128, Id128)>,
        session_name: String,
        cols: u16,
        rows: u16,
        charset: session_api::Charset,
    ) -> Result<Arc<Self>> {
        let client = registry
            .connect_over_ssh(
                bridge_key.clone(),
                &ssh,
                &exec_command,
                Duration::from_secs(10),
            )
            .await?;

        let (session_id, session_epoch, resume_cursor, baseline_kind) = match existing_session {
            Some((sid, epoch)) => (sid, epoch, None, BaselineKind::None),
            None => {
                let created = client
                    .create(
                        Id128::random(),
                        session_name,
                        Geometry::new(cols.max(1), rows.max(1)),
                        TerminalProfile::default(),
                    )
                    .await
                    .map_err(|e| Error::ConnectFailed(format!("persistent CREATE failed: {e}")))?;
                (
                    created.session_id,
                    created.session_epoch,
                    Some(Cursor::ZERO),
                    BaselineKind::Initial,
                )
            }
        };

        let ssh_for_reconn = Arc::clone(&ssh);
        let reg_for_reconn = Arc::clone(&registry);
        let key_for_reconn = bridge_key.clone();
        let cmd_for_reconn = exec_command.clone();
        let reconnect_fn: ReplaceBridgeFn = Arc::new(move |stale| {
            let ssh = Arc::clone(&ssh_for_reconn);
            let reg = Arc::clone(&reg_for_reconn);
            let key = key_for_reconn.clone();
            let cmd = cmd_for_reconn.clone();
            Box::pin(async move {
                if !ssh.is_alive().await {
                    reg.evict_bridge_if_same(&key, &stale);
                    ssh.reconnect().await?;
                }
                reg.connect_over_ssh(key, &ssh, &cmd, Duration::from_secs(10))
                    .await
            })
        });

        Self::attach_with_charset(
            Some(ssh),
            client,
            registry,
            Some(reconnect_fn),
            session_id,
            session_epoch,
            resume_cursor,
            baseline_kind,
            Geometry::new(cols.max(1), rows.max(1)),
            charset,
        )
        .await
    }

    /// Construct a `PersistentChannelHandle` directly from a live `BridgeClient`
    /// (reused by both `connect_over_ssh` and deterministic in-process / daemon tests).
    #[allow(clippy::too_many_arguments)]
    pub async fn attach_from_client(
        ssh: Option<Arc<SshChannel>>,
        client: Arc<BridgeClient>,
        registry: Arc<PersistentBridgeRegistry>,
        reconnect_bridge: Option<BridgeReconnectFn>,
        session_id: Id128,
        session_epoch: Id128,
        resume_cursor: Option<Cursor>,
        baseline_kind: BaselineKind,
        geometry: Geometry,
    ) -> Result<Arc<Self>> {
        Self::attach_with_charset(
            ssh,
            client,
            registry,
            reconnect_bridge.map(|f| Arc::new(move |_| f()) as ReplaceBridgeFn),
            session_id,
            session_epoch,
            resume_cursor,
            baseline_kind,
            geometry,
            Default::default(),
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn attach_with_charset(
        ssh: Option<Arc<SshChannel>>,
        client: Arc<BridgeClient>,
        registry: Arc<PersistentBridgeRegistry>,
        reconnect_bridge: Option<ReplaceBridgeFn>,
        session_id: Id128,
        session_epoch: Id128,
        resume_cursor: Option<Cursor>,
        baseline_kind: BaselineKind,
        geometry: Geometry,
        charset: session_api::Charset,
    ) -> Result<Arc<Self>> {
        let (out_tx, _) = broadcast::channel::<Vec<u8>>(4096);
        let backlog = Arc::new(StdMutex::new(Some(Vec::new())));
        let output = Arc::new(AsyncMutex::new(PersistentOutput {
            pending: Some(term_core::Screen::new(term_core::ScreenConfig {
                cols: geometry.cols,
                rows: geometry.rows,
                ..Default::default()
            })),
            handle: std::sync::Weak::new(),
            decoder: crate::charset::CharsetDecoder::new(charset),
            charset,
            observers: out_tx.clone(),
            backlog: Arc::clone(&backlog),
        }));
        let applied_cursor = Arc::new(StdMutex::new(resume_cursor.unwrap_or(Cursor::ZERO)));
        let last_report = Arc::new(StdMutex::new(None));
        let alive = Arc::new(AtomicBool::new(true));
        let remote_exited = Arc::new(AtomicBool::new(false));
        let gap_resync_gen = Arc::new(AtomicU64::new(0));
        let gap_resync_notify = Arc::new(tokio::sync::Notify::new());

        let active = establish_stream(
            Arc::clone(&client),
            Arc::clone(&registry),
            session_id,
            session_epoch,
            resume_cursor,
            baseline_kind,
            geometry,
            Arc::clone(&applied_cursor),
            Arc::clone(&last_report),
            Arc::clone(&alive),
            Arc::clone(&remote_exited),
            Arc::clone(&gap_resync_gen),
            Arc::clone(&gap_resync_notify),
            Arc::clone(&output),
        )
        .await?;

        Ok(Arc::new(Self {
            ssh,
            forward_ids: AsyncMutex::new(Some(HashSet::new())),
            forward_cb: StdMutex::new(None),
            registry,
            reconnect_bridge,
            session_id,
            session_epoch,
            geometry: StdMutex::new(geometry),
            applied_cursor,
            last_report,
            alive,
            remote_exited,
            gap_resync_gen,
            gap_resync_notify,
            out_tx,
            output,
            backlog,
            stream: AsyncMutex::new(active),
            typeahead: typing::Typeahead::default(),
        }))
    }

    pub(crate) async fn mount(
        &self,
        create: impl FnOnce(term_core::Screen) -> Arc<crate::handle::SessionHandle>,
    ) -> Result<Arc<crate::handle::SessionHandle>> {
        let mut sink = self.output.lock().await;
        let screen = sink
            .pending
            .take()
            .ok_or_else(|| Error::InvalidInput("持久会话已挂载".into()))?;
        let handle = create(screen);
        sink.handle = Arc::downgrade(&handle);
        self.backlog.lock().unwrap().take();
        Ok(handle)
    }

    pub fn session_id(&self) -> Id128 {
        self.session_id
    }

    pub fn session_epoch(&self) -> Id128 {
        self.session_epoch
    }

    pub fn applied_cursor(&self) -> Cursor {
        *self.applied_cursor.lock().unwrap()
    }

    async fn close_forwards(&self) {
        let ids = self.forward_ids.lock().await.take();
        if let (Some(ssh), Some(ids)) = (&self.ssh, ids) {
            for id in ids {
                let _ = ssh.stop_forward(&id).await;
            }
        }
    }

    fn require_ssh(&self) -> Result<&Arc<SshChannel>> {
        self.ssh
            .as_ref()
            .ok_or_else(|| Error::InvalidInput("该持久会话未绑定底层 SSH 传输".into()))
    }
}

impl Drop for PersistentChannelHandle {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.stream.try_lock() {
            guard.abort_tasks();
        }
    }
}

// 协议确认只依赖唯一的 term-core 屏幕。挂载前在此持有，挂载后由 SessionHandle 持有。
struct PersistentOutput {
    pending: Option<term_core::Screen>,
    handle: std::sync::Weak<crate::handle::SessionHandle>,
    decoder: crate::charset::CharsetDecoder,
    charset: session_api::Charset,
    observers: broadcast::Sender<Vec<u8>>,
    backlog: Arc<StdMutex<Option<Vec<u8>>>>,
}

impl PersistentOutput {
    async fn resize(&mut self, geometry: Geometry) {
        if let Some(s) = self.pending.as_mut() {
            s.resize(geometry.cols, geometry.rows);
        } else if let Some(h) = self.handle.upgrade() {
            h.screen.lock().await.resize(geometry.cols, geometry.rows);
        }
    }

    async fn consume(&mut self, bytes: Vec<u8>, historical: bool, snapshot: Option<Geometry>) {
        let data = if let Some(g) = snapshot {
            self.resize(g).await;
            self.decoder = crate::charset::CharsetDecoder::new(self.charset);
            bytes // 远端快照已经是 UTF-8 VT
        } else {
            self.decoder.feed(&bytes)
        };
        if data.is_empty() {
            return;
        }
        let feed = |screen: &mut term_core::Screen| {
            screen.set_suppress_side_effects(historical);
            screen.feed(&data);
            screen.set_suppress_side_effects(false);
        };
        if let Some(s) = self.pending.as_mut() {
            feed(s);
        } else if let Some(h) = self.handle.upgrade() {
            h.feed_output_fn(|s| {
                feed(s);
                data.clone()
            })
            .await;
            if !historical {
                let text = String::from_utf8_lossy(&data);
                h.log_append(&text);
                crate::triggers::on_output(&h.center, &h, &text);
            }
        }
        // 非核心观察者只收一帧合并的首批数据，不让小分片挤爆广播队列。
        let mut pending = self.backlog.lock().unwrap();
        if let Some(buf) = pending.as_mut() {
            if buf.len() + data.len() <= remote_protocol::DEFAULT_SESSION_RING_BYTES {
                buf.extend_from_slice(&data);
            } else {
                *pending = None;
            }
        } else {
            let _ = self.observers.send(data);
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn establish_stream(
    client: Arc<BridgeClient>,
    registry: Arc<PersistentBridgeRegistry>,
    session_id: Id128,
    session_epoch: Id128,
    resume_cursor: Option<Cursor>,
    baseline_kind: BaselineKind,
    geometry: Geometry,
    applied_cursor: Arc<StdMutex<Cursor>>,
    last_report: Arc<StdMutex<Option<PersistentResumeReport>>>,
    alive: Arc<AtomicBool>,
    remote_exited: Arc<AtomicBool>,
    gap_resync_gen: Arc<AtomicU64>,
    gap_resync_notify: Arc<tokio::sync::Notify>,
    output: Arc<AsyncMutex<PersistentOutput>>,
) -> Result<ActiveStream> {
    let (stream_id, attached, mut rx) = client
        .attach(Attach {
            session_id,
            session_epoch,
            resume_cursor,
            baseline_kind,
            baseline_geometry: Some(geometry),
        })
        .await
        .map_err(|e| match e {
            ClientError::Remote(ref err)
                if matches!(
                    err.code,
                    ErrorCode::SessionNotFound | ErrorCode::EpochMismatch
                ) =>
            {
                Error::SessionNotFound
            }
            _ => Error::ConnectFailed(format!("persistent ATTACH failed: {e}")),
        })?;

    let attachment_id = attached.attachment_id;
    let remote_screen_available = client.supports_remote_screen()
        && attached
            .recovery_options
            .iter()
            .any(|o| o == CAP_REMOTE_SCREEN_V1);

    let init = async {
        let mut credit = AdaptiveCreditController::default();
        if let Some(grant) = credit.next_credit_grant(MAX_BRIDGE_OUTSTANDING_CREDIT as u64) {
            let _ = client.send_credit(stream_id, attachment_id, grant);
        }

        // Complete initial replay (A0 warm replay OR Route B authoritative snapshot) before
        // acquiring the writer lease so gapped streams become writable immediately!
        // 使用「单帧静默 15s + 总上限 60s」进度超时：避免公网高输出会话（最高 8 MiB 环形历史）
        // 在持续回放数据时被 10s 墙钟硬截断。
        const REPLAY_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
        const REPLAY_MAX_TOTAL: Duration = Duration::from_secs(60);
        let mut expected = resume_cursor.unwrap_or(Cursor::ZERO);
        let mut replay_events = 0u64;
        let mut replay_bytes = 0u64;
        let mut last_consume_at = Instant::now();
        let max_deadline = Instant::now() + REPLAY_MAX_TOTAL;

        let report = loop {
            let rem_total = max_deadline.saturating_duration_since(Instant::now());
            if rem_total.is_zero() {
                return Err(Error::ConnectFailed(
                    "persistent initial replay timeout".into(),
                ));
            }
            let wait = rem_total.min(REPLAY_IDLE_TIMEOUT);
            let ev = tokio::time::timeout(wait, rx.recv())
                .await
                .map_err(|_| Error::ConnectFailed("persistent initial replay timeout".into()))?
                .ok_or_else(|| {
                    Error::ConnectFailed("persistent bridge closed during replay".into())
                })?;

            match ev {
                StreamEvent::ReplayBegin(rb) => {
                    if rb.from != expected {
                        return Err(Error::ConnectFailed(
                            "persistent replay cursor mismatch".into(),
                        ));
                    }
                    output.lock().await.resize(rb.geometry_at_from).await;
                }
                StreamEvent::Data {
                    payload,
                    encoded_frame_len,
                } => {
                    if payload.event_seq != expected.event()
                        || payload.output_offset != expected.byte()
                    {
                        return Err(Error::ConnectFailed("non-contiguous replay DATA".into()));
                    }
                    expected = Cursor::new(
                        payload.event_seq + 1,
                        payload.output_offset + payload.data.len() as u64,
                    );
                    replay_events += 1;
                    replay_bytes += payload.data.len() as u64;
                    output.lock().await.consume(payload.data, true, None).await;
                    *applied_cursor.lock().unwrap() = expected;
                    ack_and_credit(
                        &client,
                        stream_id,
                        attachment_id,
                        expected,
                        encoded_frame_len as u64,
                        &mut credit,
                        &mut last_consume_at,
                    );
                }
                StreamEvent::ResizeEvent {
                    payload,
                    encoded_frame_len,
                } => {
                    let seq = payload.event_seq.value();
                    if seq != expected.event() || payload.output_offset.value() != expected.byte() {
                        return Err(Error::ConnectFailed("non-contiguous replay RESIZE".into()));
                    }
                    output
                        .lock()
                        .await
                        .resize(Geometry::new(payload.cols, payload.rows))
                        .await;
                    expected = Cursor::new(seq + 1, payload.output_offset.value());
                    replay_events += 1;
                    *applied_cursor.lock().unwrap() = expected;
                    ack_and_credit(
                        &client,
                        stream_id,
                        attachment_id,
                        expected,
                        encoded_frame_len as u64,
                        &mut credit,
                        &mut last_consume_at,
                    );
                }
                StreamEvent::ReplayEnd(end) => {
                    if expected != end.cutover {
                        return Err(Error::ConnectFailed(
                            "persistent replay cutover mismatch".into(),
                        ));
                    }
                    *applied_cursor.lock().unwrap() = expected;
                    break PersistentResumeReport {
                        session_id: session_id.to_hex(),
                        session_epoch: session_epoch.to_hex(),
                        quality: PersistentResumeQuality::ExactWarm,
                        replayed_events: replay_events,
                        replayed_bytes: replay_bytes,
                        skipped_stdout_prefix_bytes: client.skipped_prefix_bytes(),
                        detail: None,
                    };
                }
                StreamEvent::ReplayGap(gap) => {
                    if remote_screen_available {
                        let snap_deadline =
                            max_deadline.max(Instant::now() + Duration::from_secs(45));
                        let (cutover, snap_bytes, snap_geometry, rep) = fetch_remote_snapshot(
                            &client,
                            stream_id,
                            attachment_id,
                            session_id,
                            session_epoch,
                            &mut rx,
                            gap,
                            snap_deadline,
                        )
                        .await?;
                        expected = cutover;
                        output
                            .lock()
                            .await
                            .consume(snap_bytes, true, Some(snap_geometry))
                            .await;
                        *applied_cursor.lock().unwrap() = expected;

                        let _ = client.send_ack(stream_id, attachment_id, expected);
                        break rep;
                    }
                    break PersistentResumeReport {
                        session_id: session_id.to_hex(),
                        session_epoch: session_epoch.to_hex(),
                        quality: PersistentResumeQuality::DegradedGap,
                        replayed_events: replay_events,
                        replayed_bytes: replay_bytes,
                        skipped_stdout_prefix_bytes: client.skipped_prefix_bytes(),
                        detail: Some(format!("replay gap ({:?})", gap.reason)),
                    };
                }
                StreamEvent::Exit(_) => {
                    remote_exited.store(true, Ordering::SeqCst);
                    alive.store(false, Ordering::SeqCst);
                    break PersistentResumeReport {
                        session_id: session_id.to_hex(),
                        session_epoch: session_epoch.to_hex(),
                        quality: PersistentResumeQuality::ExactWarm,
                        replayed_events: replay_events,
                        replayed_bytes: replay_bytes,
                        skipped_stdout_prefix_bytes: client.skipped_prefix_bytes(),
                        detail: Some("remote session already exited".into()),
                    };
                }
                StreamEvent::SnapshotChunk(_) | StreamEvent::Revoked(_) | StreamEvent::Error(_) => {
                }
            }
        };

        *last_report.lock().unwrap() = Some(report);

        // Acquire single-writer lease (instant sub-second same-instance self-takeover when reconnecting).
        let control_epoch = if remote_exited.load(Ordering::SeqCst) {
            0
        } else {
            match registry
                .acquire_writer_with_self_takeover(
                    &client,
                    stream_id,
                    session_id,
                    session_epoch,
                    attachment_id,
                )
                .await
            {
                Ok(lease) => lease.control_epoch.value(),
                Err(ClientError::Remote(ref e))
                    if matches!(
                        e.code,
                        ErrorCode::WriterBusy | ErrorCode::StateBaselineRequired
                    ) =>
                {
                    // Attached read-only (another client holds writer or stream remained gapped).
                    0
                }
                Err(e) => {
                    return Err(Error::ConnectFailed(format!(
                        "persistent ACQUIRE_WRITER failed: {e}"
                    )));
                }
            }
        };

        Ok((expected, credit, last_consume_at, control_epoch))
    }
    .await;
    let (expected, mut credit, mut last_consume_at, control_epoch) = match init {
        Ok(result) => result,
        Err(err) => {
            let _ = tokio::time::timeout(
                Duration::from_secs(3),
                client.detach(stream_id, attachment_id),
            )
            .await;
            return Err(err);
        }
    };
    alive.store(!remote_exited.load(Ordering::SeqCst), Ordering::SeqCst);

    // Spawn continuous live output pump (forwarding DATA + live Route B snapshot recovery).
    let pump_client = Arc::clone(&client);
    let pump_cursor = Arc::clone(&applied_cursor);
    let pump_report = Arc::clone(&last_report);
    let pump_alive = Arc::clone(&alive);
    let pump_exited = Arc::clone(&remote_exited);
    let pump_gap_gen = Arc::clone(&gap_resync_gen);
    let pump_gap_notify = Arc::clone(&gap_resync_notify);

    let pump_task = tokio::spawn(async move {
        let mut cursor = expected;
        while let Some(ev) = rx.recv().await {
            match ev {
                StreamEvent::Data {
                    payload,
                    encoded_frame_len,
                } => {
                    if payload.event_seq != cursor.event() || payload.output_offset != cursor.byte()
                    {
                        break;
                    }
                    cursor = Cursor::new(
                        payload.event_seq + 1,
                        payload.output_offset + payload.data.len() as u64,
                    );
                    output.lock().await.consume(payload.data, false, None).await;
                    *pump_cursor.lock().unwrap() = cursor;

                    ack_and_credit(
                        &pump_client,
                        stream_id,
                        attachment_id,
                        cursor,
                        encoded_frame_len as u64,
                        &mut credit,
                        &mut last_consume_at,
                    );
                }
                StreamEvent::ResizeEvent {
                    payload,
                    encoded_frame_len,
                } => {
                    let seq = payload.event_seq.value();
                    if seq != cursor.event() || payload.output_offset.value() != cursor.byte() {
                        break;
                    }
                    output
                        .lock()
                        .await
                        .resize(Geometry::new(payload.cols, payload.rows))
                        .await;
                    cursor = Cursor::new(seq + 1, payload.output_offset.value());
                    *pump_cursor.lock().unwrap() = cursor;
                    ack_and_credit(
                        &pump_client,
                        stream_id,
                        attachment_id,
                        cursor,
                        encoded_frame_len as u64,
                        &mut credit,
                        &mut last_consume_at,
                    );
                }
                StreamEvent::ReplayGap(gap) => {
                    if remote_screen_available {
                        let dl = Instant::now() + Duration::from_secs(45);
                        if let Ok((cutover, snap_bytes, snap_geometry, rep)) =
                            fetch_remote_snapshot(
                                &pump_client,
                                stream_id,
                                attachment_id,
                                session_id,
                                session_epoch,
                                &mut rx,
                                gap,
                                dl,
                            )
                            .await
                        {
                            cursor = cutover;
                            output
                                .lock()
                                .await
                                .consume(snap_bytes, true, Some(snap_geometry))
                                .await;
                            *pump_cursor.lock().unwrap() = cursor;
                            *pump_report.lock().unwrap() = Some(rep);

                            let _ = pump_client.send_ack(stream_id, attachment_id, cursor);
                            pump_gap_gen.fetch_add(1, Ordering::SeqCst);
                            pump_gap_notify.notify_waiters();
                        } else {
                            break;
                        }
                    } else {
                        break;
                    }
                }
                StreamEvent::Exit(_) => {
                    pump_exited.store(true, Ordering::SeqCst);
                    pump_alive.store(false, Ordering::SeqCst);
                    break;
                }
                StreamEvent::Error(_) => {
                    pump_alive.store(false, Ordering::SeqCst);
                    break;
                }
                StreamEvent::ReplayBegin(_)
                | StreamEvent::ReplayEnd(_)
                | StreamEvent::SnapshotChunk(_)
                | StreamEvent::Revoked(_) => {}
            }
        }
        pump_alive.store(false, Ordering::SeqCst);
        pump_gap_notify.notify_waiters();
    });

    let renew_task = start_renewal(&client, &alive, stream_id, attachment_id, control_epoch);

    Ok(ActiveStream {
        client,
        stream_id,
        attachment_id,
        control_epoch,
        inputs: InputPipelineWindow::new(1, MAX_DATA_BODY_LEN),
        pump_task: Some(pump_task),
        renew_task,
    })
}

fn ack_and_credit(
    client: &BridgeClient,
    stream_id: u32,
    attachment_id: Id128,
    cursor: Cursor,
    encoded_frame_len: u64,
    credit: &mut AdaptiveCreditController,
    last_consume_at: &mut Instant,
) {
    let now = Instant::now();
    let elapsed_ms = now.saturating_duration_since(*last_consume_at).as_millis() as u64;
    *last_consume_at = now;
    credit.record_consumed(encoded_frame_len, elapsed_ms.max(1), None);
    let _ = client.send_ack(stream_id, attachment_id, cursor);
    if let Some(next_total) = credit.next_credit_grant(MAX_BRIDGE_OUTSTANDING_CREDIT as u64) {
        let _ = client.send_credit(stream_id, attachment_id, next_total);
    }
}

// Older remote_screen_v1 helpers wrote three mutually exclusive modes in
// numeric order. xterm.js clears *all* tracking on the last reset. Move
// the enabled mode last, only in the fixed snapshot trailer, never live PTY data.
fn restore_legacy_mouse_protocol(buf: &mut [u8]) {
    const CLICK: &[u8] = b"\x1b[?1000h\x1b[?1002l\x1b[?1003l";
    const DRAG: &[u8] = b"\x1b[?1000l\x1b[?1002h\x1b[?1003l";
    const MODE: usize = b"\x1b[?1000h".len();
    let Some(start) = buf.len().checked_sub(6 * MODE + 2) else {
        return;
    };
    let (mouse, tail) = buf[start..].split_at_mut(3 * MODE);
    if !matches!(tail.last(), Some(b'=' | b'>'))
        || tail[3 * MODE] != 0x1b
        || !tail
            .chunks_exact(MODE)
            .zip([b"1004", b"1006", b"2004"])
            .all(|(seq, code)| {
                seq.starts_with(b"\x1b[?") && &seq[3..7] == code && matches!(seq[7], b'h' | b'l')
            })
    {
        return;
    }
    if mouse == CLICK {
        mouse.rotate_left(MODE);
    } else if mouse == DRAG {
        mouse[MODE..].rotate_left(MODE);
    }
}

#[test]
fn legacy_snapshot_only_reorders_mouse_modes_in_trailer() {
    let tail = b"\x1b[?1004l\x1b[?1006h\x1b[?2004h\x1b>";
    for mode in ["1000", "1002", "1003", "none"] {
        let mut buf = b"screen data".to_vec();
        for code in ["1000", "1002", "1003"] {
            buf.extend_from_slice(
                format!("\x1b[?{code}{}", if code == mode { 'h' } else { 'l' }).as_bytes(),
            );
        }
        buf.extend_from_slice(tail);
        let mut other = buf.clone();
        other.extend_from_slice(b"ordinary output");
        let expected = other.clone();
        restore_legacy_mouse_protocol(&mut other);
        assert_eq!(other, expected);
        restore_legacy_mouse_protocol(&mut buf);
        let modes = buf
            .strip_suffix(tail)
            .unwrap()
            .strip_prefix(b"screen data")
            .unwrap();
        if mode == "none" {
            assert!(!modes.contains(&b'h'));
        } else {
            assert!(modes.ends_with(format!("\x1b[?{mode}h").as_bytes()));
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn fetch_remote_snapshot(
    client: &BridgeClient,
    stream_id: u32,
    attachment_id: Id128,
    session_id: Id128,
    session_epoch: Id128,
    rx: &mut mpsc::UnboundedReceiver<StreamEvent>,
    gap: ReplayGap,
    deadline: Instant,
) -> Result<(Cursor, Vec<u8>, Geometry, PersistentResumeReport)> {
    let rem = deadline.saturating_duration_since(Instant::now());
    let end = tokio::time::timeout(rem, client.request_snapshot(stream_id, attachment_id))
        .await
        .map_err(|_| Error::ConnectFailed("persistent SNAPSHOT_REQUEST timed out".into()))?
        .map_err(|e| Error::ConnectFailed(format!("persistent SNAPSHOT_REQUEST failed: {e}")))?;

    let total = end.total_bytes as usize;
    if total > MAX_SNAPSHOT_BYTES {
        return Err(Error::ConnectFailed(
            "remote snapshot exceeds MAX_SNAPSHOT_BYTES".into(),
        ));
    }

    let mut buf = Vec::with_capacity(total);
    let mut expected_idx = 0u32;
    while buf.len() < total {
        let rem = deadline.saturating_duration_since(Instant::now());
        let ev = tokio::time::timeout(rem, rx.recv())
            .await
            .map_err(|_| Error::ConnectFailed("persistent SNAPSHOT_CHUNK timed out".into()))?
            .ok_or_else(|| Error::ConnectFailed("bridge closed mid-snapshot".into()))?;
        match ev {
            StreamEvent::SnapshotChunk(chunk)
                if chunk.attachment_id == attachment_id
                    && chunk.chunk_index == expected_idx
                    && chunk.total_bytes == end.total_bytes
                    && buf.len() + chunk.data.len() <= total =>
            {
                buf.extend_from_slice(&chunk.data);
                expected_idx += 1;
            }
            // Stale pre-snapshot DATA / RESIZE / REPLAY_GAP frames may already have been
            // buffered in `rx` before `SNAPSHOT_CHUNK(0)` during a live SlowConsumerOverflow;
            // drain them cleanly instead of aborting snapshot recovery!
            StreamEvent::Data { .. }
            | StreamEvent::ResizeEvent { .. }
            | StreamEvent::ReplayGap(_)
            | StreamEvent::ReplayBegin(_)
            | StreamEvent::ReplayEnd(_)
                if expected_idx == 0 => {}
            _ => {
                return Err(Error::ConnectFailed(
                    "malformed or out-of-order SNAPSHOT_CHUNK".into(),
                ));
            }
        }
    }

    let report = PersistentResumeReport {
        session_id: session_id.to_hex(),
        session_epoch: session_epoch.to_hex(),
        quality: PersistentResumeQuality::RemoteAuthoritativeSnapshot,
        replayed_events: 0,
        replayed_bytes: buf.len() as u64,
        skipped_stdout_prefix_bytes: client.skipped_prefix_bytes(),
        detail: Some(format!(
            "remote_screen_v1 snapshot ({}B, alt_screen={}, after {:?}, skipped_bytes={})",
            buf.len(),
            end.alt_screen,
            gap.reason,
            end.cutover
                .byte()
                .saturating_sub(gap.requested.unwrap_or(Cursor::ZERO).byte())
        )),
    };
    restore_legacy_mouse_protocol(&mut buf);
    Ok((end.cutover, buf, end.geometry, report))
}

impl PersistentChannelHandle {
    async fn enqueue(&self, bytes: &[u8], human: bool) -> Result<()> {
        if bytes.is_empty() {
            return Ok(());
        }
        if !self.alive.load(Ordering::SeqCst) {
            return Err(Error::Io("persistent stream closed".into()));
        }
        let ticket = match self.typeahead.begin(bytes, human) {
            typing::Ticket::Joined(rx) => return rx.await.unwrap_or(Err(Error::InputUnconfirmed)),
            typing::Ticket::Leader(ticket) => ticket,
        };
        let mut st = self.stream.lock().await;
        // Drop the leader before releasing the lock, also on future cancellation.
        let leader = ticket;
        let (combined, waiters) = leader.take()?;
        let result = self
            .write_locked(&mut st, combined.as_deref().unwrap_or(bytes), false)
            .await;
        if result.is_ok() {
            leader.success();
        } else {
            drop(leader);
        }
        for waiter in waiters {
            let _ = waiter.send(result.clone());
        }
        result
    }

    async fn write_locked(&self, st: &mut ActiveStream, data: &[u8], agent: bool) -> Result<()> {
        if st.control_epoch == 0 {
            // Try once to acquire writer lease before sending any input.
            let lease = self
                .registry
                .acquire_writer_with_self_takeover(
                    &st.client,
                    st.stream_id,
                    self.session_id,
                    self.session_epoch,
                    st.attachment_id,
                )
                .await
                .map_err(|e| Error::Io(format!("persistent writer unavailable: {e}")))?;
            st.control_epoch = lease.control_epoch.value();
            st.renew_task = start_renewal(
                &st.client,
                &self.alive,
                st.stream_id,
                st.attachment_id,
                st.control_epoch,
            );
            st.inputs = InputPipelineWindow::new(1, MAX_DATA_BODY_LEN);
        }

        // 单次只发送一帧。上一次写入中途被取消时仍有预留，必须重新接入后才能继续。
        let limits = &st.client.hello_ok().limits;
        // Linux PTY 写队列小于协议的 64 KiB 帧。慢读程序来不及排空时，
        // daemon 只等 8 ms 就必须让出 manager。限制单帧，确认后再交下一帧。
        const PTY_CHUNK: usize = 8 * 1024;
        let max = PTY_CHUNK
            .min(limits.max_frame_payload as usize)
            .min(limits.max_input_inflight_bytes as usize);
        if max == 0 || limits.max_input_inflight_frames == 0 || (agent && data.len() > max) {
            return Err(Error::Io("远端输入窗口不可用".into()));
        }
        let before_launch = agent.then(|| st.inputs.clone());
        for (index, chunk) in data.chunks(max).enumerate() {
            // 大段粘贴已经写入前缀时，即使后续帧被明确拒绝，也不能建议重发整段。
            let failure = |reason: String| {
                if index == 0 {
                    Error::Io(reason)
                } else {
                    Error::InputUnconfirmed
                }
            };
            let input_id = st
                .inputs
                .reserve(chunk.len())
                .map_err(|_| Error::InputUnconfirmed)?;
            let started = tokio::time::Instant::now();
            let deadline = started + Duration::from_secs(5);
            let res = loop {
                let notified = self.gap_resync_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if !self.alive.load(Ordering::SeqCst) {
                    return Err(failure("persistent INPUT failed: stream closed".into()));
                }
                let gen_before = self.gap_resync_gen.load(Ordering::SeqCst);
                match st
                    .client
                    .send_input_frame(
                        st.stream_id,
                        remote_protocol::frame::InputPayload {
                            attachment_id: st.attachment_id,
                            control_epoch: st.control_epoch,
                            input_id,
                            data: chunk.to_vec(),
                        },
                        agent,
                    )
                    .await
                {
                    Ok(ok) => {
                        if ok.input_id.value() != input_id
                            || (ok.status == InputStatus::Written
                                && ok.written_bytes.is_some_and(|n| n as usize != chunk.len()))
                        {
                            return Err(Error::InputUnconfirmed);
                        }
                        st.inputs.on_result(&ok);
                        break ok;
                    }
                    Err(ClientError::Remote(ref e))
                        if agent
                            && (e.code == ErrorCode::StateBaselineRequired
                                || (e.code == ErrorCode::OperationConflict
                                    && e.detail == "agent prompt unavailable")) =>
                    {
                        // Both checks precede the remote input ledger. Never retry a launch.
                        if let Some(previous) = before_launch {
                            st.inputs = previous;
                        }
                        return Err(Error::InvalidInput(
                            "请先回到空闲的 Bash 或 Zsh 提示符".into(),
                        ));
                    }
                    Err(ClientError::Remote(ref e))
                        if e.code == ErrorCode::StateBaselineRequired
                            && st.client.supports_remote_screen() =>
                    {
                        // Server deterministically rejected BEFORE touching PTY or WriterLeaseManager
                        // while a live SlowConsumerOverflow Route B snapshot resync is in flight;
                        // if resync already completed during the RTT, retry immediately, otherwise
                        // wait for the applied snapshot before retrying with the same input_id.
                        if tokio::time::Instant::now() >= deadline
                            || (self.gap_resync_gen.load(Ordering::SeqCst) == gen_before
                                && tokio::time::timeout_at(deadline, notified).await.is_err())
                        {
                            st.inputs.cancel_unsent(input_id);
                            return Err(failure(
                                "persistent INPUT failed: stream remained gapped".into(),
                            ));
                        }
                    }
                    Err(ClientError::Remote(e)) => {
                        if !matches!(
                            e.code,
                            ErrorCode::WriterBusy
                                | ErrorCode::LeaseExpired
                                | ErrorCode::Unauthorized
                                | ErrorCode::StateBaselineRequired
                                | ErrorCode::StreamNotFound
                                | ErrorCode::SessionNotFound
                                | ErrorCode::EpochMismatch
                        ) {
                            return Err(Error::InputUnconfirmed);
                        }
                        st.inputs.cancel_unsent(input_id);
                        if matches!(
                            e.code,
                            ErrorCode::WriterBusy
                                | ErrorCode::LeaseExpired
                                | ErrorCode::Unauthorized
                        ) {
                            if let Some(task) = st.renew_task.take() {
                                task.abort();
                            }
                            st.control_epoch = 0;
                        }
                        return Err(failure(format!("persistent INPUT failed: {:?}", e.code)));
                    }
                    Err(_) => return Err(Error::InputUnconfirmed),
                }
            };

            // WIRE-SPEC §7 fail-stop: NEVER auto-replay Unknown or Partial input!
            match res.status {
                InputStatus::Written => {
                    // 仅同一调用内的大段输入节流。往返耗时抵扣等待，末帧和键入无额外延迟。
                    if (index + 1) * max < data.len() {
                        let interval = Duration::from_micros((chunk.len() * 4) as u64);
                        tokio::time::sleep_until(started + interval).await;
                    }
                }
                InputStatus::Rejected => return Err(failure("persistent INPUT rejected".into())),
                InputStatus::Partial | InputStatus::Unknown => return Err(Error::InputUnconfirmed),
            }
        }
        Ok(())
    }
}

#[async_trait]
impl ChannelHandle for PersistentChannelHandle {
    async fn write(&self, data: &[u8]) -> Result<()> {
        self.enqueue(data, false).await
    }

    async fn write_keys(&self, data: &[u8]) -> Result<()> {
        self.enqueue(data, true).await
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let geom = Geometry::new(cols.max(1), rows.max(1));
        *self.geometry.lock().unwrap() = geom;
        let st = self.stream.lock().await;
        if st.control_epoch == 0 {
            return Ok(());
        }
        st.client
            .resize(st.stream_id, st.attachment_id, st.control_epoch, geom)
            .await
            .map_err(|e| Error::Io(format!("persistent RESIZE failed: {e}")))?;
        Ok(())
    }

    async fn exec_fresh(
        &self,
        cmd: &str,
        opts: &ExecOpts,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<FreshOutcome> {
        self.require_ssh()?
            .exec_fresh(cmd, opts, deadline, cancel)
            .await
    }

    async fn signal(&self, sig: TransportSignal) -> Result<()> {
        match sig {
            TransportSignal::Interrupt => self.write(&[0x03]).await,
            TransportSignal::Quit => self.write(&[0x1C]).await,
            TransportSignal::Terminate => self.terminate_persistent(false).await,
            TransportSignal::Kill => self.terminate_persistent(true).await,
        }
    }

    async fn force_close(&self) -> Result<()> {
        self.close().await
    }

    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
        let mut backlog = self.backlog.lock().unwrap();
        let rx = self.out_tx.subscribe();
        if let Some(chunk) = backlog.take().filter(|c| !c.is_empty()) {
            let _ = self.out_tx.send(chunk);
        }
        rx
    }

    fn shell_integration_hint(&self) -> Option<bool> {
        Some(true)
    }

    async fn is_alive(&self) -> bool {
        if !self.alive.load(Ordering::SeqCst) {
            return false;
        }
        let st = self.stream.lock().await;
        !st.client.is_closed()
    }

    async fn reconnect(&self) -> Result<()> {
        if self.remote_exited.load(Ordering::SeqCst) {
            return Err(Error::SessionNotFound);
        }
        let reconnect_fn = self.reconnect_bridge.as_ref().ok_or_else(|| {
            Error::ConnectFailed("persistent channel has no bridge reconnect callback".into())
        })?;
        self.typeahead.invalidate();
        let mut old = self.stream.lock().await;
        self.alive.store(false, Ordering::SeqCst);
        old.stop().await;
        if self.remote_exited.load(Ordering::SeqCst) {
            return Err(Error::SessionNotFound);
        }
        let new_client = reconnect_fn(Arc::clone(&old.client)).await?;

        let cur_cursor = *self.applied_cursor.lock().unwrap();
        let geom = *self.geometry.lock().unwrap();
        let new_active = establish_stream(
            new_client,
            Arc::clone(&self.registry),
            self.session_id,
            self.session_epoch,
            Some(cur_cursor),
            BaselineKind::WarmMemory,
            geom,
            Arc::clone(&self.applied_cursor),
            Arc::clone(&self.last_report),
            Arc::clone(&self.alive),
            Arc::clone(&self.remote_exited),
            Arc::clone(&self.gap_resync_gen),
            Arc::clone(&self.gap_resync_notify),
            Arc::clone(&self.output),
        )
        .await?;

        *old = new_active;
        self.typeahead.invalidate();
        Ok(())
    }

    async fn close(&self) -> Result<()> {
        self.typeahead.invalidate();
        // DETACH ONLY — remote PTY keeps running!
        self.alive.store(false, Ordering::SeqCst);
        self.close_forwards().await;
        let mut st = self.stream.lock().await;
        self.alive.store(false, Ordering::SeqCst);
        st.stop().await;
        Ok(())
    }

    async fn upload(
        &self,
        local: &Path,
        remote: &str,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        self.require_ssh()?
            .upload(local, remote, cancel, progress)
            .await
    }

    async fn download(
        &self,
        remote: &str,
        local: &Path,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        self.require_ssh()?
            .download(remote, local, cancel, progress)
            .await
    }

    async fn list_dir(&self, path: &str) -> Result<Vec<DirEntryS>> {
        self.require_ssh()?.list_dir(path).await
    }

    async fn resolve_path(&self, path: Option<&str>) -> Result<PathResolved> {
        self.require_ssh()?.resolve_path(path).await
    }

    async fn stat_entry(&self, path: &str) -> Result<EntryStat> {
        self.require_ssh()?.stat_entry(path).await
    }

    async fn start_forward(&self, spec: ForwardSpec) -> Result<ForwardId> {
        let mut guard = self.forward_ids.lock().await;
        let ids = guard.as_mut().ok_or(Error::SessionNotFound)?;
        let cb = self.forward_cb.lock().unwrap().clone();
        let id = self.require_ssh()?.start_forward_for(spec, cb).await?;
        ids.insert(id.clone());
        Ok(id)
    }

    async fn stop_forward(&self, id: &ForwardId) -> Result<()> {
        let mut guard = self.forward_ids.lock().await;
        let ids = guard.as_mut().ok_or(Error::SessionNotFound)?;
        if !ids.contains(id) {
            return Err(Error::InvalidInput("转发不存在或已停止".into()));
        }
        self.require_ssh()?.stop_forward(id).await?;
        ids.remove(id);
        Ok(())
    }

    async fn list_forwards(&self) -> Result<Vec<ForwardInfo>> {
        let guard = self.forward_ids.lock().await;
        let Some(ids) = guard.as_ref() else {
            return Ok(Vec::new());
        };
        Ok(self
            .require_ssh()?
            .list_forwards()
            .await?
            .into_iter()
            .filter(|f| ids.contains(&f.id))
            .collect())
    }

    fn set_forward_event_cb(&self, cb: ForwardStateCb) {
        *self.forward_cb.lock().unwrap() = Some(cb);
    }

    async fn supports_hardlink_publish(&self) -> Result<bool> {
        self.require_ssh()?.supports_hardlink_publish().await
    }

    async fn publish_hardlink(&self, existing: &str, new: &str) -> Result<PublishOutcome> {
        self.require_ssh()?.publish_hardlink(existing, new).await
    }

    async fn remove_file(&self, path: &str) -> Result<()> {
        self.require_ssh()?.remove_file(path).await
    }

    async fn rename_entry(&self, from: &str, to: &str) -> Result<()> {
        self.require_ssh()?.rename_entry(from, to).await
    }

    async fn remove_dir(&self, path: &str) -> Result<()> {
        self.require_ssh()?.remove_dir(path).await
    }

    async fn preview_bytes(&self, path: &str, limit: usize) -> Result<Vec<u8>> {
        self.require_ssh()?.preview_bytes(path, limit).await
    }
    async fn read_remote_text(&self, _path: &str) -> Result<TextSnapshot> {
        self.require_ssh()?.read_remote_text(_path).await
    }

    async fn open_exec_bridge_io(
        &self,
        cmd: &str,
    ) -> Result<Box<dyn session_api::transport::ExecBridgeIo>> {
        let stream = self.require_ssh()?.open_exec_bridge(cmd).await?;
        Ok(Box::new(stream))
    }
    async fn replace_remote_text(
        &self,
        _path: &str,
        _expected: &str,
        _text: &str,
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<TextSnapshot> {
        self.require_ssh()?
            .replace_remote_text(_path, _expected, _text, valid)
            .await
    }

    async fn upload_private_png(
        &self,
        path: &str,
        bytes: &[u8],
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<u32> {
        self.require_ssh()?
            .upload_private_png(path, bytes, valid)
            .await
    }
    async fn remove_private_png(
        &self,
        path: &str,
        uid: u32,
        size: u64,
        digest: [u8; 32],
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<()> {
        self.require_ssh()?
            .remove_private_png(path, uid, size, digest, valid)
            .await
    }

    async fn make_dir(&self, path: &str) -> Result<()> {
        self.require_ssh()?.make_dir(path).await
    }

    async fn open_interactive_channel(
        &self,
        cmd: &str,
        cols: u16,
        rows: u16,
    ) -> Result<Box<dyn InteractiveChannel>> {
        self.require_ssh()?
            .open_interactive_channel(cmd, cols, rows)
            .await
    }

    fn is_persistent(&self) -> bool {
        true
    }

    fn persistent_read_only(&self) -> bool {
        self.stream.try_lock().is_ok_and(|st| {
            st.control_epoch == 0
                || st
                    .renew_task
                    .as_ref()
                    .is_some_and(|task| task.is_finished())
        })
    }

    async fn acquire_persistent_writer(&self) -> Result<bool> {
        if !self.alive.load(Ordering::SeqCst) {
            return Err(Error::Io("持久会话已断开，请先重连".into()));
        }
        let mut st = self.stream.lock().await;
        if st.control_epoch > 0
            && st
                .renew_task
                .as_ref()
                .is_some_and(|task| !task.is_finished())
        {
            return Ok(true);
        }
        if let Some(task) = st.renew_task.take() {
            task.abort();
        }
        st.control_epoch = 0;
        match self
            .registry
            .acquire_writer_with_self_takeover(
                &st.client,
                st.stream_id,
                self.session_id,
                self.session_epoch,
                st.attachment_id,
            )
            .await
        {
            Ok(lease) => {
                st.control_epoch = lease.control_epoch.value();
                st.renew_task = start_renewal(
                    &st.client,
                    &self.alive,
                    st.stream_id,
                    st.attachment_id,
                    st.control_epoch,
                );
                st.inputs = InputPipelineWindow::new(1, MAX_DATA_BODY_LEN);
                let geom = *self.geometry.lock().unwrap();
                let _ = st
                    .client
                    .resize(st.stream_id, st.attachment_id, st.control_epoch, geom)
                    .await;
                Ok(true)
            }
            Err(ClientError::Remote(ref e)) if e.code == ErrorCode::WriterBusy => Ok(false),
            Err(ClientError::Remote(ref e)) if e.code == ErrorCode::StateBaselineRequired => {
                Err(Error::Io("远端画面正在同步，请稍后再试".into()))
            }
            Err(e) => Err(Error::Io(format!("获取控制权失败：{e}"))),
        }
    }

    async fn launch_persistent_agent(&self, claude: bool) -> Result<()> {
        let mut st = self
            .stream
            .try_lock()
            .map_err(|_| Error::InvalidInput("终端正忙，请稍后再试".into()))?;
        if st.control_epoch == 0 || !self.alive.load(Ordering::SeqCst) {
            return Err(Error::InvalidInput("请先接回可写会话".into()));
        }
        if !st
            .client
            .hello_ok()
            .caps
            .iter()
            .any(|c| c == remote_protocol::messages::CAP_AGENT_STATUS_V1)
        {
            return Err(Error::Unsupported(
                "请先更新远端助手并在任务结束后重启助手".into(),
            ));
        }
        // 在同一流锁内选择协商过的模板。绝不因启动结果不确定而重发。
        let command = if !claude
            && st
                .client
                .hello_ok()
                .caps
                .iter()
                .any(|c| c == remote_protocol::messages::CAP_CODEX_MODEL_HOOK_V1)
        {
            remote_protocol::agent::codex_model_command()
        } else {
            remote_protocol::agent::persistent_command(claude)
        };
        self.write_locked(&mut st, command.as_bytes(), true).await
    }

    async fn verify_persistent_writer(&self) -> Result<()> {
        let st = self.stream.lock().await;
        if st.control_epoch == 0 || !self.alive.load(Ordering::SeqCst) {
            return Err(Error::InvalidInput("只读或离线会话不能终止远端任务".into()));
        }
        st.client
            .renew_writer(st.stream_id, st.attachment_id, st.control_epoch)
            .await
            .map_err(|e| Error::Io(format!("sessiond writer: {e}")))?;
        Ok(())
    }

    fn persistent_resume_report(&self) -> Option<PersistentResumeReport> {
        self.last_report.lock().unwrap().clone()
    }

    async fn terminate_persistent(&self, force: bool) -> Result<()> {
        use remote_protocol::messages::TerminateOutcome;
        let mut st = self.stream.lock().await;
        let policy = if force {
            TerminationPolicy::ForceKill
        } else {
            TerminationPolicy::GracefulThenKill
        };
        let result = self
            .registry
            .terminate_session(&st.client, self.session_id, self.session_epoch, policy)
            .await
            .map_err(|e| Error::Io(format!("sessiond terminate: {e}")))?;
        if result.session_id != self.session_id
            || result.session_epoch != self.session_epoch
            || result.outcome == TerminateOutcome::Unknown
        {
            return Err(Error::Io("无法确认远端终止请求，请刷新会话列表".into()));
        }
        self.remote_exited.store(true, Ordering::SeqCst);
        self.alive.store(false, Ordering::SeqCst);
        st.abort_tasks();
        drop(st);
        self.close_forwards().await;
        Ok(())
    }
}

use session_api::transport::TextSnapshot;
