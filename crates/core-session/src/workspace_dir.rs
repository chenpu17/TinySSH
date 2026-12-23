//! 同目录打开只在新连接的空提示符执行一次。OSC 7 始终视为不可信输入。
use crate::*;
use session_api::*;

pub(crate) fn safe_dir(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && path.len() <= 2048
        && path
            .chars()
            .all(|c| c.is_alphanumeric() || "/._- +@,()".contains(c))
        && !path.split('/').any(|s| s == "..")
}

impl SessionManager {
    // 持久终端必须同时满足本客户端新建、未重连、仍持有写权和助手确认前台空提示符。
    // 不根据回放里的 OSC 直接输入，也不向旧版助手或接回的 PTY 写入启动命令。
    async fn check_fresh_workspace(&self, to: &SessionHandle) -> Result<()> {
        if !to.channel.is_persistent() {
            return Ok(());
        }
        let invalid = || Error::InvalidInput("请使用新版助手新建可写的空闲终端".into());
        if !to.project_shell.load(AtomicOrdering::Acquire)
            || to.transfer_epoch.load(AtomicOrdering::SeqCst) != 0
            || to.channel.persistent_read_only()
        {
            return Err(invalid());
        }
        let report = to.channel.persistent_resume_report().ok_or_else(invalid)?;
        to.channel.verify_persistent_writer().await?;
        let rows = self.persistent_agents(&to.id).await?.ok_or_else(invalid)?;
        if !rows.iter().any(|(id, epoch, agent, phase)| {
            id == &report.session_id
                && epoch == &report.session_epoch
                && agent.is_none()
                && *phase == Some(remote_protocol::messages::AgentStatus::Ready)
        }) {
            return Err(invalid());
        }
        Ok(())
    }

    pub async fn enter_workspace_dir(&self, source: &str, sid: &str, path: &str) -> Result<()> {
        let from = self.get(source)?;
        let to = self.get(sid)?;
        let a = &from.host;
        let b = &to.host;
        let invalid = || Error::InvalidInput("目录、连接或输入状态已变更，未切换目录".into());
        if source == sid
            || !safe_dir(path)
            || from.kind != to.kind
            || (to.kind == "local" && cfg!(windows))
            || a.id != b.id
            || a.address != b.address
            || a.port != b.port
            || a.username != b.username
            || a.identity_id != b.identity_id
            || a.jump_host_id != b.jump_host_id
            || a.fingerprint != b.fingerprint
            || from.jump_chain != to.jump_chain
            || b.startup_command
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
            || *from.state.lock().await != SessionState::Connected
            || from.current_cwd().await.as_deref() != Some(path)
        {
            return Err(invalid());
        }
        self.check_fresh_workspace(&to).await?;
        let mut last = to.last_human_input.lock().await;
        if last.is_some()
            || to.transfer_epoch.load(AtomicOrdering::SeqCst) != 0
            || *to.state.lock().await != SessionState::Connected
        {
            return Err(invalid());
        }
        let cmd = format!("cd '{path}'\r");
        let bytes = charset::encode(b.charset, &cmd);
        if bytes != cmd.as_bytes() {
            return Err(invalid());
        }
        {
            let mut screen = to.screen.lock().await;
            if !screen.shell_integration_present() || !screen.prompt_ready() {
                return Err(invalid());
            }
            screen.register_outgoing(cmd.as_bytes(), term_core::BlockSource::Human);
        }
        *last = Some(std::time::Instant::now());
        to.channel.write(&bytes).await
    }
}
#[test]
fn workspace_path_is_data() {
    assert!(safe_dir("/srv/项目 v2 (test)"));
    for bad in [
        "~/src",
        "/../tmp",
        "//host",
        "/x\r",
        "/x\n",
        "/x'",
        "/$(id)",
        "/a;ls",
        "/a\u{202e}b",
        "/`x`",
    ] {
        assert!(!safe_dir(bad));
    }
}

/// 只接受固定动作，不从收藏、终端标题或 IPC 接收可执行文本。
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectAction {
    Shell,
    Claude,
    Codex,
    Agy,
    AgyHub,
    AgyHistory,
    AgyConversation(String),
    ClaudeResume,
    CodexResume,
    CodexStatus,
    ClaudeStatus,
    CodexResumeStatus,
    ClaudeResumeStatus,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProjectLaunch {
    pub path: String,
    pub action: ProjectAction,
    /// 本机为空。SSH 第一项为目标主机，其余为实际跳板，按由近及远排列。
    pub route: Vec<JumpIdentity>,
}

use remote_protocol::agent::status_launch;

impl ProjectLaunch {
    fn command(&self) -> Result<String> {
        if !safe_dir(&self.path) {
            return Err(Error::InvalidInput("目录格式不支持，请手动进入".into()));
        }
        let generated;
        let suffix = match &self.action {
            ProjectAction::ClaudeStatus
            | ProjectAction::ClaudeResumeStatus
            | ProjectAction::CodexStatus
            | ProjectAction::CodexResumeStatus => {
                generated = status_launch(
                    matches!(
                        self.action,
                        ProjectAction::ClaudeStatus | ProjectAction::ClaudeResumeStatus
                    ),
                    matches!(
                        self.action,
                        ProjectAction::ClaudeResumeStatus | ProjectAction::CodexResumeStatus
                    ),
                );
                generated.as_str()
            }
            ProjectAction::Shell => "",
            ProjectAction::Claude => " && command claude",
            ProjectAction::Codex => " && command codex",
            ProjectAction::Agy => " && command agy",
            ProjectAction::AgyHub => " && command agy --hub --hub-port 4400",
            ProjectAction::AgyHistory => " && command agy conversations list --sort age --limit 20",
            ProjectAction::AgyConversation(id) => {
                if !(1..=128).contains(&id.len())
                    || !id.as_bytes()[0].is_ascii_alphanumeric()
                    || !id
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
                {
                    return Err(Error::InvalidInput("无效的 agy 对话 ID".into()));
                }
                generated = format!(" && command agy --conversation {id}");
                generated.as_str()
            }
            ProjectAction::ClaudeResume => " && command claude --resume",
            ProjectAction::CodexResume => " && command codex resume",
        };
        // 显式路径只作为单引号内的数据。复用交互 Shell 的 PATH，cd 失败不能启动工具。
        // 工具可能长时间占用前台。切换成功时立即按集成协议报告实际 PWD，
        // 避免直到下一次提示符才发现已换目录。格式串固定，路径只作数据。
        let cwd = if suffix.is_empty() {
            ""
        } else {
            r#" && builtin printf '\033]7;file://localhost%s\007' "$PWD""#
        };
        Ok(format!("builtin cd -- '{}'{}{}\r", self.path, cwd, suffix))
    }

    fn matches(&self, host: &Host, jumps: &[JumpIdentity], local: bool) -> bool {
        Self::route_matches(&self.route, host, jumps, local)
    }

    pub(crate) fn route_matches(
        route_identity: &[JumpIdentity],
        host: &Host,
        jumps: &[JumpIdentity],
        local: bool,
    ) -> bool {
        if local {
            return host.id == "local" && route_identity.is_empty() && jumps.is_empty();
        }
        let Some((target, route)) = route_identity.split_first() else {
            return false;
        };
        host.id != "local"
            && target.id == host.id
            && target.address == host.address
            && target.username == host.username
            && target.port == host.port
            && target.auth_type == host.auth_type
            && target.identity_id == host.identity_id
            && target.fingerprint == host.fingerprint
            && target.jump_host_id == host.jump_host_id
            && route == jumps
            && route.len() <= 3
            && route_identity
                .iter()
                .all(|h| h.fingerprint.as_ref().is_some_and(|f| !f.is_empty()))
    }
}

impl SessionManager {
    /// 桌面端显式确认后的一次性启动，仅新建、未输入、未重连的通道可用。
    pub async fn launch_workspace_project(&self, sid: &str, project: ProjectLaunch) -> Result<()> {
        let to = self.get(sid)?;
        let cmd = project.command()?;
        let local = to.kind == "local";
        let supported = if local {
            to.channel.supports_project_shell()
        } else {
            to.host.shell_integration == Some(true)
                && to.project_shell.load(AtomicOrdering::Acquire)
        };
        if !supported {
            return Err(Error::InvalidInput(
                "请在启用 Shell 集成的 Bash 或 Zsh 中启动项目".into(),
            ));
        }
        if !project.matches(&to.host, &to.jump_chain, local)
            || to
                .host
                .startup_command
                .as_ref()
                .is_some_and(|s| !s.trim().is_empty())
        {
            return Err(Error::InvalidInput(
                "连接身份或启动配置已变化，未启动项目".into(),
            ));
        }
        self.check_fresh_workspace(&to).await?;
        let bytes = charset::encode(to.host.charset, &cmd);
        let mut last = to.last_human_input.lock().await;
        if *to.state.lock().await != SessionState::Connected {
            return Err(Error::InvalidInput("终端未连接".into()));
        }
        {
            let mut screen = to.screen.lock().await;
            if bytes != cmd.as_bytes()
                || last.is_some()
                || to.transfer_epoch.load(AtomicOrdering::SeqCst) != 0
                || !screen.shell_integration_present()
                || !screen.prompt_ready()
            {
                return Err(Error::InvalidInput(
                    "终端状态已变更，请在终端手动启动".into(),
                ));
            }
            screen.register_outgoing(cmd.as_bytes(), term_core::BlockSource::Human);
        }
        // 即使远端只接收了一部分，后续调用也不会再写一次。
        *last = Some(std::time::Instant::now());
        to.channel.write(&bytes).await
    }
}

#[test]
fn project_commands_are_closed_and_paths_are_data() {
    let project = |action, path: &str| ProjectLaunch {
        action,
        path: path.into(),
        route: vec![],
    };
    assert_eq!(
        project(ProjectAction::CodexResume, "/srv/前端 (v2)")
            .command()
            .unwrap(),
        "builtin cd -- '/srv/前端 (v2)' && builtin printf '\\033]7;file://localhost%s\\007' \"$PWD\" && command codex resume\r"
    );
    assert_eq!(
        project(ProjectAction::ClaudeResume, "/tmp")
            .command()
            .unwrap(),
        "builtin cd -- '/tmp' && builtin printf '\\033]7;file://localhost%s\\007' \"$PWD\" && command claude --resume\r"
    );
    assert_eq!(
        project(ProjectAction::Shell, "/tmp").command().unwrap(),
        "builtin cd -- '/tmp'\r"
    );
    for path in [
        "",
        "~/project",
        "//server",
        "/p'\n",
        "/a/../b",
        "/a\u{1b}",
        "/a\u{202e}",
        "/a;pwd",
        "/$(pwd)",
    ] {
        assert!(project(ProjectAction::Agy, path).command().is_err());
    }
    for (wire, expected) in [
        (serde_json::json!("agy_hub"), "agy --hub --hub-port 4400"),
        (
            serde_json::json!("agy_history"),
            "agy conversations list --sort age --limit 20",
        ),
        (
            serde_json::json!({"agy_conversation":"aa23-bb_1"}),
            "agy --conversation aa23-bb_1",
        ),
    ] {
        let action = serde_json::from_value(wire).unwrap();
        assert!(project(action, "/tmp")
            .command()
            .unwrap()
            .ends_with(&format!("command {expected}\r")));
    }
    for id in [
        "",
        "--help",
        "a b",
        "x;exit",
        "a\n",
        "a'",
        "$(id)",
        &"x".repeat(129),
    ] {
        assert!(project(ProjectAction::AgyConversation(id.into()), "/tmp")
            .command()
            .is_err());
    }
    for bad in ["agy_resume", "codex --last", "claude --continue", "custom"] {
        assert!(serde_json::from_value::<ProjectAction>(serde_json::json!(bad)).is_err());
    }
}

#[test]
fn project_rejects_changed_route_and_unverified_identity() {
    let host = Host {
        id: "target".into(),
        name: "project".into(),
        address: "example.test".into(),
        port: 22,
        username: "user".into(),
        auth_type: AuthType::Agent,
        identity_id: None,
        tags: vec![],
        fingerprint: Some("target-fingerprint".into()),
        shell_integration: Some(true),
        charset: Charset::Utf8,
        jump_host_id: Some("bastion".into()),
        startup_command: None,
    };
    let target = JumpIdentity {
        id: host.id.clone(),
        address: host.address.clone(),
        port: host.port,
        username: host.username.clone(),
        auth_type: host.auth_type,
        identity_id: None,
        fingerprint: host.fingerprint.clone(),
        jump_host_id: host.jump_host_id.clone(),
    };
    let hop = JumpIdentity {
        id: "bastion".into(),
        address: "bastion.example.test".into(),
        jump_host_id: None,
        ..target.clone()
    };
    let p = ProjectLaunch {
        action: ProjectAction::Shell,
        path: "/srv".into(),
        route: vec![target, hop.clone()],
    };
    assert!(p.matches(&host, std::slice::from_ref(&hop), false));
    assert!(!p.matches(&host, &[], false));
    assert!(!p.matches(
        &host,
        &[JumpIdentity {
            username: "other".into(),
            ..hop.clone()
        }],
        false
    ));
    assert!(!p.matches(
        &Host {
            fingerprint: None,
            ..host.clone()
        },
        std::slice::from_ref(&hop),
        false
    ));
    assert!(!p.matches(
        &Host {
            port: 2222,
            ..host.clone()
        },
        std::slice::from_ref(&hop),
        false
    ));
    assert!(!p.matches(
        &Host {
            identity_id: Some("other".into()),
            ..host.clone()
        },
        std::slice::from_ref(&hop),
        false
    ));
    assert!(!p.matches(&host, &[], true));
}

#[test]
fn status_launch_is_ephemeral_and_closed() {
    for (action, tool, last) in [
        (ProjectAction::ClaudeStatus, "claude", "'"),
        (ProjectAction::ClaudeResumeStatus, "claude", " --resume"),
        (ProjectAction::CodexStatus, "codex", "'"),
        (ProjectAction::CodexResumeStatus, "codex", " resume"),
    ] {
        let mut req = ProjectLaunch {
            action,
            path: "/srv/项目 (v2)".into(),
            route: vec![],
        };
        let line = req.command().unwrap();
        assert!(line.ends_with(&format!("{last}\r")));
        assert_eq!(line.matches("TINYSSH_HOOK_TTY=").count(), 1);
        assert_eq!(
            line.matches(&format!("TinySSH;1;{tool};")).count(),
            if tool == "codex" { 7 } else { 5 }
        );
        assert_eq!(line.contains("hooks.PreModelRequest="), tool == "codex");
        assert_eq!(line.contains("hooks.Interrupt="), tool == "codex");
        assert!(!line.contains("bypass") && !line.contains("hooks.json"));
        assert!(!line.contains('\n') && !line.contains('\x1b'));
        req.path = "/tmp/'; exit".into();
        assert!(req.command().is_err());
    }
}
