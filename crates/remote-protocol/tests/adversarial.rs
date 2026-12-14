use remote_protocol::flow::{AdaptiveCreditController, CreditTracker, DrrScheduler};
use remote_protocol::frame::{FrameDecoder, FrameKind, RawFrame};
use remote_protocol::id::{validate_session_name, CanonicalU64, Id128};
use remote_protocol::json_strict::validate_strict_json_object;
use remote_protocol::messages::{ErrorCode, Hello, List, Message};
use remote_protocol::preface::{AlignStatus, BoundedPrefixAligner, ServerPreface};
use remote_protocol::{
    ProtocolError, MAX_BRIDGE_OUTSTANDING_CREDIT, MAX_FRAME_LEN, MAX_PREFACE_PREFIX_SCAN,
    MAX_SINGLE_STREAM_CREDIT,
};

#[test]
fn t26_frame_bounds_and_header_validation() {
    // 1. Oversize len = 65585 (> 65584) rejected BEFORE allocation
    let mut dec = FrameDecoder::new();
    let oversize = (MAX_FRAME_LEN as u32 + 1).to_be_bytes();
    assert!(matches!(
        dec.push(&oversize),
        Err(ProtocolError::FrameLengthOutOfRange { len: 65585, .. })
    ));

    // 2. Undersize len = 15 (< 16) rejected immediately
    let mut dec = FrameDecoder::new();
    assert!(matches!(
        dec.push(&15u32.to_be_bytes()),
        Err(ProtocolError::FrameLengthOutOfRange { len: 15, .. })
    ));

    // 3. Unknown frame kinds 0x00, 0x27, 0xFF rejected
    for bad_kind in [0x00u8, 0x27, 0x7f, 0xff] {
        let mut raw = vec![0u8; 20];
        raw[0..4].copy_from_slice(&16u32.to_be_bytes());
        raw[4] = bad_kind;
        let mut dec = FrameDecoder::new();
        assert!(matches!(
            dec.push(&raw),
            Err(ProtocolError::UnknownFrameKind { kind }) if kind == bad_kind
        ));
    }

    // 4. Non-zero flags rejected
    let mut raw = vec![0u8; 20];
    raw[0..4].copy_from_slice(&16u32.to_be_bytes());
    raw[4] = FrameKind::List as u8;
    raw[5] = 0x01;
    let mut dec = FrameDecoder::new();
    assert!(matches!(
        dec.push(&raw),
        Err(ProtocolError::NonZeroFlags { flags: 1 })
    ));

    // 5. Non-zero reserved rejected
    let mut raw = vec![0u8; 20];
    raw[0..4].copy_from_slice(&16u32.to_be_bytes());
    raw[4] = FrameKind::List as u8;
    raw[7] = 0x02;
    let mut dec = FrameDecoder::new();
    assert!(matches!(
        dec.push(&raw),
        Err(ProtocolError::NonZeroReserved { reserved: 2 })
    ));
}

#[test]
fn t26_strict_json_rejects_duplicates_depth_arrays_strings_unknowns_and_bad_u64() {
    // Duplicate top-level key
    assert!(validate_strict_json_object(br#"{"a":1,"a":2}"#).is_err());
    // Duplicate nested key
    assert!(validate_strict_json_object(br#"{"outer":{"x":1,"y":2,"x":3}}"#).is_err());
    // Escaped unicode duplicate key ("a" == "\u0061")
    assert!(validate_strict_json_object(br#"{"a":1,"\u0061":2}"#).is_err());

    // Top-level must be object, not array/primitive
    assert!(validate_strict_json_object(b"[1,2,3]").is_err());
    assert!(validate_strict_json_object(b"\"hello\"").is_err());
    // Trailing garbage rejected
    assert!(validate_strict_json_object(b"{} {}").is_err());

    // Depth 16 passes, depth 17 fails
    let mut ok_depth = String::new();
    for _ in 0..16 {
        ok_depth.push_str(r#"{"a":"#);
    }
    ok_depth.push('1');
    for _ in 0..16 {
        ok_depth.push('}');
    }
    assert!(validate_strict_json_object(ok_depth.as_bytes()).is_ok());

    let mut bad_depth = String::new();
    for _ in 0..17 {
        bad_depth.push_str(r#"{"a":"#);
    }
    bad_depth.push('1');
    for _ in 0..17 {
        bad_depth.push('}');
    }
    assert!(validate_strict_json_object(bad_depth.as_bytes()).is_err());

    // Array length 100 passes, 101 fails
    let arr_100 = format!(
        r#"{{"items":[{}]}}"#,
        (0..100).map(|_| "1").collect::<Vec<_>>().join(",")
    );
    assert!(validate_strict_json_object(arr_100.as_bytes()).is_ok());
    let arr_101 = format!(
        r#"{{"items":[{}]}}"#,
        (0..101).map(|_| "1").collect::<Vec<_>>().join(",")
    );
    assert!(validate_strict_json_object(arr_101.as_bytes()).is_err());

    // String length 4096 passes, 4097 fails
    let s4096 = format!(r#"{{"s":"{}"}}"#, "a".repeat(4096));
    assert!(validate_strict_json_object(s4096.as_bytes()).is_ok());
    let s4097 = format!(r#"{{"s":"{}"}}"#, "a".repeat(4097));
    assert!(validate_strict_json_object(s4097.as_bytes()).is_err());

    // Unknown field rejected on typed message (List expects `{}`)
    let bad_list = RawFrame::new(FrameKind::List, 0, 1, br#"{"cursor":"1"}"#.to_vec());
    assert!(Message::from_raw_frame(&bad_list).is_err());
    let ok_list = RawFrame::new(FrameKind::List, 0, 1, b"{}".to_vec());
    assert_eq!(
        Message::from_raw_frame(&ok_list).unwrap(),
        Message::List(List {})
    );

    // Canonical u64 validation
    assert_eq!(CanonicalU64::parse_canonical("0").unwrap().value(), 0);
    assert_eq!(
        CanonicalU64::parse_canonical("18446744073709551615")
            .unwrap()
            .value(),
        u64::MAX
    );
    for bad in [
        "",
        "00",
        "01",
        "-1",
        "+1",
        " 1",
        "1 ",
        "18446744073709551616",
        "abc",
    ] {
        assert!(
            CanonicalU64::parse_canonical(bad).is_err(),
            "should reject {bad:?}"
        );
    }
    // JSON number rejected for CanonicalU64
    let num_instead_of_str: Result<CanonicalU64, _> = serde_json::from_str("42");
    assert!(num_instead_of_str.is_err());

    // Strict lowercase 32-hex Id128
    assert!(Id128::parse_strict_hex("0123456789abcdef0123456789abcdef").is_ok());
    assert!(Id128::parse_strict_hex("0123456789ABCDEF0123456789abcdef").is_err());
    assert!(Id128::parse_strict_hex("0123456789abcdef").is_err());

    // Session name constraints (<= 128 UTF-8 bytes, no control chars)
    assert!(validate_session_name("dev-box-中文").is_ok());
    assert!(validate_session_name("bad\nname").is_err());
    assert!(validate_session_name("bad\x1bname").is_err());
    assert!(validate_session_name(&"a".repeat(128)).is_ok());
    assert!(validate_session_name(&"a".repeat(129)).is_err());
}

#[test]
fn t01_t26_bashrc_stdout_pollution_bounded_nonce_alignment() {
    let nonce = [0x42u8; 16];
    let server = ServerPreface {
        nonce,
        min_major: 2,
        max_major: 2,
    };
    let server_bytes = server.encode().unwrap();

    // 1. Clean stdout (0B prefix)
    let mut aligner = BoundedPrefixAligner::new(nonce);
    let res = aligner.feed(&server_bytes).unwrap();
    assert_eq!(
        res,
        AlignStatus::Aligned {
            preface: server,
            skipped_prefix_bytes: 0,
            trailing_bytes: vec![],
        }
    );

    // 2. Noisy .bashrc prefix + fake magic with wrong nonce + exact 8192B prefix (1-byte chunks!)
    let mut noisy = Vec::new();
    noisy.extend_from_slice(b"conda initialize >>>\nTSSESS02");
    noisy.extend_from_slice(&[0x99u8; 16]); // forged magic with wrong nonce!
    while noisy.len() < MAX_PREFACE_PREFIX_SCAN {
        noisy.push(b'.');
    }
    assert_eq!(noisy.len(), MAX_PREFACE_PREFIX_SCAN);
    noisy.extend_from_slice(&server_bytes);
    noisy.extend_from_slice(b"TRAILING");

    let mut aligner = BoundedPrefixAligner::new(nonce);
    let mut final_res = None;
    for b in &noisy {
        match aligner.feed(&[*b]).unwrap() {
            AlignStatus::NeedMore => {}
            aligned @ AlignStatus::Aligned { .. } => {
                final_res = Some(aligned);
                break;
            }
        }
    }
    // Check aligned right when 32nd byte of server preface arrived
    match final_res.expect("should align at exact 8192B prefix") {
        AlignStatus::Aligned {
            preface,
            skipped_prefix_bytes,
            trailing_bytes,
        } => {
            assert_eq!(preface, server);
            assert_eq!(skipped_prefix_bytes, MAX_PREFACE_PREFIX_SCAN);
            assert!(trailing_bytes.is_empty());
        }
        _ => unreachable!(),
    }

    // 3. 8193B prefix MUST fail with PrefacePrefixExceeded
    let mut too_noisy = vec![b'X'; MAX_PREFACE_PREFIX_SCAN + 1];
    too_noisy.extend_from_slice(&server_bytes);
    let mut aligner = BoundedPrefixAligner::new(nonce);
    let err = aligner.feed(&too_noisy).unwrap_err();
    assert!(matches!(
        err,
        ProtocolError::PrefacePrefixExceeded { limit } if limit == MAX_PREFACE_PREFIX_SCAN
    ));
}

#[test]
fn t26_credit_silence_caps_and_adaptive_controller() {
    let mut tracker = CreditTracker::default();
    tracker.register_stream(1);

    // Mobile background silence (credit = 0) is completely legal
    assert!(tracker.apply_credit(1, 0).is_ok());
    assert_eq!(tracker.available(1), 0);
    assert!(!tracker.can_send(1, 64));

    // Grant up to single-stream cap (256 KiB) succeeds
    assert!(tracker
        .apply_credit(1, MAX_SINGLE_STREAM_CREDIT as u64)
        .is_ok());

    // Exceeding single-stream cap fails with CreditViolation
    let err = tracker
        .apply_credit(1, MAX_SINGLE_STREAM_CREDIT as u64 + 1)
        .unwrap_err();
    assert_eq!(err.wire_code(), ErrorCode::CreditViolation);

    // Non-monotonic decrease fails
    assert!(tracker.apply_credit(1, 1024).is_err());

    // Charge 1024 bytes, then top up back to cap
    tracker.charge(1, 1024).unwrap();
    assert!(tracker
        .apply_credit(1, MAX_SINGLE_STREAM_CREDIT as u64 + 1024)
        .is_ok());

    // Bridge-wide 4 MiB cap across 17 streams (16 * 256 KiB = 4 MiB exact)
    let mut bridge = CreditTracker::default();
    for sid in 1..=16 {
        bridge.register_stream(sid);
        bridge
            .apply_credit(sid, MAX_SINGLE_STREAM_CREDIT as u64)
            .unwrap();
    }
    assert_eq!(
        bridge.bridge_outstanding(),
        MAX_BRIDGE_OUTSTANDING_CREDIT as u64
    );
    bridge.register_stream(17);
    assert!(bridge.apply_credit(17, 1).is_err());

    // AdaptiveCreditController: stays small on slow 1 Mbps (~125 KB/s) link, grows on fast link,
    // and respects muted=true (credit=0 silence)
    let mut slow_ctrl = AdaptiveCreditController::default();
    let init = slow_ctrl.next_credit_grant(4 * 1024 * 1024).unwrap();
    assert_eq!(init, 64 * 1024);
    // Simulate 1 Mbps drain over 100ms RTT: ~12.5 KB per 100ms
    for _ in 0..10 {
        slow_ctrl.record_consumed(12_500, 100, Some(100));
    }
    // Window shrinks toward ~31 KB (250ms * 125 KB/s) instead of inflating to 256 KiB!
    assert!(
        slow_ctrl.current_window() < 48 * 1024,
        "slow link window should shrink to avoid multi-second Ctrl-C lag, got {}",
        slow_ctrl.current_window()
    );

    // Muted mode emits zero further credit grants
    slow_ctrl.set_muted(true);
    slow_ctrl.record_consumed(64 * 1024, 10, Some(5));
    assert_eq!(slow_ctrl.next_credit_grant(4 * 1024 * 1024), None);
}

#[test]
fn t22_drr_fairness_and_bounded_control_priority() {
    let mut sched = DrrScheduler::new(256 * 1024, 16 * 1024, 4);

    // Stream 1 floods 20 large 16 KiB frames; streams 2..=5 send 5 small 100B interactive frames each
    for _ in 0..20 {
        sched.push_stream(1, RawFrame::new(FrameKind::Data, 1, 0, vec![b'F'; 16_000]));
    }
    for sid in 2..=5 {
        for _ in 0..5 {
            sched.push_stream(sid, RawFrame::new(FrameKind::Data, sid, 0, vec![b'I'; 100]));
        }
    }
    // Plus 6 control frames queued concurrently
    for req in 1..=6 {
        let f = Message::Hello(Hello {
            major: 2,
            caps: vec!["mux".into()],
        })
        .to_raw_frame(0, req)
        .unwrap();
        sched.push_control(f).unwrap();
    }

    let mut order = Vec::new();
    while let Some(frame) = sched.pop_next() {
        order.push(frame.header.stream_id);
    }

    // First 4 are control (bounded burst), 5th MUST be data (no data starvation!)
    assert_eq!(&order[0..4], &[0, 0, 0, 0]);
    assert_ne!(order[4], 0);

    // All 4 interactive streams (2..=5) finish well before flood stream 1's 20th frame
    let last_flood_pos = order.iter().rposition(|&s| s == 1).unwrap();
    for sid in 2..=5 {
        let last_interactive_pos = order.iter().rposition(|&s| s == sid).unwrap();
        assert!(
            last_interactive_pos < last_flood_pos,
            "interactive stream {sid} starved behind flood stream 1"
        );
    }
}

#[test]
fn t22_batched_delivery_does_not_inflate_slow_link_credit() {
    let mut ctrl = AdaptiveCreditController::default();
    ctrl.next_credit_grant(4 * 1024 * 1024).unwrap();
    // 100ms 一批、每批 12500 字节，只有第一帧经历网络等待。
    for _ in 0..10 {
        for ms in [96, 1, 1, 1, 1] {
            ctrl.record_consumed(2500, ms, Some(100));
            ctrl.next_credit_grant(4 * 1024 * 1024);
        }
        assert!(ctrl.current_window() < 48 * 1024);
        assert!(ctrl.granted_total() - ctrl.consumed_total() <= 64 * 1024);
    }
    // 恢复高速后必须继续放大窗口。
    for _ in 0..6 {
        ctrl.record_consumed(128 * 1024, 50, Some(5));
    }
    assert!(ctrl.current_window() >= 192 * 1024);
}
