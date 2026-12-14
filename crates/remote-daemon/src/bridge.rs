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

struct StreamState {
    attachment_id: Id128,
    session_id: Id128,
    session_epoch: Id128,
    read_cursor: Cursor,
    cutover: Cursor,
    replay_begin_sent: bool,
    replay_end_sent: bool,
    gapped: bool,
    gap_payload: Option<ReplayGap>,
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
    if let Err(e) = reader.read_exact(&mut preface_buf).await {
        return Err(e);
    }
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
    writer.write_all(&server_bytes).await?;
    writer.flush().await?;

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
    let mut remote_screen_negotiated = false;
    let mut inflight_reqs: HashSet<u64> = HashSet::new();

    let (ev_tx, mut ev_rx) = mpsc::unbounded_channel::<InternalEvent>();
    let mut read_buf = vec![0u8; 32 * 1024];
    let mut fatal_close = false;
    let mut result = Ok(());

    while !fatal_close {
        // Drain any ready stream events allowed by credit into DRR scheduler and flush wire.
        pump_streams(&daemon, &mut streams, &mut credit, &mut scheduler).await;
        // SSH 断开时 BrokenPipe 可能先于读端 EOF 到达。保留写错误，
        // 仍要走统一 detach，否则写租约会一直占用到超时。
        if let Err(err) = flush_scheduler(&mut writer, &mut scheduler).await {
            result = Err(err);
            break;
        }

        tokio::select! {
            read_res = reader.read(&mut read_buf) => {
                let n = match read_res {
                    Ok(0) => break, // Clean EOF from SSH/bridge -> detach all streams, never kill PTYs.
                    Ok(n) => n,
                    Err(_) => break,
                };
                if let Err(err) = decoder.push(&read_buf[..n]) {
                    send_error_now(
                        &mut writer,
                        0,
                        0,
                        ErrorPayload::new(err.wire_code(), ErrorScope::Connection, false, err.to_string()),
                    ).await;
                    break;
                }

                while let Some(raw) = decoder.next_frame() {
                    let stream_id = raw.header.stream_id;
                    let req_id = raw.header.request_id;
                    let msg = match Message::from_raw_frame(&raw) {
                        Ok(m) => m,
                        Err(err) => {
                            let scope = err.scope();
                            send_error_now(
                                &mut writer,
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
                            let _ = push_err(
                                &mut scheduler,
                                stream_id,
                                req_id,
                                ErrorPayload::new(
                                    ErrorCode::ResourceLimit,
                                    ErrorScope::Request,
                                    true,
                                    "max inflight requests exceeded",
                                ),
                            );
                            continue;
                        }
                        if !inflight_reqs.insert(req_id) {
                            send_error_now(
                                &mut writer,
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
                                        &mut writer,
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
                                #[allow(unused_mut)]
                                let mut server_caps: Vec<String> =
                                    REQUIRED_CAPS.iter().map(|s| s.to_string()).collect();
                                #[cfg(feature = "remote-screen")]
                                server_caps.push(CAP_REMOTE_SCREEN_V1.to_string());
                                match negotiate_capabilities(&h.caps, &server_caps) {
                                    Ok(caps) => {
                                        hello_completed = true;
                                        remote_screen_negotiated =
                                            caps.iter().any(|c| c == CAP_REMOTE_SCREEN_V1);
                                        let ok = Message::HelloOk(HelloOk {
                                            major: PROTOCOL_MAJOR,
                                            caps,
                                            bridge_id,
                                            daemon_instance: daemon.daemon_instance(),
                                            limits: limits.clone(),
                                        })
                                        .to_raw_frame(0, req_id)
                                        .unwrap();
                                        let _ = scheduler.push_control(ok);
                                    }
                                    Err(err) => {
                                        send_error_now(
                                            &mut writer,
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
                                    &mut writer,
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

                    handle_message(
                        &daemon,
                        &ev_tx,
                        &mut streams,
                        &mut highest_stream_id,
                        &mut credit,
                        &mut scheduler,
                        remote_screen_negotiated,
                        stream_id,
                        req_id,
                        msg,
                    )
                    .await;

                    if req_id != 0 {
                        inflight_reqs.remove(&req_id);
                    }
                }
            }
            maybe_ev = ev_rx.recv() => {
                if let Some(InternalEvent::Subscriber { stream_id, notice }) = maybe_ev {
                    if let Some(st) = streams.get_mut(&stream_id) {
                        match notice {
                            SubscriberNotice::EventsAvailable => {
                                // Handled by pump_streams at top of loop.
                            }
                            SubscriberNotice::Revoked(rev) => {
                                if rev.attachment_id == st.attachment_id {
                                    let f = Message::Revoked(Revoked {
                                        attachment_id: rev.attachment_id,
                                        control_epoch: CanonicalU64(rev.control_epoch),
                                        reason: rev.reason,
                                    })
                                    .to_raw_frame(stream_id, 0)
                                    .unwrap();
                                    let _ = scheduler.push_control(f);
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
    for (_, st) in streams.drain() {
        daemon
            .detach(st.session_id, st.session_epoch, st.attachment_id)
            .await;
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
    remote_screen_negotiated: bool,
    stream_id: u32,
    req_id: u64,
    msg: Message,
) {
    match msg {
        Message::Ping(p) => {
            let f = Message::Pong(Pong { nonce: p.nonce })
                .to_raw_frame(0, req_id)
                .unwrap();
            let _ = scheduler.push_control(f);
        }
        Message::List(_) => {
            let sessions = daemon.list().await;
            let f = Message::Sessions(sessions).to_raw_frame(0, req_id).unwrap();
            let _ = scheduler.push_control(f);
        }
        Message::Create(req) => match daemon.create(req).await {
            Ok(created) => {
                let f = Message::Created(created).to_raw_frame(0, req_id).unwrap();
                let _ = scheduler.push_control(f);
            }
            Err(e) => {
                let _ = push_err(scheduler, 0, req_id, e.into_payload());
            }
        },
        Message::Terminate(req) => match daemon.terminate(req).await {
            Ok(res) => {
                let f = Message::TerminateResult(res)
                    .to_raw_frame(0, req_id)
                    .unwrap();
                let _ = scheduler.push_control(f);
            }
            Err(e) => {
                let _ = push_err(scheduler, 0, req_id, e.into_payload());
            }
        },
        Message::QueryOp(q) => match daemon.query_op(q.op_id).await {
            Ok(res) => {
                let f = Message::OpResult(res).to_raw_frame(0, req_id).unwrap();
                let _ = scheduler.push_control(f);
            }
            Err(e) => {
                let _ = push_err(scheduler, 0, req_id, e.into_payload());
            }
        },
        Message::Attach(req) => {
            if stream_id <= *highest_stream_id || streams.contains_key(&stream_id) {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::MalformedFrame,
                        ErrorScope::Stream,
                        false,
                        "stream_id must increase monotonically and never be reused",
                    ),
                );
                return;
            }
            match daemon.attach(req).await {
                Ok(success) => {
                    *highest_stream_id = stream_id;
                    let attachment_id = success.attached.attachment_id;
                    let session_id = success.attached.session_id;
                    let session_epoch = success.attached.session_epoch;
                    let attached_frame = Message::Attached(success.attached)
                        .to_raw_frame(stream_id, req_id)
                        .unwrap();
                    let _ = scheduler.push_control(attached_frame);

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
                        let f = Message::ReplayBegin(rb).to_raw_frame(stream_id, 0).unwrap();
                        let _ = scheduler.push_control(f);
                        true
                    } else {
                        false
                    };

                    let mut gap_pending = gap_payload;
                    if let Some(gap) = gap_pending.take() {
                        let f = Message::ReplayGap(gap).to_raw_frame(stream_id, 0).unwrap();
                        let _ = scheduler.push_control(f);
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
                            attachment_id,
                            session_id,
                            session_epoch,
                            read_cursor,
                            cutover,
                            replay_begin_sent,
                            replay_end_sent: gapped,
                            gapped,
                            gap_payload: None,
                            exit_summary: success.exit_summary,
                            exit_sent: false,
                            last_ack_cursor: read_cursor,
                            pending_event_frame: None,
                        },
                    );
                }
                Err(e) => {
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::StreamCredit(sc) => {
            let Some(st) = streams.get(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found for STREAM_CREDIT",
                    ),
                );
                return;
            };
            if st.attachment_id != sc.attachment_id {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Stream,
                        false,
                        "attachment_id mismatch on STREAM_CREDIT",
                    ),
                );
                return;
            }
            if let Err(err) = credit.apply_credit(stream_id, sc.credit_total.value()) {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::CreditViolation,
                        ErrorScope::Stream,
                        false,
                        err.to_string(),
                    ),
                );
                // Isolate violating stream
                if let Some(removed) = streams.remove(&stream_id) {
                    credit.remove_stream(stream_id);
                    scheduler.drop_stream(stream_id);
                    daemon
                        .detach(
                            removed.session_id,
                            removed.session_epoch,
                            removed.attachment_id,
                        )
                        .await;
                }
            }
        }
        Message::OutputAck(ack) => {
            let Some(st) = streams.get_mut(&stream_id) else {
                return;
            };
            if st.attachment_id != ack.attachment_id {
                return;
            }
            // Validate monotonic ACK not exceeding sent read_cursor
            if ack.applied_cursor.event() >= st.last_ack_cursor.event()
                && ack.applied_cursor.byte() >= st.last_ack_cursor.byte()
                && ack.applied_cursor.event() <= st.read_cursor.event()
                && ack.applied_cursor.byte() <= st.read_cursor.byte()
            {
                st.last_ack_cursor = ack.applied_cursor;
            } else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    0,
                    ErrorPayload::new(
                        ErrorCode::MalformedFrame,
                        ErrorScope::Stream,
                        false,
                        "non-monotonic or future OUTPUT_ACK",
                    ),
                );
            }
        }
        Message::AcquireWriter(req) => {
            let Some(st) = streams.get(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                );
                return;
            };
            if st.attachment_id != req.attachment_id {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Request,
                        false,
                        "attachment_id mismatch",
                    ),
                );
                return;
            }
            if st.gapped {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StateBaselineRequired,
                        ErrorScope::Request,
                        false,
                        "cannot acquire writer on gapped stream",
                    ),
                );
                return;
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
                    .to_raw_frame(stream_id, req_id)
                    .unwrap();
                    let _ = scheduler.push_control(f);
                }
                Err(e) => {
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::RenewWriter(req) => {
            let Some(st) = streams.get(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                );
                return;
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
                    let f = Message::Renewed(r).to_raw_frame(stream_id, req_id).unwrap();
                    let _ = scheduler.push_control(f);
                }
                Err(e) => {
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::ReleaseWriter(req) => {
            let Some(st) = streams.get(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                );
                return;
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
                    let f = Message::Revoked(r).to_raw_frame(stream_id, req_id).unwrap();
                    let _ = scheduler.push_control(f);
                }
                Err(e) => {
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::Input(inp) => {
            let Some(st) = streams.get_mut(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                );
                return;
            };
            // Always reject blind text input on a gapped stream (WIRE-SPEC §7),
            // EXCEPT pure interactive interrupt control bytes (Ctrl-C 0x03 / Ctrl-\ 0x1c)
            // so a runaway output flood that overflows the ring can never lock out Ctrl-C!
            let is_interrupt_ctrl = matches!(inp.data.as_slice(), [0x03] | [0x1c]);
            if st.gapped && !is_interrupt_ctrl {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StateBaselineRequired,
                        ErrorScope::Request,
                        false,
                        "input rejected on gapped stream",
                    ),
                );
                return;
            }
            match daemon
                .submit_input_with_cursor(
                    st.session_id,
                    st.session_epoch,
                    inp.attachment_id,
                    inp.control_epoch,
                    inp.input_id,
                    inp.data,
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
                            Message::ReplayGap(gap).to_raw_frame(stream_id, 0).unwrap(),
                        );
                    }
                    let f = Message::InputResult(receipt.result)
                        .to_raw_frame(stream_id, req_id)
                        .unwrap();
                    let _ = scheduler.push_control(f);
                }
                Err(e) => {
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::Resize(req) => {
            let Some(st) = streams.get(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found",
                    ),
                );
                return;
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
                    let f = Message::Resized(res)
                        .to_raw_frame(stream_id, req_id)
                        .unwrap();
                    let _ = scheduler.push_control(f);
                }
                Err(e) => {
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::SnapshotRequest(req) => {
            if !remote_screen_negotiated {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::MissingCapability,
                        ErrorScope::Request,
                        false,
                        "remote_screen_v1 was not negotiated in HELLO",
                    ),
                );
                return;
            }
            let Some(st) = streams.get_mut(&stream_id) else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found for SNAPSHOT_REQUEST",
                    ),
                );
                return;
            };
            if st.attachment_id != req.attachment_id {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::Unauthorized,
                        ErrorScope::Request,
                        false,
                        "attachment_id mismatch on SNAPSHOT_REQUEST",
                    ),
                );
                return;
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
                        .to_raw_frame(stream_id, 0)
                        .unwrap();
                        scheduler.push_stream(stream_id, f);
                    }
                    let end = Message::SnapshotEnd(SnapshotEnd {
                        attachment_id: st.attachment_id,
                        cutover: snap.cutover,
                        geometry: snap.geometry,
                        total_bytes,
                        alt_screen: snap.alt_screen,
                    })
                    .to_raw_frame(stream_id, req_id)
                    .unwrap();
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
                    let _ = push_err(scheduler, stream_id, req_id, e.into_payload());
                }
            }
        }
        Message::Detach(req) => {
            if let Some(removed) = streams.remove(&stream_id) {
                credit.remove_stream(stream_id);
                scheduler.drop_stream(stream_id);
                daemon
                    .detach(
                        removed.session_id,
                        removed.session_epoch,
                        removed.attachment_id,
                    )
                    .await;
                let f = Message::Detached(Detached {
                    attachment_id: req.attachment_id,
                })
                .to_raw_frame(stream_id, req_id)
                .unwrap();
                let _ = scheduler.push_control(f);
            } else {
                let _ = push_err(
                    scheduler,
                    stream_id,
                    req_id,
                    ErrorPayload::new(
                        ErrorCode::StreamNotFound,
                        ErrorScope::Stream,
                        false,
                        "stream not found for DETACH",
                    ),
                );
            }
        }
        _ => {
            let _ = push_err(
                scheduler,
                stream_id,
                req_id,
                ErrorPayload::new(
                    ErrorCode::MalformedFrame,
                    ErrorScope::Request,
                    false,
                    "unexpected message direction on server",
                ),
            );
        }
    }
}

/// Pull available events from each non-gapped stream's `EventRing` as credit allows,
/// maintaining exact `REPLAY_BEGIN -> DATA/RESIZE_EVENT -> REPLAY_END -> live -> EXIT` ordering.
async fn pump_streams(
    daemon: &DaemonHandle,
    streams: &mut HashMap<u32, StreamState>,
    credit: &mut CreditTracker,
    scheduler: &mut DrrScheduler,
) {
    let mut sids: Vec<u32> = streams.keys().copied().collect();
    sids.sort_unstable();

    for sid in sids {
        let Some(st) = streams.get_mut(&sid) else {
            continue;
        };
        if st.gapped {
            if let Some(gap) = st.gap_payload.take() {
                let f = Message::ReplayGap(gap).to_raw_frame(sid, 0).unwrap();
                let _ = scheduler.push_control(f);
            }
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
                .to_raw_frame(sid, 0)
                .unwrap();
                scheduler.push_stream(sid, end);
                st.replay_end_sent = true;
            }

            // If we already pulled a frame waiting for credit, try to charge & schedule it first.
            if let Some((frame, next_cursor)) = st.pending_event_frame.take() {
                let cost = frame.encoded_len() as u64;
                if credit.can_send(sid, cost) {
                    credit.charge(sid, cost).unwrap();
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
                        .to_raw_frame(sid, 0)
                        .unwrap(),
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
                        .to_raw_frame(sid, 0)
                        .unwrap(),
                    };

                    let cost = frame.encoded_len() as u64;
                    if credit.can_send(sid, cost) {
                        credit.charge(sid, cost).unwrap();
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
                        .to_raw_frame(sid, 0)
                        .unwrap();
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
                                .to_raw_frame(sid, 0)
                                .unwrap();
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
                    let f = Message::ReplayGap(gap).to_raw_frame(sid, 0).unwrap();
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
}

async fn flush_scheduler<W: AsyncWrite + Unpin>(
    writer: &mut W,
    scheduler: &mut DrrScheduler,
) -> std::io::Result<()> {
    let mut wrote = false;
    while let Some(frame) = scheduler.pop_next() {
        let bytes = frame.encode().expect("outgoing frame must be valid");
        writer.write_all(&bytes).await?;
        wrote = true;
    }
    if wrote {
        writer.flush().await?;
    }
    Ok(())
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
    writer: &mut W,
    stream_id: u32,
    req_id: u64,
    payload: ErrorPayload,
) {
    if let Ok(raw) = Message::Error(payload).to_raw_frame(stream_id, req_id) {
        if let Ok(bytes) = raw.encode() {
            let _ = writer.write_all(&bytes).await;
            let _ = writer.flush().await;
        }
    }
}
