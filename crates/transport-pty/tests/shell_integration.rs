//! 冒烟：本地 PTY + shell 集成注入 + OSC 133 块检测（transport × term-core 联动）。

use session_api::transport::ChannelHandle;
use std::sync::mpsc as std_mpsc;
use std::time::Duration;
use term_core::{Screen, ScreenConfig};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_shell_produces_blocks_and_cwd() {
    let (channel, _cleanup) = transport_pty::spawn_local_pty(120, 32, None)
        .await
        .expect("spawn local pty");

    let mut screen = Screen::new(ScreenConfig::default());
    let mut rx = channel.subscribe_output();

    // std channel 桥接 broadcast 回调与主测试任务
    let (tx, rx_feed) = std_mpsc::channel::<Vec<u8>>();
    tokio::task::spawn_blocking(move || loop {
        match rx.blocking_recv() {
            Ok(data) => {
                if tx.send(data).is_err() {
                    break;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            Err(_) => continue,
        }
    });

    let drain = |screen: &mut Screen, rx_feed: &std_mpsc::Receiver<Vec<u8>>| {
        while let Ok(data) = rx_feed.try_recv() {
            screen.feed(&data);
        }
    };

    // 等待提示符出现（集成注入生效标志：OSC 133 A 事件）
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        drain(&mut screen, &rx_feed);
        if screen.shell_integration_present() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no OSC 133 seen; screen:\n{}",
            screen.snapshot_text()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 发送命令
    // 键入先向屏幕登记（core-session 的职责；决定命令文本归因与捕获）
    screen.register_outgoing(
        b"echo tinyssh_smoke_$((40+2))\r",
        term_core::BlockSource::Human,
    );
    channel
        .write(b"echo tinyssh_smoke_$((40+2))\r")
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        drain(&mut screen, &rx_feed);
        let blocks = screen.blocks.last_blocks(1);
        if let Some(b) = blocks.last() {
            if b.command.contains("tinyssh_smoke") {
                assert_eq!(b.exit_code, Some(0), "echo 应以 0 退出");
                assert!(b.end.is_some());
                break;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "block not closed; screen:\n{}",
            screen.snapshot_text()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // ConPTY 流序（2026-10-12 实测）：文本攒进渲染缓冲按帧刷出，可整帧晚于 D 标记
    // 到达——块闭合 ≠ 输出已落屏。断言前等文本渲染（并行套件 CPU 争抢下必现）。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        drain(&mut screen, &rx_feed);
        if screen.snapshot_text().contains("tinyssh_smoke_42") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "输出未落屏; screen:\n{}",
            screen.snapshot_text()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // cwd 经 OSC 7 报告
    drain(&mut screen, &rx_feed);
    assert!(
        screen.cwd().is_some(),
        "OSC 7 cwd 未上报；integration 需要 PWD 打印"
    );

    // Fresh 模式：真实退出码
    let out = channel
        .exec_fresh(
            "echo fresh_out; exit 7",
            &session_api::ExecOpts::default(),
            std::time::Instant::now() + Duration::from_secs(10),
            &session_api::transport::tokio_util_sync::CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(out.exit_code, Some(7));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "fresh_out");
    assert!(out.completed);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fresh_exec_deadline_fires_without_output() {
    // 审计 R1 回归：读泵曾与 select 串行（join! 在前）——「无输出且不退出」的
    // 命令读端永不 EOF，deadline/cancel 分支不可达，exec 永久挂死。重构后
    // deadline 应按时出局、completed=false、promptly 返回。
    let (channel, _cleanup) = transport_pty::spawn_local_pty(120, 32, None)
        .await
        .expect("spawn local pty");
    let started = std::time::Instant::now();
    let out = channel
        .exec_fresh(
            "sleep 30",
            &session_api::ExecOpts::default(),
            std::time::Instant::now() + Duration::from_secs(2),
            &session_api::transport::tokio_util_sync::CancellationToken::new(),
        )
        .await
        .unwrap();
    let elapsed = started.elapsed();
    assert!(!out.completed, "超时出局应 completed=false");
    assert!(elapsed >= Duration::from_secs(2), "应等到 deadline 才出局");
    assert!(
        elapsed < Duration::from_secs(10),
        "deadline 后应及时返回，实际 {elapsed:?}"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_pty_handles_chinese_utf8_input_and_backspace_without_parent_locale() {
    // 模拟 macOS `.app` 由 launchd 启动：父进程无 LANG / LC_CTYPE / LC_ALL。
    let prev_lang = std::env::var_os("LANG");
    let prev_ctype = std::env::var_os("LC_CTYPE");
    let prev_all = std::env::var_os("LC_ALL");
    std::env::remove_var("LANG");
    std::env::remove_var("LC_CTYPE");
    std::env::remove_var("LC_ALL");

    let spawned = transport_pty::spawn_local_pty(120, 32, None).await;

    if let Some(v) = prev_lang {
        std::env::set_var("LANG", v);
    }
    if let Some(v) = prev_ctype {
        std::env::set_var("LC_CTYPE", v);
    }
    if let Some(v) = prev_all {
        std::env::set_var("LC_ALL", v);
    }

    let (channel, cleanup) = spawned.expect("spawn local pty without parent locale");
    let mut screen = Screen::new(ScreenConfig::default());
    let mut rx = channel.subscribe_output();
    let (tx, rx_feed) = std_mpsc::channel::<Vec<u8>>();
    tokio::task::spawn_blocking(move || loop {
        match rx.blocking_recv() {
            Ok(data) => {
                if tx.send(data).is_err() {
                    break;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            Err(_) => continue,
        }
    });

    let drain = |screen: &mut Screen, rx_feed: &std_mpsc::Receiver<Vec<u8>>| {
        while let Ok(data) = rx_feed.try_recv() {
            screen.feed(&data);
        }
    };

    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        drain(&mut screen, &rx_feed);
        if screen.shell_integration_present() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "等待提示符超时; screen:\n{}",
            screen.snapshot_text()
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 1) 验证 PTY 已开启内核 IUTF8 标志，且子 shell 具备 UTF-8 locale。
    let cmd = "printf 'LOC=%s|%s STTY=%s\\n' \"$LANG\" \"$LC_CTYPE\" \"$(stty -a)\"\r";
    channel.write(cmd.as_bytes()).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        drain(&mut screen, &rx_feed);
        let snap = screen.snapshot_text();
        if snap.contains("LOC=") && snap.contains("STTY=") {
            assert!(
                snap.to_ascii_lowercase().contains("utf-8")
                    || snap.to_ascii_lowercase().contains("utf8"),
                "未补齐 UTF-8 locale; screen:\n{snap}"
            );
            assert!(
                !snap.contains("-iutf8"),
                "Unix PTY 未开启 IUTF8 标志; screen:\n{snap}"
            );
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "未收到 locale/stty 输出; screen:\n{snap}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // 2) 输入中文并按一次退格删除末尾「好」，应完整输出「OK:中文测试」而非损坏字节。
    channel
        .write("echo OK:中文测试好\x7f\r".as_bytes())
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        drain(&mut screen, &rx_feed);
        let snap = screen.snapshot_text();
        if snap.contains("OK:中文测试") && !snap.contains("OK:中文测试好") {
            assert!(
                !snap.contains('\u{fffd}'),
                "中文输入/退格出现损坏 UTF-8 替换字符; screen:\n{snap}"
            );
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "中文输入或退格未生效; screen:\n{snap}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    drop(channel);
    if let Some(d) = cleanup {
        let _ = std::fs::remove_dir_all(d);
    }
}
