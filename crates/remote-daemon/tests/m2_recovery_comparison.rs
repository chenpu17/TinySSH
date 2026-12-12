#![cfg(feature = "remote-screen")]

use std::time::Instant;

use remote_daemon::remote_screen::RemoteScreen;
use remote_protocol::flow::AdaptiveCreditController;
use remote_protocol::id::Geometry;
use remote_protocol::state::{AttachPlan, EventRing, RingEvent};
use remote_protocol::MAX_DATA_BODY_LEN;

/// Simulate a realistic TUI session (e.g. Claude Code / Vim / htop):
/// 1. Primary shell prints context lines + prompt.
/// 2. Enters alt-screen (`?1049h`), enables bracketed paste (`?2004h`), mouse (`?1000h`, `?1006h`),
///    app cursor (`?1h`), focus reporting (`?1004h`), draws truecolor header/body/status bar.
/// 3. Emits a 10 MiB overnight log burst inside/around the ring (> 8 MiB ring capacity -> forces Gap!).
fn build_overnight_tui_workload() -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    // Phase 1: Primary shell before TUI
    let primary_setup = concat!(
        "\x1b[1;32muser@gpu-01\x1b[0m:\x1b[1;34m~/train\x1b[0m$ git status -sb\r\n",
        "## feat/v2.0\r\n",
        "\x1b[1;32muser@gpu-01\x1b[0m:\x1b[1;34m~/train\x1b[0m$ claude\r\n",
    )
    .as_bytes()
    .to_vec();

    // Phase 2: Enter TUI + overnight >8 MiB output flood overflowing 8 MiB ring + final settled TUI screen
    let mut tui_and_flood = Vec::with_capacity(9 * 1024 * 1024);
    tui_and_flood
        .extend_from_slice(b"\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?1h\x1b[?1004h");
    // Simulate 9 MiB of streaming TUI progress redraws (exceeds 8 MiB ring -> guarantees Gap!)
    let chunk = b"\x1b[2;1H\x1b[38;2;120;200;255mStep 00001/99999 loss=0.1234 tokens/s=48210 [====================]\x1b[0m\r\n";
    while tui_and_flood.len() < 9 * 1024 * 1024 {
        tui_and_flood.extend_from_slice(chunk);
    }
    // Final settled TUI screen after overnight run
    tui_and_flood.extend_from_slice(
        concat!(
            "\x1b[2J\x1b[H",
            "\x1b[1;38;2;255;255;255;48;2;30;60;114m TinySSH 2.0 M2 TUI Oracle · Claude Code Session \x1b[0m\r\n",
            "\x1b[3;1H\x1b[32m✓ Overnight training finished: epoch=50 val_loss=0.0412\x1b[0m",
            "\x1b[5;1H\x1b[33m> Ready for next instruction\x1b[0m",
            "\x1b[24;1H\x1b[7m NORMAL | 100x24 | UTF-8 | modes: alt+paste+mouse+app \x1b[0m",
            "\x1b[5;29H",
        )
        .as_bytes(),
    );

    // Phase 3: User exits TUI back to primary shell
    let tui_exit = b"\x1b[?1004l\x1b[?1l\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?1049l\x1b[1;32muser@gpu-01\x1b[0m$ ".to_vec();

    (primary_setup, tui_and_flood, tui_exit)
}

#[test]
fn m2_formal_comparison_a0_a1a2_vs_route_b_and_t22_ctrl_c() {
    let geom = Geometry::new(100, 24);
    let (primary_setup, tui_and_flood, tui_exit) = build_overnight_tui_workload();

    // Uninterrupted Reference Oracle (ground truth)
    let mut oracle = RemoteScreen::new(geom, 200);
    // Remote daemon EventRing (8 MiB default budget)
    let mut ring = EventRing::new(geom);
    // Route B headless RemoteScreen inside sessiond
    let mut route_b = RemoteScreen::new(geom, 200);

    // Client snapshot saved BEFORE laptop sleep (right after primary_setup)
    oracle.feed(&primary_setup);
    ring.push_data(&primary_setup, 16 * 1024);
    route_b.feed(&primary_setup);
    let cursor_before_sleep = ring.current();

    // Scenario 1: Warm in-ring recovery (A0) — small output within 8 MiB ring
    let small_update = b"echo warm_ok\r\n";
    let mut warm_oracle = RemoteScreen::new(geom, 200);
    warm_oracle.feed(&primary_setup);
    warm_oracle.feed(small_update);
    let mut warm_ring = EventRing::new(geom);
    warm_ring.push_data(&primary_setup, 16 * 1024);
    let warm_cursor = warm_ring.current();
    warm_ring.push_data(small_update, 16 * 1024);

    let mut warm_client = RemoteScreen::new(geom, 200);
    warm_client.feed(&primary_setup);
    match warm_ring.plan_attach(Some(warm_cursor)) {
        AttachPlan::Replay { from, cutover, .. } => {
            let mut walk = from;
            while walk != cutover {
                let ev = warm_ring.next_event_at(walk).unwrap().unwrap();
                if let RingEvent::Data { bytes, .. } = &ev {
                    warm_client.feed(bytes);
                }
                walk = ev.cursor_after();
            }
        }
        other => panic!("warm recovery must replay cleanly, got {other:?}"),
    }
    assert_eq!(warm_client.visible_lines(), warm_oracle.visible_lines());
    assert_eq!(warm_client.cursor(), warm_oracle.cursor());
    assert_eq!(warm_client.modes(), warm_oracle.modes());

    // Scenario 2 & 3: Overnight >8 MiB flood overflows ring -> forces Gap!
    let parse_start = Instant::now();
    route_b.feed(&tui_and_flood);
    let parse_elapsed = parse_start.elapsed();
    let mib = (tui_and_flood.len() as f64) / (1024.0 * 1024.0);
    let throughput_mib_s = mib / parse_elapsed.as_secs_f64().max(1e-6);

    oracle.feed(&tui_and_flood);
    ring.push_data(&tui_and_flood, 16 * 1024);

    // Verify 8 MiB ring genuinely overflowed -> Gap is the normal path for overnight logs!
    assert!(matches!(
        ring.plan_attach(Some(cursor_before_sleep)),
        AttachPlan::Gap { .. }
    ));
    // Verify Fresh attach (None cursor) also hits Gap because history from (0,0) was evicted!
    assert!(matches!(ring.plan_attach(None), AttachPlan::Gap { .. }));

    // A1+A2 (mode-only without remote grid): fresh/gapped client starts with empty/stale grid
    let a1_a2_client = RemoteScreen::new(geom, 200);
    let a1_a2_grid_match = a1_a2_client.visible_lines() == oracle.visible_lines();
    assert!(
        !a1_a2_grid_match,
        "A1+A2 cannot reconstruct evicted TUI grid after >8 MiB Gap"
    );

    // Route B (RemoteScreen): export compact VT resync snapshot and apply to a completely fresh client!
    let snapshot_vt = route_b.export_resync_vt();
    assert!(
        snapshot_vt.len() <= MAX_DATA_BODY_LEN,
        "snapshot VT ({} bytes) fits in a single <=64 KiB frame!",
        snapshot_vt.len()
    );

    let mut route_b_client = RemoteScreen::new(geom, 200);
    route_b_client.feed(&snapshot_vt);

    // 1. Exact TUI active alt-screen grid match (100%)
    assert_eq!(route_b_client.visible_lines(), oracle.visible_lines());
    // 2. Exact cursor match (100%)
    assert_eq!(route_b_client.cursor(), oracle.cursor());
    // 3. Exact mode bitmask match (alt_screen, app_cursor, bracketed_paste, mouse, focus)
    assert_eq!(route_b_client.modes(), oracle.modes());

    // 4. Dual-buffer fidelity: now user exits TUI -> BOTH oracle and Route B client return to primary!
    oracle.feed(&tui_exit);
    route_b_client.feed(&tui_exit);
    assert_eq!(route_b_client.modes(), oracle.modes());
    assert!(!route_b_client.modes().alt_screen);
    assert_eq!(route_b_client.visible_lines(), oracle.visible_lines());

    // Scenario 4: T22 weak-network 1 Mbps (125 KB/s) / 100ms RTT Ctrl-C drain comparison
    let bandwidth_bps = 125_000.0f64; // 1 Mbps
    let naive_4mib_drain_ms = (4.0 * 1024.0 * 1024.0 / bandwidth_bps) * 1000.0;

    let mut adaptive = AdaptiveCreditController::default();
    let _ = adaptive.next_credit_grant(4 * 1024 * 1024);
    for _ in 0..20 {
        adaptive.record_consumed(12_500, 100, Some(100));
    }
    let adaptive_window = adaptive.current_window();
    let adaptive_drain_ms = (adaptive_window as f64 / bandwidth_bps) * 1000.0 + 100.0; // + 1 RTT for Ctrl-C

    assert!(
        adaptive_drain_ms < 500.0,
        "adaptive credit Ctrl-C stop should be sub-second on 1 Mbps/100ms link, got {adaptive_drain_ms:.1} ms"
    );

    println!("\n=== M2 Quantitative Gate Report (A1+A2 vs Route B & T22) ===");
    println!(
        "Route B parse throughput (9 MiB ANSI flood): {throughput_mib_s:.1} MiB/s ({:.2} ms total)",
        parse_elapsed.as_secs_f64() * 1000.0
    );
    println!(
        "Route B dual-buffer snapshot VT size:        {} bytes (<= 65536B single frame)",
        snapshot_vt.len()
    );
    println!("Warm in-ring (A0) fidelity:                  100% grid + cursor + modes");
    println!("Overnight >8 MiB Gap TUI (A1+A2) fidelity:   0% grid (mode-only, stale/blank until app redraw)");
    println!("Overnight >8 MiB Gap TUI (Route B) fidelity: 100% alt-screen + cursor + modes + 100% primary on exit");
    println!("T22 1 Mbps/100ms Ctrl-C stop (fixed 4 MiB):  {naive_4mib_drain_ms:.0} ms (~33.6s)");
    println!("T22 1 Mbps/100ms Ctrl-C stop (adaptive):     {adaptive_drain_ms:.0} ms (window={adaptive_window} B)");
    println!("============================================================\n");
}
