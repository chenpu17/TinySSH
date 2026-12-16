//! 桌面项目 Git 操作。复用当前连接的独立通道，不读取 PTY、不接收命令文本。
use crate::handle::sh_single_quote;
use crate::workspace_dir::{safe_dir, ProjectLaunch};
use crate::*;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

const CAP: usize = 192 * 1024;
const ROWS: usize = 500;
pub(crate) const READERS: usize = 2;

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct GitRequest {
    pub path: String,
    pub route: Vec<JumpIdentity>,
    pub action: GitAction,
}

#[derive(Deserialize, Debug)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum GitAction {
    Status {},
    Diff {
        file: String,
        staged: bool,
    },
    Trees {},
    Create {
        branch: String,
        target: String,
        base: String,
    },
}

#[derive(Serialize, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum GitResponse {
    Status {
        files: Vec<GitFile>,
        limited: bool,
        skipped: usize,
    },
    Diff {
        text: String,
        summary: Option<&'static str>,
    },
    Trees {
        trees: Vec<GitTree>,
        head: Option<String>,
    },
    Created,
}

#[derive(Serialize, Debug)]
pub struct GitFile {
    pub path: String,
    pub index: char,
    pub working: char,
    pub preview: bool,
}

#[derive(Default, Serialize, Debug)]
pub struct GitTree {
    pub path: String,
    pub head: String,
    pub branch: String,
    pub locked: bool,
    pub prunable: bool,
}

fn invalid() -> Error {
    Error::InvalidInput("项目目录、文件或 Git 参数不支持".into())
}

fn readable(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 2048
        && !s.chars().any(|c| {
            c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn relative(path: &str) -> bool {
    readable(path)
        && !path.starts_with('/')
        && !path
            .split('/')
            .any(|p| p.is_empty() || matches!(p, "." | ".." | ".git"))
        && path
            .chars()
            .all(|c| c.is_alphanumeric() || "/._- +@,()".contains(c))
}

fn valid_hash(s: &str) -> bool {
    matches!(s.len(), 40 | 64)
        && s.bytes().all(|b| b.is_ascii_hexdigit())
        && !s.bytes().all(|b| b == b'0')
}

fn branch_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && !s.starts_with('-')
        && s != "HEAD"
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./".contains(&b))
        && s.split('/').all(|p| {
            !p.is_empty() && !p.starts_with('.') && !p.ends_with('.') && !p.ends_with(".lock")
        })
}

// 隔离外部配置，禁止启动 hooks、fsmonitor、外部 diff、子模块和懒加载。
// 仓库自身声明的 clean/smudge/process 过滤器也可能执行程序，遇到时交回终端。
const PREPARE: &str = r#"
cd "$1" || exit 81
[ -d .git ] || [ -f .git ] || exit 81
command -v git >/dev/null 2>&1 || exit 82
g() {
  git --no-pager --literal-pathspecs -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.untrackedCache=false -c submodule.recurse=false -c protocol.allow=never -c color.ui=false -c core.quotePath=false "$@"
}
g config --get-regexp '^filter\..*\.(clean|smudge|process)$' >/dev/null 2>&1
[ "$?" = 1 ] || exit 83
[ "$(g rev-parse --is-inside-work-tree)" = true ] || exit 81
[ -z "$(g rev-parse --show-prefix)" ] || exit 81
"#;

impl GitRequest {
    fn command(&self) -> Result<String> {
        if !safe_dir(&self.path) || self.path == "/" {
            return Err(invalid());
        }
        let mut params = vec![self.path.as_str()];
        let script = match &self.action {
            GitAction::Status {} => "g status --porcelain=v1 -z --no-renames --ignore-submodules=all --untracked-files=normal",
            GitAction::Diff { file, staged } => {
                if !relative(file) { return Err(invalid()); }
                params.push(file);
                if *staged {
                    r#"g diff --cached --no-color --no-ext-diff --no-textconv --ignore-submodules=all --no-renames -- "$2""#
                } else {
                    r#"g diff --no-color --no-ext-diff --no-textconv --ignore-submodules=all --no-renames -- "$2""#
                }
            }
            GitAction::Trees {} => r#"
printf '%s\0' "$(g rev-parse --verify HEAD 2>/dev/null)"
g worktree list --porcelain -z"#,
            GitAction::Create { branch, target, base } => {
                let root = Path::new(&self.path);
                let sibling = Path::new(target);
                let name = sibling.file_name().and_then(|s| s.to_str()).ok_or_else(invalid)?;
                if !valid_hash(base) || !branch_ok(branch) || !safe_dir(target) ||
                    root.parent() != sibling.parent() || sibling == root ||
                    name.starts_with('.') || name.trim().is_empty() ||
                    target.ends_with('/') || target.split('/').any(|s|s==".") {
                    return Err(invalid());
                }
                params.extend([branch.as_str(),target.as_str(),base.as_str()]);
                r#"
[ ! -e "$3" ] && [ ! -L "$3" ] || exit 84
[ "$(g rev-parse --verify HEAD)" = "$4" ] || exit 85
g check-ref-format --branch "$2" >/dev/null || exit 86
g show-ref --verify --quiet "refs/heads/$2"
[ "$?" = 1 ] || exit 86
g worktree add --no-track -b "$2" -- "$3" "$4""#
            }
        };
        let args = params
            .into_iter()
            .map(sh_single_quote)
            .collect::<Vec<_>>()
            .join(" ");
        let program = sh_single_quote(&format!("{PREPARE}\n{script}"));
        Ok(format!("/usr/bin/env -i PATH=/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin LC_ALL=C GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_ALLOW_PROTOCOL='' GIT_NO_LAZY_FETCH=1 GIT_OPTIONAL_LOCKS=0 /bin/sh -c {program} tinyssh {args}"))
    }
}

fn status(bytes: &[u8], truncated: bool) -> Result<GitResponse> {
    let mut files = Vec::new();
    let mut skipped = 0;
    let mut limited = truncated;
    for record in bytes.split_inclusive(|b| *b == 0) {
        let Some(row) = record.strip_suffix(&[0]) else {
            if truncated {
                break;
            }
            return Err(invalid());
        };
        if files.len() >= ROWS {
            limited = true;
            break;
        }
        if row.len() < 4 || row[2] != b' ' || !row[..2].iter().all(|b| b" MADTUC?!".contains(b)) {
            return Err(invalid());
        }
        let Ok(path) = std::str::from_utf8(&row[3..]) else {
            skipped += 1;
            continue;
        };
        if !readable(path) {
            skipped += 1;
            continue;
        }
        files.push(GitFile {
            path: path.to_owned(),
            index: row[0] as char,
            working: row[1] as char,
            preview: relative(path) && !row[..2].contains(&b'?'),
        });
    }
    Ok(GitResponse::Status {
        files,
        limited,
        skipped,
    })
}

fn trees(bytes: &[u8]) -> Result<GitResponse> {
    let output = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    let (base, listing) = output.split_once('\0').ok_or_else(invalid)?;
    if !base.is_empty() && !valid_hash(base) {
        return Err(invalid());
    }
    let mut trees = Vec::new();
    for row in listing.split("\0\0").filter(|s| !s.is_empty()) {
        let mut tree = GitTree::default();
        for field in row.split('\0') {
            if let Some(path) = field.strip_prefix("worktree ") {
                if !readable(path) {
                    return Err(invalid());
                }
                tree.path = path.into();
            } else if let Some(id) = field.strip_prefix("HEAD ") {
                if valid_hash(id) {
                    tree.head = id.into();
                }
            } else if let Some(branch) = field.strip_prefix("branch refs/heads/") {
                if readable(branch) {
                    tree.branch = branch.into();
                }
            } else if field.starts_with("locked") {
                tree.locked = true;
            } else if field.starts_with("prunable") {
                tree.prunable = true;
            }
        }
        if tree.path.is_empty() || trees.len() >= ROWS {
            return Err(invalid());
        }
        trees.push(tree);
    }
    Ok(GitResponse::Trees {
        trees,
        head: (!base.is_empty()).then(|| base.into()),
    })
}

fn patch(bytes: Vec<u8>, truncated: bool) -> GitResponse {
    let summary = if truncated || bytes.split(|c| *c == b'\n').take(3001).count() > 3000 {
        Some("large")
    } else if bytes.contains(&0)
        || bytes
            .split(|c| *c == b'\n')
            .any(|line| line.starts_with(b"Binary files "))
    {
        Some("binary")
    } else if bytes.is_empty() {
        Some("empty")
    } else if std::str::from_utf8(&bytes).is_err() {
        Some("encoding")
    } else {
        None
    };
    let text = if summary.is_none() {
        String::from_utf8_lossy(&bytes)
            .chars()
            .map(|c| {
                if (!matches!(c, '\t' | '\n') && c.is_control())
                    || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                {
                    '�'
                } else {
                    c
                }
            })
            .collect()
    } else {
        String::new()
    };
    GitResponse::Diff { text, summary }
}

impl SessionManager {
    pub async fn project_git(&self, sid: &str, request: GitRequest) -> Result<GitResponse> {
        let handle = self.get(sid)?;
        let local = handle.kind == "local";
        let create = matches!(&request.action, GitAction::Create { .. });
        // 不排队重放旧请求。快速切换期间，先到的读请求可与最后一次选择并行。
        let _slot = handle
            .git_gate
            .try_acquire_many(if create { READERS as u32 } else { 1 })
            .map_err(|_| Error::InvalidInput("正在读取 Git 信息，请稍后再试".into()))?;
        let supported = if local {
            handle.channel.supports_project_shell()
        } else {
            handle.project_shell.load(AtomicOrdering::Acquire) || handle.channel.is_persistent()
        };
        if !supported {
            return Err(Error::InvalidInput(
                "请在已启用集成的 Bash 或 Zsh 项目终端使用 Git".into(),
            ));
        }
        if !ProjectLaunch::route_matches(&request.route, &handle.host, &handle.jump_chain, local)
            || *handle.state.lock().await != SessionState::Connected
            || (create && handle.channel.persistent_read_only())
        {
            return Err(Error::InvalidInput(
                "连接身份或写入权限已变化，请重新选择".into(),
            ));
        }
        let cmd = request.command()?;
        let epoch = handle.transfer_epoch.load(AtomicOrdering::SeqCst);
        let timeout = Duration::from_secs(if create { 45 } else { 12 });
        let opts = ExecOpts {
            mode: ExecMode::Fresh,
            timeout: Some(timeout),
            output_cap: Some(CAP),
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        let run = handle
            .channel
            .exec_fresh(&cmd, &opts, Instant::now() + timeout, &cancel);
        let unknown = || {
            Error::Io(if create {
                "无法确认创建结果，请刷新工作树后核对目录和分支".into()
            } else {
                "Git 查询未完成，请检查连接和目录".into()
            })
        };
        let outcome = tokio::time::timeout(timeout + Duration::from_secs(1), run)
            .await
            .map_err(|_| unknown())?
            .map_err(|_| unknown())?;
        if !outcome.completed
            || outcome.exit_code.is_none()
            || epoch != handle.transfer_epoch.load(AtomicOrdering::SeqCst)
            || *handle.state.lock().await != SessionState::Connected
        {
            return Err(unknown());
        }
        match outcome.exit_code {
            Some(0) => (),
            code => {
                return Err(Error::InvalidInput(
                    match code {
                        Some(81) => "请选择 Git 工作树的根目录",
                        Some(82) => "此环境未找到 Git",
                        Some(83) => "仓库使用文件过滤器或配置无法核实，请在终端操作",
                        Some(84) => "目标目录已存在，未创建工作树",
                        Some(85) => "当前提交已变化，请刷新后重新确认",
                        Some(86) => "新分支名称不可用",
                        _ if create => "工作树创建失败，请检查目录和分支",
                        _ => "Git 查询失败，请核对目录、权限及 Git 版本",
                    }
                    .into(),
                ))
            }
        }
        match request.action {
            GitAction::Status {} => status(&outcome.stdout, outcome.truncated),
            GitAction::Diff { .. } => Ok(patch(outcome.stdout, outcome.truncated)),
            GitAction::Trees {} if outcome.truncated => {
                Err(Error::InvalidInput("工作树列表过长，请在终端查看".into()))
            }
            GitAction::Trees {} => trees(&outcome.stdout),
            GitAction::Create { .. } => Ok(GitResponse::Created),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn status_has_separate_index_and_working_rows() {
        let GitResponse::Status {
            files,
            limited,
            skipped,
        } = status(
            b"MM src/a.ts\0?? temp dir/\0 D bad\x1bname\0A  a b\0 M partial",
            true,
        )
        .unwrap()
        else {
            panic!()
        };
        assert!(limited);
        assert_eq!(skipped, 1);
        assert_eq!(files.len(), 3);
        assert_eq!((files[0].index, files[0].working), ('M', 'M'));
        assert!(!files[1].preview);
        assert_eq!(files[2].path, "a b");
        assert!(status(b"unframed input", false).is_err());
        assert!(status(b" M truncated", false).is_err());
    }
    #[test]
    fn worktree_target_must_be_a_new_sibling() {
        for target in [
            "/srv/project",
            "/srv/.hidden",
            "/srv/  ",
            "/srv/project/subdir",
            "/other/topic",
            "/srv/../topic",
            "/srv/topic/",
            "/srv/./topic",
        ] {
            let request = GitRequest {
                path: "/srv/project".into(),
                route: vec![],
                action: GitAction::Create {
                    branch: "feature/readme".into(),
                    target: target.into(),
                    base: "1".repeat(40),
                },
            };
            assert!(request.command().is_err(), "{target}");
        }
    }

    #[test]
    fn bounded_patch_and_explicit_actions_only() {
        let GitResponse::Diff { summary, text } = patch(b"secret".to_vec(), true) else {
            panic!()
        };
        assert_eq!(summary, Some("large"));
        assert!(text.is_empty());
        let GitResponse::Diff { summary, text } =
            patch(b"Binary files a/x and b/x differ\n".to_vec(), false)
        else {
            panic!()
        };
        assert_eq!(summary, Some("binary"));
        assert!(text.is_empty());
        for name in [
            "../bad", "/root", "-b", "a.lock", "foo//bar", "a;id", "a b", "HEAD", "a@{b",
        ] {
            assert!(!branch_ok(name));
        }
        for file in [
            ".git/info",
            "/tmp",
            "../x",
            "a/-/../b",
            "x'",
            "*.c",
            "a\nb",
            "a\u{202e}c",
            ":(top)",
        ] {
            assert!(!relative(file));
        }
        assert!(serde_json::from_str::<GitAction>(r#"{"kind":"status","cmd":"ls"}"#).is_err());
        assert!(serde_json::from_str::<GitAction>(r#"{"kind":"delete"}"#).is_err());
        assert!(relative("项目 src/main.ts"));
    }
}
