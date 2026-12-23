// 仅由固定枚举生成，不接受前端传来的 Hook、命令或配置文件。
// CLI 的 Hook 进程可能没有控制终端。启动时只向子进程传递本次 PTY，
// Hook 不读提示词、不向 stdout 返回审批决定、写入失败不阻塞工具。
pub fn status_launch(claude: bool, resume: bool) -> String {
    // macOS 自带 Bash 3.2 没有 PS0，必须为本次明确启动单独补发命令起点。
    let legacy =
        r#" && case "${BASH_VERSION-}" in 3.*|4.[0-3].*) builtin printf '\033]133;C\007';; esac"#;
    format!("{legacy} && {}", tool_command(claude, resume, true))
}

fn tool_command(claude: bool, resume: bool, model_events: bool) -> String {
    let tool = if claude { "claude" } else { "codex" };
    let mut suffix = format!(r#"TINYSSH_HOOK_TTY="$(command tty)" command {tool}"#);
    let mut settings = serde_json::Map::new();
    let ask = if claude {
        "^AskUserQuestion$"
    } else {
        "^request_user_input$"
    };
    for (event, matcher, phase) in [
        ("UserPromptSubmit", "", "working"),
        ("PreToolUse", ask, "waiting"),
        ("PermissionRequest", "", "waiting"),
        ("PostToolUse", "", "working"),
        ("Stop", "", "done"),
    ]
    .into_iter()
    .chain(
        (!claude && model_events)
            .then_some([
                // 其他 Agent 的消息可触发新推理，不一定经过 UserPromptSubmit。
                ("PreModelRequest", "", "working"),
                ("Interrupt", "", "done"),
            ])
            .into_iter()
            .flatten(),
    ) {
        let cmd = format!(
            r#"[ -c "$TINYSSH_HOOK_TTY" ] && printf "\033]777;TinySSH;1;{tool};{phase}\007" >"$TINYSSH_HOOK_TTY" || :"#
        );
        if claude {
            let mut group = serde_json::json!({"hooks":[{"type":"command","command":cmd}]});
            if !matcher.is_empty() {
                group["matcher"] = matcher.into();
            }
            settings.insert(event.to_owned(), serde_json::json!([group]));
        } else {
            let filter = if matcher.is_empty() {
                String::new()
            } else {
                format!("matcher=\"{matcher}\",")
            };
            let command = serde_json::Value::String(cmd);
            suffix.push_str(&format!(
                r#" -c 'hooks.{event}=[{{{filter}hooks=[{{type="command",command={command}}}]}}]'"#
            ));
        }
    }
    if claude {
        let mut config = serde_json::json!({"hooks":settings});
        // Desktop builds can unify serde_json/preserve_order via Tauri. The
        // daemon validates the exact same bytes in its standalone build.
        config.sort_all_objects();
        suffix.push_str(&format!(" --settings '{config}'"));
    }
    if resume {
        suffix.push_str(if claude { " --resume" } else { " resume" });
    }
    suffix
}

/// 未协商新模板时保留 v1 启动命令的精确字节，避免旧助手拒绝。
pub fn persistent_command(claude: bool) -> String {
    format!("{}\r", tool_command(claude, false, false))
}

pub fn codex_model_command() -> String {
    format!("{}\r", tool_command(false, false, true))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn codex_background_turns_use_negotiated_hooks() {
        let old = persistent_command(false);
        let new = codex_model_command();
        assert_eq!(old.matches(" -c 'hooks.").count(), 5);
        assert!(!old.contains("PreModelRequest"));
        assert!(new.starts_with(old.trim_end()));
        assert!(new.contains("hooks.PreModelRequest="));
        assert!(new.contains("hooks.Interrupt="));
        assert!(new.ends_with('\r'));
        assert!(status_launch(false, true).contains("hooks.PreModelRequest="));
        assert!(status_launch(false, true).ends_with(" resume"));
        assert!(!status_launch(true, false).contains("PreModelRequest"));
        assert_eq!(
            persistent_command(true),
            format!("{}\r", tool_command(true, false, true))
        );
    }
}
