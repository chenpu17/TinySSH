//! C10 订阅恢复与生命周期（R11）。不建真 PTY：手工装配 SessionHandle
//! （屏幕/环/注册表全 pub 字段），以 handle::feed_output 走唯一线性化点。

use super::*;
use crate::handle::{ReplayRing, REPLAY_CAP_BYTES};
use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};

struct StubChannel;
#[async_trait::async_trait]
impl ChannelHandle for StubChannel {
    async fn write(&self, _data: &[u8]) -> Result<()> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn resize(&self, _cols: u16, _rows: u16) -> Result<()> {
        Ok(())
    }
    async fn exec_fresh(
        &self,
        _cmd: &str,
        _opts: &ExecOpts,
        _deadline: std::time::Instant,
        _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
    ) -> Result<FreshOutcome> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn signal(&self, _sig: TransportSignal) -> Result<()> {
        Ok(())
    }
    async fn force_close(&self) -> Result<()> {
        Ok(())
    }
    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
        broadcast::channel(1).1
    }
    async fn is_alive(&self) -> bool {
        false
    }
    async fn reconnect(&self) -> Result<()> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn close(&self) -> Result<()> {
        Ok(())
    }
    async fn upload(
        &self,
        _local: &std::path::Path,
        _remote: &str,
        _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
        _progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn download(
        &self,
        _remote: &str,
        _local: &std::path::Path,
        _cancel: &session_api::transport::tokio_util_sync::CancellationToken,
        _progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn list_dir(&self, _path: &str) -> Result<Vec<DirEntryS>> {
        Err(Error::InvalidInput("stub".into()))
    }
}

fn mgr() -> Arc<SessionManager> {
    // 主密钥走 env（vault 解析序 env > OS 钥匙串）：测试二进制重编译后签名
    // 变化会使钥匙串 ACL 失效，触发授权弹窗阻塞整个测试进程。
    if std::env::var("TINYSSH_MASTER_KEY").is_err() {
        std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
    }
    let dir = std::env::temp_dir().join(format!("c10-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    SessionManager::open(&dir.join("t.db")).unwrap()
}

fn mk_handle(center: Arc<ApprovalCenter>) -> Arc<SessionHandle> {
    mk_handle_id(center, "s-c10")
}

/// 指定会话 id 的手装句柄（mk_handle 是它固定 "s-c10" 的常用形态）。
fn mk_handle_id(center: Arc<ApprovalCenter>, id: &str) -> Arc<SessionHandle> {
    let host = Host {
        id: "local".into(),
        name: "c10".into(),
        address: "local".into(),
        port: 0,
        username: "t".into(),
        auth_type: AuthType::Key,
        identity_id: None,
        tags: vec![],
        fingerprint: None,
        charset: Charset::Utf8,
        shell_integration: None,
        jump_host_id: None,
        startup_command: None,
    };
    let screen = term_core::Screen::new(term_core::ScreenConfig {
        cols: 80,
        rows: 24,
        scrollback: 100,
        lossless_cap: 1 << 20,
    });
    SessionHandle::new(
        id.into(),
        host,
        "local".into(),
        Arc::new(StubChannel),
        screen,
        center,
    )
}

/// 注册一个手装会话（绕过 create_session 的真实传输）。
fn register(m: &SessionManager, h: Arc<SessionHandle>) {
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
}

fn mk_attempt(id: &str, phase: AttemptPhase, age_secs: i64) -> Arc<AttemptEntry> {
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    Arc::new(AttemptEntry {
        info: AttemptInfo {
            attempt_id: id.into(),
            host_id: "h".into(),
            actor: "human".into(),
            phase,
            session_id: None,
            created_at: chrono::Utc::now() - chrono::Duration::seconds(age_secs),
            error: None,
        },
        st: tokio::sync::Mutex::new(AttemptState {
            phase,
            session_id: None,
            pending_sid: None,
            error: None,
            submitted: false,
            delivered: false,
            cancel_requested: false,
        }),
        cancel_tx,
        cancel_rx,
        term: AtomicBool::new(phase.is_terminal()),
        local_shell: None,
        restoring: false,
        local_cwd: None,
    })
}

/// 十轮：attempts 超限收缩——终态优先、同组最旧先淘汰。
#[test]
fn attempts_gc_evicts_terminal_oldest_first() {
    let mut map = HashMap::new();
    map.insert("t0".to_string(), mk_attempt("t0", AttemptPhase::Failed, 40));
    map.insert("t1".to_string(), mk_attempt("t1", AttemptPhase::Failed, 30));
    map.insert(
        "t2".to_string(),
        mk_attempt("t2", AttemptPhase::Cancelled, 20),
    );
    map.insert(
        "a0".to_string(),
        mk_attempt("a0", AttemptPhase::Connecting, 10),
    );
    map.insert(
        "a1".to_string(),
        mk_attempt("a1", AttemptPhase::Connecting, 5),
    );
    SessionManager::gc_attempts(&mut map, 4);
    assert_eq!(map.len(), 4, "超限 1 条：只淘汰最旧终态");
    assert!(!map.contains_key("t0"), "终态最旧先淘汰");
    assert!(
        map.contains_key("t1")
            && map.contains_key("t2")
            && map.contains_key("a0")
            && map.contains_key("a1")
    );
    // 未超限不动
    SessionManager::gc_attempts(&mut map, 8);
    assert_eq!(map.len(), 4);
}

/// 十轮：target_locks 无外部持有者条目在下次取锁时回收。
#[test]
fn target_locks_reaped_when_unheld() {
    let m = mgr();
    let l = m.target_lock("r:/a");
    {
        let locks = m.target_locks.lock().unwrap();
        assert_eq!(locks.len(), 1);
        assert_eq!(Arc::strong_count(&l), 2, "map + 本地克隆");
    }
    drop(l);
    let l2 = m.target_lock("r:/b");
    {
        let locks = m.target_locks.lock().unwrap();
        assert_eq!(locks.len(), 1, "无持有者的 r:/a 条目应被回收");
        assert!(locks.contains_key("r:/b"));
    }
    // 仍被持有（克隆在外）的条目不回收
    let hold = l2.clone();
    let _l3 = m.target_lock("r:/c");
    {
        let locks = m.target_locks.lock().unwrap();
        assert_eq!(locks.len(), 2, "r:/b 持有中不得回收");
    }
    drop(hold);
    drop(_l3);
    drop(l2);
    let _l4 = m.target_lock("r:/d");
    {
        let locks = m.target_locks.lock().unwrap();
        assert_eq!(locks.len(), 1, "克隆放还后 r:/b、r:/c 在下次回收摘除");
    }
}

#[tokio::test]
async fn attach_watermark_includes_last_event() {
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    let s1 = h.feed_output(b"one").await;
    let s2 = h.feed_output(b"two").await;
    assert_eq!((s1, s2), (1, 2));
    let (attach, _rx, _cancel) = m.subscribe_output_channel("s-c10".into()).await.unwrap();
    // 水位 = 最后已包含事件的序号（包含）
    assert_eq!(attach.start_seq, 2);
    // 检查点包含末事件内容（不能截到已推进 seq、尚未应用到屏幕）
    let joined: String = attach.checkpoint.buffers[0]
        .lines
        .iter()
        .flatten()
        .map(|r| r.text.as_str())
        .collect();
    assert!(
        joined.contains("one") && joined.contains("two"),
        "{joined:?}"
    );
    assert_eq!(m.debug_subscriptions().active_count, 1);
}

/// KI-148：活跃度快照——没订阅的会话前端收不到帧，「距上次输出多久」由核心报。
/// 没有输出时从各自的建连算起（「建连算一次活动」）；每出一帧归零重计；不依赖订阅。
#[tokio::test]
async fn output_activity_counts_from_last_output_or_birth() {
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    let idle_of = |id: &str| {
        m.output_activity()
            .into_iter()
            .find(|a| a.session_id == id)
            .unwrap_or_else(|| panic!("在册会话 {id} 应出现在快照里"))
            .idle_ms
    };
    // 尚无输出：从建连算起——不是 0，也不是「自古以来」（先让时间走过，读数才分得开）
    std::thread::sleep(std::time::Duration::from_millis(40));
    let born = idle_of("s-c10");
    assert!(born >= 30 && born < 5_000, "建连即算一次活动：{born}");
    h.feed_output(b"one").await;
    let just = idle_of("s-c10");
    assert!(just + 30 <= born, "输出应把计时重置：{born} → {just}");
    std::thread::sleep(std::time::Duration::from_millis(40));
    let later = idle_of("s-c10");
    assert!(
        later >= just + 30 && later - just < 5_000,
        "应随时间增长：{just} → {later}"
    );
    // 「从建连算起」数的是各自会话的建连，不是进程启动后的某个共同起点：晚建立的会话
    // 读数更小，差的正是两者相隔的时间（应用开了半小时再连的会话不该一上来就「闲置」）
    std::thread::sleep(std::time::Duration::from_millis(40));
    let late = mk_handle_id(m.center.clone(), "s-c10-late");
    register(&m, late);
    let gap = idle_of("s-c10") as i64 - idle_of("s-c10-late") as i64;
    assert!(
        gap >= 30 && gap < 5_000,
        "晚建立的会话应从它自己的建连算起：{gap}"
    );
    assert_eq!(m.output_activity().len(), 2, "每个在册会话各报一项");
    // 全程没有订阅者：快照不依赖订阅
    assert_eq!(m.debug_subscriptions().active_count, 0);
}

#[tokio::test]
async fn resync_replay_and_exactly_at_watermark() {
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    for i in 1..=3 {
        h.feed_output(format!("c{i}").as_bytes()).await;
    }
    let (attach, _, _) = m.subscribe_output_channel("s-c10".into()).await.unwrap();
    let sub = attach.subscription_id;
    // attach 已在 seq3 捕获检查点：from=1 早于检查点 →「检查点更近」走 checkpoint（契约字面）
    assert!(matches!(
        m.resync_output("s-c10".into(), &sub, Some(1))
            .await
            .unwrap(),
        ResyncOutput::Checkpointed { .. }
    ));
    // attach 后新事件 seq4：from=3（恰为水位）→ 重放 [4]；水位包含末事件
    h.feed_output(b"c4").await;
    match m
        .resync_output("s-c10".into(), &sub, Some(3))
        .await
        .unwrap()
    {
        ResyncOutput::Replayed {
            events, end_seq, ..
        } => {
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].seq, 4);
            assert_eq!(end_seq, 4);
        }
        other => panic!("expected replay, got {other:?}"),
    }
    // seq 恰等于水位（4=cur）：不重放（空 events）
    match m
        .resync_output("s-c10".into(), &sub, Some(4))
        .await
        .unwrap()
    {
        ResyncOutput::Replayed {
            events, end_seq, ..
        } => {
            assert!(events.is_empty());
            assert_eq!(end_seq, 4);
        }
        other => panic!("expected empty replay, got {other:?}"),
    }
    // UI 领先核心（不可能态）：同样空重放
    match m
        .resync_output("s-c10".into(), &sub, Some(9))
        .await
        .unwrap()
    {
        ResyncOutput::Replayed { events, .. } => assert!(events.is_empty()),
        other => panic!("expected empty replay, got {other:?}"),
    }
}

#[tokio::test]
async fn expired_subscription_rejected_without_fallback() {
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    h.feed_output(b"x").await;
    let old = m
        .subscribe_output_channel("s-c10".into())
        .await
        .unwrap()
        .0
        .subscription_id;
    m.unsubscribe_output("s-c10".into(), &old).await.unwrap();
    // 过期订阅：拒绝（不改任何状态），且不得回落到同 session 新订阅
    assert!(m
        .resync_output("s-c10".into(), &old, Some(1))
        .await
        .is_err());
    let new = m
        .subscribe_output_channel("s-c10".into())
        .await
        .unwrap()
        .0
        .subscription_id;
    assert_ne!(old, new);
    assert!(m
        .resync_output("s-c10".into(), &old, Some(1))
        .await
        .is_err());
    // 新订阅正常
    assert!(m.resync_output("s-c10".into(), &new, Some(1)).await.is_ok());
    // 退订幂等：重复/旧身份 no-op
    m.unsubscribe_output("s-c10".into(), &old).await.unwrap();
    m.unsubscribe_output("s-c10".into(), &new).await.unwrap();
    assert_eq!(m.debug_subscriptions().active_count, 0);
    // 会话不存在同样 no-op（UI 收尾可能晚于 close_session）
    m.unsubscribe_output("s-gone".into(), &old).await.unwrap();
}

#[tokio::test]
async fn eviction_and_alt_screen_fall_back_to_checkpoint() {
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    for i in 1..=3 {
        h.feed_output(format!("c{i}").as_bytes()).await;
    }
    let sub = m
        .subscribe_output_channel("s-c10".into())
        .await
        .unwrap()
        .0
        .subscription_id;
    h.feed_output(b"post-attach").await;
    // 淘汰：清空重放环（模拟窗口滑出）→ checkpoint 路径
    h.replay.lock().unwrap().q.clear();
    match m
        .resync_output("s-c10".into(), &sub, Some(1))
        .await
        .unwrap()
    {
        ResyncOutput::Checkpointed {
            end_seq,
            checkpoint,
            ..
        } => {
            assert_eq!(end_seq, 4);
            let joined: String = checkpoint.buffers[0]
                .lines
                .iter()
                .flatten()
                .map(|r| r.text.as_str())
                .collect();
            assert!(joined.contains("post-attach"));
        }
        other => panic!("expected checkpoint, got {other:?}"),
    }
    // alt_screen 活跃 → checkpoint 路径（C-03）
    h.replay.lock().unwrap().q.clear();
    h.feed_output(b"\x1b[?1049h\x1b[2J\x1b[Halt-on").await;
    match m
        .resync_output("s-c10".into(), &sub, Some(2))
        .await
        .unwrap()
    {
        ResyncOutput::Checkpointed { checkpoint, .. } => {
            assert_eq!(checkpoint.active_buffer, 1);
        }
        other => panic!("expected checkpoint for alt screen, got {other:?}"),
    }
}

#[tokio::test]
async fn checkpoint_nearer_beats_replay() {
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    h.feed_output(b"a").await; // seq 1
    let (attach, _, _) = m.subscribe_output_channel("s-c10".into()).await.unwrap();
    assert_eq!(attach.start_seq, 1); // attach 已捕获检查点 @1
    h.feed_output(b"b").await; // seq 2
                               // from=0：检查点(@1) 比 from 更近 → checkpoint 路径（契约字面）
    match m
        .resync_output("s-c10".into(), &attach.subscription_id, Some(0))
        .await
        .unwrap()
    {
        ResyncOutput::Checkpointed { end_seq, .. } => assert_eq!(end_seq, 2),
        other => panic!("expected checkpoint, got {other:?}"),
    }
}

#[tokio::test]
async fn silent_session_sub_persists_until_explicit_unsubscribe() {
    // C-03：静默会话不得依赖 send 失败清理——stub 通道恒死，
    // 订阅仍须存活直至显式退订/会话关闭。
    let m = mgr();
    let h = mk_handle(m.center.clone());
    register(&m, h.clone());
    let _ = m.subscribe_output_channel("s-c10".into()).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(m.debug_subscriptions().active_count, 1);
    // 会话关闭即自动清理
    m.sessions.lock().unwrap().remove("s-c10");
    assert_eq!(m.debug_subscriptions().active_count, 0);
}

#[test]
fn replay_ring_eviction_semantics() {
    let mut ring = ReplayRing::default();
    for i in 1..=5u64 {
        ring.push(i, vec![i as u8]);
    }
    assert!(ring.covers_from(4)); // 首帧1 <= 5 → (4,∞) 可重放
    assert!(ring.covers_from(0));
    // 淘汰 1、2 → (1,∞) 不可重放，(2,∞) 可
    ring.q.pop_front();
    assert!(!ring.covers_from(0));
    assert!(ring.covers_from(1));
    ring.q.pop_front();
    assert!(!ring.covers_from(1));
    assert!(ring.covers_from(2));
    // 字节数上限淘汰
    let mut big = ReplayRing::default();
    big.push(1, vec![0u8; REPLAY_CAP_BYTES + 1]);
    big.push(2, vec![1u8]);
    assert_eq!(big.q.len(), 1); // 帧1被挤出
    assert_eq!(big.bytes, 1);
}
