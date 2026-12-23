//! Per-PTY, in-memory hints. Never interpret OSC as permission to send input.
use crate::pty::PtyHandle;
use remote_protocol::messages::{AgentStatus, ForegroundAgent};
use remote_protocol::PtyWriteOutcome;

#[derive(Default)]
pub(crate) struct AgentTracker {
    escape: bool,
    osc: Option<Vec<u8>>,
    prompt: bool,
    pending_line: bool,
    ready: bool,
    pub tool: Option<ForegroundAgent>,
    pub phase: Option<AgentStatus>,
}

impl AgentTracker {
    pub fn ready(&self, pty: &PtyHandle) -> bool {
        self.ready && pty.shell_in_foreground()
    }

    pub fn write(&mut self, pty: &PtyHandle, data: &[u8], launch: bool) -> PtyWriteOutcome {
        let tool = if launch {
            if !self.ready(pty) {
                return PtyWriteOutcome::Rejected;
            }
            if data == remote_protocol::agent::persistent_command(true).as_bytes() {
                Some(ForegroundAgent::Claude)
            } else if data == remote_protocol::agent::persistent_command(false).as_bytes()
                || data == remote_protocol::agent::codex_model_command().as_bytes()
            {
                Some(ForegroundAgent::Codex)
            } else {
                return PtyWriteOutcome::Rejected;
            }
        } else {
            None
        };
        // Consume the empty prompt even on partial write. Only a new prompt can re-arm.
        self.invalidate_prompt(data);
        let outcome = pty.write_input(data);
        if let (Some(tool), PtyWriteOutcome::Written(n)) = (tool, &outcome) {
            if *n as usize == data.len() {
                self.tool = Some(tool);
                self.phase = None;
            }
        }
        outcome
    }

    fn invalidate_prompt(&mut self, data: &[u8]) {
        self.prompt = false;
        self.ready = false;
        // A new prompt can still be queued behind the next line of a paste.
        // Never treat its arrival as clearing the unterminated suffix.
        self.pending_line = !matches!(data.last(), Some(b'\r' | b'\n' | 3));
    }

    pub fn feed(&mut self, data: &[u8]) {
        // Bound carry across arbitrary PTY reads. Accept BEL and ST, never retain arbitrary titles.
        for &b in data {
            if self.escape {
                self.escape = false;
                if b == b'\\' {
                    if let Some(seq) = self.osc.take() {
                        self.event(&seq)
                    }
                    continue;
                }
                self.osc = None;
                if b == b']' {
                    self.osc = Some(Vec::new());
                    continue;
                }
            }
            if b == 0x1b {
                self.escape = true;
                continue;
            }
            if let Some(seq) = &mut self.osc {
                if b == 7 {
                    let event = self.osc.take().unwrap();
                    self.event(&event)
                } else if seq.len() >= 48 || !b.is_ascii_graphic() {
                    self.osc = None
                } else {
                    seq.push(b)
                }
            }
        }
    }

    fn event(&mut self, seq: &[u8]) {
        match seq {
            b"133;A" => {
                self.prompt = true;
                self.ready = false;
                self.tool = None;
                self.phase = None;
            }
            b"133;B" => {
                self.ready = self.prompt && !self.pending_line;
                self.prompt = false;
            }
            b"133;C" => {
                self.prompt = false;
                self.ready = false;
            }
            _ if seq == b"133;D" || seq.starts_with(b"133;D;") => {
                self.prompt = false;
                self.ready = false;
                self.tool = None;
                self.phase = None;
            }
            _ => {
                let Some(tool) = self.tool else { return };
                let Some(payload) = seq
                    .strip_prefix(b"777;TinySSH;1;")
                    .and_then(|s| s.strip_prefix(tool.as_str().as_bytes()))
                else {
                    return;
                };
                self.phase = Some(match payload {
                    b";waiting" => AgentStatus::Waiting,
                    b";working" => AgentStatus::Working,
                    b";done" => AgentStatus::Done,
                    _ => return,
                });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn delayed_prompt_cannot_arm_over_typeahead() {
        let mut tracker = AgentTracker::default();
        let prompt = b"\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07";
        tracker.invalidate_prompt(b"echo ok\rpartial");
        tracker.feed(prompt);
        assert!(!tracker.ready);
        tracker.invalidate_prompt(b"\x03");
        tracker.feed(prompt);
        assert!(tracker.ready);
    }

    #[test]
    fn requires_launch_and_prompt_pair_and_forgets_exit() {
        let mut a = AgentTracker::default();
        a.feed(b"\x1b]133;B\x07\x1b]777;TinySSH;1;codex;waiting\x07");
        assert!(!a.ready && a.phase.is_none());
        a.feed(b"\x1b]133;A\x07\x1b]133;B\x07");
        assert!(a.ready);
        a.feed(b"\x1b]133;C\x07");
        assert!(!a.ready);
        a.tool = Some(ForegroundAgent::Codex);
        for &b in b"\x1b]777;TinySSH;1;codex;waiting\x1b\\" {
            a.feed(&[b])
        }
        a.feed(b"\x1b]777;TinySSH;1;claude;done\x07\x1b]777;TinySSH;1;codex;done;extra\x07");
        assert_eq!(a.phase, Some(AgentStatus::Waiting));
        a.feed(b"\x1b]777;TinySSH;1;codex;working\x07");
        assert_eq!(a.phase, Some(AgentStatus::Working));
        a.feed(b"\x1b]777;TinySSH;1;codex;done\x07");
        assert_eq!(a.phase, Some(AgentStatus::Done));
        a.feed(b"\x1b]133;D;0\x07\x1b]777;TinySSH;1;codex;waiting\x07");
        assert!(a.phase.is_none() && a.tool.is_none());
    }
}
