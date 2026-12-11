//! GitHub 加星：复用本机已登录的 `gh` CLI，不必打开浏览器。
//!
//! 边界：应用内不保存任何 GitHub token，也不做需要客户端密钥的 OAuth；
//! `gh` 缺失/未登录时如实回报状态，由前端给出仓库地址与「打开 / 关闭」提醒。
//! 命令都不接收参数——仓库名是编译期常量，避免把任意 API 路径交给前端。

#[cfg(desktop)]
use std::time::Duration;

/// 仓库全名：`gh api` 路径与前端展示的仓库地址共用一个出处。
#[cfg(desktop)]
const GITHUB_REPO: &str = "chenpu17/TinySSH";
/// gh 是本地进程（状态查询读配置，加星走一次 API）：15s 足够，也避免卡住 UI。
#[cfg(desktop)]
const GH_TIMEOUT: Duration = Duration::from_secs(15);

/// gh 可用性（设置页与启动提醒共用）：
/// - ready：已安装且已登录，可一键加星；
/// - gh_missing：未安装；
/// - gh_unauthenticated：已安装但未登录；
/// - gh_unavailable：调用失败/超时（与未登录分开，不误报「去登录」）。
#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(not(desktop), allow(dead_code))] // 移动端只构造 GhMissing
pub(crate) enum GithubStatus {
    Ready,
    GhMissing,
    GhUnauthenticated,
    GhUnavailable,
}

/// 加星结果：starred/gh_missing/gh_unauthenticated/failed；failed 带一句原因
/// （gh stderr 截断，不含凭据——gh 不会把 token 打进错误文本）。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GithubStarResult {
    status: &'static str,
    message: Option<String>,
}

impl GithubStarResult {
    fn of(status: &'static str) -> Self {
        Self {
            status,
            message: None,
        }
    }

    #[cfg(desktop)]
    fn failed(message: impl Into<String>) -> Self {
        Self {
            status: "failed",
            message: Some(message.into()),
        }
    }
}

#[tauri::command]
pub(crate) async fn github_status() -> GithubStatus {
    status_impl().await
}

#[tauri::command]
pub(crate) async fn github_star() -> GithubStarResult {
    star_impl().await
}

#[cfg(desktop)]
enum GhError {
    Missing,
    Timeout,
    Io(String),
}

/// gh 的候选绝对路径：macOS/Linux 从桌面（launchd/图标）启动时 PATH 通常只有
/// `/usr/bin:/bin:/usr/sbin:/sbin`，Homebrew / 用户本地安装的 gh 只在 login shell
/// 的 path_helper 里注入——先试裸名，NotFound 再逐一试这些常见安装位置。
#[cfg(desktop)]
fn gh_candidates() -> Vec<std::path::PathBuf> {
    let mut v = Vec::new();
    #[cfg(windows)]
    {
        for env in ["ProgramFiles", "LOCALAPPDATA"] {
            if let Some(base) = std::env::var_os(env) {
                let base = std::path::PathBuf::from(base);
                v.push(base.join("GitHub CLI").join("gh.exe"));
                v.push(base.join("GitHubCLI").join("bin").join("gh.exe"));
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME") {
            let home = std::path::PathBuf::from(home);
            v.push(home.join(".local").join("bin").join("gh"));
            v.push(home.join(".linuxbrew").join("bin").join("gh"));
        }
        v.push("/opt/homebrew/bin/gh".into());
        v.push("/usr/local/bin/gh".into());
        v.push("/home/linuxbrew/.linuxbrew/bin/gh".into());
    }
    v
}

/// 跑一次 gh 程序；Windows release 是 GUI 子系统（无控制台），spawn 控制台程序
/// 不加 CREATE_NO_WINDOW 会闪黑框——启动 3s 的状态探测尤其显眼。
#[cfg(desktop)]
async fn run_gh(
    program: &std::ffi::OsStr,
    args: &[&str],
) -> std::result::Result<std::process::Output, GhError> {
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    match tokio::time::timeout(GH_TIMEOUT, cmd.output()).await {
        Ok(Ok(out)) => Ok(out),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => Err(GhError::Missing),
        Ok(Err(e)) => Err(GhError::Io(e.to_string())),
        Err(_) => Err(GhError::Timeout),
    }
}

/// 统一跑 gh：非交互、禁更新提示、stdin 置空（有人把 `gh` alias 成交互脚本时
/// 直接失败而不是等输入）；数组传参不经 shell，仓库路径不会被再解析。
#[cfg(desktop)]
async fn gh(args: &[&str]) -> std::result::Result<std::process::Output, GhError> {
    match run_gh(std::ffi::OsStr::new("gh"), args).await {
        Err(GhError::Missing) => {}
        other => return other,
    }
    for cand in gh_candidates() {
        if !cand.is_file() {
            continue;
        }
        match run_gh(cand.as_os_str(), args).await {
            // 候选路径存在但执行失败（权限/损坏）：如实是 Io，不再猜下一个
            Ok(out) => return Ok(out),
            Err(GhError::Missing) => continue,
            other => return other,
        }
    }
    Err(GhError::Missing)
}

#[cfg(desktop)]
async fn status_impl() -> GithubStatus {
    match gh(&["auth", "status"]).await {
        Ok(out) if out.status.success() => GithubStatus::Ready,
        // auth status 非零：先按 stderr 认「未登录」，其余（离线校验 token 失败/
        // 网络异常）归 unavailable——不把网络问题误报成「去登录」。
        Ok(out) => {
            let err = String::from_utf8_lossy(&out.stderr).to_ascii_lowercase();
            if out.status.code() == Some(4)
                || err.contains("not logged in")
                || err.contains("gh auth login")
                || err.contains("authentication")
            {
                GithubStatus::GhUnauthenticated
            } else {
                GithubStatus::GhUnavailable
            }
        }
        Err(GhError::Missing) => GithubStatus::GhMissing,
        Err(_) => GithubStatus::GhUnavailable,
    }
}

#[cfg(desktop)]
async fn star_impl() -> GithubStarResult {
    let path = format!("/user/starred/{GITHUB_REPO}");
    match gh(&["api", "--method", "PUT", &path]).await {
        // PUT /user/starred 幂等：已加星同样 204，重复点不会报错。
        Ok(out) if out.status.success() => GithubStarResult::of("starred"),
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr);
            let lower = stderr.to_ascii_lowercase();
            if out.status.code() == Some(4)
                || lower.contains("gh auth login")
                || lower.contains("authentication")
            {
                GithubStarResult::of("gh_unauthenticated")
            } else {
                GithubStarResult::failed(snippet(&stderr))
            }
        }
        Err(GhError::Missing) => GithubStarResult::of("gh_missing"),
        Err(GhError::Timeout) => GithubStarResult::failed("调用 gh 超时"),
        Err(GhError::Io(e)) => GithubStarResult::failed(e),
    }
}

/// 移动端没有 gh：如实回「未安装」，前端只展示仓库地址与打开入口。
#[cfg(not(desktop))]
async fn status_impl() -> GithubStatus {
    GithubStatus::GhMissing
}

#[cfg(not(desktop))]
async fn star_impl() -> GithubStarResult {
    GithubStarResult::of("gh_missing")
}

/// 错误文本截断：toast 放不下长 stderr，按字符截（不切坏 UTF-8）。
#[cfg(desktop)]
fn snippet(stderr: &str) -> String {
    let s = stderr.trim().replace(['\r', '\n'], " ");
    if s.is_empty() {
        return "gh 调用失败（无错误输出）".into();
    }
    let mut out: String = s.chars().take(160).collect();
    if s.chars().count() > 160 {
        out.push('…');
    }
    out
}
