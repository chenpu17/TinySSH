//! C2/C3（R24）：owner 构造期确定（B01）、delegate_session 语义与审计、
//! run_shell 无集成拒绝（B12/DC3.1）、shell_capability 只读（DC3.3）。
//! local 会话走真 PTY（core 无门快路径）；B12 用手装 handle（Stub 通道）
//! 隔离传输面，只驱动屏幕集成标记与门判定。

use super::*;
use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};
use session_api::{
    Actor, AuthType, Charset, CreateSessionReq, Error, ExecMode, ExecOpts, Host, IntegrationState,
};
use std::sync::Arc;

fn mgr() -> Arc<SessionManager> {
    if std::env::var("TINYSSH_MASTER_KEY").is_err() {
        std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
    }
    let dir = std::env::temp_dir().join(format!("r24-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    SessionManager::open(&dir.join("t.db")).unwrap()
}

/// 恒败通道：写/fresh 即 InvalidInput——门放行后的失败面与本测试无关。
struct DeadChannel;
#[async_trait::async_trait]
impl ChannelHandle for DeadChannel {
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
    fn subscribe_output(&self) -> tokio::sync::broadcast::Receiver<Vec<u8>> {
        tokio::sync::broadcast::channel(1).1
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
    async fn list_dir(&self, _path: &str) -> Result<Vec<session_api::DirEntryS>> {
        Err(Error::InvalidInput("stub".into()))
    }
}

/// B12/DC3.1：SSH 会话无集成 → Shell 模式副作用前拒绝 ShellIntegrationUnavailable
/// （载荷 host_setting 如实）；显式 Fresh 不受门拦（走原授权/审批路径）；集成标记
/// 在场（OSC133）后 Shell 门放行。DC3.3：capability 只读查询。
#[tokio::test(flavor = "multi_thread")]
async fn run_shell_gate_rejects_without_integration() {
    let m = mgr();
    let host = Host {
        id: "h-r24".into(),
        name: "r24-ssh".into(),
        address: "10.0.0.1".into(),
        port: 22,
        username: "ops".into(),
        auth_type: AuthType::Password,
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
    let h = SessionHandle::new(
        "s-r24".into(),
        host,
        "ssh".into(),
        Arc::new(DeadChannel),
        screen,
        m.center.clone(),
    );
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
    assert_eq!(*h.integration.lock().unwrap(), IntegrationState::Disabled);

    let human = Actor::Human;
    // 无集成：Shell 模式拒绝，载荷如实（host_setting=false）
    let x = m
        .exec(&human, "s-r24".into(), "ls", ExecOpts::default())
        .await;
    match x {
        Err(Error::ShellIntegrationUnavailable { available }) => {
            assert!(!available.integration_present);
            assert!(
                !available.host_setting,
                "host 未启用集成时 host_setting=false"
            );
        }
        other => panic!("无集成 Shell 应拒绝，得 {other:?}"),
    }
    // 显式 Fresh：不受 Shell 门拦（Stub 通道恒败=InvalidInput，非 ShellIntegrationUnavailable）
    let x = m
        .exec(
            &human,
            "s-r24".into(),
            "ls",
            ExecOpts {
                mode: ExecMode::Fresh,
                ..Default::default()
            },
        )
        .await;
    assert!(
        !matches!(x, Err(Error::ShellIntegrationUnavailable { .. })),
        "Fresh 不得被 Shell 集成门拦截，得 {x:?}"
    );
    // 集成标记在场（真实路径=注入后远端 OSC133 回显）：门放行（后续败于 Stub 写）
    h.feed_output(b"\x1b]133;A\x07").await;
    let x = m
        .exec(&human, "s-r24".into(), "ls", ExecOpts::default())
        .await;
    assert!(
        !matches!(x, Err(Error::ShellIntegrationUnavailable { .. })),
        "集成在场后门应放行，得 {x:?}"
    );

    // DC3.3：能力只读查询（不产生副作用）
    let cap = m.shell_capability(&human, "s-r24".into()).await.unwrap();
    assert!(cap.integration_present, "OSC133 后 capability 如实");
    assert!(!cap.host_setting);
}

/// DC3.5：shell-integration-event 经订阅面可收；local 会话建连即 Ready（PTY 启动
/// 已注入，不经片段注入路径）；Ready 判据=通道建立，与集成状态独立表达。
#[tokio::test(flavor = "multi_thread")]
async fn local_session_integration_ready_and_event() {
    let m = mgr();
    let mut rx = m.subscribe_shell_integration();
    let sid = m
        .create_session(
            &Actor::Human,
            CreateSessionReq {
                host_id: "local".into(),
            },
        )
        .await
        .unwrap();

    let ev = tokio::time::timeout(std::time::Duration::from_secs(10), rx.recv())
        .await
        .expect("local 建连应发集成事件")
        .expect("通道不应关闭");
    assert_eq!(ev.session_id, sid);
    assert_eq!(
        ev.state,
        IntegrationState::Ready,
        "local=Ready（无片段注入路径）"
    );

    let sess = m.list_sessions(&Actor::Human).await.unwrap();
    let info = sess.iter().find(|s| s.id == sid).unwrap();
    assert_eq!(
        info.integration,
        IntegrationState::Ready,
        "SessionInfo.integration 镜像"
    );
    assert_eq!(
        info.state,
        session_api::SessionState::Connected,
        "Ready 判据=通道建立（DC3.5）"
    );

    let _ = m.close_session(&Actor::Human, sid).await;
}
