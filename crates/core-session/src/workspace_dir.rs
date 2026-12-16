//! 同目录打开只在新连接的空提示符执行一次。OSC 7 始终视为不可信输入。
use crate::*;
use session_api::*;

fn safe_dir(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && path.len() <= 2048
        && path
            .chars()
            .all(|c| c.is_alphanumeric() || "/._- +@,()".contains(c))
        && !path.split('/').any(|s| s == "..")
}

impl SessionManager {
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
            || to.channel.is_persistent()
            || a.id != b.id
            || a.address != b.address
            || a.port != b.port
            || a.username != b.username
            || a.identity_id != b.identity_id
            || a.jump_host_id != b.jump_host_id
            || a.fingerprint != b.fingerprint
            || b.startup_command
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
            || *from.state.lock().await != SessionState::Connected
            || from.current_cwd().await.as_deref() != Some(path)
        {
            return Err(invalid());
        }
        let mut last = to.last_human_input.lock().await;
        if last.is_some() || *to.state.lock().await != SessionState::Connected {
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
