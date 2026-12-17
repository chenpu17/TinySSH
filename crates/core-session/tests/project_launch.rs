//! 在隔离 HOME 和真实本地 PTY 中验证首条输入。工具用临时脚本接收，不打开真实对话。
#![cfg(unix)]
use core_session::{ProjectAction, ProjectLaunch, SessionManager};
use session_api::{Actor, CreateSessionReq, SessionApi};
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;
use tokio::time::{sleep, timeout};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn launch_only_once_at_new_shell_prompt() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let script = root.join("codex");
    std::fs::write(
        &script,
        "#!/bin/sh\nprintf '%s\\n' \"$PWD|$*\" >> \"$HOME/calls\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let helper = root.join("claude");
    std::fs::write(
        &helper,
        r#"#!/bin/sh
[ "$TINYSSH_HOOK_TTY" = "$(tty)" ] && [ "$1" = "--settings" ] || exit 1
printf '%s' "$2" > "$HOME/hooks.json"
read -r answer
"#,
    )
    .unwrap();
    std::fs::set_permissions(helper, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var("HOME", root);
    std::env::set_var("PATH", format!("{}:/usr/bin:/bin", root.display()));
    std::env::set_var(
        "TINYSSH_MASTER_KEY",
        uuid::Uuid::new_v4().simple().to_string().repeat(2),
    );
    let path = root.join("项目 A");
    std::fs::create_dir(&path).unwrap();
    let calls = root.join("calls");
    let m = SessionManager::open(&root.join("t.db")).unwrap();
    for shell in ["/bin/bash", "/bin/zsh"] {
        if !std::path::Path::new(shell).exists() {
            continue;
        }
        std::env::set_var("SHELL", shell);
        let session = || {
            m.create_session(
                &Actor::Human,
                CreateSessionReq {
                    host_id: "local".into(),
                },
            )
        };
        let launch = |dir: &std::path::Path| ProjectLaunch {
            action: ProjectAction::CodexResume,
            route: vec![],
            path: dir.display().to_string(),
        };
        let sid = session().await.unwrap();
        m.launch_workspace_project(&sid, launch(&path))
            .await
            .unwrap();
        assert!(m
            .launch_workspace_project(&sid, launch(&path))
            .await
            .is_err());
        timeout(Duration::from_secs(5), async {
            while std::fs::read_to_string(&calls)
                .unwrap_or_default()
                .is_empty()
            {
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&calls).unwrap(),
            format!("{}|resume\n", path.display())
        );
        m.close_session(&Actor::Human, sid).await.unwrap();
        std::fs::remove_file(&calls).unwrap();

        // 真实交互 Shell 必须把设置作为一个参数传递，TTY 只属于该标签。
        let sid = session().await.unwrap();
        let mut with_alerts = launch(&path);
        with_alerts.action = ProjectAction::ClaudeStatus;
        m.launch_workspace_project(&sid, with_alerts).await.unwrap();
        let cfg = root.join("hooks.json");
        timeout(Duration::from_secs(5), async {
            while !cfg.exists() || std::fs::metadata(&cfg).unwrap().len() == 0 {
                sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        let settings: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&cfg).unwrap()).unwrap();
        assert!(settings["hooks"]["PreToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap()
            .contains("TinySSH;1;claude;waiting"));
        let blocks = m.read_blocks(&Actor::Human, sid.clone(), 1).await.unwrap();
        assert!(blocks
            .last()
            .unwrap()
            .command
            .contains(r#"TINYSSH_HOOK_TTY="$(command tty)" command claude --settings "#));
        m.close_session(&Actor::Human, sid).await.unwrap();
        std::fs::remove_file(&cfg).unwrap();
        let sid = session().await.unwrap();
        m.send_keys(&Actor::Human, sid.clone(), "x").await.unwrap();
        assert!(m
            .launch_workspace_project(&sid, launch(&path))
            .await
            .is_err());
        m.close_session(&Actor::Human, sid).await.unwrap();
        let sid = session().await.unwrap();
        m.launch_workspace_project(&sid, launch(&root.join("missing")))
            .await
            .unwrap();
        sleep(Duration::from_millis(250)).await;
        assert!(!calls.exists());
        m.close_session(&Actor::Human, sid).await.unwrap();
    }
}
