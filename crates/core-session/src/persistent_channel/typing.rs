//! Single-frame typeahead. The first key never waits for a timer. Only printable
//! human input still waiting for the stream lock can share a frame.
use session_api::{Error, Result};
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::oneshot;

type Reply = oneshot::Sender<Result<()>>;
#[derive(Default)]
struct Group {
    bytes: Vec<u8>,
    waiters: Vec<Reply>,
}
type Shared = Mutex<Option<Group>>;
#[derive(Default)]
struct State {
    generation: u64,
    tail: Weak<Shared>,
}

#[derive(Default)]
pub(super) struct Typeahead(Mutex<State>);

pub(super) enum Ticket<'a> {
    Joined(oneshot::Receiver<Result<()>>),
    Leader(Leader<'a>),
}

pub(super) struct Leader<'a> {
    owner: &'a Typeahead,
    generation: u64,
    group: Option<Arc<Shared>>,
    finished: bool,
}

impl Typeahead {
    pub(super) fn begin(&self, bytes: &[u8], human: bool) -> Ticket<'_> {
        let mut state = self.0.lock().unwrap();
        let printable = human
            && bytes.len() <= 64
            && std::str::from_utf8(bytes).is_ok_and(|s| !s.chars().any(char::is_control));
        if printable {
            if let Some(tail) = state.tail.upgrade() {
                if let Some(group) = tail.lock().unwrap().as_mut() {
                    if group.bytes.len() + bytes.len() <= 512 && group.waiters.len() < 31 {
                        let (tx, rx) = oneshot::channel();
                        group.bytes.extend_from_slice(bytes);
                        group.waiters.push(tx);
                        return Ticket::Joined(rx);
                    }
                }
            }
        }
        let group = printable.then(|| {
            Arc::new(Mutex::new(Some(Group {
                bytes: bytes.to_vec(),
                waiters: Vec::new(),
            })))
        });
        state.tail = group.as_ref().map(Arc::downgrade).unwrap_or_default();
        Ticket::Leader(Leader {
            owner: self,
            generation: state.generation,
            group,
            finished: false,
        })
    }

    pub(super) fn invalidate(&self) {
        let mut state = self.0.lock().unwrap();
        state.generation = state.generation.wrapping_add(1);
        state.tail = Weak::new();
    }
}

impl Leader<'_> {
    // Freeze the bytes before assigning the INPUT id. Subsequent keys start
    // another group. A cancelled participant must not leave a partial command.
    pub(super) fn take(&self) -> Result<(Option<Vec<u8>>, Vec<Reply>)> {
        let state = self.owner.0.lock().unwrap();
        if self.generation != state.generation {
            return Err(Error::InputUnconfirmed);
        }
        let Some(group) = &self.group else {
            return Ok((None, vec![]));
        };
        let group = group.lock().unwrap().take().unwrap();
        if group.waiters.iter().any(Reply::is_closed) {
            return Err(Error::InputUnconfirmed);
        }
        Ok((Some(group.bytes), group.waiters))
    }

    pub(super) fn success(mut self) {
        self.finished = true;
    }
}

impl Drop for Leader<'_> {
    fn drop(&mut self) {
        if !self.finished {
            let mut state = self.owner.0.lock().unwrap();
            if state.generation == self.generation {
                state.generation = state.generation.wrapping_add(1);
                state.tail = Weak::new();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn start(ticket: Ticket<'_>) -> Leader<'_> {
        let Ticket::Leader(leader) = ticket else {
            panic!("unexpected join")
        };
        leader
    }

    #[test]
    fn group_waits_only_for_previous_frame() {
        let q = Typeahead::default();
        let first = start(q.begin(b"a", true));
        assert_eq!(first.take().unwrap().0.unwrap(), b"a");
        let second = start(q.begin("测".as_bytes(), true));
        let Ticket::Joined(mut rx) = q.begin("试".as_bytes(), true) else {
            panic!()
        };
        first.success();
        let (bytes, replies) = second.take().unwrap();
        assert_eq!(bytes.unwrap(), "测试".as_bytes());
        assert!(rx.try_recv().is_err());
        second.success();
        for reply in replies {
            reply.send(Ok(())).unwrap();
        }
        rx.try_recv().unwrap().unwrap();
    }

    #[test]
    fn boundaries_and_size_limits() {
        let q = Typeahead::default();
        for (bytes, human) in [
            (b"\r".as_slice(), true),
            (b"\x1b[A", true),
            (b"x", false),
            (b"\x03", true),
            (&[b'x'; 65], true),
            (&[0x80], true),
        ] {
            let a = start(q.begin(b"a", true));
            let barrier = start(q.begin(bytes, human));
            let b = start(q.begin(b"b", true));
            assert_eq!(a.take().unwrap().0.unwrap(), b"a");
            assert!(barrier.take().unwrap().0.is_none());
            assert_eq!(b.take().unwrap().0.unwrap(), b"b");
            a.success();
            barrier.success();
            b.success();
        }
        let a = start(q.begin(&[b'x'; 64], true));
        let followers: Vec<_> = (1..8).map(|_| q.begin(&[b'y'; 64], true)).collect();
        let next = start(q.begin(b"x", true));
        assert_eq!(a.take().unwrap().0.unwrap().len(), 512);
        drop(followers);
        a.success();
        next.success();
    }

    #[test]
    fn cancellation_and_reconnect_discard_waiting_input() {
        let q = Typeahead::default();
        let a = start(q.begin(b"a", true));
        drop(q.begin(b"b", true));
        let enter = start(q.begin(b"\r", true));
        assert!(a.take().is_err());
        drop(a);
        assert!(enter.take().is_err());
        let b = start(q.begin(b"c", true));
        q.invalidate();
        let c = start(q.begin(b"d", true));
        assert!(b.take().is_err());
        drop(b);
        drop(enter);
        assert_eq!(c.take().unwrap().0.unwrap(), b"d");
        c.success();
    }
}
