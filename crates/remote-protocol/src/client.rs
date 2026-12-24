use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, Mutex};

use crate::error::ProtocolError;
use crate::frame::{DataPayload, FrameDecoder, InputPayload, RawFrame, SnapshotChunkPayload};
use crate::id::{CanonicalU64, Cursor, Geometry, Id128, TakeoverToken};
use crate::messages::*;
use crate::preface::{negotiate_major, AlignStatus, BoundedPrefixAligner, ClientPreface};
use crate::{MAX_PREFACE_PREFIX_SCAN, MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR};

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),

    #[error("handshake timed out")]
    HandshakeTimeout,

    #[error("remote wire error ({:?}): {}", .0.code, .0.detail)]
    Remote(ErrorPayload),

    #[error("bridge closed")]
    Closed,

    #[error("unexpected response frame: {0}")]
    UnexpectedResponse(&'static str),
}

/// Async event delivered on a logical attached stream.
#[derive(Debug, Clone)]
pub enum StreamEvent {
    ReplayBegin(ReplayBegin),
    Data {
        payload: DataPayload,
        encoded_frame_len: usize,
    },
    ResizeEvent {
        payload: ResizeEvent,
        encoded_frame_len: usize,
    },
    ReplayEnd(ReplayEnd),
    ReplayGap(ReplayGap),
    SnapshotChunk(SnapshotChunkPayload),
    Revoked(Revoked),
    Exit(Exit),
    Error(ErrorPayload),
}

struct PendingMap {
    next_req_id: u64,
    next_stream_id: u32,
    requests: HashMap<u64, oneshot::Sender<Result<Message, ClientError>>>,
    streams: HashMap<u32, mpsc::UnboundedSender<StreamEvent>>,
}

/// Reusable async persistent-session client mux over any `AsyncRead + AsyncWrite` byte stream.
///
/// Zero UI, vault, or desktop assumptions — directly reusable by desktop, CLI harness,
/// and Batch-2 Android clients.
pub struct BridgeClient {
    hello_ok: HelloOk,
    skipped_prefix_bytes: usize,
    tx_out: mpsc::UnboundedSender<RawFrame>,
    pending: Arc<Mutex<PendingMap>>,
    closed: tokio::sync::watch::Sender<bool>,
}

impl Drop for BridgeClient {
    fn drop(&mut self) {
        self.closed.send_replace(true);
    }
}

impl BridgeClient {
    /// Perform the `TSSESS02` nonce-aligned preface handshake (surviving up to 8 KiB
    /// of remote `.bashrc`/`.zshenv` stdout noise) followed by `HELLO`/`HELLO_OK`.
    pub async fn connect<R, W>(
        mut reader: R,
        mut writer: W,
        timeout: Duration,
    ) -> Result<Self, ClientError>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let deadline = tokio::time::Instant::now() + timeout;
        let client_preface = ClientPreface::default_random();
        let preface_bytes = client_preface.encode()?;

        let mut aligner =
            BoundedPrefixAligner::with_limit(client_preface.nonce, MAX_PREFACE_PREFIX_SCAN);
        let mut buf = [0u8; 4096];

        let (server_preface, skipped_prefix_bytes, trailing) =
            tokio::time::timeout_at(deadline, async {
                writer.write_all(&preface_bytes).await?;
                writer.flush().await?;
                loop {
                    let n = reader.read(&mut buf).await?;
                    if n == 0 {
                        return Err(ClientError::Protocol(ProtocolError::PrefaceTruncated));
                    }
                    match aligner.feed(&buf[..n])? {
                        AlignStatus::NeedMore => continue,
                        AlignStatus::Aligned {
                            preface,
                            skipped_prefix_bytes,
                            trailing_bytes,
                        } => return Ok((preface, skipped_prefix_bytes, trailing_bytes)),
                    }
                }
            })
            .await
            .map_err(|_| ClientError::HandshakeTimeout)??;

        let major = negotiate_major(
            MIN_SUPPORTED_MAJOR,
            MAX_SUPPORTED_MAJOR,
            server_preface.min_major,
            server_preface.max_major,
        )?;

        let (tx_out, mut rx_out) = mpsc::unbounded_channel::<RawFrame>();
        let pending = Arc::new(Mutex::new(PendingMap {
            next_req_id: 1,
            next_stream_id: 1,
            requests: HashMap::new(),
            streams: HashMap::new(),
        }));

        let (closed, mut stopped) = tokio::sync::watch::channel(false);
        let mut read_stop = stopped.clone();
        let write_closed = closed.clone();
        let read_closed = closed.clone();
        let pending_writer = pending.clone();
        tokio::spawn(async move {
            let write = async {
                while let Some(frame) = rx_out.recv().await {
                    let Ok(bytes) = frame.encode() else { break };
                    if writer.write_all(&bytes).await.is_err() || writer.flush().await.is_err() {
                        break;
                    }
                }
            };
            tokio::select! {
                _ = stopped.changed() => return,
                _ = write => {}
            }
            write_closed.send_replace(true);
            fail_all(&pending_writer).await;
        });

        let pending_reader = Arc::clone(&pending);
        tokio::spawn(async move {
            let read = async {
                let mut decoder = FrameDecoder::new();
                if !trailing.is_empty() && decoder.push(&trailing).is_err() {
                    return;
                }
                dispatch_ready_frames(&mut decoder, &pending_reader).await;

                let mut rbuf = vec![0u8; 32 * 1024];
                loop {
                    match reader.read(&mut rbuf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if decoder.push(&rbuf[..n]).is_err() {
                                break;
                            }
                            dispatch_ready_frames(&mut decoder, &pending_reader).await;
                        }
                    }
                }
            };
            tokio::select! {
                _ = read_stop.changed() => return,
                _ = read => {}
            }
            read_closed.send_replace(true);
            fail_all(&pending_reader).await;
        });

        let mut client = Self {
            hello_ok: HelloOk {
                daemon_version: None,
                major,
                caps: vec![],
                bridge_id: Id128::ZERO,
                daemon_instance: Id128::ZERO,
                limits: NegotiatedLimits::default(),
            },
            skipped_prefix_bytes,
            tx_out,
            closed,
            pending,
        };

        let mut caps: Vec<String> = REQUIRED_CAPS.iter().map(|s| s.to_string()).collect();
        caps.push(CAP_REMOTE_SCREEN_V1.to_string());
        caps.push(CAP_FOREGROUND_AGENT_V1.to_string());
        caps.push(CAP_AGENT_STATUS_V1.to_string());
        caps.push(CAP_CODEX_MODEL_HOOK_V1.to_string());
        caps.push(CAP_DAEMON_VERSION_V1.to_string());

        client.hello_ok = match tokio::time::timeout_at(
            deadline,
            client.request(0, Message::Hello(Hello { major, caps })),
        )
        .await
        .map_err(|_| ClientError::HandshakeTimeout)??
        {
            Message::HelloOk(ok) => ok,
            other => return Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        };

        Ok(client)
    }

    pub fn hello_ok(&self) -> &HelloOk {
        &self.hello_ok
    }

    pub fn supports_remote_screen(&self) -> bool {
        self.hello_ok.caps.iter().any(|c| c == CAP_REMOTE_SCREEN_V1)
    }

    pub fn skipped_prefix_bytes(&self) -> usize {
        self.skipped_prefix_bytes
    }

    pub fn is_closed(&self) -> bool {
        *self.closed.borrow() || self.tx_out.is_closed()
    }

    async fn request(&self, stream_id: u32, msg: Message) -> Result<Message, ClientError> {
        self.request_with_timeout(stream_id, msg, Duration::from_secs(15))
            .await
    }

    async fn request_with_timeout(
        &self,
        stream_id: u32,
        msg: Message,
        timeout: Duration,
    ) -> Result<Message, ClientError> {
        let rx = {
            let mut guard = self.pending.lock().await;
            self.enqueue(&mut guard, stream_id, msg)?
        };
        self.receive_with_timeout(rx, timeout).await
    }

    fn enqueue(
        &self,
        guard: &mut PendingMap,
        stream_id: u32,
        msg: Message,
    ) -> Result<oneshot::Receiver<Result<Message, ClientError>>, ClientError> {
        if self.is_closed() {
            return Err(ClientError::Closed);
        }
        let req_id = guard.next_req_id;
        guard.next_req_id = req_id.checked_add(1).ok_or(ClientError::Closed)?;
        let frame = msg.to_raw_frame(stream_id, req_id)?;
        let (tx, rx) = oneshot::channel();
        self.tx_out.send(frame).map_err(|_| ClientError::Closed)?;
        guard.requests.insert(req_id, tx);
        Ok(rx)
    }

    async fn receive(
        &self,
        rx: oneshot::Receiver<Result<Message, ClientError>>,
    ) -> Result<Message, ClientError> {
        self.receive_with_timeout(rx, Duration::from_secs(15)).await
    }

    async fn receive_with_timeout(
        &self,
        rx: oneshot::Receiver<Result<Message, ClientError>>,
        timeout: Duration,
    ) -> Result<Message, ClientError> {
        let result = tokio::time::timeout(timeout, rx).await;
        let Ok(reply) = result else {
            self.closed.send_replace(true);
            fail_all(&self.pending).await;
            return Err(ClientError::Closed);
        };
        match reply {
            Ok(Ok(Message::Error(err))) => Err(ClientError::Remote(err)),
            Ok(Ok(m)) => Ok(m),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(ClientError::Closed),
        }
    }

    fn send_async(&self, stream_id: u32, msg: Message) -> Result<(), ClientError> {
        if self.is_closed() {
            return Err(ClientError::Closed);
        }
        let frame = msg.to_raw_frame(stream_id, 0)?;
        self.tx_out.send(frame).map_err(|_| ClientError::Closed)?;
        Ok(())
    }

    pub async fn ping(&self) -> Result<Id128, ClientError> {
        let nonce = Id128::random();
        match self.request(0, Message::Ping(Ping { nonce })).await? {
            Message::Pong(p) => Ok(p.nonce),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn list(&self) -> Result<Sessions, ClientError> {
        match self.request(0, Message::List(List {})).await? {
            Message::Sessions(s) => Ok(s),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn create(
        &self,
        op_id: Id128,
        name: impl Into<String>,
        geometry: Geometry,
        terminal_profile: TerminalProfile,
    ) -> Result<Created, ClientError> {
        match self
            .request(
                0,
                Message::Create(Create {
                    op_id,
                    name: name.into(),
                    cols: geometry.cols,
                    rows: geometry.rows,
                    terminal_profile,
                }),
            )
            .await?
        {
            Message::Created(c) => Ok(c),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn attach(
        &self,
        req: Attach,
    ) -> Result<(u32, Attached, mpsc::UnboundedReceiver<StreamEvent>), ClientError> {
        // 服务端要求 ATTACH 的 stream_id 严格递增。分配和排队必须共用一把锁，
        // 响应分发也持有此锁，所以在解锁前完成注册即可。
        let (ev_tx, ev_rx) = mpsc::unbounded_channel();
        let (stream_id, rx) = {
            let mut guard = self.pending.lock().await;
            let id = guard.next_stream_id;
            guard.next_stream_id = id.checked_add(1).ok_or(ClientError::Closed)?;
            let rx = self.enqueue(&mut guard, id, Message::Attach(req))?;
            guard.streams.insert(id, ev_tx);
            (id, rx)
        };
        match self.receive(rx).await {
            Ok(Message::Attached(att)) => Ok((stream_id, att, ev_rx)),
            Ok(other) => {
                self.pending.lock().await.streams.remove(&stream_id);
                Err(ClientError::UnexpectedResponse(other.kind().as_str()))
            }
            Err(e) => {
                self.pending.lock().await.streams.remove(&stream_id);
                Err(e)
            }
        }
    }

    pub fn send_credit(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        credit_total: u64,
    ) -> Result<(), ClientError> {
        self.send_async(
            stream_id,
            Message::StreamCredit(StreamCredit {
                attachment_id,
                credit_total: CanonicalU64(credit_total),
            }),
        )
    }

    pub fn send_ack(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        applied_cursor: Cursor,
    ) -> Result<(), ClientError> {
        self.send_async(
            stream_id,
            Message::OutputAck(OutputAck {
                attachment_id,
                applied_cursor,
            }),
        )
    }

    pub async fn acquire_writer(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        prev_control_epoch: Option<u64>,
        takeover_token: Option<TakeoverToken>,
    ) -> Result<Lease, ClientError> {
        match self
            .request(
                stream_id,
                Message::AcquireWriter(AcquireWriter {
                    attachment_id,
                    prev_control_epoch: prev_control_epoch.map(CanonicalU64),
                    takeover_token,
                }),
            )
            .await?
        {
            Message::Lease(l) => Ok(l),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn renew_writer(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        control_epoch: u64,
    ) -> Result<Renewed, ClientError> {
        match self
            .request(
                stream_id,
                Message::RenewWriter(RenewWriter {
                    attachment_id,
                    control_epoch: CanonicalU64(control_epoch),
                }),
            )
            .await?
        {
            Message::Renewed(r) => Ok(r),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn release_writer(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        control_epoch: u64,
    ) -> Result<Revoked, ClientError> {
        match self
            .request(
                stream_id,
                Message::ReleaseWriter(ReleaseWriter {
                    attachment_id,
                    control_epoch: CanonicalU64(control_epoch),
                }),
            )
            .await?
        {
            Message::Revoked(r) => Ok(r),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn send_input(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        control_epoch: u64,
        input_id: u64,
        data: Vec<u8>,
    ) -> Result<InputResult, ClientError> {
        self.send_input_frame(
            stream_id,
            InputPayload {
                attachment_id,
                control_epoch,
                input_id,
                data,
            },
            false,
        )
        .await
    }
    pub async fn send_input_frame(
        &self,
        stream_id: u32,
        input: InputPayload,
        agent: bool,
    ) -> Result<InputResult, ClientError> {
        let msg = if agent {
            Message::AgentInput(input)
        } else {
            Message::Input(input)
        };
        match self.request(stream_id, msg).await? {
            Message::InputResult(r) => Ok(r),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn resize(
        &self,
        stream_id: u32,
        attachment_id: Id128,
        control_epoch: u64,
        geometry: Geometry,
    ) -> Result<Resized, ClientError> {
        match self
            .request(
                stream_id,
                Message::Resize(Resize {
                    attachment_id,
                    control_epoch: CanonicalU64(control_epoch),
                    cols: geometry.cols,
                    rows: geometry.rows,
                }),
            )
            .await?
        {
            Message::Resized(r) => Ok(r),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn detach(
        &self,
        stream_id: u32,
        attachment_id: Id128,
    ) -> Result<Detached, ClientError> {
        let res = self
            .request(stream_id, Message::Detach(Detach { attachment_id }))
            .await;
        self.pending.lock().await.streams.remove(&stream_id);
        match res? {
            Message::Detached(d) => Ok(d),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn terminate(&self, req: Terminate) -> Result<TerminateResult, ClientError> {
        match self.request(0, Message::Terminate(req)).await? {
            Message::TerminateResult(r) => Ok(r),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    pub async fn query_op(&self, op_id: Id128) -> Result<OpResult, ClientError> {
        match self.request(0, Message::QueryOp(QueryOp { op_id })).await? {
            Message::OpResult(r) => Ok(r),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }

    /// Request a Route B authoritative VT screen snapshot on an attached stream
    /// (requires negotiated `remote_screen_v1` capability).
    /// Preceding `SnapshotChunk` frames are delivered on the stream's event receiver
    /// strictly before `SnapshotEnd` resolves.
    pub async fn request_snapshot(
        &self,
        stream_id: u32,
        attachment_id: Id128,
    ) -> Result<SnapshotEnd, ClientError> {
        // SnapshotEnd 在全部 SnapshotChunk（最高 4 MiB）之后送达，公网高延迟链路需更宽容的超时。
        match self
            .request_with_timeout(
                stream_id,
                Message::SnapshotRequest(SnapshotRequest { attachment_id }),
                Duration::from_secs(45),
            )
            .await?
        {
            Message::SnapshotEnd(end) => Ok(end),
            other => Err(ClientError::UnexpectedResponse(other.kind().as_str())),
        }
    }
}

async fn dispatch_ready_frames(decoder: &mut FrameDecoder, pending: &Arc<Mutex<PendingMap>>) {
    while let Some(raw) = decoder.next_frame() {
        let encoded_len = raw.encoded_len();
        let sid = raw.header.stream_id;
        let rid = raw.header.request_id;
        let Ok(msg) = Message::from_raw_frame(&raw) else {
            break;
        };

        if rid != 0 {
            let tx = pending.lock().await.requests.remove(&rid);
            if let Some(tx) = tx {
                let _ = tx.send(Ok(msg));
            }
            continue;
        }

        if sid > 0 {
            let ev = match msg {
                Message::ReplayBegin(m) => Some(StreamEvent::ReplayBegin(m)),
                Message::Data(payload) => Some(StreamEvent::Data {
                    payload,
                    encoded_frame_len: encoded_len,
                }),
                Message::ResizeEvent(payload) => Some(StreamEvent::ResizeEvent {
                    payload,
                    encoded_frame_len: encoded_len,
                }),
                Message::ReplayEnd(m) => Some(StreamEvent::ReplayEnd(m)),
                Message::ReplayGap(m) => Some(StreamEvent::ReplayGap(m)),
                Message::SnapshotChunk(m) => Some(StreamEvent::SnapshotChunk(m)),
                Message::Revoked(m) => Some(StreamEvent::Revoked(m)),
                Message::Exit(m) => Some(StreamEvent::Exit(m)),
                Message::Error(m) => Some(StreamEvent::Error(m)),
                _ => None,
            };
            if let Some(ev) = ev {
                let guard = pending.lock().await;
                if let Some(tx) = guard.streams.get(&sid) {
                    let _ = tx.send(ev);
                }
            }
        }
    }
}

async fn fail_all(pending: &Arc<Mutex<PendingMap>>) {
    let mut guard = pending.lock().await;
    for (_, tx) in guard.requests.drain() {
        let _ = tx.send(Err(ClientError::Closed));
    }
    guard.streams.clear();
}
