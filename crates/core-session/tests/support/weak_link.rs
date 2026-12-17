//! 仅供一次性容器的 T07/T22 测试使用。在输出洪峰前启用限速，避免影响安装与其他阶段。
//! 每方向 1 Mbps、单程附加 50ms。传输与传播并行，不能给每个 read 串行增加 50ms。
use std::io;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use std::time::Duration;
use tokio::sync::watch;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{tcp::OwnedReadHalf, tcp::OwnedWriteHalf, TcpListener, TcpStream},
    sync::mpsc,
    time::{sleep_until, Instant},
};

async fn pipe(
    mut src: OwnedReadHalf,
    mut dst: OwnedWriteHalf,
    active: Arc<AtomicBool>,
    rtt_ms: Arc<AtomicU64>,
    lose_replies: Option<Arc<AtomicBool>>,
) -> io::Result<()> {
    let (tx, mut rx) = mpsc::channel::<(Instant, Vec<u8>)>(16);
    let read = async move {
        let mut free = Instant::now();
        let mut buf = [0u8; 4096];
        loop {
            let n = src.read(&mut buf).await?;
            if n == 0 {
                break;
            }
            let mut due = Instant::now();
            if active.load(Ordering::Acquire) {
                free = due.max(free) + Duration::from_micros(n as u64 * 8);
                due = free + Duration::from_millis(50);
            } else {
                due += Duration::from_millis(rtt_ms.load(Ordering::Acquire) / 2);
            }
            if tx.send((due, buf[..n].to_vec())).await.is_err() {
                break;
            }
        }
        Ok::<_, io::Error>(())
    };
    let write = async move {
        while let Some((due, bytes)) = rx.recv().await {
            if due > Instant::now() {
                sleep_until(due).await;
            }
            if lose_replies
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
            {
                continue;
            }
            dst.write_all(&bytes).await?;
        }
        dst.shutdown().await
    };
    tokio::try_join!(read, write)?;
    Ok(())
}

pub async fn start(
    target: u16,
    active: Arc<AtomicBool>,
    rtt_ms: Arc<AtomicU64>,
    mut cut: watch::Receiver<bool>,
    lose_replies: Arc<AtomicBool>,
) -> u16 {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((down, _)) = listener.accept().await {
            // 断网期间拒绝新连接，恢复后只接收新的 TCP 流。
            if *cut.borrow_and_update() {
                continue;
            }
            // 只丢弃故障前建立的 SSH 链路下行数据，保持上行与 TCP 连接。
            // 重连新建的流不继承故障。
            let old_link = (!lose_replies.load(Ordering::Acquire)).then(|| lose_replies.clone());
            let mut closed = cut.clone();
            let active = active.clone();
            let rtt_ms = rtt_ms.clone();
            tokio::spawn(async move {
                let up = TcpStream::connect(("127.0.0.1", target)).await.unwrap();
                up.set_nodelay(true).unwrap();
                down.set_nodelay(true).unwrap();
                let (a, b) = up.into_split();
                let (c, d) = down.into_split();
                tokio::select! {
                    _ = closed.changed() => {}
                    _ = async { tokio::try_join!(pipe(a, d, active.clone(), rtt_ms.clone(), old_link), pipe(c, b, active, rtt_ms, None)) } => {}
                }
            });
        }
    });
    port
}

/// Optional repeated outages on the *same* pooled SSH connection and PTYs.
/// Each marker includes a shell-local counter so previous output cannot pass.
pub async fn repeated_cuts(
    manager: &super::SessionManager,
    persistent: [&str; 2],
    direct: &str,
    cut: &watch::Sender<bool>,
    trace_start: std::time::Instant,
) {
    use super::{confirm_direct_reconnect, human, wait_persistent_connected, wait_screen_contains};
    use session_api::SessionApi;
    let Some(value) = super::env_req("TINYSSH_CONTAINER_EXTRA_CUTS") else {
        return;
    };
    let cycles = value
        .parse::<usize>()
        .expect("integer TINYSSH_CONTAINER_EXTRA_CUTS");
    assert!((1..=20).contains(&cycles));
    for cycle in 1..=cycles {
        for (i, sid) in persistent.into_iter().enumerate() {
            let cmd = "cycle=$((cycle+1)); printf 'READY_%s_%s_END\\n' \"$saved\" \"$cycle\"; sleep 1.5; for j in 1 2 3; do printf 'REPLAY_%s_%s_%s_END\\n' \"$saved\" \"$cycle\" \"$j\"; done\r";
            manager
                .send_keys(&human(), sid.to_owned(), cmd)
                .await
                .unwrap();
            wait_screen_contains(
                manager,
                sid,
                &format!("READY_{i}_{cycle}_END"),
                Duration::from_secs(5),
            )
            .await;
        }
        cut.send(true).unwrap();
        eprintln!(
            "[link +{}ms] repeat {cycle} cut",
            trace_start.elapsed().as_millis()
        );
        tokio::time::sleep(Duration::from_millis(2300)).await;
        for sid in persistent {
            let screen = manager.read_screen(&human(), sid.to_owned()).await.unwrap();
            for role in 0..2 {
                assert!(!screen.text.contains(&format!("REPLAY_{role}_{cycle}_")));
            }
        }
        cut.send(false).unwrap();
        let start = std::time::Instant::now();
        eprintln!(
            "[link +{}ms] repeat {cycle} restored",
            trace_start.elapsed().as_millis()
        );
        let deadline = start + Duration::from_secs(20);
        for (i, sid) in persistent.into_iter().enumerate() {
            let screen = wait_screen_contains(
                manager,
                sid,
                &format!("REPLAY_{i}_{cycle}_3_END"),
                deadline.saturating_duration_since(std::time::Instant::now()),
            )
            .await;
            let mut rest = screen.text.as_str();
            for seq in 1..=3 {
                let needle = format!("REPLAY_{i}_{cycle}_{seq}_END");
                assert_eq!(screen.text.matches(&needle).count(), 1);
                rest = rest.split_once(&needle).expect("replay out of order").1;
            }
            assert!(!screen.text.contains(&format!("REPLAY_{}_{cycle}_", 1 - i)));
            wait_persistent_connected(manager, sid, deadline).await;
            let cmd = "[ \"$before\" = \"$$\" ] && printf 'SAME_PID_%s_%s_END\\n' \"$saved\" \"$cycle\"\r";
            manager
                .send_keys(&human(), sid.to_owned(), cmd)
                .await
                .unwrap();
            wait_screen_contains(
                manager,
                sid,
                &format!("SAME_PID_{i}_{cycle}_END"),
                Duration::from_secs(5),
            )
            .await;
        }
        eprintln!(
            "[repeat] cycle={cycle} both_ptys_ms={}",
            start.elapsed().as_millis()
        );
        confirm_direct_reconnect(manager, direct, &format!("CUT_{cycle}")).await;
    }
}
