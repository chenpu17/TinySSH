//! tinyssh CLI：装配核心 + 人工侧操作（主机/凭据/会话/Vault 备份恢复）。

use anyhow::{bail, Result};
use clap::{Parser, Subcommand};
use core_session::{ssh_integration_snippet, SessionManager};
use session_api::*;
use std::io::Write as _;
use std::sync::Arc;

#[derive(Parser)]
#[command(name = "tinyssh", version, about = "TinySSH — 原生 SSH 客户端 CLI")]
struct Cli {
    /// 数据库路径（正式版 ~/.tinyssh/tinyssh.db，Beta 版 ~/.tinyssh-beta/tinyssh.db）
    #[arg(long, global = true)]
    db: Option<String>,

    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// 主机管理
    Host {
        #[command(subcommand)]
        cmd: HostCmd,
    },
    /// 凭据管理
    Identity {
        #[command(subcommand)]
        cmd: IdentityCmd,
    },
    /// 本地/SSH 会话快速操作
    Session {
        #[command(subcommand)]
        cmd: SessionCmd,
    },
    /// 库备份 / 恢复 / 版本（需独占写锁，故不与其他子命令并发）
    Vault {
        #[command(subcommand)]
        cmd: VaultCmd,
    },
}

#[derive(Subcommand)]
enum VaultCmd {
    /// 导出库快照（升级后要回退到旧版本前，务必先备份）
    Backup { out: String },
    /// 从备份恢复（目标库须无其他实例占用；来源版本不得高于本程序）
    Restore { from: String },
    /// 打印库 schema 版本与本程序支持版本（只读探测，不迁移）
    Version,
}

#[derive(Subcommand)]
enum HostCmd {
    Add {
        #[arg(required_unless_present = "from_ssh_config")]
        name: Option<String>,
        #[arg(required_unless_present = "from_ssh_config")]
        address: Option<String>,
        #[arg(long, default_value_t = 22)]
        port: u16,
        #[arg(long, required_unless_present = "from_ssh_config")]
        username: Option<String>,
        /// 使用本机 SSH Agent
        #[arg(long, conflicts_with_all = ["password", "password_stdin", "identity"])]
        agent: bool,
        /// 使用凭据库里已有的私钥 ID
        #[arg(long, conflicts_with_all = ["password", "password_stdin"])]
        identity: Option<String>,
        /// 命令行参数可能被其他进程看到，自动化建议使用 --password-stdin
        #[arg(long)]
        password: Option<String>,
        /// 从管道读取一行口令，保留首尾空格
        #[arg(long, conflicts_with_all = ["password", "from_ssh_config"])]
        password_stdin: bool,
        /// 跳板机（ProxyJump）：引用既有主机条目的 id 或名称（复用其凭据/TOFU）
        #[arg(long)]
        jump: Option<String>,
        /// 导入 ~/.ssh/config
        #[arg(long, conflicts_with_all = ["name", "address", "username", "port", "password", "agent", "identity", "jump"])]
        from_ssh_config: bool,
    },
    List,
}

#[derive(Subcommand)]
enum IdentityCmd {
    List,
    /// 删除凭据（被存活主机引用时拒绝并列出主机名，DF8.4）
    Delete {
        id: String,
    },
}

#[derive(Subcommand)]
enum SessionCmd {
    /// 建本地会话并进入交互
    Local,
    /// 建立 SSH 会话
    Ssh { host_id: String },
}

fn db_path(cli: &Cli) -> Result<std::path::PathBuf> {
    match &cli.db {
        Some(p) => Ok(std::path::PathBuf::from(p)),
        None => {
            // TINYSSH_DB 与 GUI 进程同语义（T43 复验 A2：自定义 DB 下 CLI 签发的
            // token 要能被 GUI 内嵌端点解析到，两前端必须读同一个环境变量）
            if let Ok(p) = std::env::var("TINYSSH_DB") {
                return Ok(std::path::PathBuf::from(p));
            }
            let home = dirs::home_dir().ok_or_else(|| anyhow::anyhow!("找不到用户目录"))?;
            let path = tinyssh_vault::desktop::default_db(&home)?;
            std::fs::create_dir_all(path.parent().unwrap())?;
            Ok(path)
        }
    }
}

fn human() -> Actor {
    Actor::Human
}

/// R44（§10.2 回退演练）：库的备份 / 恢复 / 版本查询。
/// 全部走 `tinyssh_vault` 的写锁路径——同一库若有实例在跑则拒绝，避免与运行中进程抢写。
fn vault_cmd(db: &std::path::Path, cmd: VaultCmd) -> Result<()> {
    match cmd {
        VaultCmd::Backup { out } => {
            let out = std::path::PathBuf::from(out);
            tinyssh_vault::backup_to(db, &out)?;
            let v = tinyssh_vault::read_schema_version(db)?;
            println!(
                "已导出备份：{}（schema 版本 {}）",
                out.display(),
                v.map(|x| x.to_string()).unwrap_or_else(|| "?".into())
            );
            Ok(())
        }
        VaultCmd::Restore { from } => {
            let from = std::path::PathBuf::from(from);
            let had_db = db.exists();
            // R44 审核 N-1（CLI 半边）：**不要**在此预探测原始 `from`——`read_schema_version`
            // 只读打开 WAL 库也会在来源旁建 `-shm`/`-wal`（往用户备份旁塞文件；来源在只读
            // 介质上还会直接失败）。来源版本改由 `restore_from` 在私有副本上读出并返回。
            let src_v = tinyssh_vault::restore_from(db, &from)?;
            // 迁移已在 `restore_from` 内于替换目标库**之前**完成（在快照上试迁移到链尾）。
            // 此处再打开一次是**冗余校验**：确认恢复结果确实能被本程序正常打开。
            drop(SessionManager::open(db)?);
            let now = tinyssh_vault::read_schema_version(db)?;
            println!("已从 {} 恢复到 {}", from.display(), db.display());
            if had_db {
                println!(
                    "恢复前的库已留安全副本：{}",
                    tinyssh_vault::pre_restore_backup_path(db).display()
                );
            }
            if let Some(a) = now {
                if a != src_v {
                    println!("schema 版本：{src_v} → {a}（已迁移到本程序支持的版本）");
                }
            }
            Ok(())
        }
        VaultCmd::Version => {
            match tinyssh_vault::read_schema_version(db)? {
                Some(v) => println!(
                    "库 {}：schema 版本 {v}（本程序支持 {}）",
                    db.display(),
                    tinyssh_vault::SCHEMA_VERSION
                ),
                None => println!("库 {}：不存在（尚未创建）", db.display()),
            }
            Ok(())
        }
    }
}

#[tokio::main(flavor = "multi_thread")]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .init();
    let cli = Cli::parse();
    let db = db_path(&cli)?;

    // R44（§10.2）：vault 子命令需**独占写锁**，而 `SessionManager::open` 会先取锁
    // （同进程对同一库再取 flock 会失败）。故必须在打开 manager **之前**分派。
    let auto_sync = tinyssh_vault::desktop::beta_channel()
        && cli.db.is_none()
        && std::env::var_os("TINYSSH_DB").is_none();
    if let Cmd::Vault { cmd } = cli.cmd {
        return vault_cmd(&db, cmd);
    }

    let m = SessionManager::open(&db)?;
    if auto_sync {
        let source = db
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join(".tinyssh/tinyssh.db");
        match m.center.vault.sync_stable(&source) {
            Ok(Some(report)) => {
                if report.conflicts > 0 {
                    eprintln!("保留 Beta 本地主机配置，跳过 {} 项", report.conflicts);
                }
                if report.needs_password > 0 {
                    eprintln!("{} 台主机需要在 Beta 中重新填写密码", report.needs_password);
                }
            }
            Err(_) => eprintln!("正式版主机同步失败，已保留 Beta 数据。请检查主密钥和数据库版本。"),
            _ => {}
        }
    }
    // KI-071：CLI 是无头进程——主机指纹确认卡没有任何消费者（`approval` 子命令
    // 只管危险命令，且同库同进程独占），不登记「有人在看」的话 TOFU 门会空等
    // 审批超时（120s）才报「确认超时」。登记为无观察者：门立刻失败并提示先去
    // GUI 信任该主机。GUI（src-tauri）不调用本方法，保持默认 true。
    m.set_human_observer(false);

    match cli.cmd {
        Cmd::Host { cmd } => host_cmd(m, cmd).await,
        Cmd::Identity { cmd } => identity_cmd(m, cmd).await,
        Cmd::Session { cmd } => session_cmd(m, cmd).await,
        // 已在上面提前分派（需在取写锁前执行）
        Cmd::Vault { .. } => unreachable!("vault 子命令应在打开 SessionManager 之前返回"),
    }
}

fn read_password(mut input: impl std::io::BufRead) -> Result<String> {
    let mut line = String::new();
    input.read_line(&mut line)?;
    if line.ends_with('\n') {
        line.pop();
        if line.ends_with('\r') {
            line.pop();
        }
    }
    if line.is_empty() {
        bail!("标准输入未提供口令");
    }
    Ok(line)
}

async fn host_cmd(m: Arc<SessionManager>, cmd: HostCmd) -> Result<()> {
    match cmd {
        HostCmd::Add {
            name,
            address,
            port,
            username,
            password,
            password_stdin,
            agent,
            identity,
            jump,
            from_ssh_config,
        } => {
            if from_ssh_config {
                import_ssh_config(&m).await?;
                return Ok(());
            }
            let (Some(name), Some(address), Some(username)) = (name, address, username) else {
                bail!("请提供主机名称、地址和 --username");
            };
            let auth = if agent {
                AuthDraft::Agent
            } else if let Some(identity_id) = identity {
                if !m
                    .center
                    .vault
                    .list_identities()?
                    .iter()
                    .any(|i| i.id == identity_id && !matches!(i.kind, IdentityKind::Password))
                {
                    bail!("请指定凭据库中已有的私钥 ID");
                }
                AuthDraft::Key { identity_id }
            } else {
                let password = if password_stdin {
                    use std::io::IsTerminal;
                    let input = std::io::stdin();
                    if input.is_terminal() {
                        bail!("请通过管道传入口令，避免在终端中回显");
                    }
                    read_password(input.lock())?
                } else if let Some(p) = password {
                    p
                } else {
                    bail!("请提供 --password-stdin、--password、--agent、--identity 或 --from-ssh-config");
                };
                AuthDraft::Password { password }
            };
            // ProxyJump：跳板按 id 或名称解析到既有主机条目（复用其凭据/TOFU）
            let jump_host_id = match jump {
                Some(j) => {
                    let hosts = m.list_hosts(&human()).await?;
                    match hosts.into_iter().find(|h| h.id == j || h.name == j) {
                        Some(h) => Some(h.id),
                        None => bail!("跳板主机不存在（{j}）——先 host add，或用已有主机的名称引用"),
                    }
                }
                None => None,
            };
            let id = m
                .upsert_host(
                    &human(),
                    HostDraft {
                        id: None,
                        name,
                        address,
                        port: Some(port),
                        username,
                        auth,
                        tags: vec![],
                        charset: Default::default(),
                        shell_integration: None,
                        jump_host_id,
                        startup_command: None,
                    },
                )
                .await?;
            println!("host {id} added");
            Ok(())
        }
        HostCmd::List => {
            for h in m.list_hosts(&human()).await? {
                // T34：指纹列（"-" = 信任未建立）——信任可查证在 CLI 同样成立
                println!(
                    "{}\t{}\t{}@{}:{}\t{}\t{:?}",
                    h.id,
                    h.name,
                    h.username,
                    h.address,
                    h.port,
                    h.fingerprint.as_deref().unwrap_or("-"),
                    h.tags
                );
            }
            Ok(())
        }
    }
}

async fn identity_cmd(m: Arc<SessionManager>, cmd: IdentityCmd) -> Result<()> {
    match cmd {
        IdentityCmd::List => {
            for i in m.list_identities(&human()).await? {
                println!("{}\t{}\t{:?}\t{}", i.id, i.label, i.kind, i.fingerprint);
            }
            Ok(())
        }
        IdentityCmd::Delete { id } => {
            // DF8.4：引用检查在核心（delete_identity 返回 IdentityInUse），
            // CLI 与 GUI 同行为——不绕过、不提示强删
            match m.delete_identity(&human(), id.clone()).await {
                Ok(()) => {
                    println!("identity {id} deleted");
                    Ok(())
                }
                Err(Error::IdentityInUse { host_names }) => bail!(
                    "identity {id} 正在被主机引用: {}——先编辑或删除相关主机再删除",
                    host_names.join(", ")
                ),
                Err(e) => Err(e.into()),
            }
        }
    }
}

async fn import_ssh_config(m: &Arc<SessionManager>) -> Result<()> {
    // 解析/对账/身份落库都在 core-session（与 GUI 导入面板同一实现）
    let preview = m.ssh_config_preview(None).await?;
    // C7：默认只导可直接导入且不重复的条目；重复/阻断跳过并明示原因
    let names: Vec<String> = preview
        .iter()
        .filter(|p| p.directly_importable && !p.already_imported)
        .map(|p| p.name.clone())
        .collect();
    let blocked = preview.iter().filter(|p| !p.directly_importable).count();
    let dup = preview.iter().filter(|p| p.already_imported).count();
    let outcomes = m.ssh_config_import(&human(), None, &names, false).await;
    let mut ok = 0;
    for o in &outcomes {
        match (&o.host_id, &o.error, &o.skipped_reason) {
            (Some(_), _, _) => ok += 1,
            (None, Some(e), _) => println!("  ✕ {}: {e}", o.name),
            (None, None, Some(r)) => println!("  ↷ {}: 跳过（{r:?}）", o.name),
            _ => {}
        }
    }
    println!(
        "imported {ok}/{} hosts from ~/.ssh/config（阻断 {blocked} 条、重复 {dup} 条未导入——GUI 导入面板可转手工表单/显式覆盖）",
        preview.len()
    );
    Ok(())
}

async fn session_cmd(m: Arc<SessionManager>, cmd: SessionCmd) -> Result<()> {
    match cmd {
        SessionCmd::Local | SessionCmd::Ssh { .. } => {
            let host_id = match cmd {
                SessionCmd::Local => "local".into(),
                SessionCmd::Ssh { host_id } => host_id,
            };
            let sid = m
                .create_session(&human(), CreateSessionReq { host_id })
                .await?;
            println!("session {sid} created. 交互模式：输入命令执行；/exit 退出");
            let result = command_loop(&m, &sid).await;
            let closed = m.close_session(&human(), sid).await;
            result?;
            closed?;
            Ok(())
        }
    }
}

// Line-oriented exec: do not subscribe to PTY output without a consumer.
async fn command_loop(m: &SessionManager, sid: &SessionId) -> Result<()> {
    use std::io::BufRead;
    let stdin = std::io::stdin();
    print!("{}", m.read_screen(&human(), sid.clone()).await?.text);
    loop {
        let mut line = String::new();
        std::io::stdout().flush()?;
        if stdin.lock().read_line(&mut line)? == 0 {
            break;
        }
        let t = line.trim_end();
        match t {
            "/exit" => break,
            "" => continue,
            cmd_line => {
                let r = m
                    .exec(&human(), sid.clone(), cmd_line, ExecOpts::default())
                    .await?;
                print!("{}", r.stdout);
                if !r.stderr.is_empty() {
                    print!("{}", r.stderr);
                }
            }
        }
    }
    Ok(())
}

/// 供 --print-integration 调试使用。
#[allow(dead_code)]
fn _print_integration() {
    println!("{}", ssh_integration_snippet());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn piped_password_preserves_spaces_and_rejects_empty_input() {
        for s in [" a ", " a \n", " a \r\n", " a \nnext"] {
            assert_eq!(read_password(s.as_bytes()).unwrap(), " a ");
        }
        for s in ["", "\n", "\r\n"] {
            assert!(read_password(s.as_bytes()).is_err());
        }
    }

    #[test]
    fn host_import_and_auth_sources() {
        let base = ["tinyssh", "host", "add"];
        assert!(Cli::try_parse_from(base.into_iter().chain(["--from-ssh-config"])).is_ok());
        assert!(Cli::try_parse_from(base).is_err());
        let target = ["tinyssh", "host", "add", "n", "h", "--username", "u"];
        assert!(Cli::try_parse_from(target.into_iter().chain(["--agent"])).is_ok());
        assert!(Cli::try_parse_from(target.into_iter().chain(["--identity", "id"])).is_ok());
        assert!(
            Cli::try_parse_from(target.into_iter().chain(["--agent", "--password-stdin"])).is_err()
        );
    }

    #[test]
    fn password_source_is_explicit() {
        let args = [
            "tinyssh",
            "host",
            "add",
            "demo",
            "localhost",
            "--username",
            "ops",
            "--password-stdin",
        ];
        assert!(Cli::try_parse_from(args).is_ok());
        assert!(Cli::try_parse_from(args.into_iter().chain(["--password", "x"])).is_err());
        assert!(Cli::try_parse_from(args.into_iter().chain(["--from-ssh-config"])).is_err());
    }
}
