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
