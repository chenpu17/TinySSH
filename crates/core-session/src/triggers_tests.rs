//! P2-b 输出触发器：引擎（行界/ANSI 剥离/冷却/校验归一）与审批接线
//!（notify 事件、send 建卡→批准才写通道/拒绝不写/Agent 无权）。

use super::*;
use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};
use std::sync::Arc;

// ---- 引擎纯单测 ----

fn rule(name: &str, pattern: &str, action: TriggerAction, keys: Option<String>) -> TriggerRule {
    TriggerRule {
        id: String::new(),
        name: name.into(),
        pattern: pattern.into(),
        action,
        keys,
        enabled: true,
        cooldown_secs: 60,
    }
}

#[test]
fn set_rules_validates_and_normalizes() {
    let mut eng = triggers::TriggerEngine::new();
    // 空名称 / 坏正则 —— 各自整体拒绝
    let bad_name = rule("", "x", TriggerAction::Notify, None);
    assert!(matches!(
        eng.set_rules(vec![bad_name]),
        Err(Error::InvalidInput(_))
    ));
    let bad_re = rule("r", "([", TriggerAction::Notify, None);
    assert!(matches!(
        eng.set_rules(vec![bad_re]),
        Err(Error::InvalidInput(_))
    ));
    // 合法集：id 补齐、冷却 clamp、禁用规则不进编译快照
    let mut disabled = rule("off", "never", TriggerAction::Notify, None);
    disabled.enabled = false;
    disabled.id = "off".into();
    let norm = eng
        .set_rules(vec![
            rule("ok", "error-\\d+", TriggerAction::Notify, None),
            {
                let mut r = rule("cd", "x", TriggerAction::Notify, None);
                r.cooldown_secs = 0;
                r
            },
            disabled,
        ])
        .unwrap();
    assert_eq!(norm.len(), 3);
    assert!(norm[0].id.starts_with("t-"));
    assert_eq!(norm[1].cooldown_secs, 5, "冷却下限 clamp 5s");
    assert_eq!(norm[2].id, "off", "传入 id 保留");
    assert_eq!(eng.rules_len(), 2, "禁用规则不进快照");
    // 上限 32
    let many: Vec<TriggerRule> = (0..33)
        .map(|i| rule(&format!("r{i}"), "x", TriggerAction::Notify, None))
        .collect();
    assert!(matches!(eng.set_rules(many), Err(Error::InvalidInput(_))));
}

#[test]
fn ingest_spans_chunks_and_strips_ansi() {
    let mut eng = triggers::TriggerEngine::new();
    eng.set_rules(vec![rule("e", "error-42", TriggerAction::Notify, None)])
        .unwrap();
    // 行跨 chunk 拼接（"err" + "or-42\n"）→ 命中一次
    assert_eq!(eng.ingest("s1", "prefix err").len(), 0);
    let fires = eng.ingest("s1", "or-42 tail\nnext\n");
    assert_eq!(fires.len(), 1);
    assert_eq!(fires[0].matched, "prefix error-42 tail");
    // ANSI 颜色码不干扰命中
    eng.set_rules(vec![rule("c", "ERROR boom", TriggerAction::Notify, None)])
        .unwrap();
    let fires = eng.ingest("s2", "\x1b[31mERROR\x1b[0m boom\n");
    assert_eq!(fires.len(), 1);
    assert_eq!(fires[0].matched, "ERROR boom");
    // 跨行不命中（如实边界）
    eng.set_rules(vec![rule("multi", "a.*b", TriggerAction::Notify, None)])
        .unwrap();
    assert_eq!(eng.ingest("s3", "a\nb\n").len(), 0);
}

#[test]
fn cooldown_throttles_and_drop_session_clears() {
    let mut eng = triggers::TriggerEngine::new();
    eng.set_rules(vec![{
        let mut r = rule("cd", "ping", TriggerAction::Notify, None);
        r.cooldown_secs = 300;
        r
    }])
    .unwrap();
    assert_eq!(eng.ingest("s1", "ping\n").len(), 1);
    assert_eq!(eng.ingest("s1", "ping\n").len(), 0, "冷却期内不重复");
    assert_eq!(eng.ingest("s2", "ping\n").len(), 1, "冷却按会话独立");
    eng.drop_session("s1");
    assert_eq!(eng.ingest("s1", "ping\n").len(), 1, "drop 后冷却清零");
    assert_eq!(eng.ingest("s2", "ping\n").len(), 0, "他 会话冷却不受影响");
}

#[test]
fn strip_ansi_handles_csi_osc_and_st() {
    assert_eq!(triggers::strip_ansi("\x1b[1;32mOK\x1b[0m"), "OK");
    assert_eq!(triggers::strip_ansi("\x1b]0;title\x07tail"), "tail");
    assert_eq!(
        triggers::strip_ansi("\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\!"),
        "link!"
    );
    assert_eq!(triggers::strip_ansi("plain"), "plain");
}

// ---- 审批接线（真 ApprovalCenter + 桩通道） ----

struct RecChannel {
    writes: Arc<StdMutex<Vec<Vec<u8>>>>,
}
#[async_trait::async_trait]
impl ChannelHandle for RecChannel {
    fn subscribe_output(&self) -> tokio::sync::broadcast::Receiver<Vec<u8>> {
        let (_tx, rx) = tokio::sync::broadcast::channel(1);
        rx
    }
    async fn write(&self, data: &[u8]) -> Result<()> {
        self.writes.lock().unwrap().push(data.to_vec());
        Ok(())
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
    async fn is_alive(&self) -> bool {
        true
    }
    async fn reconnect(&self) -> Result<()> {
        Ok(())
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

fn ssh_host() -> Host {
    Host {
        id: "h-t".into(),
        name: "trigger-host".into(),
        address: "10.0.0.9".into(),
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
    }
}

fn screen() -> term_core::Screen {
    term_core::Screen::new(term_core::ScreenConfig {
        cols: 80,
        rows: 24,
        scrollback: 100,
        lossless_cap: 1 << 20,
    })
}

pub(crate) async fn harness() -> (
    Arc<SessionManager>,
    Arc<SessionHandle>,
    Arc<StdMutex<Vec<Vec<u8>>>>,
) {
    if std::env::var("TINYSSH_MASTER_KEY").is_err() {
        std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
    }
    let dir = std::env::temp_dir().join(format!("trg-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let m = SessionManager::open(&dir.join("t.db")).unwrap();
    let writes: Arc<StdMutex<Vec<Vec<u8>>>> = Arc::default();
    let ch = RecChannel {
        writes: writes.clone(),
    };
    let h = SessionHandle::new(
        "s-trg".into(),
        ssh_host(),
        "ssh".into(),
        Arc::new(ch),
        screen(),
        m.center.clone(),
    );
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
    (m, h, writes)
}

/// 本机快照测试用：造一个 kind="local" 的会话并挂进 manager（local_shell 显式置位，
/// 真实侧由 create_session_inner 从 attempt opts 写入）。
pub(crate) fn add_local_handle(
    m: &Arc<SessionManager>,
    sid: &str,
    shell: Option<&str>,
) -> Arc<SessionHandle> {
    let mut host = ssh_host();
    host.id = "local".into();
    host.name = "本机".into();
    host.address = "local".into();
    let h = SessionHandle::new(
        sid.into(),
        host,
        "local".into(),
        Arc::new(RecChannel {
            writes: Arc::default(),
        }),
        screen(),
        m.center.clone(),
    );
    *h.local_shell.lock().unwrap() = shell.map(|s| s.to_string());
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
    h
}

/// 恢复序测试用：按指定 sid / 创建时刻造一个 SSH 会话并挂进 manager。
/// 创建时刻构造后回填（SessionHandle 的 created_at 是构造期一次写入的 pub 字段）。
pub(crate) fn add_handle(
    m: &Arc<SessionManager>,
    sid: &str,
    created_at: chrono::DateTime<chrono::Utc>,
) -> Arc<SessionHandle> {
    let mut h = SessionHandle::new(
        sid.into(),
        ssh_host(),
        "ssh".into(),
        Arc::new(RecChannel {
            writes: Arc::default(),
        }),
        screen(),
        m.center.clone(),
    );
    // SessionHandle::new 已返回 Arc；此时唯一持有者，get_mut 必成功。
    Arc::get_mut(&mut h).unwrap().created_at = created_at;
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
    h
}

#[tokio::test(flavor = "multi_thread")]
async fn notify_fires_event_and_respects_cooldown() {
    let (m, h, _writes) = harness().await;
    let norm = m
        .save_triggers(
            &Actor::Human,
            vec![rule("fail", "BUILD FAILED", TriggerAction::Notify, None)],
        )
        .await
        .unwrap();
    assert!(norm.iter().all(|r| r.id.starts_with("t-")));

    // notify 命中 → trigger_tx 事件
    let mut ev_rx = m.center.trigger_tx.subscribe();
    triggers::on_output(&m.center, &h, "…BUILD FAILED in 3.2s\n");
    let ev = ev_rx.try_recv().expect("notify 命中应有事件");
    assert_eq!(ev.rule_name, "fail");
    assert_eq!(ev.action, "notify");
    assert!(ev.matched.contains("BUILD FAILED"));

    // 同规则冷却期内再命中 → 不重复通知
    triggers::on_output(&m.center, &h, "…BUILD FAILED again\n");
    assert!(ev_rx.try_recv().is_err(), "冷却期内不应重复触发");
}
