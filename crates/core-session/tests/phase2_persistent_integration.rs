#![cfg(unix)]

use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use core_session::persistent::{PersistentBridgeRegistry, ReliableScreenConsumer};
use remote_daemon::bridge::serve_bridge_connection;
use remote_daemon::manager::{spawn_session_manager, DaemonConfig, DaemonHandle};
use remote_protocol::client::BridgeClient;
use remote_protocol::id::{Cursor, Geometry, Id128};
use remote_protocol::messages::{BaselineKind, TerminalProfile, TerminationPolicy};
use session_api::PersistentResumeQuality;
use term_core::{NotificationSource, Screen, ScreenConfig};
use transport_ssh::BridgeKey;

async fn connect_in_process_bridge(daemon: DaemonHandle) -> Arc<BridgeClient> {
    let (a, b) = tokio::io::duplex(128 * 1024);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    tokio::spawn(async move {
        let _ = serve_bridge_connection(br, bw, daemon).await;
    });
    Arc::new(
        BridgeClient::connect(ar, aw, Duration::from_secs(5))
            .await
            .expect("bridge handshake"),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_attach_preserves_wire_order() {
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 512 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });
    let client = connect_in_process_bridge(daemon).await;
    let session = client
        .create(
            Id128::random(),
            "concurrent",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    for _ in 0..8 {
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..8 {
            let client = Arc::clone(&client);
            tasks.spawn(async move {
                let (id, att, _rx) = client
                    .attach(remote_protocol::messages::Attach {
                        session_id: session.session_id,
                        session_epoch: session.session_epoch,
                        resume_cursor: Some(Cursor::ZERO),
                        baseline_kind: BaselineKind::Initial,
                        baseline_geometry: Some(Geometry::new(80, 24)),
                    })
                    .await
                    .unwrap();
                client.detach(id, att.attachment_id).await.unwrap();
            });
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap();
        }
    }
    client.ping().await.unwrap();
    PersistentBridgeRegistry::new()
        .terminate_session(
            &client,
            session.session_id,
            session.session_epoch,
            TerminationPolicy::ForceKill,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn phase2_reliable_screen_consumer_t12_no_dup_notices_and_self_takeover() {
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 512 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });

    let registry = PersistentBridgeRegistry::new();
    let key = BridgeKey::new(
        "gpu-01.internal",
        22,
        "alice",
        "SHA256:fp-test",
        "vault-key:k1",
        vec![],
        "forward:none",
        "default",
        "desktop-1",
    );

    // Bridge #1 connected and registered under exact BridgeKey
    let client1 = connect_in_process_bridge(daemon.clone()).await;
    registry.insert_bridge(key.clone(), Arc::clone(&client1));
    let stale = connect_in_process_bridge(daemon.clone()).await;
    registry.evict_bridge_if_same(&key, &stale);
    assert!(Arc::ptr_eq(
        &registry.get_live_bridge(&key).unwrap(),
        &client1
    ));
    registry.evict_bridge_if_same(&key, &client1);
    assert!(registry.get_live_bridge(&key).is_none());
    registry.insert_bridge(key.clone(), Arc::clone(&client1));
    assert!(registry.get_live_bridge(&key).is_some());

    let created = client1
        .create(
            Id128::random(),
            "claude-dev",
            Geometry::new(100, 30),
            TerminalProfile::default(),
        )
        .await
        .unwrap();

    let screen = Arc::new(StdMutex::new(Screen::new(ScreenConfig {
        cols: 100,
        rows: 30,
        ..ScreenConfig::default()
    })));

    let mut consumer1 = ReliableScreenConsumer::attach(
        Arc::clone(&client1),
        created.session_id,
        created.session_epoch,
        Some(Cursor::ZERO),
        BaselineKind::Initial,
        Some(Geometry::new(100, 30)),
    )
    .await
    .unwrap();

    let report1 = consumer1
        .complete_initial_replay(&screen, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(report1.quality, PersistentResumeQuality::ExactWarm);

    // Acquire writer via registry (stores memory-only takeover_token)
    let lease1 = registry
        .acquire_writer_with_self_takeover(
            &client1,
            consumer1.stream_id(),
            created.session_id,
            created.session_epoch,
            consumer1.attachment_id(),
        )
        .await
        .unwrap();

    // Emit a live OSC 777 notification + marker line from shell
    // (split LIVE + _OK in printf args so PTY command echo doesn't match prematurely)
    client1
        .send_input(
            consumer1.stream_id(),
            consumer1.attachment_id(),
            lease1.control_epoch.value(),
            1,
            b"printf '\\033]777;notify;Claude Code;Task finished\\007%s%s\\n' LIVE _OK\n".to_vec(),
        )
        .await
        .unwrap();

    // Pump live events until `LIVE_OK` lands in term-core::Screen (wall-clock deadline,
    // since interactive sh/readline may emit per-character echo frames).
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut saw_marker = false;
    while std::time::Instant::now() < deadline {
        let _ = consumer1
            .step_live(&screen, Duration::from_millis(100))
            .await
            .unwrap();
        let text = screen.lock().unwrap().snapshot_text();
        if text.contains("LIVE_OK") {
            saw_marker = true;
            break;
        }
    }
    assert!(
        saw_marker,
        "timed out waiting for LIVE_OK; screen=\n{:?}",
        screen.lock().unwrap().snapshot_text()
    );

    // Live OSC 777 notification MUST be delivered to term-core!
    let live_notices = screen.lock().unwrap().drain_notifications();
    assert!(
        live_notices.iter().any(|n| {
            n.source == NotificationSource::Osc777
                && n.title.as_deref() == Some("Claude Code")
                && n.body == "Task finished"
        }),
        "expected live OSC 777 notice, got {live_notices:?}; screen=\n{:?}",
        screen.lock().unwrap().snapshot_text()
    );

    // Simulate fast reconnect on Bridge #2 while Bridge #1 is still lingering (not yet detached)
    // AND verify T12: replaying from Cursor::ZERO into a fresh Screen emits ZERO duplicate historical notifications!
    let client2 = connect_in_process_bridge(daemon.clone()).await;
    let replay_screen = Arc::new(StdMutex::new(Screen::new(ScreenConfig {
        cols: 100,
        rows: 30,
        ..ScreenConfig::default()
    })));
    let mut consumer2 = ReliableScreenConsumer::attach(
        Arc::clone(&client2),
        created.session_id,
        created.session_epoch,
        Some(Cursor::ZERO),
        BaselineKind::Initial,
        Some(Geometry::new(100, 30)),
    )
    .await
    .unwrap();

    let report2 = consumer2
        .complete_initial_replay(&replay_screen, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(report2.quality, PersistentResumeQuality::ExactWarm);
    assert!(report2.replayed_bytes > 0);
    assert!(replay_screen
        .lock()
        .unwrap()
        .snapshot_text()
        .contains("LIVE_OK"));

    // T12 HARD INVARIANT: historical replay MUST NOT re-fire OSC 777 notification!
    let replay_notices = replay_screen.lock().unwrap().drain_notifications();
    assert!(
        replay_notices.is_empty(),
        "historical replay must suppress duplicate OSC 777 notifications, got {replay_notices:?}"
    );

    // Same-instance fast reconnect self-takeover succeeds immediately (no 15s wait!)
    let lease2 = registry
        .acquire_writer_with_self_takeover(
            &client2,
            consumer2.stream_id(),
            created.session_id,
            created.session_epoch,
            consumer2.attachment_id(),
        )
        .await
        .unwrap();
    assert_eq!(
        lease2.control_epoch.value(),
        lease1.control_epoch.value() + 1
    );

    // Clean terminate clears cached takeover_token
    let tr = registry
        .terminate_session(
            &client2,
            created.session_id,
            created.session_epoch,
            TerminationPolicy::GracefulThenKill,
        )
        .await
        .unwrap();
    assert_eq!(
        tr.outcome,
        remote_protocol::messages::TerminateOutcome::Accepted
    );

    daemon.shutdown().await;
}

#[tokio::test]
async fn route_b_wire_snapshot_recovers_overnight_gap_tui_and_resumes_live_stream() {
    // Small ring buffer (64 KiB) so flooding >128 KiB guarantees REPLAY_GAP (EvictedFromRing).
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 64 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });

    let registry = PersistentBridgeRegistry::new();
    let client1 = connect_in_process_bridge(daemon.clone()).await;
    assert!(
        client1.supports_remote_screen(),
        "remote_screen_v1 should be negotiated by default after G1"
    );

    let created = client1
        .create(
            Id128::random(),
            "claude-overnight",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap();

    let screen1 = Arc::new(StdMutex::new(Screen::new(ScreenConfig {
        cols: 80,
        rows: 24,
        ..ScreenConfig::default()
    })));
    let mut consumer1 = ReliableScreenConsumer::attach(
        Arc::clone(&client1),
        created.session_id,
        created.session_epoch,
        Some(Cursor::ZERO),
        BaselineKind::Initial,
        Some(Geometry::new(80, 24)),
    )
    .await
    .unwrap();
    let r1 = consumer1
        .complete_initial_replay(&screen1, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(r1.quality, PersistentResumeQuality::ExactWarm);

    let lease1 = registry
        .acquire_writer_with_self_takeover(
            &client1,
            consumer1.stream_id(),
            created.session_id,
            created.session_epoch,
            consumer1.attachment_id(),
        )
        .await
        .unwrap();

    // 1. Flood >128 KiB on primary screen (evicts ring), print recognizable primary anchor,
    //    then enter alt-screen TUI (Claude Code-style panel) and emit marker.
    //    Split marker strings across printf args so PTY command echo never matches prematurely.
    let cmd = concat!(
        "i=0; while [ $i -lt 1600 ]; do printf 'LOG_LINE_%04d_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX\\n' $i; i=$((i+1)); done; ",
        "printf '\\033[2J\\033[H%s%s\\n' PRIMARY_ANCHOR _SAVED; ",
        "printf '\\033[?1049h\\033[2J\\033[1;1H\\033[1;32m%s%s\\033[0m\\033[3;1HStatus: %s' CLAUDE_TUI_ LIVE_PANEL RUNNING; ",
        "printf '\\033]777;notify;Old;ShouldSuppress\\007'\n"
    );
    client1
        .send_input(
            consumer1.stream_id(),
            consumer1.attachment_id(),
            lease1.control_epoch.value(),
            1,
            cmd.as_bytes().to_vec(),
        )
        .await
        .unwrap();

    // Wait until alt-screen panel lands on consumer1 (confirming remote daemon processed everything).
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut saw_tui = false;
    while std::time::Instant::now() < deadline {
        let _ = consumer1
            .step_live(&screen1, Duration::from_millis(100))
            .await;
        if screen1
            .lock()
            .unwrap()
            .snapshot_text()
            .contains("CLAUDE_TUI_LIVE_PANEL")
        {
            saw_tui = true;
            break;
        }
    }
    assert!(saw_tui, "initial consumer should observe TUI panel");

    // 2. Simulate overnight cold reconnect on a brand-new bridge requesting evicted cursor (0, 0).
    drop(consumer1);
    drop(client1);

    let client2 = connect_in_process_bridge(daemon.clone()).await;
    let cold_screen = Arc::new(StdMutex::new(Screen::new(ScreenConfig {
        cols: 80,
        rows: 24,
        ..ScreenConfig::default()
    })));
    let mut consumer2 = ReliableScreenConsumer::attach(
        Arc::clone(&client2),
        created.session_id,
        created.session_epoch,
        Some(Cursor::ZERO),
        BaselineKind::Initial,
        Some(Geometry::new(80, 24)),
    )
    .await
    .unwrap();

    let report2 = consumer2
        .complete_initial_replay(&cold_screen, Duration::from_secs(5))
        .await
        .unwrap();
    assert_eq!(
        report2.quality,
        PersistentResumeQuality::RemoteAuthoritativeSnapshot,
        "ring eviction with remote_screen_v1 must auto-recover via Route B snapshot: {report2:?}"
    );
    let snap_text = cold_screen.lock().unwrap().snapshot_text();
    assert!(
        snap_text.contains("CLAUDE_TUI_LIVE_PANEL") && snap_text.contains("Status: RUNNING"),
        "cold client must immediately display full alt-screen TUI: {snap_text:?}"
    );
    assert!(
        cold_screen.lock().unwrap().alt_screen(),
        "alt_screen mode must be restored"
    );

    // 3. After Route B snapshot clears gap, client can immediately acquire writer and stream live!
    let lease2 = registry
        .acquire_writer_with_self_takeover(
            &client2,
            consumer2.stream_id(),
            created.session_id,
            created.session_epoch,
            consumer2.attachment_id(),
        )
        .await
        .expect("writer lease must be acquirable immediately after Route B snapshot");

    // Exit alt-screen and emit a live post-cutover marker to prove primary screen + live stream continuity!
    client2
        .send_input(
            consumer2.stream_id(),
            consumer2.attachment_id(),
            lease2.control_epoch.value(),
            1,
            b"printf '\\033[?1049l%s%s\\n' POST_SNAP _LIVE\n".to_vec(),
        )
        .await
        .unwrap();

    let live_deadline = std::time::Instant::now() + Duration::from_secs(5);
    let mut saw_post = false;
    while std::time::Instant::now() < live_deadline {
        let _ = consumer2
            .step_live(&cold_screen, Duration::from_millis(100))
            .await;
        let txt = cold_screen.lock().unwrap().snapshot_text();
        if txt.contains("POST_SNAP_LIVE") {
            saw_post = true;
            assert!(
                txt.contains("PRIMARY_ANCHOR_SAVED"),
                "exiting alt-screen after Route B snapshot must restore pre-TUI primary screen: {txt:?}"
            );
            break;
        }
    }
    assert!(
        saw_post,
        "live streaming must seamlessly continue from exact snapshot cutover"
    );

    daemon.shutdown().await;
}

#[tokio::test]
async fn session_manager_persistent_channel_lifecycle_detach_keeps_pty_alive() {
    use core_session::persistent_channel::{BridgeReconnectFn, PersistentChannelHandle};
    use core_session::SessionManager;
    use session_api::transport::ChannelHandle;
    use session_api::{Actor, AuthType, Host, SessionApi, SessionState};
    use tinyssh_platform_api::{NoLocalTerminal, Platform, SecretStore};

    struct TestSecrets;
    impl SecretStore for TestSecrets {
        fn load_or_create_master_key(&self) -> session_api::Result<zeroize::Zeroizing<[u8; 32]>> {
            Ok(zeroize::Zeroizing::new([0x42u8; 32]))
        }
    }

    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 512 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });

    let tmp = tempfile::tempdir().unwrap();
    let platform = Platform::new(Arc::new(TestSecrets), Arc::new(NoLocalTerminal));
    let mgr = SessionManager::open_with(&tmp.path().join("tinyssh.db"), platform).unwrap();
    let actor = Actor::Human;

    let client1 = connect_in_process_bridge(daemon.clone()).await;
    let created = client1
        .create(
            Id128::random(),
            "mgr-persist",
            Geometry::new(100, 30),
            TerminalProfile::default(),
        )
        .await
        .unwrap();

    let daemon_reconn = daemon.clone();
    let reconnect_fn: BridgeReconnectFn = Arc::new(move || {
        let d = daemon_reconn.clone();
        Box::pin(async move { Ok(connect_in_process_bridge(d).await) })
    });

    let ch = PersistentChannelHandle::attach_from_client(
        None,
        client1,
        Arc::clone(&mgr.persistent),
        Some(reconnect_fn),
        created.session_id,
        created.session_epoch,
        Some(Cursor::ZERO),
        BaselineKind::Initial,
        Geometry::new(100, 30),
    )
    .await
    .unwrap();

    let host = Host {
        id: "host-persist-1".into(),
        name: "gpu-persist".into(),
        address: "10.0.0.10".into(),
        port: 22,
        username: "alice".into(),
        auth_type: AuthType::Agent,
        identity_id: None,
        tags: vec![],
        fingerprint: Some("SHA256:test".into()),
        shell_integration: Some(true),
        charset: Default::default(),
        jump_host_id: None,
        startup_command: None,
    };

    let sid = mgr
        .register_persistent_channel(host, Arc::clone(&ch))
        .await
        .unwrap();

    let identity = mgr
        .list_sessions(&actor)
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == sid)
        .unwrap()
        .persistent
        .unwrap();
    assert_eq!(
        identity,
        [ch.session_id().to_hex(), ch.session_epoch().to_hex()]
    );
    assert!(mgr
        .terminate_attached_session(&sid, &identity[0], "stale-epoch")
        .await
        .is_err());
    assert_eq!(daemon.live_session_count().await, 1);

    // 1. Send keys via SessionApi -> lands in remote PTY -> read_screen observes output!
    mgr.send_keys(
        &actor,
        sid.clone(),
        "printf '%s%s\\n' MGR_PERSIST _READY\n".into(),
    )
    .await
    .unwrap();

    let dl = std::time::Instant::now() + Duration::from_secs(5);
    let mut saw_ready = false;
    while std::time::Instant::now() < dl {
        let snap = mgr.read_screen(&actor, sid.clone()).await.unwrap();
        if snap.text.contains("MGR_PERSIST_READY") {
            saw_ready = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        saw_ready,
        "SessionManager read_screen must receive persistent PTY output"
    );

    // 2. Explicit reconnect via PersistentChannelHandle keeps session Connected & writable!
    for _ in 0..3 {
        ch.reconnect().await.unwrap();
        tokio::task::yield_now().await;
        assert!(ch.is_alive().await);
    }
    mgr.send_keys(
        &actor,
        sid.clone(),
        "printf '%s%s\\n' AFTER_RECONN _OK\n".into(),
    )
    .await
    .unwrap();

    let dl2 = std::time::Instant::now() + Duration::from_secs(5);
    let mut saw_after = false;
    while std::time::Instant::now() < dl2 {
        let snap = mgr.read_screen(&actor, sid.clone()).await.unwrap();
        if snap.text.contains("AFTER_RECONN_OK") {
            saw_after = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(saw_after, "output must continue after persistent reconnect");

    let sessions = mgr.list_sessions(&actor).await.unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].state, SessionState::Connected);

    // 自动重连要保留接收器切换期间的历史输出，并且只分发实时通知。
    let mut notices = mgr.center.notice_tx.subscribe();
    ch.write(b"sleep 0.2; printf 'DURING_%s\\n\\033]9;OLD\\007' LOSS\n")
        .await
        .unwrap();
    ch.close().await.unwrap();
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if ch.is_alive().await
                && mgr
                    .read_screen(&actor, sid.clone())
                    .await
                    .unwrap()
                    .text
                    .contains("DURING_LOSS")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .expect("断线期间的输出须实际到达屏幕");
    ch.write(b"printf '\\033]9;NEW\\007'\n").await.unwrap();
    let notice = tokio::time::timeout(Duration::from_secs(3), notices.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(notice.body, "NEW");

    // 3. Closing the local tab sends DETACH ONLY — remote PTY keeps running!
    mgr.close_session(&actor, sid).await.unwrap();
    assert_eq!(
        daemon.live_session_count().await,
        1,
        "closing a persistent tab must DETACH, never terminate the remote PTY"
    );

    // 4. Explicit terminate_persistent kills the remote PTY cleanly.
    ch.terminate_persistent(false).await.unwrap();
    let dl3 = std::time::Instant::now() + Duration::from_secs(3);
    while std::time::Instant::now() < dl3 && daemon.live_session_count().await > 0 {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(daemon.live_session_count().await, 0);

    daemon.shutdown().await;
}

#[tokio::test]
async fn cold_attach_keeps_more_than_four_mib() {
    use core_session::persistent_channel::PersistentChannelHandle;
    use session_api::transport::ChannelHandle;
    let daemon = spawn_session_manager(DaemonConfig {
        shell_override: Some(("/bin/sh".into(), vec![])),
        ..DaemonConfig::default()
    });
    let client = connect_in_process_bridge(daemon.clone()).await;
    let geom = Geometry::new(80, 24);
    let created = client
        .create(
            Id128::random(),
            "cold-history",
            geom,
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    let registry = Arc::new(PersistentBridgeRegistry::new());
    let attach = || {
        PersistentChannelHandle::attach_from_client(
            None,
            client.clone(),
            registry.clone(),
            None,
            created.session_id,
            created.session_epoch,
            None,
            BaselineKind::None,
            geom,
        )
    };
    let ch = attach().await.unwrap();
    let mut rx = ch.subscribe_output();
    ch.write(
        b"printf 'START_%s\\n' HISTORY; head -c 5242880 /dev/zero; printf 'END_%s\\n' HISTORY\n",
    )
    .await
    .unwrap();
    let mut bytes = Vec::new();
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            bytes.extend(rx.recv().await.unwrap());
            if bytes[bytes.len().saturating_sub(128)..]
                .windows(11)
                .any(|s| s == b"END_HISTORY")
            {
                break;
            }
        }
    })
    .await
    .unwrap();
    ch.close().await.unwrap();
    let cold = attach().await.unwrap();
    let report = cold.persistent_resume_report().unwrap();
    assert_eq!(report.quality, PersistentResumeQuality::ExactWarm);
    let output = cold.subscribe_output().try_recv().unwrap();
    assert_eq!(output.len() as u64, report.replayed_bytes);
    assert!(output.starts_with(&bytes));
    cold.terminate_persistent(true).await.unwrap();
}

#[tokio::test]
async fn peer_eof_rejects_requests_and_exited_sessions_are_listed_once() {
    let daemon = spawn_session_manager(DaemonConfig {
        shell_override: Some(("/bin/sh".into(), vec!["-c".into(), "exit 0".into()])),
        ..DaemonConfig::default()
    });
    let (a, b) = tokio::io::duplex(128 * 1024);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let bridge = tokio::spawn(serve_bridge_connection(br, bw, daemon.clone()));
    let client = BridgeClient::connect(ar, aw, Duration::from_secs(3))
        .await
        .unwrap();
    client
        .create(
            Id128::random(),
            "short",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(4), async {
        while daemon.live_session_count().await != 0 {
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(client.list().await.unwrap().entries.len(), 1);
    bridge.abort();
    tokio::time::timeout(Duration::from_secs(2), async {
        while !client.is_closed() {
            tokio::task::yield_now().await;
        }
        assert!(client.ping().await.is_err());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn late_writer_acquisition_renews_past_original_ttl() {
    use core_session::persistent_channel::PersistentChannelHandle;
    use session_api::transport::ChannelHandle;
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 512 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });
    let client = connect_in_process_bridge(daemon.clone()).await;
    let geometry = Geometry::new(80, 24);
    let created = client
        .create(
            Id128::random(),
            "late-writer",
            geometry,
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    let attach = |client| {
        PersistentChannelHandle::attach_from_client(
            None,
            client,
            Arc::new(PersistentBridgeRegistry::new()),
            None,
            created.session_id,
            created.session_epoch,
            Some(Cursor::ZERO),
            BaselineKind::Initial,
            geometry,
        )
    };
    let first = attach(client).await.unwrap();
    let second = attach(connect_in_process_bridge(daemon.clone()).await)
        .await
        .unwrap();
    assert!(second.persistent_read_only());
    first.close().await.unwrap();
    second.write(b"true\n").await.unwrap();
    assert!(!second.persistent_read_only());
    tokio::time::sleep(Duration::from_secs(16)).await;
    second.write(b"true\n").await.unwrap();
    second.close().await.unwrap();
    daemon.shutdown().await;
}

#[tokio::test]
async fn explicit_acquire_persistent_writer_distinguishes_busy_and_takeover() {
    use core_session::persistent_channel::PersistentChannelHandle;
    use session_api::transport::ChannelHandle;
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 512 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });
    let client = connect_in_process_bridge(daemon.clone()).await;
    let geometry = Geometry::new(80, 24);
    let created = client
        .create(
            Id128::random(),
            "observe-to-control",
            geometry,
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    let attach = |client| {
        PersistentChannelHandle::attach_from_client(
            None,
            client,
            Arc::new(PersistentBridgeRegistry::new()),
            None,
            created.session_id,
            created.session_epoch,
            Some(Cursor::ZERO),
            BaselineKind::Initial,
            geometry,
        )
    };
    let first = attach(client).await.unwrap();
    let second = attach(connect_in_process_bridge(daemon.clone()).await)
        .await
        .unwrap();
    assert!(!first.persistent_read_only());
    assert!(second.persistent_read_only());

    // First client still holds control: explicit acquire reports busy (false) without error.
    assert!(!second.acquire_persistent_writer().await.unwrap());
    assert!(second.persistent_read_only());

    // After first detaches, second explicitly takes control and syncs geometry.
    second.resize(110, 34).await.unwrap();
    first.close().await.unwrap();
    assert!(second.acquire_persistent_writer().await.unwrap());
    assert!(!second.persistent_read_only());
    second.write(b"true\n").await.unwrap();

    // Idempotent when already writer.
    assert!(second.acquire_persistent_writer().await.unwrap());
    second.close().await.unwrap();
    daemon.shutdown().await;
}
