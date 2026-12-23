use std::collections::{HashMap, VecDeque};

use sha2::{Digest, Sha256};

use crate::id::{CanonicalU64, Cursor, Geometry, Id128, TakeoverToken};
use crate::messages::{ErrorCode, GapReason, InputResult, InputStatus, OpOutcome, RevokeReason};
use crate::{
    DEFAULT_OP_LEDGER_CAP, DEFAULT_OP_LEDGER_TTL_SECS, DEFAULT_SESSION_RING_BYTES,
    DEFAULT_WRITER_TTL_MS, MAX_DATA_BODY_LEN, MAX_INPUT_INFLIGHT_BYTES, MAX_INPUT_INFLIGHT_FRAMES,
};

// ============================================================================
// 1. Ordered Event Ring & Atomic Cutover (WIRE-SPEC §3, §5)
// ============================================================================

/// A single linearized session event stored in `EventRing`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RingEvent {
    Data {
        event_seq: u64,
        output_offset: u64,
        bytes: Vec<u8>,
    },
    Resize {
        event_seq: u64,
        output_offset: u64,
        geometry: Geometry,
    },
}

impl RingEvent {
    pub fn event_seq(&self) -> u64 {
        match self {
            Self::Data { event_seq, .. } | Self::Resize { event_seq, .. } => *event_seq,
        }
    }

    pub fn output_offset(&self) -> u64 {
        match self {
            Self::Data { output_offset, .. } | Self::Resize { output_offset, .. } => *output_offset,
        }
    }

    pub fn byte_len(&self) -> u64 {
        match self {
            Self::Data { bytes, .. } => bytes.len() as u64,
            Self::Resize { .. } => 0,
        }
    }

    /// Exact cursor immediately AFTER this event.
    pub fn cursor_after(&self) -> Cursor {
        Cursor::new(self.event_seq() + 1, self.output_offset() + self.byte_len())
    }
}

/// Atomic decision produced when an attachment tries to resume at `resume_cursor`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachPlan {
    Replay {
        from: Cursor,
        cutover: Cursor,
        geometry_at_from: Geometry,
    },
    Gap {
        requested: Option<Cursor>,
        retained_from: Cursor,
        current: Cursor,
        reason: GapReason,
    },
}

/// Bounded per-session linearized event & raw output ring (default 8 MiB + bounded event count).
///
/// Guarantees:
/// - Eviction always removes an oldest contiguous prefix, keeping `retained_from..current` exact.
/// - `geometry_at_retained_from` tracks the exact terminal geometry at `retained_from`.
/// - `RESIZE` events advance `event_seq` by 1 and `output_offset` by 0.
/// - `DATA` events advance `event_seq` by 1 and `output_offset` by `bytes.len()`.
#[derive(Debug, Clone)]
pub struct EventRing {
    max_bytes: usize,
    max_events: usize,
    total_bytes: usize,
    events: VecDeque<RingEvent>,
    retained_from: Cursor,
    current: Cursor,
    geometry_at_retained_from: Geometry,
    current_geometry: Geometry,
}

impl EventRing {
    pub const DEFAULT_MAX_EVENTS: usize = 65_536;

    pub fn new(initial_geometry: Geometry) -> Self {
        Self::with_capacity(
            initial_geometry,
            DEFAULT_SESSION_RING_BYTES,
            Self::DEFAULT_MAX_EVENTS,
        )
    }

    pub fn with_capacity(initial_geometry: Geometry, max_bytes: usize, max_events: usize) -> Self {
        Self {
            max_bytes: max_bytes.max(1024),
            max_events: max_events.max(16),
            total_bytes: 0,
            events: VecDeque::new(),
            retained_from: Cursor::ZERO,
            current: Cursor::ZERO,
            geometry_at_retained_from: initial_geometry,
            current_geometry: initial_geometry,
        }
    }

    pub fn retained_from(&self) -> Cursor {
        self.retained_from
    }

    pub fn current(&self) -> Cursor {
        self.current
    }

    pub fn current_geometry(&self) -> Geometry {
        self.current_geometry
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn len(&self) -> usize {
        self.events.len()
    }

    pub fn is_empty(&self) -> bool {
        self.events.is_empty()
    }

    /// Append raw PTY output, automatically splitting chunks > `MAX_DATA_BODY_LEN` (or preferred chunk).
    /// Returns the created `RingEvent`s in sequence order.
    pub fn push_data(&mut self, data: &[u8], max_chunk: usize) -> Vec<RingEvent> {
        let chunk_cap = max_chunk.clamp(1, MAX_DATA_BODY_LEN);
        let mut created = Vec::new();
        for slice in data.chunks(chunk_cap) {
            let ev = RingEvent::Data {
                event_seq: self.current.event(),
                output_offset: self.current.byte(),
                bytes: slice.to_vec(),
            };
            self.current = ev.cursor_after();
            self.total_bytes += slice.len();
            self.events.push_back(ev.clone());
            created.push(ev);
            self.evict_if_needed();
        }
        created
    }

    /// Record an actual applied PTY resize. Returns `None` if geometry did not change.
    pub fn push_resize(&mut self, geometry: Geometry) -> Option<RingEvent> {
        if geometry == self.current_geometry {
            return None;
        }
        let ev = RingEvent::Resize {
            event_seq: self.current.event(),
            output_offset: self.current.byte(),
            geometry,
        };
        self.current = ev.cursor_after();
        self.current_geometry = geometry;
        self.events.push_back(ev.clone());
        self.evict_if_needed();
        Some(ev)
    }

    fn evict_if_needed(&mut self) {
        while self.total_bytes > self.max_bytes || self.events.len() > self.max_events {
            let Some(front) = self.events.pop_front() else {
                break;
            };
            match &front {
                RingEvent::Data { bytes, .. } => {
                    self.total_bytes = self.total_bytes.saturating_sub(bytes.len());
                }
                RingEvent::Resize { geometry, .. } => {
                    self.geometry_at_retained_from = *geometry;
                }
            }
            self.retained_from = front.cursor_after();
        }
    }

    /// Atomically evaluate an `ATTACH` resume request against the currently retained window.
    pub fn plan_attach(&self, resume_cursor: Option<Cursor>) -> AttachPlan {
        let Some(req) = resume_cursor else {
            // WIRE-SPEC §4: null cursor with full history from (0,0) can replay from (0,0);
            // if history has been evicted, MUST NOT silently resume from retained_from -> Gap.
            if self.retained_from == Cursor::ZERO {
                return AttachPlan::Replay {
                    from: Cursor::ZERO,
                    cutover: self.current,
                    geometry_at_from: self.geometry_at_retained_from,
                };
            }
            return AttachPlan::Gap {
                requested: None,
                retained_from: self.retained_from,
                current: self.current,
                reason: GapReason::NoTrustedBaseline,
            };
        };

        // Requested older than retained window -> explicit Gap.
        if req.event() < self.retained_from.event() || req.byte() < self.retained_from.byte() {
            return AttachPlan::Gap {
                requested: Some(req),
                retained_from: self.retained_from,
                current: self.current,
                reason: GapReason::EvictedFromRing,
            };
        }

        // Exact match with `current` -> zero historical events to replay, immediate cutover.
        if req == self.current {
            return AttachPlan::Replay {
                from: req,
                cutover: self.current,
                geometry_at_from: self.current_geometry,
            };
        }

        // Exact match with `retained_from`.
        if req == self.retained_from {
            return AttachPlan::Replay {
                from: req,
                cutover: self.current,
                geometry_at_from: self.geometry_at_retained_from,
            };
        }

        // Otherwise `req` must match an exact event boundary inside `self.events`.
        let mut geom = self.geometry_at_retained_from;
        for ev in &self.events {
            if ev.event_seq() == req.event() {
                if ev.output_offset() == req.byte() {
                    return AttachPlan::Replay {
                        from: req,
                        cutover: self.current,
                        geometry_at_from: geom,
                    };
                } else {
                    return AttachPlan::Gap {
                        requested: Some(req),
                        retained_from: self.retained_from,
                        current: self.current,
                        reason: GapReason::CursorNotAligned,
                    };
                }
            }
            if let RingEvent::Resize { geometry, .. } = ev {
                geom = *geometry;
            }
        }

        AttachPlan::Gap {
            requested: Some(req),
            retained_from: self.retained_from,
            current: self.current,
            reason: GapReason::CursorNotAligned,
        }
    }

    /// Fetch the next event strictly at `cursor`. Returns `None` if caught up to `current`,
    /// or `Err(GapReason::EvictedFromRing)` if `cursor` has been evicted before sending.
    pub fn next_event_at(&self, cursor: Cursor) -> Result<Option<RingEvent>, GapReason> {
        if cursor == self.current {
            return Ok(None);
        }
        if cursor.event() < self.retained_from.event() || cursor.byte() < self.retained_from.byte()
        {
            return Err(GapReason::EvictedFromRing);
        }
        let offset = (cursor.event() - self.retained_from.event()) as usize;
        match self.events.get(offset) {
            Some(ev) if ev.event_seq() == cursor.event() && ev.output_offset() == cursor.byte() => {
                Ok(Some(ev.clone()))
            }
            _ => Err(GapReason::CursorNotAligned),
        }
    }
}

// ============================================================================
// 2. Single-Writer Lease, Self-Takeover & Fail-Stop INPUT Pipeline (WIRE-SPEC §7)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeaseGrant {
    pub attachment_id: Id128,
    pub control_epoch: u64,
    pub ttl_ms: u32,
    pub takeover_token: TakeoverToken,
    /// Present if this grant atomically superseded a previous attachment via self-takeover.
    pub revoked_previous: Option<RevokeNotice>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokeNotice {
    pub attachment_id: Id128,
    pub control_epoch: u64,
    pub reason: RevokeReason,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriterError {
    WriterBusy,
    LeaseExpired,
    Unauthorized,
    PipelineLimitExceeded,
}

impl WriterError {
    pub fn wire_code(&self) -> ErrorCode {
        match self {
            Self::WriterBusy => ErrorCode::WriterBusy,
            Self::LeaseExpired => ErrorCode::LeaseExpired,
            Self::Unauthorized => ErrorCode::Unauthorized,
            Self::PipelineLimitExceeded => ErrorCode::ResourceLimit,
        }
    }
}

/// Outcome of the caller-provided PTY write function during `submit_input`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PtyWriteOutcome {
    Written(u32),
    Partial(u32),
    Rejected,
}

#[derive(Debug, Clone)]
struct ActiveLease {
    attachment_id: Id128,
    control_epoch: u64,
    expires_at_ms: u64,
    takeover_token: TakeoverToken,
    next_input_id: u64,
    fail_stopped: bool,
    input_history: VecDeque<(u64, InputResult)>,
}

impl ActiveLease {
    const MAX_INPUT_HISTORY: usize = 256;

    fn record_result(&mut self, input_id: u64, result: InputResult) {
        if self.input_history.len() >= Self::MAX_INPUT_HISTORY {
            self.input_history.pop_front();
        }
        self.input_history.push_back((input_id, result));
    }

    fn lookup_history(&self, input_id: u64) -> Option<InputResult> {
        self.input_history
            .iter()
            .rev()
            .find(|(id, _)| *id == input_id)
            .map(|(_, r)| r.clone())
    }
}

/// Single-writer fencing manager with monotonic clock TTL, same-instance `takeover_token`
/// self-takeover, and bounded fail-stop `INPUT` pipeline.
#[derive(Debug, Clone)]
pub struct WriterLeaseManager {
    ttl_ms: u32,
    last_control_epoch: u64,
    active: Option<ActiveLease>,
}

impl Default for WriterLeaseManager {
    fn default() -> Self {
        Self::new(DEFAULT_WRITER_TTL_MS)
    }
}

impl WriterLeaseManager {
    pub fn new(ttl_ms: u32) -> Self {
        Self {
            ttl_ms: ttl_ms.max(1000),
            last_control_epoch: 0,
            active: None,
        }
    }

    pub fn ttl_ms(&self) -> u32 {
        self.ttl_ms
    }

    pub fn active_writer(&self, now_ms: u64) -> Option<(Id128, u64)> {
        self.active.as_ref().and_then(|l| {
            if now_ms < l.expires_at_ms {
                Some((l.attachment_id, l.control_epoch))
            } else {
                None
            }
        })
    }

    /// Expire the active lease if `now_ms >= expires_at_ms`, returning a `RevokeNotice` if expired.
    pub fn poll_expiry(&mut self, now_ms: u64) -> Option<RevokeNotice> {
        if let Some(lease) = &self.active {
            if now_ms >= lease.expires_at_ms {
                let expired = self.active.take().unwrap();
                return Some(RevokeNotice {
                    attachment_id: expired.attachment_id,
                    control_epoch: expired.control_epoch,
                    reason: RevokeReason::Expired,
                });
            }
        }
        None
    }

    /// Attempt to acquire writer lease.
    ///
    /// - Cross-client contention without a valid `(prev_control_epoch, takeover_token)` returns `WriterBusy`.
    /// - Same-instance fast reconnect supplying matching `(prev_control_epoch, takeover_token)`
    ///   (verified in constant time) atomically bumps `control_epoch`, rotates `takeover_token`,
    ///   and returns `revoked_previous = Some(RevokeNotice { reason: SelfTakeover, .. })`.
    pub fn acquire(
        &mut self,
        attachment_id: Id128,
        prev_control_epoch: Option<u64>,
        takeover_token: Option<&TakeoverToken>,
        now_ms: u64,
    ) -> Result<LeaseGrant, WriterError> {
        let expired_notice = self.poll_expiry(now_ms);
        let mut revoked_previous = expired_notice;

        if let Some(current) = &self.active {
            let valid_self_takeover = match (prev_control_epoch, takeover_token) {
                (Some(prev_ep), Some(tok)) => {
                    prev_ep == current.control_epoch && current.takeover_token.ct_eq(tok)
                }
                _ => false,
            };
            if !valid_self_takeover {
                return Err(WriterError::WriterBusy);
            }
            let old = self.active.take().unwrap();
            revoked_previous = Some(RevokeNotice {
                attachment_id: old.attachment_id,
                control_epoch: old.control_epoch,
                reason: RevokeReason::SelfTakeover,
            });
        }

        self.last_control_epoch = self
            .last_control_epoch
            .checked_add(1)
            .expect("control_epoch must never wrap");
        let new_token = TakeoverToken::random();
        let control_epoch = self.last_control_epoch;

        self.active = Some(ActiveLease {
            attachment_id,
            control_epoch,
            expires_at_ms: now_ms.saturating_add(self.ttl_ms as u64),
            takeover_token: new_token.clone(),
            next_input_id: 1,
            fail_stopped: false,
            input_history: VecDeque::new(),
        });

        Ok(LeaseGrant {
            attachment_id,
            control_epoch,
            ttl_ms: self.ttl_ms,
            takeover_token: new_token,
            revoked_previous,
        })
    }

    pub fn renew(
        &mut self,
        attachment_id: Id128,
        control_epoch: u64,
        now_ms: u64,
    ) -> Result<u32, WriterError> {
        if let Some(lease) = &mut self.active {
            if lease.attachment_id != attachment_id || lease.control_epoch != control_epoch {
                return Err(WriterError::Unauthorized);
            }
            if now_ms >= lease.expires_at_ms {
                self.active = None;
                return Err(WriterError::LeaseExpired);
            }
            lease.expires_at_ms = now_ms.saturating_add(self.ttl_ms as u64);
            Ok(self.ttl_ms)
        } else {
            Err(WriterError::LeaseExpired)
        }
    }

    pub fn release(
        &mut self,
        attachment_id: Id128,
        control_epoch: u64,
    ) -> Result<RevokeNotice, WriterError> {
        if let Some(lease) = &self.active {
            if lease.attachment_id == attachment_id && lease.control_epoch == control_epoch {
                let removed = self.active.take().unwrap();
                return Ok(RevokeNotice {
                    attachment_id: removed.attachment_id,
                    control_epoch: removed.control_epoch,
                    reason: RevokeReason::Released,
                });
            }
        }
        Err(WriterError::Unauthorized)
    }

    /// Release any lease held by `attachment_id` (e.g. on DETACH or bridge drop).
    pub fn detach_attachment(&mut self, attachment_id: Id128) -> Option<RevokeNotice> {
        if self
            .active
            .as_ref()
            .is_some_and(|l| l.attachment_id == attachment_id)
        {
            let removed = self.active.take().unwrap();
            return Some(RevokeNotice {
                attachment_id: removed.attachment_id,
                control_epoch: removed.control_epoch,
                reason: RevokeReason::Detached,
            });
        }
        None
    }

    /// Revoke any active lease when the session exits.
    pub fn on_session_exit(&mut self) -> Option<RevokeNotice> {
        self.active.take().map(|removed| RevokeNotice {
            attachment_id: removed.attachment_id,
            control_epoch: removed.control_epoch,
            reason: RevokeReason::SessionExited,
        })
    }

    /// Verify active writer authorization (used before `RESIZE` or `INPUT`).
    pub fn authorize(
        &mut self,
        attachment_id: Id128,
        control_epoch: u64,
        now_ms: u64,
    ) -> Result<(), WriterError> {
        let Some(lease) = &self.active else {
            return Err(WriterError::LeaseExpired);
        };
        if lease.attachment_id != attachment_id || lease.control_epoch != control_epoch {
            return Err(WriterError::Unauthorized);
        }
        if now_ms >= lease.expires_at_ms {
            self.active = None;
            return Err(WriterError::LeaseExpired);
        }
        Ok(())
    }

    /// Validate and commit a single `INPUT` frame within the active lease, enforcing:
    /// - Fencing (`attachment_id` + `control_epoch` + TTL).
    /// - High-water deduplication (never re-writes an already processed `input_id`; evicted old IDs return `Unknown`).
    /// - Strict sequential ordering and **fail-stop** latching: once `input_id = k` produces `Partial`
    ///   or `Rejected` (or arrives out-of-order), every subsequent `input_id > k` in this lease is
    ///   immediately `Rejected` without calling `write_fn`.
    pub fn submit_input<F>(
        &mut self,
        attachment_id: Id128,
        control_epoch: u64,
        input_id: u64,
        data: &[u8],
        now_ms: u64,
        write_fn: F,
    ) -> Result<InputResult, WriterError>
    where
        F: FnOnce(&[u8]) -> PtyWriteOutcome,
    {
        self.authorize(attachment_id, control_epoch, now_ms)?;
        let lease = self.active.as_mut().unwrap();

        if input_id == 0 || data.is_empty() || data.len() > MAX_DATA_BODY_LEN {
            return Err(WriterError::Unauthorized);
        }

        // Duplicate / already processed input_id: never write again!
        if input_id < lease.next_input_id {
            if let Some(cached) = lease.lookup_history(input_id) {
                return Ok(cached);
            }
            return Ok(InputResult {
                input_id: CanonicalU64(input_id),
                status: InputStatus::Unknown,
                written_bytes: None,
            });
        }

        // Fail-stop already latched on this lease -> reject all subsequent input_ids.
        if lease.fail_stopped {
            let res = InputResult {
                input_id: CanonicalU64(input_id),
                status: InputStatus::Rejected,
                written_bytes: None,
            };
            lease.record_result(input_id, res.clone());
            if input_id == lease.next_input_id {
                lease.next_input_id += 1;
            }
            return Ok(res);
        }

        // Strict sequential check: gap/out-of-order latches fail-stop and rejects.
        if input_id != lease.next_input_id {
            lease.fail_stopped = true;
            let res = InputResult {
                input_id: CanonicalU64(input_id),
                status: InputStatus::Rejected,
                written_bytes: None,
            };
            lease.record_result(input_id, res.clone());
            return Ok(res);
        }

        // Execute atomic PTY write while holding lease authority.
        let outcome = write_fn(data);
        let res = match outcome {
            PtyWriteOutcome::Written(n) => InputResult {
                input_id: CanonicalU64(input_id),
                status: InputStatus::Written,
                written_bytes: Some(n),
            },
            PtyWriteOutcome::Partial(n) => {
                lease.fail_stopped = true;
                InputResult {
                    input_id: CanonicalU64(input_id),
                    status: InputStatus::Partial,
                    written_bytes: Some(n),
                }
            }
            PtyWriteOutcome::Rejected => {
                lease.fail_stopped = true;
                InputResult {
                    input_id: CanonicalU64(input_id),
                    status: InputStatus::Rejected,
                    written_bytes: None,
                }
            }
        };

        lease.next_input_id += 1;
        lease.record_result(input_id, res.clone());
        Ok(res)
    }
}

/// Client-side bounded `INPUT` pipeline window tracker (<=16 frames and <=64 KiB in-flight).
#[derive(Debug, Clone)]
pub struct InputPipelineWindow {
    max_frames: usize,
    max_bytes: usize,
    next_input_id: u64,
    inflight: VecDeque<(u64, usize)>,
    inflight_bytes: usize,
    fail_stopped: bool,
}

impl Default for InputPipelineWindow {
    fn default() -> Self {
        Self::new(MAX_INPUT_INFLIGHT_FRAMES, MAX_INPUT_INFLIGHT_BYTES)
    }
}

impl InputPipelineWindow {
    pub fn new(max_frames: usize, max_bytes: usize) -> Self {
        Self {
            max_frames: max_frames.max(1),
            max_bytes: max_bytes.max(1),
            next_input_id: 1,
            inflight: VecDeque::new(),
            inflight_bytes: 0,
            fail_stopped: false,
        }
    }

    pub fn inflight_frames(&self) -> usize {
        self.inflight.len()
    }

    pub fn inflight_bytes(&self) -> usize {
        self.inflight_bytes
    }

    pub fn is_fail_stopped(&self) -> bool {
        self.fail_stopped
    }

    pub fn can_send(&self, byte_len: usize) -> bool {
        !self.fail_stopped
            && byte_len > 0
            && byte_len <= self.max_bytes
            && self.inflight.len() < self.max_frames
            && self.inflight_bytes + byte_len <= self.max_bytes
    }

    pub fn reserve(&mut self, byte_len: usize) -> Result<u64, WriterError> {
        if !self.can_send(byte_len) {
            return Err(WriterError::PipelineLimitExceeded);
        }
        let id = self.next_input_id;
        self.next_input_id += 1;
        self.inflight.push_back((id, byte_len));
        self.inflight_bytes += byte_len;
        Ok(id)
    }

    /// 仅用于对端在写入账本前明确拒绝的尾帧。未知结果和部分写入禁止回退。
    pub fn cancel_unsent(&mut self, id: u64) {
        if self.inflight.back().is_some_and(|(x, _)| *x == id) && self.next_input_id == id + 1 {
            if let Some((_, bytes)) = self.inflight.pop_back() {
                self.inflight_bytes -= bytes;
                self.next_input_id = id;
            }
        }
    }

    pub fn on_result(&mut self, res: &InputResult) {
        let id = res.input_id.value();
        if let Some(pos) = self.inflight.iter().position(|(x, _)| *x == id) {
            let (_, bytes) = self.inflight.remove(pos).unwrap();
            self.inflight_bytes = self.inflight_bytes.saturating_sub(bytes);
        }
        if !matches!(res.status, InputStatus::Written) {
            self.fail_stopped = true;
        }
    }
}

// ============================================================================
// 3. Bounded Idempotency Ledger (WIRE-SPEC §8)
// ============================================================================

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpBegin {
    Proceed,
    Duplicate(OpOutcome),
    Conflict,
    ResourceLimit,
}

#[derive(Debug, Clone)]
struct OpEntry {
    param_hash: [u8; 32],
    outcome: OpOutcome,
    created_at_ms: u64,
}

/// Bounded idempotency ledger for `CREATE` and `TERMINATE` (default 4096 entries / 24h TTL).
#[derive(Debug, Clone)]
pub struct OpLedger {
    max_entries: usize,
    ttl_ms: u64,
    entries: HashMap<Id128, OpEntry>,
    order: VecDeque<Id128>,
}

impl Default for OpLedger {
    fn default() -> Self {
        Self::new(DEFAULT_OP_LEDGER_CAP, DEFAULT_OP_LEDGER_TTL_SECS * 1000)
    }
}

impl OpLedger {
    pub fn new(max_entries: usize, ttl_ms: u64) -> Self {
        Self {
            max_entries: max_entries.max(1),
            ttl_ms,
            entries: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    pub fn hash_params(domain: &str, canonical_bytes: &[u8]) -> [u8; 32] {
        let mut h = Sha256::new();
        h.update(domain.as_bytes());
        h.update(b"\0");
        h.update(canonical_bytes);
        h.finalize().into()
    }

    pub fn gc_expired(&mut self, now_ms: u64) {
        while let Some(front_id) = self.order.front().copied() {
            let expired = self
                .entries
                .get(&front_id)
                .map(|e| now_ms.saturating_sub(e.created_at_ms) >= self.ttl_ms)
                .unwrap_or(true);
            if expired {
                self.order.pop_front();
                self.entries.remove(&front_id);
            } else {
                break;
            }
        }
    }

    pub fn begin(&mut self, op_id: Id128, param_hash: [u8; 32], now_ms: u64) -> OpBegin {
        self.gc_expired(now_ms);
        if let Some(existing) = self.entries.get(&op_id) {
            if existing.param_hash == param_hash {
                return OpBegin::Duplicate(existing.outcome.clone());
            } else {
                return OpBegin::Conflict;
            }
        }
        if self.entries.len() >= self.max_entries {
            return OpBegin::ResourceLimit;
        }
        self.entries.insert(
            op_id,
            OpEntry {
                param_hash,
                outcome: OpOutcome::InProgress,
                created_at_ms: now_ms,
            },
        );
        self.order.push_back(op_id);
        OpBegin::Proceed
    }

    pub fn complete(&mut self, op_id: Id128, outcome: OpOutcome) {
        if let Some(entry) = self.entries.get_mut(&op_id) {
            entry.outcome = outcome;
        }
    }

    pub fn abort(&mut self, op_id: Id128) {
        self.entries.remove(&op_id);
        self.order.retain(|id| *id != op_id);
    }

    pub fn query(&mut self, op_id: Id128, now_ms: u64) -> Option<OpOutcome> {
        self.gc_expired(now_ms);
        self.entries.get(&op_id).map(|e| e.outcome.clone())
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

#[test]
fn rejected_before_ledger_restores_single_slot_and_sequence() {
    let mut w = InputPipelineWindow::new(1, 32);
    let id = w.reserve(10).unwrap();
    assert!(w.reserve(10).is_err());
    w.cancel_unsent(id + 1);
    assert_eq!(w.inflight_bytes(), 10);
    w.cancel_unsent(id);
    assert_eq!(w.inflight_bytes(), 0);
    assert_eq!(w.reserve(32).unwrap(), id);
}
