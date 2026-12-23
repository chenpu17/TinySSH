use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use remote_protocol::id::{CanonicalU64, Cursor, Geometry, Id128, TakeoverToken};
use remote_protocol::messages::*;
use remote_protocol::state::{
    AttachPlan, EventRing, LeaseGrant, OpBegin, OpLedger, RevokeNotice, RingEvent, WriterError,
    WriterLeaseManager,
};
use remote_protocol::{
    DEFAULT_SESSION_RING_BYTES, DEFAULT_WRITER_TTL_MS, MAX_EXITED_SUMMARIES, MAX_LIVE_SESSIONS,
    PREFERRED_DATA_CHUNK_LEN,
};
use tokio::sync::{mpsc, oneshot};

use crate::pty::{PtyEvent, PtyHandle};
#[cfg(feature = "remote-screen")]
use crate::remote_screen::RemoteScreen;

/// Configuration for `SessionManagerDaemon`.
#[derive(Debug, Clone)]
pub struct DaemonConfig {
    pub session_ring_bytes: usize,
    pub writer_ttl_ms: u32,
    /// Optional explicit shell command `(program, args)` for deterministic tests.
    pub shell_override: Option<(String, Vec<String>)>,
}

impl Default for DaemonConfig {
    fn default() -> Self {
        Self {
            session_ring_bytes: DEFAULT_SESSION_RING_BYTES,
            writer_ttl_ms: DEFAULT_WRITER_TTL_MS,
            shell_override: None,
        }
    }
}

/// Async notifications pushed from the session manager to an attached bridge stream.
#[derive(Debug, Clone)]
pub enum SubscriberNotice {
    /// New events are available in the session's `EventRing`.
    EventsAvailable,
    /// Writer lease for this attachment was revoked (expired / self-takeover / session exited).
    Revoked(RevokeNotice),
    /// The underlying PTY exited at `final_cursor`.
    Exited(ExitSummary),
}

/// Atomic Route B authoritative screen snapshot captured in the serialized manager domain.
#[derive(Debug, Clone)]
pub struct ExportedSnapshot {
    pub vt_bytes: Vec<u8>,
    pub cutover: Cursor,
    pub geometry: Geometry,
    pub alt_screen: bool,
}

/// Result of an atomic `ATTACH` command executed in the manager's serialized domain.
#[derive(Debug)]
pub struct AttachSuccess {
    pub attached: Attached,
    pub plan: AttachPlan,
    pub exit_summary: Option<ExitSummary>,
    pub notice_rx: mpsc::UnboundedReceiver<SubscriberNotice>,
}

/// Result of pulling the next event at `cursor` from a session's `EventRing`.
#[derive(Debug, Clone)]
pub enum PullEventResult {
    Event(RingEvent),
    CaughtUp {
        exit_summary: Option<ExitSummary>,
    },
    Gap {
        retained_from: Cursor,
        current: Cursor,
        reason: GapReason,
    },
    SessionGone,
}

#[derive(Debug)]
pub enum ManagerError {
    Wire(ErrorPayload),
}

impl ManagerError {
    pub fn into_payload(self) -> ErrorPayload {
        match self {
            Self::Wire(p) => p,
        }
    }
}

pub(crate) struct InputReceipt {
    pub result: InputResult,
    pub retained_from: Cursor,
    pub current: Cursor,
}

enum DaemonCmd {
    List {
        agents: bool,
        status: bool,
        reply: oneshot::Sender<(Sessions, Vec<(usize, i32)>)>,
    },
    Create {
        req: Create,
        reply: oneshot::Sender<Result<Created, ManagerError>>,
    },
    Attach {
        req: Attach,
        reply: oneshot::Sender<Result<AttachSuccess, ManagerError>>,
    },
    PullEvent {
        session_id: Id128,
        session_epoch: Id128,
        cursor: Cursor,
        reply: oneshot::Sender<PullEventResult>,
    },
    ExportSnapshot {
        session_id: Id128,
        session_epoch: Id128,
        reply: oneshot::Sender<Result<ExportedSnapshot, ManagerError>>,
    },
    AcquireWriter {
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        prev_control_epoch: Option<u64>,
        takeover_token: Option<TakeoverToken>,
        reply: oneshot::Sender<Result<LeaseGrant, ManagerError>>,
    },
    RenewWriter {
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        reply: oneshot::Sender<Result<Renewed, ManagerError>>,
    },
    ReleaseWriter {
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        reply: oneshot::Sender<Result<Revoked, ManagerError>>,
    },
    Input {
        launch: bool,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        input_id: u64,
        data: Vec<u8>,
        reply: oneshot::Sender<Result<InputReceipt, ManagerError>>,
    },
    Resize {
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        geometry: Geometry,
        reply: oneshot::Sender<Result<Resized, ManagerError>>,
    },
    Detach {
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        reply: oneshot::Sender<()>,
    },
    Terminate {
        req: Terminate,
        reply: oneshot::Sender<Result<TerminateResult, ManagerError>>,
    },
    QueryOp {
        op_id: Id128,
        reply: oneshot::Sender<Result<OpResult, ManagerError>>,
    },
    PtyEvent {
        session_id: Id128,
        session_epoch: Id128,
        event: PtyEvent,
        _slot: tokio::sync::OwnedSemaphorePermit,
    },
    LiveSessionCount {
        reply: oneshot::Sender<usize>,
    },
    Shutdown {
        reply: oneshot::Sender<()>,
    },
}

/// Cloneable handle to the serialized `SessionManagerDaemon`.
#[derive(Clone)]
pub struct DaemonHandle {
    daemon_instance: Id128,
    config: DaemonConfig,
    cmd_tx: mpsc::UnboundedSender<DaemonCmd>,
}

impl DaemonHandle {
    pub fn daemon_instance(&self) -> Id128 {
        self.daemon_instance
    }

    pub fn config(&self) -> &DaemonConfig {
        &self.config
    }

    pub async fn list(&self) -> Sessions {
        self.list_with_agents(false, false).await
    }

    pub(crate) async fn list_with_agents(&self, agents: bool, status: bool) -> Sessions {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::List {
            agents,
            status,
            reply: tx,
        });
        let Ok((mut sessions, groups)) = rx.await else {
            return Sessions { entries: vec![] };
        };
        if !groups.is_empty() {
            // 读取 procfs 不占用会话管理循环。
            let hints = tokio::task::spawn_blocking(move || {
                groups
                    .into_iter()
                    .map(|(index, pid)| (index, crate::pty::foreground_agent(pid)))
                    .collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            for (i, hint) in hints {
                let entry = &mut sessions.entries[i];
                if entry.foreground_agent.is_some() && entry.foreground_agent != hint {
                    entry.agent_status = Some(AgentStatus::Busy);
                }
                entry.foreground_agent = hint;
            }
        }
        sessions
    }

    pub async fn create(&self, req: Create) -> Result<Created, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Create { req, reply: tx });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn attach(&self, req: Attach) -> Result<AttachSuccess, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Attach { req, reply: tx });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn pull_event(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        cursor: Cursor,
    ) -> PullEventResult {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::PullEvent {
            session_id,
            session_epoch,
            cursor,
            reply: tx,
        });
        rx.await.unwrap_or(PullEventResult::SessionGone)
    }

    pub async fn export_snapshot(
        &self,
        session_id: Id128,
        session_epoch: Id128,
    ) -> Result<ExportedSnapshot, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::ExportSnapshot {
            session_id,
            session_epoch,
            reply: tx,
        });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn acquire_writer(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        prev_control_epoch: Option<u64>,
        takeover_token: Option<TakeoverToken>,
    ) -> Result<LeaseGrant, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::AcquireWriter {
            session_id,
            session_epoch,
            attachment_id,
            prev_control_epoch,
            takeover_token,
            reply: tx,
        });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn renew_writer(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
    ) -> Result<Renewed, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::RenewWriter {
            session_id,
            session_epoch,
            attachment_id,
            control_epoch,
            reply: tx,
        });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn release_writer(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
    ) -> Result<Revoked, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::ReleaseWriter {
            session_id,
            session_epoch,
            attachment_id,
            control_epoch,
            reply: tx,
        });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn submit_input(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        input_id: u64,
        data: Vec<u8>,
    ) -> Result<InputResult, ManagerError> {
        self.submit_input_with_cursor(
            session_id,
            session_epoch,
            attachment_id,
            control_epoch,
            input_id,
            data,
            false,
        )
        .await
        .map(|receipt| receipt.result)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn submit_input_with_cursor(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        input_id: u64,
        data: Vec<u8>,
        launch: bool,
    ) -> Result<InputReceipt, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Input {
            launch,
            session_id,
            session_epoch,
            attachment_id,
            control_epoch,
            input_id,
            data,
            reply: tx,
        });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn resize(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
        control_epoch: u64,
        geometry: Geometry,
    ) -> Result<Resized, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Resize {
            session_id,
            session_epoch,
            attachment_id,
            control_epoch,
            geometry,
            reply: tx,
        });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub(crate) fn detach_on_drop(
        &self,
        session_id: Id128,
        session_epoch: Id128,
        attachment_id: Id128,
    ) {
        let (reply, _) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Detach {
            session_id,
            session_epoch,
            attachment_id,
            reply,
        });
    }

    pub async fn detach(&self, session_id: Id128, session_epoch: Id128, attachment_id: Id128) {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Detach {
            session_id,
            session_epoch,
            attachment_id,
            reply: tx,
        });
        let _ = rx.await;
    }

    pub async fn terminate(&self, req: Terminate) -> Result<TerminateResult, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Terminate { req, reply: tx });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn query_op(&self, op_id: Id128) -> Result<OpResult, ManagerError> {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::QueryOp { op_id, reply: tx });
        rx.await.unwrap_or_else(|_| {
            Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Connection,
                false,
                "daemon shut down",
            )))
        })
    }

    pub async fn live_session_count(&self) -> usize {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::LiveSessionCount { reply: tx });
        rx.await.unwrap_or(0)
    }

    pub async fn shutdown(&self) {
        let (tx, rx) = oneshot::channel();
        let _ = self.cmd_tx.send(DaemonCmd::Shutdown { reply: tx });
        let _ = rx.await;
    }
}

struct ManagedSession {
    agent: crate::agent::AgentTracker,
    session_id: Id128,
    session_epoch: Id128,
    name: String,
    lifecycle: SessionLifecycle,
    ring: EventRing,
    #[cfg(feature = "remote-screen")]
    screen: RemoteScreen,
    writer: WriterLeaseManager,
    pty: Option<PtyHandle>,
    exit_summary: Option<ExitSummary>,
    subscribers: HashMap<Id128, mpsc::UnboundedSender<SubscriberNotice>>,
}

impl ManagedSession {
    fn to_entry(&self) -> SessionEntry {
        SessionEntry {
            foreground_agent: None,
            agent_status: None,
            session_id: self.session_id,
            session_epoch: self.session_epoch,
            name: self.name.clone(),
            lifecycle: self.lifecycle,
            geometry: self.ring.current_geometry(),
            exit_summary: self.exit_summary.clone(),
        }
    }

    fn notify_all(&mut self, notice: SubscriberNotice) {
        self.subscribers
            .retain(|_, tx| tx.send(notice.clone()).is_ok());
    }

    fn notify_one(&mut self, attachment_id: Id128, notice: SubscriberNotice) {
        if let Some(tx) = self.subscribers.get(&attachment_id) {
            if tx.send(notice).is_err() {
                self.subscribers.remove(&attachment_id);
            }
        }
    }
}

/// Spawn the serialized session manager daemon actor on the current Tokio runtime.
pub fn spawn_session_manager(config: DaemonConfig) -> DaemonHandle {
    let daemon_instance = Id128::random();
    let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<DaemonCmd>();
    let handle = DaemonHandle {
        daemon_instance,
        config: config.clone(),
        cmd_tx: cmd_tx.clone(),
    };

    tokio::spawn(async move {
        let started_at = Instant::now();
        let mut sessions: HashMap<Id128, ManagedSession> = HashMap::new();
        let mut exited_summaries: VecDeque<SessionEntry> = VecDeque::new();
        let mut op_ledger = OpLedger::default();
        let mut lease_tick = tokio::time::interval(Duration::from_secs(1));

        let now_ms = |start: Instant| -> u64 { start.elapsed().as_millis() as u64 };

        loop {
            tokio::select! {
                _ = lease_tick.tick() => {
                    let t = now_ms(started_at);
                    for sess in sessions.values_mut() {
                        if let Some(rev) = sess.writer.poll_expiry(t) {
                            sess.notify_one(rev.attachment_id, SubscriberNotice::Revoked(rev));
                        }
                    }
                }
                maybe_cmd = cmd_rx.recv() => {
                    let Some(cmd) = maybe_cmd else { break };
                    let t = now_ms(started_at);
                    match cmd {
                        DaemonCmd::List { agents, status, reply } => {
                            let mut entries = Vec::new();
                            let mut groups = Vec::new();
                            for s in sessions.values().filter(|s| s.lifecycle == SessionLifecycle::Running) {
                                let mut entry = s.to_entry();
                                if status {
                                    entry.agent_status = Some(if s.pty.as_ref().is_some_and(|p| s.agent.ready(p)) {
                                        AgentStatus::Ready
                                    } else {
                                        AgentStatus::Busy
                                    });
                                }
                                if agents {
                                    if let Some(pid) = s.pty.as_ref().and_then(PtyHandle::foreground_group) {
                                        groups.push((entries.len(), pid));
                                        if status && s.agent.phase.is_some() {
                                            entry.agent_status = s.agent.phase;
                                            entry.foreground_agent = s.agent.tool;
                                        }
                                    }
                                }
                                entries.push(entry);
                            }
                            entries.extend(exited_summaries.iter().cloned());
                            let _ = reply.send((Sessions { entries },groups));
                        }
                        DaemonCmd::Create { req, reply } => {
                            let res = handle_create(
                                &config,
                                &cmd_tx,
                                &mut sessions,
                                &mut op_ledger,
                                req,
                                t,
                            );
                            let _ = reply.send(res);
                        }
                        DaemonCmd::Attach { req, reply } => {
                            let res = handle_attach(&mut sessions, req);
                            let _ = reply.send(res);
                        }
                        DaemonCmd::PullEvent { session_id, session_epoch, cursor, reply } => {
                            let res = match sessions.get(&session_id) {
                                Some(sess) if sess.session_epoch == session_epoch => {
                                    match sess.ring.next_event_at(cursor) {
                                        Ok(Some(ev)) => PullEventResult::Event(ev),
                                        Ok(None) => PullEventResult::CaughtUp {
                                            exit_summary: sess.exit_summary.clone(),
                                        },
                                        Err(reason) => PullEventResult::Gap {
                                            retained_from: sess.ring.retained_from(),
                                            current: sess.ring.current(),
                                            reason,
                                        },
                                    }
                                }
                                _ => PullEventResult::SessionGone,
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::ExportSnapshot { session_id, session_epoch, reply } => {
                            let res = match get_session_mut(&mut sessions, session_id, session_epoch) {
                                Ok(sess) => {
                                    #[cfg(feature = "remote-screen")]
                                    {
                                        let vt_bytes = sess.screen.export_resync_vt();
                                        let alt_screen = sess.screen.modes().alt_screen;
                                        Ok(ExportedSnapshot {
                                            vt_bytes,
                                            cutover: sess.ring.current(),
                                            geometry: sess.ring.current_geometry(),
                                            alt_screen,
                                        })
                                    }
                                    #[cfg(not(feature = "remote-screen"))]
                                    {
                                        let _ = sess;
                                        Err(ManagerError::Wire(ErrorPayload::new(
                                            ErrorCode::MissingCapability,
                                            ErrorScope::Request,
                                            false,
                                            "remote_screen_v1 not enabled in this daemon build",
                                        )))
                                    }
                                }
                                Err(e) => Err(e),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::AcquireWriter {
                            session_id,
                            session_epoch,
                            attachment_id,
                            prev_control_epoch,
                            takeover_token,
                            reply,
                        } => {
                            let res = match get_session_mut(&mut sessions, session_id, session_epoch) {
                                Ok(sess) => {
                                    if sess.lifecycle != SessionLifecycle::Running {
                                        Err(ManagerError::Wire(ErrorPayload::new(
                                            ErrorCode::SessionNotFound,
                                            ErrorScope::Stream,
                                            false,
                                            "cannot acquire writer on exited session",
                                        )))
                                    } else {
                                        match sess.writer.acquire(
                                            attachment_id,
                                            prev_control_epoch,
                                            takeover_token.as_ref(),
                                            t,
                                        ) {
                                            Ok(grant) => {
                                                if let Some(rev) = &grant.revoked_previous {
                                                    sess.notify_one(
                                                        rev.attachment_id,
                                                        SubscriberNotice::Revoked(rev.clone()),
                                                    );
                                                }
                                                Ok(grant)
                                            }
                                            Err(e) => Err(writer_err(e)),
                                        }
                                    }
                                }
                                Err(e) => Err(e),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::RenewWriter {
                            session_id,
                            session_epoch,
                            attachment_id,
                            control_epoch,
                            reply,
                        } => {
                            let res = match get_session_mut(&mut sessions, session_id, session_epoch) {
                                Ok(sess) => match sess.writer.renew(attachment_id, control_epoch, t) {
                                    Ok(ttl_ms) => Ok(Renewed {
                                        attachment_id,
                                        control_epoch: CanonicalU64(control_epoch),
                                        ttl_ms,
                                    }),
                                    Err(e) => Err(writer_err(e)),
                                },
                                Err(e) => Err(e),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::ReleaseWriter {
                            session_id,
                            session_epoch,
                            attachment_id,
                            control_epoch,
                            reply,
                        } => {
                            let res = match get_session_mut(&mut sessions, session_id, session_epoch) {
                                Ok(sess) => match sess.writer.release(attachment_id, control_epoch) {
                                    Ok(rev) => Ok(Revoked {
                                        attachment_id: rev.attachment_id,
                                        control_epoch: CanonicalU64(rev.control_epoch),
                                        reason: rev.reason,
                                    }),
                                    Err(e) => Err(writer_err(e)),
                                },
                                Err(e) => Err(e),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::Input {
                            launch,
                            session_id,
                            session_epoch,
                            attachment_id,
                            control_epoch,
                            input_id,
                            data,
                            reply,
                        } => {
                            let res = match get_session_mut(&mut sessions, session_id, session_epoch) {
                                // Reject a stale prompt before consuming an input id. A declined
                                // launch must leave normal typing usable on this attachment.
                                Ok(sess) if launch && !sess.pty.as_ref().is_some_and(|p| sess.agent.ready(p)) =>
                                    Err(ManagerError::Wire(ErrorPayload::new(
                                        ErrorCode::OperationConflict, ErrorScope::Request, false, "agent prompt unavailable"
                                    ))),
                                Ok(sess) => {
                                    let pty_ref = sess.pty.as_ref();
                                    match sess.writer.submit_input(
                                        attachment_id,
                                        control_epoch,
                                        input_id,
                                        &data,
                                        t,
                                        |bytes| match pty_ref {
                                            Some(pty) => sess.agent.write(pty, bytes, launch),
                                            None => remote_protocol::PtyWriteOutcome::Rejected,
                                        },
                                    ) {
                                        Ok(result) => Ok(InputReceipt {
                                            result,
                                            retained_from: sess.ring.retained_from(),
                                            current: sess.ring.current(),
                                        }),
                                        Err(e) => Err(writer_err(e)),
                                    }
                                }
                                Err(e) => Err(e),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::Resize {
                            session_id,
                            session_epoch,
                            attachment_id,
                            control_epoch,
                            geometry,
                            reply,
                        } => {
                            let res = match get_session_mut(&mut sessions, session_id, session_epoch) {
                                Ok(sess) => match sess.writer.authorize(attachment_id, control_epoch, t) {
                                    Ok(()) => {
                                        if geometry == sess.ring.current_geometry() {
                                            Ok(Resized {
                                                attachment_id,
                                                changed: false,
                                                event_seq: None,
                                                geometry,
                                            })
                                        } else if let Some(pty) = &sess.pty {
                                            match pty.resize(geometry) {
                                                Ok(()) => {
                                                    let ev = sess.ring.push_resize(geometry);
                                                    #[cfg(feature = "remote-screen")]
                                                    sess.screen.resize(geometry);
                                                    sess.notify_all(SubscriberNotice::EventsAvailable);
                                                    Ok(Resized {
                                                        attachment_id,
                                                        changed: ev.is_some(),
                                                        event_seq: ev.map(|e| CanonicalU64(e.event_seq())),
                                                        geometry,
                                                    })
                                                }
                                                Err(e) => Err(ManagerError::Wire(ErrorPayload::new(
                                                    ErrorCode::InternalError,
                                                    ErrorScope::Stream,
                                                    false,
                                                    format!("pty resize failed: {e}"),
                                                ))),
                                            }
                                        } else {
                                            Err(ManagerError::Wire(ErrorPayload::new(
                                                ErrorCode::SessionNotFound,
                                                ErrorScope::Stream,
                                                false,
                                                "session already exited",
                                            )))
                                        }
                                    }
                                    Err(e) => Err(writer_err(e)),
                                },
                                Err(e) => Err(e),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::Detach { session_id, session_epoch, attachment_id, reply } => {
                            if let Ok(sess) = get_session_mut(&mut sessions, session_id, session_epoch) {
                                sess.subscribers.remove(&attachment_id);
                                let _ = sess.writer.detach_attachment(attachment_id);
                                if sess.lifecycle==SessionLifecycle::Exited && sess.subscribers.is_empty(){sessions.remove(&session_id);}
                                // DETACH NEVER terminates the PTY!
                            }
                            let _ = reply.send(());
                        }
                        DaemonCmd::Terminate { req, reply } => {
                            let res = handle_terminate(&mut sessions, &exited_summaries, &mut op_ledger, req, t);
                            let _ = reply.send(res);
                        }
                        DaemonCmd::QueryOp { op_id, reply } => {
                            let res = match op_ledger.query(op_id, t) {
                                Some(outcome) => Ok(OpResult { op_id, outcome }),
                                None => Err(ManagerError::Wire(ErrorPayload::new(
                                    ErrorCode::UnknownOperation,
                                    ErrorScope::Request,
                                    false,
                                    "operation id not found in ledger",
                                ))),
                            };
                            let _ = reply.send(res);
                        }
                        DaemonCmd::PtyEvent { session_id, session_epoch, event, _slot } => {
                            if let Some(sess) = sessions.get_mut(&session_id) {
                                if sess.session_epoch != session_epoch {
                                    continue;
                                }
                                match event {
                                    PtyEvent::Output(bytes) => {
                                        if !bytes.is_empty() {
                                            sess.agent.feed(&bytes);
                                            sess.ring.push_data(&bytes, PREFERRED_DATA_CHUNK_LEN);
                                            #[cfg(feature = "remote-screen")]
                                            sess.screen.feed(&bytes);
                                            sess.notify_all(SubscriberNotice::EventsAvailable);
                                        }
                                    }
                                    PtyEvent::Exited { exit_code, signal } => {
                                        sess.lifecycle = SessionLifecycle::Exited;
                                        sess.pty = None;
                                        let summary = ExitSummary {
                                            final_cursor: sess.ring.current(),
                                            exit_code,
                                            signal,
                                        };
                                        sess.exit_summary = Some(summary.clone());
                                        if let Some(rev) = sess.writer.on_session_exit() {
                                            sess.notify_one(
                                                rev.attachment_id,
                                                SubscriberNotice::Revoked(rev),
                                            );
                                        }
                                        sess.notify_all(SubscriberNotice::Exited(summary));

                                        // Archive into bounded exited summaries if no live subscribers remain,
                                        // or keep entry accessible for post-exit attach/list.
                                        let entry = sess.to_entry();
                                        if exited_summaries.len() >= MAX_EXITED_SUMMARIES {
                                            exited_summaries.pop_front();
                                        }
                                        exited_summaries.push_back(entry);
                                        if sess.subscribers.is_empty(){sessions.remove(&session_id);}
                                    }
                                }
                            }
                        }
                        DaemonCmd::LiveSessionCount { reply } => {
                            let live = sessions
                                .values()
                                .filter(|s| s.lifecycle == SessionLifecycle::Running)
                                .count();
                            let _ = reply.send(live);
                        }
                        DaemonCmd::Shutdown { reply } => {
                            for sess in sessions.values() {
                                if let Some(pty) = &sess.pty {
                                    pty.terminate(TerminationPolicy::ForceKill);
                                }
                            }
                            sessions.clear();
                            let _ = reply.send(());
                            break;
                        }
                    }
                }
            }
        }
    });

    handle
}

fn get_session_mut(
    sessions: &mut HashMap<Id128, ManagedSession>,
    session_id: Id128,
    session_epoch: Id128,
) -> Result<&mut ManagedSession, ManagerError> {
    let Some(sess) = sessions.get_mut(&session_id) else {
        return Err(ManagerError::Wire(ErrorPayload::new(
            ErrorCode::SessionNotFound,
            ErrorScope::Stream,
            false,
            "session_id not found",
        )));
    };
    if sess.session_epoch != session_epoch {
        return Err(ManagerError::Wire(ErrorPayload::new(
            ErrorCode::EpochMismatch,
            ErrorScope::Stream,
            false,
            "session_epoch mismatch",
        )));
    }
    Ok(sess)
}

fn writer_err(e: WriterError) -> ManagerError {
    ManagerError::Wire(ErrorPayload::new(
        e.wire_code(),
        ErrorScope::Request,
        false,
        format!("{e:?}"),
    ))
}

fn handle_create(
    config: &DaemonConfig,
    cmd_tx: &mpsc::UnboundedSender<DaemonCmd>,
    sessions: &mut HashMap<Id128, ManagedSession>,
    op_ledger: &mut OpLedger,
    req: Create,
    now_ms: u64,
) -> Result<Created, ManagerError> {
    let canonical = serde_json::to_vec(&(&req.name, req.cols, req.rows, &req.terminal_profile))
        .unwrap_or_default();
    let param_hash = OpLedger::hash_params("create", &canonical);

    match op_ledger.begin(req.op_id, param_hash, now_ms) {
        OpBegin::Duplicate(OpOutcome::Created(created)) => return Ok(created),
        OpBegin::Duplicate(_) => {
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::OperationConflict,
                ErrorScope::Request,
                false,
                "operation already in progress",
            )));
        }
        OpBegin::Conflict => {
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::OperationConflict,
                ErrorScope::Request,
                false,
                "op_id reused with different parameters",
            )));
        }
        OpBegin::ResourceLimit => {
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::ResourceLimit,
                ErrorScope::Request,
                false,
                "idempotency ledger capacity exceeded",
            )));
        }
        OpBegin::Proceed => {}
    }

    let live_count = sessions
        .values()
        .filter(|s| s.lifecycle == SessionLifecycle::Running)
        .count();
    if live_count >= MAX_LIVE_SESSIONS {
        op_ledger.abort(req.op_id);
        return Err(ManagerError::Wire(ErrorPayload::new(
            ErrorCode::ResourceLimit,
            ErrorScope::Request,
            false,
            format!("max live sessions ({MAX_LIVE_SESSIONS}) reached"),
        )));
    }

    let session_id = Id128::random();
    let session_epoch = Id128::random();
    let geometry = Geometry::new(req.cols, req.rows);

    // The interrupt receipt only covers bytes already consumed by the actor.
    // Bound both queues plus one read and one event waiting for a permit to
    // one initial credit window. At 1 Mbps, 256 KiB alone would take >2 s.
    const OUTPUT_SLOTS: usize = 7;
    const _: () = assert!(
        (2 * OUTPUT_SLOTS + 2) * crate::pty::PTY_READ_BYTES
            <= remote_protocol::DEFAULT_SINGLE_STREAM_CREDIT_INITIAL
    );
    let (pty_tx, mut pty_rx) = mpsc::channel::<PtyEvent>(OUTPUT_SLOTS);
    let pty = match PtyHandle::spawn(
        geometry,
        &req.terminal_profile,
        config.shell_override.clone(),
        pty_tx,
    ) {
        Ok(p) => p,
        Err(e) => {
            op_ledger.abort(req.op_id);
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::InternalError,
                ErrorScope::Request,
                false,
                format!("pty spawn failed: {e}"),
            )));
        }
    };

    // Bridge PTY reader thread events back into the serialized manager actor.
    let fwd_tx = cmd_tx.clone();
    tokio::spawn(async move {
        let slots = std::sync::Arc::new(tokio::sync::Semaphore::new(OUTPUT_SLOTS));
        while let Some(ev) = pty_rx.recv().await {
            let Ok(slot) = slots.clone().acquire_owned().await else {
                break;
            };
            if fwd_tx
                .send(DaemonCmd::PtyEvent {
                    session_id,
                    session_epoch,
                    event: ev,
                    _slot: slot,
                })
                .is_err()
            {
                break;
            }
        }
    });

    let ring = EventRing::with_capacity(
        geometry,
        config.session_ring_bytes,
        EventRing::DEFAULT_MAX_EVENTS,
    );
    let writer = WriterLeaseManager::new(config.writer_ttl_ms);

    sessions.insert(
        session_id,
        ManagedSession {
            agent: Default::default(),
            session_id,
            session_epoch,
            name: req.name,
            lifecycle: SessionLifecycle::Running,
            ring,
            #[cfg(feature = "remote-screen")]
            screen: RemoteScreen::new(geometry, 200),
            writer,
            pty: Some(pty),
            exit_summary: None,
            subscribers: HashMap::new(),
        },
    );

    let created = Created {
        session_id,
        session_epoch,
        initial_cursor: Cursor::ZERO,
        geometry,
    };
    op_ledger.complete(req.op_id, OpOutcome::Created(created.clone()));
    Ok(created)
}

fn handle_attach(
    sessions: &mut HashMap<Id128, ManagedSession>,
    req: Attach,
) -> Result<AttachSuccess, ManagerError> {
    let sess = get_session_mut(sessions, req.session_id, req.session_epoch)?;
    let attachment_id = Id128::random();
    let plan = sess.ring.plan_attach(req.resume_cursor);
    let (notice_tx, notice_rx) = mpsc::unbounded_channel();
    sess.subscribers.insert(attachment_id, notice_tx);

    let mut recovery_options = vec!["replay".to_string()];
    #[cfg(feature = "remote-screen")]
    {
        // Keep snapshot synthesis reachable and report remote_screen_v1 option accurately.
        if !sess.screen.export_resync_vt().is_empty() {
            recovery_options.push("remote_screen_v1".to_string());
        }
    }
    if matches!(plan, AttachPlan::Gap { .. }) {
        recovery_options.push("gap".to_string());
    }

    let attached = Attached {
        attachment_id,
        session_id: sess.session_id,
        session_epoch: sess.session_epoch,
        retained_from: sess.ring.retained_from(),
        current: sess.ring.current(),
        geometry: sess.ring.current_geometry(),
        recovery_options,
    };

    Ok(AttachSuccess {
        attached,
        plan,
        exit_summary: sess.exit_summary.clone(),
        notice_rx,
    })
}

fn handle_terminate(
    sessions: &mut HashMap<Id128, ManagedSession>,
    exited_summaries: &VecDeque<SessionEntry>,
    op_ledger: &mut OpLedger,
    req: Terminate,
    now_ms: u64,
) -> Result<TerminateResult, ManagerError> {
    let canonical =
        serde_json::to_vec(&(&req.session_id, &req.session_epoch, &req.termination_policy))
            .unwrap_or_default();
    let param_hash = OpLedger::hash_params("terminate", &canonical);

    match op_ledger.begin(req.op_id, param_hash, now_ms) {
        OpBegin::Duplicate(OpOutcome::Terminated(tr)) => return Ok(tr),
        OpBegin::Duplicate(_) => {
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::OperationConflict,
                ErrorScope::Request,
                false,
                "terminate operation already in progress",
            )));
        }
        OpBegin::Conflict => {
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::OperationConflict,
                ErrorScope::Request,
                false,
                "op_id reused with different terminate parameters",
            )));
        }
        OpBegin::ResourceLimit => {
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::ResourceLimit,
                ErrorScope::Request,
                false,
                "idempotency ledger capacity exceeded",
            )));
        }
        OpBegin::Proceed => {}
    }

    let outcome = if let Some(sess) = sessions.get(&req.session_id) {
        if sess.session_epoch != req.session_epoch {
            op_ledger.abort(req.op_id);
            return Err(ManagerError::Wire(ErrorPayload::new(
                ErrorCode::EpochMismatch,
                ErrorScope::Request,
                false,
                "terminate rejected: session_epoch mismatch",
            )));
        }
        if sess.lifecycle == SessionLifecycle::Exited {
            TerminateOutcome::Exited
        } else {
            if let Some(pty) = &sess.pty {
                pty.terminate(req.termination_policy);
            }
            TerminateOutcome::Accepted
        }
    } else if exited_summaries
        .iter()
        .any(|e| e.session_id == req.session_id && e.session_epoch == req.session_epoch)
    {
        TerminateOutcome::Exited
    } else {
        TerminateOutcome::Unknown
    };

    let result = TerminateResult {
        session_id: req.session_id,
        session_epoch: req.session_epoch,
        outcome,
    };
    op_ledger.complete(req.op_id, OpOutcome::Terminated(result.clone()));
    Ok(result)
}
