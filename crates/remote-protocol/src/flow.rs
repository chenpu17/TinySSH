use std::collections::{HashMap, VecDeque};

use crate::error::ProtocolError;
use crate::frame::RawFrame;
use crate::{
    DEFAULT_SINGLE_STREAM_CREDIT_INITIAL, MAX_BRIDGE_OUTSTANDING_CREDIT, MAX_CONTROL_QUEUE_BYTES,
    MAX_SINGLE_STREAM_CREDIT,
};

/// Server-side credit enforcement across all logical streams on a single bridge.
///
/// Enforces WIRE-SPEC §6 invariants:
/// - `credit_total` is monotonically non-decreasing per stream.
/// - Per-stream remaining credit (`credit_total - sent_total`) <= `max_single_stream_credit`.
/// - Sum of remaining credits across all streams <= `max_bridge_outstanding_credit`.
/// - `credit_total == sent_total` (available = 0, e.g. mobile background silence) is strictly valid.
#[derive(Debug, Clone)]
pub struct CreditTracker {
    max_single_stream_credit: u64,
    max_bridge_outstanding_credit: u64,
    streams: HashMap<u32, StreamCreditState>,
}

#[derive(Debug, Clone, Copy, Default)]
struct StreamCreditState {
    credit_total: u64,
    sent_total: u64,
}

impl Default for CreditTracker {
    fn default() -> Self {
        Self::new(
            MAX_SINGLE_STREAM_CREDIT as u64,
            MAX_BRIDGE_OUTSTANDING_CREDIT as u64,
        )
    }
}

impl CreditTracker {
    pub fn new(max_single_stream_credit: u64, max_bridge_outstanding_credit: u64) -> Self {
        Self {
            max_single_stream_credit,
            max_bridge_outstanding_credit,
            streams: HashMap::new(),
        }
    }

    pub fn register_stream(&mut self, stream_id: u32) {
        self.streams.entry(stream_id).or_default();
    }

    pub fn remove_stream(&mut self, stream_id: u32) {
        self.streams.remove(&stream_id);
    }

    /// Total outstanding unused credit across the entire bridge.
    pub fn bridge_outstanding(&self) -> u64 {
        self.streams
            .values()
            .map(|s| s.credit_total.saturating_sub(s.sent_total))
            .fold(0u64, |acc, v| acc.saturating_add(v))
    }

    /// Remaining authorized encoded frame bytes for a stream.
    pub fn available(&self, stream_id: u32) -> u64 {
        self.streams
            .get(&stream_id)
            .map(|s| s.credit_total.saturating_sub(s.sent_total))
            .unwrap_or(0)
    }

    pub fn sent_total(&self, stream_id: u32) -> u64 {
        self.streams
            .get(&stream_id)
            .map(|s| s.sent_total)
            .unwrap_or(0)
    }

    pub fn credit_total(&self, stream_id: u32) -> u64 {
        self.streams
            .get(&stream_id)
            .map(|s| s.credit_total)
            .unwrap_or(0)
    }

    /// Apply a client `STREAM_CREDIT(credit_total)` update.
    pub fn apply_credit(
        &mut self,
        stream_id: u32,
        new_credit_total: u64,
    ) -> Result<(), ProtocolError> {
        let Some(current) = self.streams.get(&stream_id).copied() else {
            return Err(ProtocolError::CreditViolation(format!(
                "unknown stream {stream_id}"
            )));
        };
        if new_credit_total < current.credit_total {
            return Err(ProtocolError::CreditViolation(format!(
                "non-monotonic credit_total on stream {stream_id}: {} < {}",
                new_credit_total, current.credit_total
            )));
        }
        let new_remaining = new_credit_total - current.sent_total;
        if new_remaining > self.max_single_stream_credit {
            return Err(ProtocolError::CreditViolation(format!(
                "stream {stream_id} remaining credit {new_remaining} exceeds cap {}",
                self.max_single_stream_credit
            )));
        }

        let old_remaining = current.credit_total - current.sent_total;
        let other_outstanding = self.bridge_outstanding() - old_remaining;
        let new_bridge_outstanding = other_outstanding
            .checked_add(new_remaining)
            .ok_or_else(|| ProtocolError::CreditViolation("bridge credit overflow".into()))?;
        if new_bridge_outstanding > self.max_bridge_outstanding_credit {
            return Err(ProtocolError::CreditViolation(format!(
                "bridge outstanding credit {new_bridge_outstanding} exceeds cap {}",
                self.max_bridge_outstanding_credit
            )));
        }

        self.streams.get_mut(&stream_id).unwrap().credit_total = new_credit_total;
        Ok(())
    }

    /// Check whether a frame costing `encoded_frame_bytes` can be sent on `stream_id`.
    pub fn can_send(&self, stream_id: u32, encoded_frame_bytes: u64) -> bool {
        self.available(stream_id) >= encoded_frame_bytes
    }

    /// Charge `encoded_frame_bytes` (`len + 4`) for a sent `DATA` or `RESIZE_EVENT` frame.
    pub fn charge(
        &mut self,
        stream_id: u32,
        encoded_frame_bytes: u64,
    ) -> Result<(), ProtocolError> {
        let Some(state) = self.streams.get_mut(&stream_id) else {
            return Err(ProtocolError::CreditViolation(format!(
                "unknown stream {stream_id}"
            )));
        };
        let next_sent = state
            .sent_total
            .checked_add(encoded_frame_bytes)
            .ok_or_else(|| ProtocolError::CreditViolation("sent_total overflow".into()))?;
        if next_sent > state.credit_total {
            return Err(ProtocolError::CreditViolation(format!(
                "stream {stream_id} attempted to send {next_sent} > credit_total {}",
                state.credit_total
            )));
        }
        state.sent_total = next_sent;
        Ok(())
    }
}

/// Client-side BDP-adaptive credit controller (WIRE-SPEC §6).
///
/// Starts with a small initial window (32–64 KiB) and scales smoothly toward `max_window`
/// only when observed drain rate justifies it, targeting a bounded 100–200ms queue delay
/// so Ctrl-C stops output quickly even over a 1 Mbps / 100ms link.
/// Also supports explicit `muted` mode (`credit=0` silence for mobile backgrounding).
#[derive(Debug, Clone)]
pub struct AdaptiveCreditController {
    min_window: u64,
    max_window: u64,
    target_queue_ms: u64,
    current_window: u64,
    consumed_total: u64,
    granted_total: u64,
    sample_bytes: u64,
    sample_ms: u64,
    ewma_bytes_per_sec: Option<f64>,
    muted: bool,
}

impl Default for AdaptiveCreditController {
    fn default() -> Self {
        Self::new(
            // 至少能容纳一次 16 KiB PTY 读取、帧头与补充信用的阈值。
            32 * 1024,
            DEFAULT_SINGLE_STREAM_CREDIT_INITIAL as u64,
            MAX_SINGLE_STREAM_CREDIT as u64,
            150,
        )
    }
}

impl AdaptiveCreditController {
    pub fn new(
        min_window: u64,
        initial_window: u64,
        max_window: u64,
        target_queue_ms: u64,
    ) -> Self {
        let clamped_init = initial_window.clamp(min_window, max_window);
        Self {
            min_window,
            max_window,
            target_queue_ms: target_queue_ms.clamp(50, 500),
            current_window: clamped_init,
            consumed_total: 0,
            granted_total: 0,
            sample_bytes: 0,
            sample_ms: 0,
            ewma_bytes_per_sec: None,
            muted: false,
        }
    }

    pub fn current_window(&self) -> u64 {
        self.current_window
    }

    pub fn granted_total(&self) -> u64 {
        self.granted_total
    }

    pub fn consumed_total(&self) -> u64 {
        self.consumed_total
    }

    pub fn is_muted(&self) -> bool {
        self.muted
    }

    /// Enable/disable legitimate silence (`credit=0` available when muted).
    pub fn set_muted(&mut self, muted: bool) {
        self.muted = muted;
    }

    /// Record consumed frame bytes over `elapsed_ms` (and optional measured `rtt_ms`)
    /// to update the BDP-adaptive window size.
    pub fn record_consumed(
        &mut self,
        encoded_frame_bytes: u64,
        elapsed_ms: u64,
        rtt_ms: Option<u64>,
    ) {
        self.consumed_total = self.consumed_total.saturating_add(encoded_frame_bytes);
        // SSH 常把多帧一次交给 pump。逐帧按 1ms 估速会把同一批的尾帧
        // 当成高速链路，过度补充信用，导致中断确认排在数秒输出之后。
        self.sample_bytes = self.sample_bytes.saturating_add(encoded_frame_bytes);
        self.sample_ms = self.sample_ms.saturating_add(elapsed_ms);
        if self.sample_ms >= 50 && self.sample_bytes > 0 {
            let sample_bps = self.sample_bytes as f64 * 1000.0 / self.sample_ms as f64;
            self.sample_bytes = 0;
            self.sample_ms = 0;
            let smoothed = match self.ewma_bytes_per_sec {
                Some(prev) => prev * 0.7 + sample_bps * 0.3,
                None => sample_bps,
            };
            self.ewma_bytes_per_sec = Some(smoothed);

            // Target in-flight bytes = rate * (target_queue_ms + rtt_ms)
            let horizon_ms = self.target_queue_ms + rtt_ms.unwrap_or(0).min(250);
            let target = ((smoothed * (horizon_ms as f64)) / 1000.0) as u64;
            self.current_window = target.clamp(self.min_window, self.max_window);
        }
    }

    /// Compute the next `STREAM_CREDIT(credit_total)` to send, if replenishment is warranted
    /// and allowed by the bridge-wide remaining credit budget.
    ///
    /// Returns `None` when muted or when replenishment delta is below threshold.
    pub fn next_credit_grant(&mut self, bridge_budget_remaining: u64) -> Option<u64> {
        if self.muted {
            return None;
        }
        let desired_total = self.consumed_total.saturating_add(self.current_window);
        if desired_total <= self.granted_total {
            return None;
        }
        let delta = desired_total - self.granted_total;
        // Grant immediately on initial 0 grant or once at least 25% of current window freed.
        let threshold = if self.granted_total == 0 {
            1
        } else {
            (self.current_window / 4).max(4096)
        };
        if delta < threshold {
            return None;
        }
        let allowed_delta = delta.min(bridge_budget_remaining);
        if allowed_delta == 0 {
            return None;
        }
        self.granted_total = self.granted_total.saturating_add(allowed_delta);
        Some(self.granted_total)
    }
}

/// Deficit Round-Robin + bounded control-priority frame scheduler for bridge output (WIRE-SPEC §6).
///
/// Guarantees:
/// - Control queue is strictly bounded (`max_control_queue_bytes`, default 256 KiB).
/// - Control frames get bounded priority (at most `max_control_burst` consecutively) so data streams never starve.
/// - Active data streams are served in fair DRR rounds (`quantum = 16 KiB`), preserving per-stream FIFO order.
#[derive(Debug)]
pub struct DrrScheduler {
    max_control_queue_bytes: usize,
    control_queue_bytes: usize,
    control_queue: VecDeque<RawFrame>,
    max_control_burst: usize,
    consecutive_control: usize,

    quantum: usize,
    stream_bytes: usize,
    stream_queues: HashMap<u32, VecDeque<RawFrame>>,
    deficits: HashMap<u32, usize>,
    active_ring: VecDeque<u32>,
}

impl Default for DrrScheduler {
    fn default() -> Self {
        Self::new(MAX_CONTROL_QUEUE_BYTES, 16 * 1024, 4)
    }
}

impl DrrScheduler {
    pub fn new(max_control_queue_bytes: usize, quantum: usize, max_control_burst: usize) -> Self {
        Self {
            max_control_queue_bytes,
            control_queue_bytes: 0,
            control_queue: VecDeque::new(),
            max_control_burst: max_control_burst.max(1),
            consecutive_control: 0,
            quantum: quantum.max(1024),
            stream_bytes: 0,
            stream_queues: HashMap::new(),
            deficits: HashMap::new(),
            active_ring: VecDeque::new(),
        }
    }

    pub fn control_queue_bytes(&self) -> usize {
        self.control_queue_bytes
    }

    pub fn pending_stream_bytes(&self) -> usize {
        self.stream_bytes
    }

    pub fn pending_stream_frames(&self, stream_id: u32) -> usize {
        self.stream_queues
            .get(&stream_id)
            .map(|q| q.len())
            .unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.control_queue.is_empty() && self.active_ring.is_empty()
    }

    /// Enqueue a control frame with strict queue byte bound.
    pub fn push_control(&mut self, frame: RawFrame) -> Result<(), ProtocolError> {
        let size = frame.encoded_len();
        if self.control_queue_bytes + size > self.max_control_queue_bytes {
            return Err(ProtocolError::ResourceLimit(format!(
                "control queue limit {} bytes exceeded",
                self.max_control_queue_bytes
            )));
        }
        self.control_queue_bytes += size;
        self.control_queue.push_back(frame);
        Ok(())
    }

    /// Enqueue a data/event frame for a logical stream (FIFO within stream).
    pub fn push_stream(&mut self, stream_id: u32, frame: RawFrame) {
        self.stream_bytes += frame.encoded_len();
        let queue = self.stream_queues.entry(stream_id).or_default();
        let was_empty = queue.is_empty();
        queue.push_back(frame);
        if was_empty {
            self.active_ring.push_back(stream_id);
            self.deficits.entry(stream_id).or_insert(0);
        }
    }

    /// Discard all queued frames for a closed/revoked/gapped stream.
    pub fn drop_stream(&mut self, stream_id: u32) {
        if let Some(frames) = self.stream_queues.remove(&stream_id) {
            self.stream_bytes -= frames.iter().map(RawFrame::encoded_len).sum::<usize>();
        }
        self.deficits.remove(&stream_id);
        self.active_ring.retain(|&id| id != stream_id);
    }

    /// Pop the next frame to transmit on the wire.
    pub fn pop_next(&mut self) -> Option<RawFrame> {
        let has_data = !self.active_ring.is_empty();
        let has_control = !self.control_queue.is_empty();

        if has_control && (!has_data || self.consecutive_control < self.max_control_burst) {
            let frame = self.control_queue.pop_front().unwrap();
            self.control_queue_bytes = self.control_queue_bytes.saturating_sub(frame.encoded_len());
            self.consecutive_control += 1;
            return Some(frame);
        }

        if has_data {
            if let Some(frame) = self.pop_drr_data() {
                self.stream_bytes -= frame.encoded_len();
                self.consecutive_control = 0;
                return Some(frame);
            }
        }

        if let Some(frame) = self.control_queue.pop_front() {
            self.control_queue_bytes = self.control_queue_bytes.saturating_sub(frame.encoded_len());
            self.consecutive_control += 1;
            return Some(frame);
        }

        None
    }

    fn pop_drr_data(&mut self) -> Option<RawFrame> {
        // Guard iterations to prevent infinite loops even with max-sized 64 KiB frames.
        let max_rounds = self.active_ring.len().saturating_mul(8).max(8);
        for _ in 0..max_rounds {
            let stream_id = self.active_ring.pop_front()?;
            let Some(queue) = self.stream_queues.get_mut(&stream_id) else {
                self.deficits.remove(&stream_id);
                continue;
            };
            let Some(front) = queue.front() else {
                self.stream_queues.remove(&stream_id);
                self.deficits.remove(&stream_id);
                continue;
            };

            let cost = front.encoded_len();
            let deficit = self.deficits.entry(stream_id).or_insert(0);
            *deficit = deficit.saturating_add(self.quantum);

            if *deficit >= cost {
                *deficit -= cost;
                let frame = queue.pop_front().unwrap();
                if !queue.is_empty() {
                    self.active_ring.push_back(stream_id);
                } else {
                    self.stream_queues.remove(&stream_id);
                    self.deficits.remove(&stream_id);
                }
                return Some(frame);
            } else {
                // Not enough quantum yet; rotate to back and accumulate next round.
                self.active_ring.push_back(stream_id);
            }
        }
        None
    }
}
