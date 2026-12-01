//! tmux 视图模型：主视图与 tmux 的关系按**事实**管理。
//!
//! 一个终端会话（标签）的主视图，对 tmux 服务器而言是**一个客户端**——tty 等于主
//! 通道 PTY 的 tty 的那个。此前「主视图接着哪个会话」是一份先于事实写下的记录
//! （命令发出前就置位），再靠数会话上的客户端数去猜归属：同一主机的两个标签共用
//! 一个 tmux 服务器时，「切换」会指挥到**别的标签的客户端**（标签 1 新建会话，
//! 被切走的却是标签 2），陈旧的记录也永远对不上。
//!
//! 三条不变量：
//!
//! 1. **客户端身份**：[`TmuxView::tty`] 是主 PTY 的 tty（登录探针带回，或首次接入
//!    经因果差分学到）。身份已知时，接入/切换/分离/对账一律只认这个客户端——绝不
//!    指挥别的客户端（别的标签、别处终端）。
//! 2. **记录跟随事实**：[`TmuxView::session`] 只在服务器确认「我的客户端落在该会话
//!    上」之后才置位；下发与确认之间只占 [`TmuxView::pending`]（不是事实，只供其它
//!    标签做跨视图防呆）。每次探针（会话清单 + 客户端清单）后按事实校正。
//! 3. **绑定属于视图**：[`TmuxView::bound`] 是本视图上一次接着的会话，跨重连存活，
//!    是自动恢复现场的唯一依据——没有绑定的视图不会被自动接到任何会话上。
//!
//! 身份未知（主机关了 Shell 集成、远端没有 `tty`、探针还没回来）时退回旧启发式：
//! 按记录判在不在 tmux 里、数会话上的客户端。启发式只在别无证据时使用，并在首次
//! 成功接入/切换后经因果差分把身份学出来（见 `SessionManager::tmux_attach`）。
//!
//! 本文件只有数据与纯函数；改动 [`TmuxView`] 的流程在 `lib.rs` 的 tmux 段。

use std::time::Instant;

/// 主视图接着（或接着过）的 tmux 会话：名字随改名跟随；`id`（`$N`，空=拿不到）与
/// 来源纪元 `server_pid`（tmux 服务器 pid，0=未知）用来认「还是不是同一个会话」。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TmuxBinding {
    pub name: String,
    pub id: String,
    pub server_pid: u32,
}

impl TmuxBinding {
    pub fn named(name: &str) -> Self {
        Self {
            name: name.to_string(),
            id: String::new(),
            server_pid: 0,
        }
    }

    /// 两个绑定是否指向同一会话。id 都在手按 id 认（纪元不同=服务器重启过，id 已
    /// 从头重排，同号是别的会话，不可信）；任一侧没有 id 退化按名。
    pub fn is_same(&self, other: &TmuxBinding) -> bool {
        let epoch_ok =
            self.server_pid == 0 || other.server_pid == 0 || self.server_pid == other.server_pid;
        if !self.id.is_empty() && !other.id.is_empty() {
            self.id == other.id && epoch_ok
        } else {
            self.name == other.name
        }
    }
}

/// 主视图的 tmux 关系。一个临界区管一份事实的不同侧面——此前五个字段各带一把锁，
/// 读写靠人工约定的加锁顺序，读到半新半旧是常态（名字换了 id 没换）。
#[derive(Debug, Default)]
pub struct TmuxView {
    /// 本视图 tmux 客户端的身份：主 PTY 的 tty（去掉 `/dev/` 前缀；None=未知）。
    pub tty: Option<String>,
    /// 本视图此刻接着的会话名（事实记录；None=主 PTY 在 shell 里）。
    pub session: Option<String>,
    /// 上面会话的不可变 id（`$N`；None=拿不到，退化按名认）。
    pub session_id: Option<String>,
    /// 上面 id 的来源纪元（tmux 服务器 pid，0=未知）。
    pub server_pid: u32,
    /// 上次下发接入/切换并落账的时刻。身份未知时对账靠它判「是否已稳定」。
    pub issued_at: Option<Instant>,
    /// 零客户端双拍确认臂（仅身份未知的启发式对账使用）。
    pub zero_arm: bool,
    /// 本视图上一次接着的会话——跨重连存活，自动恢复现场的唯一依据。
    pub bound: Option<TmuxBinding>,
    /// 已下发、服务器尚未确认的目标（在途预占；不进 [`Self::session`]）。
    pub pending: Option<TmuxBinding>,
    /// 绑定是否「待恢复」。连接更替时还留着绑定就置位：此后探针看到「我没有客户
    /// 端」是重连后的常态（还没接回去），不能据此清绑定。恢复有了结论（视图落到
    /// 某个会话上 / 目标已不在 / 恢复计划已交付）、用户显式分离、或用户不等恢复
    /// 自己开始在本视图里敲键（[`Self::user_takes_over`]）即清除——之后「我的客户
    /// 端没了」才代表用户自己离开了 tmux（C-b d），绑定随记录一起清。
    ///
    /// 恢复被规则拒绝（同一主机的另一个标签正看着那个会话）**不是**结论：现场仍
    /// 欠着，标记与绑定都保留——对方放手后下一次恢复照常接回；用户不等了、自己
    /// 敲键，仍由 [`Self::user_takes_over`] 收掉。
    pub restore_due: bool,
}

impl TmuxView {
    /// 当下接着的会话。
    pub fn attached(&self) -> Option<TmuxBinding> {
        self.session.as_deref().map(|name| TmuxBinding {
            name: name.to_string(),
            id: self.session_id.clone().unwrap_or_default(),
            server_pid: self.server_pid,
        })
    }

    /// 落「接着 target」：服务器已确认，或（身份未知时）按启发式记下。绑定同步，
    /// 待恢复标记结束（恢复就是为了落到一个会话上）。
    pub fn set_attached(&mut self, target: &TmuxBinding) {
        self.session = Some(target.name.clone());
        self.session_id = (!target.id.is_empty()).then(|| target.id.clone());
        self.server_pid = target.server_pid;
        self.issued_at = Some(Instant::now());
        self.zero_arm = false;
        self.pending = None;
        self.bound = Some(target.clone());
        self.restore_due = false;
    }

    /// 只清事实记录（不碰绑定）。调用方要表达「视图回到了 shell」用
    /// [`Self::seen_in_shell`]——绑定去留的规则在那里，不要绕开。
    pub fn clear_attached(&mut self) {
        self.session = None;
        self.session_id = None;
        self.server_pid = 0;
        self.issued_at = None;
        self.zero_arm = false;
        self.pending = None;
    }

    /// 探针证实本视图回到了 shell（清单里没有我的客户端 / 启发式记录被证伪）：
    /// 清记录；绑定一并清，**除非绑定正待恢复**——重连后、接回去之前，「我没有
    /// 客户端」是常态，此时清绑定会让恢复流程在自己的探针阶段把依据清掉。
    pub fn seen_in_shell(&mut self) {
        self.clear_attached();
        if !self.restore_due {
            self.bound = None;
        }
    }

    /// 显式离开 tmux（用户关掉这个视图）：记录与绑定一并清。绑定留着会把用户
    /// 已经关掉的视图在下次重连时又接回去。
    pub fn detach(&mut self) {
        self.clear_attached();
        self.bound = None;
        self.restore_due = false;
    }

    /// 连接更替（重连成功，新 shell 已起）：旧 PTY 的 tty 不再是我们的客户端身份，
    /// 「此刻接着什么」的记录与在途预占一并作废。绑定原样保留并标记待恢复——
    /// 能留到此刻的绑定，说明断线那一刻视图仍接着它（或上一次恢复还没有结论）；
    /// 用户在本连接内自己离开过 tmux 的，探针早已连绑定一起清掉（seen_in_shell）。
    pub fn new_connection(&mut self) {
        self.restore_due = self.bound.is_some();
        self.tty = None;
        self.clear_attached();
    }

    /// 重连后用户在本视图里敲键，而恢复还没轮到（待恢复标记仍在 = 本连接内没有
    /// 下发过任何接入）：这一轮连接用户自己接管了视图，不再等恢复——待恢复结束，
    /// 绑定一并清。否则「仅重连」之后用户一直在 shell 里干活，这条绑定会带着
    /// 「待恢复」标记活过整段连接（探针看见「我在 shell 里」也不敢清），下次断线
    /// 横幅照样把它当现场。用户之后自己 `tmux attach` 的，下次探针按事实重新落账。
    pub fn user_takes_over(&mut self) {
        if self.restore_due {
            self.restore_due = false;
            self.bound = None;
        }
    }

    /// 本视图是否占着 target（已确认，或接入在途）。
    pub fn holds(&self, target: &TmuxBinding) -> bool {
        self.attached().is_some_and(|b| b.is_same(target))
            || self.pending.as_ref().is_some_and(|p| p.is_same(target))
    }

    /// 别的标签做跨标签防呆时看：本视图是否真的占着 target。在途预占恒算（短暂
    /// 的既成事实）；已落的记录只在身份已知时算——身份未知的记录只是启发式假设，
    /// 可能是残留，拦在别人面前就是误拦（且可能永远拦：会话上有别处终端的客户端
    /// 时假设清不掉）。
    pub fn occupies(&self, target: &TmuxBinding) -> bool {
        self.pending.as_ref().is_some_and(|p| p.is_same(target))
            || (self.tty.is_some() && self.attached().is_some_and(|b| b.is_same(target)))
    }
}

/// `list-clients` 回包里的一个客户端（**全部**客户端，不按会话过滤）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TmuxClient {
    /// 客户端 tty（去掉 `/dev/` 前缀；空=该 tmux 不提供 `#{client_tty}`）。
    pub tty: String,
    /// 客户端名（tmux 默认取 tty 路径）——`switch-client -c` / `detach-client -t`
    /// 的寻址键，来自 tmux 回包，精确。
    pub name: String,
    /// 所接会话的 id（`$N`；空=拿不到）。
    pub session_id: String,
    /// 所接会话的当下名字。
    pub session_name: String,
}

impl TmuxClient {
    pub fn binding(&self) -> TmuxBinding {
        TmuxBinding {
            name: self.session_name.clone(),
            id: self.session_id.clone(),
            server_pid: 0,
        }
    }
}

/// 客户端清单的格式串。行标记 `client:`——tmux 会话名不许含 `:`，客户端行不可能
/// 与会话行（`名|窗口|附着|id|pid`）混淆，探针把两条命令的输出拼在一起也认得出。
/// 名字放最后：会话名可含 `|`，从左切四刀即可完整保留。
pub const TMUX_CLIENTS_MARK: &str = "client:";
pub const TMUX_CLIENTS_FMT: &str =
    "client:|#{client_tty}|#{client_name}|#{session_id}|#{session_name}";

/// 读全部客户端的命令（单命令形态：fish/csh 的 login shell 也认）。
pub fn list_clients_cmd() -> String {
    format!("tmux list-clients -F '{TMUX_CLIENTS_FMT}'")
}

/// 解析 `list-clients` 回包。返回 None = **身份不可用**——有客户端却全无 tty 段
/// （该 tmux 不提供 `#{client_tty}`）。这种快照绝不能读成「本视图没有客户端」，
/// 否则会对着已在 tmux 里的主 PTY 再注入一次 attach。
pub fn parse_tmux_clients(out: &str) -> Option<Vec<TmuxClient>> {
    let mut clients = Vec::new();
    for line in out.lines() {
        let line = line.trim_end_matches('\r');
        // 行标记连同其后的分隔符一起剥（`client:|`），否则第一段恒为空、全体客户端的
        // tty 都读成「无 tty 段」——身份永远不可用
        let Some(rest) = line
            .strip_prefix(TMUX_CLIENTS_MARK)
            .and_then(|r| r.strip_prefix('|'))
        else {
            continue;
        };
        let mut it = rest.splitn(4, '|');
        let (Some(tty), Some(name), Some(id), Some(sess)) =
            (it.next(), it.next(), it.next(), it.next())
        else {
            continue;
        };
        if name.trim().is_empty() {
            continue; // 没有客户端名就无法寻址：当不存在
        }
        clients.push(TmuxClient {
            tty: tty_key(tty).to_string(),
            name: name.trim().to_string(),
            session_id: id.trim().to_string(),
            session_name: sess.trim().to_string(),
        });
    }
    if clients.iter().any(|c| c.tty.is_empty()) {
        return None;
    }
    Some(clients)
}

/// tty 归一：去掉 `/dev/` 前缀（`pts/3` 与 `/dev/pts/3` 是同一个 tty——探针带回
/// 全路径，tmux 寻址客户端时两种写法也都认）。
pub fn tty_key(s: &str) -> &str {
    let s = s.trim();
    s.strip_prefix("/dev/").unwrap_or(s)
}

/// 探针带回的 tty 形状闸：必须是设备路径（`/dev/pts/3`、`/dev/ttys001`），字符集
/// 限定在路径字符——回显残片、`not a tty` 之类的输出一律不认。返回归一后的键。
pub fn probe_tty(s: &str) -> Option<String> {
    let s = s.trim();
    let key = tty_key(s);
    (s.starts_with('/')
        && !key.is_empty()
        && key.len() <= 64
        && key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"/._-".contains(&c)))
    .then(|| key.to_string())
}

/// 在客户端清单里定位本视图的客户端。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locate<'a> {
    /// 身份已知：Some=找到（恰好一个），None=本视图此刻没有客户端（在 shell 里）。
    Known(Option<&'a TmuxClient>),
    /// 身份不可用：本视图没有 tty、清单不带 tty，或同一 tty 命中多个客户端。
    Unknown,
}

pub fn locate<'a>(clients: &'a [TmuxClient], tty: Option<&str>) -> Locate<'a> {
    let Some(my) = tty else {
        return Locate::Unknown;
    };
    let mut hit = clients.iter().filter(|c| c.tty == my);
    match (hit.next(), hit.next()) {
        (Some(c), None) => Locate::Known(Some(c)),
        (None, _) => Locate::Known(None),
        _ => Locate::Unknown,
    }
}

/// 接入决策（纯函数）：身份已知时，「怎么让本视图落到目标上」只取决于**我的客户
/// 端此刻在哪**，与记录写了什么无关。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachMove<'a> {
    /// 已经在目标上：无事可做。
    There,
    /// 我的客户端在别的会话上：指挥**它**切过去（服务器同步执行，零字节进窗格）。
    Switch(&'a TmuxClient),
    /// 我没有客户端：主 PTY 在 shell 里，注入首次 attach。
    Inject,
}

pub fn plan_attach<'a>(mine: Option<&'a TmuxClient>, target: &TmuxBinding) -> AttachMove<'a> {
    match mine {
        Some(c) if c.binding().is_same(target) => AttachMove::There,
        Some(c) => AttachMove::Switch(c),
        None => AttachMove::Inject,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn client(tty: &str, name: &str, id: &str, sess: &str) -> TmuxClient {
        TmuxClient {
            tty: tty.into(),
            name: name.into(),
            session_id: id.into(),
            session_name: sess.into(),
        }
    }

    #[test]
    fn clients_parse_keeps_pipes_in_session_name_and_normalizes_tty() {
        let out =
            "client:|/dev/pts/3|/dev/pts/3|$1|work\r\nclient:|/dev/ttys001|/dev/ttys001|$4|a|b\r\n";
        let c = parse_tmux_clients(out).unwrap();
        assert_eq!(c.len(), 2);
        assert_eq!(c[0], client("pts/3", "/dev/pts/3", "$1", "work"));
        assert_eq!(
            c[1],
            client("ttys001", "/dev/ttys001", "$4", "a|b"),
            "会话名含 | 完整保留"
        );
        assert!(
            parse_tmux_clients("").unwrap().is_empty(),
            "零客户端是合法快照"
        );
        assert!(
            parse_tmux_clients("tmux next-3.5\nwork|2|1|$1|4242\n")
                .unwrap()
                .is_empty(),
            "探针的其它行不认"
        );
    }

    #[test]
    fn clients_without_tty_field_make_identity_unusable() {
        // 老 tmux 不认 #{client_tty}：段为空 → 整份快照不可用于身份判定
        assert_eq!(parse_tmux_clients("client:||/dev/pts/3|$1|work\n"), None);
        // 没有客户端时即便格式不支持也无歧义
        assert!(
            parse_tmux_clients("client:|||\n").unwrap().is_empty(),
            "无名行丢弃"
        );
    }

    #[test]
    fn locate_is_exact_on_tty() {
        let clients = vec![
            client("pts/3", "/dev/pts/3", "$1", "work"),
            client("pts/9", "/dev/pts/9", "$2", "logs"),
        ];
        assert_eq!(
            locate(&clients, Some("pts/3")),
            Locate::Known(Some(&clients[0]))
        );
        assert_eq!(
            locate(&clients, Some("pts/7")),
            Locate::Known(None),
            "没有我的客户端 = 在 shell 里"
        );
        assert_eq!(
            locate(&clients, Some("3")),
            Locate::Known(None),
            "不做 basename 匹配"
        );
        assert_eq!(locate(&clients, None), Locate::Unknown);
        assert_eq!(locate(&[], Some("pts/3")), Locate::Known(None));
        let dup = vec![
            client("pts/3", "a", "$1", "work"),
            client("pts/3", "b", "$2", "logs"),
        ];
        assert_eq!(
            locate(&dup, Some("pts/3")),
            Locate::Unknown,
            "同一 tty 两个客户端：歧义"
        );
    }

    #[test]
    fn attach_plan_follows_my_client_only() {
        let target = TmuxBinding {
            name: "new".into(),
            id: "$5".into(),
            server_pid: 4242,
        };
        let there = client("pts/3", "/dev/pts/3", "$5", "renamed-new");
        let elsewhere = client("pts/3", "/dev/pts/3", "$1", "work");
        assert_eq!(
            plan_attach(Some(&there), &target),
            AttachMove::There,
            "改名后仍按 id 认出已在目标上"
        );
        assert_eq!(
            plan_attach(Some(&elsewhere), &target),
            AttachMove::Switch(&elsewhere)
        );
        assert_eq!(plan_attach(None, &target), AttachMove::Inject);
        // 别的标签的客户端在目标上，与我的决策无关
        let _other_tab = client("pts/9", "/dev/pts/9", "$5", "new");
        assert_eq!(plan_attach(None, &target), AttachMove::Inject);
    }

    #[test]
    fn binding_identity_prefers_id_within_epoch() {
        let a = TmuxBinding {
            name: "work".into(),
            id: "$1".into(),
            server_pid: 4242,
        };
        let same_other_name = TmuxBinding {
            name: "work-old".into(),
            id: "$1".into(),
            server_pid: 4242,
        };
        let same_name_other_id = TmuxBinding {
            name: "work".into(),
            id: "$2".into(),
            server_pid: 4242,
        };
        let rebooted = TmuxBinding {
            name: "work".into(),
            id: "$1".into(),
            server_pid: 9999,
        };
        let by_name = TmuxBinding::named("work");
        let by_other_name = TmuxBinding::named("logs");
        assert!(a.is_same(&same_other_name), "改名不换 id：同一会话");
        assert!(
            !a.is_same(&same_name_other_id),
            "id 不同即别的会话，同名也不算"
        );
        assert!(!a.is_same(&rebooted), "跨纪元同 id 是别的会话");
        assert!(a.is_same(&by_name), "一侧无 id：退化按名");
        assert!(!a.is_same(&by_other_name));
        assert!(TmuxBinding::named("logs").is_same(&TmuxBinding::named("logs")));
    }

    #[test]
    fn view_holds_counts_pending_but_pending_is_not_a_fact() {
        let mut v = TmuxView::default();
        let target = TmuxBinding {
            name: "new".into(),
            id: "$5".into(),
            server_pid: 4242,
        };
        v.pending = Some(target.clone());
        assert!(v.holds(&target), "在途预占对其它标签的防呆可见");
        assert_eq!(v.attached(), None, "在途不是事实");
        v.set_attached(&target);
        assert!(v.holds(&target) && v.pending.is_none());
        assert_eq!(v.bound.as_ref(), Some(&target));
        assert!(!v.restore_due, "落到了会话上：恢复这件事结束");
        v.detach();
        assert_eq!(
            (v.attached(), v.bound.clone()),
            (None, None),
            "显式离开：记录与绑定一并清"
        );
    }

    #[test]
    fn binding_survives_reconnect_only_while_restore_is_due() {
        let target = TmuxBinding::named("work");
        // 断线那一刻仍接着：绑定保留并标记待恢复，身份与记录作废
        let mut v = TmuxView::default();
        v.tty = Some("pts/3".into());
        v.set_attached(&target);
        v.new_connection();
        assert_eq!(v.bound.as_ref(), Some(&target));
        assert!(v.restore_due);
        assert_eq!((v.tty.clone(), v.attached()), (None, None));
        // 重连后、接回去之前探针说「我没有客户端」：这是常态，绑定不能被清
        //（恢复流程自己就先探针后读绑定）
        v.seen_in_shell();
        assert_eq!(v.attached(), None);
        assert_eq!(
            v.bound.as_ref(),
            Some(&target),
            "待恢复期间的「在 shell 里」不清绑定"
        );
        // 本连接内没恢复就又断了：绑定仍保留，下次重连继续
        v.new_connection();
        assert_eq!(v.bound.as_ref(), Some(&target));
        assert!(v.restore_due);
        // 接回去了：恢复结束；之后用户自己离开（C-b d）= 断线前是 shell，没有现场
        v.tty = Some("pts/4".into());
        v.set_attached(&TmuxBinding {
            name: "renamed".into(),
            ..target.clone()
        });
        assert!(!v.restore_due);
        v.seen_in_shell();
        assert_eq!((v.attached(), v.bound.clone()), (None, None));
        v.new_connection();
        assert!(!v.restore_due, "没有绑定就没有待恢复");
        // 从没接着过 tmux 的视图：无从恢复，也不会被接到任何会话上
        let mut fresh = TmuxView::default();
        fresh.new_connection();
        assert_eq!(fresh.bound, None);
    }

    #[test]
    fn typing_user_takes_over_and_retires_the_suspended_scene() {
        let mut v = TmuxView::default();
        v.set_attached(&TmuxBinding::named("work"));
        v.new_connection();
        assert!(v.restore_due);
        // 用户不等恢复，自己开始敲键：这一轮连接不恢复，绑定作废
        v.user_takes_over();
        assert_eq!((v.restore_due, v.bound.clone()), (false, None));
        // 不在待恢复期（视图正接着会话、或根本没绑定）：敲键不改变任何事实
        let mut live = TmuxView::default();
        live.set_attached(&TmuxBinding::named("work"));
        live.user_takes_over();
        assert_eq!(live.bound.as_ref().map(|b| b.name.as_str()), Some("work"));
        assert_eq!(live.attached().map(|b| b.name), Some("work".into()));
        let mut fresh = TmuxView::default();
        fresh.user_takes_over();
        assert_eq!((fresh.restore_due, fresh.bound.clone()), (false, None));
        // 只清一次：之后探针看见「我在 shell 里」按普通规则走，不会复活绑定
        v.seen_in_shell();
        assert_eq!(v.bound, None);
    }

    #[test]
    fn occupies_counts_pending_always_but_record_only_with_identity() {
        let mut v = TmuxView::default();
        let target = TmuxBinding::named("work");
        v.set_attached(&target);
        assert!(v.holds(&target), "本视图自己的两路视图防呆认假设记录");
        assert!(!v.occupies(&target), "别的标签不被一份假设拦住");
        v.tty = Some("pts/3".into());
        assert!(v.occupies(&target), "身份已知：记录是事实");
        v.tty = None;
        v.clear_attached();
        v.pending = Some(target.clone());
        assert!(v.occupies(&target), "在途预占恒算");
    }

    #[test]
    fn probe_tty_gate() {
        assert_eq!(probe_tty("/dev/pts/3").as_deref(), Some("pts/3"));
        assert_eq!(probe_tty(" /dev/ttys001 ").as_deref(), Some("ttys001"));
        assert_eq!(probe_tty("/dev/tty1").as_deref(), Some("tty1"));
        assert_eq!(probe_tty("not a tty"), None);
        assert_eq!(probe_tty(""), None);
        assert_eq!(probe_tty("pts/3"), None, "探针输出必须是全路径");
        assert_eq!(probe_tty("/dev/pts/3; rm -rf /"), None);
        assert_eq!(probe_tty(&format!("/dev/{}", "a".repeat(80))), None);
    }
}
