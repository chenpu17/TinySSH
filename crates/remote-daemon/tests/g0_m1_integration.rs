use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use remote_daemon::bridge::serve_bridge_connection;
use remote_daemon::client::{BridgeClient, ClientError, StreamEvent};
use remote_daemon::ipc::{ensure_private_runtime_dir, IpcError};
use remote_daemon::manager::{spawn_session_manager, DaemonConfig};
use remote_protocol::id::{Cursor, Geometry, Id128};
use remote_protocol::messages::*;
use remote_protocol::ProtocolError;
use tempfile::TempDir;
use tokio::process::Command;

fn sessiond_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_tinyssh-sessiond"))
}

async fn spawn_bridge_proc(runtime_dir: &Path) -> (tokio::process::Child, BridgeClient) {
    let mut child = Command::new(sessiond_bin())
        .arg("bridge")
        .arg("--runtime-dir")
        .arg(runtime_dir)
        .env("TINYSSH_SESSIOND_TEST_SHELL", "/bin/sh")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn tinyssh-sessiond bridge");

    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let client = BridgeClient::connect(stdout, stdin, Duration::from_secs(5))
        .await
        .expect("bridge handshake");
    (child, client)
}

async fn collect_until_contains(
    ev_rx: &mut tokio::sync::mpsc::UnboundedReceiver<StreamEvent>,
    client: &BridgeClient,
    stream_id: u32,
    att_id: Id128,
    needle: &str,
    credit_total: &mut u64,
    cursor: &mut Cursor,
    all_output: &mut Vec<u8>,
    timeout_dur: Duration,
) {
    let deadline = Instant::now() + timeout_dur;
    loop {
        if String::from_utf8_lossy(all_output).contains(needle) {
            return;
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        assert!(
            !rem.is_zero(),
            "timed out waiting for {needle:?}; collected output so far:\n{}",
            String::from_utf8_lossy(all_output)
        );
        let ev = tokio::time::timeout(rem, ev_rx.recv())
            .await
            .expect("recv timeout")
            .expect("stream channel closed unexpectedly");
        match ev {
            StreamEvent::Data {
                payload,
                encoded_frame_len,
            } => {
                assert_eq!(payload.event_seq, cursor.event());
                assert_eq!(payload.output_offset, cursor.byte());
                *cursor = Cursor::new(
                    payload.event_seq + 1,
                    payload.output_offset + payload.data.len() as u64,
                );
                all_output.extend_from_slice(&payload.data);
                *credit_total += encoded_frame_len as u64;
                client
                    .send_credit(stream_id, att_id, *credit_total)
                    .unwrap();
                client.send_ack(stream_id, att_id, *cursor).unwrap();
            }
            StreamEvent::ResizeEvent {
                payload,
                encoded_frame_len,
            } => {
                assert_eq!(payload.event_seq.value(), cursor.event());
                assert_eq!(payload.output_offset.value(), cursor.byte());
                *cursor = Cursor::new(payload.event_seq.value() + 1, payload.output_offset.value());
                *credit_total += encoded_frame_len as u64;
                client
                    .send_credit(stream_id, att_id, *credit_total)
                    .unwrap();
                client.send_ack(stream_id, att_id, *cursor).unwrap();
            }
            StreamEvent::ReplayBegin(_) | StreamEvent::ReplayEnd(_) => {}
            other => panic!("unexpected stream event while waiting for {needle:?}: {other:?}"),
        }
    }
}

#[tokio::test]
async fn g0_pty_survival_across_bridge_kill_and_reattach() {
    let tmp = TempDir::new().unwrap();
    let runtime_dir = tmp.path().join("run");
    ensure_private_runtime_dir(&runtime_dir).unwrap();

    // Start explicit daemon with short idle timeout so test cleans up cleanly.
    let mut daemon_proc = Command::new(sessiond_bin())
        .arg("daemon")
        .arg("--runtime-dir")
        .arg(&runtime_dir)
        .arg("--idle-timeout-secs")
        .arg("5")
        .env("TINYSSH_SESSIOND_TEST_SHELL", "/bin/sh")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn daemon");

    // Wait briefly for socket
    tokio::time::sleep(Duration::from_millis(150)).await;

    // 1. Bridge #1 connects, creates real /bin/sh PTY, sets env state
    let (mut bridge1, client1) = spawn_bridge_proc(&runtime_dir).await;
    assert_eq!(client1.skipped_prefix_bytes(), 0);
    let _ = client1.ping().await.unwrap();

    let created = client1
        .create(
            Id128::random(),
            "g0-survival",
            Geometry::new(100, 30),
            TerminalProfile::default(),
        )
        .await
        .unwrap();

    let (sid1, att1, mut rx1) = client1
        .attach(Attach {
            session_id: created.session_id,
            session_epoch: created.session_epoch,
            resume_cursor: Some(Cursor::ZERO),
            baseline_kind: BaselineKind::Initial,
            baseline_geometry: Some(Geometry::new(100, 30)),
        })
        .await
        .unwrap();

    let mut credit1: u64 = 64 * 1024;
    client1
        .send_credit(sid1, att1.attachment_id, credit1)
        .unwrap();
    let lease1 = client1
        .acquire_writer(sid1, att1.attachment_id, None, None)
        .await
        .unwrap();

    // Run shell command establishing session-local state + background echo after delay
    let ir = client1
        .send_input(
            sid1,
            att1.attachment_id,
            lease1.control_epoch.value(),
            1,
            b"export PERSIST_MARK=tinyssh_v2_ok; echo BEFORE_DROP\n".to_vec(),
        )
        .await
        .unwrap();
    assert_eq!(ir.status, InputStatus::Written);

    let mut cursor = Cursor::ZERO;
    let mut output = Vec::new();
    collect_until_contains(
        &mut rx1,
        &client1,
        sid1,
        att1.attachment_id,
        "BEFORE_DROP",
        &mut credit1,
        &mut cursor,
        &mut output,
        Duration::from_secs(5),
    )
    .await;

    // Schedule output that fires WHILE no bridge is connected!
    let ir2 = client1
        .send_input(
            sid1,
            att1.attachment_id,
            lease1.control_epoch.value(),
            2,
            b"(sleep 0.2; echo WHILE_DETACHED_42) &\n".to_vec(),
        )
        .await
        .unwrap();
    assert_eq!(ir2.status, InputStatus::Written);

    // 2. Hard-kill Bridge #1 (SIGKILL) to simulate abrupt SSH drop!
    bridge1.kill().await.unwrap();
    let _ = bridge1.wait().await;
    drop(client1);

    // Let background shell command emit output while disconnected
    tokio::time::sleep(Duration::from_millis(400)).await;

    // 3. Connect Bridge #2, verify same (session_id, session_epoch) survived
    let (mut bridge2, client2) = spawn_bridge_proc(&runtime_dir).await;
    let listed = client2.list().await.unwrap();
    assert_eq!(listed.entries.len(), 1);
    assert_eq!(listed.entries[0].session_id, created.session_id);
    assert_eq!(listed.entries[0].session_epoch, created.session_epoch);
    assert_eq!(listed.entries[0].lifecycle, SessionLifecycle::Running);

    // Re-attach from exact `cursor` saved before Bridge #1 died -> zero dup/drop!
    let (sid2, att2, mut rx2) = client2
        .attach(Attach {
            session_id: created.session_id,
            session_epoch: created.session_epoch,
            resume_cursor: Some(cursor),
            baseline_kind: BaselineKind::WarmMemory,
            baseline_geometry: Some(Geometry::new(100, 30)),
        })
        .await
        .unwrap();
    let mut credit2: u64 = 64 * 1024;
    client2
        .send_credit(sid2, att2.attachment_id, credit2)
        .unwrap();

    // Must replay the output emitted while detached!
    collect_until_contains(
        &mut rx2,
        &client2,
        sid2,
        att2.attachment_id,
        "WHILE_DETACHED_42",
        &mut credit2,
        &mut cursor,
        &mut output,
        Duration::from_secs(5),
    )
    .await;

    // Acquire writer on Bridge #2, verify shell variable persisted, resize PTY, and test Ctrl-C job control
    let lease2 = client2
        .acquire_writer(sid2, att2.attachment_id, None, None)
        .await
        .unwrap();
    assert!(lease2.control_epoch.value() > lease1.control_epoch.value());

    let resized = client2
        .resize(
            sid2,
            att2.attachment_id,
            lease2.control_epoch.value(),
            Geometry::new(132, 43),
        )
        .await
        .unwrap();
    assert!(resized.changed);

    client2
        .send_input(
            sid2,
            att2.attachment_id,
            lease2.control_epoch.value(),
            1,
            b"echo CHECK=$PERSIST_MARK; stty size\n".to_vec(),
        )
        .await
        .unwrap();
    collect_until_contains(
        &mut rx2,
        &client2,
        sid2,
        att2.attachment_id,
        "CHECK=tinyssh_v2_ok",
        &mut credit2,
        &mut cursor,
        &mut output,
        Duration::from_secs(5),
    )
    .await;
    collect_until_contains(
        &mut rx2,
        &client2,
        sid2,
        att2.attachment_id,
        "43 132",
        &mut credit2,
        &mut cursor,
        &mut output,
        Duration::from_secs(5),
    )
    .await;

    // Job control test: start foreground `sleep 30`, interrupt with Ctrl-C, then verify shell responds!
    client2
        .send_input(
            sid2,
            att2.attachment_id,
            lease2.control_epoch.value(),
            2,
            b"sleep 30\n".to_vec(),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;
    client2
        .send_input(
            sid2,
            att2.attachment_id,
            lease2.control_epoch.value(),
            3,
            b"\x03echo AFTER_SIGINT_OK\n".to_vec(),
        )
        .await
        .unwrap();
    collect_until_contains(
        &mut rx2,
        &client2,
        sid2,
        att2.attachment_id,
        "AFTER_SIGINT_OK",
        &mut credit2,
        &mut cursor,
        &mut output,
        Duration::from_secs(5),
    )
    .await;

    // 4. Clean TERMINATE bound to (session_id, session_epoch)
    let term = client2
        .terminate(Terminate {
            op_id: Id128::random(),
            session_id: created.session_id,
            session_epoch: created.session_epoch,
            termination_policy: TerminationPolicy::GracefulThenKill,
        })
        .await
        .unwrap();
    assert_eq!(term.outcome, TerminateOutcome::Accepted);

    // Expect EXIT event on stream
    let mut got_exit = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(200), rx2.recv()).await {
            if matches!(ev, StreamEvent::Exit(_)) {
                got_exit = true;
                break;
            }
        }
    }
    assert!(got_exit, "expected EXIT event after TERMINATE");

    drop(client2);
    let _ = bridge2.kill().await;
    let _ = daemon_proc.kill().await;
}

#[tokio::test]
async fn t01_bashrc_stdout_pollution_end_to_end() {
    let tmp = TempDir::new().unwrap();
    let runtime_dir = tmp.path().join("run");
    ensure_private_runtime_dir(&runtime_dir).unwrap();

    let mut daemon_proc = Command::new(sessiond_bin())
        .arg("daemon")
        .arg("--runtime-dir")
        .arg(&runtime_dir)
        .arg("--idle-timeout-secs")
        .arg("5")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Case 1: 4 KiB .bashrc stdout pollution -> succeeds with skipped_prefix_bytes == 4096
    let cmd_ok = format!(
        "head -c 4096 /dev/zero | tr '\\0' 'B'; exec '{}' bridge --runtime-dir '{}'",
        sessiond_bin().display(),
        runtime_dir.display()
    );
    let mut c1 = Command::new("/bin/sh")
        .arg("-c")
        .arg(&cmd_ok)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let client = BridgeClient::connect(
        c1.stdout.take().unwrap(),
        c1.stdin.take().unwrap(),
        Duration::from_secs(5),
    )
    .await
    .expect("4 KiB stdout noise must align cleanly");
    assert_eq!(client.skipped_prefix_bytes(), 4096);
    let nonce = client.ping().await.unwrap();
    assert_ne!(nonce, Id128::ZERO);
    drop(client);
    let _ = c1.kill().await;

    // Case 2: 9 KiB (> 8192B) stdout pollution -> fails with PrefacePrefixExceeded
    let cmd_fail = format!(
        "head -c 9000 /dev/zero | tr '\\0' 'C'; exec '{}' bridge --runtime-dir '{}'",
        sessiond_bin().display(),
        runtime_dir.display()
    );
    let mut c2 = Command::new("/bin/sh")
        .arg("-c")
        .arg(&cmd_fail)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let err = match BridgeClient::connect(
        c2.stdout.take().unwrap(),
        c2.stdin.take().unwrap(),
        Duration::from_secs(5),
    )
    .await
    {
        Ok(_) => panic!("9 KiB stdout pollution must fail handshake"),
        Err(e) => e,
    };
    assert!(matches!(
        err,
        ClientError::Protocol(ProtocolError::PrefacePrefixExceeded { limit: 8192 })
    ));
    let _ = c2.kill().await;
    let _ = daemon_proc.kill().await;
}

#[tokio::test]
async fn t06_t07_t14_gap_self_takeover_writer_busy_and_op_idempotency() {
    // Use tiny 2 KiB ring to trigger deterministic ring overflow -> REPLAY_GAP
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 2048,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });

    let connect_pair = |d: remote_daemon::manager::DaemonHandle| async move {
        let (a, b) = tokio::io::duplex(64 * 1024);
        let (ar, aw) = tokio::io::split(a);
        let (br, bw) = tokio::io::split(b);
        tokio::spawn(async move {
            let _ = serve_bridge_connection(br, bw, d).await;
        });
        BridgeClient::connect(ar, aw, Duration::from_secs(5))
            .await
            .unwrap()
    };

    let client_a = connect_pair(daemon.clone()).await;
    let client_b = connect_pair(daemon.clone()).await;

    // 1. CREATE idempotency + OperationConflict + QUERY_OP
    let op_id = Id128::random();
    let created1 = client_a
        .create(
            op_id,
            "sess-1",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    let created_dup = client_a
        .create(
            op_id,
            "sess-1",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    assert_eq!(created1, created_dup);

    let conflict = client_a
        .create(
            op_id,
            "different-name",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap_err();
    assert!(matches!(
        conflict,
        ClientError::Remote(ref e) if e.code == ErrorCode::OperationConflict
    ));

    let queried = client_a.query_op(op_id).await.unwrap();
    assert_eq!(queried.outcome, OpOutcome::Created(created1.clone()));

    // 2. Single-writer fencing: A acquires -> B (cross-client) gets WriterBusy -> B (self-takeover) succeeds & revokes A!
    let (sid_a, att_a, mut rx_a) = client_a
        .attach(Attach {
            session_id: created1.session_id,
            session_epoch: created1.session_epoch,
            resume_cursor: Some(Cursor::ZERO),
            baseline_kind: BaselineKind::Initial,
            baseline_geometry: Some(Geometry::new(80, 24)),
        })
        .await
        .unwrap();
    client_a
        .send_credit(sid_a, att_a.attachment_id, 64 * 1024)
        .unwrap();
    let lease_a = client_a
        .acquire_writer(sid_a, att_a.attachment_id, None, None)
        .await
        .unwrap();

    let (sid_b, att_b, _rx_b) = client_b
        .attach(Attach {
            session_id: created1.session_id,
            session_epoch: created1.session_epoch,
            resume_cursor: Some(Cursor::ZERO),
            baseline_kind: BaselineKind::Initial,
            baseline_geometry: Some(Geometry::new(80, 24)),
        })
        .await
        .unwrap();
    client_b
        .send_credit(sid_b, att_b.attachment_id, 64 * 1024)
        .unwrap();

    // Cross-client without token -> WriterBusy
    let busy = client_b
        .acquire_writer(sid_b, att_b.attachment_id, None, None)
        .await
        .unwrap_err();
    assert!(matches!(
        busy,
        ClientError::Remote(ref e) if e.code == ErrorCode::WriterBusy
    ));

    // Same-instance fast reconnect self-takeover with (prev_control_epoch, takeover_token)
    let lease_b = client_b
        .acquire_writer(
            sid_b,
            att_b.attachment_id,
            Some(lease_a.control_epoch.value()),
            Some(lease_a.takeover_token.clone()),
        )
        .await
        .unwrap();
    assert_eq!(
        lease_b.control_epoch.value(),
        lease_a.control_epoch.value() + 1
    );

    // Bridge A MUST receive async REVOKED(SelfTakeover)
    let mut got_self_takeover_revoke = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(Some(ev)) = tokio::time::timeout(Duration::from_millis(100), rx_a.recv()).await {
            if let StreamEvent::Revoked(r) = ev {
                assert_eq!(r.reason, RevokeReason::SelfTakeover);
                got_self_takeover_revoke = true;
                break;
            }
        }
    }
    assert!(
        got_self_takeover_revoke,
        "Bridge A must receive REVOKED(SelfTakeover)"
    );

    // 3. Overflow the 2 KiB ring with 8 KiB of shell output, then attach at Cursor::ZERO -> explicit REPLAY_GAP!
    client_b
        .send_input(
            sid_b,
            att_b.attachment_id,
            lease_b.control_epoch.value(),
            1,
            b"head -c 8192 /dev/zero | tr '\\0' 'Z'; echo DONE_FLOOD\n".to_vec(),
        )
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;

    let (sid_gap, att_gap, mut rx_gap) = client_b
        .attach(Attach {
            session_id: created1.session_id,
            session_epoch: created1.session_epoch,
            resume_cursor: Some(Cursor::ZERO),
            baseline_kind: BaselineKind::Initial,
            baseline_geometry: Some(Geometry::new(80, 24)),
        })
        .await
        .unwrap();
    let ev = tokio::time::timeout(Duration::from_secs(2), rx_gap.recv())
        .await
        .unwrap()
        .unwrap();
    match ev {
        StreamEvent::ReplayGap(g) => {
            assert_eq!(g.reason, GapReason::EvictedFromRing);
            assert!(g.retained_from.byte() > 0);
        }
        other => panic!("expected REPLAY_GAP on evicted cursor, got {other:?}"),
    }

    // Attempting ACQUIRE_WRITER on gapped stream MUST fail with StateBaselineRequired
    let gap_write_err = client_b
        .acquire_writer(sid_gap, att_gap.attachment_id, None, None)
        .await
        .unwrap_err();
    assert!(matches!(
        gap_write_err,
        ClientError::Remote(ref e) if e.code == ErrorCode::StateBaselineRequired
    ));

    daemon.shutdown().await;
}

#[tokio::test]
async fn t16_ipc_rejects_symlink_and_insecure_permissions() {
    let tmp = TempDir::new().unwrap();

    // Symlink rejected
    let real_dir = tmp.path().join("real");
    std::fs::create_dir(&real_dir).unwrap();
    std::fs::set_permissions(&real_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    let link_dir = tmp.path().join("link");
    symlink(&real_dir, &link_dir).unwrap();
    assert!(matches!(
        ensure_private_runtime_dir(&link_dir),
        Err(IpcError::SymlinkRejected(_))
    ));

    // Group/world-accessible dir (0755) rejected
    let bad_dir = tmp.path().join("world_readable");
    std::fs::create_dir(&bad_dir).unwrap();
    std::fs::set_permissions(&bad_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(matches!(
        ensure_private_runtime_dir(&bad_dir),
        Err(IpcError::InsecurePermissions { .. })
    ));
}

/// 让服务端下一次写入稳定地返回 BrokenPipe，读方向仍保持连接。
/// 无接管令牌的另一个客户端必须在桥退出后立即拿到写权，不等 15 秒租约。
#[tokio::test]
async fn broken_bridge_output_releases_writer_without_killing_pty() {
    let daemon = spawn_session_manager(DaemonConfig {
        shell_override: Some(("/bin/sh".into(), vec![])),
        ..Default::default()
    });
    let (client_tx, server_rx) = tokio::io::duplex(65536);
    let (server_tx, mut relay_rx) = tokio::io::duplex(65536);
    let (mut relay_tx, client_rx) = tokio::io::duplex(65536);
    let (cut, mut stop) = tokio::sync::oneshot::channel::<()>();
    let relay = tokio::spawn(async move {
        tokio::select! {
            _ = &mut stop => {},
            _ = tokio::io::copy(&mut relay_rx, &mut relay_tx) => panic!("premature bridge close"),
        }
        relay_tx
    });
    let bridge = tokio::spawn(serve_bridge_connection(
        server_rx,
        server_tx,
        daemon.clone(),
    ));
    let client = BridgeClient::connect(client_rx, client_tx, Duration::from_secs(5))
        .await
        .unwrap();
    let geometry = Geometry::new(80, 24);
    let created = client
        .create(
            Id128::random(),
            "broken-output",
            geometry,
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    let req = Attach {
        session_id: created.session_id,
        session_epoch: created.session_epoch,
        resume_cursor: Some(Cursor::ZERO),
        baseline_kind: BaselineKind::Initial,
        baseline_geometry: Some(geometry),
    };
    let (sid, first, _rx) = client.attach(req.clone()).await.unwrap();
    let lease = client
        .acquire_writer(sid, first.attachment_id, None, None)
        .await
        .unwrap();
    let other = daemon.attach(req).await.unwrap();
    let acquire = || {
        daemon.acquire_writer(
            created.session_id,
            created.session_epoch,
            other.attached.attachment_id,
            None,
            None,
        )
    };
    assert_eq!(
        acquire().await.unwrap_err().into_payload().code,
        ErrorCode::WriterBusy
    );
    cut.send(()).unwrap();
    let _keep_open = relay.await.unwrap();
    client.send_credit(sid, first.attachment_id, 65536).unwrap();
    // 不依赖 shell 启动时是否有提示符，LIST 一定需要返回响应。
    let request = tokio::spawn(async move { client.list().await });
    let error = tokio::time::timeout(Duration::from_secs(2), bridge)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    request.abort();
    assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
    let new_lease = acquire().await.unwrap();
    assert!(new_lease.control_epoch > lease.control_epoch.value());
    assert_eq!(daemon.live_session_count().await, 1);
    daemon.shutdown().await;
}

#[tokio::test]
async fn t22_multistream_isolation_and_mobile_credit_zero_silence() {
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 512 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });

    let (a, b) = tokio::io::duplex(256 * 1024);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let daemon_for_bridge = daemon.clone();
    tokio::spawn(async move {
        let _ = serve_bridge_connection(br, bw, daemon_for_bridge).await;
    });
    let client = BridgeClient::connect(ar, aw, Duration::from_secs(5))
        .await
        .unwrap();

    // Create 5 sessions on 1 single bridge:
    // Stream 1 = noisy producer, Streams 2..4 = interactive, Stream 5 = credit=0 muted (mobile background)
    let mut sessions = Vec::new();
    for i in 0..5 {
        let c = client
            .create(
                Id128::random(),
                format!("mux-{i}"),
                Geometry::new(80, 24),
                TerminalProfile::default(),
            )
            .await
            .unwrap();
        let (sid, att, rx) = client
            .attach(Attach {
                session_id: c.session_id,
                session_epoch: c.session_epoch,
                resume_cursor: Some(Cursor::ZERO),
                baseline_kind: BaselineKind::Initial,
                baseline_geometry: Some(Geometry::new(80, 24)),
            })
            .await
            .unwrap();
        // Stream 5 stays at credit = 0 (mobile background silence!)
        if i < 4 {
            client
                .send_credit(sid, att.attachment_id, 64 * 1024)
                .unwrap();
        } else {
            client.send_credit(sid, att.attachment_id, 0).unwrap();
        }
        let lease = client
            .acquire_writer(sid, att.attachment_id, None, None)
            .await
            .unwrap();
        sessions.push((c, sid, att, lease, rx));
    }

    // Flood stream 1 with ~200 KiB
    client
        .send_input(
            sessions[0].1,
            sessions[0].2.attachment_id,
            sessions[0].3.control_epoch.value(),
            1,
            b"head -c 200000 /dev/zero | tr '\\0' 'F'\n".to_vec(),
        )
        .await
        .unwrap();

    // Send output on muted stream 5 while credit == 0
    client
        .send_input(
            sessions[4].1,
            sessions[4].2.attachment_id,
            sessions[4].3.control_epoch.value(),
            1,
            b"echo MUTED_BUFFERED_OK\n".to_vec(),
        )
        .await
        .unwrap();

    // Interactive streams 2..4 must still echo promptly over the SAME bridge!
    for idx in 1..4 {
        let marker = format!("INTERACTIVE_OK_{idx}");
        let cmd = format!("echo {marker}\n");
        client
            .send_input(
                sessions[idx].1,
                sessions[idx].2.attachment_id,
                sessions[idx].3.control_epoch.value(),
                1,
                cmd.into_bytes(),
            )
            .await
            .unwrap();

        let mut credit = 64 * 1024u64;
        let mut cursor = Cursor::ZERO;
        let mut out = Vec::new();
        let sid_i = sessions[idx].1;
        let att_i = sessions[idx].2.attachment_id;
        collect_until_contains(
            &mut sessions[idx].4,
            &client,
            sid_i,
            att_i,
            &marker,
            &mut credit,
            &mut cursor,
            &mut out,
            Duration::from_secs(5),
        )
        .await;
    }

    // Bridge is still alive (ping succeeds) despite stream 5 staying at credit = 0!
    let _ = client.ping().await.unwrap();

    // Build a deterministic backlog larger than one pump batch, then unmute with
    // one credit grant. No ACK, follow-up credit, PTY write or ping may be needed.
    let (_, sid, att, lease, rx) = &mut sessions[4];
    for cols in 90..125 {
        assert!(
            client
                .resize(
                    *sid,
                    att.attachment_id,
                    lease.control_epoch.value(),
                    Geometry::new(cols, 24)
                )
                .await
                .unwrap()
                .changed
        );
    }
    client
        .send_credit(*sid, att.attachment_id, 64 * 1024)
        .unwrap();
    let mut output = Vec::new();
    let mut resizes = 0;
    tokio::time::timeout(Duration::from_secs(5), async {
        while resizes < 35 || !String::from_utf8_lossy(&output).contains("MUTED_BUFFERED_OK") {
            match rx.recv().await.unwrap() {
                StreamEvent::ResizeEvent { .. } => resizes += 1,
                StreamEvent::Data { payload, .. } => output.extend_from_slice(&payload.data),
                _ => (),
            }
        }
    })
    .await
    .expect("buffered stream stalled after one pump batch");

    daemon.shutdown().await;
}
