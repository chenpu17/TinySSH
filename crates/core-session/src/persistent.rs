//! Persistent-session bridge registry, memory-only `takeover_token` store,
//! and reliable `BridgeClient -> term-core::Screen` consumer (TDD §1, §2, §4.4; WIRE-SPEC §5–§7).
//!
//! Key invariants enforced here:
//! 1. Bridges are indexed strictly by `BridgeKey` (zero cross-security-context sharing).
//! 2. `TakeoverToken` is kept strictly in process memory (`ZeroizeOnDrop`), NEVER written to disk/vault.
//! 3. `OUTPUT_ACK` and `AdaptiveCreditController` replenish ONLY after `term-core::Screen::feed`
//!    actually consumes each contiguous event (never ahead of core parser state).
//! 4. During `REPLAY_BEGIN .. REPLAY_END`, `Screen::set_suppress_side_effects(true)` suppresses
//!    duplicate historical OSC 9/99/777 notifications (T12).

use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, Instant};

use remote_protocol::client::{BridgeClient, ClientError, StreamEvent};
use remote_protocol::flow::AdaptiveCreditController;
use remote_protocol::id::{Cursor, Geometry, Id128, TakeoverToken};
use remote_protocol::messages::{
    Attach, BaselineKind, Lease, TerminationPolicy, CAP_REMOTE_SCREEN_V1,
};
use remote_protocol::{MAX_BRIDGE_OUTSTANDING_CREDIT, MAX_SNAPSHOT_BYTES};
use session_api::{PersistentResumeQuality, PersistentResumeReport};
use term_core::Screen;
use tokio::sync::mpsc;
use transport_ssh::{BridgeKey, SshChannel};

/// Memory-only cached lease credentials enabling fast sub-second same-instance self-takeover
/// after a brief network blip (WIRE-SPEC §7, R2-05). Never persisted to disk or vault.
#[derive(Clone)]
struct CachedWriterTakeover {
    control_epoch: u64,
    takeover_token: TakeoverToken,
}

/// Security-context scoped registry of active persistent-session `BridgeClient`s
/// and memory-only writer takeover tokens.
#[derive(Default)]
pub struct PersistentBridgeRegistry {
    bridges: StdMutex<HashMap<BridgeKey, Weak<BridgeClient>>>,
    opening: transport_ssh::BridgeKeyLocks,
    takeover_tokens: StdMutex<HashMap<(Id128, Id128), CachedWriterTakeover>>,
}

impl PersistentBridgeRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Return an existing live `BridgeClient` for `key`, evicting it if closed.
    pub fn get_live_bridge(&self, key: &BridgeKey) -> Option<Arc<BridgeClient>> {
        let mut guard = self.bridges.lock().unwrap();
        if let Some(client) = guard.get(key).and_then(Weak::upgrade) {
            if !client.is_closed() {
                return Some(client);
            }
            guard.remove(key);
        }
        None
    }

    /// Register a connected `BridgeClient` under an exact `BridgeKey`.
    pub fn insert_bridge(&self, key: BridgeKey, client: Arc<BridgeClient>) {
        let mut guard = self.bridges.lock().unwrap();
        guard.retain(|_, client| client.strong_count() > 0);
        guard.insert(key, Arc::downgrade(&client));
    }

    /// Evict a bridge (e.g. transport dropped or auth policy changed).
    pub fn evict_bridge(&self, key: &BridgeKey) -> Option<Arc<BridgeClient>> {
        let mut guard = self.bridges.lock().unwrap();
        guard.remove(key).and_then(|weak| weak.upgrade())
    }

    pub(crate) fn evict_matching(&self, matches: impl Fn(&BridgeKey) -> bool) {
        self.bridges
            .lock()
            .unwrap()
            .retain(|key, weak| weak.strong_count() > 0 && !matches(key));
    }

    pub(crate) fn clear(&self) {
        self.bridges.lock().unwrap().clear();
        self.takeover_tokens.lock().unwrap().clear();
    }

    pub fn evict_bridge_if_same(&self, key: &BridgeKey, stale: &Arc<BridgeClient>) {
        let mut guard = self.bridges.lock().unwrap();
        if guard
            .get(key)
            .is_some_and(|current| current.ptr_eq(&Arc::downgrade(stale)))
        {
            guard.remove(key);
        }
    }

    /// Open a non-PTY SSH `exec` bridge channel on an authenticated `SshChannel`,
    /// run the `TSSESS02` nonce-aligned handshake, and register it under `key`.
    pub async fn connect_over_ssh(
        &self,
        key: BridgeKey,
        ssh: &SshChannel,
        exec_command: &str,
        handshake_timeout: Duration,
    ) -> session_api::Result<Arc<BridgeClient>> {
        // 一个 SSH 传输上只建立一个复用桥；失败或取消后由下一个等待者重试。
        let _guard = self.opening.acquire(&key).await;
        if let Some(existing) = self.get_live_bridge(&key) {
            return Ok(existing);
        }
        let stream = ssh.open_exec_bridge(exec_command).await?;
        let (r, w) = tokio::io::split(stream);
        let client = BridgeClient::connect(r, w, handshake_timeout)
            .await
            .map_err(|e| {
                session_api::Error::ConnectFailed(format!("persistent bridge handshake: {e}"))
            })?;
        let arc = Arc::new(client);
        self.insert_bridge(key, Arc::clone(&arc));
        Ok(arc)
    }

    /// Acquire writer lease for `(session_id, session_epoch)` on `attachment_id`,
    /// automatically presenting the memory-only `(prev_control_epoch, takeover_token)`
    /// if this client instance previously held the lease (instant same-instance self-takeover).
    pub async fn acquire_writer_with_self_takeover(
        &self,
        client: &BridgeClient,
        stream_id: u32,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
    ) -> Result<Lease, ClientError> {
        let prev = {
            let guard = self.takeover_tokens.lock().unwrap();
            guard.get(&(session_id, session_epoch)).cloned()
        };
        let (prev_epoch, prev_tok) = match prev {
            Some(c) => (Some(c.control_epoch), Some(c.takeover_token)),
            None => (None, None),
        };
        let lease = client
            .acquire_writer(stream_id, attachment_id, prev_epoch, prev_tok)
            .await?;
        {
            let mut guard = self.takeover_tokens.lock().unwrap();
            guard.insert(
                (session_id, session_epoch),
                CachedWriterTakeover {
                    control_epoch: lease.control_epoch.value(),
                    takeover_token: lease.takeover_token.clone(),
                },
            );
        }
        Ok(lease)
    }

    /// Forget cached takeover token (e.g. on explicit `RELEASE_WRITER` or `TERMINATE`).
    pub fn clear_takeover_token(&self, session_id: Id128, session_epoch: Id128) {
        let mut guard = self.takeover_tokens.lock().unwrap();
        guard.remove(&(session_id, session_epoch));
    }

    /// Cleanly terminate a remote persistent session bound strictly to `(session_id, session_epoch)`.
    pub async fn terminate_session(
        &self,
        client: &BridgeClient,
        session_id: Id128,
        session_epoch: Id128,
        policy: TerminationPolicy,
    ) -> Result<remote_protocol::messages::TerminateResult, ClientError> {
        self.clear_takeover_token(session_id, session_epoch);
        client
            .terminate(remote_protocol::messages::Terminate {
                op_id: Id128::random(),
                session_id,
                session_epoch,
                termination_policy: policy,
            })
            .await
    }
}

/// Reliable `BridgeClient -> term-core::Screen` consumer for one attached persistent stream.
///
/// Enforces:
/// - Strict contiguous `(event_seq, output_offset)` verification (rejects gaps/overlaps instead of silently masking).
/// - Suppresses OSC 9/99/777 side effects during `REPLAY_BEGIN .. REPLAY_END` (T12).
/// - Advances `OUTPUT_ACK` and BDP-adaptive `STREAM_CREDIT` strictly AFTER `Screen::feed` completes.
/// - Supports `set_muted(true)` for mobile background `credit=0` silence without dropping the bridge.
pub struct ReliableScreenConsumer {
    client: Arc<BridgeClient>,
    stream_id: u32,
    attachment_id: Id128,
    session_id: Id128,
    session_epoch: Id128,
    expected_cursor: Cursor,
    cutover: Option<Cursor>,
    in_replay: bool,
    remote_screen_available: bool,
    replay_events: u64,
    replay_bytes: u64,
    credit: AdaptiveCreditController,
    last_consume_at: Instant,
    rx: mpsc::UnboundedReceiver<StreamEvent>,
}

impl ReliableScreenConsumer {
    /// Attach to `(session_id, session_epoch)` at `resume_cursor` and initialize the consumer
    /// with an initial adaptive credit grant.
    pub async fn attach(
        client: Arc<BridgeClient>,
        session_id: Id128,
        session_epoch: Id128,
        resume_cursor: Option<Cursor>,
        baseline_kind: BaselineKind,
        baseline_geometry: Option<Geometry>,
    ) -> Result<Self, ClientError> {
        let (stream_id, attached, rx) = client
            .attach(Attach {
                session_id,
                session_epoch,
                resume_cursor,
                baseline_kind,
                baseline_geometry,
            })
            .await?;

        let remote_screen_available = client.supports_remote_screen()
            && attached
                .recovery_options
                .iter()
                .any(|o| o == CAP_REMOTE_SCREEN_V1);

        let mut credit = AdaptiveCreditController::default();
        if let Some(grant) = credit.next_credit_grant(MAX_BRIDGE_OUTSTANDING_CREDIT as u64) {
            client.send_credit(stream_id, attached.attachment_id, grant)?;
        }

        Ok(Self {
            client,
            stream_id,
            attachment_id: attached.attachment_id,
            session_id,
            session_epoch,
            expected_cursor: resume_cursor.unwrap_or(Cursor::ZERO),
            cutover: None,
            in_replay: false,
            remote_screen_available,
            replay_events: 0,
            replay_bytes: 0,
            credit,
            last_consume_at: Instant::now(),
            rx,
        })
    }

    pub fn stream_id(&self) -> u32 {
        self.stream_id
    }

    pub fn attachment_id(&self) -> Id128 {
        self.attachment_id
    }

    pub fn applied_cursor(&self) -> Cursor {
        self.expected_cursor
    }

    pub fn set_muted(&mut self, muted: bool) -> Result<(), ClientError> {
        self.credit.set_muted(muted);
        if !muted {
            if let Some(grant) = self
                .credit
                .next_credit_grant(MAX_BRIDGE_OUTSTANDING_CREDIT as u64)
            {
                self.client
                    .send_credit(self.stream_id, self.attachment_id, grant)?;
            }
        }
        Ok(())
    }

    /// Consume events until `REPLAY_END` (ExactWarm), Route B `SNAPSHOT_END`
    /// (`RemoteAuthoritativeSnapshot`), or `REPLAY_GAP` (`DegradedGap`), feeding every
    /// historical event/snapshot into `screen` with side effects suppressed (T12).
    pub async fn complete_initial_replay(
        &mut self,
        screen: &Arc<StdMutex<Screen>>,
        timeout: Duration,
    ) -> Result<PersistentResumeReport, ClientError> {
        let deadline = Instant::now() + timeout;
        loop {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Ok(PersistentResumeReport {
                    session_id: self.session_id.to_hex(),
                    session_epoch: self.session_epoch.to_hex(),
                    quality: PersistentResumeQuality::Unknown,
                    replayed_events: self.replay_events,
                    replayed_bytes: self.replay_bytes,
                    skipped_stdout_prefix_bytes: self.client.skipped_prefix_bytes(),
                    detail: Some("timed out awaiting REPLAY_END".into()),
                });
            }
            let ev = tokio::time::timeout(rem, self.rx.recv())
                .await
                .map_err(|_| ClientError::HandshakeTimeout)?
                .ok_or(ClientError::Closed)?;

            if let StreamEvent::ReplayGap(gap) = ev {
                if self.remote_screen_available {
                    return self
                        .recover_via_remote_snapshot(screen, gap, deadline)
                        .await;
                }
                if let Some(report) = self.apply_event(StreamEvent::ReplayGap(gap), screen)? {
                    return Ok(report);
                }
                continue;
            }

            if let Some(report) = self.apply_event(ev, screen)? {
                return Ok(report);
            }
        }
    }

    /// Fetch and apply a Route B authoritative VT screen snapshot after `REPLAY_GAP`,
    /// atomically synchronizing both `screen` and `expected_cursor` to `end.cutover`.
    pub async fn recover_via_remote_snapshot(
        &mut self,
        screen: &Arc<StdMutex<Screen>>,
        gap: remote_protocol::messages::ReplayGap,
        deadline: Instant,
    ) -> Result<PersistentResumeReport, ClientError> {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return Err(ClientError::HandshakeTimeout);
        }
        let end = tokio::time::timeout(
            rem,
            self.client
                .request_snapshot(self.stream_id, self.attachment_id),
        )
        .await
        .map_err(|_| ClientError::HandshakeTimeout)??;

        let total = end.total_bytes as usize;
        if total > MAX_SNAPSHOT_BYTES {
            return Err(ClientError::UnexpectedResponse(
                "remote snapshot exceeds MAX_SNAPSHOT_BYTES",
            ));
        }
        let mut vt_buf = Vec::with_capacity(total);
        let mut expected_chunk_index = 0u32;
        while vt_buf.len() < total {
            let rem = deadline.saturating_duration_since(Instant::now());
            if rem.is_zero() {
                return Err(ClientError::HandshakeTimeout);
            }
            let ev = tokio::time::timeout(rem, self.rx.recv())
                .await
                .map_err(|_| ClientError::HandshakeTimeout)?
                .ok_or(ClientError::Closed)?;
            match ev {
                StreamEvent::SnapshotChunk(chunk) => {
                    if chunk.attachment_id != self.attachment_id
                        || chunk.chunk_index != expected_chunk_index
                        || chunk.total_bytes != end.total_bytes
                    {
                        return Err(ClientError::UnexpectedResponse(
                            "out-of-order or mismatched SNAPSHOT_CHUNK",
                        ));
                    }
                    if vt_buf.len() + chunk.data.len() > total {
                        return Err(ClientError::UnexpectedResponse(
                            "SNAPSHOT_CHUNK exceeds declared total_bytes",
                        ));
                    }
                    vt_buf.extend_from_slice(&chunk.data);
                    expected_chunk_index += 1;
                }
                StreamEvent::Data { .. }
                | StreamEvent::ResizeEvent { .. }
                | StreamEvent::ReplayGap(_)
                | StreamEvent::ReplayBegin(_)
                | StreamEvent::ReplayEnd(_)
                    if expected_chunk_index == 0 => {}
                _ => {
                    return Err(ClientError::UnexpectedResponse(
                        "unexpected stream event while collecting SNAPSHOT_CHUNK",
                    ));
                }
            }
        }

        // Apply authoritative VT snapshot to term-core with side effects suppressed (T12).
        if let Ok(mut s) = screen.lock() {
            s.set_suppress_side_effects(true);
            s.resize(end.geometry.cols, end.geometry.rows);
            s.feed(&vt_buf);
            s.set_suppress_side_effects(false);
        }

        self.in_replay = false;
        self.expected_cursor = end.cutover;
        self.cutover = Some(end.cutover);
        self.replay_bytes += vt_buf.len() as u64;
        self.client
            .send_ack(self.stream_id, self.attachment_id, end.cutover)?;

        Ok(PersistentResumeReport {
            session_id: self.session_id.to_hex(),
            session_epoch: self.session_epoch.to_hex(),
            quality: PersistentResumeQuality::RemoteAuthoritativeSnapshot,
            replayed_events: self.replay_events,
            replayed_bytes: self.replay_bytes,
            skipped_stdout_prefix_bytes: self.client.skipped_prefix_bytes(),
            detail: Some(format!(
                "recovered via remote_screen_v1 snapshot ({}B, alt_screen={}, after {:?})",
                vt_buf.len(),
                end.alt_screen,
                gap.reason
            )),
        })
    }

    /// Consume the next live event into `screen`, advancing `OUTPUT_ACK` and adaptive credit.
    /// If a live slow consumer hits `REPLAY_GAP` and `remote_screen_v1` is available,
    /// automatically recovers via Route B authoritative snapshot instead of freezing.
    pub async fn step_live(
        &mut self,
        screen: &Arc<StdMutex<Screen>>,
        timeout: Duration,
    ) -> Result<Option<StreamEvent>, ClientError> {
        let ev = match tokio::time::timeout(timeout, self.rx.recv()).await {
            Ok(Some(e)) => e,
            Ok(None) => return Err(ClientError::Closed),
            Err(_) => return Ok(None),
        };
        let cloned = ev.clone();
        if let StreamEvent::ReplayGap(gap) = ev {
            if self.remote_screen_available {
                let _ = self
                    .recover_via_remote_snapshot(
                        screen,
                        gap,
                        Instant::now() + Duration::from_secs(5),
                    )
                    .await?;
                return Ok(Some(cloned));
            }
            let _ = self.apply_event(StreamEvent::ReplayGap(gap), screen)?;
            return Ok(Some(cloned));
        }
        let _ = self.apply_event(ev, screen)?;
        Ok(Some(cloned))
    }

    fn apply_event(
        &mut self,
        ev: StreamEvent,
        screen: &Arc<StdMutex<Screen>>,
    ) -> Result<Option<PersistentResumeReport>, ClientError> {
        match ev {
            StreamEvent::ReplayBegin(rb) => {
                self.in_replay = true;
                self.expected_cursor = rb.from;
                self.cutover = Some(rb.cutover);
                if let Ok(mut s) = screen.lock() {
                    s.set_suppress_side_effects(true);
                    s.resize(rb.geometry_at_from.cols, rb.geometry_at_from.rows);
                }
                Ok(None)
            }
            StreamEvent::Data {
                payload,
                encoded_frame_len,
            } => {
                // Ignore strictly duplicate already-applied events; reject out-of-order/gaps.
                if payload.event_seq < self.expected_cursor.event() {
                    return Ok(None);
                }
                if payload.event_seq != self.expected_cursor.event()
                    || payload.output_offset != self.expected_cursor.byte()
                {
                    return Err(ClientError::UnexpectedResponse(
                        "non-contiguous DATA event_seq/output_offset",
                    ));
                }

                // Feed into term-core BEFORE advancing ACK or credit!
                if let Ok(mut s) = screen.lock() {
                    s.feed(&payload.data);
                }

                self.expected_cursor = Cursor::new(
                    payload.event_seq + 1,
                    payload.output_offset + payload.data.len() as u64,
                );
                if self.in_replay {
                    self.replay_events += 1;
                    self.replay_bytes += payload.data.len() as u64;
                }
                self.ack_and_replenish(encoded_frame_len as u64)?;
                Ok(None)
            }
            StreamEvent::ResizeEvent {
                payload,
                encoded_frame_len,
            } => {
                let seq = payload.event_seq.value();
                let off = payload.output_offset.value();
                if seq < self.expected_cursor.event() {
                    return Ok(None);
                }
                if seq != self.expected_cursor.event() || off != self.expected_cursor.byte() {
                    return Err(ClientError::UnexpectedResponse(
                        "non-contiguous RESIZE_EVENT cursor",
                    ));
                }
                if let Ok(mut s) = screen.lock() {
                    s.resize(payload.cols, payload.rows);
                }
                self.expected_cursor = Cursor::new(seq + 1, off);
                if self.in_replay {
                    self.replay_events += 1;
                }
                self.ack_and_replenish(encoded_frame_len as u64)?;
                Ok(None)
            }
            StreamEvent::ReplayEnd(end) => {
                self.in_replay = false;
                if let Ok(mut s) = screen.lock() {
                    s.set_suppress_side_effects(false);
                }
                if self.cutover.is_some_and(|c| c != end.cutover)
                    || self.expected_cursor != end.cutover
                {
                    return Err(ClientError::UnexpectedResponse(
                        "REPLAY_END cutover mismatch",
                    ));
                }
                Ok(Some(PersistentResumeReport {
                    session_id: self.session_id.to_hex(),
                    session_epoch: self.session_epoch.to_hex(),
                    quality: PersistentResumeQuality::ExactWarm,
                    replayed_events: self.replay_events,
                    replayed_bytes: self.replay_bytes,
                    skipped_stdout_prefix_bytes: self.client.skipped_prefix_bytes(),
                    detail: None,
                }))
            }
            StreamEvent::ReplayGap(gap) => {
                self.in_replay = false;
                if let Ok(mut s) = screen.lock() {
                    s.set_suppress_side_effects(false);
                }
                Ok(Some(PersistentResumeReport {
                    session_id: self.session_id.to_hex(),
                    session_epoch: self.session_epoch.to_hex(),
                    quality: PersistentResumeQuality::DegradedGap,
                    replayed_events: self.replay_events,
                    replayed_bytes: self.replay_bytes,
                    skipped_stdout_prefix_bytes: self.client.skipped_prefix_bytes(),
                    detail: Some(format!(
                        "replay gap ({:?}): retained_from=({},{}) current=({},{})",
                        gap.reason,
                        gap.retained_from.event(),
                        gap.retained_from.byte(),
                        gap.current.event(),
                        gap.current.byte()
                    )),
                }))
            }
            StreamEvent::SnapshotChunk(_)
            | StreamEvent::Exit(_)
            | StreamEvent::Revoked(_)
            | StreamEvent::Error(_) => Ok(None),
        }
    }

    fn ack_and_replenish(&mut self, encoded_frame_len: u64) -> Result<(), ClientError> {
        let now = Instant::now();
        let elapsed_ms = now
            .saturating_duration_since(self.last_consume_at)
            .as_millis() as u64;
        self.last_consume_at = now;
        self.credit
            .record_consumed(encoded_frame_len, elapsed_ms.max(1), None);

        self.client
            .send_ack(self.stream_id, self.attachment_id, self.expected_cursor)?;
        if let Some(next_total) = self
            .credit
            .next_credit_grant(MAX_BRIDGE_OUTSTANDING_CREDIT as u64)
        {
            self.client
                .send_credit(self.stream_id, self.attachment_id, next_total)?;
        }
        Ok(())
    }
}
