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
