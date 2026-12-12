use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use sha2::{Digest, Sha256};

use remote_protocol::frame::{DataPayload, FrameDecoder};
use remote_protocol::id::{Cursor, Geometry, Id128, TakeoverToken};
use remote_protocol::messages::{GapReason, InputStatus, Message, OpOutcome, RevokeReason};
use remote_protocol::state::{
    AttachPlan, EventRing, InputPipelineWindow, OpBegin, OpLedger, PtyWriteOutcome, RingEvent,
    WriterError, WriterLeaseManager,
};

const SEED: u64 = 0x5453_5345_5353_0002;

#[test]
fn t05_seeded_1000_random_fragmentation_and_utf8_vt_integrity() {
    let mut rng = StdRng::seed_from_u64(SEED);
    let att = Id128::from_bytes([0xab; 16]);

    // Mix of UTF-8 CJK, emoji, CSI, OSC, DCS escape sequences
    let samples: &[&[u8]] = &[
        "你好世界🚀\x1b[38;2;255;128;0mcolored\x1b[0m\r\n".as_bytes(),
        b"\x1b]0;Window Title\x07\x1b[?1049h\x1b[2J\x1b[H",
        b"\x1bP+q544e\x1b\\plain ascii text 1234567890",
        "🦀🔥\x1b[1;34mTinySSH 2.0\x1b[0m".as_bytes(),
    ];

    for iter in 0..1000u64 {
        let mut wire = Vec::new();
        let mut expected_hasher = Sha256::new();
        let mut offset = 0u64;
        let msg_count = rng.random_range(1..=12);

        for seq in 0..msg_count {
            let body = samples[rng.random_range(0..samples.len())];
            expected_hasher.update(body);
            let frame = Message::Data(DataPayload {
                attachment_id: att,
                event_seq: seq,
                output_offset: offset,
                data: body.to_vec(),
            })
            .to_raw_frame(1, 0)
            .unwrap()
            .encode()
            .unwrap();
            offset += body.len() as u64;
            wire.extend_from_slice(&frame);
        }
        let expected_hash: [u8; 32] = expected_hasher.finalize().into();

        // Feed in random 1..=64 byte chunks
        let mut dec = FrameDecoder::new();
        let mut pos = 0;
        let mut got_hasher = Sha256::new();
        let mut expected_seq = 0u64;
        let mut expected_off = 0u64;

        while pos < wire.len() {
            let step = rng.random_range(1..=64).min(wire.len() - pos);
            dec.push(&wire[pos..pos + step])
                .unwrap_or_else(|e| panic!("seed={SEED:#x} iter={iter}: decode err {e}"));
            pos += step;
            while let Some(raw) = dec.next_frame() {
                match Message::from_raw_frame(&raw).unwrap() {
                    Message::Data(d) => {
                        assert_eq!(d.event_seq, expected_seq, "seed={SEED:#x} iter={iter}");
                        assert_eq!(d.output_offset, expected_off, "seed={SEED:#x} iter={iter}");
                        got_hasher.update(&d.data);
                        expected_seq += 1;
                        expected_off += d.data.len() as u64;
                    }
                    other => panic!("unexpected msg {other:?}"),
                }
            }
        }
        assert!(dec.is_empty(), "seed={SEED:#x} iter={iter}");
        let got_hash: [u8; 32] = got_hasher.finalize().into();
        assert_eq!(got_hash, expected_hash, "seed={SEED:#x} iter={iter}");
    }
}

#[test]
fn t06_seeded_1000_ring_eviction_and_atomic_cutover_consistency() {
    let mut rng = StdRng::seed_from_u64(SEED ^ 0x06);

    for iter in 0..1000u64 {
        let mut ring = EventRing::with_capacity(Geometry::new(80, 24), 4096, 64);
        let mut full_log: Vec<u8> = Vec::new();
        let mut saved_cursors: Vec<Cursor> = vec![Cursor::ZERO];

        let steps = rng.random_range(10..=60);
        for _ in 0..steps {
            if rng.random_bool(0.15) {
                let g = Geometry::new(rng.random_range(40..=200), rng.random_range(10..=80));
                ring.push_resize(g);
            } else {
                let len = rng.random_range(1..=350);
                let payload: Vec<u8> = (0..len).map(|_| rng.random::<u8>()).collect();
                full_log.extend_from_slice(&payload);
                ring.push_data(&payload, 256);
            }
            saved_cursors.push(ring.current());
        }

        // Verify retained_from..current exact byte equivalence with full_log
        let retained_from = ring.retained_from();
        let current = ring.current();
        assert_eq!(
            current.byte() as usize,
            full_log.len(),
            "seed={SEED:#x} iter={iter}"
        );

        // Test resuming from every saved cursor (both evicted and retained)
        for &cur in &saved_cursors {
            match ring.plan_attach(Some(cur)) {
                AttachPlan::Replay { from, cutover, .. } => {
                    assert_eq!(from, cur);
                    assert_eq!(cutover, current);
                    let mut walk = from;
                    let mut replayed = Vec::new();
                    while walk != cutover {
                        let ev = ring
                            .next_event_at(walk)
                            .unwrap_or_else(|e| panic!("seed={SEED:#x} iter={iter}: {e:?}"))
                            .expect("event before cutover");
                        if let RingEvent::Data { bytes, .. } = &ev {
                            replayed.extend_from_slice(bytes);
                        }
                        walk = ev.cursor_after();
                    }
                    assert_eq!(
                        &replayed[..],
                        &full_log[from.byte() as usize..cutover.byte() as usize],
                        "seed={SEED:#x} iter={iter}"
                    );
                }
                AttachPlan::Gap {
                    reason,
                    retained_from: gap_ret,
                    ..
                } => {
                    assert_eq!(gap_ret, retained_from);
                    assert_eq!(reason, GapReason::EvictedFromRing);
                    assert!(
                        cur.event() < retained_from.event(),
                        "seed={SEED:#x} iter={iter}: false gap for retained cursor"
                    );
                }
            }
        }

        // Null resume cursor: only valid if full history from (0,0) still retained
        match ring.plan_attach(None) {
            AttachPlan::Replay { from, .. } => {
                assert_eq!(from, Cursor::ZERO);
                assert_eq!(retained_from, Cursor::ZERO);
            }
            AttachPlan::Gap { reason, .. } => {
                assert_eq!(reason, GapReason::NoTrustedBaseline);
                assert_ne!(retained_from, Cursor::ZERO);
            }
        }
    }
}

#[test]
fn t07_t14_seeded_1000_fail_stop_pipeline_and_self_takeover() {
    let mut rng = StdRng::seed_from_u64(SEED ^ 0x07);

    for iter in 0..1000u64 {
        let mut mgr = WriterLeaseManager::new(15_000);
        let mut now_ms = 1_000u64;

        let att1 = Id128::from_bytes([(iter & 0xff) as u8; 16]);
        let att2 = Id128::from_bytes([((iter + 1) & 0xff) as u8; 16]);
        let intruder = Id128::from_bytes([0xee; 16]);

        let lease1 = mgr.acquire(att1, None, None, now_ms).unwrap();
        assert_eq!(lease1.control_epoch, 1);

        // Cross-client without token MUST receive WriterBusy
        assert_eq!(
            mgr.acquire(intruder, None, None, now_ms + 100),
            Err(WriterError::WriterBusy)
        );
        // Cross-client with wrong token MUST receive WriterBusy
        let wrong_tok = TakeoverToken::from_bytes([0x00; 16]);
        assert_eq!(
            mgr.acquire(intruder, Some(1), Some(&wrong_tok), now_ms + 100),
            Err(WriterError::WriterBusy)
        );

        // Pipelined INPUT: client reserves & puts all `batch_len` (<=16) frames in flight
        // BEFORE receiving responses, then server processes in order with a failure injected at `fail_at`.
        let batch_len = rng.random_range(2..=16usize);
        let fail_at = rng.random_range(1..=batch_len as u64);
        let mut client_win = InputPipelineWindow::default();
        let mut inflight_batch = Vec::with_capacity(batch_len);
        for _ in 0..batch_len {
            let input_id = client_win.reserve(4).unwrap();
            let payload = input_id.to_be_bytes()[4..8].to_vec();
            inflight_batch.push((input_id, payload));
        }
        assert_eq!(client_win.inflight_frames(), batch_len);
        assert_eq!(client_win.inflight_bytes(), batch_len * 4);

        let mut committed_bytes = Vec::new();
        let mut write_calls = 0usize;

        for (input_id, payload) in inflight_batch {
            let res = mgr
                .submit_input(
                    att1,
                    lease1.control_epoch,
                    input_id,
                    &payload,
                    now_ms + 200,
                    |b| {
                        write_calls += 1;
                        if input_id == fail_at {
                            if iter % 2 == 0 {
                                committed_bytes.extend_from_slice(&b[..2]);
                                PtyWriteOutcome::Partial(2)
                            } else {
                                PtyWriteOutcome::Rejected
                            }
                        } else {
                            committed_bytes.extend_from_slice(b);
                            PtyWriteOutcome::Written(b.len() as u32)
                        }
                    },
                )
                .unwrap();

            if input_id < fail_at {
                assert_eq!(res.status, InputStatus::Written);
            } else if input_id == fail_at {
                assert!(matches!(
                    res.status,
                    InputStatus::Partial | InputStatus::Rejected
                ));
            } else {
                // FAIL-STOP INVARIANT: every subsequent in-flight frame MUST be rejected!
                assert_eq!(
                    res.status,
                    InputStatus::Rejected,
                    "seed={SEED:#x} iter={iter} input_id={input_id} > fail_at={fail_at}"
                );
            }
            client_win.on_result(&res);
        }

        // Client window must now be fail-stopped and refuse further sends on this lease.
        assert!(client_win.is_fail_stopped());
        assert_eq!(client_win.inflight_frames(), 0);
        assert_eq!(
            client_win.reserve(1),
            Err(WriterError::PipelineLimitExceeded)
        );

        // Write callback MUST NEVER have been invoked for any input_id > fail_at!
        assert_eq!(write_calls as u64, fail_at, "seed={SEED:#x} iter={iter}");

        // Retrying input_id = 1 MUST NOT write again (high-water dedup)
        let prev_calls = write_calls;
        let dup = mgr
            .submit_input(att1, lease1.control_epoch, 1, b"xxxx", now_ms + 300, |_| {
                write_calls += 1;
                PtyWriteOutcome::Written(4)
            })
            .unwrap();
        assert_eq!(write_calls, prev_calls);
        if fail_at == 1 {
            assert!(matches!(
                dup.status,
                InputStatus::Partial | InputStatus::Rejected
            ));
        } else {
            assert_eq!(dup.status, InputStatus::Written);
        }

        // Fast reconnect self-takeover with (prev_control_epoch, takeover_token)
        now_ms += 1_500; // Well within 15s TTL — no waiting!
        let lease2 = mgr
            .acquire(
                att2,
                Some(lease1.control_epoch),
                Some(&lease1.takeover_token),
                now_ms,
            )
            .unwrap();
        assert_eq!(lease2.control_epoch, 2);
        assert_ne!(lease2.takeover_token, lease1.takeover_token);
        let revoked = lease2
            .revoked_previous
            .expect("must emit SelfTakeover revoke");
        assert_eq!(revoked.attachment_id, att1);
        assert_eq!(revoked.control_epoch, 1);
        assert_eq!(revoked.reason, RevokeReason::SelfTakeover);

        // Old attachment/epoch MUST fail with Unauthorized immediately (zero post-revoke writes)
        assert_eq!(
            mgr.submit_input(att1, 1, 99, b"z", now_ms + 10, |_| {
                panic!("revoked writer must never reach PTY write")
            }),
            Err(WriterError::Unauthorized)
        );
        // Old takeover_token can no longer be reused (one-time rotation)
        assert_eq!(
            mgr.acquire(att1, Some(1), Some(&lease1.takeover_token), now_ms + 20),
            Err(WriterError::WriterBusy)
        );
    }
}

#[test]
fn t23_op_ledger_idempotency_conflict_and_expiry() {
    let mut ledger = OpLedger::new(4, 10_000);
    let op1 = Id128::from_bytes([1; 16]);
    let hash_a = OpLedger::hash_params("create", b"name=a,cols=80,rows=24");
    let hash_b = OpLedger::hash_params("create", b"name=b,cols=80,rows=24");

    assert_eq!(ledger.begin(op1, hash_a, 100), OpBegin::Proceed);
    assert_eq!(
        ledger.begin(op1, hash_a, 200),
        OpBegin::Duplicate(OpOutcome::InProgress)
    );
    assert_eq!(ledger.begin(op1, hash_b, 200), OpBegin::Conflict);

    // Fill to cap=4
    for i in 2..=4u8 {
        assert_eq!(
            ledger.begin(Id128::from_bytes([i; 16]), hash_a, 200),
            OpBegin::Proceed
        );
    }
    // 5th hits ResourceLimit while not expired
    assert_eq!(
        ledger.begin(Id128::from_bytes([5; 16]), hash_a, 500),
        OpBegin::ResourceLimit
    );
    // After TTL expires, GC frees space and old op returns UnknownOperation (None)
    assert_eq!(ledger.query(op1, 10_200), None);
    assert_eq!(
        ledger.begin(Id128::from_bytes([5; 16]), hash_a, 10_200),
        OpBegin::Proceed
    );
}
