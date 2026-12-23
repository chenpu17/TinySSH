//! TinySSH 2.0 真实 Linux 服务器端到端验收测试（G2 Live E2E，`#[ignore]`）。
//!
//! 凭据与目标主机全部来自环境变量（绝不硬编码任何 IP/密钥/密码），支持两种模式：
//!
//! 1. **免钥匙串私钥模式（推荐，macOS 零弹窗）**：
//! ```text
//! TINYSSH_LIVE_ADDRESS=1.2.3.4 \
//! TINYSSH_LIVE_USER=root \
//! TINYSSH_LIVE_SSH_KEY=$HOME/.ssh/id_rsa \
//! TINYSSH_LIVE_SESSIOND_BIN=$PWD/target/x86_64-unknown-linux-musl/release/tinyssh-sessiond \
//!   cargo test -p core-session --test live_persistent_e2e -- --ignored --nocapture
//! ```
//!
//! 2. **复用已有 Vault 副本模式**：
//! ```text
//! TINYSSH_LIVE_DB=/path/to/vault_copy.db \
//! TINYSSH_LIVE_HOST_ID=h-xxxxxxxx \
//! TINYSSH_LIVE_SESSIOND_BIN=$PWD/target/x86_64-unknown-linux-musl/release/tinyssh-sessiond \
//!   cargo test -p core-session --test live_persistent_e2e -- --ignored --nocapture
//! ```

#[path = "support/gbk.rs"]
mod gbk;
#[path = "support/typing.rs"]
mod typing;
#[path = "support/upgrade.rs"]
mod upgrade;
#[path = "support/weak_link.rs"]
mod weak_link;
use core_session::SessionManager;
use ed25519_dalek::{Signer, SigningKey};
use session_api::*;
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::time::{Duration, Instant};

// 1 × 1 PNG
const TEST_PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 4, 0,
    0, 0, 181, 28, 12, 2, 0, 0, 0, 11, 73, 68, 65, 84, 120, 218, 99, 100, 248, 15, 0, 1, 5, 1, 1,
    39, 24, 227, 102, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];

fn env_req(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn human() -> Actor {
    Actor::Human
}

async fn exec_fresh_str(m: &SessionManager, sid: &str, cmd: &str) -> String {
    let res = m
        .exec(
            &human(),
            sid.to_string(),
            cmd,
            ExecOpts {
                mode: ExecMode::Fresh,
                timeout: Some(Duration::from_secs(15)),
                output_cap: Some(32 * 1024),
                env: Default::default(),
            },
        )
        .await
        .expect("exec_fresh failed");
    res.stdout
}

// Exercise the actual SFTP queue, not just cancellation of a mock writer.
async fn cancel_and_retry(m: &SessionManager, sid: &str) {
    let dir = tempfile::tempdir().unwrap();
    let local = dir.path().join("payload.bin");
    let bytes = vec![0x5au8; 16 * 1024 * 1024];
    std::fs::write(&local, &bytes).unwrap();
    let base = format!("/tmp/tinyssh-transfer-{}", uuid::Uuid::new_v4().simple());
    let dest = format!("{base}/nested/payload.bin");
    exec_fresh_str(m, sid, &format!("mkdir -p {base}/nested")).await;
    let first = m
        .upload(&human(), sid.into(), &local, &dest, None)
        .await
        .unwrap();
    let wait = async |id: &str, progress: bool| {
        tokio::time::timeout(Duration::from_secs(90), async {
            loop {
                let row = m
                    .list_transfers(&human())
                    .await
                    .unwrap()
                    .into_iter()
                    .find(|x| x.id == id)
                    .unwrap();
                if row.status.is_terminal() || (progress && row.bytes_done > 0) {
                    return row;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("transfer timeout")
    };
    let partial = wait(&first.id, true).await;
    assert_eq!(partial.status, TransferStatus::Running);
    assert!(partial.bytes_done < bytes.len() as u64);
    m.cancel_transfer(&human(), first.id.clone()).await.unwrap();
    assert_eq!(
        wait(&first.id, false).await.status,
        TransferStatus::Cancelled
    );
    assert_eq!(
        exec_fresh_str(m, sid, &format!("test ! -e {dest} && echo absent"))
            .await
            .trim(),
        "absent"
    );
    let retry = m.retry_transfer(&human(), first.id.clone()).await.unwrap();
    let done = wait(&retry.id, false).await;
    assert_eq!(done.status, TransferStatus::Succeeded, "{:?}", done.error);
    assert_eq!(done.retry_of, Some(first.id));
    assert_eq!(done.bytes_done, bytes.len() as u64);
    let digest = exec_fresh_str(m, sid, &format!("sha256sum {dest}")).await;
    assert_eq!(
        digest.split_whitespace().next().unwrap(),
        format!("{:x}", Sha256::digest(&bytes))
    );
    exec_fresh_str(m, sid, &format!("rm {dest} && rmdir {base}/nested {base}")).await;
    eprintln!(
        "[SFTP] cancelled at {} bytes, verified 16 MiB retry",
        partial.bytes_done
    );
}

// 回放中的输出可能先于 REPLAY_END 到达。客户端此时仍应拒绝键入。
async fn wait_persistent_connected(m: &SessionManager, sid: &str, deadline: Instant) {
    loop {
        let sessions = m.list_sessions(&human()).await.unwrap();
        let state = sessions.iter().find(|s| s.id == sid).unwrap().state;
        if state == SessionState::Connected {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "persistent input still unavailable: {state:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// 直连 SSH 与持久桥独立重连。每轮都要求直连进入重确认，再用人工命令验证。
async fn confirm_direct_reconnect(m: &SessionManager, sid: &str, phase: &str) {
    let start = Instant::now();
    loop {
        let sessions = m.list_sessions(&human()).await.unwrap();
        let state = sessions.iter().find(|s| s.id == sid).unwrap().state;
        if state == SessionState::Reconfirming {
            break;
        }
        assert!(
            start.elapsed() < Duration::from_secs(30),
            "{phase}: direct SSH state {state:?}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let cmd = format!("printf 'DIRECT_%s_OK\\n' '{phase}'\r");
    m.send_keys(&human(), sid.to_owned(), &cmd).await.unwrap();
    wait_screen_contains(
        m,
        sid,
        &format!("DIRECT_{phase}_OK"),
        Duration::from_secs(5),
    )
    .await;
    eprintln!(
        "[{phase}] direct SSH reconfirmed after {} ms additional wait",
        start.elapsed().as_millis()
    );
}

async fn wait_screen_contains(
    m: &SessionManager,
    sid: &str,
    needle: &str,
    timeout: Duration,
) -> ScreenSnapshot {
    let deadline = Instant::now() + timeout;
    let mut last = m.read_screen(&human(), sid.to_string()).await.unwrap();
    while Instant::now() < deadline {
        if last.text.contains(needle) {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
        last = m.read_screen(&human(), sid.to_string()).await.unwrap();
    }
    panic!(
        "timed out waiting for screen to contain {needle:?}; last screen:\n{}",
        last.text
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "需真实 Linux 服务器与环境变量（免密私钥或 Vault 副本模式）"]
async fn g2_live_linux_server_persistent_session_full_matrix() {
    let Some(bin_path) = env_req("TINYSSH_LIVE_SESSIOND_BIN").map(PathBuf::from) else {
        eprintln!("skip: 需设置 TINYSSH_LIVE_SESSIOND_BIN");
        return;
    };

    let lose_replies = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (cut, network) = tokio::sync::watch::channel(false);
    let weak = env_req("TINYSSH_CONTAINER_WEAK_LINK").as_deref() == Some("1");
    let typing = env_req("TINYSSH_CONTAINER_TYPING").as_deref() == Some("1");
    let rtt = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let active = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    if weak || typing {
        assert_eq!(
            env_req("TINYSSH_LIVE_ADDRESS").as_deref(),
            Some("127.0.0.1")
        );
        assert!(
            env_req("TINYSSH_LIVE_SSH_KEY").is_some() && env_req("TINYSSH_LIVE_USER").is_some()
        );
    }
    let _tmp_vault_dir;
    let (m, host_id) = if let (Some(addr), Some(user), Some(key_path)) = (
        env_req("TINYSSH_LIVE_ADDRESS"),
        env_req("TINYSSH_LIVE_USER"),
        env_req("TINYSSH_LIVE_SSH_KEY"),
    ) {
        // 免钥匙串模式：临时 vault + 测试固定主密钥，macOS 绝不弹钥匙串密码窗！
        std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
        let tmp = tempfile::tempdir().unwrap();
        let db = tmp.path().join("live_key_test.db");
        let mgr = SessionManager::open(&db).expect("open ephemeral SessionManager");
        let key_pem = std::fs::read_to_string(&key_path).expect("read TINYSSH_LIVE_SSH_KEY");
        let ident = mgr
            .create_identity(
                &human(),
                IdentityReq::Import {
                    label: "live-g2-key".into(),
                    pem: key_pem,
                    passphrase: env_req("TINYSSH_LIVE_KEY_PASSPHRASE"),
                },
            )
            .await
            .expect("import SSH key identity");
        let port: u16 = env_req("TINYSSH_LIVE_PORT")
            .and_then(|v| v.parse().ok())
            .unwrap_or(22);
        let port = if weak || typing {
            weak_link::start(
                port,
                active.clone(),
                rtt.clone(),
                network,
                lose_replies.clone(),
            )
            .await
        } else {
            port
        };
        let hid = mgr
            .upsert_host(
                &human(),
                HostDraft {
                    id: None,
                    name: "live-g2-key".into(),
                    address: addr,
                    port: Some(port),
                    username: user,
                    auth: AuthDraft::Key {
                        identity_id: ident.id,
                    },
                    tags: vec![],
                    charset: Charset::Utf8,
                    shell_integration: Some(true),
                    jump_host_id: None,
                    startup_command: None,
                },
            )
            .await
            .expect("upsert key host");
        // 自动批准本临时库的首次 TOFU 指纹门
        let mgr_tofu = mgr.clone();
        tokio::spawn(async move {
            let mut rx = mgr_tofu.center.hk_tx.subscribe();
            while let Ok(hk) = rx.recv().await {
                let _ = mgr_tofu.decide_host_key(&human(), &hk.id, true).await;
            }
        });
        _tmp_vault_dir = Some(tmp);
        (mgr, hid)
    } else if let (Some(d), Some(h)) = (env_req("TINYSSH_LIVE_DB"), env_req("TINYSSH_LIVE_HOST_ID"))
    {
        _tmp_vault_dir = None;
        (
            SessionManager::open(&PathBuf::from(d)).expect("open SessionManager from vault copy"),
            h,
        )
    } else {
        eprintln!("skip: 需设置 TINYSSH_LIVE_ADDRESS/USER/SSH_KEY 或 TINYSSH_LIVE_DB/HOST_ID");
        return;
    };

    // -----------------------------------------------------------------------
    // Phase A: 直连 SSH 探测 + 记录远端 shell 启动文件基线（验证 100% 非侵入）
    // -----------------------------------------------------------------------
    let direct_sid = m
        .create_session(
            &human(),
            CreateSessionReq {
                host_id: host_id.clone(),
            },
        )
        .await
        .expect("direct SSH create_session failed");

    // Optional one-time idempotent SSH pubkey setup when explicitly requested by user.
    if let Some(pub_path) = env_req("TINYSSH_LIVE_INSTALL_PUBKEY") {
        let pubkey = std::fs::read_to_string(&pub_path)
            .expect("read TINYSSH_LIVE_INSTALL_PUBKEY")
            .trim()
            .to_string();
        if !pubkey.is_empty() && !pubkey.contains('\n') && !pubkey.contains('\'') {
            let cmd = format!(
                "umask 077 && mkdir -p \"$HOME/.ssh\" && chmod 700 \"$HOME/.ssh\" && \
                 touch \"$HOME/.ssh/authorized_keys\" && chmod 600 \"$HOME/.ssh/authorized_keys\" && \
                 (grep -qxF '{pubkey}' \"$HOME/.ssh/authorized_keys\" || printf '%s\\n' '{pubkey}' >> \"$HOME/.ssh/authorized_keys\") && \
                 echo PUBKEY_INSTALLED_OK"
            );
            let out = exec_fresh_str(&m, &direct_sid, &cmd).await;
            eprintln!("=== [Phase A] SSH Pubkey Setup ===\n{out}");
        }
    }

    let env_info = exec_fresh_str(
        &m,
        &direct_sid,
        "uname -a; echo \"SHELL=$SHELL\"; \
         (sshd -T 2>/dev/null | grep -iE 'maxsessions|clientalive' || true); \
         (loginctl show-user \"$(whoami)\" -p Linger -p KillUserProcesses 2>/dev/null || true)",
    )
    .await;
    eprintln!("\n=== [Phase A] Remote Host Info ===\n{env_info}");

    let rc_hash_cmd = "for f in \"$HOME/.bashrc\" \"$HOME/.zshrc\" \"$HOME/.profile\"; do \
         if [ -f \"$f\" ]; then sha256sum \"$f\"; else echo \"ABSENT $f\"; fi; done";
    let rc_before = exec_fresh_str(&m, &direct_sid, rc_hash_cmd).await;

    // 不终止其他终端或守护进程。自动化安装测试使用一次性容器。
    let probe_before = m
        .probe_persistent_host(&direct_sid)
        .await
        .expect("probe_persistent_host failed");
    eprintln!("=== [Phase A] Probe Before Install ===\n{probe_before:#?}");
    assert!(
        probe_before.supported,
        "remote host must be supported: {probe_before:?}"
    );

    // -----------------------------------------------------------------------
    // Phase B: Ed25519 签名清单 + SessionManager::install_persistent_daemon 真机部署
    // -----------------------------------------------------------------------
    let bin_bytes = std::fs::read(&bin_path).expect("read cross-compiled tinyssh-sessiond");
    eprintln!(
        "=== [Phase B] Linux tinyssh-sessiond size: {} bytes ({:.2} MiB) ===",
        bin_bytes.len(),
        bin_bytes.len() as f64 / (1024.0 * 1024.0)
    );
    assert!(
        bin_bytes.len() as u64 <= core_session::manifest::MAX_DAEMON_ARTIFACT_BYTES,
        "binary exceeds 5 MiB gate"
    );

    let ver = env!("CARGO_PKG_VERSION");
    let asset = core_session::installer::daemon_artifact_name(
        ver,
        &probe_before.target_os,
        &probe_before.target_arch,
        &probe_before.target_abi,
    );
    let sha256 = hex::encode(Sha256::digest(&bin_bytes));

    let sk = SigningKey::from_bytes(&[0x5au8; 32]);
    let pk_hex = hex::encode(sk.verifying_key().to_bytes());
    let key_id = "tinyssh-live-g2-verify-v1";
    std::env::set_var(
        "TINYSSH_SESSIOND_TRUSTED_KEYS",
        format!("{key_id}={pk_hex}"),
    );

    let manifest = DaemonManifest {
        schema_version: 1,
        version: ver.to_string(),
        release_seq: 100,
        target_os: probe_before.target_os.clone(),
        target_arch: probe_before.target_arch.clone(),
        abi: probe_before.target_abi.clone(),
        size_bytes: bin_bytes.len() as u64,
        sha256: sha256.clone(),
        min_protocol_major: 2,
        max_protocol_major: 2,
        build_commit: "live-g2".into(),
        key_id: key_id.into(),
    };
    let raw_manifest = serde_json::to_vec_pretty(&manifest).unwrap();
    let sig = sk.sign(&raw_manifest).to_bytes();

    let bundle_dir = tempfile::tempdir().unwrap();
    std::fs::write(bundle_dir.path().join(&asset), &bin_bytes).unwrap();
    std::fs::write(
        bundle_dir.path().join(format!("{asset}.manifest.json")),
        &raw_manifest,
    )
    .unwrap();
    std::fs::write(
        bundle_dir.path().join(format!("{asset}.manifest.json.sig")),
        sig,
    )
    .unwrap();

    if let Some(previous) = env_req("TINYSSH_CONTAINER_PREVIOUS") {
        upgrade::run(
            &m,
            &direct_sid,
            &host_id,
            &manifest,
            &sk,
            &bin_bytes,
            std::path::Path::new(&previous),
        )
        .await;
        return;
    }
    let install_t0 = Instant::now();
    let install_report = m
        .install_persistent_daemon(&direct_sid, Some(bundle_dir.path()))
        .await
        .expect("install_persistent_daemon over real SSH/SFTP failed");
    eprintln!(
        "=== [Phase B] Verified SFTP Install OK in {:?} ===\n{install_report:#?}",
        install_t0.elapsed()
    );
    assert_eq!(install_report.sha256, sha256);

    let perm_and_ver = exec_fresh_str(
        &m,
        &direct_sid,
        "stat -c '%a' \"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\"; \
         \"$HOME/.tinyssh/sessiond/current/tinyssh-sessiond\" version",
    )
    .await;
    eprintln!("=== [Phase B] Remote perm & version ===\n{perm_and_ver}");
    assert!(
        perm_and_ver.lines().next() == Some("700"),
        "binary must be chmod 0700"
    );
    assert!(
        perm_and_ver.lines().nth(1).is_some_and(|line| {
            line.split_whitespace()
                .take(2)
                .eq(["tinyssh-sessiond", ver])
        }),
        "remote binary version mismatch"
    );

    let probe_after = m.probe_persistent_host(&direct_sid).await.unwrap();
    assert!(
        probe_after.installed,
        "probe after install must report installed=true"
    );

    // -----------------------------------------------------------------------
    // Phase C: 双持久会话复用单条 SSH bridge + 非侵入 OSC 133 + SGR 彩色 + 运行中实时块
    // -----------------------------------------------------------------------
    let (sid1, rep1) = m
        .open_persistent_session(&human(), &host_id, None, Some("live-g2-s1"))
        .await
        .expect("open persistent session 1 failed");
    let (sid2, rep2) = m
        .open_persistent_session(&human(), &host_id, None, Some("live-g2-s2"))
        .await
        .expect("open persistent session 2 on SAME bridge failed");
    eprintln!(
        "=== [Phase C] Opened 2 multiplexed persistent sessions ===\ns1={rep1:?}\ns2={rep2:?}"
    );
    assert_ne!(rep1.session_id, rep2.session_id);
    if env_req("TINYSSH_CONTAINER_GBK").as_deref() == Some("1") {
        assert_eq!(
            env_req("TINYSSH_LIVE_ADDRESS").as_deref(),
            Some("127.0.0.1")
        );
        assert!(env_req("TINYSSH_LIVE_DB").is_none());
        gbk::run(&m, &host_id).await;
    }

    if env_req("TINYSSH_LIVE_ADDRESS").as_deref() == Some("127.0.0.1")
        && env_req("TINYSSH_CONTAINER_SOAK_SECONDS").is_some()
    {
        let (running, rows) = m
            .remote_session_directory(&human(), &host_id)
            .await
            .unwrap();
        assert_eq!(running.as_deref(), Some(env!("CARGO_PKG_VERSION")));
        assert!(rows.iter().any(|r| r.session_id == rep1.session_id));
        let usage = m
            .persistent_daemon_usage(&direct_sid)
            .await
            .unwrap()
            .expect("daemon sample");
        eprintln!("[daemon] version={running:?} usage={usage:?}");
        if typing {
            // 180 persistent pastes exceed the 8 MiB replay window. Keep
            // Phase D's exact warm resume and Phase E's gap independent.
            let (bench, report) = m
                .open_persistent_session(&human(), &host_id, None, Some("T07"))
                .await
                .unwrap();
            typing::run(&m, &direct_sid, &bench, &rtt).await;
            m.confirmed_termination(&bench, &report.session_id, &report.session_epoch, false)
                .await
                .unwrap();
            m.close_session(&human(), bench).await.unwrap();
        }
        // Container-only fake CLI. Exercise real SSH, PTY, writer fencing and detached output.
        {
            use remote_protocol::messages::AgentStatus::*;
            let (sid, report) = m
                .open_persistent_session(&human(), &host_id, None, Some("alerts"))
                .await
                .unwrap();
            let id = &report.session_id;
            let epoch = &report.session_epoch;
            let wait_phase = async |want| {
                let mut last = None;
                for _ in 0..60 {
                    last = m
                        .persistent_agents(&sid1)
                        .await
                        .unwrap()
                        .unwrap()
                        .into_iter()
                        .find(|r| &r.0 == id && &r.1 == epoch)
                        .and_then(|r| r.3);
                    if last == Some(want) {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                panic!("expected {want:?}, saw {last:?}");
            };
            wait_phase(Ready).await;
            let dir = exec_fresh_str(
                &m,
                &direct_sid,
                r#"d=$(mktemp -d) && mkdir "$d/bin" && cp /bin/bash "$d/bin/codex" && cat >"$d/codex" <<'EOF'
#!/bin/bash
exec "${0%/*}/bin/codex" --norc "${0%/*}/fixture"
EOF
cat >"$d/fixture" <<'EOF'
[ "$(tty)" = "$TINYSSH_HOOK_TTY" ] || exit 2
printf '\033]777;TinySSH;1;codex;working\007'
sleep 2
printf '\033]777;TinySSH;1;codex;waiting\007'
read -r answer
[ "$answer" = ok ] || exit 3
printf '\033]777;TinySSH;1;codex;done\007'
read -r answer
EOF
chmod +x "$d/codex" && echo "$d""#,
            )
            .await;
            let dir = dir.trim();
            assert!(
                dir.starts_with("/tmp/")
                    && dir
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
            );
            m.send_keys(&human(), sid.clone(), "export PATH=")
                .await
                .unwrap();
            assert!(m
                .launch_persistent_agent(&sid, id, epoch, "codex")
                .await
                .is_err());
            m.send_keys(&human(), sid.clone(), &format!("{dir}:$PATH\r"))
                .await
                .unwrap();
            wait_phase(Ready).await;
            assert!(m
                .launch_persistent_agent(&sid, id, "stale", "codex")
                .await
                .is_err());
            assert!(m
                .launch_persistent_agent(&sid, id, epoch, "other")
                .await
                .is_err());
            m.launch_persistent_agent(&sid, id, epoch, "codex")
                .await
                .unwrap();
            wait_phase(Working).await;
            assert!(m
                .launch_persistent_agent(&sid, id, epoch, "claude")
                .await
                .is_err());
            m.close_session(&human(), sid).await.unwrap();
            wait_phase(Waiting).await;
            let (sid, _) = m
                .open_persistent_session(&human(), &host_id, Some((id, epoch)), None)
                .await
                .unwrap();
            wait_phase(Waiting).await;
            m.send_keys(&human(), sid.clone(), "ok\r").await.unwrap();
            wait_phase(Done).await;
            m.send_keys(&human(), sid.clone(), "\r").await.unwrap();
            wait_phase(Ready).await;
            m.confirmed_termination(&sid, id, epoch, false)
                .await
                .unwrap();
            m.close_session(&human(), sid).await.unwrap();
            eprintln!(
                "[agent] protected input, working, detached waiting, reattached, done, cleared"
            );
        }
        let onboarding = m.probe_persistent_platform(&direct_sid).await.unwrap();
        assert!(
            onboarding.supported && onboarding.installed && onboarding.installed_version.is_none()
        );
        let host = m
            .list_hosts(&human())
            .await
            .unwrap()
            .into_iter()
            .find(|h| h.id == host_id)
            .unwrap();
        let project = || core_session::ProjectLaunch {
            path: "/tmp".into(),
            action: core_session::ProjectAction::Shell,
            route: vec![JumpIdentity {
                id: host.id.clone(),
                address: host.address.clone(),
                username: host.username.clone(),
                port: host.port,
                auth_type: host.auth_type,
                identity_id: host.identity_id.clone(),
                jump_host_id: None,
                fingerprint: host.fingerprint.clone(),
            }],
        };
        let (work, report) = m
            .open_persistent_session(&human(), &host_id, None, Some("workspace"))
            .await
            .unwrap();
        let (split, second) = m
            .open_persistent_session(&human(), &host_id, None, Some("split"))
            .await
            .unwrap();
        for (sid, dir) in [
            (&work, None),
            (&split, None),
            (&work, Some("/tmp")),
            (&split, Some("/tmp")),
        ] {
            tokio::time::timeout(Duration::from_secs(6), async {
                loop {
                    let cap = m.shell_capability(&human(), sid.clone()).await.unwrap();
                    if cap.prompt_ready
                        && m.session_cwd(&human(), sid.clone())
                            .await
                            .unwrap()
                            .as_deref()
                            .is_some_and(|p| dir.is_none() || dir == Some(p))
                    {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            })
            .await
            .expect("persistent workspace prompt");
            if sid == &split && dir.is_none() {
                m.launch_workspace_project(&work, project()).await.unwrap();
                assert!(m.launch_workspace_project(&work, project()).await.is_err());
            } else if sid == &work && dir.is_some() {
                m.enter_workspace_dir(&work, &split, "/tmp").await.unwrap();
            }
        }
        m.close_session(&human(), work).await.unwrap();
        let (again, _) = m
            .open_persistent_session(
                &human(),
                &host_id,
                Some((&report.session_id, &report.session_epoch)),
                None,
            )
            .await
            .unwrap();
        assert!(m.launch_workspace_project(&again, project()).await.is_err());
        for (sid, r) in [(again, report), (split, second)] {
            m.confirmed_termination(&sid, &r.session_id, &r.session_epoch, false)
                .await
                .unwrap();
            m.close_session(&human(), sid).await.unwrap();
        }
        eprintln!("[workspace] persistent project, split directory, reattach guard OK");
        // 用真实前台进程模拟交互式工具。开关和接回均不能替换它的 PID 或内存。
        let (mut live, report) = m
            .open_persistent_session(&human(), &host_id, None, Some("retention"))
            .await
            .unwrap();
        let id = &report.session_id;
        let epoch = &report.session_epoch;
        assert!(m
            .set_session_retention(&direct_sid, id, epoch, false)
            .await
            .is_err());
        assert!(m
            .set_session_retention(&live, id, "stale", false)
            .await
            .is_err());
        m.set_session_retention(&live, id, epoch, false)
            .await
            .unwrap();
        assert!(m
            .list_sessions(&human())
            .await
            .unwrap()
            .iter()
            .any(|r| r.id == live && r.end_on_close));
        // 容器专用：模拟各可执行文件的前台作业，核对名称、代次和退出清理。
        for tool in ["codex", "claude", "agy"] {
            let command = format!("d=$(mktemp -d) || exit; cp /bin/bash \"$d/{tool}\" && \"$d/{tool}\" --norc -c 'read -r v'; rm -f \"$d/{tool}\"; rmdir \"$d\"\r");
            m.send_keys(&human(), live.clone(), &command).await.unwrap();
            let seen = |rows: Vec<(
                String,
                String,
                Option<remote_protocol::messages::ForegroundAgent>,
                Option<remote_protocol::messages::AgentStatus>,
            )>| {
                rows.into_iter().any(|(i, e, a, _)| {
                    &i == id && &e == epoch && a.is_some_and(|a| a.as_str() == tool)
                })
            };
            for phase in ["start", "reattach", "exit"] {
                if phase == "reattach" {
                    m.set_session_retention(&live, id, epoch, true)
                        .await
                        .unwrap();
                    m.close_session(&human(), live).await.unwrap();
                    (live, _) = m
                        .open_persistent_session(&human(), &host_id, Some((id, epoch)), None)
                        .await
                        .unwrap();
                }
                if phase == "exit" {
                    m.send_keys(&human(), live.clone(), "\r").await.unwrap();
                }
                tokio::time::timeout(Duration::from_secs(6), async {
                    loop {
                        let rows = m
                            .persistent_agents(&live)
                            .await
                            .unwrap()
                            .expect("foreground_agent_v1");
                        if seen(rows) == (phase != "exit") {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                })
                .await
                .expect("foreground transition");
            }
            eprintln!("[foreground] {tool}: identified, reattached and cleared");
        }
        m.send_keys(&human(),live.clone(),
            "sh -c 'pid=$$; token=running; printf \"BEFORE%s%s_END\\n\" \"_\" \"$pid\"; read -r x; printf \"AFTER_%s_%s_%s_END\\n\" \"$$\" \"$token\" \"$x\"'\r").await.unwrap();
        let before = wait_screen_contains(&m, &live, "BEFORE_", Duration::from_secs(5)).await;
        let pid = before
            .text
            .split("BEFORE_")
            .find_map(|s| s.split_once("_END")?.0.parse::<u32>().ok());
        let pid = pid.expect("expected numeric PID in foreground marker");
        m.set_session_retention(&live, id, epoch, true)
            .await
            .unwrap();
        assert!(m
            .confirmed_termination(&live, id, epoch, true)
            .await
            .is_err());
        m.close_session(&human(), live).await.unwrap();
        let (again, _) = m
            .open_persistent_session(&human(), &host_id, Some((id, epoch)), None)
            .await
            .unwrap();
        m.send_keys(&human(), again.clone(), "ok\r").await.unwrap();
        wait_screen_contains(
            &m,
            &again,
            &format!("AFTER_{pid}_running_ok_END"),
            Duration::from_secs(5),
        )
        .await;
        m.set_session_retention(&again, id, epoch, false)
            .await
            .unwrap();
        m.confirmed_termination(&again, id, epoch, true)
            .await
            .unwrap();
        m.close_session(&human(), again).await.unwrap();
        eprintln!(
            "[retention] same foreground PID and state after reattach, explicit end accepted"
        );
        for sid in [&direct_sid, &sid1] {
            assert!(m.upload_clipboard_png(sid, b"invalid").await.is_err());
            let txt = format!("/tmp/tinyssh-{}.txt", uuid::Uuid::new_v4());
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!("printf original > {txt}; chmod 640 {txt}"),
            )
            .await;
            assert_eq!(m.preview_file(sid, &txt).await.unwrap(), b"original");
            assert!(m.preview_file(sid, "/tmp/../etc/hosts").await.is_err());
            let png = format!("{txt}.png");
            exec_fresh_str(&m, &direct_sid, &format!("printf '\\211PNG\\r\\n\\032\\n' > {png}; dd if=/dev/zero bs=1024 count=1025 >> {png} 2>/dev/null")).await;
            let bytes = m.preview_file(sid, &png).await.unwrap();
            assert_eq!(bytes.len(), 1025 * 1024 + 8);
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
            exec_fresh_str(&m, &direct_sid, &format!("rm {png}")).await;
            eprintln!("[preview] text and binary read OK on {sid}");
            let first = m.remote_text(sid, &txt, None).await.unwrap();
            assert_eq!(first.text, "original");
            assert!(first.editable);
            let large = "编辑".repeat(12000);
            let second = m
                .remote_text(sid, &txt, Some((&first.revision, &large)))
                .await
                .unwrap();
            assert_eq!(second.text, large);
            assert!(m
                .remote_text(sid, &txt, Some((&first.revision, "stale")))
                .await
                .is_err());
            exec_fresh_str(&m, &direct_sid, &format!("chmod 600 {txt}")).await;
            assert!(m
                .remote_text(sid, &txt, Some((&second.revision, "permission conflict")))
                .await
                .is_err());
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!("chmod 640 {txt} && ln -s {txt} {txt}.link"),
            )
            .await;
            assert!(m.remote_text(sid, &txt, None).await.unwrap().text == large);
            assert!(m
                .remote_text(sid, &format!("{txt}.link"), None)
                .await
                .is_err());
            exec_fresh_str(&m, &direct_sid, &format!("rm {txt}.link")).await;
            let latest = m.remote_text(sid, &txt, None).await.unwrap();
            m.remote_text(sid, &txt, Some((&latest.revision, "edited")))
                .await
                .unwrap();
            assert_eq!(m.remote_text(sid, &txt, None).await.unwrap().text, "edited");
            assert_eq!(
                exec_fresh_str(&m, &direct_sid, &format!("stat -c %a {txt}; rm {txt}"))
                    .await
                    .trim(),
                "640"
            );
            eprintln!("SFTP text edit and conflict OK");
            let path = m.upload_clipboard_png(sid, TEST_PNG).await.unwrap();
            assert_eq!(m.preview_file(sid, &path).await.unwrap(), TEST_PNG);
            assert!(m.remote_text(sid, &path, None).await.is_err());
            assert!(m.remove_clipboard_png(&sid2, &path).await.is_err());
            let meta = exec_fresh_str(&m, &direct_sid, &format!("stat -c '%a %s' {path}")).await;
            assert_eq!(meta.trim(), format!("600 {}", TEST_PNG.len()));
            let dir = path.rsplit_once('/').unwrap().0;
            assert_eq!(
                exec_fresh_str(&m, &direct_sid, &format!("stat -c %a {dir}"))
                    .await
                    .trim(),
                "700"
            );
            assert!(m
                .remove_clipboard_png(sid, &format!("{dir}/other.png"))
                .await
                .is_err());
            // 权限变更、同名符号链接均拒绝撤回。恢复后再用原始会话删除。
            exec_fresh_str(&m, &direct_sid, &format!("chmod 750 {dir}")).await;
            assert!(m.remove_clipboard_png(sid, &path).await.is_err());
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!("chmod 700 {dir} && mv {path} {path}.orig && ln -s {path}.orig {path}"),
            )
            .await;
            assert!(m.remove_clipboard_png(sid, &path).await.is_err());
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!("test -L {path} && rm {path} && mv {path}.orig {path}"),
            )
            .await;
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!("mv {path} {path}.orig && install -m 600 /dev/null {path}"),
            )
            .await;
            assert!(m.remove_clipboard_png(sid, &path).await.is_err());
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!("test -f {path} && mv {path}.orig {path}"),
            )
            .await;
            let changed = exec_fresh_str(&m, &direct_sid, &format!(
                "mv {path} {path}.orig && cp -p {path}.orig {path} && printf X | dd of={path} bs=1 conv=notrunc 2>/dev/null && echo changed"
            )).await;
            assert_eq!(changed.trim(), "changed");
            assert!(m.remove_clipboard_png(sid, &path).await.is_err());
            let retained = exec_fresh_str(
                &m,
                &direct_sid,
                &format!("test -f {path} && mv {path}.orig {path} && echo retained"),
            )
            .await;
            assert_eq!(retained.trim(), "retained");
            m.remove_clipboard_png(sid, &path).await.unwrap();
            assert!(m.remove_clipboard_png(sid, &path).await.is_err());
            assert_eq!(
                exec_fresh_str(&m, &direct_sid, &format!("test ! -e {dir} && echo gone"))
                    .await
                    .trim(),
                "gone"
            );
        }
        eprintln!("clipboard PNG direct + persistent permissions and ownership OK");
        if weak {
            cancel_and_retry(&m, &direct_sid).await;
        }
    }

    // 同一条无输出指令分别经过 SSH 注入和持久助手的 Bash 集成，不能泄露 PS0 标记。
    for sid in [&direct_sid, &sid1] {
        let cmd = "cd /tmp";
        m.send_keys(&human(), sid.clone(), &format!("{cmd}\r"))
            .await
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            let blocks = m.read_blocks(&human(), sid.clone(), 1).await.unwrap();
            if let Some(b) = blocks
                .last()
                .filter(|b| b.command == cmd && b.exit_code == Some(0))
            {
                assert_eq!(b.output, "");
                assert!(b.output_ansi.is_none());
                break;
            }
            assert!(Instant::now() < deadline, "missing cd block: {blocks:?}");
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
        eprintln!("[stream] cd has no output on {sid}");
    }

    // Wait for non-invasive OSC 133 shell prompt ready in sid1
    tokio::time::sleep(Duration::from_millis(800)).await;
    m.send_keys(
        &human(),
        sid1.clone(),
        "printf '\\033[32mLIVE_SGR_COLOR_OK\\033[0m\\n'\r".into(),
    )
    .await
    .unwrap();
    wait_screen_contains(&m, &sid1, "LIVE_SGR_COLOR_OK", Duration::from_secs(8)).await;
    tokio::time::sleep(Duration::from_millis(400)).await;

    let blocks = m.read_blocks(&human(), sid1.clone(), 10).await.unwrap();
    eprintln!(
        "=== [Phase C] OSC 133 Blocks ({} found) ===\n{blocks:#?}",
        blocks.len()
    );
    let sgr_blk = blocks
        .iter()
        .find(|b| b.output.contains("LIVE_SGR_COLOR_OK"))
        .expect("non-invasive OSC 133 must capture LIVE_SGR_COLOR_OK block");
    assert!(
        sgr_blk.command.contains("LIVE_SGR_COLOR_OK"),
        "non-invasive Bash PS0 OSC 133 must capture exact command (got {:?})",
        sgr_blk.command
    );
    assert!(
        !sgr_blk.output.contains("root@") && !sgr_blk.output.contains("printf"),
        "output must not contain prompt or command echo (got {:?})",
        sgr_blk.output
    );
    assert!(
        !sgr_blk.output.contains('\x1b'),
        "plain output must strip ANSI"
    );
    assert!(
        sgr_blk
            .output_ansi
            .as_deref()
            .unwrap_or("")
            .contains("\x1b[32mLIVE_SGR_COLOR_OK\x1b[0m"),
        "output_ansi must preserve SGR color: {:?}",
        sgr_blk.output_ansi
    );

    // Live in-flight running block check (C arrived, D not yet arrived)
    m.send_keys(
        &human(),
        sid1.clone(),
        "printf '\\033[36mINFLIGHT_STEP_1\\033[0m\\n'; sleep 2; printf 'INFLIGHT_DONE\\n'\r".into(),
    )
    .await
    .unwrap();
    let mut saw_live = false;
    for _ in 0..25 {
        tokio::time::sleep(Duration::from_millis(120)).await;
        let cur = m.read_blocks(&human(), sid1.clone(), 10).await.unwrap();
        if let Some(last) = cur.last() {
            if last.end.is_none()
                && last.exit_code.is_none()
                && last.output.contains("INFLIGHT_STEP_1")
            {
                saw_live = true;
                eprintln!("=== [Phase C] Captured live in-flight block ===\n{last:#?}");
                break;
            }
        }
    }
    assert!(
        saw_live,
        "must expose live in-flight running block before command completes"
    );
    wait_screen_contains(&m, &sid1, "INFLIGHT_DONE", Duration::from_secs(8)).await;

    // -----------------------------------------------------------------------
    // Phase D: DETACH 远端保活 + 毫秒级自我接管（不等 15s 租约过期）+ A0 热续流
    // -----------------------------------------------------------------------
    m.send_keys(
        &human(),
        sid1.clone(),
        "(sleep 1.2 && printf 'DETACH_SURVIVED_A0_MARKER\\n') &\r".into(),
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    m.close_session(&human(), sid1.clone())
        .await
        .expect("detach sid1 failed");
    tokio::time::sleep(Duration::from_secs(2)).await;

    let reattach_t0 = Instant::now();
    let (sid1_re, rep1_re) = m
        .open_persistent_session(
            &human(),
            &host_id,
            Some((&rep1.session_id, &rep1.session_epoch)),
            Some("live-g2-s1"),
        )
        .await
        .expect("reattach sid1 failed");
    let reattach_elapsed = reattach_t0.elapsed();
    eprintln!(
        "=== [Phase D] A0 Reattach in {:?} ===\n{rep1_re:#?}",
        reattach_elapsed
    );
    assert!(
        reattach_elapsed < Duration::from_secs(6),
        "self-takeover must not wait for 15s lease expiry (took {reattach_elapsed:?})"
    );
    assert_eq!(rep1_re.quality, PersistentResumeQuality::ExactWarm);
    wait_screen_contains(
        &m,
        &sid1_re,
        "DETACH_SURVIVED_A0_MARKER",
        Duration::from_secs(5),
    )
    .await;

    // -----------------------------------------------------------------------
    // Phase E: 真实过夜 Gap（>9 MiB 冲刷 8 MiB 回放环）+ Route B 远端权威快照恢复备用屏 TUI
    // -----------------------------------------------------------------------
    let gap_cmd = concat!(
        "sh -c 'sleep 1; ",
        "head -c 9500000 /dev/zero | tr \"\\0\" \"X\"; ",
        "printf \"\\033[?1049h\\033[2J\\033[1;1H=== LIVE_ROUTE_B_TUI_OK ===\\033[3;1HStatus: RUNNING\"; ",
        "sleep 25' &\r"
    );
    m.send_keys(&human(), sid1_re.clone(), gap_cmd.into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    m.close_session(&human(), sid1_re.clone()).await.unwrap();
    // Wait for >9 MiB flood to overflow the 8 MiB EventRing and enter alt-screen TUI
    tokio::time::sleep(Duration::from_secs(4)).await;

    let gap_t0 = Instant::now();
    let (sid1_gap, rep_gap) = m
        .open_persistent_session(
            &human(),
            &host_id,
            Some((&rep1.session_id, &rep1.session_epoch)),
            Some("live-g2-s1"),
        )
        .await
        .expect("Route B gap reattach failed");
    eprintln!(
        "=== [Phase E] Route B Gap Recovery in {:?} ===\n{rep_gap:#?}",
        gap_t0.elapsed()
    );
    assert_eq!(
        rep_gap.quality,
        PersistentResumeQuality::RemoteAuthoritativeSnapshot,
        "overflowing 8 MiB ring must trigger Route B authoritative snapshot"
    );
    let tui_snap =
        wait_screen_contains(&m, &sid1_gap, "LIVE_ROUTE_B_TUI_OK", Duration::from_secs(5)).await;
    assert!(
        tui_snap.alt_screen,
        "Route B snapshot must restore DEC 1049 alt-screen TUI state"
    );

    // Exit background TUI cleanly
    m.send_keys(&human(), sid1_gap.clone(), "\x03".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    m.send_keys(
        &human(),
        sid1_gap.clone(),
        "printf '\\033[?1049l'; pkill -f 'LIVE_ROUTE_B_TUI_OK' 2>/dev/null || true\r".into(),
    )
    .await
    .unwrap();

    // -----------------------------------------------------------------------
    // Phase F: 输出洪峰 + Ctrl-C 抢占响应延迟实测（T22）
    // -----------------------------------------------------------------------
    let rounds = env_req("TINYSSH_FLOOD_ROUNDS")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(1)
        .clamp(1, 12);
    if weak {
        eprintln!("[T22] 1 Mbps per direction, added RTT 100 ms");
        active.store(true, std::sync::atomic::Ordering::Release);
    }
    let mut slowest = 0;
    // 加测有限突发。限速链路可能积压数秒的输出，却没有冲破协议的信用上限。
    for round in 0..rounds + usize::from(weak) {
        let command = if round == rounds {
            eprintln!("[T22] bounded burst: 320 KiB before PTY newline conversion");
            format!("yes 'FLOOD_LINE_''{round}_ABCDEFGHIJKLMNOPQRSTUVWXYZ' | head -c 327680; sleep 10\r")
        } else {
            format!("yes 'FLOOD_LINE_''{round}_ABCDEFGHIJKLMNOPQRSTUVWXYZ'\r")
        };
        m.send_keys(&human(), sid2.clone(), &command).await.unwrap();
        // 引号拆开标记，避免 shell 回显被当作本轮已经开始输出。
        wait_screen_contains(
            &m,
            &sid2,
            &format!("FLOOD_LINE_{round}_"),
            Duration::from_secs(5),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        let start = Instant::now();
        m.send_keys(&human(), sid2.clone(), "\x03").await.unwrap();
        let interrupt = start.elapsed();
        // 分开拼出标记，避免终端回显和上一轮残留被当成命令已执行。
        let marker = format!("CTRL_C_STOPPED_{round}_OK");
        m.send_keys(
            &human(),
            sid2.clone(),
            &format!("printf 'CTRL_C_STOPPED_%s\\n' '{round}_OK'\r"),
        )
        .await
        .unwrap();
        let submitted = start.elapsed();
        loop {
            let snap = m.read_screen(&human(), sid2.clone()).await.unwrap();
            if snap.text.contains(&marker) {
                break;
            }
            assert!(start.elapsed() < Duration::from_secs(5), "missing {marker}");
            tokio::time::sleep(Duration::from_millis(8)).await;
        }
        let total = start.elapsed();
        eprintln!(
            "=== [Phase F] round={round} ctrl_ack_ms={} next_ack_ms={} visible_ms={} ===",
            interrupt.as_millis(),
            submitted.as_millis(),
            total.as_millis()
        );
        slowest = slowest.max(total.as_millis());
    }
    assert!(slowest < 2000, "Ctrl-C recovery took {slowest} ms");

    // -----------------------------------------------------------------------
    // 在清理前切断临时容器的所有 TCP 流。两个 PTY 都要保留原来的 shell，
    // 且必须收到断线期间的输出。分段拼接标记，防止把命令回显当结果。
    if weak {
        let sessions = [&sid1_gap, &sid2];
        // 断网与半开连接共享时间轴。只记录测试角色和状态，避免记录用户数据。
        let trace_start = Instant::now();
        let roles = [sid1_gap.clone(), sid2.clone(), direct_sid.clone()];
        let mut events = m.center.state_tx.subscribe();
        let trace = tokio::spawn(async move {
            use tokio::sync::broadcast::error::RecvError;
            loop {
                match events.recv().await {
                    Ok(event) => {
                        if let Some(i) = roles.iter().position(|id| id == &event.session_id) {
                            eprintln!(
                                "[link +{}ms] {} {:?} attempt={:?}",
                                trace_start.elapsed().as_millis(),
                                ["PTY0", "PTY1", "direct"][i],
                                event.state,
                                event.attempt,
                            );
                        }
                    }
                    Err(RecvError::Lagged(n)) => eprintln!("[link] missed {n} state events"),
                    Err(RecvError::Closed) => break,
                }
            }
        });
        let repeats = env_req("TINYSSH_CONTAINER_SFTP_CUTS")
            .map_or(1, |n| n.parse::<usize>().expect("SFTP cuts"));
        assert!((1..=20).contains(&repeats));
        let outage_ms = env_req("TINYSSH_CONTAINER_SFTP_OUTAGE_MS").map_or(2300, |n| {
            n.parse::<u64>().expect("SFTP outage milliseconds")
        });
        assert!((2300..=10000).contains(&outage_ms));
        for round in 1..=repeats {
            // Only the isolated weak-link fixture runs this block. Hold a live
            // edit revision and clipboard receipt across a real TCP disconnect.
            let file = exec_fresh_str(&m, &direct_sid, "mktemp -d").await;
            let file = file.trim();
            assert!(
                file.starts_with("/tmp/")
                    && file
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
            );
            let edit_dir = file;
            let filename = format!("{edit_dir}/original.txt");
            let file = filename.as_str();
            exec_fresh_str(&m, &direct_sid, &format!("printf baseline > {file}")).await;
            let original = m.remote_text(&sid2, file, None).await.unwrap();
            let png_path = m.upload_clipboard_png(&sid2, &TEST_PNG).await.unwrap();
            for (i, sid) in sessions.iter().enumerate() {
                // Shell-local state and PID must both survive. The first marker is
                // emitted before the cut, the numbered records entirely offline.
                let cmd = format!("saved={i}; before=${{before:-$$}}; turns=$((turns+1)); printf 'ARMED_{round}_%s\\n' \"$saved\"; sleep 2; for seq in 1 2 3 4; do printf 'TICK_{round}_%s_%s_END\\n' \"$saved\" \"$seq\"; done; printf 'OFFLINE_{round}_%s\\n' \"$saved\"\r");
                m.send_keys(&human(), (*sid).clone(), &cmd).await.unwrap();
                wait_screen_contains(
                    &m,
                    sid,
                    &format!("ARMED_{round}_{i}"),
                    Duration::from_secs(5),
                )
                .await;
            }
            // Stop the TCP link only after a separate SSH channel has observed
            // a partial SFTP staging file. Elapsed time alone is not evidence.
            active.store(false, std::sync::atomic::Ordering::Release);
            rtt.store(25, std::sync::atomic::Ordering::Release);
            let local = tempfile::NamedTempFile::new().unwrap();
            let body = "modified".repeat(65536);
            std::fs::write(local.path(), &body).unwrap();
            let watcher = format!(
                r#"for i in $(seq 1 300); do
            for f in {edit_dir}/.tinyssh-*; do
                test -s "$f" || continue
                stat -c %s "$f"; exit
            done
            sleep 0.02
        done"#
            );
            let interrupt = async {
                let progress = exec_fresh_str(&m, &direct_sid, &watcher).await;
                let bytes = progress
                    .trim()
                    .parse::<usize>()
                    .expect("staging file not observed");
                assert!((1..body.len()).contains(&bytes));
                cut.send(true).unwrap();
                eprintln!("[link +{}ms] cut", trace_start.elapsed().as_millis());
                eprintln!(
                    "[CUT] interrupted SFTP write at {bytes} of {} bytes",
                    body.len()
                );
            };
            let (outcome, ()) = tokio::join!(
                m.remote_text(&sid2, file, Some((&original.revision, &body))),
                interrupt
            );
            eprintln!(
                "[link +{}ms] staging returned",
                trace_start.elapsed().as_millis()
            );
            let error = outcome
                .err()
                .expect("interrupted staging must fail")
                .to_string();
            assert!(
                error.contains(&format!("{edit_dir}/.tinyssh-")),
                "missing staging path after network loss: {error}"
            );
            assert_eq!(std::fs::read_to_string(local.path()).unwrap(), body);
            rtt.store(0, std::sync::atomic::Ordering::Release);
            active.store(true, std::sync::atomic::Ordering::Release);
            tokio::time::sleep(Duration::from_millis(outage_ms)).await;
            for (i, sid) in sessions.iter().enumerate() {
                let screen = m.read_screen(&human(), (*sid).clone()).await.unwrap();
                assert!(
                    !screen.text.contains(&format!("OFFLINE_{round}_{i}")),
                    "output arrived before reconnection"
                );
            }
            assert!(tokio::time::timeout(
                Duration::from_millis(500),
                m.send_keys(&human(), sid2.clone(), "stale=1\r")
            )
            .await
            .expect("offline input must not wait for reconnect")
            .is_err());
            let start = Instant::now();
            cut.send(false).unwrap();
            eprintln!("[link +{}ms] restored", trace_start.elapsed().as_millis());
            for (i, sid) in sessions.iter().enumerate() {
                let replay = wait_screen_contains(
                    &m,
                    sid,
                    &format!("OFFLINE_{round}_{i}"),
                    Duration::from_secs(20),
                )
                .await;
                let mut offset = 0;
                for seq in 1..=4 {
                    let marker = format!("TICK_{round}_{i}_{seq}_END");
                    assert_eq!(replay.text.matches(&marker).count(), 1);
                    offset += replay.text[offset..]
                        .find(&marker)
                        .expect("out of order replay")
                        + marker.len();
                    assert!(!replay
                        .text
                        .contains(&format!("TICK_{round}_{}_{seq}_END", 1 - i)));
                }
                wait_persistent_connected(&m, sid, start + Duration::from_secs(20)).await;
                let cmd =
                "[ \"$before\" = \"$$\" ] && printf 'RECONNECTED_%s_%s_STALE_%s\\n' \"$saved\" \"$turns\" \"${stale:-0}\"\r";
                m.send_keys(&human(), (*sid).clone(), cmd).await.unwrap();
                wait_screen_contains(
                    &m,
                    sid,
                    &format!("RECONNECTED_{i}_{round}_STALE_0"),
                    Duration::from_secs(5),
                )
                .await;
                eprintln!(
                    "[weak reconnect] PTY {i} confirmed in {} ms",
                    start.elapsed().as_millis()
                );
            }

            confirm_direct_reconnect(&m, &direct_sid, &format!("SFTP_{round}")).await;
            assert!(m
                .remote_text(&sid2, file, Some((&original.revision, "stale edit")))
                .await
                .is_err());
            let refreshed = m.remote_text(&sid2, file, None).await.unwrap();
            assert_eq!(refreshed.text, "baseline");
            m.remote_text(&sid2, file, Some((&refreshed.revision, "fresh edit")))
                .await
                .unwrap();
            assert_eq!(
                m.remote_text(&sid2, file, None).await.unwrap().text,
                "fresh edit"
            );
            assert!(m.remove_clipboard_png(&sid2, &png_path).await.is_err());
            let directory = png_path.rsplit_once('/').unwrap().0;
            assert_eq!(
            exec_fresh_str(
                &m,
                &direct_sid,
                &format!(
                    "test -f {png_path} && echo retained; rm {file} {png_path}; rm -f {edit_dir}/.tinyssh-*; rmdir {directory} {edit_dir}"
                )
            )
            .await
            .trim(),
            "retained"
        );
            eprintln!("[CUT] stale edit and image undo rejected; fresh revision accepted");
        }
        weak_link::repeated_cuts(
            &m,
            sessions.map(String::as_str),
            &direct_sid,
            &cut,
            trace_start,
        )
        .await;

        // 单向静默故障：远端已执行命令，但客户端收不到 INPUT_RESULT。
        // 不主动断开 TCP，不手动接回，等待 SSH 保活自行检测故障。
        let start = Instant::now();
        lose_replies.store(true, std::sync::atomic::Ordering::Release);
        eprintln!(
            "[link +{}ms] drop replies",
            trace_start.elapsed().as_millis()
        );
        let unknown = tokio::time::timeout(
            Duration::from_secs(25),
            m.send_keys(
                &human(),
                sid2.clone(),
                "lost=$((lost+1)); printf 'UNCONFIRMED_%s\\n' \"$lost\"\r",
            ),
        )
        .await
        .expect("input remained blocked on silent link");
        assert!(
            matches!(unknown, Err(Error::InputUnconfirmed)),
            "a dropped acknowledgment must not report success"
        );
        eprintln!(
            "[silent link] input unconfirmed after {} ms",
            start.elapsed().as_millis()
        );
        wait_screen_contains(&m, &sid2, "UNCONFIRMED_1", Duration::from_secs(30)).await;
        for (i, sid) in sessions.iter().enumerate() {
            wait_persistent_connected(&m, sid, start + Duration::from_secs(55)).await;
            let cmd = "printf 'VERIFIED_%s_%s_END\\n' \"$saved\" \"${lost:-0}\"\r";
            m.send_keys(&human(), (*sid).clone(), cmd).await.unwrap();
            wait_screen_contains(
                &m,
                sid,
                &format!("VERIFIED_{i}_{i}_END"),
                Duration::from_secs(10),
            )
            .await;
        }
        eprintln!(
            "[silent link] both shells recovered, command executed once in {} ms",
            start.elapsed().as_millis()
        );
        confirm_direct_reconnect(&m, &direct_sid, "SILENT").await;
        trace.abort();
    }

    // Phase G: 优雅收尾清理远端测试会话 + 核对 ~/.bashrc / ~/.zshrc 零侵入
    // -----------------------------------------------------------------------
    let _ = m
        .send_keys(&human(), sid1_gap.clone(), "exit\r".into())
        .await;
    let _ = m.send_keys(&human(), sid2.clone(), "exit\r".into()).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = m.close_session(&human(), sid1_gap).await;
    let _ = m.close_session(&human(), sid2).await;

    tokio::time::timeout(Duration::from_secs(5), async {
        while !m.ssh_pool.is_empty() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("last persistent user did not release the SSH transport");
    let rc_after = exec_fresh_str(&m, &direct_sid, rc_hash_cmd).await;
    assert_eq!(
        rc_before, rc_after,
        "shell startup files MUST remain untouched!\nbefore:\n{rc_before}\nafter:\n{rc_after}"
    );
    eprintln!("=== [Phase G] Non-invasive check PASS (~/.bashrc/.zshrc/.profile unchanged) ===");

    let _ = m.close_session(&human(), direct_sid).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "需真实 Linux 服务器与环境变量（免密私钥模式：12 路复用突破 MaxSessions=10 + 真机 vim/htop 断连恢复）"]
async fn g2_live_maxsessions_multiplex_and_real_tui_vim_htop() {
    let (addr, user, key_path) = match (
        env_req("TINYSSH_LIVE_ADDRESS"),
        env_req("TINYSSH_LIVE_USER"),
        env_req("TINYSSH_LIVE_SSH_KEY"),
    ) {
        (Some(a), Some(u), Some(k)) => (a, u, k),
        _ => {
            eprintln!("skip: 需设置 TINYSSH_LIVE_ADDRESS, TINYSSH_LIVE_USER, TINYSSH_LIVE_SSH_KEY");
            return;
        }
    };

    std::env::set_var("TINYSSH_MASTER_KEY", "07".repeat(32));
    let tmp = tempfile::tempdir().unwrap();
    let mgr = SessionManager::open(&tmp.path().join("mux_test.db")).unwrap();
    let key_pem = std::fs::read_to_string(&key_path).unwrap();
    let ident = mgr
        .create_identity(
            &human(),
            IdentityReq::Import {
                label: "live-mux-key".into(),
                pem: key_pem,
                passphrase: env_req("TINYSSH_LIVE_KEY_PASSPHRASE"),
            },
        )
        .await
        .unwrap();
    let port: u16 = env_req("TINYSSH_LIVE_PORT")
        .and_then(|v| v.parse().ok())
        .unwrap_or(22);
    let host_id = mgr
        .upsert_host(
            &human(),
            HostDraft {
                id: None,
                name: "live-g2-mux".into(),
                address: addr,
                port: Some(port),
                username: user,
                auth: AuthDraft::Key {
                    identity_id: ident.id,
                },
                tags: vec![],
                charset: Charset::Utf8,
                shell_integration: Some(true),
                jump_host_id: None,
                startup_command: None,
            },
        )
        .await
        .unwrap();
    let mgr_tofu = mgr.clone();
    tokio::spawn(async move {
        let mut rx = mgr_tofu.center.hk_tx.subscribe();
        while let Ok(hk) = rx.recv().await {
            let _ = mgr_tofu.decide_host_key(&human(), &hk.id, true).await;
        }
    });

    // 1. Open 12 concurrent persistent sessions on a host with sshd MaxSessions=10
    //    (all 12 multiplex through 1 single SSH exec bridge!).
    let t0 = Instant::now();
    let mut opened = futures::future::join_all((0..12).map(|i| {
        let mgr = mgr.clone();
        let host_id = host_id.clone();
        async move {
            mgr.open_persistent_session(&human(), &host_id, None, Some(&format!("mux-{i}")))
                .await
                .unwrap_or_else(|e| {
                    panic!("failed opening multiplexed persistent session #{i}: {e:?}")
                })
        }
    }))
    .await;
    assert_eq!(
        mgr.ssh_pool.len(),
        1,
        "first-use trust must not split the pool"
    );
    eprintln!(
        "=== [Mux] Opened 12 concurrent persistent sessions over 1 bridge in {:?} (exceeding sshd MaxSessions=10) ===",
        t0.elapsed()
    );

    if env_req("TINYSSH_LIVE_ADDRESS").as_deref() == Some("127.0.0.1")
        && env_req("TINYSSH_CONTAINER_SOAK_SECONDS").is_some()
    {
        verify_parallel_reattach(&mgr, &host_id, &mut opened).await;
    }

    // 2. Real `vim` TUI detach + Route B/A0 reattach test on session #0
    let (vim_sid, vim_rep) = opened[0].clone();
    let other = opened[1].0.clone();
    let actor = human();
    let (files, exec) = tokio::join!(
        mgr.sftp_list(&actor, other.clone(), "."),
        exec_fresh_str(&mgr, &vim_sid, "printf SHARED_EXEC_OK"),
    );
    assert!(!files.unwrap().is_empty());
    assert!(exec.contains("SHARED_EXEC_OK"));
    // 只绑定测试进程所在机器的回环地址，不向主机发送流量。
    let mut changed = mgr.subscribe_forwards();
    let mut start = Vec::new();
    let preview_http = env_req("TINYSSH_CONTAINER_PREVIEW_HTTP").as_deref() == Some("1");
    for owner in [&vim_sid, &other] {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let id = mgr
            .start_forward(
                &human(),
                owner.clone(),
                ForwardSpec::Local {
                    listen_addr: "127.0.0.1".into(),
                    listen_port: port,
                    target_host: "127.0.0.1".into(),
                    target_port: if preview_http { 5173 } else { 22 },
                },
            )
            .await
            .unwrap();
        let ForwardEvent::Changed { session_id } = changed.try_recv().unwrap();
        assert_eq!(&session_id, owner);
        start.push((id, port));
    }
    // Same listener, different owner and destination. A failed bind must not
    // remove either of the already running forwards.
    let collision = mgr
        .start_forward(
            &human(),
            other.clone(),
            ForwardSpec::Local {
                listen_addr: "127.0.0.1".into(),
                listen_port: start[0].1,
                target_host: "127.0.0.1".into(),
                target_port: 443,
            },
        )
        .await;
    assert!(
        matches!(collision,Err(Error::ForwardListenFailed{reason,..}) if reason.contains(&start[0].1.to_string()))
    );
    assert!(mgr
        .stop_forward(&human(), other.clone(), start[0].0.clone())
        .await
        .is_err());
    for (idx, owner) in [&vim_sid, &other].into_iter().enumerate() {
        let forwards = mgr.list_forwards(&human(), owner.clone()).await.unwrap();
        assert_eq!(forwards.len(), 1);
        assert_eq!(forwards[0].id, start[idx].0);
        if preview_http {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            tokio::time::timeout(Duration::from_secs(5), async {
                let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", start[idx].1))
                    .await
                    .unwrap();
                stream
                    .write_all(b"GET /result.txt?q=2 HTTP/1.0\r\nHost: localhost\r\n\r\n")
                    .await
                    .unwrap();
                let mut response = String::new();
                stream.read_to_string(&mut response).await.unwrap();
                assert!(response.contains("200 OK") && response.contains("TINYSSH_PREVIEW_OK"));
                eprintln!("[preview] HTTP over forwarded loopback OK");
            })
            .await
            .unwrap();
        }
    }
    assert_eq!(mgr.ssh_pool.len(), 1);
    tokio::time::sleep(Duration::from_millis(500)).await;
    mgr.send_keys(&human(), vim_sid.clone(), "vim -u NONE -n\r".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(700)).await;
    mgr.send_keys(
        &human(),
        vim_sid.clone(),
        "iVIM_PERSISTENT_G2_SURVIVED\x1b".into(),
    )
    .await
    .unwrap();
    wait_screen_contains(
        &mgr,
        &vim_sid,
        "VIM_PERSISTENT_G2_SURVIVED",
        Duration::from_secs(5),
    )
    .await;

    // Detach while vim is open, wait 1.5s, reattach and confirm vim buffer + alt-screen survived
    mgr.close_session(&human(), vim_sid.clone()).await.unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while std::net::TcpListener::bind(("127.0.0.1", start[0].1)).is_err() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("关闭会话必须释放本会话的监听端口");
    assert!(std::net::TcpListener::bind(("127.0.0.1", start[1].1)).is_err());
    mgr.stop_forward(&human(), other.clone(), start[1].0.clone())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let vim_re_t0 = Instant::now();
    let (vim_sid_re, vim_rep_re) = mgr
        .open_persistent_session(
            &human(),
            &host_id,
            Some((&vim_rep.session_id, &vim_rep.session_epoch)),
            Some("mux-0"),
        )
        .await
        .expect("reattach vim session failed");
    let vim_snap = wait_screen_contains(
        &mgr,
        &vim_sid_re,
        "VIM_PERSISTENT_G2_SURVIVED",
        Duration::from_secs(5),
    )
    .await;
    eprintln!(
        "=== [Real vim TUI] Reattached in {:?}, quality={:?}, alt_screen={} ===",
        vim_re_t0.elapsed(),
        vim_rep_re.quality,
        vim_snap.alt_screen
    );
    assert!(
        vim_snap.alt_screen,
        "real vim must restore in alt_screen=true"
    );
    // Quit vim cleanly
    mgr.send_keys(&human(), vim_sid_re.clone(), ":q!\r".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    opened[0].0 = vim_sid_re;

    // 3. Real `htop` TUI detach + reattach test on session #1
    let (htop_sid, htop_rep) = opened[1].clone();
    mgr.send_keys(&human(), htop_sid.clone(), "htop\r".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    mgr.close_session(&human(), htop_sid.clone()).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let htop_re_t0 = Instant::now();
    let (htop_sid_re, htop_rep_re) = mgr
        .open_persistent_session(
            &human(),
            &host_id,
            Some((&htop_rep.session_id, &htop_rep.session_epoch)),
            Some("mux-1"),
        )
        .await
        .expect("reattach htop session failed");
    let htop_snap =
        wait_screen_contains(&mgr, &htop_sid_re, "Tasks:", Duration::from_secs(5)).await;
    eprintln!(
        "=== [Real htop TUI] Reattached in {:?}, quality={:?}, alt_screen={} ===",
        htop_re_t0.elapsed(),
        htop_rep_re.quality,
        htop_snap.alt_screen
    );
    assert!(
        htop_snap.alt_screen,
        "real htop must restore in alt_screen=true"
    );
    mgr.send_keys(&human(), htop_sid_re.clone(), "q".into())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    opened[1].0 = htop_sid_re;

    if let Some(value) = env_req("TINYSSH_CONTAINER_SOAK_SECONDS") {
        let seconds = value.parse::<u64>().unwrap();
        if seconds > 0 {
            assert!(matches!(seconds, 8 | 600 | 2400 | 86400 | 604800));
            assert_eq!(
                env_req("TINYSSH_LIVE_ADDRESS").as_deref(),
                Some("127.0.0.1")
            );
            let (sid, report) = &mut opened[2];
            soak(&mgr, &host_id, sid, report, Duration::from_secs(seconds)).await;
        }
    }

    // 仅在本地隔离夹具中轮换凭据，旧任务仍应存活，新请求不能走旧桥。
    if env_req("TINYSSH_LIVE_ADDRESS").as_deref() == Some("127.0.0.1")
        && env_req("TINYSSH_CONTAINER_SOAK_SECONDS").is_some()
    {
        let original = mgr
            .list_hosts(&human())
            .await
            .unwrap()
            .into_iter()
            .find(|h| h.id == host_id)
            .unwrap();
        let key = mgr.build_bridge_key(&original);
        assert!(mgr.persistent.get_live_bridge(&key).is_some());
        let unused = mgr
            .create_identity(
                &human(),
                IdentityReq::Generate {
                    label: "isolated-key".into(),
                    kind: KeyKind::Ed25519,
                },
            )
            .await
            .unwrap();
        mgr.upsert_host(
            &human(),
            HostDraft {
                id: Some(host_id.clone()),
                name: original.name,
                address: original.address,
                port: Some(port),
                username: original.username,
                auth: AuthDraft::Key {
                    identity_id: unused.id,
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
        assert!(mgr.ssh_pool.is_empty());
        assert!(mgr.persistent.get_live_bridge(&key).is_none());
        assert!(mgr.list_remote_sessions(&human(), &host_id).await.is_err());
        assert!(exec_fresh_str(&mgr, &opened[2].0, "printf STILL_ALIVE")
            .await
            .contains("STILL_ALIVE"));
        mgr.delete_host(&human(), host_id.clone()).await.unwrap();
        assert!(matches!(
            mgr.list_remote_sessions(&human(), &host_id).await,
            Err(session_api::Error::SessionNotFound)
        ));
        eprintln!("[Mux] credential rotation isolated, running tasks retained");
    }

    // 4. Cleanly exit all 12 remote shells so zero test processes linger on server
    for (sid, _) in &opened {
        let _ = mgr.send_keys(&human(), sid.clone(), "exit\r".into()).await;
    }
    tokio::time::sleep(Duration::from_millis(500)).await;
    for (sid, _) in opened {
        let _ = mgr.close_session(&human(), sid).await;
    }
}

/// Each shell holds a unique in-memory marker. Construct the output from separate
/// tokens so the PTY's echo of a command can never satisfy a screen assertion.
async fn verify_parallel_reattach(
    mgr: &SessionManager,
    host: &str,
    opened: &mut [(String, PersistentResumeReport)],
) {
    use futures::future::join_all;
    let timeout = Duration::from_secs(8);
    join_all(opened.iter().enumerate().map(|(i, (sid, _))| async move {
        mgr.send_keys(
            &human(),
            sid.clone(),
            &format!("slot={i}; printf 'BEFORE_%s_END\\n' \"$slot\"\r"),
        )
        .await
        .unwrap();
        wait_screen_contains(mgr, sid, &format!("BEFORE_{i}_END"), timeout).await;
        mgr.close_session(&human(), sid.clone()).await.unwrap();
    }))
    .await;

    let start = Instant::now();
    join_all(
        opened
            .iter_mut()
            .enumerate()
            .map(|(i, (sid, report))| async move {
                let (new_sid, resumed) = mgr
                    .open_persistent_session(
                        &human(),
                        host,
                        Some((&report.session_id, &report.session_epoch)),
                        None,
                    )
                    .await
                    .unwrap();
                assert_eq!(resumed.session_id, report.session_id);
                assert_eq!(resumed.session_epoch, report.session_epoch);
                assert_eq!(resumed.quality, PersistentResumeQuality::ExactWarm);
                assert!(mgr
                    .send_keys(&human(), sid.clone(), "false\r")
                    .await
                    .is_err());
                mgr.send_keys(
                    &human(),
                    new_sid.clone(),
                    &format!("printf 'AFTER_%s_%s_END\\n' \"$slot\" {i}\r"),
                )
                .await
                .unwrap();
                wait_screen_contains(mgr, &new_sid, &format!("AFTER_{i}_{i}_END"), timeout).await;
                *sid = new_sid;
                *report = resumed;
            }),
    )
    .await;
    assert_eq!(mgr.ssh_pool.len(), 1);
    eprintln!(
        "[Mux] 12 isolated warm reattaches including writes in {:?}",
        start.elapsed()
    );

    // Interrupt only the last PTY. All eleven other streams must still accept input.
    let last = &opened.last().unwrap().0;
    mgr.send_keys(
        &human(),
        last.clone(),
        "printf 'WAIT_%s_END\\n' \"$slot\"; sleep 30\r",
    )
    .await
    .unwrap();
    wait_screen_contains(mgr, last, "WAIT_11_END", timeout).await;
    mgr.send_keys(&human(), last.clone(), "\x03").await.unwrap();
    join_all(opened.iter().enumerate().map(|(i, (sid, _))| async move {
        mgr.send_keys(
            &human(),
            sid.clone(),
            "printf 'ALIVE_%s_END\\n' \"$slot\"\r",
        )
        .await
        .unwrap();
        let screen = wait_screen_contains(mgr, sid, &format!("ALIVE_{i}_END"), timeout).await;
        assert_eq!(screen.text.matches(&format!("ALIVE_{i}_END")).count(), 1);
        for j in 0..12 {
            if j != i {
                assert!(!screen.text.contains(&format!("ALIVE_{j}_END")));
            }
        }
    }))
    .await;
    eprintln!("[Mux] one interrupt, all 12 shells writable");
}

/// T20 只在一次性 Linux 容器中启用。保留另外 11 路，周期性验证同一 PTY 的接回。
async fn soak(
    mgr: &SessionManager,
    host: &str,
    sid: &mut String,
    report: &PersistentResumeReport,
    duration: Duration,
) {
    let start = Instant::now();
    let interval = Duration::from_secs(match duration.as_secs() {
        8 => 2,
        600 | 2400 => 15,
        _ => 60,
    });
    let mut daemon = None;
    let mut round = 0;
    let mut restores = 0;
    mgr.send_keys(&human(), sid.clone(), "T20_ID=survived\r")
        .await
        .unwrap();
    loop {
        tokio::time::timeout(Duration::from_secs(30), async {
            let mut recovery_ms = 0;
            if round % 10 == 1 {
                mgr.close_session(&human(), sid.clone()).await.unwrap();
                let t = Instant::now();
                let (next, rep) = mgr.open_persistent_session(
                    &human(), host, Some((&report.session_id, &report.session_epoch)), Some("mux-2")
                ).await.unwrap();
                recovery_ms = t.elapsed().as_millis();
                assert_eq!(rep.session_id, report.session_id);
                assert_eq!(rep.session_epoch, report.session_epoch);
                assert_eq!(rep.quality, PersistentResumeQuality::ExactWarm);
                *sid = next;
                restores += 1;
            }
            let cmd = format!("printf 'T20_%s_%s\\n' \"$T20_ID\" '{round}'\r");
            mgr.send_keys(&human(), sid.clone(), &cmd).await.unwrap();
            wait_screen_contains(mgr, sid, &format!("T20_survived_{round}"), Duration::from_secs(5)).await;
            let stats = exec_fresh_str(mgr, sid, r#"
                p=$(pgrep -u "$(id -u)" -f '[t]inyssh-sessiond daemon' | head -1)
                test -n "$p" || exit 1
                printf '%s %s %s\n' "$p" "$(awk '/^VmRSS:/ {print $2}' /proc/$p/status)" "$(ls /proc/$p/fd | wc -l)"
            "#).await;
            let values: Vec<u64> = stats.split_whitespace().map(|s| s.parse().unwrap()).collect();
            assert_eq!(values.len(), 3);
            assert!(values.iter().all(|n| *n > 0));
            assert_eq!(*daemon.get_or_insert(values[0]), values[0], "助手进程已更换");
            assert_eq!(mgr.ssh_pool.len(), 1);
            eprintln!("[T20] elapsed_s={} sample={round} rss_kib={} fds={} resumes={restores} resume_ms={recovery_ms}",
                start.elapsed().as_secs(), values[1], values[2]);
        }).await.expect("T20 采样超过 30 秒");
        if start.elapsed() >= duration {
            break;
        }
        round += 1;
        tokio::time::sleep(interval.min(duration.saturating_sub(start.elapsed()))).await;
    }
    assert!(restores > 0);
    eprintln!(
        "[T20] complete elapsed_s={} resumes={restores}",
        start.elapsed().as_secs()
    );
}
