//! DEC 2026 Synchronized Output (`CSI ? 2026 h` / `CSI ? 2026 l`) frame coalescer.
//!
//! Modern TUIs (Claude Code, Codex CLI, Neovim, progress bars) wrap multi-chunk screen redraws
//! between `ESC[?2026h` (begin synchronized update) and `ESC[?2026l` (end synchronized update).
//! Buffering bytes between these markers lets the renderer paint the completed frame in one pass
//! with zero flicker, while a strict byte cap (`512 KiB`) and timeout (`200 ms`) guarantee that
//! an app crashing mid-frame can never stall terminal output.

use std::time::{Duration, Instant};

const BEGIN_SYNC: &[u8] = b"\x1b[?2026h";
const END_SYNC: &[u8] = b"\x1b[?2026l";

pub const DEFAULT_SYNC_MAX_BYTES: usize = 512 * 1024;
pub const DEFAULT_SYNC_TIMEOUT: Duration = Duration::from_millis(200);

#[derive(Debug)]
pub struct SyncOutputCoalescer {
    in_sync: bool,
    sync_started_at: Option<Instant>,
    sync_buf: Vec<u8>,
    /// Up to 7 trailing bytes that might be a prefix of BEGIN_SYNC or END_SYNC across chunk splits.
    carry: Vec<u8>,
    max_bytes: usize,
    timeout: Duration,
    /// Counters for telemetry / M2-M3 flicker-reduction measurement.
    completed_frames: u64,
    forced_flushes: u64,
}

impl Default for SyncOutputCoalescer {
    fn default() -> Self {
        Self::new(DEFAULT_SYNC_MAX_BYTES, DEFAULT_SYNC_TIMEOUT)
    }
}

impl SyncOutputCoalescer {
    pub fn new(max_bytes: usize, timeout: Duration) -> Self {
        Self {
            in_sync: false,
            sync_started_at: None,
            sync_buf: Vec::new(),
            carry: Vec::new(),
            max_bytes: max_bytes.max(4096),
            timeout,
            completed_frames: 0,
            forced_flushes: 0,
        }
    }

    pub fn is_in_sync(&self) -> bool {
        self.in_sync
    }

    pub fn completed_frames(&self) -> u64 {
        self.completed_frames
    }

    pub fn forced_flushes(&self) -> u64 {
        self.forced_flushes
    }

    /// Feed raw PTY bytes and return zero or more atomic chunks ready to commit to the renderer.
    pub fn push(&mut self, chunk: &[u8], now: Instant) -> Vec<Vec<u8>> {
        let mut ready = Vec::new();
        if chunk.is_empty() {
            if let Some(flushed) = self.poll_timeout(now) {
                ready.push(flushed);
            }
            return ready;
        }

        let mut data = std::mem::take(&mut self.carry);
        data.extend_from_slice(chunk);

        let mut pos = 0usize;
        while pos < data.len() {
            if !self.in_sync {
                if let Some(rel) = find_subslice(&data[pos..], BEGIN_SYNC) {
                    if rel > 0 {
                        ready.push(data[pos..pos + rel].to_vec());
                    }
                    pos += rel + BEGIN_SYNC.len();
                    self.in_sync = true;
                    self.sync_started_at = Some(now);
                    self.sync_buf.clear();
                } else {
                    // Preserve any partial prefix of BEGIN_SYNC at the tail.
                    let keep = trailing_prefix_len(&data[pos..], BEGIN_SYNC);
                    let emit_end = data.len() - keep;
                    if emit_end > pos {
                        ready.push(data[pos..emit_end].to_vec());
                    }
                    self.carry.extend_from_slice(&data[emit_end..]);
                    break;
                }
            } else if let Some(rel) = find_subslice(&data[pos..], END_SYNC) {
                self.sync_buf.extend_from_slice(&data[pos..pos + rel]);
                pos += rel + END_SYNC.len();
                self.in_sync = false;
                self.sync_started_at = None;
                self.completed_frames += 1;
                if !self.sync_buf.is_empty() {
                    ready.push(std::mem::take(&mut self.sync_buf));
                }
            } else {
                let keep = trailing_prefix_len(&data[pos..], END_SYNC);
                let body_end = data.len() - keep;
                if body_end > pos {
                    self.sync_buf.extend_from_slice(&data[pos..body_end]);
                }
                self.carry.extend_from_slice(&data[body_end..]);

                // Safety cap: release buffer if an application exceeds 512 KiB inside a single sync frame.
                if self.sync_buf.len() >= self.max_bytes {
                    self.in_sync = false;
                    self.sync_started_at = None;
                    self.forced_flushes += 1;
                    let mut out = std::mem::take(&mut self.sync_buf);
                    out.extend_from_slice(&self.carry);
                    self.carry.clear();
                    ready.push(out);
                }
                break;
            }
        }

        if let Some(flushed) = self.poll_timeout(now) {
            ready.push(flushed);
        }
        ready
    }

    /// Flush buffered synchronized output if `timeout` (default 200ms) has elapsed.
    pub fn poll_timeout(&mut self, now: Instant) -> Option<Vec<u8>> {
        if !self.in_sync {
            return None;
        }
        let started = self.sync_started_at?;
        if now.saturating_duration_since(started) >= self.timeout {
            self.in_sync = false;
            self.sync_started_at = None;
            self.forced_flushes += 1;
            let mut out = std::mem::take(&mut self.sync_buf);
            out.extend_from_slice(&self.carry);
            self.carry.clear();
            if !out.is_empty() {
                return Some(out);
            }
        }
        None
    }
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn trailing_prefix_len(slice: &[u8], marker: &[u8]) -> usize {
    let max_check = (marker.len() - 1).min(slice.len());
    for len in (1..=max_check).rev() {
        if slice[slice.len() - len..] == marker[..len] {
            return len;
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesces_split_dec_2026_frame_into_single_commit() {
        let mut c = SyncOutputCoalescer::default();
        let t0 = Instant::now();

        // Plain output passes immediately
        assert_eq!(c.push(b"plain ", t0), vec![b"plain ".to_vec()]);
        // Split ESC[?2026h across chunks
        assert!(c.push(b"\x1b[?20", t0).is_empty());
        assert!(c.push(b"26hframe-part-1 ", t0).is_empty());
        assert!(c.is_in_sync());
        assert!(c.push(b"frame-part-2\x1b[?20", t0).is_empty());
        // Closing marker emits complete atomic frame
        let out = c.push(b"26lafter", t0);
        assert_eq!(
            out,
            vec![b"frame-part-1 frame-part-2".to_vec(), b"after".to_vec()]
        );
        assert!(!c.is_in_sync());
        assert_eq!(c.completed_frames(), 1);
        assert_eq!(c.forced_flushes(), 0);
    }

    #[test]
    fn timeout_and_cap_prevent_broken_app_stall() {
        let mut c = SyncOutputCoalescer::new(4096, Duration::from_millis(200));
        let t0 = Instant::now();
        assert!(c.push(b"\x1b[?2026hstuck-frame", t0).is_empty());
        assert!(c.poll_timeout(t0 + Duration::from_millis(100)).is_none());
        let flushed = c
            .poll_timeout(t0 + Duration::from_millis(205))
            .expect("must flush after timeout");
        assert_eq!(flushed, b"stuck-frame");
        assert!(!c.is_in_sync());
        assert_eq!(c.forced_flushes(), 1);

        // Cap overflow safety
        let big = vec![b'A'; 5000];
        let mut payload = b"\x1b[?2026h".to_vec();
        payload.extend_from_slice(&big);
        let out = c.push(&payload, t0);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].len(), 5000);
        assert!(!c.is_in_sync());
        assert_eq!(c.forced_flushes(), 2);
    }
}
