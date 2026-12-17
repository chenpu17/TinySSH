// T07. Disposable container only. Test production send_keys and verify the exact
// received byte stream before decoding. Raw output precedes WebView rendering.
use core_session::SessionManager;
use futures::{stream, StreamExt};
use session_api::{Actor, OutputEvent, SessionApi};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

fn stats(mut us: Vec<u128>) -> String {
    us.sort_unstable();
    let p = |n: usize| us[(us.len() * n).div_ceil(100) - 1];
    format!("{}/{}/{}", p(50), p(95), p(100))
}

async fn measure(m: &SessionManager, sid: &str, keys: &[String], period: Duration, label: &str) {
    let (sub, mut rx, _) = m.subscribe_output_channel(sid.into()).await.unwrap();
    let payload = keys.concat();
    // Split marker prevents matching the echoed command. dd uses single-byte writes to avoid buffering the entire sample. It reads the
    // announced byte count, with kernel echo and line editing disabled.
    // A one-byte consumer can itself exhaust the PTY write budget for a
    // 64 KiB paste. Measure that single event with an unbuffered bulk reader.
    let reader = if keys.len() == 1 && !label.ends_with("slow-paste") {
        format!("head -c {}", payload.len())
    } else {
        format!("dd bs=1 count={} status=none", payload.len())
    };
    let command = format!(
        "s=$(stty -g); stty raw -echo && printf 'T07_%s' READY && {reader} ; stty \"$s\"; printf 'T07_%s\\n' DONE\r"
    );
    m.send_keys(&Actor::Human, sid.into(), &command)
        .await
        .unwrap();
    let mut bytes = Vec::new();
    while !bytes.ends_with(b"T07_READY") {
        let OutputEvent::Raw { data, .. } = rx.recv().await.unwrap() else {
            panic!("unexpected resync during echo setup");
        };
        bytes.extend(data);
    }
    let start = Instant::now();
    // Simulate independent key events at the scheduled cadence. Do not wait for
    // acknowledgement of the preceding event before issuing the next call.
    let send = async {
        let samples = stream::iter(keys.iter().enumerate())
            .map(|(i, key)| async move {
                let due = start + period * i as u32;
                tokio::time::sleep_until(due.into()).await;
                let begin = Instant::now();
                m.send_keys(&Actor::Human, sid.into(), key).await.unwrap();
                (
                    begin.duration_since(due).as_micros(),
                    begin.elapsed().as_micros(),
                )
            })
            .buffered(32)
            .collect::<Vec<_>>()
            .await;
        samples.into_iter().unzip::<_, _, Vec<_>, Vec<_>>()
    };
    let receive = async {
        let mut out = Vec::new();
        let mut next = 0;
        let mut echo = Vec::new();
        let mut first = None;
        let mut events = 0;
        let mut max_gap = Duration::ZERO;
        let mut prev = start;
        while out.len() < payload.len() + b"T07_DONE".len() {
            let OutputEvent::Raw { data, .. } = rx.recv().await.unwrap() else {
                panic!("unexpected resync during echo");
            };
            let now = Instant::now();
            first.get_or_insert(now.duration_since(start));
            if events > 0 {
                max_gap = max_gap.max(now.duration_since(prev));
            }
            prev = now;
            events += 1;
            out.extend(data);
            while echo.len() < keys.len() && next + keys[echo.len()].len() <= out.len() {
                let i = echo.len();
                next += keys[i].len();
                echo.push((start + period * i as u32).elapsed().as_micros());
            }
        }
        assert!(
            out.starts_with(payload.as_bytes()),
            "echo bytes differ for {label}"
        );
        assert!(
            out[payload.len()..].starts_with(b"T07_DONE"),
            "unexpected trailing bytes"
        );
        eprintln!(
            "[T07-rx] {label} first_us={} max_gap_us={} events={events}",
            first.unwrap().as_micros(),
            max_gap.as_micros()
        );
        echo
    };
    let ((queue, write), echo) = tokio::join!(send, receive);
    m.unsubscribe_output(sid.into(), &sub.subscription_id)
        .await
        .unwrap();
    eprintln!(
        "[T07] {label} n={} bytes={} period_ms={} queue_us={} write_us={} echo_us={}",
        keys.len(),
        payload.len(),
        period.as_millis(),
        stats(queue),
        stats(write),
        stats(echo)
    );
}

pub async fn run(m: &SessionManager, direct: &str, persistent: &str, rtt: &AtomicU64) {
    let keys: Vec<_> = "abcdefghijklmnopqrstuvwxyz0123"
        .chars()
        .map(|c| c.to_string())
        .collect();
    let chinese = ["中文", "输入", "测试", "你好"]
        .repeat(8)
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    let paste = ["abcdefgh".repeat(8193)];
    if std::env::var("TINYSSH_CONTAINER_SLOW_PASTE").as_deref() == Ok("1") {
        let batches = std::env::var("TINYSSH_PASTE_BATCHES")
            .map(|v| v.parse::<usize>().expect("paste batches"))
            .unwrap_or(1);
        assert!((1..=30).contains(&batches));
        for ms in [0, 100, 200] {
            rtt.store(ms, Ordering::Release);
            for batch in 1..=batches {
                for (kind, sid) in [("direct", direct), ("persistent", persistent)] {
                    for mode in ["slow-paste", "paste"] {
                        let label = format!("rtt_ms={ms} batch={batch} {kind} {mode}");
                        tokio::time::timeout(
                            Duration::from_secs(25),
                            measure(m, sid, &paste, Duration::ZERO, &label),
                        )
                        .await
                        .expect(&label);
                    }
                }
            }
        }
        rtt.store(0, Ordering::Release);
        return;
    }
    for ms in [0, 100, 200] {
        rtt.store(ms, Ordering::Release);
        for (kind, sid) in [("direct", direct), ("persistent", persistent)] {
            for (mode, keys, period) in [
                ("single", &keys[..], 300),
                ("burst", &keys[..], 40),
                ("utf8", &chinese[..], 80),
                ("paste", &paste[..], 0),
            ] {
                let label = format!("rtt_ms={ms} {kind} {mode}");
                tokio::time::timeout(
                    Duration::from_secs(25),
                    measure(m, sid, keys, Duration::from_millis(period), &label),
                )
                .await
                .expect(&label);
            }
        }
    }
    rtt.store(0, Ordering::Release);
}
