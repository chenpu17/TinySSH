use std::collections::{HashMap, HashSet};

use remote_protocol::flow::{CreditTracker, DrrScheduler};
use remote_protocol::frame::{DataPayload, FrameDecoder, RawFrame, SnapshotChunkPayload};
use remote_protocol::id::{CanonicalU64, Cursor, Geometry, Id128};
use remote_protocol::messages::*;
use remote_protocol::preface::{negotiate_major, ClientPreface, ServerPreface, PREFACE_LEN};
use remote_protocol::state::{AttachPlan, RingEvent};
use remote_protocol::{
    MAX_INFLIGHT_REQUESTS, MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR, PREFERRED_DATA_CHUNK_LEN,
    PROTOCOL_MAJOR,
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::manager::{DaemonHandle, PullEventResult, SubscriberNotice};

// 从 attach 成功起持有，直到正常 detach 完成。取消、编码错误、展开时也归还租约。
struct Attachment(Option<DaemonHandle>, Id128, Id128, Id128);
impl Drop for Attachment {
    fn drop(&mut self) {
        if let Some(d) = self.0.take() {
            d.detach_on_drop(self.1, self.2, self.3);
        }
    }
}

struct StreamState {
    cleanup: Attachment,
    attachment_id: Id128,
    session_id: Id128,
    session_epoch: Id128,
    read_cursor: Cursor,
    cutover: Cursor,
    replay_begin_sent: bool,
    replay_end_sent: bool,
    gapped: bool,
    exit_summary: Option<ExitSummary>,
    exit_sent: bool,
    last_ack_cursor: Cursor,
    /// Pending frame already pulled from `EventRing` waiting for `STREAM_CREDIT`.
    pending_event_frame: Option<(RawFrame, Cursor)>,
}

fn interrupt_needs_snapshot(
    interrupt: bool,
    negotiated: bool,
    status: InputStatus,
    backlog: u64,
    available: u64,
) -> bool {
    // 256 KiB 是协议上限，1 Mbps 下仅传这些字节就需两秒以上。
    // 可直接发送的输出继续交付。信用暂时耗尽时至少保留初始窗口，
    // 避免每次中断少量输出都丢失滚动历史。
    let budget = available.max(remote_protocol::DEFAULT_SINGLE_STREAM_CREDIT_INITIAL as u64);
    interrupt && negotiated && status == InputStatus::Written && backlog > budget
}

#[test]
fn snapshot_only_after_a_confirmed_interrupt_over_the_window() {
    let limit = remote_protocol::DEFAULT_SINGLE_STREAM_CREDIT_INITIAL as u64;
    let written = InputStatus::Written;
    assert!(interrupt_needs_snapshot(true, true, written, limit + 1, 0));
    assert!(!interrupt_needs_snapshot(true, true, written, limit, 0));
    assert!(!interrupt_needs_snapshot(
        true,
        true,
        written,
        limit * 2,
        limit * 2
    ));
    assert!(interrupt_needs_snapshot(
        true,
        true,
        written,
        limit * 2 + 1,
        limit * 2
    ));
    assert!(!interrupt_needs_snapshot(
        false,
        true,
        written,
        limit + 1,
        0
    ));
    assert!(!interrupt_needs_snapshot(
        true,
        false,
        written,
        limit + 1,
        0
    ));
    for status in [
        InputStatus::Partial,
        InputStatus::Unknown,
        InputStatus::Rejected,
    ] {
        assert!(!interrupt_needs_snapshot(true, true, status, limit + 1, 0));
    }
}

enum InternalEvent {
    Subscriber {
        stream_id: u32,
        notice: SubscriberNotice,
    },
}

/// Serve a single multiplexed persistent-session bridge connection over an arbitrary
/// `AsyncRead + AsyncWrite` byte stream (e.g. Unix domain socket or in-process duplex pipe).
///
/// Enforces:
/// - `TSSESS02` 32-byte `ClientPreface` -> `ServerPreface` nonce echo & major negotiation.
/// - Mandatory `HELLO`/`HELLO_OK` with `REQUIRED_CAPS` before any session request.
/// - Non-reusable monotonically increasing `stream_id`.
/// - Per-stream `STREAM_CREDIT` + bridge-wide 4 MiB cap + `credit=0` legitimate silence.
/// - DRR multi-stream scheduling + bounded control priority.
/// - Clean `DETACH` of all attached streams on EOF/error (never terminating any PTY).
pub async fn serve_bridge_connection<R, W>(
    mut reader: R,
    mut writer: W,
    daemon: DaemonHandle,
) -> std::io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    // 1. Read exact 32-byte ClientPreface
    let mut preface_buf = [0u8; PREFACE_LEN];
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
    tokio::time::timeout_at(deadline, reader.read_exact(&mut preface_buf))
        .await
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))??;
    let client_preface = match ClientPreface::decode(&preface_buf) {
        Ok(p) => p,
        Err(_) => return Ok(()),
    };
    let negotiated_major = match negotiate_major(
        client_preface.min_major,
        client_preface.max_major,
        MIN_SUPPORTED_MAJOR,
        MAX_SUPPORTED_MAJOR,
    ) {
        Ok(m) => m,
        Err(_) => return Ok(()),
    };

    // 2. Write 32-byte ServerPreface echoing handshake_nonce
    let server_preface = ServerPreface {
        nonce: client_preface.nonce,
        min_major: MIN_SUPPORTED_MAJOR,
        max_major: MAX_SUPPORTED_MAJOR,
    };
    let server_bytes = server_preface
        .encode()
        .expect("server preface constants are valid");
    tokio::time::timeout_at(deadline, async {
        writer.write_all(&server_bytes).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))??;

    let bridge_id = Id128::random();
    let limits = NegotiatedLimits {
        session_ring_bytes: daemon.config().session_ring_bytes as u32,
        writer_lease_ttl_ms: daemon.config().writer_ttl_ms,
        ..NegotiatedLimits::default()
    };

    let mut decoder = FrameDecoder::new();
    let mut scheduler = DrrScheduler::default();
    let mut credit = CreditTracker::default();
    let mut streams: HashMap<u32, StreamState> = HashMap::new();
    let mut highest_stream_id: u32 = 0;
    let mut hello_completed = false;
    let mut foreground_agent = false;
    let mut agent_status = false;
    let mut remote_screen_negotiated = false;
    let mut inflight_reqs: HashSet<u64> = HashSet::new();

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<InternalEvent>();
    let mut read_buf = vec![0u8; 32 * 1024];
    let mut output = WireOutput::new(writer);
    let mut pump_needed = true;
    let mut fatal_close = false;
    let mut result = Ok(());

    // 控制帧无法入队时终止该桥，统一清理所有已接入流，避免带着丢帧继续处理输入。
    'connection: while !fatal_close {
        // 保留单帧偏移。客户端暂停读时仍可消费输入、续租、信用以及 EOF。
        if output.idle() {
            if pump_needed {
                if let Err(err) =
                    pump_streams(&daemon, &mut streams, &mut credit, &mut scheduler).await
                {
                    result = Err(std::io::Error::other(err));
                    break;
                }
                pump_needed = false;
            }
            if let Some(frame) = scheduler.pop_next() {
                if let Err(e) = output.begin(frame) {
                    result = Err(e);
                    break;
                }
            }
        }
        tokio::select! {
            _ = tokio::time::sleep_until(deadline), if !hello_completed => {
                result = Err(std::io::ErrorKind::TimedOut.into());
                break;
            }
            write = output.advance(), if !output.idle() => {
                if let Err(e) = write {
                    result = Err(e);
                    break;
                }
                // 每轮每流最多拉 16 帧。队列排空才继续拉，避免回放依赖新通知或提前耗尽信用。
                if output.idle() && scheduler.is_empty() {
                    pump_needed = true;
                }
            }
            read_res = reader.read(&mut read_buf) => {
                pump_needed = true;
                let n = match read_res {
                    Ok(0) => break, // Clean EOF from SSH/bridge -> detach all streams, never kill PTYs.
                    Ok(n) => n,
                    Err(_) => break,
                };
                if let Err(err) = decoder.push(&read_buf[..n]) {
                    send_error_now(
                        &mut output,
                        0,
                        0,
                        ErrorPayload::new(err.wire_code(), ErrorScope::Connection, false, err.to_string()),
                    ).await;
                    break;
                }

                while let Some(raw) = decoder.next_frame() {
                    // 背压期间连续快照等非信用帧也必须有硬上限。
                    if scheduler.pending_stream_bytes() > remote_protocol::MAX_BRIDGE_OUTSTANDING_CREDIT
                        + remote_protocol::MAX_SNAPSHOT_BYTES * 2 {
                        result = Err(std::io::Error::other("bridge output queue full"));
                        break 'connection;
                    }
                    let stream_id = raw.header.stream_id;
                    let req_id = raw.header.request_id;
                    let msg = match Message::from_raw_frame(&raw) {
                        Ok(m) => m,
                        Err(err) => {
                            let scope = err.scope();
                            send_error_now(
                                &mut output,
                                stream_id,
                                req_id,
                                ErrorPayload::new(err.wire_code(), scope, false, err.to_string()),
                            ).await;
                            if scope == ErrorScope::Connection {
                                fatal_close = true;
                                break;
                            }
                            continue;
                        }
                    };

                    if req_id != 0 {
                        if inflight_reqs.len() >= MAX_INFLIGHT_REQUESTS {
                            if let Err(err) = push_err(
                                &mut scheduler,
                                stream_id,
                                req_id,
                                ErrorPayload::new(
                                    ErrorCode::ResourceLimit,
                                    ErrorScope::Request,
                                    true,
                                    "max inflight requests exceeded",
                                ),
                            ) {
                                result = Err(std::io::Error::other(err));
                                break 'connection;
                            }
                            continue;
                        }
                        if !inflight_reqs.insert(req_id) {
                            send_error_now(
                                &mut output,
                                0,
                                req_id,
                                ErrorPayload::new(
                                    ErrorCode::MalformedFrame,
                                    ErrorScope::Connection,
                                    false,
                                    "duplicate inflight request_id",
                                ),
                            ).await;
                            fatal_close = true;
                            break;
                        }
                    }

                    // Enforce HELLO first
                    if !hello_completed {
                        match msg {
                            Message::Hello(h) => {
                                if h.major != negotiated_major {
                                    send_error_now(
                                        &mut output,
                                        0,
                                        req_id,
                                        ErrorPayload::new(
                                            ErrorCode::UnsupportedVersion,
                                            ErrorScope::Connection,
                                            false,
                                            format!("expected negotiated major {negotiated_major}"),
                                        ),
                                    ).await;
                                    fatal_close = true;
                                    break;
                                }
                                let mut server_caps: Vec<String> =
                                    REQUIRED_CAPS.iter().map(|s| s.to_string()).collect();
                                server_caps.push(CAP_DAEMON_VERSION_V1.to_string());
                                #[cfg(target_os = "linux")]
                                server_caps.extend([CAP_FOREGROUND_AGENT_V1.to_string(), CAP_AGENT_STATUS_V1.to_string(), CAP_CODEX_MODEL_HOOK_V1.to_string()]);
                                #[cfg(feature = "remote-screen")]
                                server_caps.push(CAP_REMOTE_SCREEN_V1.to_string());
                                match negotiate_capabilities(&h.caps, &server_caps) {
                                    Ok(caps) => {
                                        hello_completed = true;
                                        foreground_agent = caps.iter().any(|c| c == CAP_FOREGROUND_AGENT_V1);
                                        agent_status = foreground_agent && caps.iter().any(|c| c == CAP_AGENT_STATUS_V1);
                                        remote_screen_negotiated =
                                            caps.iter().any(|c| c == CAP_REMOTE_SCREEN_V1);
                                        let ok = match Message::HelloOk(HelloOk {
                                            daemon_version: caps.iter().any(|c| c == CAP_DAEMON_VERSION_V1)
                                                .then(|| env!("CARGO_PKG_VERSION").to_owned()),
                                            major: PROTOCOL_MAJOR,
                                            caps,
                                            bridge_id,
                                            daemon_instance: daemon.daemon_instance(),
                                            limits: limits.clone(),
                                        })
                                        .to_raw_frame(0, req_id) {
                                    Ok(frame)=>frame,
                                    Err(err)=>{result=Err(std::io::Error::other(err));break 'connection;}
                                };
                                        if let Err(err) = scheduler.push_control(ok) {
                                            result = Err(std::io::Error::other(err));
                                            break 'connection;
                                        }
                                    }
                                    Err(err) => {
                                        send_error_now(
                                            &mut output,
                                            0,
                                            req_id,
                                            ErrorPayload::new(
                                                ErrorCode::MissingCapability,
                                                ErrorScope::Connection,
                                                false,
                                                err.to_string(),
                                            ),
                                        ).await;
                                        fatal_close = true;
                                        break;
                                    }
                                }
                            }
                            _ => {
                                send_error_now(
                                    &mut output,
                                    0,
                                    req_id,
                                    ErrorPayload::new(
                                        ErrorCode::MalformedFrame,
                                        ErrorScope::Connection,
                                        false,
                                        "HELLO must be the first frame after preface",
                                    ),
                                ).await;
                                fatal_close = true;
                                break;
                            }
                        }
                        if req_id != 0 {
                            inflight_reqs.remove(&req_id);
                        }
                        continue;
                    }

                    if let Err(err) = handle_message(
                        &daemon,
                        &ev_tx,
                        &mut streams,
                        &mut highest_stream_id,
                        &mut credit,
                        &mut scheduler,
                        foreground_agent, agent_status,
                        remote_screen_negotiated,
                        stream_id,
                        req_id,
                        msg,
                    )
                    .await {
                        result = Err(std::io::Error::other(err));
                        break 'connection;
                    }

                    if req_id != 0 {
                        inflight_reqs.remove(&req_id);
                    }
                }
            }
            maybe_ev = ev_rx.recv() => {
                pump_needed = true;
                if let Some(InternalEvent::Subscriber { stream_id, notice }) = maybe_ev {
                    if let Some(st) = streams.get_mut(&stream_id) {
                        match notice {
                            SubscriberNotice::EventsAvailable => {
                                // Handled by pump_streams at top of loop.
                            }
                            SubscriberNotice::Revoked(rev) => {
                                if rev.attachment_id == st.attachment_id {
                                    let f = match Message::Revoked(Revoked {
                                        attachment_id: rev.attachment_id,
                                        control_epoch: CanonicalU64(rev.control_epoch),
                                        reason: rev.reason,
                                    })
                                    .to_raw_frame(stream_id, 0) {
                                    Ok(frame)=>frame,
                                    Err(err)=>{result=Err(std::io::Error::other(err));break 'connection;}
                                };
                                    if let Err(err) = scheduler.push_control(f) {
                                        result = Err(std::io::Error::other(err));
                                        break 'connection;
                                    }
                                }
                            }
                            SubscriberNotice::Exited(summary) => {
                                st.exit_summary = Some(summary);
                            }
                        }
                    }
                }
            }
        }
    }

    // Bridge disconnected: detach every stream and release leases, NEVER terminate PTYs!
    for (_, mut st) in streams.drain() {
        daemon
            .detach(st.session_id, st.session_epoch, st.attachment_id)
            .await;
        st.cleanup.0 = None;
    }
    result
}

#[allow(clippy::too_many_arguments)]
async fn handle_message(
    daemon: &DaemonHandle,
    ev_tx: &mpsc::UnboundedSender<InternalEvent>,
    streams: &mut HashMap<u32, StreamState>,
    highest_stream_id: &mut u32,
    credit: &mut CreditTracker,
    scheduler: &mut DrrScheduler,
    foreground_agent: bool,
    agent_status: bool,
    remote_screen_negotiated: bool,
    stream_id: u32,
    req_id: u64,
    msg: Message,
) -> Result<(), remote_protocol::ProtocolError> {
    let launch = matches!(msg, Message::AgentInput(_));
    if launch && !agent_status {
        push_err(
            scheduler,
            stream_id,
            req_id,
            ErrorPayload::new(
                ErrorCode::MissingCapability,
                ErrorScope::Request,
                false,
                "agent_status_v1 required",
            ),
        )?;
        return Ok(());
    }
    match msg {
        Message::Ping(p) => {
            let f = Message::Pong(Pong { nonce: p.nonce }).to_raw_frame(0, req_id)?;
            scheduler.push_control(f)?;
        }
        Message::List(_) => {
            let sessions = daemon
                .list_with_agents(foreground_agent, agent_status)
                .await;
            let f = Message::Sessions(sessions).to_raw_frame(0, req_id)?;
            scheduler.push_control(f)?;
        }
        Message::Create(req) => match daemon.create(req).await {
            Ok(created) => {
                let f = Message::Created(created).to_raw_frame(0, req_id)?;
                scheduler.push_control(f)?;
            }
            Err(e) => {
                push_err(scheduler, 0, req_id, e.into_payload())?;
            }
        },
        Message::Terminate(req) => match daemon.terminate(req).await {
            Ok(res) => {
                let f = Message::TerminateResult(res).to_raw_frame(0, req_id)?;
                scheduler.push_control(f)?;
            }
            Err(e) => {
                push_err(scheduler, 0, req_id, e.into_payload())?;
            }
        },
        Message::QueryOp(q) => match daemon.query_op(q.op_id).await {
            Ok(res) => {
                let f = Message::OpResult(res).to_raw_frame(0, req_id)?;
                scheduler.push_control(f)?;
            }
            Err(e) => {
                push_err(scheduler, 0, req_id, e.into_payload())?;
            }
        },
        Message::Attach(req) => {
            if stream_id <= *highest_stream_id || streams.contains_key(&stream_id) {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::MalformedFrame,
                        ErrorScope::Stream,
                        false,
                        "stream_id must increase monotonically and never be reused",
                    ),
                )?;
                return Ok(());
            }
            match daemon.attach(req).await {
                Ok(success) => {
                    *highest_stream_id = stream_id;
                    let attachment_id = success.attached.attachment_id;
                    let session_id = success.attached.session_id;
                    let session_epoch = success.attached.session_epoch;
                    let cleanup = Attachment(
                        Some(daemon.clone()),
                        session_id,
                        session_epoch,
                        attachment_id,
                    );
                    let attached_frame =
                        Message::Attached(success.attached).to_raw_frame(stream_id, req_id)?;
                    // 建流、回放边界与数据共用 FIFO，避免控制队列达到突发上限后回放结束先发。
                    scheduler.push_stream(stream_id, attached_frame);

                    let (read_cursor, cutover, gapped, gap_payload, replay_begin_msg) =
                        match success.plan {
                            AttachPlan::Replay {
                                from,
                                cutover,
                                geometry_at_from,
                            } => (
                                from,
                                cutover,
                                false,
                                None,
                                Some(ReplayBegin {
                                    attachment_id,
                                    from,
                                    cutover,
                                    geometry_at_from,
                                }),
                            ),
                            AttachPlan::Gap {
                                requested,
                                retained_from,
                                current,
                                reason,
                            } => (
                                current,
                                current,
                                true,
                                Some(ReplayGap {
                                    attachment_id,
                                    requested,
                                    retained_from,
                                    current,
                                    reason,
                                }),
                                None,
                            ),
                        };

                    credit.register_stream(stream_id);

                    // Emit REPLAY_BEGIN (or REPLAY_GAP) immediately after ATTACHED.
                    let replay_begin_sent = if let Some(rb) = replay_begin_msg {
                        let f = Message::ReplayBegin(rb).to_raw_frame(stream_id, 0)?;
                        scheduler.push_stream(stream_id, f);
                        true
                    } else {
                        false
                    };

                    if let Some(gap) = gap_payload {
                        let f = Message::ReplayGap(gap).to_raw_frame(stream_id, 0)?;
                        scheduler.push_stream(stream_id, f);
                    }

                    // Forward subscriber notifications into this bridge's select loop.
                    let mut rx = success.notice_rx;
                    let tx = ev_tx.clone();
                    tokio::spawn(async move {
                        while let Some(notice) = rx.recv().await {
                            if tx
                                .send(InternalEvent::Subscriber { stream_id, notice })
                                .is_err()
                            {
                                break;
                            }
                        }
                    });

                    streams.insert(
                        stream_id,
                        StreamState {
                            cleanup,
                            attachment_id,
                            session_id,
                            session_epoch,
                            read_cursor,
                            cutover,
                            replay_begin_sent,
                            replay_end_sent: gapped,
                            gapped,
                            exit_summary: success.exit_summary,
                            exit_sent: false,
                            last_ack_cursor: read_cursor,
                            pending_event_frame: None,
                        },
                    );
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::StreamCredit(sc) => {
            let Some(st) = streams.get(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found for STREAM_CREDIT",
                    ),
                )?;
                return Ok(());
            };
            if st.attachment_id != sc.attachment_id {
                push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Stream,
                        false,
                        "attachment_id mismatch on STREAM_CREDIT",
                    ),
                )?;
                return Ok(());
            }
            if let Err(err) = credit.apply_credit(stream_id, sc.credit_total.value()) {
                push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::CreditViolation,
                        ErrorScope::Stream,
                        false,
                        err.to_string(),
                    ),
                )?;
                // Isolate violating stream
                if let Some(mut removed) = streams.remove(&stream_id) {
                    credit.remove_stream(stream_id);
                    scheduler.drop_stream(stream_id);
                    daemon
                        .detach(
                            removed.session_id,
                            removed.session_epoch,
                            removed.attachment_id,
                        )
                        .await;
                    removed.cleanup.0 = None;
                }
            }
        }
        Message::OutputAck(ack) => {
            let Some(st) = streams.get_mut(&stream_id) else {
                return Ok(());
            };
            if st.attachment_id != ack.attachment_id {
                return Ok(());
            }
            // Validate monotonic ACK not exceeding sent read_cursor
            if ack.applied_cursor.event() >= st.last_ack_cursor.event()
                && ack.applied_cursor.byte() >= st.last_ack_cursor.byte()
                && ack.applied_cursor.event() <= st.read_cursor.event()
                && ack.applied_cursor.byte() <= st.read_cursor.byte()
            {
                st.last_ack_cursor = ack.applied_cursor;
            } else {
                push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::MalformedFrame,
                        ErrorScope::Stream,
                        false,
                        "non-monotonic or future OUTPUT_ACK",
                    ),
                )?;
            }
        }
        Message::AcquireWriter(req) => {
            let Some(st) = streams.get(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                )?;
                return Ok(());
            };
            if st.attachment_id != req.attachment_id {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Request,
                        false,
                        "attachment_id mismatch",
                    ),
                )?;
                return Ok(());
            }
            if st.gapped {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StateBaselineRequired,
                        ErrorScope::Request,
                        false,
                        "cannot acquire writer on gapped stream",
                    ),
                )?;
                return Ok(());
            }
            match daemon
                .acquire_writer(
                    st.session_id,
                    st.session_epoch,
                    st.attachment_id,
                    req.prev_control_epoch.map(|c| c.value()),
                    req.takeover_token,
                )
                .await
            {
                Ok(grant) => {
                    let f = Message::Lease(Lease {
                        attachment_id: grant.attachment_id,
                        control_epoch: CanonicalU64(grant.control_epoch),
                        ttl_ms: grant.ttl_ms,
                        takeover_token: grant.takeover_token,
                    })
                    .to_raw_frame(stream_id, req_id)?;
                    scheduler.push_control(f)?;
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::RenewWriter(req) => {
            let Some(st) = streams.get(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                )?;
                return Ok(());
            };
            match daemon
                .renew_writer(
                    st.session_id,
                    st.session_epoch,
                    req.attachment_id,
                    req.control_epoch.value(),
                )
                .await
            {
                Ok(r) => {
                    let f = Message::Renewed(r).to_raw_frame(stream_id, req_id)?;
                    scheduler.push_control(f)?;
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::ReleaseWriter(req) => {
            let Some(st) = streams.get(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                )?;
                return Ok(());
            };
            match daemon
                .release_writer(
                    st.session_id,
                    st.session_epoch,
                    req.attachment_id,
                    req.control_epoch.value(),
                )
                .await
            {
                Ok(r) => {
                    let f = Message::Revoked(r).to_raw_frame(stream_id, req_id)?;
                    scheduler.push_control(f)?;
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::Input(inp) | Message::AgentInput(inp) => {
            let Some(st) = streams.get_mut(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                )?;
                return Ok(());
            };
            // Always reject blind text input on a gapped stream (WIRE-SPEC §7),
            // EXCEPT pure interactive interrupt control bytes (Ctrl-C 0x03 / Ctrl-\ 0x1c)
            // so a runaway output flood that overflows the ring can never lock out Ctrl-C!
            let is_interrupt_ctrl = matches!(inp.data.as_slice(), [0x03] | [0x1c]);
            if st.gapped && !is_interrupt_ctrl {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StateBaselineRequired,
                        ErrorScope::Request,
                        false,
                        "input rejected on gapped stream",
                    ),
                )?;
                return Ok(());
            }
            match daemon
                .submit_input_with_cursor(
                    st.session_id,
                    st.session_epoch,
                    inp.attachment_id,
                    inp.control_epoch,
                    inp.input_id,
                    inp.data,
                    launch,
                )
                .await
            {
                Ok(receipt) => {
                    if !st.gapped
                        && st.replay_end_sent
                        && !st.exit_sent
                        && interrupt_needs_snapshot(
                            is_interrupt_ctrl,
                            remote_screen_negotiated,
                            receipt.result.status,
                            receipt.current.byte().saturating_sub(st.read_cursor.byte()),
                            credit.available(stream_id),
                        )
                    {
                        // 写入已经确认。明确报告本流跳过的积压，其他订阅者仍可读完整的 ring。
                        st.gapped = true;
                        st.pending_event_frame = None;
                        let gap = ReplayGap {
                            attachment_id: st.attachment_id,
                            requested: Some(st.read_cursor),
                            retained_from: receipt.retained_from,
                            current: receipt.current,
                            reason: GapReason::SlowConsumerOverflow,
                        };
                        scheduler.push_stream(
                            stream_id,
                            Message::ReplayGap(gap).to_raw_frame(stream_id, 0)?,
                        );
                    }
                    let f = Message::InputResult(receipt.result).to_raw_frame(stream_id, req_id)?;
                    scheduler.push_control(f)?;
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::Resize(req) => {
            let Some(st) = streams.get(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                )?;
                return Ok(());
            };
            match daemon
                .resize(
                    st.session_id,
                    st.session_epoch,
                    req.attachment_id,
                    req.control_epoch.value(),
                    Geometry::new(req.cols, req.rows),
                )
                .await
            {
                Ok(res) => {
                    let f = Message::Resized(res).to_raw_frame(stream_id, req_id)?;
                    scheduler.push_control(f)?;
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::SnapshotRequest(req) => {
            if !remote_screen_negotiated {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::MissingCapability,
                        ErrorScope::Request,
                        false,
                        "remote_screen_v1 was not negotiated in HELLO",
                    ),
                )?;
                return Ok(());
            }
            let Some(st) = streams.get_mut(&stream_id) else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found for SNAPSHOT_REQUEST",
                    ),
                )?;
                return Ok(());
            };
            if st.attachment_id != req.attachment_id {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Request,
                        false,
                        "attachment_id mismatch on SNAPSHOT_REQUEST",
                    ),
                )?;
                return Ok(());
            }
            match daemon
                .export_snapshot(st.session_id, st.session_epoch)
                .await
            {
                Ok(snap) => {
                    let total_bytes = snap.vt_bytes.len() as u32;
                    for (idx, chunk) in snap.vt_bytes.chunks(PREFERRED_DATA_CHUNK_LEN).enumerate() {
                        let f = Message::SnapshotChunk(SnapshotChunkPayload {
                            attachment_id: st.attachment_id,
                            chunk_index: idx as u32,
                            total_bytes,
                            data: chunk.to_vec(),
                        })
                        .to_raw_frame(stream_id, 0)?;
                        scheduler.push_stream(stream_id, f);
                    }
                    let end = Message::SnapshotEnd(SnapshotEnd {
                        attachment_id: st.attachment_id,
                        cutover: snap.cutover,
                        geometry: snap.geometry,
                        total_bytes,
                        alt_screen: snap.alt_screen,
                    })
                    .to_raw_frame(stream_id, req_id)?;
                    scheduler.push_stream(stream_id, end);

                    // Atomically resync stream cursor to the exact snapshot cutover and clear gap!
                    st.read_cursor = snap.cutover;
                    st.cutover = snap.cutover;
                    st.last_ack_cursor = snap.cutover;
                    st.gapped = false;
                    st.replay_begin_sent = true;
                    st.replay_end_sent = true;
                    st.pending_event_frame = None;
                }
                Err(e) => {
                    push_err(scheduler, stream_id, req_id, e.into_payload())?;
                }
            }
        }
        Message::Detach(req) => {
            if streams
                .get(&stream_id)
                .is_some_and(|st| st.attachment_id != req.attachment_id)
            {
                return push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Stream,
                        false,
                        "attachment_id mismatch on DETACH",
                    ),
                );
            }
            if let Some(mut removed) = streams.remove(&stream_id) {
                credit.remove_stream(stream_id);
                scheduler.drop_stream(stream_id);
                daemon
                    .detach(
                        removed.session_id,
                        removed.session_epoch,
                        removed.attachment_id,
                    )
                    .await;
                removed.cleanup.0 = None;
                let f = Message::Detached(Detached {
                    attachment_id: removed.attachment_id,
                })
                .to_raw_frame(stream_id, req_id)?;
                scheduler.push_control(f)?;
            } else {
                push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found for DETACH",
                    ),
                )?;
            }
        }
        _ => {
            push_err(
                scheduler,
                stream_id,
                req_id,
                ErrorPayload::new(
                    ErrorCode::MalformedFrame,
                    ErrorScope::Request,
                    false,
                    "unexpected message direction on server",
                ),
            )?;
        }
    }
    Ok(())
}

/// Pull available events from each non-gapped stream's `EventRing` as credit allows,
/// maintaining exact `REPLAY_BEGIN -> DATA/RESIZE_EVENT -> REPLAY_END -> live -> EXIT` ordering.
async fn pump_streams(
    daemon: &DaemonHandle,
    streams: &mut HashMap<u32, StreamState>,
    credit: &mut CreditTracker,
    scheduler: &mut DrrScheduler,
) -> Result<(), remote_protocol::ProtocolError> {
    let mut sids: Vec<u32> = streams.keys().copied().collect();
    sids.sort_unstable();

    for sid in sids {
        let Some(st) = streams.get_mut(&sid) else {
            continue;
        };
        if st.gapped {
            continue;
        }

        // Bound work per pump cycle per stream so DRR stays responsive across streams.
        for _ in 0..16 {
            // Emit REPLAY_END as soon as read_cursor reaches cutover (ordering: queued on stream FIFO!).
            if st.replay_begin_sent && !st.replay_end_sent && st.read_cursor == st.cutover {
                let end = Message::ReplayEnd(ReplayEnd {
                    attachment_id: st.attachment_id,
                    cutover: st.cutover,
                })
                .to_raw_frame(sid, 0)?;
                scheduler.push_stream(sid, end);
                st.replay_end_sent = true;
            }

            // If we already pulled a frame waiting for credit, try to charge & schedule it first.
            if let Some((frame, next_cursor)) = st.pending_event_frame.take() {
                let cost = frame.encoded_len() as u64;
                if credit.can_send(sid, cost) {
                    credit.charge(sid, cost)?;
                    scheduler.push_stream(sid, frame);
                    st.read_cursor = next_cursor;
                    continue;
                } else {
                    // Still waiting for client STREAM_CREDIT (e.g. mobile credit=0 silence).
                    st.pending_event_frame = Some((frame, next_cursor));
                    break;
                }
            }

            // If zero credit available, do not pull yet (avoids prematurely stalling on ring check,
            // wait until client replenishes credit; if ring evicts before credit arrives, we'll report Gap then!).
            if credit.available(sid) == 0 {
                break;
            }

            match daemon
                .pull_event(st.session_id, st.session_epoch, st.read_cursor)
                .await
            {
                PullEventResult::Event(ev) => {
                    let next_cursor = ev.cursor_after();
                    let frame = match ev {
                        RingEvent::Data {
                            event_seq,
                            output_offset,
                            bytes,
                        } => Message::Data(DataPayload {
                            attachment_id: st.attachment_id,
                            event_seq,
                            output_offset,
                            data: bytes,
                        })
                        .to_raw_frame(sid, 0)?,
                        RingEvent::Resize {
                            event_seq,
                            output_offset,
                            geometry,
                        } => Message::ResizeEvent(ResizeEvent {
                            attachment_id: st.attachment_id,
                            event_seq: CanonicalU64(event_seq),
                            output_offset: CanonicalU64(output_offset),
                            cols: geometry.cols,
                            rows: geometry.rows,
                        })
                        .to_raw_frame(sid, 0)?,
                    };

                    let cost = frame.encoded_len() as u64;
                    if credit.can_send(sid, cost) {
                        credit.charge(sid, cost)?;
                        scheduler.push_stream(sid, frame);
                        st.read_cursor = next_cursor;
                    } else {
                        st.pending_event_frame = Some((frame, next_cursor));
                        break;
                    }
                }
                PullEventResult::CaughtUp { exit_summary } => {
                    if let Some(summary) = exit_summary {
                        st.exit_summary = Some(summary);
                    }
                    if st.replay_begin_sent && !st.replay_end_sent && st.read_cursor == st.cutover {
                        let end = Message::ReplayEnd(ReplayEnd {
                            attachment_id: st.attachment_id,
                            cutover: st.cutover,
                        })
                        .to_raw_frame(sid, 0)?;
                        scheduler.push_stream(sid, end);
                        st.replay_end_sent = true;
                    }
                    if !st.exit_sent {
                        if let Some(summary) = st.exit_summary.clone() {
                            if st.read_cursor == summary.final_cursor {
                                let exit_frame = Message::Exit(Exit {
                                    attachment_id: st.attachment_id,
                                    final_cursor: summary.final_cursor,
                                    exit_code: summary.exit_code,
                                    signal: summary.signal,
                                })
                                .to_raw_frame(sid, 0)?;
                                scheduler.push_stream(sid, exit_frame);
                                st.exit_sent = true;
                            }
                        }
                    }
                    break;
                }
                PullEventResult::Gap {
                    retained_from,
                    current,
                    reason,
                } => {
                    st.gapped = true;
                    let gap = ReplayGap {
                        attachment_id: st.attachment_id,
                        requested: Some(st.read_cursor),
                        retained_from,
                        current,
                        reason,
                    };
                    let f = Message::ReplayGap(gap).to_raw_frame(sid, 0)?;
                    // 已扣额度的 DATA 和快照结尾必须先交付，否则客户端无法归还额度。
                    scheduler.push_stream(sid, f);
                    break;
                }
                PullEventResult::SessionGone => {
                    st.gapped = true;
                    break;
                }
            }
        }
    }
    Ok(())
}

// write 是取消安全的。只在实际写入后推进偏移，不能在 select 中重试整帧。
struct WireOutput<W> {
    writer: W,
    bytes: Vec<u8>,
    offset: usize,
    deadline: tokio::time::Instant,
}

impl<W: AsyncWrite + Unpin> WireOutput<W> {
    fn new(writer: W) -> Self {
        Self {
            writer,
            bytes: Vec::new(),
            offset: 0,
            deadline: tokio::time::Instant::now(),
        }
    }

    fn idle(&self) -> bool {
        self.bytes.is_empty()
    }

    fn begin(&mut self, frame: RawFrame) -> std::io::Result<()> {
        debug_assert!(self.idle());
        self.bytes = frame.encode().map_err(std::io::Error::other)?;
        self.offset = 0;
        self.deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(15);
        Ok(())
    }

    async fn advance(&mut self) -> std::io::Result<()> {
        tokio::time::timeout_at(self.deadline, async {
            if self.offset < self.bytes.len() {
                let n = self.writer.write(&self.bytes[self.offset..]).await?;
                if n == 0 {
                    return Err(std::io::ErrorKind::WriteZero.into());
                }
                self.offset += n;
            } else {
                self.writer.flush().await?;
                self.bytes.clear();
            }
            Ok(())
        })
        .await
        .map_err(|_| std::io::Error::from(std::io::ErrorKind::TimedOut))?
    }
}

fn push_err(
    scheduler: &mut DrrScheduler,
    stream_id: u32,
    req_id: u64,
    payload: ErrorPayload,
) -> Result<(), remote_protocol::ProtocolError> {
    let f = Message::Error(payload).to_raw_frame(stream_id, req_id)?;
    scheduler.push_control(f)
}

async fn send_error_now<W: AsyncWrite + Unpin>(
    writer: &mut WireOutput<W>,
    stream_id: u32,
    req_id: u64,
    payload: ErrorPayload,
) {
    if let Ok(raw) = Message::Error(payload).to_raw_frame(stream_id, req_id) {
        // 不能让错误帧插到半帧中间。
        while !writer.idle() {
            if writer.advance().await.is_err() {
                return;
            }
        }
        if writer.begin(raw).is_ok() {
            while !writer.idle() {
                if writer.advance().await.is_err() {
                    return;
                }
            }
        }
    }
}

#[tokio::test]
async fn control_overflow_propagates_for_replies_and_stream_errors() {
    let daemon = crate::manager::spawn_session_manager(Default::default());
    let (tx, _rx) = mpsc::unbounded_channel();
    for (sid, msg) in [
        (
            0,
            Message::Ping(Ping {
                nonce: Id128::random(),
            }),
        ),
        (
            1,
            Message::Detach(Detach {
                attachment_id: Id128::random(),
            }),
        ),
    ] {
        let mut scheduler = DrrScheduler::new(0, 1024, 4);
        let outcome = handle_message(
            &daemon,
            &tx,
            &mut HashMap::new(),
            &mut 0,
            &mut CreditTracker::default(),
            &mut scheduler,
            false,
            false,
            false,
            sid,
            1,
            msg,
        )
        .await;
        assert!(matches!(
            outcome,
            Err(remote_protocol::ProtocolError::ResourceLimit(_))
        ));
        assert!(scheduler.is_empty());
    }
}

#[tokio::test]
async fn slow_output_does_not_block_client_eof() {
    use std::time::Duration;
    let daemon = crate::manager::spawn_session_manager(Default::default());
    let (mut input, reader) = tokio::io::duplex(1024);
    let (writer, mut output) = tokio::io::duplex(PREFACE_LEN);
    let task = tokio::spawn(serve_bridge_connection(reader, writer, daemon));
    input
        .write_all(&ClientPreface::default_random().encode().unwrap())
        .await
        .unwrap();
    output.read_exact(&mut [0; PREFACE_LEN]).await.unwrap();
    let hello = Message::Hello(Hello {
        major: PROTOCOL_MAJOR,
        caps: REQUIRED_CAPS.iter().map(|s| s.to_string()).collect(),
    })
    .to_raw_frame(0, 1)
    .unwrap()
    .encode()
    .unwrap();
    input.write_all(&hello).await.unwrap();
    output.read_exact(&mut [0; 1]).await.unwrap();
    // HELLO_OK 剩余字节超过写缓冲区；不再读，关闭输入半端。
    input.shutdown().await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn stale_detach_preserves_current_attachment() {
    let daemon = crate::manager::spawn_session_manager(Default::default());
    let (tx, _rx) = mpsc::unbounded_channel();
    let mut scheduler = DrrScheduler::new(4096, 1024, 4);
    let id = Id128::random();
    let session = Id128::random();
    let epoch = Id128::random();
    let mut streams = HashMap::from([(
        1,
        StreamState {
            cleanup: Attachment(None, session, epoch, id),
            attachment_id: id,
            session_id: session,
            session_epoch: epoch,
            read_cursor: Cursor::ZERO,
            cutover: Cursor::ZERO,
            replay_begin_sent: true,
            replay_end_sent: true,
            gapped: false,
            exit_summary: None,
            exit_sent: false,
            last_ack_cursor: Cursor::ZERO,
            pending_event_frame: None,
        },
    )]);
    for attachment_id in [Id128::random(), id] {
        handle_message(
            &daemon,
            &tx,
            &mut streams,
            &mut 1,
            &mut CreditTracker::default(),
            &mut scheduler,
            false,
            false,
            false,
            1,
            1,
            Message::Detach(Detach { attachment_id }),
        )
        .await
        .unwrap();
        let reply = Message::from_raw_frame(&scheduler.pop_next().unwrap()).unwrap();
        if attachment_id != id {
            assert!(matches!(reply, Message::Error(_)));
            assert_eq!(streams[&1].attachment_id, id);
        } else {
            assert!(matches!(reply,Message::Detached(d) if d.attachment_id == id));
            assert!(streams.is_empty());
        }
    }
}
