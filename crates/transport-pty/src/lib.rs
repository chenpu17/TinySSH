//! 本地 PTY 通路（portable-pty）：
//! - 持久交互 shell：用户 shell + OSC 133 shell 集成注入（bash rcfile / zsh ZDOTDIR）；
//! - Fresh 执行：隐藏子进程 `$SHELL -c`（真实退出码，不注入交互 PTY）；
//! - 上传/下载：本地拷贝。

use async_trait::async_trait;
use portable_pty::{
    Child, ChildKiller, CommandBuilder, MasterPty, NativePtySystem, PtySize, PtySystem,
};
use session_api::transport::tokio_util_sync::CancellationToken;
use session_api::transport::{ChannelHandle, FreshOutcome, TransportSignal};
use session_api::{Error, ExecOpts, Result};
// 探测面返回类型随 detect_local_shells 就近可用（tauri 命令签名直书 transport_pty::LocalShellInfo）
pub use session_api::LocalShellInfo;
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{broadcast, Mutex};

// 只在 ConPTY 首个握手窗口内识别 DSR，跨任意 read 分片保留状态。
struct ConptyStartup {
    started: Option<std::time::Instant>,
    matched: usize,
}

impl ConptyStartup {
    fn new(windows: bool) -> Self {
        Self {
            started: windows.then(std::time::Instant::now),
            matched: 0,
        }
    }

    fn requested(&mut self, chunk: &[u8]) -> bool {
        const DSR: &[u8] = b"\x1b[6n";
        let Some(started) = self.started else {
            return false;
        };
        if started.elapsed() > std::time::Duration::from_secs(10) {
            self.started = None;
            return false;
        }
        for byte in chunk {
            self.matched = if *byte == DSR[self.matched] {
                self.matched + 1
            } else {
                usize::from(*byte == DSR[0])
            };
            if self.matched == DSR.len() {
                self.started = None;
                return true;
            }
        }
        false
    }
}

#[test]
fn conpty_dsr_only_during_windows_startup() {
    let mut unix = ConptyStartup::new(false);
    let mut windows = ConptyStartup::new(true);
    for byte in b"noise\x1b[\x1b[6" {
        assert!(!unix.requested(&[*byte]));
        assert!(!windows.requested(&[*byte]));
    }
    assert!(!unix.requested(b"n"));
    assert!(windows.requested(b"n"));
    assert!(!windows.requested(b"\x1b[6n"));
    assert!(!unix.requested(b"\x1b[6n"));
}

/// 共享写端：读循环（DSR 兜底应答）与 write_bytes（用户键入）同用一个 writer。
/// std Mutex——两处都是短暂持锁、无 await 跨越。
type PtyWriter = Arc<std::sync::Mutex<Box<dyn std::io::Write + Send>>>;

/// Windows 进程树收尾（手写 FFI，沿 core-session local_metrics 零新依赖先例）。
///
/// portable-pty 的 `kill()` 只对 CreateProcess 直接创建的进程调 `TerminateProcess`。
/// Windows 选 Git Bash 时那只是 `Git\bin\bash.exe` 启动器：真正交互的
/// `Git\usr\bin\bash.exe` 与提示符里按仓库状态起的 git 都是它的后代，不在
/// `kill()` 的射程内。两道保险：
/// 1. 会话关闭/重连/Drop：杀外层后按父链多轮快照，把整棵后代树 TerminateProcess
///    （含父进程在 CreateProcess 中途被杀、以 suspended 状态留下的子进程）；
/// 2. 壳进程统一登记进一个 KILL_ON_JOB_CLOSE 的 Job：app 被强杀/崩溃时进程句柄
///    由 OS 关闭，Job 内所有 shell/git 连带退出，不留 20 天不死的悬挂进程。
#[cfg(windows)]
mod win_tree {
    #![allow(non_snake_case, non_upper_case_globals)]
    use std::ffi::c_void;
    use std::sync::OnceLock;

    type Handle = *mut c_void;
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
    const JobObjectExtendedLimitInformation: i32 = 9;

    #[repr(C)]
    struct ProcessEntry32W {
        dwSize: u32,
        cntUsage: u32,
        th32ProcessID: u32,
        th32DefaultHeapID: usize,
        th32ModuleID: u32,
        cntThreads: u32,
        th32ParentProcessID: u32,
        pcPriClassBase: i32,
        dwFlags: u32,
        szExeFile: [u16; 260],
    }

    #[repr(C)]
    struct JobBasicLimitInformation {
        PerProcessUserTimeLimit: i64,
        PerJobUserTimeLimit: i64,
        LimitFlags: u32,
        MinimumWorkingSetSize: usize,
        MaximumWorkingSetSize: usize,
        ActiveProcessLimit: u32,
        Affinity: usize,
        PriorityClass: u32,
        SchedulingClass: u32,
    }

    #[repr(C)]
    struct IoCounters {
        ReadOperationCount: u64,
        WriteOperationCount: u64,
        OtherOperationCount: u64,
        ReadTransferCount: u64,
        WriteTransferCount: u64,
        OtherTransferCount: u64,
    }

    #[repr(C)]
    struct JobExtendedLimitInformation {
        BasicLimitInformation: JobBasicLimitInformation,
        IoInfo: IoCounters,
        ProcessMemoryLimit: usize,
        JobMemoryLimit: usize,
        PeakProcessMemoryUsed: usize,
        PeakJobMemoryUsed: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(flags: u32, process_id: u32) -> Handle;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(access: u32, inherit: i32, process_id: u32) -> Handle;
        fn TerminateProcess(process: Handle, exit_code: u32) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn CreateJobObjectW(attributes: *const c_void, name: *const u16) -> Handle;
        fn SetInformationJobObject(job: Handle, class: i32, info: *const c_void, len: u32) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    }

    fn invalid(handle: Handle) -> bool {
        handle.is_null() || handle as isize == -1
    }

    /// 壳进程专用 Job（懒建、进程生命周期常驻）。只登记 PTY 子进程，不登记 app
    /// 自身——自动更新会 spawn 新 exe 后退出，若 app 也在 Job 里，新实例会被
    /// KILL_ON_JOB_CLOSE 连带杀掉。Handle 存 usize 以满足 OnceLock 的 Send+Sync。
    static SHELL_JOB: OnceLock<usize> = OnceLock::new();

    fn shell_job() -> Option<Handle> {
        let raw = *SHELL_JOB.get_or_init(|| unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if invalid(job) {
                return 0;
            }
            let mut info: JobExtendedLimitInformation = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JobExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return 0;
            }
            job as usize
        });
        if raw == 0 {
            None
        } else {
            Some(raw as Handle)
        }
    }

    fn assign(job: Handle, pid: u32) {
        unsafe {
            let h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if !invalid(h) {
                AssignProcessToJobObject(job, h);
                CloseHandle(h);
            }
        }
    }

    /// 把刚 spawn 的 shell 及其已存在的后代登记进 Job。登记后新建的后代由
    /// Windows 自动继承；已存在的内层 bash/git 由两轮快照补登记（第一轮登记
    /// 后，内层新起的 git 在第二轮可见；再之后创建的由已登记父进程继承）。
    /// 失败（旧系统嵌套 Job 限制等）静默降级——正常关闭仍走 kill_descendants。
    pub fn register_shell(pid: u32) {
        let Some(job) = shell_job() else { return };
        assign(job, pid);
        for _ in 0..2 {
            for child in snapshot_descendants(pid) {
                assign(job, child);
            }
        }
    }

    /// 杀掉 `root` 的全部后代（不含 root 自己；root 由 portable-pty 的 child.kill
    /// 收口）。**先杀 root 再扫后代**：root 死了就不会再创建新进程；分多轮快照
    /// 是因为 Windows 上父进程在 `CreateProcess` 中途被杀时，新子进程可能以
    /// suspended 状态留下（实测 ThreadWaitReason=Suspended、CPU 0 永不退出，
    /// 正是历史里那批悬挂 git 的形状）——下一轮仍能按 ParentProcessId 找到它。
    pub fn kill_descendants(root: u32) {
        for _ in 0..4 {
            let victims = snapshot_descendants(root);
            if victims.is_empty() {
                break;
            }
            unsafe {
                for pid in victims {
                    let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
                    if !invalid(h) {
                        TerminateProcess(h, 1);
                        CloseHandle(h);
                    }
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    }

    fn snapshot_descendants(root: u32) -> Vec<u32> {
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if invalid(snap) {
                return Vec::new();
            }
            let mut entry: ProcessEntry32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<ProcessEntry32W>() as u32;
            let mut pairs: Vec<(u32, u32)> = Vec::new();
            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);

            // 父链 BFS；去重防环（快照是一致视图，正常无环）
            let mut stack = vec![root];
            let mut victims: Vec<u32> = Vec::new();
            while let Some(parent) = stack.pop() {
                for (pid, ppid) in &pairs {
                    if *ppid == parent && *pid != root && !victims.contains(pid) {
                        victims.push(*pid);
                        stack.push(*pid);
                    }
                }
            }
            victims
        }
    }
}

pub struct LocalPtyChannel {
    writer: Mutex<Option<PtyWriter>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
    /// 直接子进程的独立杀手（portable-pty 句柄克隆）：Drop 里拿不到 async 锁时
    /// 仍能终止外层 shell。内层 `usr\bin\bash.exe` 与提示符 git 子进程由
    /// win_tree 的后代树扫描 + 壳进程 Job 收口（见模块注释）。
    killer: std::sync::Mutex<Option<Box<dyn ChildKiller + Send + Sync>>>,
    output_tx: broadcast::Sender<Vec<u8>>,
    /// 保活订阅者：broadcast 零接收者时 send 即 Err，读循环会误判「无人听」而
    /// 永久退出（core 订阅晚于 spawn 的窗口内首包即触发——表现为本地终端无
    /// 输出）。常驻 Receiver 后 send 永不因零订阅失败；环形缓冲有界。
    #[allow(dead_code)]
    keepalive_rx: broadcast::Receiver<Vec<u8>>,
    alive: Arc<AtomicBool>,
    /// spawn 代际（审查二轮 R2-2）：alive 跨 respawn 代际共享，旧读线程 teardown
    /// EOF 的临终 store(false) 若晚于 respawn 的 store(true) 到达，会把重连成功的
    /// 会话误报「本地 shell 已退出」。读线程死亡只在代际未变时写 false。
    gen: Arc<AtomicU64>,
    size: Mutex<(u16, u16)>,
    /// 集成注入临时目录（respawn 时更换；调用方可取用做延迟清理）。
    tmp: std::sync::Mutex<Option<std::path::PathBuf>>,
    /// 启动期集成注入是否成功（bash/zsh/fish/powershell·pwsh 判型命中即 true；
    /// respawn 时随新 shell 重估）。这是**先验**：标记回流与否由屏幕观测。
    pub integration: AtomicBool,
    project_shell: AtomicBool,
    /// 用户指定的 shell 可执行路径（本地终端一等公民轮：设置「本地 Shell」/
    /// 右键指定 shell）。None=默认解析；respawn（重连）复用同一选择。
    shell_override: Option<String>,
    initial_cwd: Option<String>,
}

/// 选出用户 shell 并生成集成注入的启动方式。
pub enum ShellSpawn {
    /// bash --rcfile <tmp>
    Bash {
        program: String,
        rcfile: std::path::PathBuf,
    },
    /// zsh，ZDOTDIR 指向注入目录
    Zsh {
        program: String,
        zdotdir: std::path::PathBuf,
    },
    /// fish -C 'source <tmp>'（-C 在读完配置之后、首个提示符之前执行）
    Fish {
        program: String,
        init: std::path::PathBuf,
    },
    /// powershell/pwsh：-NoExit -Command ". <tmp>"（配置之后执行，包装 prompt 与 PSReadLine 读行钩子）
    PowerShell {
        program: String,
        script: std::path::PathBuf,
    },
    /// 直接启动（无集成注入；Shell 模式由 run_shell 入口如实拒绝，不静默降级：
    /// 通路先验 shell_integration_hint=false 让 core 立即给出原因，见 session-api）
    Plain { program: String },
}

pub fn shell_integration_bash() -> String {
    r#"
__tinyssh_prompt() {
  __rc=$?
  printf '\033]7;file://%s%s\007' "$HOSTNAME" "$PWD"
  printf '\033]133;D;%s\007' "$__rc"
  printf '\033]133;A\007'
}
__tinyssh_preexec() { printf '\033]133;C\007'; }
PROMPT_COMMAND="__tinyssh_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
PS1="\[\033]133;B\007\]$PS1"
PS0="\033]133;C\007$PS0"
"#
    .to_string()
}

pub fn shell_integration_zsh() -> String {
    r#"
autoload -Uz add-zsh-hook
__tinyssh_precmd() {
  __rc=$?
  printf '\033]7;file://%s%s\007' "$HOST" "$PWD"
  printf '\033]133;D;%s\007' "$__rc"
  printf '\033]133;A\007'
  printf '\033]133;B\007'
}
__tinyssh_preexec() { printf '\033]133;C\007'; }
add-zsh-hook precmd __tinyssh_precmd
add-zsh-hook preexec __tinyssh_preexec
"#
    .to_string()
}

/// fish 集成片段：**只注册事件钩子**（不包装 fish_prompt 函数，也不清屏）。
/// 钩子是附加的——用户/主题随后定义的 prompt 函数不会被我们截断；A/B 在提示符
/// 渲染前连发（渲染文本属 shell 输出，人类键入的字节仍落在 B 之后，块语义不受影响）。
/// `fish_prompt` 事件在提示符显示前触发、`fish_preexec` 只在真有命令要执行时触发
///（空行回车无事件 → 不产生空块），与 bash 侧 PROMPT_COMMAND/PS0 同口径。
pub fn shell_integration_fish() -> String {
    // \e / \a 由 fish 的 printf 内建解释（POSIX 语义）；状态码必须先存（printf 自身会刷新 $status）
    r#"
if not set -q __tinyssh_integration
  set -g __tinyssh_integration 1
  function __tinyssh_prompt --on-event fish_prompt
    set -l __tinyssh_rc $status
    set -l __tinyssh_p (string replace -a \\ / -- $PWD)
    if string match -q -r '^[A-Za-z]:' -- $__tinyssh_p
      set __tinyssh_p "/$__tinyssh_p"
    end
    printf '\e]7;file://%s\a' $__tinyssh_p
    printf '\e]133;D;%d\a' $__tinyssh_rc
    printf '\e]133;A\a'
    printf '\e]133;B\a'
  end
  function __tinyssh_preexec --on-event fish_preexec
    printf '\e]133;C\a'
  end
end
"#
    .to_string()
}

/// PowerShell 集成片段（powershell.exe 5.1 与 pwsh 7+ 同一份）：
/// - 包装 `prompt`：退出码必须在调原 prompt **之前**取（原 prompt 自身会改写 `$?`），
///   随后 D 退出码 → A 提示符开始 → 原 prompt 正文 → B 键入开始（把用户自己的提示符
///   夹在 A/B 之间，视觉与归属都不变）；
/// - 包装 PSReadLine 的 `PSConsoleHostReadLine`：读到非空行 → C 输出开始。钩子在
///   首个 `prompt` 调用时挂（PSReadLine 正是那个调用方，此刻必然已加载；未就绪则
///   每次提示符重试）。缺 PSReadLine 时**不伪造** C：Shell 模式 exec 走受管块不依赖 C，
///   人类键入不成块——如实降级。
/// 退出码映射：成功 0；失败优先原生命令退出码（`$LASTEXITCODE`），否则 1。PS 不暴露
///「上一条是否原生命令」，cmdlet 失败后残留的旧 `$LASTEXITCODE` 会被误读——如实接受，
/// 且**不改动** `$LASTEXITCODE`（用户可见语义，宁可自身读数偏差也不动用户环境）。
pub fn shell_integration_powershell() -> String {
    // 注意 $esc/$bel 必须放在 $? 读取之后：PowerShell 的赋值语句本身会把 $?
    // 置 true（实测 2026-10-19：cmd /c exit 7 后执行 $y=2 再读 $? 得 True）——先读后用。
    // 同时把控制台与管道编码切到无 BOM UTF-8，避免中文 Windows 下 PowerShell 5.1
    // 默认 GBK/CP936 与 ConPTY UTF-8 流错配导致中文输入输出乱码。
    r#"
try {
  $__tinyssh_utf8 = [System.Text.UTF8Encoding]::new($false)
  [Console]::InputEncoding = $__tinyssh_utf8
  [Console]::OutputEncoding = $__tinyssh_utf8
  $OutputEncoding = $__tinyssh_utf8
} catch {}
$global:__tinyssh_orig_prompt = $function:prompt
function global:prompt {
  $__tinyssh_rc = if ($?) { 0 } elseif ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 1 }
  $esc = [char]27; $bel = [char]7
  $__tinyssh_body = ''
  if ($null -ne $global:__tinyssh_orig_prompt) { $__tinyssh_body = ((& $global:__tinyssh_orig_prompt) -join '') }
  $__tinyssh_cwd = ''
  if ($PWD.Provider.Name -eq 'FileSystem') {
    $__tinyssh_p = ([string]$PWD.Path).Replace('\', '/')
    if ($__tinyssh_p -match '^[A-Za-z]:') { $__tinyssh_p = "/$__tinyssh_p" }
    $__tinyssh_cwd = "$esc]7;file://$__tinyssh_p$bel"
  }
  if (-not $global:__tinyssh_readline_hook -and $null -ne $function:PSConsoleHostReadLine) {
    $global:__tinyssh_readline_hook = $true
    $global:__tinyssh_orig_readline = $function:PSConsoleHostReadLine
    function global:PSConsoleHostReadLine {
      $__tinyssh_line = & $global:__tinyssh_orig_readline
      if ($null -ne $__tinyssh_line -and "$__tinyssh_line".Trim().Length -gt 0) {
        [Console]::Write("$([char]27)]133;C$([char]7)")
      }
      return $__tinyssh_line
    }
  }
  "$esc]133;D;$__tinyssh_rc$bel$esc]133;A$bel$__tinyssh_cwd$__tinyssh_body$esc]133;B$bel"
}
"#
    .to_string()
}

/// 注入脚本路径的可移植写法：Windows 路径统一正斜杠——fish 的单引号里反斜杠是
/// 转义前缀、PowerShell 的 `-Command` 会二次解析，正斜杠两种 shell 都照字面吃。
fn script_path(p: &std::path::Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// PowerShell 单引号字符串字面量（内部的 `'` 翻倍转义）。
fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// fish 单引号字符串字面量（内部的 `'` 与 `\` 加反斜杠转义；路径已转正斜杠）。
fn fish_quote(s: &str) -> String {
    format!("'{}'", s.replace('\\', "\\\\").replace('\'', "\\'"))
}

/// 构造 shell 启动方式（写入注入文件；调用方负责清理临时目录）。
/// 判型表：bash / zsh / fish / powershell·pwsh（含 pwsh-preview）→ 注入集成；
/// 其余（cmd、WSL 的 wsl.exe、dash/ksh 等无 preexec 钩子的 shell）→ Plain，
/// 由通路先验 shell_integration_hint=false 让 core 立即如实拒绝 Shell 模式。
pub fn plan_shell_spawn(shell: &str, tmpdir: &std::path::Path) -> ShellSpawn {
    // Windows 上 SHELL 常是反斜杠 + .exe 形态（C:\Program Files\Git\bin\bash.exe），
    // POSIX 式 rsplit('/') 取不到文件名 → 全体误入 Plain、Shell 模式静默失效
    //（ConPTY 实测透传 OSC133，2026-10-12 探针：注入/透传/发射均正常，唯此判型断链）。
    // 大小写一并归一：Windows 文件名不区分大小写（BASH.EXE 同样是 bash）。
    let basename = shell
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(shell)
        .to_ascii_lowercase();
    let base = basename.strip_suffix(".exe").unwrap_or(&basename);
    match base {
        "bash" => {
            let rc = tmpdir.join("bashrc");
            let rc_body = format!(
                "if [ -r \"$HOME/.bashrc\" ]; then . \"$HOME/.bashrc\"; fi\n{}",
                shell_integration_bash()
            );
            if private_rc(&rc, &rc_body).is_err() {
                return ShellSpawn::Plain {
                    program: shell.to_string(),
                };
            }
            ShellSpawn::Bash {
                program: shell.to_string(),
                rcfile: rc,
            }
        }
        "zsh" => {
            let zdot = tmpdir.join("zdotdir");
            std::fs::create_dir_all(&zdot).ok();
            // 保留用户自己的 .zshenv（例如 PATH / LANG / 代理设置），但暂不复位 ZDOTDIR，
            // 让 zsh 紧接着加载我们的 .zshrc 完成集成并复位 ZDOTDIR。
            let zshenv = r#"if [[ -n ${TINYSSH_ORIG_ZDOTDIR+x} ]]; then
  [[ -r "${TINYSSH_ORIG_ZDOTDIR}/.zshenv" ]] && source "${TINYSSH_ORIG_ZDOTDIR}/.zshenv"
else
  [[ -r "$HOME/.zshenv" ]] && source "$HOME/.zshenv"
fi
"#;
            let _ = private_rc(&zdot.join(".zshenv"), zshenv);
            let prelude = r#"if [[ -n ${TINYSSH_ORIG_ZDOTDIR+x} ]]; then
  export ZDOTDIR="$TINYSSH_ORIG_ZDOTDIR"
  unset TINYSSH_ORIG_ZDOTDIR
else
  unset ZDOTDIR
fi
if [[ -r "${ZDOTDIR-$HOME}/.zshrc" ]]; then source "${ZDOTDIR-$HOME}/.zshrc"; fi
"#;
            if private_rc(
                &zdot.join(".zshrc"),
                &format!("{prelude}\n{}", shell_integration_zsh()),
            )
            .is_err()
            {
                return ShellSpawn::Plain {
                    program: shell.to_string(),
                };
            }
            ShellSpawn::Zsh {
                program: shell.to_string(),
                zdotdir: zdot,
            }
        }
        "fish" => {
            let init = tmpdir.join("integration.fish");
            std::fs::write(&init, shell_integration_fish()).ok();
            ShellSpawn::Fish {
                program: shell.to_string(),
                init,
            }
        }
        // pwsh-preview（预览版官方名）、powershell_ise 走不了（非控制台宿主）故不入表
        b if b == "powershell" || b.starts_with("pwsh") => {
            let script = tmpdir.join("integration.ps1");
            std::fs::write(&script, shell_integration_powershell()).ok();
            ShellSpawn::PowerShell {
                program: shell.to_string(),
                script,
            }
        }
        _ => ShellSpawn::Plain {
            program: shell.to_string(),
        },
    }
}

fn tempfile_dir() -> std::io::Result<std::path::PathBuf> {
    let d = std::env::temp_dir().join(format!("tinyssh-pty-{}", uuid::Uuid::new_v4()));
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&d)?;
    Ok(d)
}

fn private_rc(path: &std::path::Path, body: &str) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.create_new(true)
        .write(true)
        .open(path)?
        .write_all(body.as_bytes())
}

/// 本机会话的隐藏项语义：所有平台认 POSIX 点前缀，Windows 同时认
/// `FILE_ATTRIBUTE_HIDDEN`。元数据读取失败时仍保留点文件判定。
fn local_entry_hidden(name: &str, metadata: Option<&std::fs::Metadata>) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        metadata.is_some_and(|m| m.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0)
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

/// 判型是否可注入集成（与 plan_shell_spawn 同表；探测面用，不动启动路径）。
pub fn shell_is_integrable(shell: &str) -> bool {
    let basename = shell
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(shell)
        .to_ascii_lowercase();
    let base = basename.strip_suffix(".exe").unwrap_or(&basename);
    matches!(base, "bash" | "zsh" | "fish") || base == "powershell" || base.starts_with("pwsh")
}

/// PATH 逐目录找可执行文件；`skip` 排除特定目录（System32 的 bash.exe 是 WSL
/// 启动器，绝不能当 Git Bash）。返回首个命中。
#[cfg_attr(not(windows), allow(dead_code))]
fn find_in_path(exe: &str, skip: &[std::path::PathBuf]) -> Option<std::path::PathBuf> {
    let path = std::env::var("PATH").ok()?;
    // Windows 路径大小写不敏感：机器 PATH 写的是 ...\system32（小写）而探测
    // 构造的是 System32——按大小写敏感比较跳过永不命中，WSL bash 会漏网
    let norm = |p: &std::path::Path| p.to_string_lossy().trim_end_matches(['\\', '/']).to_owned();
    for dir in std::env::split_paths(&path) {
        let hit = skip.iter().any(|s| {
            if cfg!(windows) {
                norm(&dir).eq_ignore_ascii_case(&norm(s))
            } else {
                dir == *s
            }
        });
        if hit {
            continue;
        }
        let p = dir.join(exe);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// 探测本机可用 shell（设置「本地 Shell」下拉与本机右键菜单数据源）。
/// 只做存在性检查、不启动进程；顺序即展示序（默认回退 powershell 在首）。
/// id 稳定供 FE 持久化；`integrable` 按 plan_shell_spawn 同表如实标注
///（cmd/WSL 无 preexec 钩子 → false，命令块/现场延续不可用）。
pub fn detect_local_shells() -> Vec<session_api::LocalShellInfo> {
    let mut out: Vec<session_api::LocalShellInfo> = Vec::new();
    let mut add = |id: &str, name: &str, path: std::path::PathBuf| {
        let path = path.to_string_lossy().into_owned();
        // 同一可执行可能同时命中已知布局与 PATH 扫描——按路径去重（Windows 不区分大小写）
        if out.iter().any(|s| s.path.eq_ignore_ascii_case(&path)) {
            return;
        }
        let integrable = shell_is_integrable(&path);
        out.push(session_api::LocalShellInfo {
            id: id.to_string(),
            name: name.to_string(),
            path,
            integrable,
        });
    };
    #[cfg(windows)]
    {
        let sys = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        let sys_dir = std::path::Path::new(&sys).join("System32");
        let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into());
        // Windows PowerShell 5.1 恒在（系统组件），也是默认回退——置首
        let ps = sys_dir.join(r"WindowsPowerShell\v1.0\powershell.exe");
        if ps.is_file() {
            add("powershell", "Windows PowerShell", ps);
        }
        // PowerShell 7+：官方布局按版本目录，兜底 PATH（PATH 命中同样是 pwsh.exe）
        let pwsh = ["7", "7-preview", "6"]
            .iter()
            .map(|v| {
                std::path::Path::new(&pf)
                    .join("PowerShell")
                    .join(v)
                    .join("pwsh.exe")
            })
            .find(|p| p.is_file())
            .or_else(|| find_in_path("pwsh.exe", &[]));
        if let Some(p) = pwsh {
            add("pwsh", "PowerShell 7", p);
        }
        // Git Bash：常见安装布局 + PATH（跳过 System32——那是 WSL bash 启动器）
        let mut gb = std::path::Path::new(&pf).join(r"Git\bin\bash.exe");
        if !gb.is_file() {
            if let Ok(x86) = std::env::var("ProgramFiles(x86)") {
                gb = std::path::Path::new(&x86).join(r"Git\bin\bash.exe");
            }
        }
        let git_bash = if gb.is_file() {
            Some(gb)
        } else {
            std::env::var("LocalAppData")
                .ok()
                .map(|lad| std::path::Path::new(&lad).join(r"Programs\Git\bin\bash.exe"))
                .filter(|p| p.is_file())
                .or_else(|| find_in_path("bash.exe", &[sys_dir.clone()]))
        };
        if let Some(p) = git_bash {
            add("git-bash", "Git Bash", p);
        }
        let cmd = sys_dir.join("cmd.exe");
        if cmd.is_file() {
            add("cmd", "cmd", cmd);
        }
        let wsl = sys_dir.join("wsl.exe");
        // wsl.exe 收录于所有现代 Windows，存在性证明不了装了发行版；查 Lxss
        // 注册表键（有发行版才存在）如实 gating——否则「用 WSL 新开」落得
        // 「没有已安装的分发版」闪退再被泵拉起，循环三次进 Disconnected
        let wsl_ready = std::process::Command::new("reg")
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss",
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if wsl.is_file() && wsl_ready {
            add("wsl", "WSL", wsl);
        }
    }
    #[cfg(not(windows))]
    {
        if let Ok(sh) = std::env::var("SHELL") {
            let base = std::path::Path::new(&sh)
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| sh.clone());
            add(&base, &base, std::path::PathBuf::from(sh));
        }
    }
    out
}

/// 平台能力实现：把本地 PTY 装配进核心域（见 `tinyssh-platform-api`）。
///
/// 桌面装配在 `SessionManager::open` 里；移动端不会编译本 crate（portable-pty
/// 依赖 fork/exec，iOS 直接禁止、Android 的 /system/bin/sh 也没有可用环境）。
pub struct PortablePty;

#[async_trait]
impl tinyssh_platform_api::LocalTerminal for PortablePty {
    fn supported(&self) -> bool {
        true
    }

    async fn spawn(
        &self,
        cols: u16,
        rows: u16,
        shell: Option<String>,
        cwd: Option<String>,
    ) -> Result<(Arc<dyn ChannelHandle>, Option<std::path::PathBuf>)> {
        let (channel, cleanup) = spawn_local_in(cols, rows, shell, cwd).await?;
        Ok((channel as Arc<dyn ChannelHandle>, cleanup))
    }
}

/// 启动本地持久 shell PTY。返回通路与需要延迟清理的临时目录。
/// `shell` 为用户指定的 shell 可执行路径（detect_local_shells 的 path 原样透传）；
/// None=默认解析（$SHELL → Windows 回退 powershell.exe）。
pub async fn spawn_local_pty(
    cols: u16,
    rows: u16,
    shell: Option<String>,
) -> Result<(Arc<LocalPtyChannel>, Option<std::path::PathBuf>)> {
    spawn_local_in(cols, rows, shell, None).await
}

fn valid_restore_dir(dir: &str) -> bool {
    let path = std::path::Path::new(dir);
    !dir.starts_with(r"\\")
        && !dir.starts_with("//")
        && !dir.chars().any(char::is_control)
        && path.is_absolute()
        && path.is_dir()
}

async fn spawn_local_in(
    cols: u16,
    rows: u16,
    shell: Option<String>,
    cwd: Option<String>,
) -> Result<(Arc<LocalPtyChannel>, Option<std::path::PathBuf>)> {
    let (output_tx, _) = broadcast::channel(4096);
    let keepalive_rx = output_tx.subscribe();
    let channel = Arc::new(LocalPtyChannel {
        writer: Mutex::new(None),
        master: Mutex::new(None),
        child: Mutex::new(None),
        killer: std::sync::Mutex::new(None),
        output_tx,
        keepalive_rx,
        alive: Arc::new(AtomicBool::new(true)),
        gen: Arc::new(AtomicU64::new(0)),
        size: Mutex::new((cols, rows)),
        tmp: std::sync::Mutex::new(None),
        integration: AtomicBool::new(false),
        project_shell: AtomicBool::new(false),
        shell_override: shell,
        initial_cwd: cwd,
    });
    channel.respawn().await?;
    let cleanup = channel.tmp.lock().unwrap().clone();
    Ok((channel, cleanup))
}

impl LocalPtyChannel {
    /// 收掉当前代 shell 的**整棵进程树**。
    /// portable-pty 的 kill 只对 CreateProcess 直接创建的进程调 TerminateProcess：
    /// Windows 上选 Git Bash 时那是 `Git\bin\bash.exe` 启动器，它再起的
    /// `Git\usr\bin\bash.exe`（真正交互 shell）和提示符里的 git 子进程都不在
    /// kill 射程内。先杀外层，再按父链把后代树一起收（win_tree）；关 ConPTY
    /// 是第三道保险（向仍连接的客户端发 CTRL_CLOSE_EVENT）。旧系统上 Close 可能
    /// 等客户端断开，放到独立线程，别把 tokio worker 卡住。
    async fn teardown_current(&self) {
        if let Some(mut k) = self.killer.lock().unwrap().take() {
            let _ = k.kill();
        }
        if let Some(mut old) = self.child.lock().await.take() {
            #[cfg(windows)]
            let pid = old.process_id();
            let _ = old.kill();
            #[cfg(windows)]
            if let Some(pid) = pid {
                win_tree::kill_descendants(pid);
            }
        }
        if let Some(master) = self.master.lock().await.take() {
            std::thread::spawn(move || drop(master));
        }
        // 通道侧写端释放；读线程自己那份 Arc 随 EOF 退出后释放。
        let _ = self.writer.lock().await.take();
    }

    /// 启动（或重连时重启）持久 shell：新 PTY + 新 shell 进程 + 新读循环。
    /// 输出并入同一 broadcast——重连后泵与 UI 的既有订阅无需更换。
    /// 断线后旧 shell 已随 PTY 关闭退出，writer/master/child 全部换新。
    async fn respawn(&self) -> Result<()> {
        self.teardown_current().await;
        let pty_system = NativePtySystem::default();
        // shell 解析：用户 override → $SHELL → Windows 实验性分支回退 powershell
        //（unix 路径原样保留）。override 随通路存续，重连 respawn 复用同一选择。
        #[cfg(unix)]
        let shell = self
            .shell_override
            .clone()
            .unwrap_or_else(|| std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string()));
        #[cfg(windows)]
        let shell = self.shell_override.clone().unwrap_or_else(|| {
            std::env::var("SHELL").unwrap_or_else(|_| "powershell.exe".to_string())
        });
        let tmp = tempfile_dir().map_err(|e| Error::Io(e.to_string()))?;
        let plan = plan_shell_spawn(&shell, &tmp);

        let program = match &plan {
            ShellSpawn::Bash { program, .. } => program.clone(),
            ShellSpawn::Zsh { program, .. } => program.clone(),
            ShellSpawn::Fish { program, .. } => program.clone(),
            ShellSpawn::PowerShell { program, .. } => program.clone(),
            ShellSpawn::Plain { program } => program.clone(),
        };
        let mut cmd = CommandBuilder::new(program.as_str());
        // 目录来自 OSC 7。只作为进程目录传入，禁止按 shell 代码执行或访问 UNC 路径。
        if let Some(dir) = self
            .initial_cwd
            .as_deref()
            .filter(|dir| valid_restore_dir(dir))
        {
            cmd.cwd(dir);
        }
        match &plan {
            ShellSpawn::Bash { rcfile, .. } => {
                cmd.arg("--rcfile");
                cmd.arg(rcfile);
                cmd.arg("-i");
            }
            ShellSpawn::Zsh { zdotdir, .. } => {
                if let Some(orig) = std::env::var_os("ZDOTDIR") {
                    cmd.env("TINYSSH_ORIG_ZDOTDIR", orig);
                } else {
                    cmd.env_remove("TINYSSH_ORIG_ZDOTDIR");
                }
                cmd.env("ZDOTDIR", zdotdir);
            }
            ShellSpawn::Fish { init, .. } => {
                cmd.arg("-i");
                cmd.arg("-C");
                cmd.arg(format!("source {}", fish_quote(&script_path(init))));
            }
            ShellSpawn::PowerShell { script, .. } => {
                // -NoExit：跑完注入脚本后留在交互会话（-Command 会二次解析，脚本路径单引号包）
                cmd.arg("-NoExit");
                cmd.arg("-Command");
                cmd.arg(format!(". {}", ps_quote(&script_path(script))));
            }
            ShellSpawn::Plain { .. } => {
                // `-i` 是 POSIX shell 交互标志，powershell 不接受
                #[cfg(unix)]
                cmd.arg("-i");
            }
        }
        cmd.env("TERM", "xterm-256color");
        if let Some(locale) = missing_utf8_locale_fallback() {
            cmd.env("LANG", locale);
            if std::env::var_os("LC_CTYPE").is_some() {
                cmd.env_remove("LC_CTYPE");
            }
        }

        let (cols, rows) = *self.size.lock().await;
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| Error::Io(format!("openpty: {e}")))?;
        #[cfg(unix)]
        enable_pty_iutf8(pair.master.as_ref());
        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| Error::Io(format!("spawn shell: {e}")))?;
        let killer = child.clone_killer();
        // app 被强杀时的兜底：壳进程进 KILL_ON_JOB_CLOSE Job（内层 bash 已存在
        // 则补登记，未存在则随外层继承）。正常关闭仍走下面的 kill_descendants。
        #[cfg(windows)]
        if let Some(pid) = child.process_id() {
            win_tree::register_shell(pid);
        }
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| Error::Io(format!("clone reader: {e}")))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| Error::Io(format!("take writer: {e}")))?;
        let writer: PtyWriter = Arc::new(std::sync::Mutex::new(writer));

        *self.writer.lock().await = Some(writer.clone());
        *self.master.lock().await = Some(pair.master);
        *self.child.lock().await = Some(child);
        *self.killer.lock().unwrap() = Some(killer);
        // 换新注入目录前清掉旧目录（审计 R7：respawn 曾直接弃置旧目录，
        // 每次本地重连泄漏一个含用户 .bashrc 全文的临时目录）
        if let Some(old) = self.tmp.lock().unwrap().replace(tmp) {
            let _ = std::fs::remove_dir_all(old);
        }
        self.project_shell.store(
            cfg!(unix) && matches!(plan, ShellSpawn::Bash { .. } | ShellSpawn::Zsh { .. }),
            Ordering::SeqCst,
        );
        self.integration
            .store(!matches!(plan, ShellSpawn::Plain { .. }), Ordering::SeqCst);
        // 代际推进必须先于 alive 再武装（R2-2 补口）：读线程 teardown 的代际闸
        // 比较当前 gen 与自己的 my_gen——若先武装后推进，旧线程恰在两步之间
        // 执行闸检查时 gen 未变仍等于其 my_gen，会把刚武装的 alive=true 撤销。
        // fetch_add 原子领号：load+store 两步在并发 respawn 下会发同号代际，
        // 旧读线程 gen==my_gen 误判自己为新泵。
        let gen_r = self.gen.clone();
        let my_gen = gen_r.fetch_add(1, Ordering::SeqCst) + 1;
        self.alive.store(true, Ordering::SeqCst);

        // 读循环：阻塞读 → 同一 broadcast。
        // ConPTY 启动握手（Windows 实测，2026-10-11）：conhost 向客户端发 DSR 光标查询
        // （\x1b[6n）并**阻塞等应答才放行首屏**——不应答则 PowerShell/bash 提示符永久
        // 不来（复现：39s 零输出直至进程被杀；应答 \e[1;1R 后 10ms 内全量输出）。
        // xterm 的 DSR 应答依赖 UI attach 时序（6n 常在 xterm 存在前到达），必须由
        // 仅 Windows 启动期兜底一次。Unix 应由 xterm 按真实位置回报，重复的
        // CPR 可能晚于 TUI 退出到达，使下一条 Shell 命令前多出行列号。
        let tx = self.output_tx.clone();
        let alive_r = self.alive.clone();
        // gen_r/my_gen 已在 alive 再武装前领取（见上）——推进先于武装，旧泵
        // teardown 闸在 respawn 全程任何时刻比较都必失配。
        // 读泵必须是普通线程而非 spawn_blocking：阻塞 read 在 unix 上会无限挂
        //（bash 活着、master 无数据），tokio runtime drop 等待已启动的 blocking
        // 任务 → 开了本地会话未显式关闭的测试整个二进制挂死（ubuntu CI 实测
        // 45min 超时；windows 侥幸不挂是 ConPTY 关停级联 EOF，属平台巧合）。
        // 普通线程不抵押 runtime 退出；会话关闭（kill 子进程）后 master EOF/错
        // 误自然终结线程，unclosed 残留随进程退出回收。
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut buf = [0u8; 8192];
            let mut startup = ConptyStartup::new(cfg!(windows));
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        if startup.requested(&buf[..n]) {
                            if let Ok(mut w) = writer.lock() {
                                let _ = w.write_all(b"\x1b[1;1R");
                                let _ = w.flush();
                            }
                        }
                        if tx.send(buf[..n].to_vec()).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            // 代际闸（R2-2）：只死亡自己这一代的 PTY——旧读线程 teardown 晚到时
            // 不得撤销 respawn 的 alive=true
            if gen_r.load(Ordering::SeqCst) == my_gen {
                alive_r.store(false, Ordering::SeqCst);
            }
        });
        Ok(())
    }

    async fn write_bytes(&self, data: &[u8]) -> Result<()> {
        let w = self
            .writer
            .lock()
            .await
            .as_ref()
            .ok_or(Error::SessionClosed)?
            .clone();
        // 阻塞写移出 tokio worker：ConPTY 输入管道写满（子进程挂起/停读、超大
        // 粘贴）曾把 worker 线程无限钉死且 cancel 令牌失效，还连带卡住抢同一把
        // std 锁的 DSR 兜底线程。blocking 池独立扩容不占运行时调度；外层 async
        // Mutex 保证同一会话写不重排，std 锁只与 DSR 兜底线程互斥。
        let data = data.to_vec();
        tokio::task::spawn_blocking(move || {
            let mut w = w
                .lock()
                .map_err(|_| Error::Io("pty writer poisoned".into()))?;
            w.write_all(&data)
                .and_then(|_| w.flush())
                .map_err(|e| Error::Io(format!("pty write: {e}")))
        })
        .await
        .map_err(|e| Error::Io(format!("pty write join: {e}")))?
    }
}

impl Drop for LocalPtyChannel {
    fn drop(&mut self) {
        // 兜底收口：调用方不一定走过 close()（建连中途失败、会话被弃置）。
        // 外层 shell 先杀，再按父链收后代树（内层 bash / 提示符 git）；master
        // 随字段释放关闭 ConPTY，是第三道保险。
        if let Ok(mut k) = self.killer.lock() {
            if let Some(mut k) = k.take() {
                let _ = k.kill();
            }
        }
        if let Ok(mut child) = self.child.try_lock() {
            if let Some(mut child) = child.take() {
                #[cfg(windows)]
                let pid = child.process_id();
                let _ = child.kill();
                #[cfg(windows)]
                if let Some(pid) = pid {
                    win_tree::kill_descendants(pid);
                }
            }
        }
        // 会话销毁收尾：注入临时目录（bashrc 分片含用户 shell 配置全文）不残留。
        // spawn_local_pty 返回的 cleanup 句柄仅是延迟清理的备用口，这里是兜底。
        if let Some(tmp) = self.tmp.lock().unwrap().take() {
            let _ = std::fs::remove_dir_all(tmp);
        }
    }
}

#[async_trait]
impl ChannelHandle for LocalPtyChannel {
    async fn write(&self, data: &[u8]) -> Result<()> {
        self.write_bytes(data).await
    }

    async fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        *self.size.lock().await = (cols, rows);
        if let Some(master) = self.master.lock().await.as_ref() {
            master
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| Error::Io(format!("resize: {e}")))?;
        }
        Ok(())
    }

    async fn exec_fresh(
        &self,
        cmd: &str,
        opts: &ExecOpts,
        deadline: std::time::Instant,
        cancel: &CancellationToken,
    ) -> Result<FreshOutcome> {
        // Windows 实验性分支：SHELL 未设时回退 powershell（unix 路径原样保留）。
        // 会话的 shell_override 优先——agent 对本地 cmd/WSL 会话 fresh exec 是
        // 唯一通路（Shell 模式被门拒），落回 $SHELL/powershell 就跑错族了
        #[cfg(unix)]
        let shell = self
            .shell_override
            .clone()
            .unwrap_or_else(|| std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string()));
        #[cfg(windows)]
        let shell = self.shell_override.clone().unwrap_or_else(|| {
            std::env::var("SHELL").unwrap_or_else(|_| "powershell.exe".to_string())
        });
        let mut command = tokio::process::Command::new(&shell);
        #[cfg(unix)]
        command.arg("-c").arg(cmd);
        // Windows 下 SHELL 可能被启动环境改写（Git Bash 里 SHELL=/usr/bin/bash）——
        // 按选定 shell 族给参：powershell 系 -NoProfile -Command，cmd 系 /c，bash 系 -c。
        // 曾犯的错：shell 选择 SHELL 感知、参数写死 powershell → bash 报 "-N: invalid option"；
        // cmd 族此前漏配（落到 -c）：cmd 不认 -c，只会打横幅后退出——cmd 本机会话
        // Shell 模式被门拒后 Fresh 是唯一通路，必须可用（P1 扩面同轮补齐）。
        // family 的计算与分派必须整体收在同一个 cfg(windows) 块里——曾把 let family
        // 单独 cfg 而使用裸奔，unix 侧 E0425（本地 Windows 永远编译不到，CI ubuntu 首爆）。
        #[cfg(windows)]
        {
            let family = {
                let s = shell.to_ascii_lowercase();
                let base = s.rsplit(['/', '\\']).next().unwrap_or(&s);
                let base = base.strip_suffix(".exe").unwrap_or(base);
                if base.contains("powershell") || base.contains("pwsh") {
                    2
                } else if base == "cmd" {
                    1
                } else if base == "wsl" {
                    3
                } else {
                    0
                }
            };
            if family == 2 {
                command.arg("-NoProfile").arg("-Command").arg(cmd);
            } else if family == 1 {
                command.arg("/c").arg(cmd);
            } else if family == 3 {
                // wsl.exe：`-- <cmd>` 经默认发行版 shell 执行；-c 会被当发行版名
                command.arg("--").arg(cmd);
            } else {
                command.arg("-c").arg(cmd);
            }
        }
        if let Some(locale) = missing_utf8_locale_fallback() {
            command.env("LANG", locale);
            if std::env::var_os("LC_CTYPE").is_some() {
                command.env_remove("LC_CTYPE");
            }
        }
        for (k, v) in &opts.env {
            command.env(k, v);
        }
        command.stdout(std::process::Stdio::piped());
        command.stderr(std::process::Stdio::piped());
        command.stdin(std::process::Stdio::null());
        let mut child = command
            .spawn()
            .map_err(|e| Error::Io(format!("spawn fresh: {e}")))?;

        let out = child
            .stdout
            .take()
            .ok_or_else(|| Error::Io("fresh stdout missing".into()))?;
        let err = child
            .stderr
            .take()
            .ok_or_else(|| Error::Io("fresh stderr missing".into()))?;
        let cap = opts.output_cap.unwrap_or(session_api::DEFAULT_OUTPUT_CAP);

        async fn read_limited<R: AsyncReadExt + Unpin>(
            mut stream: R,
            cap: usize,
        ) -> (Vec<u8>, bool) {
            let mut buf: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 8192];
            let mut truncated = false;
            loop {
                match stream.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if buf.len() + n <= cap {
                            buf.extend_from_slice(&chunk[..n]);
                        } else {
                            let take = cap.saturating_sub(buf.len());
                            buf.extend_from_slice(&chunk[..take]);
                            truncated = true;
                            // 继续排空防止子进程阻塞；内容丢弃
                        }
                    }
                }
            }
            (buf, truncated)
        }

        // 读泵与等待**解耦**（审计 R1，2026-10-12）：原先 join!(读,读) 排在 select
        // 之前——「无输出且不退出」的命令（sleep 3600）读端永不 EOF，join 永不返回，
        // 其后的 deadline/cancel 分支不可达：exec 永久挂死、取消失效、exec_slot 被
        // 占满后全队列 QueueBusy（SSH 版 select 包住 wait，无此问题）。改为读任务
        // 后台排空（保留「继续读防子进程阻塞」语义），select 出局后 kill 子进程 →
        // 管道 EOF → 读任务自然收尾，部分输出照常回收。
        let out_task = tokio::spawn(read_limited(out, cap));
        let err_task = tokio::spawn(read_limited(err, cap));
        let status = tokio::select! {
            s = child.wait() => Some(s.map_err(|e| Error::Io(format!("wait: {e}")))?),
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                None
            }
            _ = cancel.cancelled() => {
                let _ = child.start_kill();
                let _ = child.wait().await;
                None
            }
        };
        // 极端路径（孙进程继承管道持有写端）下 kill 后读端仍可能不 EOF：限时收编，
        // 超时放弃收集（子进程已死，结果如实标注未完成）。join! 产出元组非 Future，
        // 包一层 async 块才能进 timeout。
        let (out_res, err_res) =
            match tokio::time::timeout(std::time::Duration::from_secs(5), async {
                tokio::join!(out_task, err_task)
            })
            .await
            {
                Ok((o, e)) => (
                    o.unwrap_or((Vec::new(), false)),
                    e.unwrap_or((Vec::new(), false)),
                ),
                Err(_) => ((Vec::new(), false), (Vec::new(), false)),
            };

        Ok(FreshOutcome {
            exit_code: status.as_ref().and_then(|s| s.code()),
            stdout: out_res.0,
            stderr: err_res.0,
            truncated: out_res.1 || err_res.1,
            completed: status.is_some(),
        })
    }

    async fn signal(&self, sig: TransportSignal) -> Result<()> {
        match sig {
            TransportSignal::Interrupt => self.write_bytes(&[0x03]).await,
            TransportSignal::Quit => self.write_bytes(&[0x1c]).await,
            // portable-pty 无法跨平台精确投递 SIGTERM，避免把软停止变成强杀。
            TransportSignal::Terminate => Err(Error::Unsupported("本机 PTY 不支持 SIGTERM".into())),
            TransportSignal::Kill => self.force_close().await,
        }
    }

    async fn force_close(&self) -> Result<()> {
        self.close().await
    }

    fn subscribe_output(&self) -> broadcast::Receiver<Vec<u8>> {
        self.output_tx.subscribe()
    }

    fn supports_project_shell(&self) -> bool {
        self.project_shell.load(Ordering::SeqCst)
    }

    /// C3 扩面（P1 终端轮）：本地通路对 shell 集成有**先验**——构造期就知道判型
    /// 结果（rcfile/ZDOTDIR/-C/脚本四种注入），远端通路没有（注入由 host_setting
    /// 决定且只看回流标记）。
    fn shell_integration_hint(&self) -> Option<bool> {
        Some(self.integration.load(Ordering::SeqCst))
    }

    async fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
            && self
                .child
                .lock()
                .await
                .as_mut()
                .map(|c| c.try_wait().map(|s| s.is_none()).unwrap_or(true))
                .unwrap_or(false)
    }

    async fn reconnect(&self) -> Result<()> {
        // 本地会话的「重连」= 重启一个新 shell（旧 shell 进程已随 PTY 退出）
        self.respawn().await
    }

    async fn close(&self) -> Result<()> {
        self.teardown_current().await;
        self.alive.store(false, Ordering::SeqCst);
        Ok(())
    }

    async fn upload(
        &self,
        local: &std::path::Path,
        remote: &str,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        copy_file(local, std::path::Path::new(remote), cancel, progress).await
    }

    async fn download(
        &self,
        remote: &str,
        local: &std::path::Path,
        cancel: &CancellationToken,
        progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
    ) -> Result<u64> {
        copy_file(std::path::Path::new(remote), local, cancel, progress).await
    }

    /// 本机「远端」= 本地文件系统（T41 FR-7：本机会话的文件浏览器同样可用）。
    /// kind=条目自身类型（symlink_metadata 语义）；size/mtime 未知为 None（§352）。
    async fn preview_bytes(&self, path: &str, limit: usize) -> Result<Vec<u8>> {
        let io = |e: std::io::Error| Error::from_fs_err(path, &e);
        let invalid =
            || Error::InvalidInput(format!("只支持不超过 {} MiB 的普通文件", limit >> 20));
        let meta = tokio::fs::symlink_metadata(path).await.map_err(io)?;
        if !meta.is_file() || meta.len() > limit as u64 {
            return Err(invalid());
        }
        let mut opts = tokio::fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        let file = opts.open(path).await.map_err(io)?;
        let opened = file.metadata().await.map_err(io)?;
        if !opened.is_file() || opened.len() != meta.len() {
            return Err(invalid());
        }
        let mut bytes = Vec::new();
        file.take(limit as u64 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(io)?;
        if bytes.len() as u64 != opened.len() {
            return Err(invalid());
        }
        Ok(bytes)
    }

    async fn list_dir(&self, path: &str) -> Result<Vec<session_api::DirEntryS>> {
        let _ = &self; // 无 PTY 依赖，纯 fs
        let mut rd = tokio::fs::read_dir(path)
            .await
            .map_err(|e| Error::from_fs_err(path, &e))?;
        let mut out = Vec::new();
        while let Some(e) = rd
            .next_entry()
            .await
            .map_err(|e| Error::from_fs_err(path, &e))?
        {
            // 单条目 stat 失败不炸整表（§352：未知字段如实缺省），
            // kind/size/mtime 全 None，名称与类型兜底 is_dir=false
            let md = (e.metadata().await).ok();
            let (kind, is_dir, size, mtime) = match &md {
                Some(m) => {
                    let ft = m.file_type();
                    (
                        Some(if ft.is_dir() {
                            session_api::EntryKind::Dir
                        } else if ft.is_file() {
                            session_api::EntryKind::File
                        } else if ft.is_symlink() {
                            session_api::EntryKind::Symlink
                        } else {
                            session_api::EntryKind::Other
                        }),
                        m.is_dir(),
                        Some(m.len()),
                        m.modified()
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64),
                    )
                }
                None => (None, false, None, None),
            };
            let name = e.file_name().to_string_lossy().into_owned();
            let hidden = local_entry_hidden(&name, md.as_ref());
            out.push(session_api::DirEntryS {
                name,
                is_dir,
                kind,
                size,
                mtime,
                hidden,
            });
        }
        out.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(out)
    }

    /// C4（R30）：本地 canonicalize。path=None → 当前工作目录。
    async fn resolve_path(&self, path: Option<&str>) -> Result<session_api::PathResolved> {
        let _ = &self;
        let target = path.unwrap_or(".");
        let canon = tokio::fs::canonicalize(target)
            .await
            .map_err(|e| Error::from_fs_err(target, &e))?;
        Ok(session_api::PathResolved {
            canonical: canon.to_string_lossy().into_owned(),
        })
    }

    /// C4（R30）：本地元数据。kind/symlink_target=lstat；is_dir/size/mtime=跟随。
    async fn stat_entry(&self, path: &str) -> Result<session_api::EntryStat> {
        let _ = &self;
        // 本地语义唯一源（rev-r34 高-1）：与 core-session 下载分支同一实现
        session_api::local_stat_entry(path)
    }

    /// C6/R34 DF6.1：本地原子 no-clobber 发布（std::fs::hard_link）。
    /// 本地 syscall 完成即有确定结果——错误一律 Rejected（含 AlreadyExists
    /// 竞态；链接失败绝不改动目标），无 Ambiguous 形态。
    async fn publish_hardlink(
        &self,
        existing: &str,
        new: &str,
    ) -> Result<session_api::PublishOutcome> {
        let _ = &self;
        Ok(session_api::local_publish_hardlink(existing, new))
    }

    /// C6/R34：本地文件删除（temp 清理；不存在=幂等 Ok）。
    async fn remove_file(&self, path: &str) -> Result<()> {
        let _ = &self;
        session_api::local_remove_file(path)
    }

    /// #29：本地重命名（no-clobber；语义唯一源 session_api::local_rename_entry）。
    async fn rename_entry(&self, from: &str, to: &str) -> Result<()> {
        let _ = &self;
        session_api::local_rename_entry(from, to)
    }

    /// #29：本地目录删除（不递归——非空即失败；不存在=幂等 Ok）。
    async fn remove_dir(&self, path: &str) -> Result<()> {
        let _ = &self;
        session_api::local_remove_dir(path)
    }

    /// #29：本地建目录（不递归；no-clobber；语义唯一源 session_api::local_make_dir）。
    async fn make_dir(&self, path: &str) -> Result<()> {
        let _ = &self;
        session_api::local_make_dir(path)
    }

    /// #29：本机通路按平台分隔符拼子路径（Windows 的规范路径 `\\?\C:\…` 只认 `\`）。
    fn path_separator(&self) -> char {
        std::path::MAIN_SEPARATOR
    }
}

async fn copy_file(
    from: &std::path::Path,
    to: &std::path::Path,
    cancel: &CancellationToken,
    progress: &(dyn Fn(u64, Option<u64>) + Send + Sync),
) -> Result<u64> {
    let mut src = tokio::fs::File::open(from)
        .await
        .map_err(|e| Error::Io(format!("open {}: {e}", from.display())))?;
    let total_len = tokio::fs::metadata(from).await.ok().map(|m| m.len());
    if let Some(parent) = to.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| Error::Io(format!("mkdir {}: {e}", parent.display())))?;
    }
    let mut dst = tokio::fs::File::create(to)
        .await
        .map_err(|e| Error::Io(format!("create {}: {e}", to.display())))?;
    let mut total = 0u64;
    let mut buf = [0u8; 65536];
    loop {
        if cancel.is_cancelled() {
            return Err(Error::Cancelled);
        }
        let n = src
            .read(&mut buf)
            .await
            .map_err(|e| Error::Io(format!("read: {e}")))?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n])
            .await
            .map_err(|e| Error::Io(format!("write: {e}")))?;
        total += n as u64;
        progress(total, total_len);
    }
    // Tokio File 的最后一块仍可能在后台写入。返回前等待完成并传递延迟错误，
    // 使上层紧随其后的临时文件长度核对与提交看到完整内容。
    dst.flush()
        .await
        .map_err(|e| Error::Io(format!("flush: {e}")))?;
    Ok(total)
}

/// 判断环境变量值是否已显式指定 UTF-8 locale。
fn is_utf8_locale(v: &std::ffi::OsStr) -> bool {
    let lower = v.to_string_lossy().to_ascii_lowercase();
    lower.contains("utf-8") || lower.contains("utf8")
}

/// 空串、`C` 或 `POSIX` 视作未配置多字节编码。
fn is_empty_or_posix(v: Option<&std::ffi::OsStr>) -> bool {
    match v {
        None => true,
        Some(s) => {
            let trimmed = s.to_string_lossy();
            let trimmed = trimmed.trim();
            trimmed.is_empty()
                || trimmed.eq_ignore_ascii_case("c")
                || trimmed.eq_ignore_ascii_case("posix")
        }
    }
}

fn default_utf8_locale() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        if std::path::Path::new("/usr/share/locale/en_US.UTF-8").exists() {
            return "en_US.UTF-8";
        }
        "C.UTF-8"
    }
    #[cfg(not(target_os = "macos"))]
    {
        "C.UTF-8"
    }
}

/// 桌面 GUI 启动（尤其是 macOS `.app` 由 launchd 拉起）通常不继承 `LANG`/`LC_CTYPE`，
/// 会让 zsh/bash 落回 C/POSIX locale，输入中文时出现字节错位、退格仅删 1 字节或触发
/// bash Meta 补全。仅当环境未配置任何 UTF-8 locale 且未显式指定非 POSIX locale 时补齐。
fn utf8_locale_fallback_for(
    lc_all: Option<&std::ffi::OsStr>,
    lc_ctype: Option<&std::ffi::OsStr>,
    lang: Option<&std::ffi::OsStr>,
) -> Option<&'static str> {
    if lc_all.is_some_and(|v| !v.to_string_lossy().trim().is_empty()) {
        return None;
    }
    if lc_ctype.is_some_and(is_utf8_locale) || lang.is_some_and(is_utf8_locale) {
        return None;
    }
    if is_empty_or_posix(lc_ctype) && is_empty_or_posix(lang) {
        return Some(default_utf8_locale());
    }
    None
}

fn missing_utf8_locale_fallback() -> Option<&'static str> {
    let lc_all = std::env::var_os("LC_ALL");
    let lc_ctype = std::env::var_os("LC_CTYPE");
    let lang = std::env::var_os("LANG");
    utf8_locale_fallback_for(lc_all.as_deref(), lc_ctype.as_deref(), lang.as_deref())
}

/// 开启 Unix PTY 的 `IUTF8` 标志：macOS `openpty()` 默认关闭 `IUTF8`，规范行模式下
/// （如 `cat`、`read`、`python input()`）按退格键只会删除中文字符的 1 个 UTF-8 字节，
/// 留下损坏的半截多字节序列。
#[cfg(unix)]
fn enable_pty_iutf8(master: &dyn portable_pty::MasterPty) {
    let Some(fd) = master.as_raw_fd() else {
        return;
    };
    #[cfg(any(
        target_os = "macos",
        target_os = "linux",
        target_os = "android",
        target_os = "freebsd"
    ))]
    unsafe {
        let mut t: libc::termios = std::mem::zeroed();
        if libc::tcgetattr(fd, &mut t) == 0 && (t.c_iflag & libc::IUTF8) == 0 {
            t.c_iflag |= libc::IUTF8;
            let _ = libc::tcsetattr(fd, libc::TCSANOW, &t);
        }
    }
}

#[cfg(test)]
mod plan_tests {
    use super::*;

    #[test]
    fn utf8_locale_fallback_rules() {
        use std::ffi::OsStr;
        assert!(utf8_locale_fallback_for(None, None, None).is_some());
        assert!(utf8_locale_fallback_for(None, None, Some(OsStr::new("C"))).is_some());
        assert!(utf8_locale_fallback_for(None, Some(OsStr::new("POSIX")), None).is_some());
        assert_eq!(
            utf8_locale_fallback_for(None, None, Some(OsStr::new("zh_CN.UTF-8"))),
            None
        );
        assert_eq!(
            utf8_locale_fallback_for(None, Some(OsStr::new("UTF-8")), None),
            None
        );
        assert_eq!(
            utf8_locale_fallback_for(Some(OsStr::new("C")), None, None),
            None
        );
        assert_eq!(
            utf8_locale_fallback_for(None, None, Some(OsStr::new("ja_JP.eucJP"))),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn private_shell_files() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tmp();
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&tmp), 0o700);
        plan_shell_spawn("bash", &tmp);
        plan_shell_spawn("zsh", &tmp);
        for rc in ["bashrc", "zdotdir/.zshenv", "zdotdir/.zshrc"] {
            assert_eq!(mode(&tmp.join(rc)), 0o600);
        }
        std::fs::remove_dir_all(tmp).unwrap();
    }
    fn tmp() -> std::path::PathBuf {
        tempfile_dir().unwrap()
    }

    /// 判型表（P1 shell 集成扩面）：四种注入族 + 大小写/`.exe` 归一 + 未知族 Plain。
    #[test]
    fn shell_family_detection() {
        let d = tmp();
        // bash：POSIX 形态与 Git for Windows 的 Windows 形态（含大写 .EXE）都命中，
        // rcfile 落在临时目录且带注入片段
        for s in [
            "/bin/bash",
            "C:\\Program Files\\Git\\bin\\bash.exe",
            "BASH.EXE",
        ] {
            match plan_shell_spawn(s, &d) {
                ShellSpawn::Bash { rcfile, .. } => {
                    let body = std::fs::read_to_string(&rcfile).unwrap();
                    assert!(body.contains("__tinyssh_prompt"), "{s}: rcfile 缺注入片段");
                    std::fs::remove_file(rcfile).unwrap();
                }
                other => panic!("{s} 应判为 Bash，得 {}", kind_of(&other)),
            }
        }
        // zsh
        match plan_shell_spawn("/usr/bin/zsh", &d) {
            ShellSpawn::Zsh { zdotdir, .. } => {
                let body = std::fs::read_to_string(zdotdir.join(".zshrc")).unwrap();
                assert!(body.contains("__tinyssh_precmd"));
            }
            other => panic!("zsh 应判为 Zsh，得 {}", kind_of(&other)),
        }
        // fish：-C 注入片段含 fish_prompt/fish_preexec 事件钩子与 C 标记
        for s in ["/usr/bin/fish", "C:\\tools\\fish\\fish.exe"] {
            match plan_shell_spawn(s, &d) {
                ShellSpawn::Fish { init, .. } => {
                    let body = std::fs::read_to_string(&init).unwrap();
                    assert!(
                        body.contains("--on-event fish_prompt"),
                        "{s}: 缺 prompt 钩子"
                    );
                    assert!(
                        body.contains("--on-event fish_preexec"),
                        "{s}: 缺 preexec 钩子"
                    );
                    assert!(body.contains("133;C"), "{s}: 缺 C 标记");
                }
                other => panic!("{s} 应判为 Fish，得 {}", kind_of(&other)),
            }
        }
        // powershell / pwsh / pwsh-preview
        for s in [
            "powershell.exe",
            "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
            "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
            "pwsh-preview.exe",
        ] {
            match plan_shell_spawn(s, &d) {
                ShellSpawn::PowerShell { script, .. } => {
                    let body = std::fs::read_to_string(&script).unwrap();
                    assert!(body.contains("PSConsoleHostReadLine"), "{s}: 缺读行钩子");
                    assert!(body.contains("133;D;"), "{s}: 缺 D 标记");
                }
                other => panic!("{s} 应判为 PowerShell，得 {}", kind_of(&other)),
            }
        }
        // 未支持族：Plain（core 侧靠 shell_integration_hint=false 立即如实拒绝）
        for s in [
            "cmd.exe",
            "C:\\Windows\\System32\\wsl.exe",
            "/bin/dash",
            "ksh",
        ] {
            match plan_shell_spawn(s, &d) {
                ShellSpawn::Plain { program } => assert_eq!(program, s),
                other => panic!("{s} 应判为 Plain，得 {}", kind_of(&other)),
            }
        }
    }

    /// 启动参数与注入文件路径的引号/斜杠约定（Windows 路径统一正斜杠）。
    #[test]
    fn launch_args_and_paths() {
        // PowerShell：-Command 走二次解析，脚本路径单引号包裹、反斜杠转正斜杠
        let d = tmp();
        match plan_shell_spawn("pwsh.exe", &d) {
            ShellSpawn::PowerShell { script, .. } => {
                let arg = format!(". {}", ps_quote(&script_path(&script)));
                assert!(arg.starts_with(". '"), "{arg}");
                assert!(!arg.contains('\\'), "路径应转正斜杠：{arg}");
                assert!(arg.ends_with("integration.ps1'"), "{arg}");
            }
            other => panic!("pwsh 应判为 PowerShell，得 {}", kind_of(&other)),
        }
        // fish：source 单引号 + 反斜杠转义（路径无单引号时不含反斜杠）
        let d2 = tmp();
        match plan_shell_spawn("fish", &d2) {
            ShellSpawn::Fish { init, .. } => {
                let arg = format!("source {}", fish_quote(&script_path(&init)));
                assert!(arg.starts_with("source '"), "{arg}");
                assert!(!arg.contains('\\'), "路径应转正斜杠：{arg}");
            }
            other => panic!("fish 应判为 Fish，得 {}", kind_of(&other)),
        }
        // 单引号转义：PowerShell 翻倍、fish 加反斜杠
        assert_eq!(ps_quote("a'b"), "'a''b'");
        assert_eq!(fish_quote("a'\\b"), "'a\\'\\\\b'");
    }

    #[test]
    fn local_entry_hidden_covers_dotfiles_and_windows_attribute() {
        assert!(local_entry_hidden(".gitignore", None));

        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;

            let dir = tmp();
            let file = dir.join("desktop.ini");
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .attributes(FILE_ATTRIBUTE_HIDDEN)
                .open(&file)
                .unwrap();
            let md = std::fs::symlink_metadata(&file).unwrap();
            assert!(local_entry_hidden("desktop.ini", Some(&md)));
            std::fs::remove_file(file).unwrap();
        }
    }

    fn kind_of(p: &ShellSpawn) -> &'static str {
        match p {
            ShellSpawn::Bash { .. } => "Bash",
            ShellSpawn::Zsh { .. } => "Zsh",
            ShellSpawn::Fish { .. } => "Fish",
            ShellSpawn::PowerShell { .. } => "PowerShell",
            ShellSpawn::Plain { .. } => "Plain",
        }
    }
}

#[cfg(test)]
mod restore_tests {
    use super::valid_restore_dir;

    #[test]
    fn restored_cwd_must_be_an_existing_local_directory() {
        let base =
            std::env::temp_dir().join(format!("tinyssh restore ' $ {}", uuid::Uuid::new_v4()));
        let dir = base.to_str().unwrap();
        assert!(!valid_restore_dir(dir));
        std::fs::create_dir(&base).unwrap();
        assert!(valid_restore_dir(dir));
        assert!(!valid_restore_dir("."));
        assert!(!valid_restore_dir("//server/share"));
        assert!(!valid_restore_dir(r"\\server\share"));
        assert!(!valid_restore_dir(&format!("{dir}\n")));
        std::fs::remove_dir(&base).unwrap();
    }
}
