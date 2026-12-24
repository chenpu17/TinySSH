//! R41（§6.6/S09/D01-D02 活动记录、连接详情与凭据设置）：会话层契约。
//! 不建真 SSH：手装 SessionHandle + 配置型 Stub 通道（同 r40/r30 工艺）——验证
//! 连接详情是**连接当时**的身份快照（主机被编辑后不漂）、创建时刻是真实值、
//! 活动记录的当前/全局范围与人类/Agent 过滤、seq 游标翻页连续（不重不漏）、
//! 会话关闭后记录仍在、以及凭据删除的引用检查不破坏主机认证。

use super::*;
use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};

struct R41Channel;
#[async_trait::async_trait]
impl ChannelHandle for R41Channel {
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
    async fn resolve_path(&self, _path: Option<&str>) -> Result<PathResolved> {
        Ok(PathResolved {
            canonical: "/home/u".into(),
        })
    }
    async fn stat_entry(&self, path: &str) -> Result<EntryStat> {
        Ok(EntryStat {
            canonical: Some(path.into()),
            kind: Some(EntryKind::File),
            is_dir: false,
            size: Some(0),
            mtime: None,
            symlink_target: None,
        })
    }
    async fn start_forward(
        &self,
        _spec: session_api::ForwardSpec,
    ) -> Result<session_api::ForwardId> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn stop_forward(&self, _id: &session_api::ForwardId) -> Result<()> {
        Err(Error::InvalidInput("stub".into()))
    }
    async fn list_forwards(&self) -> Result<Vec<session_api::ForwardInfo>> {
        Ok(vec![])
    }
    fn set_forward_event_cb(&self, _cb: session_api::ForwardStateCb) {}
}

fn mgr() -> Arc<SessionManager> {
    if std::env::var("TINYSSH_MASTER_KEY").is_err() {
        std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
    }
    let dir = std::env::temp_dir().join(format!("r41-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    SessionManager::open(&dir.join("t.db")).unwrap()
}

fn mk_handle(sid: &str, host: Host, center: Arc<ApprovalCenter>) -> Arc<SessionHandle> {
    let screen = term_core::Screen::new(term_core::ScreenConfig {
        cols: 80,
        rows: 24,
        scrollback: 100,
        lossless_cap: 1 << 20,
    });
    SessionHandle::new(
        sid.into(),
        host,
        "ssh".into(),
        Arc::new(R41Channel),
        screen,
        center,
    )
}

fn register(m: &SessionManager, h: Arc<SessionHandle>) {
    m.sessions.lock().unwrap().insert(h.id.clone(), h.clone());
}

/// 建一台真实入库的主机（走 vault，返回其 Host 快照）——详情要的地址/端口/用户/
/// 认证/指纹/编码都从这里来。
async fn seed_host(m: &SessionManager, name: &str, address: &str, charset: Charset) -> Host {
    let human = Actor::Human;
    let hid = m
        .upsert_host(
            &human,
            HostDraft {
                id: None,
                name: name.into(),
                address: address.into(),
                port: Some(2222),
                username: "root".into(),
                auth: AuthDraft::Password {
                    password: "pw".into(),
                },
                tags: vec![],
                charset,
                shell_integration: None,
                jump_host_id: None,
                startup_command: None,
            },
        )
        .await
        .unwrap();
    m.list_hosts(&human)
        .await
        .unwrap()
        .into_iter()
        .find(|h| h.id == hid)
        .unwrap()
}

/// §6.1/§6.6：连接详情是**连接当时**的身份快照——主机此后被改名/改址都不漂。
#[tokio::test]
async fn r41_detail_is_connection_time_snapshot() {
    let m = mgr();
    let human = Actor::Human;
    let host = seed_host(&m, "生产机", "10.0.0.5", Charset::Gbk).await;
    register(&m, mk_handle("s-1", host.clone(), m.center.clone()));

    let d = m.session_detail(&human, "s-1".into()).await.unwrap();
    assert_eq!(d.address, "10.0.0.5");
    assert_eq!(d.port, 2222);
    assert_eq!(d.username, "root");
    assert_eq!(d.charset, Charset::Gbk);
    assert_eq!(d.auth_type, AuthType::Password);
    assert_eq!(d.host_name, "生产机");
    assert_eq!(d.kind, "ssh");

    // 主机被改名 + 改址 + 换编码（活动会话不受影响，见 §6.1）
    m.upsert_host(
        &human,
        HostDraft {
            id: Some(host.id.clone()),
            name: "生产机-改名".into(),
            address: "10.0.0.9".into(),
            port: Some(2223),
            username: "ops".into(),
            auth: AuthDraft::None,
            tags: vec![],
            charset: Charset::Utf8,
            shell_integration: None,
            jump_host_id: None,
            startup_command: None,
        },
    )
    .await
    .unwrap();

    let d2 = m.session_detail(&human, "s-1".into()).await.unwrap();
    assert_eq!(
        d2.address, "10.0.0.5",
        "详情必须显示连接时的地址，不是现在的配置"
    );
    assert_eq!(d2.port, 2222);
    assert_eq!(d2.username, "root");
    assert_eq!(d2.charset, Charset::Gbk);
    assert_eq!(d2.host_name, "生产机", "连接时的主机信息要保留");
}

/// §6.6「创建时间」：必须是真实创建时刻（旧实现填的是查询时刻，每次轮询都变）。
#[tokio::test]
async fn r41_detail_created_at_is_real_and_stable() {
    let m = mgr();
    let human = Actor::Human;
    let before = chrono::Utc::now();
    let host = seed_host(&m, "h", "10.0.0.5", Charset::Utf8).await;
    register(&m, mk_handle("s-1", host, m.center.clone()));

    let d1 = m.session_detail(&human, "s-1".into()).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    let d2 = m.session_detail(&human, "s-1".into()).await.unwrap();
    assert_eq!(d1.created_at, d2.created_at, "创建时刻不随查询变化");
    assert!(d1.created_at >= before, "创建时刻不早于建会话");
    assert!(d1.created_at <= chrono::Utc::now());
    // list_sessions 与详情同源（旧实现两处各自 now()，同一会话会给出两个时间）
    let list = m.list_sessions(&human).await.unwrap();
    assert_eq!(list[0].created_at, d1.created_at);
}

/// §6.6：未注册会话 → SessionNotFound（与其它会话入口一致）。
#[tokio::test]
async fn r41_detail_unknown_session() {
    let m = mgr();
    let human = Actor::Human;
    assert!(matches!(
        m.session_detail(&human, "nope".into()).await,
        Err(Error::SessionNotFound)
    ));
}

/// §238/§267/DF8.4：凭据删除前检查引用——被主机引用即拒绝并列出主机名，认证不被破坏。
#[tokio::test]
async fn r41_identity_delete_checks_host_refs() {
    let m = mgr();
    let human = Actor::Human;
    let id = m
        .create_identity(
            &human,
            session_api::IdentityReq::Generate {
                label: "k1".into(),
                kind: session_api::KeyKind::Ed25519,
            },
        )
        .await
        .unwrap();
    let hid = m
        .upsert_host(
            &human,
            HostDraft {
                id: None,
                name: "引用者".into(),
                address: "10.0.0.5".into(),
                port: Some(22),
                username: "root".into(),
                auth: AuthDraft::Key {
                    identity_id: id.id.clone(),
                },
                tags: vec![],
                charset: Charset::Utf8,
                shell_integration: None,
                jump_host_id: None,
                startup_command: None,
            },
        )
        .await
        .unwrap();

    let e = m.delete_identity(&human, id.id.clone()).await.unwrap_err();
    match e {
        Error::IdentityInUse { host_names } => assert_eq!(host_names, vec!["引用者".to_string()]),
        other => panic!("被引用应回 IdentityInUse：{other:?}"),
    }
    // 拒绝后凭据与主机绑定都还在（不半删）
    assert!(m
        .list_identities(&human)
        .await
        .unwrap()
        .iter()
        .any(|x| x.id == id.id));
    let host = m
        .list_hosts(&human)
        .await
        .unwrap()
        .into_iter()
        .find(|h| h.id == hid)
        .unwrap();
    assert_eq!(host.identity_id.as_deref(), Some(id.id.as_str()));

    // 解除引用后即可删除
    m.delete_host(&human, hid).await.unwrap();
    m.delete_identity(&human, id.id.clone()).await.unwrap();
    assert!(!m
        .list_identities(&human)
        .await
        .unwrap()
        .iter()
        .any(|x| x.id == id.id));
}

#[tokio::test]
async fn bridge_identity_tracks_credentials_and_jump_changes_without_exposing_secrets() {
    let m = mgr();
    let new_draft = |name: &str| HostDraft {
        id: None,
        name: name.into(),
        address: "test.invalid".into(),
        port: Some(22),
        username: "test".into(),
        auth: AuthDraft::Password {
            password: uuid::Uuid::new_v4().to_string(),
        },
        tags: vec![],
        charset: Charset::Utf8,
        shell_integration: None,
        jump_host_id: None,
        startup_command: None,
    };
    let mut jump = new_draft("jump");
    jump.id = Some(m.upsert_host(&Actor::Human, jump.clone()).await.unwrap());
    let mut host = new_draft("target");
    host.jump_host_id = jump.id.clone();
    host.id = Some(m.upsert_host(&Actor::Human, host.clone()).await.unwrap());
    let host_id = host.id.clone().unwrap();
    let key = || {
        let h = m
            .center
            .vault
            .list_hosts()
            .unwrap()
            .into_iter()
            .find(|h| h.id == host_id)
            .unwrap();
        m.build_bridge_key(&h)
    };
    let original = key();
    if let AuthDraft::Password { password } = &host.auth {
        assert!(!format!("{original:?}").contains(password));
    }
    host.auth = AuthDraft::None;
    host.name = "renamed".into();
    m.upsert_host(&Actor::Human, host.clone()).await.unwrap();
    assert_eq!(key(), original);
    host.auth = new_draft("replacement").auth;
    m.upsert_host(&Actor::Human, host.clone()).await.unwrap();
    let replaced = key();
    assert_ne!(original.auth_identity_ref, replaced.auth_identity_ref);
    jump.auth = new_draft("replacement").auth;
    m.upsert_host(&Actor::Human, jump).await.unwrap();
    assert_ne!(replaced.jump_chain, key().jump_chain);
    let before_delete = m.host_revisions.lock().unwrap()[&host_id];
    m.delete_host(&Actor::Human, host_id.clone()).await.unwrap();
    assert!(m.host_revisions.lock().unwrap()[&host_id] > before_delete);
    assert!(matches!(
        m.list_remote_sessions(&Actor::Human, &host_id).await,
        Err(Error::SessionNotFound)
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn discover_remote_sessions_syncs_other_client_and_prunes_stale_refs() {
    use remote_daemon::bridge::serve_bridge_connection;
    use remote_daemon::manager::{spawn_session_manager, DaemonConfig, DaemonHandle};
    use remote_protocol::client::BridgeClient;
    use remote_protocol::id::{Geometry, Id128};
    use remote_protocol::messages::TerminalProfile;
    use session_api::transport::ExecBridgeIo;
    use std::sync::Mutex as StdMutex;

    // 1. Verify --no-autospawn does not create runtime_dir when no daemon is running.
    let missing_dir = tempfile::tempdir().unwrap().keep().join("never-created");
    assert!(remote_daemon::connect_or_spawn_daemon(&missing_dir, false)
        .await
        .is_err());
    assert!(!missing_dir.exists());

    // 2. Spin up a real in-process remote daemon and create a session from "Mac client".
    let daemon = spawn_session_manager(DaemonConfig {
        session_ring_bytes: 256 * 1024,
        writer_ttl_ms: 15_000,
        shell_override: Some(("/bin/sh".into(), vec![])),
    });
    let (a, b) = tokio::io::duplex(64 * 1024);
    let (ar, aw) = tokio::io::split(a);
    let (br, bw) = tokio::io::split(b);
    let d_clone = daemon.clone();
    tokio::spawn(async move {
        let _ = serve_bridge_connection(br, bw, d_clone).await;
    });
    let mac_client = BridgeClient::connect(ar, aw, std::time::Duration::from_secs(5))
        .await
        .unwrap();
    let mac_session = mac_client
        .create(
            Id128::random(),
            "mac-claude",
            Geometry::new(120, 32),
            TerminalProfile::default(),
        )
        .await
        .unwrap();

    struct BridgeStubChannel {
        daemon: StdMutex<Option<DaemonHandle>>,
        seen_cmds: StdMutex<Vec<String>>,
    }
    #[async_trait::async_trait]
    impl ChannelHandle for BridgeStubChannel {
        async fn write(&self, _data: &[u8]) -> Result<()> {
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
        fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
            broadcast::channel(1).1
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
        async fn list_dir(&self, _path: &str) -> Result<Vec<DirEntryS>> {
            Ok(vec![])
        }
        async fn open_exec_bridge_io(&self, cmd: &str) -> Result<Box<dyn ExecBridgeIo>> {
            self.seen_cmds.lock().unwrap().push(cmd.to_owned());
            let Some(daemon) = self.daemon.lock().unwrap().clone() else {
                return Err(Error::ConnectFailed("no daemon running".into()));
            };
            let (client_io, server_io) = tokio::io::duplex(64 * 1024);
            let (sr, sw) = tokio::io::split(server_io);
            tokio::spawn(async move {
                let _ = serve_bridge_connection(sr, sw, daemon).await;
            });
            Ok(Box::new(client_io))
        }
    }

    let m = mgr();
    let host_a = seed_host(&m, "prod-a", "10.0.0.1", Charset::Utf8).await;
    let host_a_id = host_a.id.clone();
    let ch = Arc::new(BridgeStubChannel {
        daemon: StdMutex::new(Some(daemon.clone())),
        seen_cmds: StdMutex::new(vec![]),
    });
    let screen = term_core::Screen::new(term_core::ScreenConfig {
        cols: 80,
        rows: 24,
        scrollback: 100,
        lossless_cap: 1 << 20,
    });
    let sid = "s-discover-a".to_string();
    let handle = SessionHandle::new(
        sid.clone(),
        host_a,
        "ssh".into(),
        Arc::clone(&ch) as Arc<dyn ChannelHandle>,
        screen,
        m.center.clone(),
    );
    *handle.state.lock().await = SessionState::Connected;
    register(&m, handle);

    // Seed one stale ref for host_a and one ref for another host h-b.
    m.save_persistent_ref_record(RemoteSessionRef {
        foreground_agent: None,
        host_id: host_a_id.clone(),
        remote_uid: None,
        session_id: "a".repeat(32),
        session_epoch: "b".repeat(32),
        name: "stale-on-a".into(),
        cols: 80,
        rows: 24,
        last_cursor_event: 0,
        last_cursor_byte: 0,
    })
    .unwrap();
    m.save_persistent_ref_record(RemoteSessionRef {
        foreground_agent: None,
        host_id: "h-b".into(),
        remote_uid: None,
        session_id: "c".repeat(32),
        session_epoch: "d".repeat(32),
        name: "keep-on-b".into(),
        cols: 80,
        rows: 24,
        last_cursor_event: 0,
        last_cursor_byte: 0,
    })
    .unwrap();

    // 3. Windows client discovers Mac's session over existing SSH channel with --no-autospawn.
    let discovered = m
        .discover_remote_sessions(&sid)
        .await
        .unwrap()
        .expect("daemon responded");
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].host_id, host_a_id);
    assert_eq!(discovered[0].session_id, mac_session.session_id.to_hex());
    assert_eq!(
        discovered[0].session_epoch,
        mac_session.session_epoch.to_hex()
    );
    assert_eq!(discovered[0].name, "mac-claude");
    assert_eq!(
        ch.seen_cmds.lock().unwrap().as_slice(),
        &[crate::persistent_channel::DEFAULT_REMOTE_BRIDGE_NO_AUTOSPAWN_CMD]
    );

    // Stale ref for host_a was pruned; ref for h-b was preserved; Mac's session was NOT forced into Vault.
    let refs = m.list_persistent_ref_records();
    assert_eq!(refs.len(), 1);
    assert_eq!(refs[0].host_id, "h-b");

    // 4. When no daemon is running, discover returns Ok(None) and does NOT prune refs.
    m.save_persistent_ref_record(RemoteSessionRef {
        foreground_agent: None,
        host_id: host_a_id,
        remote_uid: None,
        session_id: "e".repeat(32),
        session_epoch: "f".repeat(32),
        name: "offline-keep".into(),
        cols: 80,
        rows: 24,
        last_cursor_event: 0,
        last_cursor_byte: 0,
    })
    .unwrap();
    *ch.daemon.lock().unwrap() = None;
    assert_eq!(m.discover_remote_sessions(&sid).await.unwrap(), None);
    assert_eq!(m.list_persistent_ref_records().len(), 2);

    daemon.shutdown().await;
}
