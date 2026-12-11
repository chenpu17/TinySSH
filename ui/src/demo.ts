// 浏览器演示模式的 invoke shim。**与真实后端语义对齐是硬要求**——本仓库三次
// UI 走查被 shim 伪影误导（全局输出串台、接管不翻 chip、审批状态小写掩住
// PascalCase 契约断点），浏览器走查发现的问题必须先对照本文件甄别。
// T27 对齐项：按会话隔离输出与 screen（真实 subscribe_output 按 sid 订阅）、
// set_control 翻转该会话控制权并作废其待审批、审计随操作动态追加、
// ssh_config 预览/导入、TOFU 指纹门（create_session 内挂起等决定，与真实
// 后端同构，拒绝走 HostKeyRejected）、未知命令显式报错（不再静默 null）。

import { apiError } from "./adapter/errors";
import { normalizeTmuxSessionName } from "./tmux-session-name";
// 版本号直连 package.json（与 app-data 的 APP_VERSION 同一来源）而非导入 app-data：
// app-data→bridge→demo 已成链，再反向导入会闭出 demo→app-data→bridge→demo 模块环
import { version as pkgVersion } from "../package.json";
import type { AttachOutput, DebugSubscriptions, ResyncOutput, ScreenCheckpoint, SessionStateEvent } from "./adapter/wire";
type Handler = (data: Uint8Array) => void;

/** R41（§6.1/§6.6）连接详情要展示的连接时身份——地址/端口/用户/认证/指纹/编码。 */
type DemoHostSnap = {
  name: string; address: string; port: number; username: string;
  auth_type: string; fingerprint: string | null; charset: "utf-8" | "gbk";
};

/** demo 主机域（hosts 列表与十七轮快速连接注册表共用形态）。 */
type DemoHost = {
  id: string; name: string; address: string; port: number; username: string;
  auth_type: string; fingerprint?: string; charset?: "utf-8" | "gbk";
  tags?: string[]; ident_id?: string | null; shell_integration?: boolean;
  /** ProxyJump：跳板主机 id（引用既有主机条目）；缺省 = 直连。 */
  jump_host_id?: string | null;
  /** tmux 联动：连接成功后自动执行一次的启动命令；缺省/空 = 未设置。 */
  startup_command?: string | null;
};

/** tmux 联动：远端 tmux 状态（真实 session_api::TmuxStatus 同形状）。 */
type DemoTmux = {
  available: boolean; version: string | null;
  // id=不可变会话标识（$N，改名不换）——改名跟随对账按它认，demo 单对象原子改
  sessions: { name: string; windows: number; attached: number; id: string;
    /** 大屏输入演示态（tmux_wall_input）：wallIn=输入行（回显中），wallOut=已提交屏行 */
    wallIn?: string; wallOut?: string;
    /** pane 贴格子演示态（tmux_wall_fit）：fit 后的 pane 可见行数（列数不进
     *  快照形状——capture 行按内容裁尾，列只影响 applyFit 的宽向度量） */
    wallRows?: number;
    /** 首次 fit 前的原样（关墙恢复交还用；restore 后清空=下次 fit 重新留存） */
    wallOrig?: { cols: number; rows: number } }[];
};

/** tmux 面板格子镜像：out=格子输出缓冲（订阅即整段补放——真实核心是积压接走，
 * demo 无持久 client 进程，整段补放等价于 attach 首屏重绘）。 */
type DemoPane = {
  pane_id: number; tmux_session: string; alive: boolean;
  out: string; handlers: PaneHandler[];
  cols: number; rows: number; line: string; sawPrefix?: boolean;
  /** C-b $ 后的 (rename-session) 提示符态：后续键入进名字行，回车提交改名 */
  renaming?: boolean;
};
/** 格子订阅回调：字节帧，或流终结信号 "eof"（真实 tmux_pane_subscribe 同契约）。 */
type PaneHandler = (data: Uint8Array | "eof") => void;

/** 演示面板上限（真实核心 handle.rs PANE_MAX 同值）。 */
const DEMO_PANE_MAX = 5;

function panePush(p: DemoPane, text: string) {
  p.out += text;
  if (p.out.length > 64 * 1024) p.out = p.out.slice(-32 * 1024);
  const raw = encoder.encode(text);
  for (const h of p.handlers) h(raw);
}

/** 格子在核心侧被摘除（关格/远端结束/重建换装/会话关闭）：订阅方收流终结信号。 */
function paneEnd(p: DemoPane) {
  for (const h of p.handlers) h("eof");
  p.handlers = [];
}

/** 格子首屏（attach 重绘的演示替身）：标题行 + 假提示符。 */
function paneBanner(name: string, rebuilt: boolean): string {
  const tag = rebuilt ? "重连后原位重建" : "独立通道";
  return `\x1b[2J\x1b[H\x1b[1;36m[演示] tmux -u attach -t '=${name}'\x1b[0m（面板窗格 · ${tag}）\r\n${name}@demo:~$ `;
}

/** 大屏快照文本合成（fixture）：**复刻真实抓取形状**（2026-11-04 适配轮教训
 * ——真实 capture-pane 恒带 `-S -40`，产物=40 行历史 + 当前屏 ≈64 行；此前的
 * 3-4 行小快照让裁切/适配类 bug 在 demo 天然不可见，spec 全绿是假绿）。形状：
 * 40 行 history + 当前屏 24 行（tmux 默认 80×24，wallOut 提交行滚进屏区尾部、
 * 输入行恒末行）。快照与输入补拍共用一份——输入返回的「新帧」就是下一次节拍
 * 快照会拍到的内容。 */
const DEMO_WALL_ROWS = 24;
function demoWallSnap(ent: { name: string; wallIn?: string; wallOut?: string; wallRows?: number }): string {
  const hist: string[] = [];
  for (let i = 1; i <= 40; i++) hist.push(`history line ${i}`);
  const screen: string[] = [
    `ops@demo:~$ tail -f job.log`,
    `11:02:14 INFO heartbeat ok`,
    `[演示] ${ent.name} 当前屏快照`,
  ];
  for (const l of (ent.wallOut ?? "").split("\n")) if (l) screen.push(l);
  if (ent.wallIn) screen.push(`[输入中] ${ent.wallIn}`);
  // 屏区恒 rows 行（tmux pane 高度恒定：提交行把更早屏行滚出去，空屏也是真
  // 行；wall_fit 贴格子后 pane 高度=格子预算，wallRows 镜像之）+ 历史 40 行
  // 恒在，与真实 capture -S -40 全量产物同形状；rows 字段交给前端做「当前屏
  // 完整」约束。
  const rows = ent.wallRows ?? DEMO_WALL_ROWS;
  while (screen.length < rows) screen.unshift(" ");
  return [...hist, ...screen.slice(-rows)].join("\n");
}

/** 重连成功后的面板重建镜像（真实核心 reinject 尾 spawn_pane_rebuild）：死格按
 * 原顺序原位换新 pane_id；远端会话已不在探测清单 → 摘除（真实侧 Gone 臂）。
 * 镜像口径：demo 的 fixture 清单就是「远端真相」，等价于真实侧的实时 has-session——
 * 模拟主机重启要先用 demo_tmux_fixture 清掉会话；真实侧「无法判定→保留+退避重试」
 * 的 Transient 臂 demo 不模拟（该臂由核心 pane_tests 覆盖）。 */
function demoRebuildPanes(s: DemoSession) {
  const names = new Set((s.tmux?.sessions ?? []).map((x) => x.name));
  const next: DemoPane[] = [];
  for (const p of s.panes ?? []) {
    if (p.alive) { next.push(p); continue; }
    paneEnd(p);
    if (!names.has(p.tmux_session)) continue;
    s.pane_seq = (s.pane_seq ?? 0) + 1;
    next.push({ pane_id: s.pane_seq, tmux_session: p.tmux_session, alive: true, out: paneBanner(p.tmux_session, true), handlers: [], cols: p.cols, rows: p.rows, line: "" });
  }
  s.panes = next;
}

/** 连接更替（重连成功，新 shell 已起）：镜像核心 `TmuxView::new_connection`——新
 * shell 里没有本视图的 tmux 客户端，「此刻接着什么」的记录作废；断线那一刻仍接着
 * 的会话留作恢复现场的依据（绑定）并标记待恢复。三个重连成功点（手动重连 / 自动
 * 重连成功 / tmux_restore 内部的重连）都走这里。 */
function demoTmuxNewConnection(s: DemoSession) {
  if (s.kind !== "ssh") return;
  s.tmux_restore_due = !!s.tmux_bound;
  s.tmux_attached = null;
}

/** 跨标签防呆（镜像核心 `tmux_cross_tab_conflict`）：同一主机的另一个活着的标签此刻
 * 是否正在看这个会话（主视图，或面板格）。返回占用处所（给拒绝文案用），没人为 null。 */
function demoTmuxViewedElsewhere(s: DemoSession, name: string): "main" | "pane" | null {
  for (const o of demoState.sessions) {
    if (o.id === s.id || o.kind !== "ssh" || o.host_id !== s.host_id) continue;
    if (o.state !== "Connected" && o.state !== "Reconfirming") continue;
    if (o.tmux_attached === name) return "main";
    if ((o.panes ?? []).some((p) => p.alive && p.tmux_session === name)) return "pane";
  }
  return null;
}

const DEMO_TMUX_CROSS_TAB_WHERE: Record<"main" | "pane", string> = {
  main: "正由同一主机的另一个标签的主视图查看",
  pane: "已在同一主机的另一个标签的面板窗格中",
};

/** 新认领的准入（镜像核心 `tmux_admission_why`）：本标签的面板格里已有它，或同一主机
 *  的别的活着标签正看着它 → 给用户看的拒绝文案；null = 放行。恢复现场的规划期预检
 *  （tmux_restore）与接入下发前的复查（tmux_attach）共用同一份规则。 */
function demoTmuxAdmission(s: DemoSession, name: string): string | null {
  if ((s.panes ?? []).some((p) => p.tmux_session === name)) {
    return `会话 ${name} 已在面板窗格中——同一会话不做两路视图（演示）`;
  }
  const elsewhere = demoTmuxViewedElsewhere(s, name);
  return elsewhere ? `会话 ${name} ${DEMO_TMUX_CROSS_TAB_WHERE[elsewhere]}——同一会话不做两路视图（演示）` : null;
}

/** 同一主机的标签共用一个 tmux 服务器（镜像真实：`list-sessions` 是服务器级清单，不是
 *  「本标签的会话」——谁建的会话、谁改的名，别的标签下一次探测就看得到；同一会话也
 *  只有一份）。demo 的清单对象挂在会话上（预置 fixture 与 demo_tmux_fixture 都按会话
 *  给），这里让同主机活着的会话引用**同一份对象**：自己有就用自己的，别的标签有就
 *  共用它的（此时 fresh 不用），都没有才按 fresh 建。只在同主机的标签共存期间共享
 *  ——最后一个标签关掉后服务器状态不留（demo 不模拟「会话在服务器上继续跑」，与
 *  既有 fixture 口径一致）。 */
function demoTmuxServer(s: DemoSession, fresh: () => DemoTmux): DemoTmux {
  if (s.tmux) return s.tmux;
  const shared = demoState.sessions.find((o) => o !== s && o.host_id === s.host_id && o.tmux)?.tmux;
  return (s.tmux = shared ?? fresh());
}
/** demo 主机出厂的 tmux 服务器形状：tmux 3.2a，work + logs 两个会话（真实侧开格按名
 *  现场解析服务器会话，不依赖探针清单——首次探测拿到双会话，恢复开格多格不至于错判 Gone）。 */
const demoTmuxFactory = (): DemoTmux => ({
  available: true, version: "3.2a",
  sessions: [{ name: "work", windows: 1, attached: 0, id: "$1" }, { name: "logs", windows: 1, attached: 0, id: "$2" }],
});

/** 重连后用户在本视图里敲键而恢复还没轮到：镜像核心 `TmuxView::user_takes_over`——
 * 这一轮连接不恢复，绑定作废（否则「仅重连」之后用户一直在 shell 里干活，这条绑定
 * 会带着待恢复标记活过整段连接，下次断线横幅照样把它当现场）。 */
function demoTmuxUserTakesOver(s: DemoSession) {
  if (s.kind !== "ssh" || !s.tmux_restore_due) return;
  s.tmux_restore_due = false;
  s.tmux_bound = null;
}

type DemoSession = {
  id: string; host_id: string; host_name: string; kind: string;
  state: string; control_owner: "Human" | "Agent";
  created_at: string;
  // R41（§6.1/§6.6）：连接**当时**的主机身份快照——主机配置此后被编辑/删除都不影响
  // 连接详情（真实侧即 SessionHandle 持有的构造期 Host 副本，非按 host_id 回查现配置）。
  host_snapshot: DemoHostSnap;
  goal: string | null;   // R9 任务目标/交接留言（随会话存亡，与真实 SessionHandle.goal 对齐）
  /** KI-103：标签自定名（前端 tabNames 经 set_tab_name 同步而来；真实 SessionHandle.tab_name
   * 同语义——随退出快照带走、恢复回填。null/缺省=未改名，展示退回 host_name）。 */
  tab_name?: string | null;
  /** 本地终端建会话时选的 shell 路径（仅 local；真实 SessionHandle.local_shell 同语义——
   * 前端工作空间存档按标签记它，恢复时原样新开。null/缺省=默认解析）。 */
  local_shell?: string | null;
  /** 视图身份（前端经 set_view_id 同步；真实 SessionHandle.view_id 同语义——随退出
   *  快照带走、恢复按 id 对齐面板。null/缺省=未下发，恢复退回结构签名认领）。 */
  view_id?: string | null;
  // R42（§6.7）：是否曾被 Agent 持有控制权（人类建会话恒 false；委托/交还后 true，
  // 接管不抹掉历史）——UI 据此区分「交给 Agent」与「交还 Agent」入口措辞。
  ever_agent_owned: boolean;
  /** 十八轮：会话日志记录中（demo 内存态；真实核心落 data/logs）。 */
  logging?: boolean;
  /** tmux 联动：最近探测的远端 tmux 状态（SSH 会话下发；真实 SessionHandle.tmux 同语义——
   * 探测失败保留上次结果，断线横幅展示的是断线前仍在运行的清单）。 */
  tmux?: DemoTmux | null;
  /** tmux 视图模型（镜像核心 TmuxView，见 crates/core-session/src/tmux_view.rs）——三个
   * 字段是同一份事实的三个侧面，同一主机的多个标签各记各的（它们共用一个 tmux 服务器）：
   *  - tmux_attached：主视图**此刻**接着的会话（事实记录：接入被服务器确认后才置位）。
   *    断线期间保留作休眠快照，重连成功即清（新 shell 里没有本视图的客户端）。
   *  - tmux_bound：本视图上一次接着的会话——属于**这个视图**而不是主机，跨重连存活，
   *    是「恢复现场」自动接回的唯一依据；用户显式分离、或重连后不等恢复自己开始敲键
   *    即作废。
   *  - tmux_restore_due：绑定待恢复（重连成功时置位；恢复有了结论 / 用户敲键 / 显式
   *    分离时清除）。
   * 此前只有 tmux_attached 且再挂一律 switch-client；「上次接入」另由前端按主机记
   * 一条——同主机两个标签共用一份，是串标签的源头。 */
  tmux_attached?: string | null;
  tmux_bound?: string | null;
  tmux_restore_due?: boolean;
  /** tmux 面板（一标签多 tmux 会话）：附加交互通道格子镜像（真实核心 SessionHandle.panes
   * + pane_wishlist 同语义：掉线保留 alive=false，重连按清单原位换新 pane_id）。 */
  panes?: DemoPane[];
  pane_seq?: number;
  // 控制权/目标变迁（与真实 SessionHandle.transitions 对齐：简报「控制权」fact 取最近 3 条按序展示）。
  // ts 统一 ISO-UTC——简报侧转本地渲染（与真实 brief.rs 修复后口径一致，防时区伪影）
  transitions: { ts: string; what: string }[];
  out: string;             // 会话私有输出缓冲（read_screen 回放 + 订阅增量同源）
  handlers: Handler[];
  // C10 订阅恢复（R11）：seq 单调计数 + 原始字节重放环 + 活跃订阅身份
  seq: number;
  ring: { seq: number; data: Uint8Array }[];
  subs: Set<string>;
  /** KI-148：最近一次输出的时刻（Date.now 口径；真实核心 SessionHandle.last_output_ms
   *  同语义）。初值 = 建连——「建连算一次活动」；pushTo 每出一帧刷新，不看有没有订阅者。 */
  lastOutAt: number;
  // 端口转发（T42 FR-8）：spec 为外部标签枚举（Local/Remote/Dynamic），wire 同口径；
  // demo 无法真实监听端口——仅做注册表状态演示，state 恒 "Listening"
  forwards: { id: string; spec: Record<string, Record<string, unknown>>; state: string; error: string | null }[];
};
type DemoEvent = {
  seq: number; ts: string; actor_kind: "human" | "agent";
  agent_id: string | null; action: string; command: string | null;
  session_id?: string | null; payload_json?: Record<string, unknown>;
};
type DemoApproval = {
  id: string; session_id: string; agent_id: string;
  command: string; edited_command: string | null;
  status: string; segment_report: { segment: string; verdict: string }[];
  // 后端同款声明（T44 复核中-2）：exec 卡 true（可编辑后批准），转发/传输卡 false
  editable: boolean;
  // R42（§6.7）：核心自算的破坏性提示（target_summary(cmd) 同款口径），随卡下发
  target_summary: string;
};
type PendingKey = {
  pk: {
    id: string; host_id: string; host_name: string; address: string; port: number;
    issue: "FirstSeen" | "Changed"; fingerprint: string; previous_fingerprint: string | null;
    created_at: string; attempt_id?: string | null;
    /** ProxyJump：该门挂在跳板机上（「第N跳」）；缺省 = 目标主机自身门。 */
    jump_note?: string | null;
  };
  resolve: (ok: boolean) => void;
};

const demoState = {
  owner: "Agent" as "Human" | "Agent",
  // 便携自更新轮：`?autoupdater` 场景旗标（见下方设置块）
  autoupdaterFake: false,
  // R42（§6.7/D11）：已登记 Agent（真实核心 vault.list_agents）。mcp_status 由此投影，
  // issue_agent 追加——登记**不**转移任何会话控制权。`?fresh` 置空以复现「新装未启用」态。
  agents: [{ id: "opencode", label: "opencode（演示）" }] as { id: string; label: string }[],
  // ② 自主模式授权表（demo 镜像；真实核心只存内存、重启即失效）
  autonomy: new Set<string>(),
  // ④ 记录审计样本（demo 镜像；真实核心是按天加密落盘的 records-*.jsonl.enc，
  // 写入侧已脱敏）。新→旧排列，覆盖三类动作与主要终态，供时间线/筛选/导出走查。
  records: [
    {
      seq: 5, ts: new Date(Date.now() - 4 * 60e3).toISOString(), kind: "exec",
      session_id: "s-demo-0001", agent_id: "opencode",
      summary: "kubectl get pods -n prod", status: "ok", exit_code: 0,
      duration_ms: 1240, output_excerpt: "NAME READY STATUS …\nweb-7d9 1/1 Running",
      meta: { mode: "Reuse" },
    },
    {
      seq: 4, ts: new Date(Date.now() - 22 * 60e3).toISOString(), kind: "transfer",
      session_id: "s-demo-0001", agent_id: "opencode",
      summary: "upload C:\\work\\report.pdf → /srv/www/report.pdf", status: "ok",
      exit_code: null, duration_ms: 8600, output_excerpt: null,
      meta: { transfer: "t-demo-1" },
    },
    {
      seq: 3, ts: new Date(Date.now() - 51 * 60e3).toISOString(), kind: "exec",
      session_id: "s-demo-0001", agent_id: "opencode",
      summary: "systemctl restart nginx", status: "denied", exit_code: null,
      duration_ms: null, output_excerpt: null, meta: {},
    },
    {
      seq: 2, ts: new Date(Date.now() - 75 * 60e3).toISOString(), kind: "forward",
      session_id: "s-demo-0001", agent_id: null,
      summary: "forward 127.0.0.1:8443 → 10.0.0.5:443", status: "ok",
      exit_code: null, duration_ms: null, output_excerpt: null, meta: {},
    },
    {
      seq: 1, ts: new Date(Date.now() - 110 * 60e3).toISOString(), kind: "exec",
      session_id: "s-demo-0001", agent_id: "opencode",
      summary: "rm -rf /var/lib/old-builds", status: "dangerous", exit_code: null,
      duration_ms: null, output_excerpt: null, meta: {},
    },
    // ⑥⑨ 翻页/时间筛选样本：250 条 = 5 多态 + 185 近端（约 2~5.4h 前）+ 60 远端
    // （约 48h 前，被「近 24 小时」档砍掉）——下拉最小档 200：全部时间 200 满页出
    // 「加载更早」→ 翻到底撤钮；近 24 小时剩 190 行无钮。
    ...Array.from({ length: 185 }, (_, i) => ({
      seq: 300 - i,
      ts: new Date(Date.now() - (130 + i) * 60e3).toISOString(),
      kind: "exec" as const,
      session_id: "s-demo-0001",
      agent_id: "opencode",
      summary: `df -h /srv/data${i + 1}`,
      status: "ok",
      exit_code: 0,
      duration_ms: 100 + i,
      output_excerpt: null,
      meta: {},
    })),
    ...Array.from({ length: 60 }, (_, i) => ({
      seq: 100 - i,
      ts: new Date(Date.now() - (48 * 60 + i) * 60e3).toISOString(),
      kind: "exec" as const,
      session_id: "s-demo-0001",
      agent_id: "opencode",
      summary: `echo archive-${i + 1}`,
      status: "ok",
      exit_code: 0,
      duration_ms: 5,
      output_excerpt: null,
      meta: {},
    })),
  ] as import("./adapter/wire").ActionRecord[],
  // C9（R43）：协作启用态（真实核心 vault.settings['collab.enabled']）。新装默认关闭
  // （无自动 MCP 监听），旧版升级保留开启。generation 随每次启用/停用 +1（停用封口
  // 后旧请求按代际核对）。`?fresh` 置 false 复现「新装未启用」。
  collabEnabled: true,
  collabGeneration: 1,
  // C9（R43）：`?disablefailed` 复现「停用未收敛」态（真实核心：端点未在时限内确认
  // 停止 → DisableFailed，admission 仍封闭）。此态下核心拒绝重新启用，须先重试收敛。
  collabFailed: false,
  // 主机列表首载失败复现：`?failhosts` 让 list_hosts 前 2 次调用失败（StrictMode
  // 首装 effect 双跑 = 两次），之后恢复——验证主机栏错误态与「重试」路径。
  // 真实面：IPC/核心瞬时失败；demo 不伪造持久故障。
  failHostsCalls: 0,
  // 输出订阅瞬时失败复现：demo_fail_subscribe 预置次数；验证前端撤销半建终端、
  // 释放 WebGL 并允许重试。真实面对应 subscribe_output 的 IPC/核心失败。
  failSubscribeCalls: 0,
  // 建连失败复现：demo_fail_connect 按主机预置剩余次数，建连 attempt 落 Failed
  //（不建会话，先于指纹/双因素门）。真实面对应主机不可达/认证失败——恢复事务的
  // 部分失败路径用它造现场。
  failConnectHosts: new Map<string, number>(),
  // R26（§6.4）：每会话最近一条状态事件（session_state_feed 轮询面；真实核心走
  // session-state 事件通道——C1 connection-event/demo 轮询双路的同款镜像）
  stateEvents: new Map<string, SessionStateEvent>(),
  // 十轮：settings 进程内存储（get_setting/set_setting 契约对齐）
  settings: new Map<string, string>(),
  // C4（R30）C02 判别钩子：预置 sftp_list 慢响应（path 命中即延迟 ms）
  sftpSlow: null as { path: string; ms: number } | null,
  // #74 操作目标冻结判别钩子：下一次 sftp_resolve_path 命中该路径先延迟（一次性）——
  // 供「晚到的旧 resolve 不得覆盖新导航」的意图代际判别（旧码必红）
  sftpResolveSlow: null as { path: string; ms: number } | null,
  // #74 选择器慢响应（一次性）：目录选择器在途时切会话，批量下载仍须投原会话
  pickSlowMs: 0,
  // GitHub 加星：演示域默认没有本机 gh；spec 用 demo_github_state 预置
  // ready/starred 等状态，覆盖成功与失败路径（替换后各 case 只读这里）
  githubStatus: "gh_missing" as "ready" | "gh_missing" | "gh_unauthenticated" | "gh_unavailable",
  githubStar: { status: "gh_missing", message: null as string | null } as
    { status: "starred" | "gh_missing" | "gh_unauthenticated" | "failed"; message: string | null },
  // #29 文件管理：删除/重命名/新建文件夹的改动叠加层。demo 目录树每次 sftp_list
  // 重建，故改动记在这里由 demoSftpTree() 统一套用——与真实后端「改动落盘后重列
  // 可见」同语义。
  sftpDeleted: [] as string[],
  sftpRenamed: [] as { from: string; to: string }[],
  // 新建的文件夹：创建时的路径 + 当时已有的改名/删除条数。只有其后发生的改名/
  // 删除才作用到它（目录被改名后原路径重建的，不随那次旧改名迁走）。
  sftpMkdirs: [] as { path: string; ren: number; del: number }[],
  // C5（R32）演示传输注册表（创建倒序；真实核心同契约）
  transfers: [] as DemoTransfer[],
  // C6/R33（§353-355）原生选择器模拟：demo 域无真实对话框，由探针经 demo_pick_result
  // 预置返回值（null=走默认桩，模拟用户取消/直接确认）
  pickResult: null as string[] | null,
  saveResult: null as string | null,
  // R33 判别钩子：session_brief cwd 覆写（undefined=未覆写走默认；null=模拟 shell
  // 集成未上报无可信 cwd——§354「没有可信 cwd」分支在 demo 域的可达面）
  briefCwdOverride: undefined as string | null | undefined,
  // R40（§6.6/D02）判别钩子：预置「端口占用」集合——start_forward 命中即回
  // forward_listen_failed{field:"listen"}（demo 无真实监听，故以钩子模拟冲突）
  forwardConflictPorts: new Set<number>(),
  // C8 主机元数据（DF8.2）：收藏/最近连接，演示态内存域（真实核心在 host_metadata 表）
  hostMeta: new Map<string, { favorite: boolean; last_connected_at: string | null }>(),
  // R21 凭据基础管理：演示态凭据域（真实核心在 vault identities 表）+ 主机→凭据绑定
  //（真实 HostDraft.auth Key 携带 identity_id，demo 同语义存 ident_id）
  identities: [] as { id: string; label: string; kind: string; fingerprint: string }[],
  // 十七轮「快速连接」：内存态快速主机（quick-demo-* 前缀）——不进 hosts 列表
  //（主机栏/最近连接天然不含），应用生命周期内可重连，与真实核心同边界
  quickHosts: new Map<string, DemoHost>(),
  hosts: [
    { id: "local", name: "本机", address: "local", port: 0, username: "ops", auth_type: "Password" },
    { id: "h-prod1", name: "prod-1", address: "10.0.0.11", port: 22, username: "ops", auth_type: "Password", fingerprint: "SHA256:hVvBTD1MEAi8sdrrIXVLdpXH9SL8MKdHmZ6geX2U4YI" },
    { id: "h-prod2", name: "prod-2（演示连接失败）", address: "10.0.0.12", port: 22, username: "ops", auth_type: "Password" },
    { id: "h-otp1", name: "otp-1（演示 2FA）", address: "otp.demo", port: 22, username: "ops", auth_type: "Password" },
    // R21（§306）：echo=false 演示主机——验证码输入不回显（遮蔽断言面）
    { id: "h-otp2", name: "otp-2（演示 2FA 隐）", address: "otp2.demo", port: 22, username: "ops", auth_type: "Password" },
    // R26（R24-L5 指引面）：集成显式关的演示主机——命令框 Shell 模式拒绝 + Fresh 指引
    { id: "h-noint", name: "noint-1（无集成）", address: "noint.demo", port: 22, username: "ops", auth_type: "Password", shell_integration: false },
    { id: "h-staging1", name: "staging-1", address: "10.0.0.13", port: 22, username: "ops", auth_type: "Password" },
  ] as DemoHost[],
  // 本轮（最近连接右键）：会话历史表——对齐真实核心 vault sessions 表语义
  //（建连 INSERT，关闭只 UPDATE state 不删行）；list_recent_hosts 从这里派生。
  // 此前 demo 关会话即 splice，欢迎页「最近连接」在浏览器域永不可达（保真度缺口）。
  sessionHistory: [
    { host_id: "h-prod1", kind: "ssh", created_at: "2026-09-27T13:50:00Z" },
    { host_id: "h-staging1", kind: "ssh", created_at: "2026-09-27T13:40:00Z" },
  ] as { host_id: string; kind: string; created_at: string }[],
  // 预置标签的创建序保持 prod → staging；历史表 prod 的 13:50 是之后一次连接，
  // 因而「最近连接」仍 prod 优先（spec 28），与当前仍开着的会话不是同一条连接记录。
  sessions: [
    {
      id: "s-demo-0001", host_id: "h-prod1", host_name: "prod-1", kind: "ssh",
      state: "Connected", control_owner: "Agent", created_at: "2026-09-27T13:30:00Z",
      host_snapshot: { name: "prod-1", address: "10.0.0.11", port: 22, username: "ops", auth_type: "Password", fingerprint: "SHA256:hVvBTD1MEAi8sdrrIXVLdpXH9SL8MKdHmZ6geX2U4YI", charset: "utf-8" },
      goal: "把 /tmp/old-build 清理掉并重新打包 dist 到 /tmp/build.tgz",
      ever_agent_owned: true,
      transitions: [{ ts: "2026-09-27T14:02:11Z", what: "人类接管（交接前未开始的请求全部作废）" }],
      out: "ops@prod-1:~$ df -h\r\nFilesystem  Size  Used Avail Use% Mounted on\r\n/dev/vda1    40G   37G  3.1G  93% /\r\nops@prod-1:~$ ",
      handlers: [] as Handler[],
      seq: 0, ring: [], subs: new Set<string>(), lastOutAt: Date.now(),
      forwards: [],
      // tmux 联动 fixture：demo 主机出厂带 tmux 3.2a（真实侧建连后静默探测）
      tmux: { available: true, version: "3.2a", sessions: [{ name: "work", windows: 2, attached: 1, id: "$1" }] },
    },
    {
      id: "s-demo-0002", host_id: "h-staging1", host_name: "staging-1", kind: "ssh",
      state: "Disconnected", control_owner: "Agent", created_at: "2026-09-27T13:40:00Z",
      host_snapshot: { name: "staging-1", address: "10.0.0.13", port: 22, username: "ops", auth_type: "Password", fingerprint: null, charset: "utf-8" },
      goal: null,
      ever_agent_owned: true,
      transitions: [],
      out: "ops@staging-1:~$ ",
      handlers: [] as Handler[],
      seq: 0, ring: [], subs: new Set<string>(), lastOutAt: Date.now(),
      forwards: [],
      // tmux 联动 fixture：断线会话带两个会话——断线横幅内联挑选列表的走查面
      //（真实侧语义：探测失败保留上次结果，此处预置即「断线前仍在运行」的清单）
      tmux: { available: true, version: "3.2a", sessions: [{ name: "work", windows: 2, attached: 0, id: "$1" }, { name: "logs", windows: 1, attached: 0, id: "$2" }] },
    },
  ] as DemoSession[],
  approvals: [
    {
      id: "a-demo-1",
      session_id: "s-demo-0001",
      agent_id: "opencode",
      command: "rm -rf /tmp/old-build && tar czf /tmp/build.tgz dist/",
      edited_command: null,
      status: "pending",
      editable: true,
      target_summary: "删除文件/目录",
      segment_report: [
        { segment: "rm -rf /tmp/old-build", verdict: "pending: 未命中任何允许规则" },
        { segment: "tar czf /tmp/build.tgz dist/", verdict: "pending: 未命中任何允许规则" },
      ],
    },
    {
      id: "a-demo-2",
      session_id: "s-demo-0001",
      agent_id: "opencode",
      command: "docker system prune -f",
      edited_command: null,
      status: "pending",
      editable: true,
      target_summary: "容器操作",
      segment_report: [
        { segment: "docker system prune -f", verdict: "pending: 未命中任何允许规则" },
      ],
    },
    {
      // 已决样例：展示「最近处理」的作废态（接管作废旧请求）
      id: "a-demo-0",
      session_id: "s-demo-0002",
      agent_id: "opencode",
      command: "systemctl restart nginx",
      edited_command: null,
      status: "voided",
      editable: true,
      target_summary: "服务管理",
      segment_report: [],
    },
  ] as DemoApproval[],
  events: [
    // 重启后身份缓存尚未恢复的历史传输：活动记录应只显示一次短 id，两种异常终态入危险层级。
    { seq: 44, ts: "2026-09-27T14:02:26Z", actor_kind: "human", agent_id: null, action: "transfer_publish_blocked", command: null, session_id: "s-demo-history" },
    { seq: 43, ts: "2026-09-27T14:02:19Z", actor_kind: "human", agent_id: null, action: "transfer_interrupted", command: null, session_id: "s-demo-history" },
    { seq: 42, ts: "2026-09-27T14:02:11Z", actor_kind: "human", agent_id: null, action: "takeover", command: null, session_id: "s-demo-0001" },
    { seq: 41, ts: "2026-09-27T14:01:58Z", actor_kind: "agent", agent_id: "opencode", action: "approval_requested", command: "rm -rf /tmp/old-build", session_id: "s-demo-0001" },
    { seq: 40, ts: "2026-09-27T14:01:30Z", actor_kind: "agent", agent_id: "opencode", action: "exec", command: "df -h", session_id: "s-demo-0001" },
    { seq: 39, ts: "2026-09-27T14:01:02Z", actor_kind: "human", agent_id: null, action: "session_created", command: null, session_id: "s-demo-0001" },
  ] as DemoEvent[],
  pendingKeys: [] as PendingKey[],
  // 2FA 认证提示待决（路线图⑩演示）：挂起的 create_session 应答器按 id 索引
  pendingPrompts: [] as { item: { id: string; host_id?: string; host_name: string; name: string; instructions: string; prompt: string; echo: boolean; created_at: string; attempt_id?: string | null }; resolve: (answer: string | null) => void }[],
  // TOFU 已信任主机地址（种子信任 prod-1：走查点「连接」不弹指纹窗，与真实一致）
  trusted: new Set(["10.0.0.11"]),
  // C1 建连尝试（R19 demo 同契约）：attempt 表 + 已受理取消集合
  attempts: new Map<string, { info: import("./adapter/wire").AttemptInfo; hostId: string; actor: string }>(),
  cancelledAttempts: new Set<string>(),
};

/** ProxyJump 镜像：逐跳 TOFU——跳板先于目标挂卡（与真实门序一致），信任按
 * address 同口径共享。拒绝抛 HostKeyRejected；attemptId 供门卡归属
 * （begin_connection 传 attempt、create_session 无 attempt 传 null）。 */
async function jumpHopTofuMirror(
  hostId: string,
  attemptId: string | null,
  setPhase?: (p: import("./adapter/wire").AttemptPhase) => void,
): Promise<void> {
  let next = demoState.hosts.find((x) => x.id === hostId)?.jump_host_id ?? null;
  let hopNo = 0;
  while (next) {
    const jh = demoState.hosts.find((x) => x.id === next);
    if (!jh || jh.id === "local") throw apiError("jump_chain_invalid", "跳板主机不存在或已删除（演示）");
    if (++hopNo > 3) throw apiError("jump_chain_invalid", "跳板链超过 3 层上限（演示）");
    if (!demoState.trusted.has(jh.address)) {
      setPhase?.("TrustRequired");
      const ok = await new Promise<boolean>((resolve) => {
        demoState.pendingKeys.push({
          pk: {
            id: "hk-demo-" + demoSeq++, host_id: jh.id, host_name: jh.name, address: jh.address,
            port: jh.port ?? 22, issue: "FirstSeen", fingerprint: "SHA256:DemoFingerprint-" + jh.name,
            previous_fingerprint: null, created_at: new Date().toISOString(),
            ...(attemptId ? { attempt_id: attemptId } : {}),
            jump_note: `第${hopNo}跳`,
          },
          resolve,
        });
      });
      if (attemptId && demoState.cancelledAttempts.has(attemptId)) throw apiError("cancelled", "已取消");
      if (!ok) throw apiError("host_key_rejected", "主机指纹验证失败（演示：已拒绝该主机指纹）");
    }
    next = jh.jump_host_id ?? null;
  }
}

const encoder = new TextEncoder();

// R42（§6.7 首条）：`?fresh` 复现「新装未启用协作」——无已登记 Agent、无待审批；预置
// 会话改为人类持有（否则 demo 预置的 Agent 会话让「有实际活动」恒真，新装态不可达）。
// 仅浏览器演示域：真实新装态由原生冒烟覆盖（零 Agent 的 vault + 人类建会话）。
if (typeof location !== "undefined" && location.search.includes("fresh")) {
  demoState.agents = [];
  demoState.approvals = [];
  demoState.owner = "Human";
  // C9（R43）：新装默认关闭协作（无自动 MCP 监听；须显式启用）
  demoState.collabEnabled = false;
  for (const s of demoState.sessions) { s.control_owner = "Human"; s.ever_agent_owned = false; s.goal = null; }
}
// C9（R43）：`?disablefailed` 复现「停用未收敛」（DisableFailed）——核心 admission
// 仍封闭、端点未运行、须先「重试停用收敛」；此态下重新启用被核心拒绝。
if (typeof location !== "undefined" && location.search.includes("disablefailed")) {
  demoState.collabEnabled = false;
  demoState.collabFailed = true;
}
// 便携自更新轮：`?autoupdater` 复现「可自动更新的 Windows 便携构建 + 有新版」——
// updater_info 回 supported（channel=portable）、check_update 回有新版、
// updater_install 桩回「已是最新」。真实换身/重启由真机走查覆盖，demo 不造假
// 文件系统；?autoupdater 下启动 toast 同走「新版本已发布」路径，一并覆盖。
if (typeof location !== "undefined" && location.search.includes("autoupdater")) {
  demoState.autoupdaterFake = true;
}
// 主机列表首载失败复现（见 failHostsCalls 注）：StrictMode 首装会连发两次，
// 两次都失败后主机栏进入错误态；再点「重试」（第 3 次）恢复。
if (typeof location !== "undefined" && location.search.includes("failhosts")) {
  demoState.failHostsCalls = 2;
}

// C10：live 帧格式 = <u64 LE seq（8 字节头）><原始字节>（与桥层一致，UI 剥头取 seq）
// ---- #29 文件管理：demo SFTP 目录树（基树 + 删除/重命名/新建文件夹叠加层）----
// 基树内容原样保留（既有 spec 依赖其精确条目）；叠加层只改「已删除/已改名」的
// 可见面，与真实后端同语义：删除后重列不见、改名后旧名消失新名出现、目录改名
// 子树随迁。每次调用重建基树，故叠加层是唯一持久态（不落盘，刷新页面即复位）。
type DemoEnt = {
  name: string; is_dir: boolean; kind: "dir" | "file" | "symlink" | "other";
  size: number | null; mtime: number | null; hidden?: boolean;
};
function demoSftpBaseTree(): Record<string, DemoEnt[]> {
  const d = (name: string, mtime = 1790870400): DemoEnt => ({ name, is_dir: true, kind: "dir", size: null, mtime });
  const f = (name: string, size: number, mtime = 1790870400): DemoEnt => ({ name, is_dir: false, kind: "file", size, mtime });
  const l = (name: string, mtime = 1790870400): DemoEnt => ({ name, is_dir: false, kind: "symlink", size: null, mtime });
  const nginx: DemoEnt[] = [
    d("archive"),
    f("access.log", 73400320, 1790956800),
    f("error.log", 2097152, 1790956800),
    // 未知字段呈现面：socket 无大小无时间（§352 显「—」不伪造零值）
    { name: "php-fpm.sock", is_dir: false, kind: "other", size: null, mtime: null },
    // 隐藏项（R31 显示隐藏项判别：默认不显示，开启后可见）
    f(".rotate.state", 128, 1790784000),
    { ...f("desktop.ini", 64, 1790784000), hidden: true },
    // 符号链接：latest → archive（目录，点击 stat 探明后进入）
    l("latest", 1790956800),
  ];
  const releases: DemoEnt[] = [
    d("v2", 1790611200),
    d("v3", 1790956800),
    f("CHANGELOG.md", 2048, 1790908800),
  ];
  const v3: DemoEnt[] = [
    f("app.tar.gz", 48250470, 1790956800),
    f("app.yml", 640, 1790908800),
  ];
  return {
    // /var/log/nginx = demo 简报 cwd（session_brief），浏览器首载即有内容
    "/var/log/nginx": nginx,
    "/var/log/nginx/archive": [
      f("access-202609.log.gz", 8912896, 1790611200),
    ],
    // latest → archive（跟随语义：list 符号链接路径 = 列目标）
    "/var/log/nginx/latest": nginx.filter((e) => e.name !== "latest"),
    "/root": [
      d("deploy"),
      d("logs"),
      d("releases", 1790956800),
      d(".ssh", 1790784000),
      f("nginx.conf", 2048, 1790908800),
      f("backup-0930.tar.gz", 48250470, 1790870400),
      f("readme.md", 312, 1790611200),
      // current → /root/releases/v3（可进入）；gone-link → 悬空（stat canonical=null）
      l("current", 1790956800),
      l("gone-link", 1790784000),
    ],
    "/root/deploy": [
      d("scripts"),
      f("release.sh", 1841, 1790956800),
      f("app.yml", 640, 1790908800),
      f(".env", 220, 1790784000),
    ],
    "/root/deploy/scripts": [
      f("migrate.sh", 733, 1790908800),
    ],
    "/root/logs": [
      f("app.log", 15204351, 1790956800),
      f("error.log", 94208, 1790956800),
    ],
    "/root/releases": releases,
    "/root/releases/v2": [f("app.tar.gz", 42198123, 1790611200)],
    "/root/releases/v3": v3,
    // current → v3（跟随语义）
    "/root/current": v3,
    // 拒绝路径演示（C4：权限不足可区别错误，非笼统 io）
    "/var/private": [],
  };
}
/** 基树套用删除/重命名/新建文件夹叠加层后的有效目录树（sftp_list/stat/resolve 共用同一真源）。 */
function demoSftpTree(): Record<string, DemoEnt[]> {
  const base = demoSftpBaseTree();
  const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
  for (const { from, to } of demoState.sftpRenamed) {
    const arr = base[parentOf(from)];
    // 换对象而非改字段：latest/current 与源目录共享条目对象，原地改会串改镜像路径
    if (arr) base[parentOf(from)] = arr.map((x) => (x.name === baseName(from) ? { ...x, name: baseName(to) } : x));
    for (const k of Object.keys(base)) {
      if (k === from || k.startsWith(from + "/")) {
        base[to + k.slice(from.length)] = base[k];
        delete base[k];
      }
    }
  }
  for (const p of demoState.sftpDeleted) {
    const arr = base[parentOf(p)];
    if (arr) base[parentOf(p)] = arr.filter((x) => x.name !== baseName(p));
    for (const k of Object.keys(base)) {
      if (k === p || k.startsWith(p + "/")) delete base[k];
    }
  }
  // 新建文件夹并入父目录（父键缺失则建键：嵌套新建、根下新建）。符号链接镜像路径
  // 各算各的键（与删除叠加层同口径）：经 latest/ 新建的不会同时出现在 archive/ 下。
  for (const cur of demoSftpMkdirPaths()) {
    const arr = (base[parentOf(cur)] ??= []);
    const nm = baseName(cur);
    if (!arr.some((x) => x.name === nm)) {
      arr.push({ name: nm, is_dir: true, kind: "dir", size: null, mtime: Math.floor(Date.now() / 1000) });
    }
    base[cur] ??= [];
  }
  return base;
}
/** 新建文件夹在有效树里的当前路径：只折算其创建**之后**发生的改名（祖先或自身被
 *  改名则随迁），其后被删除的（自身或祖先）不出现；按深度升序，嵌套新建时父先就位。 */
function demoSftpMkdirPaths(): string[] {
  const out: string[] = [];
  for (const m of demoState.sftpMkdirs) {
    let cur = m.path;
    for (const { from, to } of demoState.sftpRenamed.slice(m.ren)) {
      if (cur === from || cur.startsWith(from + "/")) cur = to + cur.slice(from.length);
    }
    if (demoState.sftpDeleted.slice(m.del).some((d) => cur === d || cur.startsWith(d + "/"))) continue;
    out.push(cur);
  }
  return out.sort((a, b) => a.split("/").length - b.split("/").length);
}
/** 路径在有效树里是否为已知目录（含祖先目录；符号链接镜像路径按树键计）。 */
function demoSftpIsDir(p: string): boolean {
  const tree = demoSftpTree();
  // 与后端同口径：按 lstat 的 kind 判目录，而非「是否目录键」。latest/current 这类
  // 指向目录的符号链接在树里有跟随键，拿键当判据会把链接误判成目录——后端
  // st.kind == EntryKind::Dir 才 rmdir，Symlink 走 remove_file 删链接本身。
  const ent = tree[parentOfDemo(p)]?.find((x) => x.name === p.slice(p.lastIndexOf("/") + 1));
  if (ent) return ent.kind === "dir";
  // 父级无具名条目（如 /root 这类根下目录键）：退回树键/子键判定
  if (p in tree) return true;
  return Object.keys(tree).some((k) => k.startsWith(p + "/"));
}
/** 路径在有效树里是否为已知条目（目录键或父目录里的具名条目）。 */
function demoSftpExists(p: string): boolean {
  const tree = demoSftpTree();
  if (p in tree) return true;
  const arr = tree[parentOfDemo(p)];
  return !!arr && arr.some((x) => x.name === p.slice(p.lastIndexOf("/") + 1));
}
function parentOfDemo(p: string): string {
  return p.slice(0, p.lastIndexOf("/")) || "/";
}

function frameBytes(seq: number, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, seq >>> 0, true);
  dv.setUint32(4, Math.floor(seq / 4294967296) >>> 0, true);
  out.set(data, 8);
  return out;
}

function pushTo(sid: string, text: string) {
  const s = demoState.sessions.find((x) => x.id === sid);
  if (!s) return;
  s.out += text;
  // 稳定轮（余量项）：out 是无界字符串——demo 长跑（cat 大文件/循环输出）曾可
  // 累到任意大。检查点合成只用最后 32 行，256KB 尾部窗口绰绰有余，超限截尾。
  if (s.out.length > 256 * 1024) s.out = s.out.slice(-128 * 1024);
  s.seq += 1;
  // KI-148：最近输出时刻与帧同点记（真实核心在 feed_output_fn 的线性化点里记），
  // 没订阅者也一样——output_activity 快照据此给没点开过的会话报活跃度
  s.lastOutAt = Date.now();
  const raw = encoder.encode(text);
  s.ring.push({ seq: s.seq, data: raw });
  if (s.ring.length > 8192) s.ring.shift();
  const framed = frameBytes(s.seq, raw);
  for (const h of s.handlers) h(framed);
}

// 演示 shell 唯一会「执行」的命令：ping——每秒一行，Ctrl+C 或会话关闭即停（600 行封顶）。
// 用途是给「标签活跃度」（标签状态点光环，见 terminal/activity.ts）一个能持续产出输出的
// 演示场景：敲 ping 回车再切到别的标签，原标签的状态点就一圈圈扩散。输出一律走 pushTo，
// 与真实后端的输出帧同一条路（seq 帧 → 前端订阅），不另开旁门。
const demoPings = new Map<string, { timer: ReturnType<typeof setInterval>; seq: number }>();

// 演示 shell 的输入行：逐字符累到回车为止（回车/退格/Ctrl+C 清行/ESC 序列按 shell 同款最小
// 语义处理），只用来认命令——不回头解析 s.out（输出缓冲里混着提示符与程序输出）。
// 会话关闭后残留的一行字符串不清理（可忽略）；演示 sid 不复用，不会串到新会话上。
const demoLines = new Map<string, string>();

/** 喂一批按键，返回其中被回车提交的行（整行粘贴可一次提交多行）。 */
function demoFeedLine(sid: string, keys: string): string[] {
  let line = demoLines.get(sid) ?? "";
  let esc = false;
  const done: string[] = [];
  for (const ch of keys) {
    if (esc) {
      if (/[\x40-\x7e]/.test(ch)) esc = false; // CSI / SS3 序列的收尾字节
    } else if (ch === "\r" || ch === "\n") {
      done.push(line);
      line = "";
    } else if (ch === "\x7f" || ch === "\b") {
      line = line.slice(0, -1);
    } else if (ch === "\x03" || ch === "\x15") {
      line = "";
    } else if (ch === "\x1b") {
      esc = true;
    } else if (ch >= " ") {
      line += ch;
    }
  }
  demoLines.set(sid, line);
  return done;
}

function demoPingStop(sid: string, byUser: boolean) {
  const p = demoPings.get(sid);
  if (!p) return;
  demoPings.delete(sid);
  clearInterval(p.timer);
  if (!demoState.sessions.some((x) => x.id === sid)) return; // 会话已关：没有订阅者了
  pushTo(sid, `${byUser ? "^C" : "\r\n"}--- demo ping statistics ---\r\n`);
  pushTo(sid, `${p.seq} packets transmitted, ${p.seq} packets received, 0.0% packet loss\r\n`);
}

function demoPingStart(sid: string, line: string) {
  const target = line.trim().split(/\s+/)[1] || "demo.local";
  pushTo(sid, `\r\nPING ${target} (10.0.0.1): 56 data bytes\r\n`);
  const p = { seq: 0 } as { timer: ReturnType<typeof setInterval>; seq: number };
  p.timer = setInterval(() => {
    if (p.seq >= 600 || !demoState.sessions.some((x) => x.id === sid)) {
      demoPingStop(sid, false); // 会话关闭路径不逐处挂清理：定时器自己收尾
      return;
    }
    p.seq += 1;
    pushTo(sid, `64 bytes from 10.0.0.1: icmp_seq=${p.seq - 1} ttl=52 time=${(8 + Math.random() * 6).toFixed(1)} ms\r\n`);
  }, 1000);
  demoPings.set(sid, p);
}

// demo 检查点合成：会话输出缓冲 → 单缓冲属性网格（demo 无颜色/备用屏状态）。
// 光标合成在最后非空行行尾（vis-r11 R2：rows-1 会让光标悬浮空白行、键入落点错位）
/** R41：建会话时对主机取快照（真实侧 = SessionHandle 构造期持有的 Host 副本）。 */
function hostSnapOf(h: { name: string; address: string; port: number; username: string; auth_type: string; fingerprint?: string; charset?: "utf-8" | "gbk" }): DemoHostSnap {
  return { name: h.name, address: h.address, port: h.port, username: h.username, auth_type: h.auth_type, fingerprint: h.fingerprint ?? null, charset: h.charset ?? "utf-8" };
}

function demoCheckpoint(s: DemoSession): ScreenCheckpoint {
  const rows = 32;
  const lines = s.out.split(/\r?\n/);
  const grid = lines.slice(-rows).map((l) => (l ? [{ text: l, fg: null, bg: null, flags: 0 }] : []));
  while (grid.length < rows) grid.push([]);
  let curY = 0;
  let curX = 0;
  for (let i = grid.length - 1; i >= 0; i--) {
    const text = grid[i].map((r) => r.text).join("");
    if (text) {
      curY = i;
      curX = Math.min(text.length, 120);
      break;
    }
  }
  return {
    cols: 120,
    rows,
    buffers: [{ lines: grid }, { lines: Array.from({ length: rows }, () => []) }],
    active_buffer: 0,
    cursor: { x: curX, y: curY, visible: true, style: "block" },
    modes: { autowrap: true, application_cursor: false, bracketed_paste: false, origin_mode: false },
    title: null,
  };
}
// 自增起点避开全部种子 id（曾用 2 与种子区段相邻，易在对比时混淆）
let demoSeq = 100;
// R26：自动重连模拟链（demo_drop_session 建链，stop_auto_reconnect 断链）
const dropChains = new Map<string, { stop: boolean; timers: number[] }>();

// C5（R32）演示传输注册表：与真实核心同契约（任务创建即注册 Queued → Running
// 分片推进 → Succeeded/Failed/Cancelled；事件面 = 800ms 轮询 list_transfers 双路
// 镜像）。文件名含 fail-demo 注入失败。内存域（真实核心落 transfer_journal）。
type DemoTransfer = {
  id: string; session_id: string; kind: "Upload" | "Download";
  source: string; dest: string; status: string; bytes_done: number; total: number | null;
  revision: number; created_at: number; finished_at: number | null;
  error: string | null; retry_of: string | null;
  // C6/R34：冲突域（wire 同形）
  collision_decision: string | null;
  decision_prompt: {
    target_path: string;
    target_stat: { size: number | null; mtime: number | null } | null;
    reason: string;
  } | null;
};
const TRANSFER_TERMINAL = ["Succeeded", "Failed", "Cancelled", "OutcomeUnknown", "Skipped", "Interrupted"];

// R35 §366 演示域同款并发闸：窗口全局 4、每会话 2，其余保持 Queued 排队。
// 持闸态=非 Queued 非终态（核心同语义：闸在预检/决策等待之前获取，AwaitingDecision
// 占位；排队中取消即时落 Cancelled 不等闸）。
function demoTransferSlotHolders(): DemoTransfer[] {
  return demoState.transfers.filter((x) => x.status !== "Queued" && !TRANSFER_TERMINAL.includes(x.status));
}
function demoLaunchTransferSteps(t: DemoTransfer) {
  const step = () => {
    const cur = demoState.transfers.find((x) => x.id === t.id);
    if (!cur) return;
    const now = Math.floor(Date.now() / 1000);
    if (cur.status === "Cancelling") {
      cur.status = "Cancelled"; cur.error = "已取消"; cur.finished_at = now; cur.revision += 1;
      return;
    }
    if (cur.status !== "Running" && cur.status !== "Queued") return;
    cur.status = "Running";
    cur.bytes_done = Math.min(cur.total ?? Infinity, cur.bytes_done + 196608);
    cur.revision += 1;
    if (cur.source.includes("fail-demo") && cur.bytes_done >= 393216) {
      cur.status = "Failed"; cur.error = "演示注入：远端写入失败"; cur.finished_at = now; cur.revision += 1;
      return;
    }
    if (cur.source.includes("unknown-demo") && cur.total != null && cur.bytes_done >= cur.total) {
      // C13 提交响应丢失：temp 与恢复资料保留，不自动重发/回滚
      cur.status = "OutcomeUnknown";
      cur.error = "提交结果未知（temp 与恢复资料保留；可在卡片「重新核实」）";
      cur.finished_at = now; cur.revision += 1;
      return;
    }
    if (cur.source.includes("interrupt-demo") && cur.bytes_done >= 196608) {
      // 提交前中断（应用退出）：恢复面统一 Interrupted
      cur.status = "Interrupted"; cur.error = "应用重启时传输中断";
      cur.finished_at = now; cur.revision += 1;
      return;
    }
    if (cur.total != null && cur.bytes_done >= cur.total) {
      cur.status = "Succeeded"; cur.finished_at = now; cur.revision += 1;
      return;
    }
    window.setTimeout(step, 150);
  };
  const tryStart = () => {
    const cur = demoState.transfers.find((x) => x.id === t.id);
    if (!cur || TRANSFER_TERMINAL.includes(cur.status)) return;
    if (cur.status === "Cancelling") {
      cur.status = "Cancelled"; cur.error = "已取消（排队中）";
      cur.finished_at = Math.floor(Date.now() / 1000); cur.revision += 1;
      return;
    }
    const holders = demoTransferSlotHolders();
    if (holders.length >= 4 || holders.filter((x) => x.session_id === t.session_id).length >= 2) {
      window.setTimeout(tryStart, 120);
      return;
    }
    step();
  };
  // 同步首次尝试：有槽即刻 Running（与 R32 基线同序——发起即 Running，取消窗口
  // 落在在途态）；无槽则退避重试保 Queued。
  tryStart();
}
function demoEmitState(sid: string, state: string,
  attempt: number | null, max: number | null, detail: string | null) {
  demoState.stateEvents.set(sid, {
    session_id: sid, state: state as SessionStateEvent["state"],
    attempt, max_attempts: max, detail,
  });
}
/** 镜像核心 complete_reconfirm：人类已在新连接上提交命令，退出重确认并发事件。 */
function demoCompleteReconfirm(sid: string) {
  const s = demoState.sessions.find((x) => x.id === sid);
  if (!s || s.state !== "Reconfirming") return;
  s.state = "Connected";
  s.transitions.push({ ts: new Date().toISOString(), what: "重确认完成：核实事实恢复 Confirmed" });
  demoEmitState(sid, "Connected", null, null, null);
}
let demoSubCounter = 0;
let eventSeq = 44;
function audit(
  actor: "human" | "agent", action: string, command: string | null,
  agent_id: string | null = null, session_id: string | null = null,
  payload_json?: Record<string, unknown>,
) {
  demoState.events.unshift({ seq: ++eventSeq, ts: new Date().toISOString(), actor_kind: actor, agent_id, action, command, session_id, payload_json });
}

export async function invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  switch (cmd) {
    case "mcp_status":
      // C9（R43）：端点仅在启用时存在（新装默认关闭 → 无自动 MCP 监听）。
      return {
        endpoint: demoState.collabEnabled ? "http://127.0.0.1:8722/mcp（演示模式）" : "",
        agents: demoState.agents,
        // rev-r47：生命周期明细与 shim 路径（演示态无真实使用记录）
        agents_detail: demoState.agents.map((a) => ({
          ...a,
          last_used_at: null,
          expires_at: null,
        })),
        shim_path: "C:\\demo\\tinyssh-mcp.exe",
      };
    // R42（§6.7）：签发 Token（仅展示一次）。登记 Agent 是「启用协作」的既有动作，
    // 但**不转移**任何会话的控制权（D11）——owner/ever_agent_owned 都不变。
    case "issue_agent": {
      const id = args?.id as string;
      const label = args?.label as string;
      if (!demoState.agents.some((a) => a.id === id)) demoState.agents.push({ id, label });
      return "demo-token-" + id;
    }
    // rev-r47：吊销 Agent（GUI 内生命周期管理）——从已接入列表移除
    case "revoke_agent": {
      const id = args?.id as string;
      demoState.agents = demoState.agents.filter((a) => a.id !== id);
      return undefined;
    }
    // C9（R43）：协作启用生命周期（人类专属）。内部审批状态用 demo 惯例小写
    //（App 经 normApprovalStatus 归一，与真实 PascalCase 线格式在 UI 侧一致）。
    case "collab_status":
      return {
        state: demoState.collabFailed ? "DisableFailed" : demoState.collabEnabled ? "Enabled" : "Disabled",
        generation: demoState.collabGeneration,
        configured_agents: demoState.agents.length,
        active_requests:
          demoState.approvals.filter((a) => a.status === "pending").length +
          demoState.sessions.filter((s) => s.control_owner === "Agent").length,
        endpoint: demoState.collabEnabled ? "http://127.0.0.1:8722/mcp（演示模式）" : "",
      };
    case "collab_disable_preview":
      return {
        agent_owned_sessions: demoState.sessions.filter((s) => s.control_owner === "Agent").length,
        pending_approvals: demoState.approvals.filter((a) => a.status === "pending").length,
        configured_agents: demoState.agents.length,
      };
    case "collab_disable": {
      // 原子封 admission + 作废待审批 + Agent 会话转 Human（不停止运行中任务）
      const pending = demoState.approvals.filter((a) => a.status === "pending");
      for (const a of pending) a.status = "voided";
      let converted = 0;
      for (const s of demoState.sessions) {
        if (s.control_owner === "Agent") { s.control_owner = "Human"; converted++; }
      }
      demoState.collabEnabled = false;
      demoState.collabFailed = false;
      demoState.collabGeneration += 1;
      return { voided_approvals: pending.length, converted_sessions: converted };
    }
    case "collab_enable":
      // C9（R43）：DisableFailed（未收敛）不得直接重开——与真实核心同判
      if (demoState.collabFailed) {
        throw apiError("invalid_input", "停用处理尚未收敛，无法重新启用（演示）");
      }
      demoState.collabEnabled = true;
      demoState.collabGeneration += 1;
      return {
        state: "Enabled",
        generation: demoState.collabGeneration,
        configured_agents: demoState.agents.length,
        active_requests: 0,
        endpoint: "http://127.0.0.1:8722/mcp（演示模式）",
      };
    case "bench_mode":
      return false;
    // 三个 list 必须返回新副本：真实后端每次 invoke 都是全新反序列化对象，
    // React 靠引用变化感知更新——shim 返回同一可变数组会让 setSessions 失效
    // （接管后 chip 不翻转的根因）。
    case "list_hosts":
      if (demoState.failHostsCalls > 0) {
        demoState.failHostsCalls--;
        throw apiError("ipc_failed", "读取主机列表失败（演示：首载中的瞬时 IPC 失败）");
      }
      // identity_id 为 wire Host 契约字段（凭据绑定，R21 凭据库「使用中」标记的消费面）；
      // jump_host_id 为 ProxyJump 契约字段（主机表单跳板下拉 + 卡面「跳板」徽章的消费面）
      return demoState.hosts.map((h) => ({ ...h, identity_id: h.ident_id ?? null, jump_host_id: h.jump_host_id ?? null }));
    case "list_local_shells":
      // 本地终端一等公民轮：探测面 fixture（真实侧 transport-pty detect_local_shells）。
      // integrable 与真实判型同口径：cmd/WSL 无 preexec 钩子如实 false
      return [
        { id: "powershell", name: "Windows PowerShell", path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", integrable: true },
        { id: "pwsh", name: "PowerShell 7", path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", integrable: true },
        { id: "git-bash", name: "Git Bash", path: "C:\\Program Files\\Git\\bin\\bash.exe", integrable: true },
        { id: "cmd", name: "cmd", path: "C:\\Windows\\System32\\cmd.exe", integrable: false },
        { id: "wsl", name: "WSL", path: "C:\\Windows\\System32\\wsl.exe", integrable: false },
      ];
    case "list_sessions":
      // #51/#43：与真实核心同一基础序（创建时刻 + id 兜底）。恢复的新 sid 在真实侧
      // 是随机 UUID，按 id 排会把已按创建序采集的快照再次打乱；手拖序仍由 FE 覆盖。
      return [...demoState.sessions]
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        .map((s) => ({
        id: s.id, host_id: s.host_id, host_name: s.host_name, kind: s.kind,
        state: s.state, control_owner: s.control_owner, created_at: s.created_at,
        // C3（R24）：会话集成态——demo 按 host shell_integration 投影（真实侧 OSC 检测）：
        // 关集成主机 Disabled（二十轮起命令框随之隐藏），其余 Ready
        integration: (demoState.hosts.find((x) => x.id === s.host_id) as { shell_integration?: boolean } | undefined)?.shell_integration === false
          ? ("Disabled" as const)
          : ("Ready" as const),
        // R42（§6.7）：曾被 Agent 持有——与真实 SessionHandle.ever_agent_owned 对齐
        ever_agent_owned: s.ever_agent_owned,
        // 十八轮：会话日志态随列表下发（真实核心 SessionInfo.logging 同语义）
        logging: !!s.logging,
        // tmux 联动：SSH 会话下发最近探测状态（None=local/未探测，同真实口径）
        tmux: s.kind === "ssh" ? (s.tmux ?? null) : null,
        // tmux 联动二：此刻接着的会话名（事实记录；Agent 分窗提示行据它显示）
        tmux_attached: s.kind === "ssh" ? (s.tmux_attached ?? null) : null,
        // tmux 绑定：本视图上一次接着的会话——属于这个视图（不是主机），跨重连存活，
        // 「恢复现场」自动接回的唯一依据（断线横幅据它区分「有现场」与「教学」）
        tmux_bound: s.kind === "ssh" ? (s.tmux_bound ?? null) : null,
        // tmux 面板：格子快照（顺序=格子顺序；alive=false=掉线待重建）
        panes: s.kind === "ssh"
          ? (s.panes ?? []).map((p) => ({ pane_id: p.pane_id, tmux_session: p.tmux_session, alive: p.alive }))
          : [],
        // 本机 shell 选择随列表下发（真实 SessionInfo.local_shell 同语义）
        local_shell: s.kind === "local" ? (s.local_shell ?? null) : null,
        // 标签自定名与主视图身份（真实 SessionInfo.tab_name / view_id 同语义）：
        // WebView 重载后前端按它们回填名字、按 view_id 认回工作空间存档
        tab_name: s.tab_name ?? null,
        view_id: s.view_id ?? null,
      }));
    case "upsert_host": {
      const h = (args?.host ?? {}) as { id: string | null; name: string; address: string; port?: number; username: string; auth?: unknown; charset?: "utf-8" | "gbk"; tags?: string[]; jump_host_id?: string | null; startup_command?: string | null };
      // 本地终端一等公民轮：「本机」是内置条目不可编辑（与核心 LocalHostImmutable 同码同义）
      if (h.id === "local") throw apiError("local_host_immutable", "「本机」是内置条目，不可编辑或删除");
      // ProxyJump 镜像：跳板引用校验（与核心 validate_jump_ref 同门——存在/非自引用/
      // 非本机/不成环/不超深）。None=直连（覆盖清空既有设置）。
      const jumpId = h.jump_host_id ?? null;
      if (jumpId) {
        if (jumpId === "local") throw apiError("jump_chain_invalid", "「本机」不能作为跳板机（演示）");
        if (jumpId === h.id) throw apiError("jump_chain_invalid", "跳板不能是主机自身（演示）");
        let cur = jumpId;
        for (let depth = 0; depth < 3; depth++) {
          const j = demoState.hosts.find((x) => x.id === cur);
          if (!j) throw apiError("jump_chain_invalid", "跳板主机不存在或已删除（演示）");
          if (!j.jump_host_id) break;
          if (j.jump_host_id === h.id) throw apiError("jump_chain_invalid", "跳板链成环（演示）");
          cur = j.jump_host_id;
        }
        if (demoState.hosts.find((x) => x.id === cur)?.jump_host_id) {
          throw apiError("jump_chain_invalid", "跳板链超过 3 层上限（演示）");
        }
      }
      // 真实后端按 HostDraft.auth 推导 auth_type，demo 同口径（修复：此前新建一律
      // 硬编码 Password——密钥/Agent 主机在浏览器走查里会顶错徽章，属头部警告的对账类别）
      const a = h.auth;
      const authType = typeof a === "string"
        ? (a === "Agent" ? "Agent" : "Keep")
        : a && typeof a === "object" && "Key" in (a as Record<string, unknown>)
          ? "Key"
          : "Password";
      // R21：Key 凭据绑定（真实 HostDraft.auth.Key.identity_id 的 demo 同语义）
      const identId = a && typeof a === "object" && "Key" in (a as Record<string, unknown>)
        ? ((a as Record<string, unknown>).Key as { identity_id?: string } | undefined)?.identity_id ?? null
        : null;
      if (h.id) {
        const ex = demoState.hosts.find((x) => x.id === h.id);
        if (ex) {
          ex.name = h.name; ex.address = h.address; ex.port = h.port ?? 22; ex.username = h.username;
          ex.charset = h.charset ?? "utf-8";
          ex.jump_host_id = jumpId;
          // tmux 联动：启动命令随编辑更新（trim 空归 null，与真实 vault 同口径）
          ex.startup_command = h.startup_command?.trim() || null;
          if (h.tags) ex.tags = h.tags.filter((t) => t.trim()).map((t) => t.trim());
          if (authType !== "Keep") ex.auth_type = authType;
          ex.ident_id = authType === "Key" ? identId : null;
          audit("human", "host_upsert", h.name);
          return h.id;
        }
      }
      const id = h.id ?? "h-demo-" + demoSeq++;
      demoState.hosts.push({ id, name: h.name, address: h.address, port: h.port ?? 22, username: h.username,
        auth_type: authType === "Keep" ? "Password" : authType, charset: h.charset ?? "utf-8",
        tags: (h.tags ?? []).filter((t: string) => typeof t === "string" && t.trim()).map((t: string) => t.trim()),
        ident_id: authType === "Key" ? identId : null,
        jump_host_id: jumpId,
        startup_command: h.startup_command?.trim() || null });
      audit("human", "host_upsert", h.name);
      return id;
    }
    case "delete_host": {
      const id = args?.id as string;
      if (id === "local") throw apiError("local_host_immutable", "「本机」是内置条目，不可编辑或删除");
      // ProxyJump 镜像：仍被引用的跳板机不可删（与核心 JumpHostInUse 同码同文案）
      const jumpRefs = demoState.hosts.filter((x) => x.jump_host_id === id);
      if (jumpRefs.length > 0) {
        throw apiError("jump_host_in_use", `跳板机正在被主机引用（${jumpRefs.map((x) => x.name).join("、")}）`, { host_names: jumpRefs.map((x) => x.name) });
      }
      const h = demoState.hosts.find((x) => x.id === id);
      demoState.hosts = demoState.hosts.filter((x) => x.id !== id);
      if (h) audit("human", "host_delete", h.name);
      return null;
    }
    case "create_identity": {
      // 与真实 vault 同语义：Generate 生成新钥（kind 随请求）、Import 存粘贴私钥、
      // Password 存密码——均只回元数据（指纹 SHA256: 前缀），绝不回私钥/密码明文
      const req = args?.req as
        | { Generate?: { label: string; kind: string }; Import?: { label: string }; Password?: { label: string } }
        | undefined;
      const label = req?.Generate?.label ?? req?.Import?.label ?? req?.Password?.label ?? "demo";
      audit("human", "identity_create", label);
      const kind = req?.Generate
        ? (req.Generate.kind === "Rsa" ? "Rsa" : "Ed25519")
        : req?.Import ? "Ed25519" : "Password";
      const meta = { id: "id-demo-" + demoSeq++, label, kind, fingerprint: `SHA256:demoKey${demoSeq}qZ3tN7vBw9xQmFpL2sKd==` };
      demoState.identities.push(meta);
      return meta;
    }
    case "list_identities":
      return [...demoState.identities];
    case "delete_identity": {
      // R21 凭据基础管理：与真实 vault 同语义——被主机引用拒删并列出主机名
      const id = args?.id as string;
      const used = demoState.hosts.filter((x) => x.ident_id === id);
      if (used.length > 0) {
        throw apiError("identity_in_use", "凭据仍被主机引用", { host_names: used.map((x) => x.name) });
      }
      const before = demoState.identities.length;
      demoState.identities = demoState.identities.filter((x) => x.id !== id);
      if (demoState.identities.length === before) throw apiError("invalid_input", "凭据不存在（演示）");
      audit("human", "identity_delete", id);
      return null;
    }
    case "ssh_config_preview":
      // C7 分级演示：ok（警告级）/ blocked（ProxyJump 阻断）/ nouser（DF7.5）
      // / prod-1（已导入对账）。blocked/nouser 直接导入钮不可勾，可转手工表单。
      return [
        {
          name: "web-1", address: "web1.example.com", port: 22, username: "ops",
          has_identity: true, already_imported: demoState.hosts.some((h) => h.name === "web-1"),
          source_file: "~/.ssh/config", source_line: 3,
          unsupported: [{ directive: "serveraliveinterval", level: "Warning" as const, line: 4 }],
          directly_importable: true, user_specified: true,
        },
        {
          name: "db-1", address: "db1.internal", port: 2222, username: "deploy",
          has_identity: false, already_imported: demoState.hosts.some((h) => h.name === "db-1"),
          source_file: "~/.ssh/config", source_line: 8,
          unsupported: [], directly_importable: true, user_specified: true,
        },
        {
          name: "bastion-jump", address: "10.9.8.7", port: 22, username: "ops",
          has_identity: false, already_imported: false,
          source_file: "~/.ssh/config", source_line: 12,
          unsupported: [{ directive: "proxyjump", level: "Blocking" as const, line: 13 }],
          directly_importable: false, user_specified: true,
        },
        {
          name: "nouser", address: "10.9.8.8", port: 22, username: "currentuser",
          has_identity: false, already_imported: false,
          source_file: "~/.ssh/config", source_line: 16,
          unsupported: [], directly_importable: false, user_specified: false,
        },
        {
          name: "prod-1", address: "10.0.0.11", port: 22, username: "ops",
          has_identity: false, already_imported: true,
          source_file: "~/.ssh/config", source_line: 20,
          unsupported: [], directly_importable: true, user_specified: true,
        },
      ];
    case "ssh_config_import": {
      const names = (args?.names as string[]) ?? [];
      const overwrite = Boolean(args?.overwrite);
      return names.map((name) => {
        const spec = (["web-1", "db-1", "bastion-jump", "nouser", "prod-1"] as const)
          .map((n) => ({ n, imp: n === "web-1" || n === "db-1" || n === "prod-1" }))
          .find((x) => x.n === name);
        if (!spec || !spec.imp) {
          // 阻断/未指定用户：与真实核心同语义，不可直接导入即跳过
          return { name, host_id: null, error: null, skipped_reason: "Blocked" as const };
        }
        const existing = demoState.hosts.find((h) => h.name === name);
        if (existing && !overwrite) {
          return { name, host_id: null, error: null, skipped_reason: "Duplicate" as const };
        }
        const spec2: Record<string, { address: string; port: number; username: string; auth: string }> = {
          "web-1": { address: "web1.example.com", port: 22, username: "ops", auth: "Key" },
          "db-1": { address: "db1.internal", port: 2222, username: "deploy", auth: "Agent" },
          "prod-1": { address: "10.0.0.11", port: 22, username: "ops", auth: "Agent" },
        };
        const s = spec2[name];
        if (existing && overwrite) {
          existing.username = s.username;
          audit("human", "host_upsert", name);
          return { name, host_id: existing.id, error: null, skipped_reason: null };
        }
        const id = "h-demo-" + demoSeq++;
        demoState.hosts.push({
          id, name,
          address: s.address,
          port: s.port,
          username: s.username,
          auth_type: s.auth,
        });
        audit("human", "host_upsert", name);
        return { name, host_id: id, error: null, skipped_reason: null };
      });
    }
    case "create_session": {
      const hid = args?.hostId as string;
      const h = demoState.hosts.find((x) => x.id === hid);
      if (!h) throw apiError("invalid_input", "HostNotFound（演示）");
      // ProxyJump 镜像：逐跳 TOFU——跳板卡先于目标卡（真实门序同构；无 attempt 归属）
      await jumpHopTofuMirror(h.id, null);
      // 门序与真实 SSH 一致：先 TOFU 指纹门（密钥交换期），后 2FA 认证提示
      // TOFU 指纹门：未信任主机在门内挂起（弹窗决定），与真实后端同构——
      // 拒绝时 HostKeyRejected 从原始 createSession 调用抛出，主机卡红色失败态。
      // 本机（local）会话不经 SSH，无指纹门。
      if (h.address !== "local" && !demoState.trusted.has(h.address)) {
        const ok = await new Promise<boolean>((resolve) => {
          demoState.pendingKeys.push({
            pk: {
              id: "hk-demo-" + demoSeq++,
              host_id: h.id, host_name: h.name, address: h.address, port: h.port ?? 22,
              issue: "FirstSeen",
              fingerprint: "SHA256:DemoFingerprint-" + h.name,
              previous_fingerprint: null,
              created_at: new Date().toISOString(),
            },
            resolve,
          });
        });
        if (!ok) throw apiError("host_key_rejected", "主机指纹验证失败（演示：已拒绝该主机指纹）");
      }
      if (h.address === "otp.demo" || h.address === "otp2.demo") {
        // 2FA 演示（路线图⑩）：认证提示挂起等人类应答（与真实挂起语义同构）；
        // R21：otp2.demo 走 echo=false（服务器语义不回显），覆盖输入遮蔽分支
        const answer = await new Promise<string | null>((resolve) => {
          demoState.pendingPrompts.push({
            item: {
              id: "ap-demo-" + demoSeq++,
              host_id: h.id,
              host_name: h.name,
              name: "otp",
              instructions: "",
              prompt: "Verification code (OTP):",
              echo: h.address !== "otp2.demo",
              created_at: new Date().toISOString(),
            },
            resolve,
          });
        });
        // 与真实 transport 同串（ConnectFailed 族）：friendlyError 由此区分「取消认证」
        // 与凭据错误——此前抛 AuthFailed 把取消误报成密码不对（PV R4 对齐）
        if (!answer) throw apiError("connect_failed", "连接失败: 服务器要求额外交互认证（2FA），人工应答被取消或超时");
      }
      if (h.address === "10.0.0.12") throw apiError("auth_failed", "AuthFailed（演示：认证失败）");
      const sid = "s-demo-" + String(demoSeq++).padStart(4, "0");
      // C2（B01/R24）：人类新建会话**默认由 Human 控制**（构造期定 owner）。demo 此前
      // 一律 Agent-owned——那会让「首次委托」在演示域永不出现（R42 对齐真实核心修正）。
      demoState.sessions.push({ id: sid, host_id: h.id, host_name: h.name, kind: h.address === "local" ? "local" : "ssh", state: "Connected", control_owner: "Human", created_at: new Date().toISOString(), host_snapshot: hostSnapOf(h), goal: null, ever_agent_owned: false, transitions: [], out: `ops@${h.name}:~$ `, handlers: [], seq: 0, ring: [], subs: new Set<string>(), lastOutAt: Date.now(), forwards: [] });
      // 本轮：历史表打点对齐真实核心 record_session（关闭不删，recents 全历史派生）
      demoState.sessionHistory.push({ host_id: h.id, kind: h.address === "local" ? "local" : "ssh", created_at: new Date().toISOString() });
      audit("human", "session_created", null, null, sid);
      // C8 镜像：成功建连打点（真实核心 touch_host_connection 同语义）
      {
        const m = demoState.hostMeta.get(h.id) ?? { favorite: false, last_connected_at: null };
        m.last_connected_at = new Date().toISOString();
        demoState.hostMeta.set(h.id, m);
      }
      // 镜像真实（C3/R24）：host shell_integration=false → Disabled 不注入（DC3.2）
      if ((h as { shell_integration?: boolean }).shell_integration !== false) {
        audit("human", "shell_integration_inject", "OSC133+OSC7", null, sid);
      }
      // tmux 联动镜像：启动命令回显（真实核心于提示符处执行、回显可见是设计使然）；
      // SSH 会话预置 tmux 探针 fixture（demo 主机出厂带 tmux 3.2a，work+logs 双会话
      // ——工作空间轮与 boot staging 预置同形：恢复开格多格不至于错判 Gone）
      const sess = demoState.sessions.find((x) => x.id === sid)!;
      const sc = h.startup_command?.trim();
      if (sc) sess.out += `\r\n[演示] ${sc}\r\n`;
      if (h.address !== "local") {
        sess.tmux = demoTmuxServer(sess, demoTmuxFactory);
      }
      return sid;
    }
    case "close_session": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (s) {
        // R23（§342 对齐真实核心）：关闭成功=会话移除（Closed 语义）——标签随之消失，
        // 不留「已断开」死标签（断线保留是 R26 网络中断语义，非用户关闭）
        pushTo(sid, "\r\n[会话已关闭]\r\n");
        const si = demoState.sessions.findIndex((x) => x.id === sid);
        if (si >= 0) demoState.sessions.splice(si, 1);
        s.subs.clear(); // 会话关闭自动清理全部订阅（C10 主路径兜底）
        for (const p of s.panes ?? []) paneEnd(p);
      }
      // 镜像真实 close_session：作废该会话待审批并逐条留痕（reason=session_closed）
      for (const a of demoState.approvals) {
        if (a.status === "pending" && a.session_id === sid) {
          a.status = "voided";
          audit("human", "approval_voided", a.command, a.agent_id, a.session_id, { reason: "session_closed", agent: a.agent_id });
        }
      }
      audit("human", "session_closed", null, null, sid ?? null);
      return null;
    }
    case "reconnect_session": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.state !== "Disconnected") throw apiError("invalid_input", "会话未处于断开状态，无需重连（演示）");
      // 镜像真实：手动重连异步完成——Reconnecting{1/max} 事件 + 800ms 完成窗
      //（核心手动循环最多 5 次尝试期间同样发 Reconnecting；invoke 完成后才算成功）
      demoEmitState(sid, "Reconnecting", 1, 5, null);
      s.state = "Reconnecting";
      await new Promise((r) => setTimeout(r, 800));
      demoTmuxNewConnection(s);
      s.state = "Reconfirming";
      demoEmitState(sid, "Reconfirming", null, null, null);
      pushTo(sid, "\r\n[演示] 重连成功，进入重确认（仅内置只读白名单可用）\r\n");
      demoRebuildPanes(s);
      audit("human", "session_reconnect", null, null, sid ?? null);
      return null;
    }
    // R26（§6.4）：模拟网络断线 + 自动重连（探针驱动；recoverOnAttempt=N 第 N 次
    // 重连成功，0=永不）。节奏：Degraded 即刻 → 每 700ms 一次 attempt（每次状态
    // 驻留 ≥350ms，300ms 轮询不漏采）→ 5 次耗尽 Disconnected。
    case "demo_drop_session": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.state === "Disconnected") throw apiError("invalid_input", "会话已断开（演示）");
      const old = dropChains.get(sid);
      if (old) { old.stop = true; for (const t of old.timers) clearTimeout(t); dropChains.delete(sid); }
      const recover = Number(args?.recoverOnAttempt ?? 0);
      const chain = { stop: false, timers: [] as number[] };
      dropChains.set(sid, chain);
      s.state = "Degraded";
      demoEmitState(sid, "Degraded", null, null, null);
      // tmux 面板：连接断开 → 全部格子掉线死亡（保留条目，alive=false）
      for (const p of s.panes ?? []) p.alive = false;
      s.transitions.push({ ts: new Date().toISOString(), what: "连接退化，尝试重连" });
      let a = 0;
      const step = () => {
        const c = dropChains.get(sid);
        if (!c || c.stop) return;
        a += 1;
        if (a > 5) {
          s.state = "Disconnected";
          demoEmitState(sid, "Disconnected", null, null, "自动重连 5 次均失败");
          s.transitions.push({ ts: new Date().toISOString(), what: "重连失败（Disconnected）" });
          dropChains.delete(sid);
          return;
        }
        s.state = "Reconnecting";
        demoEmitState(sid, "Reconnecting", a, 5, null);
        if (recover === a) {
          chain.timers.push(window.setTimeout(() => {
            const c2 = dropChains.get(sid);
            if (!c2 || c2.stop) return;
            demoTmuxNewConnection(s);
            s.state = "Reconfirming";
            demoEmitState(sid, "Reconfirming", null, null, null);
            s.transitions.push({ ts: new Date().toISOString(), what: "重连成功，进入重确认（仅内置只读白名单可用）" });
            pushTo(sid, "\r\n[演示] 自动重连成功，进入重确认\r\n");
            demoRebuildPanes(s);
            dropChains.delete(sid);
          }, 350));
          return;
        }
        chain.timers.push(window.setTimeout(step, 700));
      };
      chain.timers.push(window.setTimeout(step, 400));
      return null;
    }
    // R26（§6.4「可停止重试」）：断链 + 立即 Disconnected（真实核心 ≤250ms 分片睡眠）
    case "stop_auto_reconnect": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      const chain = dropChains.get(sid);
      if (chain) { chain.stop = true; for (const t of chain.timers) clearTimeout(t); dropChains.delete(sid); }
      s.state = "Disconnected";
      demoEmitState(sid, "Disconnected", null, null, "已停止自动重连");
      s.transitions.push({ ts: new Date().toISOString(), what: "用户停止自动重连（Disconnected）" });
      audit("human", "session_reconnect_stop", null, null, sid ?? null);
      return null;
    }
    // ---- tmux 联动（恢复现场轮）：三命令 GUI 专用面镜像。真实侧探测/补史走
    // exec_fresh 独立通道（零屏污染）、attach 走 PTY 注入；demo 以 out 缓冲演示回显 ----
    case "tmux_probe": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 探测仅支持 SSH 会话（演示）");
      // 没有清单的会话（恢复/新建）懒建 fixture（工作空间轮）：与 tmux_pane_open 同形
      // （work+logs）——首连静默探针先于恢复开格跑，单 work 清单会把恢复的第二格错判
      // 成 Gone。同一主机的别的标签已有清单则共用（见 demoTmuxServer）。
      return demoTmuxServer(s, demoTmuxFactory);
    }
    case "tmux_restore": {
      const sid = args?.sid as string;
      const want = (args?.session as string | null | undefined) ?? null;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "恢复现场仅支持 SSH 会话（演示）");
      if (s.state === "Disconnected") {
        // 镜像真实 tmux_restore：内部先走手动重连全机器（Reconnecting 事件 + 800ms 完成窗）
        demoEmitState(sid, "Reconnecting", 1, 5, null);
        s.state = "Reconnecting";
        await new Promise((r) => setTimeout(r, 800));
        demoTmuxNewConnection(s);
        s.state = "Reconfirming";
        demoEmitState(sid, "Reconfirming", null, null, null);
        pushTo(sid, "\r\n[演示] 重连成功，进入重确认（仅内置只读白名单可用）\r\n");
        demoRebuildPanes(s);
        audit("human", "session_reconnect", null, null, sid ?? null);
      } else if (s.state !== "Connected" && s.state !== "Reconfirming") {
        throw apiError("invalid_input", "会话状态不支持恢复现场（演示）");
      }
      const sessions = demoTmuxServer(s, () => ({ available: true, version: "3.2a", sessions: [{ name: "work", windows: 1, attached: 0, id: "$1" }] })).sessions;
      // 镜像核心 tmux_restore：点名 = 按名解析；不点名（自动恢复）= 只认**本视图绑定
      // 过的**会话，没有绑定就不接——「服务器上恰好一个会话就接」是把别人的现场认作
      // 自己的（同主机另一个标签正看着它时，真正接着它的标签随后还被两路视图防呆
      // 拒之门外）。想接哪个由用户在断线横幅上显式点（带名调用）。
      const target = want
        ? (sessions.find((x) => x.name === want) ?? null)
        : s.tmux_bound ? (sessions.find((x) => x.name === s.tmux_bound) ?? null) : null;
      // 准入预检（镜像核心 tmux_restore_admission）：下发后注定被拒的，在「抓近史」之前
      // 就拒——前端先补史再下发，等 tmux_attach 才拒，被拒会话的近史已经写进了本地
      // scrollback。与 tmux_attach 下发前的复查同一份规则（demoTmuxAdmission）。拒绝
      // 是规则而不是失败（kind=view_conflict，镜像核心 Error::ViewConflict）；被拒不
      // 算「恢复有了结论」——待恢复标记与绑定原样保留（下方收尾不执行）。
      if (target) {
        const why = demoTmuxAdmission(s, target.name);
        if (why) throw apiError("view_conflict", why);
      }
      const history = target
        ? "[演示] ops@host:~$ tail -f app.log\r\n11:02:14 WARN disk usage 93%\r\n11:02:20 INFO build finished\r\n（capture-pane 近史 · demo）\r\n"
        : null;
      // 恢复对本次连接有了结论：待恢复结束。自动恢复却发现绑定着的会话已不在 = 没有
      // 现场可恢复，绑定一并清（点名未命中不动绑定：那是用户点的一个名字，不是本视图
      // 的现场）。
      s.tmux_restore_due = false;
      if (!want && !target) s.tmux_bound = null;
      audit("human", "tmux_restore", target?.name ?? null, null, sid ?? null, { sessions: sessions.length });
      return { sessions, target, history };
    }
    case "tmux_attach": {
      const sid = args?.sid as string;
      const name = (args?.session as string ?? "").trim();
      const auto = Boolean(args?.auto);
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux attach 仅支持 SSH 会话（演示）");
      // 闸同核心放宽到控制字符（sq 全覆盖后引号/反斜杠是合法 tmux 名）
      if (!name || /[\x00-\x1f\x7f]/.test(name)) throw apiError("invalid_input", "非法的 tmux 会话名（演示）");
      if (s.state === "Disconnected" || s.state === "Closed") {
        throw apiError("invalid_input", "会话未连接：请先重连再挂 tmux（演示）");
      }
      // 准入（下发前的复查；恢复现场的规划期预检与之同一份规则——demoTmuxAdmission）
      const why = demoTmuxAdmission(s, name);
      if (why) throw apiError("view_conflict", why);
      // 回执跟事实走（镜像核心 TmuxAttachOutcome）：已在目标上 = 无事可做、不回显；
      // 本视图的客户端在别的会话上 = switch-client；在 shell 里（含重连之后的新
      // shell）= 首次 attach。接入成功才落记录与绑定。
      if (s.tmux_attached !== name) {
        const verb = s.tmux_attached ? "tmux switch-client" : "tmux attach";
        pushTo(sid, `\r\n[演示] ${verb} -t '=${name}'\r\n`);
      }
      s.tmux_attached = name;
      s.tmux_bound = name;
      s.tmux_restore_due = false;
      audit("human", "tmux_attach", name, null, sid ?? null, { auto });
      return { confirmed: true, session: name, note: null };
    }
    // 主视图 × = 只分离当前 tmux 视图（统一视图语义）：回 shell，tmux 会话继续跑。
    // 显式分离同时清本视图的绑定（没有记录也清）——留着会把用户已经关掉的视图在
    // 下次重连时又接回去。
    case "tmux_detach": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux detach 仅支持 SSH 会话（演示）");
      const cur = s.tmux_attached;
      // 没有记录 = 没有客户端可拆（不出回显、不留痕）；「显式分离」的语义照样成立：
      // 绑定与待恢复标记一并清——用户说这个视图不再是 tmux 视图，重连后不该再自动接回
      if (cur) {
        pushTo(sid, `\r\n[detached (from session ${cur})]\r\n`);
        audit("human", "tmux_detach", cur, null, sid ?? null, {});
      }
      s.tmux_attached = null;
      s.tmux_bound = null;
      s.tmux_restore_due = false;
      return null;
    }
    // ---- tmux 新建会话：远端 new-session -d 的演示——名字白名单/同名预检口径与
    // 真实核心逐条对齐；创建只落清单条目（attached:0），接入由前端随后 tmux_attach ----
    case "tmux_session_create": {
      const sid = args?.sid as string;
      const name = normalizeTmuxSessionName(args?.name as string ?? "");
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 仅支持 SSH 会话（演示）");
      if (s.state === "Disconnected" || s.state === "Closed") {
        throw apiError("invalid_input", "会话未连接：请先重连再建 tmux 会话（演示）");
      }
      // 与核心同口径：先按 tmux 传统规则把点号/冒号转为下划线，再走原白名单；
      // 首字符不能是连字符，最长 64 字节（中文约 21 字），空格等仍拒绝。
      const nameChars = [...name];
      const nameOk = nameChars.length > 0
        && new TextEncoder().encode(name).length <= 64
        && /^[\p{L}\p{N}_]$/u.test(nameChars[0] ?? "")
        && nameChars.slice(1).every((c) => /^[\p{L}\p{N}_-]$/u.test(c));
      if (!nameOk) {
        throw apiError("invalid_input", "非法的 tmux 会话名：1–64 字节，首字符为字母/数字/中文/下划线，其余可含连字符；点号和冒号会转为下划线（演示）");
      }
      // 没有清单的会话懒建空清单；同一主机的别的标签已有清单则共用（建出的会话进的是
      // 服务器，别的标签下一次探测就看得到）
      const srv = demoTmuxServer(s, () => ({ available: true, version: "3.2a", sessions: [] }));
      if (srv.sessions.some((x) => x.name === name)) {
        throw apiError("invalid_input", `tmux 会话 ${name} 已存在（演示）`);
      }
      srv.sessions.push({ name, windows: 1, attached: 0, id: "$" + String(srv.sessions.length + 1) });
      pushTo(sid, `\r\n[演示] tmux new-session -d -s '${name}'\r\n`);
      audit("human", "tmux_session_create", name, null, sid ?? null, {});
      return null;
    }
    // ---- tmux 面板（一标签多 tmux 会话）：真实侧同连接开附加交互 PTY 通道跑
    // `tmux -u attach`；demo 以格子输出缓冲 + 回显演示，防呆口径与核心逐条对齐 ----
    case "tmux_pane_open": {
      const sid = args?.sid as string;
      const name = ((args?.session as string) ?? "").trim();
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 面板仅支持 SSH 会话（演示）");
      if (!name || /[\x00-\x1f\x7f]/.test(name)) throw apiError("invalid_input", "非法的 tmux 会话名（演示）");
      if (s.state !== "Connected" && s.state !== "Reconfirming") {
        throw apiError("invalid_input", "会话未连接，无法打开面板窗格（演示）");
      }
      if (s.tmux_attached === name) {
        throw apiError("view_conflict", `会话 ${name} 已在主视图（tmux attach）——同一会话不做两路视图（演示）`);
      }
      const panes = (s.panes ??= []);
      if (panes.some((p) => p.tmux_session === name)) throw apiError("invalid_input", `面板已包含会话 ${name}（演示）`);
      // 跨标签防呆（镜像核心 tmux_cross_tab_conflict）：同一主机的另一个标签正看着这个
      // 会话 → 拒绝开格，文案说得出在哪一边
      const elsewhere = demoTmuxViewedElsewhere(s, name);
      if (elsewhere) {
        throw apiError("view_conflict", `会话 ${name} ${DEMO_TMUX_CROSS_TAB_WHERE[elsewhere]}——同一会话不做两路视图（演示）`);
      }
      if (panes.length >= DEMO_PANE_MAX) throw apiError("invalid_input", `面板最多 ${DEMO_PANE_MAX} 个窗格（演示）`);
      // 没有清单的会话懒建 fixture（工作空间轮）：真实侧开格按名现场解析服务器 tmux
      // 会话，不依赖探针清单；demo 对齐——恢复建连的新会话没有 tmux 字段时补默认清单
      //（work+logs），名字不在其中仍按不存在拒绝（Gone 演练）。同一主机的别的标签已有
      // 清单则共用（见 demoTmuxServer）。
      const srv = demoTmuxServer(s, demoTmuxFactory);
      if (!srv.sessions.some((x) => x.name === name)) {
        throw apiError("invalid_input", `tmux 会话不存在：${name}（演示）`);
      }
      s.pane_seq = (s.pane_seq ?? 0) + 1;
      const cols = Number(args?.cols ?? 120), rows = Number(args?.rows ?? 32);
      panes.push({ pane_id: s.pane_seq, tmux_session: name, alive: true, out: paneBanner(name, false), handlers: [], cols, rows, line: "" });
      audit("human", "tmux_pane_open", `tmux -u attach -t '=${name}'`, null, sid ?? null, { tmux_session: name, pane_id: s.pane_seq, rebuild: false });
      return { pane_id: s.pane_seq, tmux_session: name, alive: true };
    }
    case "tmux_pane_subscribe": {
      const s = demoState.sessions.find((x) => x.id === (args?.sid as string));
      const p = s?.panes?.find((x) => x.pane_id === Number(args?.paneId));
      if (!p) throw apiError("invalid_input", "面板窗格不存在（演示）");
      const channel = args?.onEvent as { onmessage?: PaneHandler };
      // 单订阅者（真实 PaneMux 同模型）：新订阅替换旧订阅，补放当前缓冲
      p.handlers = channel?.onmessage ? [(m) => channel.onmessage!(m)] : [];
      if (p.out) for (const h of p.handlers) h(encoder.encode(p.out));
      return null;
    }
    // ---- tmux 会话大屏（监控墙）：真实侧一次 exec 抓全部会话 capture-pane 当前
    // 屏（帧协议/防碰撞在核心，demo 单对象直出）；demo 以 fixture 文本演示快照
    // 渲染。__wall_fetches 计数供 spec 断言轮询生命周期（关屏即停，不再空开枪）。
    case "tmux_wall_snapshot": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 大屏仅支持 SSH 会话（演示）");
      const wc = globalThis as { __wall_fetches?: number };
      wc.__wall_fetches = (wc.__wall_fetches ?? 0) + 1;
      const targets = (args?.targets ?? []) as { id?: string; name?: string }[];
      return targets.map((tg) => {
        const ent = (s.tmux?.sessions ?? []).find((x) => (tg.id ? x.id === tg.id : false) || x.name === tg.name);
        // ghost 夹具（spec 专用）：名单在、快照拍不到 = 离线遮罩路径的 demo 呈现
        if (!ent || ent.name === "ghost") return { ok: false, text: "", rows: 0 };
        return { ok: true, text: demoWallSnap(ent), rows: ent.wallRows ?? DEMO_WALL_ROWS };
      });
    }
    // ---- 大屏 pane 贴格子（tmux_wall_fit）：真实侧对单窗格会话发 resize-window
    // 并回执原样（attach 客户端在场照样贴；关墙恢复交还）。demo 记 __wall_fits
    // 供 spec 断言请求形状，把 wallRows 落进夹具=下一拍快照的 rows 字段
    // （pane_height 反馈环的镜像），并按「首次留存」记 wallOrig 原样回执。
    case "tmux_wall_fit": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 大屏仅支持 SSH 会话（演示）");
      const wc = globalThis as { __wall_fits?: { name: string; cols: number; rows: number }[] };
      const fits = (args?.fits ?? []) as { id?: string; name?: string; cols?: number; rows?: number }[];
      wc.__wall_fits = (wc.__wall_fits ?? []).concat(
        fits.map((f) => ({ name: String(f.name ?? ""), cols: Number(f.cols ?? 0), rows: Number(f.rows ?? 0) })),
      );
      const results: { id: string; name: string; orig_w: number; orig_h: number; orig_ws: string }[] = [];
      for (const f of fits) {
        const ent = (s.tmux?.sessions ?? []).find((x) => (f.id ? x.id === f.id : false) || x.name === f.name);
        if (!ent || ent.name === "ghost" || Number(f.rows) <= 0) continue;
        // 回执 orig=「本次 resize 前现值」（真核心同口径——上次贴格后的中间态；
        // 前端关墙恢复的留存走「首次留存」语义）。orig_ws 恒 ""=demo 无
        // window-size 概念，UNSET/manual 臂由核心真 sh 测试覆盖（spec 域不镜像）
        const prevCols = 80;
        const prevRows = ent.wallRows ?? DEMO_WALL_ROWS;
        if (!ent.wallOrig) ent.wallOrig = { cols: prevCols, rows: prevRows };
        ent.wallRows = Number(f.rows);
        results.push({ id: ent.id, name: ent.name, orig_w: prevCols, orig_h: prevRows, orig_ws: "" });
      }
      return results;
    }
    // ---- 关墙恢复（tmux_wall_fit_restore）：原样交还——夹具 rows 回原值、
    // wallOrig 清空（下次 fit 重新留存）。记 __wall_restores 供 spec 断言。
    case "tmux_wall_fit_restore": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 大屏仅支持 SSH 会话（演示）");
      const wc = globalThis as { __wall_restores?: { id: string; name: string; cols: number; rows: number; ws: string }[] };
      const items = (args?.items ?? []) as { id?: string; name?: string; cols?: number; rows?: number; ws?: string }[];
      wc.__wall_restores = (wc.__wall_restores ?? []).concat(
        items.map((it) => ({ id: String(it.id ?? ""), name: String(it.name ?? ""), cols: Number(it.cols ?? 0), rows: Number(it.rows ?? 0), ws: String(it.ws ?? "") })),
      );
      for (const it of items) {
        const ent = (s.tmux?.sessions ?? []).find((x) => (it.id ? x.id === it.id : false) || x.name === it.name);
        if (!ent || ent.name === "ghost") continue;
        if (Number(it.rows) > 0) ent.wallRows = Number(it.rows);
        ent.wallOrig = undefined;
      }
      return null;
    }
    // ---- 大屏键入（监控墙互动）：真实侧 tmux send-keys（服务端 API，零客户端）
    // + 立即补拍单格一趟往返；demo 以 fixture 输入行/屏行镜像（字面回显、Enter
    // 提交、C-c 清行、BSpace 退格——shell 同款最小语义）。__wall_inputs 计数供
    // spec 断言键入管线确实走了这条通道（而非节拍快照的巧合回显）。
    case "tmux_wall_input": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.kind !== "ssh") throw apiError("invalid_input", "tmux 大屏输入仅支持 SSH 会话（演示）");
      const wc = globalThis as { __wall_inputs?: number };
      wc.__wall_inputs = (wc.__wall_inputs ?? 0) + 1;
      const tg = (args?.target ?? {}) as { id?: string; name?: string };
      const ent = (s.tmux?.sessions ?? []).find((x) => (tg.id ? x.id === tg.id : false) || x.name === tg.name);
      if (!ent || ent.name === "ghost") return { ok: false, text: "", rows: 0 };
      const lit = String(args?.lit ?? "");
      const keys = (args?.keys ?? []) as string[];
      const submit = lit.includes("\r")
        || lit.includes("\n")
        || keys.some((k) => k === "Enter" || k === "C-m" || k === "C-j" || k === "KPEnter");
      // 键名白名单与核心 tmux_wall_key_ok 同口径（M- + 单可打印放行）——此前镜像
      // 无校验，spec 测不出前后端口径劈叉（审查轮 P2）
      const keyOk = (k: string) =>
        (k.length === 1 && /[a-z0-9]/i.test(k))
        || (k.length >= 2 && k.length <= 12 && /[a-z]/i.test(k[0]) && /^[a-z0-9-]+$/i.test(k.slice(1)))
        || (k.length === 3 && k[0] === "M" && k[1] === "-" && /[\x21-\x7e]/.test(k[2]));
      for (const k of keys) {
        if (!keyOk(k)) throw apiError("invalid_input", `非法键名：${k}（演示）`);
      }
      ent.wallIn = (ent.wallIn ?? "") + lit;
      for (const k of keys) {
        if (k === "Enter" || k === "C-m" || k === "C-j" || k === "KPEnter") {
          ent.wallOut = (ent.wallOut ?? "") + `${ent.wallIn}\n`;
          ent.wallIn = "";
        } else if (k === "BSpace") {
          ent.wallIn = ent.wallIn.slice(0, -1);
        } else if (k === "C-c") {
          ent.wallOut = (ent.wallOut ?? "") + (ent.wallIn ? `${ent.wallIn}^C\n` : "^C\n");
          ent.wallIn = "";
        }
      }
      // 墙视图里人类回车提交命令，同样证明新连接可用（KI-002）。
      if (submit) demoCompleteReconfirm(sid);
      return { ok: true, text: demoWallSnap(ent), rows: ent.wallRows ?? DEMO_WALL_ROWS };
    }
    case "tmux_pane_input": {
      const s = demoState.sessions.find((x) => x.id === (args?.sid as string));
      const p = s?.panes?.find((x) => x.pane_id === Number(args?.paneId));
      if (!p) throw apiError("invalid_input", "面板窗格不存在（演示）");
      if (!p.alive) throw apiError("invalid_input", "面板窗格已断开（演示）");
      const keys = String(args?.keys ?? "");
      for (const ch of keys) {
        if (p.renaming) {
          // (rename-session) 提示符（C-b $ 进入，**预填旧名**）：回车提交改名——格子名/
          // fixture 清单/主视图名牌原子跟上（真实侧探针按不可变 session_id 对账，demo
          // 单对象直改，spec 63 据此断言标题跟随）；Esc/C-c 取消；重名拒绝（真 tmux 同款
          // duplicate session，名字不变）；退格编辑；其余可见字符进名字行
          if (ch === "\r") {
            const next = p.line.trim();
            p.line = "";
            p.renaming = false;
            const old = p.tmux_session;
            if (next && next !== old && (s?.tmux?.sessions ?? []).some((x) => x.name === next)) {
              panePush(p, `\r\nduplicate session: ${next}\r\n${p.tmux_session}@demo:~$ `);
              continue;
            }
            if (next && next !== old) {
              p.tmux_session = next;
              const ent = (s?.tmux?.sessions ?? []).find((x) => x.name === old);
              if (ent) ent.name = next;
              if (s?.tmux_attached === old) s.tmux_attached = next;
              // 绑定跟着改名（镜像核心 tmux_reconcile_names）：横幅与自动恢复按当下名找它
              if (s?.tmux_bound === old) s.tmux_bound = next;
              audit("human", "tmux_rename_session", old, null, s?.id ?? null, { to: next });
            }
            panePush(p, `\r\n${p.tmux_session}@demo:~$ `);
          } else if (ch === "\x1b") {
            // Esc：真 tmux 同款——弃输入关提示符（demo 无状态行，直接回 shell 提示符）
            p.renaming = false;
            p.line = "";
            panePush(p, `\r\n${p.tmux_session}@demo:~$ `);
          } else if (ch === "\x03") {
            p.renaming = false;
            p.line = "";
            panePush(p, `^C\r\n${p.tmux_session}@demo:~$ `);
          } else if (ch === "\x7f") {
            if (p.line) { p.line = p.line.slice(0, -1); panePush(p, "\b \b"); }
          } else if (ch >= " ") {
            p.line += ch;
            panePush(p, ch);
          }
          continue;
        }
        if (p.sawPrefix) {
          // tmux 前缀（C-b）后的一键是 tmux 命令、不进 shell：d=脱离（demo_pane_exit 同款
          // 收尾，spec 63 据此断言 Ctrl+B 直达格子）；$=改会话名（真 tmux 在状态行弹
          // 「(rename-session) 名」输入框，demo 进 renaming 态等待提交——spec 63 据此
          // 断言输入法中文标点「￥」在前缀后被还原成 $、且改名提交后面板跟随）；其余
          // 命令 demo 不模拟
          p.sawPrefix = false;
          if (ch === "$") {
            // 真 tmux 同款：提示符**预填旧名**、光标在尾（直接打字=追加，须退格清行）
            p.line = p.tmux_session;
            p.renaming = true;
            panePush(p, `\r\n(rename-session) ${p.tmux_session}`);
            continue;
          }
          if (ch !== "d") continue;
          const idx = s?.panes?.findIndex((x) => x.pane_id === p.pane_id) ?? -1;
          if (idx >= 0) s?.panes?.splice(idx, 1);
          panePush(p, "\r\n[detached (from session " + p.tmux_session + ")]\r\n");
          paneEnd(p);
          audit("human", "tmux_pane_ended", p.tmux_session, null, s?.id ?? null, { pane_id: p.pane_id });
          break;
        }
        if (ch === "\r") {
          const cmd = p.line.trim();
          p.line = "";
          panePush(p, `\r\n${cmd ? `[演示] ${p.tmux_session}: ${cmd}\r\n` : ""}${p.tmux_session}@demo:~$ `);
        } else if (ch === "\x7f") {
          if (p.line) { p.line = p.line.slice(0, -1); panePush(p, "\b \b"); }
        } else if (ch === "\x03") {
          // Ctrl+C：shell 回显 ^C 并起新提示符（spec 63 据此断言控制字符改投格子）
          p.line = "";
          panePush(p, `^C\r\n${p.tmux_session}@demo:~$ `);
        } else if (ch === "\x02") {
          p.sawPrefix = true; // tmux 默认前缀：客户端吞下、不回显
        } else if (ch >= " ") {
          p.line += ch;
          panePush(p, ch);
        }
      }
      // 面板格子里回车提交命令，同样证明新连接可用（KI-002）。
      if (keys.includes("\r") || keys.includes("\n")) demoCompleteReconfirm(s?.id ?? "");
      return null;
    }
    case "tmux_pane_resize": {
      const s = demoState.sessions.find((x) => x.id === (args?.sid as string));
      const p = s?.panes?.find((x) => x.pane_id === Number(args?.paneId));
      if (!p) throw apiError("invalid_input", "面板窗格不存在（演示）");
      p.cols = Math.max(2, Number(args?.cols)); p.rows = Math.max(2, Number(args?.rows));
      return null;
    }
    case "tmux_pane_close": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      const idx = s?.panes?.findIndex((x) => x.pane_id === Number(args?.paneId)) ?? -1;
      if (!s || idx < 0) throw apiError("invalid_input", "面板窗格不存在（演示）");
      const [p] = s.panes!.splice(idx, 1);
      paneEnd(p);
      audit("human", "tmux_pane_close", p.tmux_session, null, sid ?? null, { pane_id: p.pane_id });
      return null;
    }
    // 演示专用：让后续指定次数 subscribe_output 瞬时失败（默认 1 次）
    case "demo_fail_subscribe": {
      demoState.failSubscribeCalls = Math.max(1, Number(args?.times ?? 1));
      return null;
    }
    // 演示专用：让指定主机的后续建连失败（默认 1 次，不建会话）
    case "demo_fail_connect": {
      const hid = args?.hostId as string;
      if (!demoState.hosts.some((x) => x.id === hid) && !demoState.quickHosts.has(hid)) {
        throw apiError("invalid_input", "HostNotFound（演示）");
      }
      demoState.failConnectHosts.set(hid, Math.max(1, Number(args?.times ?? 1)));
      return null;
    }
    // 演示专用：设置远端 tmux 会话清单（spec 造多会话场景；真实侧由探针产出）
    case "demo_tmux_fixture": {
      const s = demoState.sessions.find((x) => x.id === (args?.sid as string));
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      const names = (args?.sessions as string[] | undefined) ?? [];
      // 就地改写这台主机的服务器清单：同主机的标签共用同一份对象，都看得到
      const srv = demoTmuxServer(s, () => ({ available: true, version: "3.4", sessions: [] }));
      srv.available = true;
      srv.version = "3.4";
      srv.sessions = names.map((n, i) => ({ name: n, windows: 1, attached: 0, id: `$${i + 1}` }));
      return srv;
    }
    // 演示专用：格子在远端自行结束（用户 C-b d / exit——真实核心 exited 臂：摘格摘清单）
    case "demo_pane_exit": {
      const s = demoState.sessions.find((x) => x.id === (args?.sid as string));
      const idx = s?.panes?.findIndex((x) => x.pane_id === Number(args?.paneId)) ?? -1;
      if (!s || idx < 0) throw apiError("invalid_input", "面板窗格不存在（演示）");
      const [p] = s.panes!.splice(idx, 1);
      panePush(p, "\r\n[detached (from session " + p.tmux_session + ")]\r\n");
      paneEnd(p);
      audit("human", "tmux_pane_ended", p.tmux_session, null, s.id, { pane_id: p.pane_id });
      return null;
    }
    // R26：状态事件轮询面（demo 无事件通道——C1 connection_status 同款兜底）。
    // 契约对齐（十轮）：真实核心=每会话恒有一条全量投影；demo 原只回走过断链/
    // 重连演示流的稀疏集——现以会话表补全缺失条目（已有事件保留 attempt/detail）。
    case "session_state_feed": {
      const events = new Map(demoState.stateEvents);
      for (const s of demoState.sessions) {
        if (!events.has(s.id)) {
          events.set(s.id, {
            session_id: s.id,
            state: s.state as SessionStateEvent["state"],
            attempt: null,
            max_attempts: null,
            detail: null,
          });
        }
      }
      return [...events.values()];
    }
    case "resize":
      return null;
    case "read_screen": {
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      return { text: s ? s.out.slice(-2048) : "", cols: 120, rows: 32, cursor_row: 3, cursor_col: 16, alt_screen: false };
    }
    // 五轮架构：FE 尺寸对账看门狗轻探针（与真实后端同语义，尺寸同 read_screen 口径）
    case "pty_size": {
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      return [120, 32];
    }
    case "subscribe_output": {
      const sid = args?.sid as string;
      const channel = args?.onEvent as { onmessage?: Handler };
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (demoState.failSubscribeCalls > 0) {
        demoState.failSubscribeCalls--;
        throw apiError("ipc_failed", "输出订阅瞬时失败（演示注入）");
      }
      demoSubCounter += 1;
      const sub = `sub-demo-${demoSubCounter}`;
      if (channel?.onmessage) {
        s.handlers.push((m) => channel.onmessage!(m));
        s.subs.add(sub);
      }
      const attach: AttachOutput = { subscription_id: sub, checkpoint: demoCheckpoint(s), start_seq: s.seq };
      return attach;
    }
    case "unsubscribe_output": {
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      s?.subs.delete(args?.subscriptionId as string);
      return null;
    }
    case "resync_output": {
      const sid = args?.sid as string;
      const sub = args?.subscriptionId as string;
      const fromSeq = (args?.fromSeq ?? null) as number | null;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (!s.subs.has(sub)) throw apiError("invalid_input", `subscription 已过期或不存在：${sub}（演示）`);
      // 与真实口径一致：淘汰（环首已越过 from+1）→ checkpoint 路径
      if (fromSeq === null || s.ring.length === 0 || s.ring[0].seq > fromSeq + 1) {
        const r: ResyncOutput = { kind: "checkpointed", subscription_id: sub, checkpoint: demoCheckpoint(s), end_seq: s.seq };
        return r;
      }
      const events = s.ring.filter((r) => r.seq > (fromSeq ?? 0) && r.seq <= s.seq).map((r) => ({ seq: r.seq, data: r.data }));
      const r2: ResyncOutput = { kind: "replayed", subscription_id: sub, events, end_seq: s.seq };
      return r2;
    }
    case "debug_subscriptions": {
      const per = demoState.sessions
        .filter((s) => s.subs.size > 0)
        .map((s) => ({ session_id: s.id, subscription_ids: [...s.subs] }));
      const d: DebugSubscriptions = {
        active_count: per.reduce((a, p) => a + p.subscription_ids.length, 0),
        per_session: per,
      };
      return d;
    }
    case "output_activity": {
      // KI-148 镜像：每个在册会话距最近一次输出多久（毫秒；尚无输出则距建连）。
      // 全部在册会话都报，不按状态、不按有没有订阅者筛——筛选在前端
      const now = Date.now();
      return demoState.sessions.map((s) => ({ session_id: s.id, idle_ms: Math.max(0, now - s.lastOutAt) }));
    }
    case "session_brief": {
      const bs = demoState.sessions.find((x) => x.id === args?.sid);
      const cwd = demoState.briefCwdOverride === undefined ? "/var/log/nginx" : demoState.briefCwdOverride;
      return {
        cwd,
        running: [],
        pending_approvals: demoState.approvals.filter((a) => a.status === "pending").map((a) => a.id),
        env_summary: "TERM=xterm-256color；env 变更未追踪（V0）——printenv 核实",
        facts: [
          ...(cwd !== null ? [{ subject: "cwd", detail: cwd, status: "Confirmed" }] : []),
          { subject: "命令（human）", detail: "df -h → exit 0", status: "Confirmed" },
          // 与真实 brief::compute 对齐：控制权 fact = transitions 最近 3 条按序（无变迁则无此 fact）；
          // ISO-UTC → 本地 HH:MM:SS（与真实修复后口径一致，和操作记录时间线同区）
          ...(bs ? bs.transitions.slice(-3).map((t) => ({
            subject: "控制权",
            detail: `${new Date(t.ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })} · ${t.what}`,
            status: "Confirmed",
          })) : []),
          { subject: "SSH 现场", detail: "重连后进入重确认：仅内置只读白名单可用", status: "NeedsRecheck" },
        ],
        screen_summary: "/dev/vda1 40G 37G 3.1G 93% / | ops@prod-1:~$",
        goal: bs ? bs.goal : null,
      };
    }
    // P1-b（FR-10 V2）：命令块查询。demo 无 BlockIndex——按 sid 给**确定性**合成块
    //（时间相对 now，含失败/Agent 块，供面板断言与跳转最近失败）；
    // 真实侧唯一事实源在 term-core BlockIndex（read_blocks 只是只读投影）。
    case "read_blocks": {
      const sid = args?.sid as string;
      if (!demoState.sessions.some((x) => x.id === sid)) throw apiError("session_not_found", "SessionNotFound（演示）");
      const now = Date.now();
      const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
      const blk = (
        command: string, exit_code: number | null, source: string, startMs: number, durMs: number,
        exec_id: string | null = null, output = "", output_truncated = false,
      ) => ({ command, exit_code, source, start: iso(startMs + durMs), end: iso(startMs), exec_id, output, output_truncated });
      const catalog: Record<string, ReturnType<typeof blk>[]> = {
        "s-demo-0001": [
          blk("shutdown -h now", 0, "human", 20 * 60e3, 200),
          blk("df -h", 0, "human", 14 * 60e3, 300, null, "Filesystem      Size  Used Avail Use% Mounted on\n/dev/vda1        40G   21G   17G  56% /\ntmpfs           3.2G     0  3.2G   0% /dev/shm"),
          blk("du -sh /var/* | sort -h | tail -20", 0, "agent:claude-code", 11 * 60e3, 2400, "e-demo-1",
            "4.0K\t/var/crash\n2.1G\t/var/lib/docker\n3.4G\t/var/log"),
          blk("systemctl restart nginx", 1, "human", 7 * 60e3, 900, null,
            "Job for nginx.service failed because the control process exited with error code.\nSee \"systemctl status nginx.service\" and \"journalctl -xeu nginx.service\" for details."),
          blk("tail -n 50 /var/log/nginx/error.log", 0, "agent:claude-code", 4 * 60e3, 500, "e-demo-2",
            "2026/10/20 11:02:07 [error] 18812#18812: *44 connect() failed (111: Connection refused) while connecting to upstream",
            true),
        ],
      };
      // 附加块（spec 种入）：localStorage `ui.v2.blocksExtra:<sid>`，数组元素同
      // BlockInfo 形，追加在合成目录之后（=最新）。演练「新块经 OSC 133 推送
      // 即时上屏」的数据面；真实侧事实源在 term-core BlockIndex，无此旁路。
      let extra: ReturnType<typeof blk>[] = [];
      try { extra = JSON.parse(localStorage.getItem(`ui.v2.blocksExtra:${sid}`) ?? "[]"); }
      catch { /* 损坏种子忽略 */ }
      return [...(catalog[sid] ?? []), ...extra];
    }
    // ---- P2-b 输出触发器（演示镜像）：校验/归一与真实 set_rules 同口径，持久化在
    // localStorage（演示域无 vault）。命中路径（引擎/审批卡）由 Rust triggers_tests 钉住，
    // demo 无真实输出流可命中——如实不做假命中。----
        // ---- P3 会话现场恢复（演示镜像）：读 localStorage；快照由 spec 直接种入。
    // 采集侧（退出快照）是 Tauri 受控退出路径，演示域无对应入口——如实不做假采集。----
    case "read_restore": {
      try { return JSON.parse(localStorage.getItem("ui.v2.restore") ?? "[]"); }
      catch { return []; }
    }
    // ---- 内置 Agent 模型服务（演示镜像）：配置存 localStorage（演示域无 vault 密封）。
    // agent_send/agent_cancel/agent_history 是 Tauri 侧 agent-host 的运行面——demo 无法
    // 跑真实 agent loop，FE 的 realMode 门（inTauri && 已配置）保证不会走到这三个命令，
    // 走到即显式报错（不静默假装）。----
    case "agent_model_get": {
      try { return JSON.parse(localStorage.getItem("ui.v2.agentModel") ?? "null"); }
      catch { return null; }
    }
    case "agent_model_set": {
      const prev = (() => {
        try { return JSON.parse(localStorage.getItem("ui.v2.agentModel") ?? "null"); }
        catch { return null; }
      })() as { has_key?: boolean } | null;
      const key = (args?.apiKey ?? "") as string;
      const rec = {
        provider: args?.provider,
        base_url: args?.baseUrl ?? null,
        model: args?.model,
        has_key: key ? true : (prev?.has_key === true),
      };
      // 写路径包 try（审查二轮 FE2-6）：隐私模式 setItem 即抛——demo 读路径全包
      // 了，写漏三处；包上=仅本次生效，与 metrics togglePause 同口径
      try { localStorage.setItem("ui.v2.agentModel", JSON.stringify(rec)); } catch { /* 无持久化，仅本次生效 */ }
      return null;
    }
    case "agent_send":
    case "agent_cancel":
    case "agent_cancel_model":
    case "agent_history":
      throw apiError("invalid_input", "内置 Agent 的真实运行需要桌面应用（浏览器演示域只有演练外壳）");
case "read_triggers": {
      try { return JSON.parse(localStorage.getItem("ui.v2.triggers") ?? "[]"); }
      catch { return []; }
    }
    case "save_triggers": {
      const rules = (args?.rules ?? []) as import("./adapter/wire").TriggerRule[];
      if (rules.length > 32) throw apiError("invalid_input", "触发器最多 32 条（演示）");
      const norm = rules.map((r, i) => {
        const name = (r.name ?? "").trim();
        if (!name) throw apiError("invalid_input", `第 ${i + 1} 条规则缺少名称（演示）`);
        const pattern = (r.pattern ?? "").trim();
        try { new RegExp(pattern); }
        catch { throw apiError("invalid_input", `规则「${name}」正则无效（演示）`); }
        if (r.action === "SendKeys" && !(r.keys ?? "").length) {
          throw apiError("invalid_input", `规则「${name}」动作为「发送键序」，必须填写要发送的键序（演示）`);
        }
        if (r.action === "SendKeys") {
          // 键序转义校验与真实 decode_keys 同口径（\r \n \t \0 \\）
          const k = r.keys ?? "";
          for (let i = 0; i < k.length; i++) {
            if (k[i] !== "\\") continue;
            const n = k[i + 1];
            if (!["r", "n", "t", "0", "\\"].includes(n)) {
              throw apiError("invalid_input", `规则「${name}」键序转义无效——支持 \\r \\n \\t \\0 \\\\（演示）`);
            }
            i++;
          }
        }
        return {
          id: r.id?.trim() ? r.id.trim() : "t-" + Math.random().toString(16).slice(2, 10),
          name,
          pattern,
          action: r.action,
          keys: r.action === "SendKeys" ? (r.keys ?? "") : null,
          enabled: r.enabled ?? true,
          cooldown_secs: Math.min(3600, Math.max(5, Math.round(r.cooldown_secs || 60))),
        };
      });
      try { localStorage.setItem("ui.v2.triggers", JSON.stringify(norm)); } catch { /* 无持久化，仅本次生效 */ }
      return norm;
    }
    // R9：人类→Agent 委托入口。镜像真实后端语义——trim 后空串归一为 null（清除）、
    // 仅人类可设、goal_set 审计留痕（command 位记目标文本，payload 记 cleared）。
    case "set_session_goal": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      const raw = args?.goal as string | null | undefined;
      const trimmed = raw == null ? null : raw.trim();
      s.goal = trimmed ? trimmed : null;
      // 与真实 set_session_goal 的 note_transition 对齐（文案逐字同 core-session）
      s.transitions.push({
        ts: new Date().toISOString(),
        what: s.goal ? "人类更新任务目标（Agent 读简报可见）" : "人类清除任务目标",
      });
      audit("human", "goal_set", s.goal, null, sid, { cleared: s.goal === null });
      return null;
    }
    case "set_tab_name": {
      // KI-103：标签自定名同步到会话（真实 SessionManager.set_tab_name 同语义）。
      // 空串/纯空白归一 null（清除，展示退回 host_name）；会话已不在（竞态）静默
      // no-op——与真实侧一致，改名不该因会话刚关而报错。采集侧 demo 无对应入口
      //（quit_app no-op），不造假；read_restore 透传种子快照里的 tab_name。
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) return null;
      const raw = args?.name as string | null | undefined;
      const trimmed = raw == null ? null : raw.trim();
      s.tab_name = trimmed ? trimmed : null;
      return null;
    }
    case "set_view_id": {
      // 视图身份同步到会话（真实 SessionManager.set_view_id 同语义）：trim、空串归一
      // null（清除）、截断到 64 字符；会话已不在（竞态）静默 no-op。demo 无退出采集，
      // read_restore 透传种子快照里的 view_id。
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) return null;
      const raw = args?.viewId as string | null | undefined;
      const trimmed = raw == null ? null : Array.from(raw.trim()).slice(0, 64).join("");
      s.view_id = trimmed ? trimmed : null;
      return null;
    }
    case "list_approvals": {
      // R42（§6.7）「可用目的」按会话**当前**目标投影（真实 list_approvals 同款）：
      // 请求之后补写的目标，复核时也看得到；无目标即缺失。
      // 契约对齐（十轮）：pendingOnly=true 只回 pending（真实 ApprovalFilter 同款，
      // demo 原恒回全量）。
      const pendingOnly = args?.pendingOnly === true;
      return demoState.approvals
        .filter((a) => !pendingOnly || a.status === "pending")
        .map((a) => ({
          ...a,
          segment_report: a.segment_report.map((s) => ({ ...s })),
          purpose: demoState.sessions.find((x) => x.id === a.session_id)?.goal ?? null,
        }));
    }
    case "set_autonomy": {
      // ② demo 镜像：开/关授权 + 审计留痕（真实实现见 core-session set_autonomy）
      const id = args?.agentId as string;
      if (args?.enable) demoState.autonomy.add(id);
      else demoState.autonomy.delete(id);
      audit("human", "autonomy_set", null, null, null, { agent: id, enable: args?.enable === true });
      return null;
    }
    case "autonomy_list": {
      return [...demoState.autonomy].map((agent_id) => ({ agent_id, expires_at: null }));
    }
    case "query_records": {
      // ④ demo 镜像：按会话/种类/来源/时间/条数过滤（新→旧；since>=、until<= 与核心
      // 端点语义一致；真实实现见 core-session query_records——Agent 侧强制只查自己
      // 的记录，demo 里 invoke 只来自人类 UI，不做该投影）
      const f = (args?.filter ?? {}) as {
        sessionId?: string | null; agentId?: string | null; kind?: string | null;
        since?: string | null; until?: string | null; limit?: number;
      };
      return demoState.records
        .filter((r) =>
          (f.sessionId ? r.session_id === f.sessionId : true)
          && (f.kind ? r.kind === f.kind : true)
          && (f.agentId ? r.agent_id === f.agentId : true)
          && (f.since ? r.ts >= f.since : true)
          && (f.until ? r.ts <= f.until : true))
        .slice(0, f.limit ?? 200);
    }
    case "export_records": {
      // ④ demo 镜像：同样的过滤，计数返回；demo 无文件系统不落盘，路径如实说明
      const f = (args?.filter ?? {}) as {
        sessionId?: string | null; agentId?: string | null; kind?: string | null;
        since?: string | null; until?: string | null; limit?: number;
      };
      const n = demoState.records
        .filter((r) =>
          (f.sessionId ? r.session_id === f.sessionId : true)
          && (f.kind ? r.kind === f.kind : true)
          && (f.agentId ? r.agent_id === f.agentId : true)
          && (f.since ? r.ts >= f.since : true)
          && (f.until ? r.ts <= f.until : true))
        .length;
      audit("human", "records_export", null, null, null, { count: n });
      return { count: n, path: "（演示模式不落盘；真实应用导出到 records-export\\records-<时间戳>.jsonl）" };
    }
    case "check_update": {
      // 发布轮 demo 镜像：演示域永远无新版本（不造假升级提示），形状与真机一致。
      // ?autoupdater 场景例外：与 updater_info 同旗标，检测/安装同一出处（真实
      // 语义在 Rust 侧同源：check_update 改道时也读同一份清单）。
      if (demoState.autoupdaterFake) {
        return { current: pkgVersion, latest: "99.0.0", hasUpdate: true, url: "https://example.com/TinySSH/releases/tag/v99.0.0", error: null };
      }
      // current 吃 package.json 版本（与关于卡同源）——手动检测的
      // 「已是最新（v…）」toast 要报出与界面一致的版本号，0.0.0 占位是假话
      return { current: pkgVersion, latest: null, hasUpdate: false, url: null, error: null };
    }
    case "updater_info": {
      // 便携自更新轮 demo 镜像：默认无此命令（demo 无 updater，App 侧 catch 吞掉
      // → 按钮不出现，与旧行为一致）；?autoupdater 场景回可自动更新的便携构建。
      if (!demoState.autoupdaterFake) throw apiError("not_available", "demo 无 updater_info");
      // platform 与真机同源取 std::env::consts::OS 的值（Windows 上是 "windows"）
      return { configured: true, supported: true, platform: "windows", channel: "portable" };
    }
    case "updater_install": {
      // ?autoupdater 场景桩：回「已是最新」（false）走「已是最新版本」toast 路径；
      // 真实换身/重启不进 demo。无旗标时同 updater_info 如实拒绝。
      if (!demoState.autoupdaterFake) throw apiError("not_available", "demo 无 updater_install");
      return false;
    }
    case "export_diagnostics": {
      // 发布轮 demo 镜像：demo 无文件系统不落盘，路径如实说明（同 export_records 姿势）
      audit("human", "diagnostics_export", null, null, null, undefined);
      return "（演示模式不落盘；真实应用导出到 diagnostics\\tinyssh-diagnostics-<时间戳>.txt）";
    }
    case "vault_backup": {
      // R07 demo 镜像：真实应用运行中也可备份（VACUUM INTO），落数据目录 backups/
      audit("human", "vault_backup", null, null, null, undefined);
      return { path: "（演示模式不落盘；真实应用导出到数据目录 backups\\tinyssh-<时间戳>.db）", bytes: 0 };
    }
    case "remember_approval": {
      // 「批准并记住」demo 镜像：只写规则（demo 态并入 audit 留痕）+ 审计，不动卡；
      // 决定仍走 decide_approval。真实实现见 core-session remember_approval。
      const id = args?.id as string;
      const it = demoState.approvals.find((a) => a.id === id);
      if (!it) throw apiError("invalid_input", "no such approval");
      const patterns: string[] = [];
      if (typeof args?.ttlMinutes === "number") {
        patterns.push(...it.segment_report
          .filter((s) => s.verdict.startsWith("pending:"))
          .map((s) => s.segment));
        if (patterns.length === 0) patterns.push(it.command.trim());
      } else if (typeof args?.pattern === "string" && args.pattern.trim()) {
        patterns.push(args.pattern.trim());
      } else {
        throw apiError("invalid_input", "需要 ttlMinutes 或 pattern");
      }
      audit("human", "approval_remember", it.command, null, it.session_id, { patterns });
      return patterns;
    }
    case "decide_approval": {
      const id = args?.id as string;
      // 契约对齐（十轮）：未知 decision 显式报错（真实 main.rs 同款 invalid_input），
      // 不再静默按 approve 处理
      const decision = args?.decision as string;
      if (decision !== "approve" && decision !== "deny" && decision !== "edit") {
        throw apiError("invalid_input", "bad decision");
      }
      const it = demoState.approvals.find((a) => a.id === id);
      if (it) {
        // 镜像真实 mark_edited：原始请求保留在 command，实际放行文入 edited_command（PV R1 对齐）
        const edited = typeof args?.edited === "string" && args.edited ? args.edited : null;
        it.status = (args?.decision === "deny" ? "denied"
          : args?.decision === "edit" ? "approved_edited" : "approved") as string;
        if (args?.decision === "edit" && edited) it.edited_command = edited;
        const allowed = args?.decision === "edit" && edited ? edited : it.command;
        const label = it.status === "denied" ? "拒绝" : it.status === "approved_edited" ? "批准（编辑后）" : "批准";
        pushTo(it.session_id, "\r\n[审批] " + allowed + " → " + label + "\r\n");
        const deny = args?.decision === "deny";
        // 镜像真实修复：拒绝同样留命令全文（审计对称，拒的是什么可核对）。
        // 真机 deny 是两条：approval_decision{decision:"deny"} + approval_denied（都带命令）
        audit("human", "approval_decision", allowed, null, it.session_id,
          { decision: args?.decision === "deny" ? "deny" : args?.decision === "edit" ? "approve_edited" : "approve" });
        if (deny) audit("human", "approval_denied", allowed, null, it.session_id);
      }
      return null;
    }
    case "set_control": {
      const sid = args?.sid as string;
      const owner = args?.owner as "Human" | "Agent";
      const s = demoState.sessions.find((x) => x.id === sid);
      if (s) s.control_owner = owner;   // 焦点会话的「控制权」chip 随之翻转
      // R42（§6.7）：控制权到过 Agent 即永久留下「曾被持有」印记（接管不抹历史）
      if (s && owner === "Agent") s.ever_agent_owned = true;
      demoState.owner = owner;
      const stopping = args?.stopRunning === true;
      // 与真实 set_control 的 note_transition 对齐（文案逐字同 core-session）
      if (s) s.transitions.push({
        ts: new Date().toISOString(),
        what: owner === "Human"
          ? "人类接管（交接前未开始的请求全部作废）"
          : "人类交还（Agent 先读简报，再重新决定动作）",
      });
      // 接管作废该会话的全部待审批（真实契约：作废范围 = 该会话旧请求）
      const voidedCount = owner === "Human"
        ? demoState.approvals.filter((a) => a.status === "pending" && (!sid || a.session_id === sid)).length
        : 0;
      if (voidedCount > 0) {
        for (const a of demoState.approvals) {
          if (a.status === "pending" && (!sid || a.session_id === sid)) {
            a.status = "voided";
            // 镜像真实修复：作废逐条留痕（reason=takeover）
            audit("human", "approval_voided", a.command, a.agent_id, a.session_id, { reason: "takeover", agent: a.agent_id });
          }
        }
      }
      pushTo(sid, owner === "Human"
        ? "\r\n⏸ 控制权 → 人类（Agent 请求已冻结，旧请求作废）\r\n"
        : "\r\n▶ 控制权 → Agent（请先读取现场简报再决定后续动作）\r\n");
      audit("human", owner === "Human" ? "takeover" : "handback", null, null, sid ?? null);
      return {
        frozen: owner === "Human",
        voided_approvals: voidedCount,
        paused_queue: stopping ? ["x-demo-9a"] : [],
        stopped: stopping ? [["x-demo-1f", { Exited: 0 }]] : [],
        brief: {},
      };
    }
    // R42（§6.7）：首次委托/交还的**受控转换**（Human-only）——镜像真实
    // delegate_session：内部走 handback（owner 翻 Agent），goal 可选且 **None 时
    // 保留既有目标**（与 set_session_goal 的 None=清除不同），审计 session_delegated
    // 只记 goal_present（目标文本不进审计载荷）。
    case "delegate_session": {
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      if (s.control_owner === "Agent") throw apiError("invalid_input", "已移交会话不得二次移交（演示）");
      s.control_owner = "Agent";
      demoState.owner = "Agent";
      s.ever_agent_owned = true;
      const raw = args?.goal as string | null | undefined;
      const g = typeof raw === "string" ? raw.trim() : "";
      if (g) s.goal = g;
      s.transitions.push({ ts: new Date().toISOString(), what: "人类交还（Agent 先读简报，再重新决定动作）" });
      audit("human", "session_delegated", null, null, sid, { goal_present: !!g });
      pushTo(sid, "\r\n▶ 控制权 → Agent（请先读取现场简报再决定后续动作）\r\n");
      return null;
    }
    case "shell_capability": {
      // 真实侧只读查询会话的 shell 集成态；demo 不做注入 → 恒「未就绪」，
      // 首次委托对话框据此如实告知「委托后 Agent 只能走 exec 模式」。
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      const h = s ? demoState.hosts.find((x) => x.id === s.host_id) : null;
      const hostSetting = (h as { shell_integration?: boolean } | null | undefined)?.shell_integration !== false;
      return { integration_present: false, prompt_ready: false, host_setting: hostSetting };
    }
    case "exec_human": {
      const sid = args?.sid as string;
      const command = args?.command as string;
      // 镜像真实（C3/B12）：集成关闭主机的命令框（Shell 模式）执行前拒绝——
      // available 载荷与核心同形状（FE 据此呈示 Fresh 指引）
      const s0 = demoState.sessions.find((x) => x.id === sid);
      const h0 = s0 ? demoState.hosts.find((x) => x.id === s0.host_id) : null;
      if (h0 && (h0 as { shell_integration?: boolean }).shell_integration === false) {
        throw apiError("shell_integration_unavailable",
          "Shell 模式不可用：该主机未启用 shell 集成", { available: { integration_present: false, prompt_ready: false, host_setting: false } });
      }
      pushTo(sid, "\r\n" + command + "\r\n（演示输出）total 48K\r\n");
      audit("human", "exec", command, null, sid ?? null);
      // 人类命令框成功执行同样算新连接已核实（KI-002）。
      demoCompleteReconfirm(sid);
      return { stdout: "", exit_code: 0 };
    }
    case "read_host_metrics": {
      // 监控条（命令框退役轮）：固定 /proc 形状 + 随时间推进的计数器——CPU/网速
      // 差分呈现真实跳动感。CPU 计数器必须**严格单调**（真实 /proc 如此）：total
      // 恒速 +100/s，busy 份额按 sin 缓摆（19%–37%）——不能用「每档换 idle 占比」
      // 的写法，那会让 idle 在跨档时负增长，差分出 null。不落审计（与真实后端
      // 「直连通道不进审计」对齐——3s 轮询不能刷审计流）。
      const sid = args?.sid as string;
      if (!demoState.sessions.some((x) => x.id === sid)) throw apiError("session_not_found", "SessionNotFound（演示）");
      const t = Math.floor(Date.now() / 1000);
      const total = 40000000 + t * 100;
      const usage = Math.floor(2800 + 900 * Math.sin(t / 17));
      const idle = total - usage;
      const user = Math.floor(usage * 0.5);
      const up = 47500 + (t % 86400);
      const rx = 8_000_000_000 + t * 6100;
      const tx = 1_200_000_000 + t * 10300;
      const load1 = (0.32 + (t % 7) * 0.11).toFixed(2);
      return [
        `cpu  ${user} 120 ${usage - user} ${idle} 0 1200 300 0 0 0`,
        "cpu0 200 0 210 2900 0 75 18 0 0 0",
        "MemTotal:       24210112 kB",
        "MemFree:         1200332 kB",
        "MemAvailable:   18350080 kB",
        "Buffers:         2210400 kB",
        "Cached:          9210400 kB",
        `${up}.42 ${(up * 100).toFixed(2)}`,
        `${load1} 0.18 0.12 2/1234 5678`,
        " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
        `  eth0: ${rx} 90000000    0    0    0     0          0         0 ${tx} 62000000    0    0    0     0       0          0`,
        "    lo: 7200312    5400    0    0    0     0          0         0 7200312    5400    0    0    0     0       0          0",
        "==DF==",
        "/dev/vda1  61873092  32549412  26156664  56% /",
      ].join("\n");
    }
    case "read_npu_metrics": {
      // 监控面板轮（模拟）：prod-1 视作 2×910B2C 的 Ascend 节点，返回与真机
      // 相同形状的 npu-smi 默认表格（瞬时值，无差分需求）；其余主机 NO_NPU——
      // 与真实后端「无 npu-smi 返回标记」对齐，前端据此隐藏 NPU 区。数值随
      // sin 缓摆出生命体征；不落审计（与直连通道不进审计对齐）。
      const sid = args?.sid as string;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "SessionNotFound（演示）");
      if (s.host_id !== "h-prod1") return "NO_NPU";
      const t = Math.floor(Date.now() / 1000);
      const aic = (i: number, base: number, amp: number) =>
        Math.max(0, Math.round(base + amp * Math.sin(t / 13 + i * 2.1)));
      const hbmU = (i: number) => 41000 + i * 2200 + Math.round(900 * Math.sin(t / 19 + i));
      const pwr = (i: number) => (66 + 22 * Math.sin(t / 11 + i * 1.3)).toFixed(1);
      const line1 = (i: number, name: string, health: string, pw: string, temp: number) =>
        `| ${i}       ${name}            | ${health}            | ${pw}         ${temp}               0    / 0             |`;
      const line2 = (bus: string, a: number, hU: number) =>
        `| 0       0                 | ${bus}  | ${a}            0 / 0 ${hU}/ 65536           |`;
      const n1 = Math.round(60 + 7 * Math.sin(t / 21));
      const n2 = Math.round(57 + 9 * Math.sin(t / 27 + 1.4));
      return [
        "==NPU==",
        "+------------------------------------------------------------------------------------------------+",
        "| npu-smi 24.1.rc2                           Version: 24.1.rc2                                   |",
        "+---------------------------+---------------+----------------------------------------------------+",
        "| NPU     Name              | Health        | Power(W)     Temp(C)         Hugepages-Usage(page) |",
        "| Chip    Device            | Bus-Id        | AICore(%)    Memory-Usage(MB)  HBM-Usage(MB)       |",
        "+===========================+===============+====================================================+",
        line1(0, "910B2C", "OK", pwr(0), n1),
        line2("0000:5A:00.0", aic(0, 28, 26), hbmU(0)),
        "+===========================+===============+====================================================+",
        line1(1, "910B2C", "Warning", pwr(1), n2),
        line2("0000:19:00.0", aic(1, 46, 30), hbmU(1)),
        "+===========================+===============+====================================================+",
      ].join("\n");
    }
    case "read_self_metrics": {
      // 自身开销（本轮，模拟）：形状与真实后端一致（cpu_pct 恒有值——真实核心
      // 首样为 null，FE 以「—」呈现；demo 供恒定有效值便于浏览器域断言刷新）。
      // CPU 按 sin 缓摆 2%–7%，工作集/提交随毫秒时钟慢漂，肉眼观感有生命体征。
      const t = Date.now();
      return {
        cpu_pct: +(4.5 + 2.5 * Math.sin(t / 9000)).toFixed(1),
        ws_mb: 188 + Math.round(14 * Math.sin(t / 47000)),
        commit_mb: 236 + Math.round(10 * Math.sin(t / 61000)),
      };
    }
    case "send_keys": {
      const sid = args?.sid as string;
      const keys = (args?.keys as string) ?? "";
      // 演示 shell 唯一会「执行」的命令：ping（见 demoPingStart）。跑表中 Ctrl+C = 停表出统计
      const lines = demoFeedLine(sid, keys);
      if (demoPings.has(sid) && keys.includes("\x03")) {
        demoPingStop(sid, true);
        return null;
      }
      const s = demoState.sessions.find((x) => x.id === sid);
      pushTo(sid, keys);
      // 终端里回车提交命令 = 人类已在新连接上操作（KI-002）。
      if (keys.includes("\r") || keys.includes("\n")) demoCompleteReconfirm(sid);
      // tmux：重连后带「待恢复的现场」、用户不等恢复自己开始敲键 = 本轮连接不恢复
      //（镜像核心 TmuxView::user_takes_over）
      if (s) demoTmuxUserTakesOver(s);
      const cmd = [...lines].reverse().find((l) => /^ping(\s|$)/.test(l.trim()));
      if (s && s.state === "Connected" && cmd !== undefined) demoPingStart(sid, cmd);
      return null;
    }
    // ---- 十八轮：会话日志（demo 内存态，无真实文件；真实核心落 data/logs 并经 pump tap 写入）----
    case "set_session_logging": {
      const sid = args?.sid as string;
      const enabled = !!args?.enabled;
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "SessionNotFound（演示）");
      s.logging = enabled;
      return enabled ? "C:\\demo\\logs\\" + s.host_name.replace(/[\\/:*?"<>| ]/g, "_") + "_demo.log（演示）" : null;
    }
    case "session_log_path": {
      const s = demoState.sessions.find((x) => x.id === (args?.sid as string));
      if (!s) throw apiError("session_not_found", "SessionNotFound（演示）");
      return s.logging ? "C:\\demo\\logs\\" + s.host_name.replace(/[\\/:*?"<>| ]/g, "_") + "_demo.log（演示）" : null;
    }
    // ---- C1 建连尝试（R19；demo 同契约，无事件机制——探针经 connection_status 轮询）----
    // 十七轮「快速连接」：begin_connection_draft 校验+注册内存态快速主机后与
    // begin_connection 走完全相同的建连体（TOFU 按 address 同口径）。
    case "begin_connection_draft":
    case "begin_connection": {
      let hid: string;
      if (cmd === "begin_connection_draft") {
        const d = (args?.draft ?? {}) as {
          name?: string; address?: string; port?: number; username?: string;
          auth: import("./adapter/wire").AuthDraft; charset?: "utf-8" | "gbk";
        };
        const address = (d.address ?? "").trim();
        const username = (d.username ?? "").trim();
        if (!address || !username) throw apiError("invalid_input", "地址与用户名都不能为空（演示）");
        if (!/^[a-zA-Z0-9._-]{1,253}$/.test(address)) throw apiError("invalid_input", "地址格式不对——应为 IP 或域名（演示）");
        const port = d.port ?? 22;
        if (!Number.isInteger(port) || port <= 0 || port > 65535) throw apiError("invalid_input", "端口必须是 1–65535 的数字（演示）");
        let auth_type: string;
        let ident_id: string | null = null;
        if (d.auth === "Agent") {
          auth_type = "Agent";
        } else if (d.auth && typeof d.auth === "object" && "Password" in d.auth) {
          if (!d.auth.Password.password) throw apiError("invalid_input", "请输入密码（演示）");
          auth_type = "Password";
        } else if (d.auth && typeof d.auth === "object" && "Key" in d.auth) {
          const iid = d.auth.Key.identity_id;
          if (!demoState.identities.some((x) => x.id === iid)) throw apiError("invalid_input", "所选密钥不存在或已删除（演示）");
          auth_type = "Key";
          ident_id = iid;
        } else {
          throw apiError("invalid_input", "快速连接需要显式认证方式（密码/密钥/Agent）（演示）");
        }
        const name = (d.name ?? "").trim() || (port === 22 ? `${username}@${address}` : `${username}@${address}:${port}`);
        hid = "quick-demo-" + String(demoSeq++).padStart(4, "0");
        demoState.quickHosts.set(hid, { id: hid, name, address, port, username, auth_type, charset: d.charset ?? "utf-8", ...(ident_id ? { ident_id } : {}) });
      } else {
        hid = args?.hostId as string;
      }
      const opts = (args?.opts ?? {}) as { new_session?: boolean; local_shell?: string };
      const TERMINAL = ["Ready", "Failed", "Cancelled", "CancelCloseFailed"];
      if (!opts.new_session) {
        for (const a of demoState.attempts.values()) {
          if (a.hostId === hid && a.actor === "human" && !TERMINAL.includes(a.info.phase)) return a.info;
        }
      }
      const aid = "at-demo-" + String(demoSeq++).padStart(4, "0");
      const entry = { info: { attempt_id: aid, host_id: hid, actor: "human", phase: "Connecting", session_id: null, created_at: new Date().toISOString(), error: null } as import("./adapter/wire").AttemptInfo, hostId: hid, actor: "human" };
      demoState.attempts.set(aid, entry);
      const setPhase = (phase: import("./adapter/wire").AttemptPhase) => { entry.info.phase = phase; };
      void (async () => {
        try {
          const h = demoState.hosts.find((x) => x.id === hid) ?? demoState.quickHosts.get(hid);
          if (!h) throw apiError("invalid_input", "HostNotFound（演示）");
          // 演示专用：预置的建连失败（恢复事务部分失败场景）——先于指纹/双因素门，
          // 与「主机不可达」同口径：attempt 落 Failed，不建会话
          const failLeft = demoState.failConnectHosts.get(h.id) ?? 0;
          if (failLeft > 0) {
            demoState.failConnectHosts.set(h.id, failLeft - 1);
            throw apiError("connect_failed", "连接失败: 主机不可达（演示）");
          }
          // ProxyJump 镜像：逐跳 TOFU——跳板卡先于目标卡挂起（真实门序同构）
          await jumpHopTofuMirror(h.id, aid, setPhase);
          if (h.address !== "local" && !demoState.trusted.has(h.address)) {
            setPhase("TrustRequired");
            const ok = await new Promise<boolean>((resolve) => {
              demoState.pendingKeys.push({
                pk: {
                  id: "hk-demo-" + demoSeq++, host_id: h.id, host_name: h.name, address: h.address,
                  port: h.port ?? 22, issue: "FirstSeen", fingerprint: "SHA256:DemoFingerprint-" + h.name,
                  previous_fingerprint: null, created_at: new Date().toISOString(), attempt_id: aid,
                },
                resolve,
              });
            });
            if (demoState.cancelledAttempts.has(aid)) throw apiError("cancelled", "已取消");
            if (!ok) throw apiError("host_key_rejected", "主机指纹验证失败（演示：已拒绝该主机指纹）");
            setPhase("Authenticating");
          }
          if (h.address === "otp.demo" || h.address === "otp2.demo") {
            setPhase("ChallengeRequired");
            const answer = await new Promise<string | null>((resolve) => {
              demoState.pendingPrompts.push({
                item: { id: "ap-demo-" + demoSeq++, host_id: h.id, host_name: h.name, name: "otp", instructions: "", prompt: "Verification code (OTP):", echo: h.address !== "otp2.demo", created_at: new Date().toISOString(), attempt_id: aid },
                resolve,
              });
            });
            if (demoState.cancelledAttempts.has(aid)) throw apiError("cancelled", "已取消");
            if (!answer) throw apiError("connect_failed", "连接失败: 服务器要求额外交互认证（2FA），人工应答被取消或超时");
            setPhase("Authenticating");
          }
          if (h.address === "10.0.0.12") throw apiError("auth_failed", "AuthFailed（演示：认证失败）");
          // 与 create_session 同构建会话（同步快路径）
          const sid = "s-demo-" + String(demoSeq++).padStart(4, "0");
          demoState.sessions.push({ id: sid, host_id: h.id, host_name: h.name, kind: h.address === "local" ? "local" : "ssh", state: "Connected", control_owner: "Human", created_at: new Date().toISOString(), host_snapshot: hostSnapOf(h), goal: null, ever_agent_owned: false, transitions: [], out: `ops@${h.name}:~$ `, handlers: [], seq: 0, ring: [], subs: new Set<string>(), lastOutAt: Date.now(), forwards: [], local_shell: h.address === "local" ? (opts.local_shell ?? null) : null });
          // tmux 联动镜像（attempt 路径，与 create_session 分支同构）：启动命令回显
          //（真实核心于提示符处执行、回显可见是设计使然）；SSH 会话预置 tmux fixture
          const sessNew = demoState.sessions.find((x) => x.id === sid)!;
          const scNew = h.startup_command?.trim();
          if (scNew) sessNew.out += `\r\n[演示] ${scNew}\r\n`;
          if (h.address !== "local") {
            // 工作空间轮：出厂 fixture 与 create_session 分支同形（work+logs 双会话）
            sessNew.tmux = demoTmuxServer(sessNew, demoTmuxFactory);
          }
          if (!h.id.startsWith("quick-")) {
            // 十七轮：快速主机不进元数据（真实核心 vault 侧 EXISTS 守卫同语义）
            const m = demoState.hostMeta.get(h.id) ?? { favorite: false, last_connected_at: null };
            m.last_connected_at = new Date().toISOString();
            demoState.hostMeta.set(h.id, m);
          }
          audit("human", "session_created", null, null, sid);
          if (demoState.cancelledAttempts.has(aid)) {
            // 已提交未投递窗口取消：核心立即关闭刚创建会话（DC1.2）
            const si = demoState.sessions.findIndex((x) => x.id === sid);
            if (si >= 0) demoState.sessions.splice(si, 1);
            entry.info.session_id = null;
            setPhase("Cancelled");
            audit("human", "connection_cancelled_closed", null, null, null);
            return;
          }
          entry.info.session_id = sid;
          setPhase("Ready");
        } catch (e) {
          const err = e as { kind?: string; message?: string };
          if (demoState.cancelledAttempts.has(aid) || err?.kind === "cancelled") {
            entry.info.session_id = null;
            entry.info.error = null;
            setPhase("Cancelled");
            audit("human", "connection_cancelled", null, null, null);
          } else {
            entry.info.error = { kind: err?.kind ?? "connect_failed", message: err?.message ?? "建连失败" };
            setPhase("Failed");
            audit("human", "connection_failed", err?.kind ?? "connect_failed", null, null);
          }
        }
      })();
      return entry.info;
    }
    case "connection_status": {
      const aid = args?.attemptId as string;
      const a = demoState.attempts.get(aid);
      if (!a) throw apiError("session_not_found", "AttemptNotFound（演示）");
      return a.info;
    }
    case "cancel_connection": {
      const aid = args?.attemptId as string;
      const a = demoState.attempts.get(aid);
      if (!a) return { outcome: "not_found" };
      const TERMINAL = ["Ready", "Failed", "Cancelled", "CancelCloseFailed"];
      if (TERMINAL.includes(a.info.phase) || (a.info.phase === "Ready" && a.info.session_id)) return { outcome: "not_found" };
      if (a.info.session_id && a.info.phase !== "Ready") {
        // 已提交未投递窗口：立即关闭刚创建会话
        const sid = a.info.session_id;
        const si = demoState.sessions.findIndex((x) => x.id === sid);
        if (si >= 0) demoState.sessions.splice(si, 1);
        a.info.session_id = null;
        a.info.phase = "Cancelled";
        demoState.cancelledAttempts.add(aid);
        audit("human", "connection_cancelled_closed", null, null, null);
        return { outcome: "already_ready", session_id: sid };
      }
      demoState.cancelledAttempts.add(aid);
      // 作废该 attempt 挂起的门（以拒绝/空应答结算并移除待决卡——与核心一致：
      // 受理即从 hk_pending/ap_pending 移除，查询面不返回死卡）
      for (let i = demoState.pendingKeys.length - 1; i >= 0; i--) {
        if (demoState.pendingKeys[i].pk.attempt_id === aid) {
          demoState.pendingKeys.splice(i, 1)[0].resolve(false);
        }
      }
      for (let i = demoState.pendingPrompts.length - 1; i >= 0; i--) {
        if (demoState.pendingPrompts[i].item.attempt_id === aid) {
          demoState.pendingPrompts.splice(i, 1)[0].resolve(null);
        }
      }
      return { outcome: "cancelled" };
    }
    case "pending_host_keys":
      return demoState.pendingKeys.map((x) => x.pk);
    case "quit_app":
      // demo（浏览器）无窗口生命周期：no-op（真实环境由 tauri quit_app 退出进程）
      return null;
    case "cancel_app_close":
      // 同上：关闭看护是桌面窗口生命周期语义，demo 无此路径
      return null;
    case "pending_auth_prompts":
      return demoState.pendingPrompts.map((x) => x.item);
    case "answer_auth_prompt": {
      const id = args?.id as string;
      const answer = (args?.answer as string) ?? "";
      const i = demoState.pendingPrompts.findIndex((x) => x.item.id === id);
      if (i < 0) return null;
      const it = demoState.pendingPrompts.splice(i, 1)[0];
      it.resolve(answer || null);
      return null;
    }
    case "decide_host_key": {
      const id = args?.id as string;
      const accept = args?.accept as boolean;
      const i = demoState.pendingKeys.findIndex((x) => x.pk.id === id);
      if (i < 0) return null;
      const item = demoState.pendingKeys.splice(i, 1)[0];
      if (accept) demoState.trusted.add(item.pk.address);
      audit("human", accept ? "host_key_trusted" : "host_key_decision", item.pk.host_name);
      item.resolve(accept);
      return null;
    }
    case "session_detail": {
      // R41（§6.6/S09）：身份取自**连接时快照**（host_snapshot），不按 host_id 回查现配置
      // ——主机被改名/改址/删除后，详情仍显示连接当时的值（§6.1 语义，与真实侧同）。
      const sid = String(args?.sid ?? "");
      const s = demoState.sessions.find((x) => x.id === sid);
      if (!s) throw apiError("session_not_found", "会话不存在或已关闭");
      const snap = s.host_snapshot;
      return {
        id: s.id, host_id: s.host_id, host_name: s.host_name, kind: s.kind,
        state: s.state, control_owner: s.control_owner, created_at: s.created_at,
        integration: "Disabled",
        address: snap.address, port: snap.port, username: snap.username,
        auth_type: snap.auth_type, fingerprint: snap.fingerprint, charset: snap.charset,
      };
    }
    case "audit_query": {
      // R41（§6.6）：过滤面与真实 AuditFilter 同口径（sid / actor_kind / action）；
      // beforeSeq 是**翻页游标**而非过滤条件——total 报过滤后总数，不随翻页缩水（同后端）。
      const sid = (args?.sid as string | null | undefined) ?? null;
      const actorKind = (args?.actorKind as string | null | undefined) ?? null;
      const action = (args?.action as string | null | undefined) ?? null;
      const beforeSeq = (args?.beforeSeq as number | null | undefined) ?? null;
      const limit = (args?.limit as number) || 100;
      const filtered = demoState.events
        .filter((e) => (sid === null ? true : e.session_id === sid))
        .filter((e) => (actorKind === null ? true : e.actor_kind === actorKind))
        .filter((e) => (action === null ? true : e.action === action))
        .sort((a, b) => b.seq - a.seq);
      const page = beforeSeq === null ? filtered : filtered.filter((e) => e.seq < beforeSeq);
      return { total: filtered.length, events: page.slice(0, limit) };
    }
    // T41 FR-7 + C4（R30）：目录浏览演示树（与真实 wire 契约同口径——目录在前、
    // 名称序、过滤 . / ..；kind/symlink 与未知字段 size/mtime=null 同 §352 语义；
    // mtime 为演示固定时间戳）。传输类仍如实报错（见下）。
    case "sftp_list": {
      const p = ((args?.path as string) ?? "").replace(/\/+$/, "") || "/";
      // C02 判别钩子（R30）：demo_sftp_slow 预置慢目录——命中即延迟再返回，
      // 供「晚到旧响应不得覆盖新路径」的代际守卫判别（旧码必红）
      const sl = demoState.sftpSlow;
      if (sl && sl.path === p && sl.ms > 0) await new Promise((r) => setTimeout(r, sl.ms));
      // #29：基树 + 删除/重命名叠加层（与 stat/resolve 同一真源，改动后重列可见）
      const tree = demoSftpTree();
      if (p === "/var/private") throw apiError("sftp_permission_denied", "演示模式：权限不足（/var/private）", { path: p });
      if (!(p in tree)) throw apiError("sftp_path_not_found", `演示模式：目录不存在（${p}）`, { path: p });
      return tree[p].slice().sort((a, b) => (b.is_dir ? 1 : 0) - (a.is_dir ? 1 : 0) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    }
    // C4（R30）：路径规范化。null → SFTP 初始目录（演示固定 /var/log/nginx）；
    // 已知路径 → 解析 . / .. 与尾斜杠；未知 → sftp_path_not_found（前端不猜路径）。
    case "sftp_resolve_path": {
      // #74 判别钩子：命中的路径先延迟一次（模拟慢响应），后续解析走正常时序
      const slow = demoState.sftpResolveSlow;
      if (slow && args?.path != null && String(args.path) === slow.path && slow.ms > 0) {
        demoState.sftpResolveSlow = null;
        await new Promise((r) => setTimeout(r, slow.ms));
        // spec 判别用：慢 resolve 的延迟已走完（之后才是真正返回），供断言「晚到
        // 结果已被丢弃」而不是靠固定等待猜时序
        (window as unknown as { __slowResolveDone?: number }).__slowResolveDone = Date.now();
      }
      const raw = args?.path;
      const know = new Set(["/", "/var", "/var/log", "/var/log/nginx", "/var/log/nginx/archive", "/var/log/nginx/latest", "/root", "/root/deploy", "/root/deploy/scripts", "/root/logs", "/root/releases", "/root/releases/v2", "/root/releases/v3", "/root/current", "/var/private"]);
      if (raw == null) return { canonical: "/var/log/nginx" };
      const p = String(raw);
      if (p === "/var/private") throw apiError("sftp_permission_denied", "演示模式：权限不足（/var/private）", { path: p });
      const parts: string[] = [];
      for (const seg of p.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") parts.pop();
        else parts.push(seg);
      }
      const norm = "/" + parts.join("/");
      // #29：删除/改名后的路径以有效树为准（know 集只覆盖未改动的基树面）。新建的
      // 文件夹（及其下路径）只看其创建之后的删除/改名——删掉空目录后原地重建的，
      // 不能仍被那次旧删除判成「已删」
      const fresh = demoSftpMkdirPaths().some((c) => norm === c || norm.startsWith(c + "/"));
      const gone = !fresh && (demoState.sftpDeleted.some((d) => norm === d || norm.startsWith(d + "/"))
        || demoState.sftpRenamed.some((r) => norm === r.from || norm.startsWith(r.from + "/")));
      if (gone || !(know.has(norm) || demoSftpExists(norm))) {
        throw apiError("sftp_path_not_found", `演示模式：路径不存在（${p}）`, { path: p });
      }
      return { canonical: norm };
    }
    // C4（R30）：条目元数据。lstat 语义 kind/symlink_target；is_dir/size/mtime 跟随；
    // 悬空链接 canonical=null（§352 可解释不猜路径）。
    case "sftp_stat": {
      const p = String(args?.path ?? "").replace(/\/+$/, "") || "/";
      // #29 叠加层先判：已删/改名前的旧名 → not_found（须在 symlinks 基表之前，
      // 否则删掉的链接仍会被基表答出来）；改名后的新名 → 按有效树呈示。新建的
      // 文件夹（及其下路径）只看其创建之后的删除/改名（与 resolve 同口径）
      const fresh = demoSftpMkdirPaths().some((c) => p === c || p.startsWith(c + "/"));
      const gone = !fresh && (demoState.sftpDeleted.some((d) => p === d || p.startsWith(d + "/"))
        || demoState.sftpRenamed.some((r) => p === r.from || p.startsWith(r.from + "/")));
      if (gone) throw apiError("sftp_path_not_found", `演示模式：路径不存在（${p}）`, { path: p });
      if (fresh || demoState.sftpRenamed.some((r) => p === r.to || p.startsWith(r.to + "/"))) {
        const eff = demoSftpTree();
        if (p in eff) return { canonical: p, kind: "dir", is_dir: true, size: null, mtime: 1790870400, symlink_target: null };
        const ent = (eff[parentOfDemo(p)] ?? []).find((x) => x.name === p.slice(p.lastIndexOf("/") + 1));
        if (ent) return { canonical: p, kind: ent.kind, is_dir: ent.is_dir, size: ent.size, mtime: ent.mtime, symlink_target: null };
        throw apiError("sftp_path_not_found", `演示模式：路径不存在（${p}）`, { path: p });
      }
      const symlinks: Record<string, { target: string; is_dir: boolean; canonical: string | null }> = {
        "/var/log/nginx/latest": { target: "archive", is_dir: true, canonical: "/var/log/nginx/archive" },
        "/root/current": { target: "/root/releases/v3", is_dir: true, canonical: "/root/releases/v3" },
        "/root/gone-link": { target: "/var/gone", is_dir: false, canonical: null },
      };
      if (p in symlinks) {
        const s = symlinks[p];
        return { canonical: s.canonical, kind: "symlink", is_dir: s.is_dir, size: null, mtime: 1790956800, symlink_target: s.target };
      }
      const dirs = new Set(["/", "/var", "/var/log", "/var/log/nginx", "/var/log/nginx/archive", "/root", "/root/deploy", "/root/deploy/scripts", "/root/logs", "/root/releases", "/root/releases/v2", "/root/releases/v3"]);
      if (p === "/var/private") throw apiError("sftp_permission_denied", "演示模式：权限不足（/var/private）", { path: p });
      if (!dirs.has(p)) {
        // 已知文件（列目录树里出现过的非目录项）
        const files = new Set(["/var/log/nginx/access.log", "/var/log/nginx/error.log", "/var/log/nginx/php-fpm.sock", "/root/nginx.conf", "/root/readme.md", "/root/backup-0930.tar.gz", "/root/deploy/release.sh", "/root/deploy/app.yml", "/root/deploy/scripts/migrate.sh", "/root/logs/app.log", "/root/logs/error.log", "/root/releases/CHANGELOG.md", "/root/releases/v2/app.tar.gz", "/root/releases/v3/app.tar.gz", "/root/releases/v3/app.yml"]);
        if (!files.has(p)) throw apiError("sftp_path_not_found", `演示模式：路径不存在（${p}）`, { path: p });
        if (p.endsWith(".sock")) return { canonical: p, kind: "other", is_dir: false, size: null, mtime: null, symlink_target: null };
        return { canonical: p, kind: "file", is_dir: false, size: 1024, mtime: 1790956800, symlink_target: null };
      }
      return { canonical: p, kind: "dir", is_dir: true, size: null, mtime: 1790870400, symlink_target: null };
    }
    // #29 文件管理：删除/重命名（人类专属入口，UI 二次确认后才到这里）。语义对齐
    // 后端：目录**不递归**（非空即失败）、符号链接删链接本身、重命名 no-clobber、
    // 破坏性动作入审计。改动落叠加层，重列目录即可见（与真实落盘同语义）。
    case "sftp_delete": {
      const p = String(args?.path ?? "").replace(/\/+$/, "");
      if (!p || p === "/") throw apiError("invalid_input", `演示模式：路径无效（${p}）`, { path: p });
      if (p === "/var/private" || p.startsWith("/var/private/")) {
        throw apiError("sftp_permission_denied", "演示模式：权限不足（/var/private）", { path: p });
      }
      if (!demoSftpExists(p)) throw apiError("sftp_path_not_found", `演示模式：路径不存在（${p}）`, { path: p });
      const isDir = demoSftpIsDir(p);
      if (isDir) {
        const kids = demoSftpTree()[p];
        if (kids && kids.length > 0) throw apiError("invalid_input", `目录非空，未删除：${p}`, { path: p });
      }
      demoState.sftpDeleted.push(p);
      audit("human", "sftp_delete", null, null, String(args?.sid ?? ""), { path: p, is_dir: isDir, ok: true });
      return null;
    }
    case "sftp_rename": {
      const p = String(args?.path ?? "").replace(/\/+$/, "");
      const n = String(args?.newName ?? "").trim();
      if (!n || n === "." || n === ".." || n.includes("/") || n.includes("\\")) {
        throw apiError("invalid_input", `新名称无效：${n}`, { path: p });
      }
      if (!p || p === "/") throw apiError("invalid_input", `演示模式：路径无效（${p}）`, { path: p });
      if (p === "/var/private" || p.startsWith("/var/private/")) {
        throw apiError("sftp_permission_denied", "演示模式：权限不足（/var/private）", { path: p });
      }
      if (!demoSftpExists(p)) throw apiError("sftp_path_not_found", `演示模式：路径不存在（${p}）`, { path: p });
      const par = parentOfDemo(p);
      const to = par === "/" ? "/" + n : par + "/" + n;
      if (to === p) throw apiError("invalid_input", "新名称与原名称相同", { path: p });
      if (demoSftpExists(to)) throw apiError("invalid_input", `目标已存在，未覆盖：${to}`, { path: p });
      demoState.sftpRenamed.push({ from: p, to });
      audit("human", "sftp_rename", null, null, String(args?.sid ?? ""), { from: p, to, ok: true });
      return null;
    }
    // #29 文件管理：新建文件夹（人类专属入口）。语义对齐后端 sftp_mkdir：name 为
    // 基名（拒空名/./../路径分隔符）、不递归（父目录不存在即失败）、no-clobber
    // （同名条目已存在即失败——文件/符号链接也算占位，不静默进入既有目录）、写入
    // 动作入审计。改动落叠加层，重列目录即可见。
    case "sftp_mkdir": {
      const dir = String(args?.dir ?? "");
      const name = String(args?.name ?? "");
      const n = name.trim();
      if (!n || n === "." || n === ".." || n.includes("/") || n.includes("\\")) {
        throw apiError("invalid_input", `文件夹名称无效：${name}`, { path: dir });
      }
      // dir 须为绝对路径，口径同后端：POSIX 以 `/` 开头，或 Windows 形态（canonicalize
      // 给的 `\\?\C:\…`、盘符 `C:\`、UNC `\\server\share`）。只带盘符的 `C:foo` 是「C 盘
      // 当前目录」下的相对路径，照拒
      const driveAbs = /^[A-Za-z]:[\\/]/.test(dir);
      if (!(dir.startsWith("/") || dir.startsWith("\\\\") || driveAbs)) {
        throw apiError("invalid_input", `路径无效：${dir}`, { path: dir });
      }
      // 根目录 trim 后是空串，拼出来正好是 "/名称"
      const to = dir.replace(/\/+$/, "") + "/" + n;
      if (to === "/var/private" || to.startsWith("/var/private/")) {
        throw apiError("sftp_permission_denied", "演示模式：权限不足（/var/private）", { path: to });
      }
      if (demoSftpExists(to)) throw apiError("invalid_input", `目标已存在，未创建：${to}`, { path: to });
      const parent = parentOfDemo(to);
      if (parent !== "/" && !(parent in demoSftpTree())) {
        throw apiError("sftp_path_not_found", `演示模式：路径不存在（${parent}）`, { path: to });
      }
      demoState.sftpMkdirs.push({ path: to, ren: demoState.sftpRenamed.length, del: demoState.sftpDeleted.length });
      audit("human", "sftp_mkdir", null, null, String(args?.sid ?? ""), { path: to, ok: true });
      return null;
    }
    // C02 判别钩子注册（R30）：{ path, ms } 预置后 sftp_list 命中该路径即延迟
    case "demo_sftp_slow": {
      demoState.sftpSlow = { path: String(args?.path ?? ""), ms: Number(args?.ms ?? 0) };
      return null;
    }
    // #74 判别钩子：{ path, ms } 预置后下一次 sftp_resolve_path 命中该路径即延迟（一次性）
    case "demo_sftp_resolve_slow": {
      demoState.sftpResolveSlow = { path: String(args?.path ?? ""), ms: Number(args?.ms ?? 0) };
      return null;
    }
    // #74 判别钩子：{ ms } 预置后下一次原生选择器延迟返回（一次性）——选择器在途
    // 时切会话，批量下载必须仍以意图时刻的会话为目标
    case "demo_pick_slow": {
      demoState.pickSlowMs = Number(args?.ms ?? 0);
      return null;
    }
    // GitHub 加星判别钩子：{ status?, starStatus?, starMessage? }——按需覆盖状态查询
    // 与加星结果，覆盖「已登录→成功」「未登录」「失败（× 不应永久静默）」等路径
    case "demo_github_state": {
      const st = args?.status;
      if (st === "ready" || st === "gh_missing" || st === "gh_unauthenticated" || st === "gh_unavailable") {
        demoState.githubStatus = st;
      }
      const ss = args?.starStatus;
      if (ss === "starred" || ss === "gh_missing" || ss === "gh_unauthenticated" || ss === "failed") {
        demoState.githubStar = { status: ss, message: args?.starMessage != null ? String(args.starMessage) : null };
      }
      return null;
    }
    // R33（§353-355）选择器与拖放判别钩子：demo 无真实原生对话框/无 OS 拖放事件，
    // 探针预置返回值 / 直接触发 App 注册的 window.__demoDrop(paths) 回调
    case "demo_pick_result": {
      // "paths"/"path" 键存在才覆写（缺键=恢复默认桩）；path 空串=模拟用户取消
      demoState.pickResult = args && "paths" in args ? [...((args.paths as string[] | undefined) ?? [])] : null;
      demoState.saveResult = args && "path" in args ? String(args.path ?? "") : null;
      return null;
    }
    case "demo_brief_cwd": {
      // {cwd: string|null} 覆写 brief cwd；无 cwd 键=恢复默认（/var/log/nginx）
      demoState.briefCwdOverride = args && "cwd" in args ? (args.cwd == null ? null : String(args.cwd)) : undefined;
      return null;
    }
    case "demo_forward_conflict": {
      // R40 判别钩子：{ports: number[]} 预置占用端口集合（缺键=清空）；start_forward 命中回
      // forward_listen_failed{field:"listen"}——§6.6「端口冲突关联到对应字段」的 demo 可达面
      demoState.forwardConflictPorts = new Set(((args?.ports as number[] | undefined) ?? []).map((x) => Number(x)));
      return null;
    }
    case "demo_inject_approval": {
      // R42 判别钩子：为指定会话注入一张**待审批**卡（真实面由 Agent 经 MCP 发起；demo 无
      // 真实 Agent 通道）。用于验证「跨会话按主机+会话分组」——多会话并存时不得只展示当前主机。
      const sid = String(args?.sid ?? "");
      if (!demoState.sessions.some((x) => x.id === sid)) throw apiError("session_not_found", "会话不存在（演示注入）");
      const id = "a-demo-inj-" + Math.random().toString(36).slice(2, 8);
      demoState.approvals.unshift({
        id, session_id: sid, agent_id: String(args?.agent_id ?? "opencode"),
        command: String(args?.command ?? "systemctl restart nginx"),
        edited_command: null, status: "pending", editable: args?.editable !== false,
        target_summary: String(args?.target_summary ?? "服务管理"),
        segment_report: [{ segment: String(args?.command ?? "systemctl restart nginx"), verdict: "pending: 未命中任何允许规则" }],
      });
      return id;
    }
    case "demo_drag_drop": {
      const paths = (args?.paths as string[]) ?? [];
      const cb = (window as unknown as { __demoDrop?: (paths: string[], x?: number, y?: number) => void }).__demoDrop;
      if (!cb) throw apiError("invalid_input", "演示拖放回调未注册（面板未挂载？）");
      cb(paths, args?.x as number | undefined, args?.y as number | undefined);
      return null;
    }
    case "pick_upload_files": {
      // 默认桩模拟一次普通选择；demo_pick_result 预置 [] 可判别取消路径
      return demoState.pickResult ?? ["/Users/demo/Desktop/deploy.tar.gz", "/Users/demo/Desktop/app.yml"];
    }
    case "pick_save_file": {
      // 测试探针：预置 window.__pickLog 数组时记录对话框种类（批量「一次目录」断言用）
      (window as unknown as { __pickLog?: string[] }).__pickLog?.push("file");
      if (demoState.pickSlowMs > 0) { const ms = demoState.pickSlowMs; demoState.pickSlowMs = 0; await new Promise((r) => setTimeout(r, ms)); }
      if (demoState.saveResult !== null) return demoState.saveResult;
      const name = String(args?.defaultName ?? "file");
      const dir = String(args?.defaultDir ?? "/Users/demo/Downloads");
      return `${dir}/${name}`;
    }
    case "pick_save_dir": {
      // 与 pick_save_file 共用 saveResult 探针（path:""=取消，无键=默认桩回目录本身）
      (window as unknown as { __pickLog?: string[] }).__pickLog?.push("dir");
      if (demoState.pickSlowMs > 0) { const ms = demoState.pickSlowMs; demoState.pickSlowMs = 0; await new Promise((r) => setTimeout(r, ms)); }
      if (demoState.saveResult !== null) return demoState.saveResult || null;
      return String(args?.defaultDir ?? "/Users/demo/Downloads");
    }
    // T42 FR-8：端口转发注册表演示。demo 无法真实监听端口/建隧道——仅按会话
    // 维护转发条目（wire 契约同口径：外部标签 spec + state/error），审计随操作
    // 追加，与真实 core-session 的 forward_start/forward_stop 事件对齐。
    case "list_forwards": {
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      return s.forwards.map((f) => ({ ...f, spec: { ...f.spec } }));
    }
    case "start_forward": {
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      const spec = args?.spec as Record<string, Record<string, unknown>>;
      const k = "Local" in spec ? "Local" : "Remote" in spec ? "Remote" : "Dynamic";
      const v = spec[k];
      // R40（§6.6）：契约同口径校验——字段可定位错误（field 定位到表单字段）
      const lport = Number(v.listen_port);
      if (!Number.isInteger(lport) || lport <= 0 || lport > 65535) {
        throw apiError("forward_listen_failed", `转发监听失败（listen）：监听端口须为 1–65535`, { field: "listen", reason: "监听端口须为 1–65535" });
      }
      if (String(v.listen_addr ?? "").trim() === "") {
        throw apiError("forward_listen_failed", `转发监听失败（listen）：监听地址不能为空（默认 127.0.0.1）`, { field: "listen", reason: "监听地址不能为空" });
      }
      if (k !== "Dynamic" && (String(v.target_host ?? "").trim() === "" || !(Number(v.target_port) > 0 && Number(v.target_port) <= 65535))) {
        throw apiError("forward_listen_failed", `转发监听失败（target）：目标主机与端口（1–65535）都要填`, { field: "target", reason: "目标主机与端口（1–65535）都要填" });
      }
      if (demoState.forwardConflictPorts.has(lport)) {
        throw apiError("forward_listen_failed", `转发监听失败（listen）：本地监听 ${v.listen_addr}:${lport} 失败：Address already in use（演示：端口占用）`, { field: "listen", reason: `本地监听 ${v.listen_addr}:${lport} 失败：端口已被占用（演示）` });
      }
      const f = { id: "f-demo-" + demoSeq++, spec, state: "Listening", error: null };
      s.forwards.push(f);
      audit("human", "forward_start", null, null, s.id, { forward: f.id, spec });
      return f.id;
    }
    case "stop_forward": {
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      const i = s.forwards.findIndex((f) => f.id === args?.id);
      if (i < 0) throw apiError("invalid_input", "转发不存在或已停止（演示）");
      const [f] = s.forwards.splice(i, 1);
      audit("human", "forward_stop", null, null, s.id, { forward: f.id });
      return null;
    }
    // ---- C5（R32）传输注册表模拟：真实核心同契约（创建先注册返回任务 ID 再开始
    // 读写；进度分片推进 ~6.7 片/秒，前端 200ms 合并幂等吸收；取消 → Cancelling →
    // 下一片 Cancelled）。fail-demo 文件名注入失败；demo 模拟不走审批。 ----
    case "upload_file":
    case "download_file": {
      // #74 判别钩子：预置 window.__dlCalls 数组时记录每次下载的目标会话与远程路径
      //（在会话校验之前记——投错会话的调用也必须留痕，断言才有意义）
      if (cmd === "download_file") {
        (window as unknown as { __dlCalls?: { sid: string; remote: string; local: string | null }[] }).__dlCalls?.push({
          sid: String(args?.sid ?? ""), remote: String(args?.remote ?? ""),
          local: args?.local == null ? null : String(args.local),
        });
      }
      const s = demoState.sessions.find((x) => x.id === args?.sid);
      if (!s) throw apiError("session_not_found", "会话不存在（演示）");
      const kind = cmd === "upload_file" ? "Upload" : "Download";
      const source = kind === "Upload" ? String(args?.local) : String(args?.remote);
      const dest = kind === "Upload"
        ? String(args?.remote)
        : String(args?.local ?? `~/Downloads/${String(args?.remote).split("/").pop() ?? "file"}`);
      const t: DemoTransfer = {
        id: "t-demo-" + demoSeq++,
        session_id: s.id, kind, source, dest,
        status: "Queued", bytes_done: 0,
        total: 3 * 1024 * 1024 + (demoSeq % 5) * 131072,
        revision: 1,
        created_at: Math.floor(Date.now() / 1000),
        finished_at: null, error: null, retry_of: null,
        collision_decision: null, decision_prompt: null,
      };
      demoState.transfers.unshift(t);
      audit("human", "transfer_start", null, null, s.id, { transfer: t.id, kind: kind.toLowerCase(), source, dest });
      // R35 源侧目录判别（生产契约：目录明确不支持，源侧先行，零 staging）：
      // dir-demo 标记即如实失败（真实面=core ns_stat is_dir 拒绝）
      if (source.includes("dir-demo")) {
        t.status = "Failed"; t.error = "目录传输不支持：仅支持单文件（目录请先打包）";
        t.finished_at = Math.floor(Date.now() / 1000); t.revision += 1;
        return {
          id: t.id, session_id: s.id, kind,
          local: kind === "Upload" ? source : dest,
          remote: kind === "Upload" ? dest : source,
        };
      }
      // C6/R34 冲突判别面：目标名注入标记即触发预检冲突（预检在数据阶段之前——
      // 与真实核心同序，冲突不发生字节传输，故不走 step 链）。recheck-demo 首轮
      // 裁决后再触发一次「预检后已变化」冲突（stat_changed_since_preflight）。
      const base = dest.split("/").pop() ?? "";
      if (base.includes("conflict-demo") || base.includes("recheck-demo")) {
        t.status = "AwaitingDecision"; t.revision += 1;
        t.decision_prompt = {
          target_path: dest,
          target_stat: { size: 2048, mtime: 1790000000 },
          reason: "target_exists",
        };
        return {
          id: t.id, session_id: s.id, kind,
          local: kind === "Upload" ? source : dest,
          remote: kind === "Upload" ? dest : source,
        };
      }
      // R35 §366：经演示域并发闸启动（全局 4/每会话 2，排队保持 Queued）
      demoLaunchTransferSteps(t);
      return {
        id: t.id, session_id: s.id, kind,
        local: kind === "Upload" ? source : dest,
        remote: kind === "Upload" ? dest : source,
      };
    }
    case "list_transfers":
      // 与核心全量快照一致（rev-r32 低-4：截断会让演示域对账面失真）
      return [...demoState.transfers];
    // ---- C6（R34）冲突裁决命令（人类域）。守卫同核心：仅 AwaitingDecision 可决
    // （invalid_transfer_state）；expect_revision 陈旧 → stale_decision 带当前
    // revision（UI 判别后按「已过期」处置：toast+作废留痕）。 ----
    case "submit_collision_decision": {
      const t = demoState.transfers.find((x) => x.id === args?.id);
      if (!t) throw apiError("invalid_input", "transfer not found（演示）");
      if (t.status !== "AwaitingDecision") {
        throw apiError("invalid_transfer_state", `任务不在待决状态（当前 ${t.status}）`, { task_id: t.id, state: t.status });
      }
      const expect = args?.expectRevision as number | undefined;
      if (expect !== t.revision) {
        throw apiError("stale_decision", "决策基于的版本已过期（任务已变化）", { current_revision: t.revision });
      }
      const d = args?.decision as string;
      if (d !== "skip" && d !== "overwrite" && d !== "keepboth") {
        throw apiError("invalid_input", "decision 取值非法（演示）");
      }
      const now = Math.floor(Date.now() / 1000);
      const base = t.dest.split("/").pop() ?? "";
      t.collision_decision = d;
      if (d === "skip") {
        t.status = "Skipped"; t.decision_prompt = null;
        t.error = "已跳过：同名目标未改动"; t.finished_at = now; t.revision += 1;
      } else if (d === "overwrite") {
        if (t.kind === "Download") {
          // 2026-10-30 与核心解冻同构：人类下载覆盖=本地 rename 原子替换（复检
          // CAS 同口径——demo 不模拟「批准后目标变化」，直接按批准所见发布）；
          // bytes 对齐注册表总量的既有 demo 口径
          t.status = "Succeeded"; t.decision_prompt = null;
          t.bytes_done = t.total ?? 2048; t.finished_at = now; t.revision += 1;
        } else {
          // DF6.1 上传面维持冻结：远端无原子替换原语（文案与核心一致）
          t.status = "Failed"; t.decision_prompt = null;
          t.error = "发布能力不足，已阻止（原目标未改动）: target_version_constraint";
          t.finished_at = now; t.revision += 1;
        }
      } else {
        // keepboth：recheck-demo 首轮 → 复检发现目标已变化（原因可查落字段），
        // 二次裁决后才发布；其余直接以新名发布 name.tinyssh-1.ext
        if (base.includes("recheck-demo") && t.decision_prompt?.reason === "target_exists") {
          t.status = "AwaitingDecision"; t.revision += 1;
          t.decision_prompt = {
            target_path: t.dest,
            target_stat: { size: 777, mtime: Math.floor(Date.now() / 1000) },
            reason: "stat_changed_since_preflight",
          };
        } else {
          const dot = base.lastIndexOf(".");
          const candidate = dot > 0
            ? `${base.slice(0, dot)}.tinyssh-1${base.slice(dot)}`
            : `${base}.tinyssh-1`;
          t.dest = t.dest.slice(0, t.dest.length - base.length) + candidate;
          t.status = "Running"; t.decision_prompt = null; t.revision += 1;
          const step2 = () => {
            const cur = demoState.transfers.find((x) => x.id === t.id);
            if (!cur) return;
            const now2 = Math.floor(Date.now() / 1000);
            if (cur.status === "Cancelling") {
              cur.status = "Cancelled"; cur.error = "已取消"; cur.finished_at = now2; cur.revision += 1;
              return;
            }
            if (cur.status !== "Running") return;
            cur.bytes_done = Math.min(cur.total ?? Infinity, cur.bytes_done + 393216);
            cur.revision += 1;
            if (cur.total != null && cur.bytes_done >= cur.total) {
              cur.status = "Succeeded"; cur.finished_at = now2; cur.revision += 1;
              return;
            }
            window.setTimeout(step2, 150);
          };
          window.setTimeout(step2, 150);
        }
      }
      audit("human", "transfer_decision", null, null, t.session_id, { transfer: t.id, decision: d });
      return { ...t };
    }
    case "reject_expired_decision": {
      // 决策卡作废：仅待决态落终态（Cancelled），否则幂等 no-op
      const t = demoState.transfers.find((x) => x.id === args?.id);
      if (!t) return null;
      if (t.status === "AwaitingDecision") {
        const now = Math.floor(Date.now() / 1000);
        t.status = "Cancelled"; t.error = "决策卡已作废";
        t.decision_prompt = null; t.finished_at = now; t.revision += 1;
        audit("human", "transfer_decision_rejected", null, null, t.session_id, { transfer: t.id });
      }
      return null;
    }
    case "verify_transfer_outcome": {
      // 重新核实（仅 OutcomeUnknown）：演示域无绑定证据（temp 不可达、恢复面
      // journal 不可达）——重核仅刷新提示与 revision，状态保持未知（不虚构已核实）
      const t = demoState.transfers.find((x) => x.id === args?.id);
      if (!t) throw apiError("invalid_input", "transfer not found（演示）");
      if (t.status !== "OutcomeUnknown") {
        throw apiError("invalid_transfer_state", `仅结果未知任务可重新核实（当前 ${t.status}）`, { task_id: t.id, state: t.status });
      }
      t.error = "重新核实完成：演示域无法确证提交结果，任务保持未知（temp 与恢复资料保留）";
      t.revision += 1;
      audit("human", "transfer_outcome_reverify", null, null, t.session_id, { transfer: t.id });
      return { ...t };
    }
    case "cancel_transfer": {
      const t = demoState.transfers.find((x) => x.id === args?.id);
      if (!t) throw apiError("invalid_input", "transfer not found（演示）");
      if (t.status === "AwaitingDecision") {
        // 待决中无 step 链可走：直接落终态（提交尚未开始，取消线性化在前）
        const now = Math.floor(Date.now() / 1000);
        t.status = "Cancelled"; t.error = "已取消（冲突待决中）";
        t.decision_prompt = null; t.finished_at = now; t.revision += 1;
        audit("human", "transfer_cancel", null, null, t.session_id, { transfer: t.id });
      } else if (!TRANSFER_TERMINAL.includes(t.status)) {
        t.status = "Cancelling"; t.revision += 1;
        audit("human", "transfer_cancel", null, null, t.session_id, { transfer: t.id });
      }
      return null;
    }
    // ---- C5/R35 失败重试：以原参数创建新任务（retry_of=旧任务）重新走编排
    //（演示域=重新过闸+注入标记仍在，fail-demo 重试会再次失败=「重新校验」语义）。
    // 仅 Failed/Cancelled/Skipped/Interrupted；unknown 结构化拒绝（§374）。 ----
    case "retry_transfer": {
      const old = demoState.transfers.find((x) => x.id === args?.id);
      if (!old) throw apiError("invalid_input", "transfer not found（演示）");
      if (old.status === "OutcomeUnknown") {
        throw apiError("invalid_transfer_state", "结果未知：请先「重新核实」（重试不能代替核实）",
          { task_id: old.id, state: old.status });
      }
      if (!["Failed", "Cancelled", "Skipped", "Interrupted"].includes(old.status)) {
        throw apiError("invalid_transfer_state", `仅失败/已取消/已跳过/中断的任务可重试（当前 ${old.status}）`,
          { task_id: old.id, state: old.status });
      }
      const s = demoState.sessions.find((x) => x.id === old.session_id);
      if (!s) throw apiError("session_not_found", "原会话不存在——重试需重新校验连接（演示）");
      const t: DemoTransfer = {
        id: "t-demo-" + demoSeq++,
        session_id: s.id, kind: old.kind, source: old.source, dest: old.dest,
        status: "Queued", bytes_done: 0, total: old.total, revision: 1,
        created_at: Math.floor(Date.now() / 1000),
        finished_at: null, error: null, retry_of: old.id,
        collision_decision: null, decision_prompt: null,
      };
      demoState.transfers.unshift(t);
      audit("human", "transfer_retry", null, null, s.id, { retry_of: old.id, new: t.id });
      demoLaunchTransferSteps(t);
      return {
        id: t.id, session_id: s.id, kind: t.kind,
        local: t.kind === "Upload" ? t.source : t.dest,
        remote: t.kind === "Upload" ? t.dest : t.source,
      };
    }
    // R35 S08「定位」下载分支（访达显示本地目标）：演示域无真实 Finder——no-op，
    // 真实面=原生 reveal_path（open -R）
    case "reveal_path":
      return null;
    // 「立即打开」（系统默认程序开本地文件）：演示域无真实 ShellExecute——no-op，
    // 真实面=原生 open_path（explorer/open/xdg-open）
    case "open_path":
      return null;
    case "note_terminal":
    case "open_url":
    // 演示域无原生系统栏（KI-060）：no-op，真实面=MainActivity.setSystemBarsLight
    case "set_system_bars_light":
    case "bench_start":
    case "bench_report":
      return null;
    // 外接键盘探测（移动端装配）：演示域没有原生输入设备表——恒 false，
    // 真实面=Android InputManager 设备表（不能并入上面的 null 组，返回类型不同）
    case "has_hardware_keyboard":
      return false;
    // 自动横屏（GitHub #45）：演示域没有原生 Activity/传感器——no-op（返回 void）；
    // 真实面=Android 壳用物理朝向显式请求固定横/竖方向，绕开系统旋转锁。
    case "set_auto_orientation":
      return null;
    // Android 保活补口（KI-059）：演示域没有前台服务——no-op，真实面=Rust 重算
    // 后经 KeepaliveBridge 补起被系统拒绝的后台启动（返回 void，独立 case）。
    case "keepalive_sync":
      return null;
    // 版本号轮：演示域无编译产物，回 null（关于卡略去「编译于」段）
    case "get_build_time":
      return null;
    // GitHub 加星：演示域没有本机 gh——默认如实回「未安装」；spec 经
    // demo_github_state 预置后按预置结果走（真实面=复用已登录的 gh 调
    // PUT /user/starred）。
    case "github_status":
      return demoState.githubStatus;
    case "github_star":
      return demoState.githubStar;
    // 契约对齐（十轮）：settings 进程内存储（真实=vault 持久化；demo 原读写恒
    // null/丢弃——字体/主题等偏好在演示域往返断裂）
    case "get_setting":
      return demoState.settings.get(args?.key as string) ?? null;
    case "set_setting":
      demoState.settings.set(args?.key as string, String(args?.value ?? ""));
      return null;
    case "scan_paste_danger": {
      // P0 终端品质轮：真实判定在 Rust（approval::scan_dangerous——内置 deny 表 +
      // tree-sitter 逐段 + wrapper 前缀）；这里挑典型形态做**等价演示**，保证 demo
      // 路径的粘贴保护不静默。规则形态与他们对齐（锚定行首、sudo/doas 等前缀穿透）。
      const prefix = "(?:(?:sudo|doas|nohup|nice|time|env|command|exec)\\s+)?";
      const rules: [RegExp, string][] = [
        [new RegExp(`^\\s*${prefix}rm\\b[^\\n;|&]*(?:\\s|^)/(?:\\s|$)`), "删除根目录"],
        [new RegExp(`^\\s*${prefix}rm\\b[^\\n;|&]*\\s/(?:\\s|$)`), "删除根目录"],
        [new RegExp(`^\\s*${prefix}mkfs`), "格式化文件系统"],
        [new RegExp(`^\\s*${prefix}dd\\b[^\\n]*\\bof=/dev/(?:sd|nvme|vd|hd|disk|mapper)`), "dd 覆写块设备"],
        [new RegExp(`^\\s*${prefix}(?:shutdown|reboot|halt|poweroff)\\b`), "关机/重启/停机"],
        [/:\(\)\s*\{.*\};\s*:/, "fork 炸弹"],
        [new RegExp(`^\\s*${prefix}chmod\\s+(-[a-zA-Z]+\\s+)*777\\s+/(?:\\s|$)`), "根目录开放权限"],
        [new RegExp(`^\\s*${prefix}(?:wipefs|blkdiscard)\\b`), "擦除/丢弃块设备"],
        [new RegExp(`^\\s*${prefix}(?:fdisk|cfdisk|sfdisk|sgdisk|parted)\\s+/dev/`), "分区工具作用于块设备"],
      ];
      const hits: { segment: string; reason: string }[] = [];
      for (const raw of String(args?.text ?? "").split("\n")) {
        const seg = raw.trim();
        if (!seg) continue;
        const hit = rules.find(([re]) => re.test(seg));
        if (hit && !hits.some((h) => h.segment === seg)) hits.push({ segment: seg, reason: hit[1] });
      }
      return hits;
    }
    // ---- C8 偏好与主机元数据（R15 同契约）----
    case "get_workspace": {
      // 浏览器域：localStorage 同键承载（与真实核心的 settings 表同为整取整存）
      try {
        const raw = localStorage.getItem("ui.v2.workspace");
        if (raw) return JSON.parse(raw);
      } catch { /* 损坏自愈回落默认 */ }
      return { schema_version: 1, chrome: "system", hostbar: null, terminal: null, sessions: null };
    }
    case "set_workspace": {
      const ws = { ...(args?.ws as Record<string, unknown>), schema_version: 1 };
      try { localStorage.setItem("ui.v2.workspace", JSON.stringify(ws)); } catch { /* 无持久化，仅本次生效 */ }
      return ws;
    }
    case "set_host_favorite": {
      const hid = args?.hostId as string;
      const h = demoState.hosts.find((x) => x.id === hid);
      if (!h) throw apiError("invalid_input", "HostNotFound（演示）");
      const m = demoState.hostMeta.get(hid) ?? { favorite: false, last_connected_at: null };
      m.favorite = args?.favorite as boolean;
      demoState.hostMeta.set(hid, m);
      audit("human", "host_favorite", null, null, null, { host: h.name, favorite: m.favorite });
      return null;
    }
    case "list_host_metadata":
      return [...demoState.hostMeta.entries()].map(([host_id, m]) => ({
        host_id,
        favorite: m.favorite,
        last_connected_at: m.last_connected_at,
      }));
    case "list_recent_hosts": {
      // DF8.5：历史表派生、排除 local、每主机最近一次、倒序上限 5——本轮起从
      // sessionHistory 派生（真实核心关会话不删行=全历史；demo 此前从活跃 sessions
      // 派生且关闭即 splice，欢迎页最近连接在浏览器域永不可达）
      const lastByHost = new Map<string, string>();
      for (const s of demoState.sessionHistory) {
        if (s.kind === "local" || !s.host_id) continue;
        const prev = lastByHost.get(s.host_id);
        if (!prev || s.created_at > prev) lastByHost.set(s.host_id, s.created_at);
      }
      return [...lastByHost.entries()]
        .map(([host_id, at]) => {
          const h = demoState.hosts.find((x) => x.id === host_id);
          return { host_id, host_name: h?.name ?? host_id, connected_at: at };
        })
        .sort((a, b) => (a.connected_at < b.connected_at ? 1 : -1))
        .slice(0, 5);
    }
    default:
      throw apiError("invalid_input", "演示 shim 未实现该命令：" + cmd);
  }
}

export async function listen(_event: string, _handler: Handler): Promise<() => void> {
  // 浏览器演示模式不投递 Tauri 事件（审批/指纹队列经 invoke 轮询兜底）
  return () => {};
}

/** dev 探针（spec 专用，经 window.__demoAgeOutput 调用；真实后端没有这个口）：把某会话
 *  的「最近输出时刻」往回拨 ms 毫秒——验证没点开过的会话「久未输出」不必真等（KI-148）。
 *  返回会话在不在。 */
export function demoAgeOutput(sid: string, ms: number): boolean {
  const s = demoState.sessions.find((x) => x.id === sid);
  if (!s) return false;
  s.lastOutAt -= ms;
  return true;
}

export class ChannelShim {
  onmessage?: Handler;
  constructor() {}
}
