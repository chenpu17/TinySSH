use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use remote_daemon::ipc::default_runtime_dir;
use remote_daemon::manager::DaemonConfig;
use remote_daemon::{run_bridge_splice, run_daemon};
use remote_protocol::{MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR, PROTOCOL_MAJOR};

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(subcmd) = args.first().map(String::as_str) else {
        eprintln!("usage: tinyssh-sessiond <version|daemon|bridge> [--runtime-dir <dir>]");
        return ExitCode::from(2);
    };

    match subcmd {
        "version" | "--version" | "-V" => {
            println!(
                "tinyssh-sessiond {} protocol={PROTOCOL_MAJOR} range={MIN_SUPPORTED_MAJOR}..={MAX_SUPPORTED_MAJOR}",
                env!("CARGO_PKG_VERSION")
            );
            ExitCode::SUCCESS
        }
        "daemon" => {
            let (runtime_dir, idle_secs) = match parse_daemon_args(&args[1..]) {
                Ok(v) => v,
                Err(msg) => {
                    eprintln!("tinyssh-sessiond daemon: {msg}");
                    return ExitCode::from(2);
                }
            };
            let idle = idle_secs.map(Duration::from_secs);
            let config = DaemonConfig::default();
            #[cfg(debug_assertions)]
            let mut config = config;
            #[cfg(debug_assertions)]
            if let Ok(sh) = std::env::var("TINYSSH_SESSIOND_TEST_SHELL") {
                if !sh.is_empty() {
                    config.shell_override = Some((sh, vec![]));
                }
            }
            if let Err(e) = run_daemon(&runtime_dir, config, idle).await {
                eprintln!("tinyssh-sessiond daemon error: {e}");
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        "bridge" => {
            let (runtime_dir, autospawn) = match parse_bridge_args(&args[1..]) {
                Ok(v) => v,
                Err(msg) => {
                    eprintln!("tinyssh-sessiond bridge: {msg}");
                    return ExitCode::from(2);
                }
            };
            let stdin = tokio::io::stdin();
            let stdout = tokio::io::stdout();
            if let Err(e) = run_bridge_splice(&runtime_dir, autospawn, stdin, stdout).await {
                eprintln!("tinyssh-sessiond bridge error: {e}");
                return ExitCode::FAILURE;
            }
            ExitCode::SUCCESS
        }
        other => {
            eprintln!("unknown subcommand: {other}");
            ExitCode::from(2)
        }
    }
}

fn parse_daemon_args(args: &[String]) -> Result<(PathBuf, Option<u64>), String> {
    let mut runtime_dir: Option<PathBuf> = None;
    let mut idle_secs: Option<u64> = Some(300);
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--runtime-dir" => {
                i += 1;
                let v = args.get(i).ok_or("--runtime-dir requires a path")?;
                runtime_dir = Some(PathBuf::from(v));
            }
            "--idle-timeout-secs" => {
                i += 1;
                let v = args.get(i).ok_or("--idle-timeout-secs requires seconds")?;
                let parsed: u64 = v.parse().map_err(|_| "invalid --idle-timeout-secs")?;
                idle_secs = if parsed == 0 { None } else { Some(parsed) };
            }
            other => return Err(format!("unknown flag: {other}")),
        }
        i += 1;
    }
    let dir = match runtime_dir {
        Some(d) => d,
        None => default_runtime_dir().map_err(|e| e.to_string())?,
    };
    Ok((dir, idle_secs))
}

fn parse_bridge_args(args: &[String]) -> Result<(PathBuf, bool), String> {
    let mut runtime_dir: Option<PathBuf> = None;
    let mut autospawn = true;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--runtime-dir" => {
                i += 1;
                let v = args.get(i).ok_or("--runtime-dir requires a path")?;
                runtime_dir = Some(PathBuf::from(v));
            }
            "--no-autospawn" => {
                autospawn = false;
            }
            other => return Err(format!("unknown flag: {other}")),
        }
        i += 1;
    }
    let dir = match runtime_dir {
        Some(d) => d,
        None => default_runtime_dir().map_err(|e| e.to_string())?,
    };
    Ok((dir, autospawn))
}
