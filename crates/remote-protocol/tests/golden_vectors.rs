use remote_protocol::frame::{
    DataPayload, FrameDecoder, FrameKind, InputPayload, RawFrame, SnapshotChunkPayload,
};
use remote_protocol::id::{CanonicalU64, Cursor, Geometry, Id128, TakeoverToken};
use remote_protocol::messages::*;
use remote_protocol::preface::{negotiate_major, ClientPreface, ServerPreface, PREFACE_LEN};
use remote_protocol::{MAX_FRAME_LEN, PROTOCOL_MAJOR};

fn fixed_id(byte: u8) -> Id128 {
    Id128::from_bytes([byte; 16])
}

#[test]
fn golden_preface_vectors() {
    let nonce = [
        0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32,
        0x10,
    ];
    let client = ClientPreface {
        min_major: 2,
        max_major: 2,
        nonce,
    };
    let encoded_c = client.encode().unwrap();
    assert_eq!(encoded_c.len(), PREFACE_LEN);
    // Exact byte-level golden vector for ClientPreface
    let expected_c: [u8; 32] = [
        b'T', b'S', b'S', b'E', b'S', b'S', b'0', b'2', // magic
        0x00, 0x02, // min_major = 2
        0x00, 0x02, // max_major = 2
        0x00, 0x00, 0x00, 0x00, // reserved = 0
        0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32,
        0x10, // nonce
    ];
    assert_eq!(encoded_c, expected_c);
    assert_eq!(ClientPreface::decode(&encoded_c).unwrap(), client);

    let server = ServerPreface {
        nonce,
        min_major: 2,
        max_major: 2,
    };
    let encoded_s = server.encode().unwrap();
    let expected_s: [u8; 32] = [
        b'T', b'S', b'S', b'E', b'S', b'S', b'0', b'2', // magic
        0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54, 0x32,
        0x10, // echoed nonce
        0x00, 0x02, // min_major = 2
        0x00, 0x02, // max_major = 2
        0x00, 0x00, 0x00, 0x00, // reserved = 0
    ];
    assert_eq!(encoded_s, expected_s);
    assert_eq!(ServerPreface::decode(&encoded_s).unwrap(), server);

    // Compatibility window N and N-1 negotiation
    assert_eq!(negotiate_major(2, 3, 2, 2).unwrap(), 2);
    assert_eq!(negotiate_major(2, 3, 3, 4).unwrap(), 3);
    assert!(negotiate_major(2, 2, 3, 3).is_err());
}

#[test]
fn golden_binary_data_and_input_vectors() {
    let att = Id128::from_bytes([
        0xaa, 0xbb, 0xcc, 0xdd, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0x00, 0xee,
        0xff,
    ]);
    let data = DataPayload {
        attachment_id: att,
        event_seq: 42,
        output_offset: 1024,
        data: b"hello\r\n".to_vec(),
    };
    let raw = Message::Data(data.clone()).to_raw_frame(7, 0).unwrap();
    let wire = raw.encode().unwrap();

    // Expected frame length = 16 (header) + 32 (subheader) + 7 (body) = 55 (0x37)
    let mut expected = Vec::new();
    expected.extend_from_slice(&55u32.to_be_bytes());
    expected.push(FrameKind::Data as u8); // 0x0A
    expected.push(0); // flags
    expected.extend_from_slice(&0u16.to_be_bytes()); // reserved
    expected.extend_from_slice(&7u32.to_be_bytes()); // stream_id
    expected.extend_from_slice(&0u64.to_be_bytes()); // request_id = 0
    expected.extend_from_slice(att.as_bytes());
    expected.extend_from_slice(&42u64.to_be_bytes());
    expected.extend_from_slice(&1024u64.to_be_bytes());
    expected.extend_from_slice(b"hello\r\n");

    assert_eq!(wire, expected);
    assert_eq!(raw.encoded_len(), expected.len());
    let decoded = RawFrame::decode_single(&wire).unwrap();
    assert_eq!(
        Message::from_raw_frame(&decoded).unwrap(),
        Message::Data(data)
    );

    // INPUT golden vector (max body size 65536 hits exact MAX_FRAME_LEN = 65584)
    let max_input = InputPayload {
        attachment_id: att,
        control_epoch: 3,
        input_id: 1,
        data: vec![b'x'; 65_536],
    };
    let raw_in = Message::Input(max_input.clone())
        .to_raw_frame(7, 99)
        .unwrap();
    let wire_in = raw_in.encode().unwrap();
    assert_eq!(
        u32::from_be_bytes(wire_in[0..4].try_into().unwrap()) as usize,
        MAX_FRAME_LEN
    );
    let dec_in = RawFrame::decode_single(&wire_in).unwrap();
    assert_eq!(
        Message::from_raw_frame(&dec_in).unwrap(),
        Message::Input(max_input)
    );
}

#[test]
fn golden_all_35_message_kinds_roundtrip_and_stream_fragmentation() {
    let id1 = fixed_id(0x11);
    let id2 = fixed_id(0x22);
    let id3 = fixed_id(0x33);
    let id4 = fixed_id(0x44);
    let tok = TakeoverToken::from_bytes([0x5a; 16]);
    let geom = Geometry::new(120, 40);

    let cases: Vec<(u32, u64, Message)> = vec![
        (
            0,
            1,
            Message::Hello(Hello {
                major: PROTOCOL_MAJOR,
                caps: REQUIRED_CAPS.iter().map(|s| s.to_string()).collect(),
            }),
        ),
        (
            0,
            1,
            Message::HelloOk(HelloOk {
                daemon_version: None,
                major: PROTOCOL_MAJOR,
                caps: REQUIRED_CAPS.iter().map(|s| s.to_string()).collect(),
                bridge_id: id1,
                daemon_instance: id2,
                limits: NegotiatedLimits::default(),
            }),
        ),
        (0, 2, Message::List(List {})),
        (
            0,
            2,
            Message::Sessions(Sessions {
                entries: vec![SessionEntry {
                    foreground_agent: None,
                    agent_status: None,
                    session_id: id1,
                    session_epoch: id2,
                    name: "prod-shell".into(),
                    lifecycle: SessionLifecycle::Running,
                    geometry: geom,
                    exit_summary: None,
                }],
            }),
        ),
        (
            0,
            3,
            Message::Create(Create {
                op_id: id3,
                name: "build-job".into(),
                cols: 120,
                rows: 40,
                terminal_profile: TerminalProfile::default(),
            }),
        ),
        (
            0,
            3,
            Message::Created(Created {
                session_id: id1,
                session_epoch: id2,
                initial_cursor: Cursor::ZERO,
                geometry: geom,
            }),
        ),
        (
            1,
            4,
            Message::Attach(Attach {
                session_id: id1,
                session_epoch: id2,
                resume_cursor: Some(Cursor::ZERO),
                baseline_kind: BaselineKind::Initial,
                baseline_geometry: Some(geom),
            }),
        ),
        (
            1,
            4,
            Message::Attached(Attached {
                attachment_id: id4,
                session_id: id1,
                session_epoch: id2,
                retained_from: Cursor::ZERO,
                current: Cursor::new(10, 500),
                geometry: geom,
                recovery_options: vec!["replay".into()],
            }),
        ),
        (
            1,
            0,
            Message::ReplayBegin(ReplayBegin {
                attachment_id: id4,
                from: Cursor::ZERO,
                cutover: Cursor::new(10, 500),
                geometry_at_from: geom,
            }),
        ),
        (
            1,
            0,
            Message::Data(DataPayload {
                attachment_id: id4,
                event_seq: 0,
                output_offset: 0,
                data: b"\x1b[32mok\x1b[0m\r\n".to_vec(),
            }),
        ),
        (
            1,
            0,
            Message::ResizeEvent(ResizeEvent {
                attachment_id: id4,
                event_seq: CanonicalU64(1),
                output_offset: CanonicalU64(13),
                cols: 132,
                rows: 43,
            }),
        ),
        (
            1,
            0,
            Message::ReplayEnd(ReplayEnd {
                attachment_id: id4,
                cutover: Cursor::new(10, 500),
            }),
        ),
        (
            1,
            0,
            Message::ReplayGap(ReplayGap {
                attachment_id: id4,
                requested: Some(Cursor::new(2, 100)),
                retained_from: Cursor::new(20, 9000),
                current: Cursor::new(30, 12000),
                reason: GapReason::EvictedFromRing,
            }),
        ),
        (
            1,
            0,
            Message::OutputAck(OutputAck {
                attachment_id: id4,
                applied_cursor: Cursor::new(10, 500),
            }),
        ),
        (
            1,
            0,
            Message::StreamCredit(StreamCredit {
                attachment_id: id4,
                credit_total: CanonicalU64(65_536),
            }),
        ),
        (
            1,
            5,
            Message::AcquireWriter(AcquireWriter {
                attachment_id: id4,
                prev_control_epoch: Some(CanonicalU64(1)),
                takeover_token: Some(tok.clone()),
            }),
        ),
        (
            1,
            5,
            Message::Lease(Lease {
                attachment_id: id4,
                control_epoch: CanonicalU64(2),
                ttl_ms: 15_000,
                takeover_token: tok,
            }),
        ),
        (
            1,
            6,
            Message::RenewWriter(RenewWriter {
                attachment_id: id4,
                control_epoch: CanonicalU64(2),
            }),
        ),
        (
            1,
            6,
            Message::Renewed(Renewed {
                attachment_id: id4,
                control_epoch: CanonicalU64(2),
                ttl_ms: 15_000,
            }),
        ),
        (
            1,
            7,
            Message::ReleaseWriter(ReleaseWriter {
                attachment_id: id4,
                control_epoch: CanonicalU64(2),
            }),
        ),
        (
            1,
            0,
            Message::Revoked(Revoked {
                attachment_id: id4,
                control_epoch: CanonicalU64(2),
                reason: RevokeReason::SelfTakeover,
            }),
        ),
        (
            1,
            8,
            Message::Input(InputPayload {
                attachment_id: id4,
                control_epoch: 2,
                input_id: 1,
                data: b"ls -la\n".to_vec(),
            }),
        ),
        (
            1,
            8,
            Message::InputResult(InputResult {
                input_id: CanonicalU64(1),
                status: InputStatus::Written,
                written_bytes: Some(7),
            }),
        ),
        (
            1,
            9,
            Message::Resize(Resize {
                attachment_id: id4,
                control_epoch: CanonicalU64(2),
                cols: 140,
                rows: 45,
            }),
        ),
        (
            1,
            9,
            Message::Resized(Resized {
                attachment_id: id4,
                changed: true,
                event_seq: Some(CanonicalU64(11)),
                geometry: Geometry::new(140, 45),
            }),
        ),
        (1, 10, Message::Detach(Detach { attachment_id: id4 })),
        (1, 10, Message::Detached(Detached { attachment_id: id4 })),
        (
            0,
            11,
            Message::Terminate(Terminate {
                op_id: id3,
                session_id: id1,
                session_epoch: id2,
                termination_policy: TerminationPolicy::GracefulThenKill,
            }),
        ),
        (
            0,
            11,
            Message::TerminateResult(TerminateResult {
                session_id: id1,
                session_epoch: id2,
                outcome: TerminateOutcome::Accepted,
            }),
        ),
        (
            1,
            0,
            Message::Exit(Exit {
                attachment_id: id4,
                final_cursor: Cursor::new(12, 600),
                exit_code: Some(0),
                signal: None,
            }),
        ),
        (0, 12, Message::Ping(Ping { nonce: id1 })),
        (0, 12, Message::Pong(Pong { nonce: id1 })),
        (
            0,
            13,
            Message::Error(ErrorPayload::new(
                ErrorCode::WriterBusy,
                ErrorScope::Request,
                false,
                "active writer lease held by another client",
            )),
        ),
        (0, 14, Message::QueryOp(QueryOp { op_id: id3 })),
        (
            0,
            14,
            Message::OpResult(OpResult {
                op_id: id3,
                outcome: OpOutcome::InProgress,
            }),
        ),
        (
            1,
            15,
            Message::SnapshotRequest(SnapshotRequest { attachment_id: id4 }),
        ),
        (
            1,
            0,
            Message::SnapshotChunk(SnapshotChunkPayload {
                attachment_id: id4,
                chunk_index: 0,
                total_bytes: 12,
                data: b"\x1bc\x1b[?1049hOK".to_vec(),
            }),
        ),
        (
            1,
            15,
            Message::SnapshotEnd(SnapshotEnd {
                attachment_id: id4,
                cutover: Cursor::new(30, 12000),
                geometry: geom,
                total_bytes: 12,
                alt_screen: true,
            }),
        ),
    ];

    // Verify all 38 distinct FrameKinds (35 core + 3 remote_screen_v1) are covered!
    assert_eq!(cases.len(), 38);
    let mut seen_kinds = std::collections::HashSet::new();
    let mut coalesced = Vec::new();
    for (stream_id, req_id, msg) in &cases {
        seen_kinds.insert(msg.kind() as u8);
        let raw = msg.to_raw_frame(*stream_id, *req_id).unwrap();
        let bytes = raw.encode().unwrap();
        coalesced.extend_from_slice(&bytes);
    }
    assert_eq!(seen_kinds.len(), 38);

    // Feed byte-by-byte through FrameDecoder (worst-case 1-byte fragmentation)
    let mut decoder = FrameDecoder::new();
    let mut decoded_msgs = Vec::new();
    for b in &coalesced {
        decoder.push(&[*b]).unwrap();
        while let Some(frame) = decoder.next_frame() {
            let msg = Message::from_raw_frame(&frame).unwrap();
            decoded_msgs.push((frame.header.stream_id, frame.header.request_id, msg));
        }
    }
    assert!(decoder.is_empty());
    assert_eq!(decoded_msgs, cases);
}
