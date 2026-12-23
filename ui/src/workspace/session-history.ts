import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { invoke } from "../adapter/bridge";
import { t } from "../i18n";
import { remoteKey } from "./persistent";

// 只保留本机访问时间、手动别名和已知工具的固定标签。不记录命令、参数、路径或输出。
const storageKey = "ui.persistentHistory.v1";
const agents = { codex: "Codex", claude: "Claude Code", agy: "agy", gemini: "Gemini CLI", opencode: "OpenCode" } as const;
const tools = {
  ...agents, vim: "Vim", nvim: "Neovim", nano: "Nano",
  top: "top", htop: "htop", btop: "btop", nvtop: "nvtop", "nvidia-smi": "nvidia-smi",
  psql: "PostgreSQL", mysql: "MySQL", "redis-cli": "Redis", sqlite3: "SQLite",
  journalctl: "journalctl", tail: "tail", docker: "Docker", kubectl: "kubectl",
} as const;
type Tool = keyof typeof tools;
type Agent = keyof typeof agents;
export function agentLabel(tool?: string) {
  return tool && Object.hasOwn(agents, tool) ? agents[tool as Agent] : undefined;
}

type Running = { name: string; project?: string; start?: string; hooks?: boolean; phase?: HookStatus | "working" };
type HookStatus = "waiting" | "done";
type Command = {
  started: number; timer?: number; agent?: Running; tool?: Agent;
  notified?: boolean; hook?: HookStatus; events?: number[];
  pendingPhase?: Running["phase"]; phaseTimer?: number;
};
export type ActiveAgents = ReadonlyMap<string, Running>;
export type AgentNotice = Running & { kind: "attention" | "exit" | "failed" | HookStatus };
export function noticeText(n: AgentNotice) {
  if (n.kind === "done") return t("工具报告本轮完成");
  if (n.kind === "waiting") return t("工具请求关注");
  return n.kind === "attention" ? t("等待关注") : n.kind === "exit" ? t("已退出") : t("非零退出");
}

// OSC 7 是目录线索，不能推断仓库根目录。仅在内存保留末级，过滤家目录、控制符和双向覆盖。
function projectName(cwd: string | null) {
  if (!cwd || !/^(?:[a-z]:[\\/]|\/)/i.test(cwd)) return;
  const path = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^(?:[a-z]:|\/(?:root|home|users)|(?:[a-z]:)?\/(?:users|home)\/[^/]+)$/i.test(path)) return;
  const leaf = path.split("/").pop();
  if (!leaf || leaf.length > 96 || /^[.\s]+$|[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(leaf)) return;
  return leaf.trim();
}

// 只认直接调用的可执行文件。参数、管道、脚本和任意终端标题不能决定图标。
function commandTool(command: string): Tool | undefined {
  // 单独允许项目启动器的固定格式，不推断任意复合命令。
  const launch = /^builtin cd -- '\/[\p{L}\p{N}._ +@,()/-]*' && builtin printf '\\033\]7;file:\/\/localhost%s\\007' "\$PWD" && command (codex(?: resume)?|claude(?: --resume)?|agy)$/u.exec(command.trim());
  if (launch) return launch[1].split(" ")[0] as Agent;
  if (/[;&|\r\n]/.test(command.trim()) || /\s(?:--help|--version|-h|-V)\s*$/.test(command)) return;
  const first = command.trimStart().match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/);
  if (!first) return;
  const tool = (first[1] || first[2] || first[3]).split(/[\\/]/).pop()?.replace(/\.(exe|cmd)$/i, "").toLowerCase();
  if (tool && Object.hasOwn(tools, tool)) return tool as Tool;
}
type Entry = { viewed?: number; alias?: string; tool?: Tool };
export type HistoryMap = Record<string, Entry>;

function load(): HistoryMap {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) || "{}");
    const rows: HistoryMap = {};
    for (const key of Object.keys(data).slice(0, 64)) {
      const row = data[key];
      if (!key.startsWith("[") || !row) continue;
      rows[key] = {
        viewed: Number.isFinite(row.viewed) && row.viewed > 0 && row.viewed < 8640000000000000 ? row.viewed : undefined,
        alias: typeof row.alias === "string" ? row.alias : undefined,
        tool: typeof row.tool === "string" && Object.hasOwn(tools, row.tool) ? row.tool : undefined,
      };
    }
    return rows;
  } catch { return {}; }
}

function keyOf(s?: SessionInfo) {
  return s?.persistent ? JSON.stringify([s.host_id, ...s.persistent]) : null;
}

export function useSessionHistory(current?: SessionInfo) {
  const [history, setHistory] = useState(load);
  const update = useCallback((key: string, patch: Entry | null, existingOnly = false) => {
    setHistory(prev => {
      if (existingOnly && !prev[key]) return prev;
      const rest = Object.entries(prev).filter(([k]) => k !== key);
      if (patch) rest.unshift([key, { ...prev[key], ...patch }]);
      return Object.fromEntries(rest.slice(0, 64));
    });
  }, []);
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(history)); } catch { /* 本窗口内仍可用 */ }
  }, [history]);
  const currentKey = keyOf(current);
  useEffect(() => {
    if (!currentKey) return;
    update(currentKey, { viewed: Date.now() });
    // 离开时也记一次，避免开了一整天的标签刚关就显示“1 天前”。
    return () => update(currentKey, { viewed: Date.now() }, true);
  }, [currentKey, update]);
  // 运行状态只属于本次连接。每次启动用独立标记，丢弃退出或重连后才返回的旧块。
  const [activeAgents, setAgents] = useState<ActiveAgents>(new Map());
  // 只有用户在项目启动页明确选择本次提醒，才允许自动开启。远端回显不能授权。
  const pendingHooks = useRef(new Map<string, { prefix: string; tool: "claude" | "codex" }>());
  const armProjectHooks = useCallback((sid: string, path: string, tool: "claude" | "codex") => {
    const prefix = "builtin cd -- '" + path + String.raw`' && builtin printf '\033]7;file://localhost%s\007' "$PWD"`;
    const token = {prefix, tool};
    pendingHooks.current.set(sid, token);
    const cancel = () => {
      if (pendingHooks.current.get(sid) === token) pendingHooks.current.delete(sid);
    };
    window.setTimeout(cancel, 15000);
    return cancel;
  }, []);
  const commands = useRef(new Map<string, Command>());
  const [notices, setNotices] = useState<ReadonlyMap<string, AgentNotice>>(new Map());
  const [completed, setCompleted] = useState<ReadonlySet<string>>(new Set());
  const clearNotice = useCallback((sid: string) => {
    setCompleted(prev => {
      if (!prev.has(sid)) return prev;
      const next = new Set(prev);
      next.delete(sid);
      return next;
    });
    setNotices(prev => {
      if (!prev.has(sid)) return prev;
      const next = new Map(prev);
      next.delete(sid);
      return next;
    });
  }, []);
  const activeSid = current?.id;
  useEffect(() => {
    if (!activeSid) return;
    const read = () => {
      if (!document.hasFocus()) return;
      const command = commands.current.get(activeSid);
      if (command) { command.notified = false; command.hook = undefined; }
      clearNotice(activeSid);
    };
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [activeSid, clearNotice]);
  const signalAgent = useCallback((sid: string) => {
    const command = commands.current.get(sid);
    const agent = command?.agent;
    if (!agent || !command) return;
    if (command.notified) return agent;
    command.notified = true;
    setNotices(prev => new Map(prev).set(sid, { ...agent, kind: "attention" }));
    return agent;
  }, []);
  // 只为用户当下选中的运行实例启用。退出、重连或新命令均会销毁此令牌。
  const toggleHooks = useCallback((sid: string, start: string) => {
    const command = commands.current.get(sid);
    if (!command?.agent || command.agent.start !== start) return;
    const next = { ...command.agent, hooks: !command.agent.hooks, phase: undefined };
    if (command.agent.phase) clearNotice(sid);
    command.notified = false;
    command.agent = next;
    command.hook = undefined;
    command.events = [];
    window.clearTimeout(command.phaseTimer);
    command.phaseTimer = undefined;
    command.pendingPhase = undefined;
    setAgents(prev => new Map(prev).set(sid, next));
  }, [clearNotice]);
  const hookNotice = useCallback((sid: string, data: string, background: boolean): AgentNotice | undefined => {
    // OSC 是不可信提示，不接收远端标题、标识、正文或命令。只接受固定协议。
    if (data.length > 48) return;
    const command = commands.current.get(sid);
    if (!command?.agent?.hooks || !command.tool) return;
    const prefix = "TinySSH;1;" + command.tool + ";";
    if (!data.startsWith(prefix)) return;
    const kind = data.slice(prefix.length);
    if (kind !== "waiting" && kind !== "done" && kind !== "working") return;
    // 限制连续提醒，但不能丢掉最后一个状态。突发变化每 200ms 合并一次，
    // 只更新当前命令的图标，不补发通知，也不从旧快照还原已读状态。
    const apply = (phase: NonNullable<Running["phase"]>) => {
      if (!command.agent?.hooks || command.agent.phase === phase) return;
      const next = { ...command.agent, phase };
      command.agent = next;
      command.hook = undefined;
      command.notified = false;
      setAgents(prev => new Map(prev).set(sid, next));
    };
    if (command.phaseTimer !== undefined) {
      command.pendingPhase = kind;
      return;
    }
    if (command.agent.phase !== kind) {
      const now = performance.now();
      const recent = (command.events ?? []).filter(time => now - time < 10000);
      if (recent.length >= 4) {
        command.pendingPhase = kind;
        command.phaseTimer = window.setTimeout(() => {
          const phase = command.pendingPhase;
          command.phaseTimer = undefined;
          command.pendingPhase = undefined;
          if (commands.current.get(sid) !== command || !phase || phase === command.agent?.phase) return;
          apply(phase);
          clearNotice(sid);
          if (phase !== "working") command.hook = phase;
        }, 200);
        return;
      }
      command.events = [...recent, now];
      apply(kind);
      if (!background || kind === "working") clearNotice(sid);
    }
    if (!background || kind === "working" || kind === command.hook) return;
    command.hook = kind;
    command.notified = true;
    const notice: AgentNotice = { ...command.agent, kind };
    setNotices(prev => new Map(prev).set(sid, notice));
    return notice;
  }, [clearNotice]);
  const endCommand = useCallback((sid: string, reason: "reset" | "prompt" | number = "reset") => {
    // D 之后通常紧跟 A，不能让提示符把刚到的后台退出提醒抹掉。
    if (reason === "reset") {
      pendingHooks.current.delete(sid);
      clearNotice(sid);
    }
    const command = commands.current.get(sid);
    if (!command) return;
    commands.current.delete(sid);
    window.clearTimeout(command.timer);
    window.clearTimeout(command.phaseTimer);
    const agent = command.agent;
    if (!agent) {
      if (reason === 0 && performance.now() - command.started >= 30_000) {
        setCompleted(prev => new Set(prev).add(sid));
        return "completed" as const;
      }
      return;
    }
    if (typeof reason === "number") {
      setNotices(prev => new Map(prev).set(sid, { ...agent, kind: reason === 0 ? "exit" : "failed" }));
    }
    setAgents(prev => {
      const next = new Map(prev);
      next.delete(sid);
      return next;
    });
    return agent;
  }, [clearNotice]);
  const beginCommand = useCallback((session: SessionInfo, valid: () => boolean) => {
    const sid = session.id;
    const armed = pendingHooks.current.get(sid);
    endCommand(sid);
    const token: Command = { started: performance.now() };
    commands.current.set(sid, token);
    // 跳过快速结束的命令。每次启动最多读取一次，无额外轮询。
    token.timer = window.setTimeout(async () => {
      token.timer = undefined;
      const current = () => commands.current.get(sid) === token && valid();
      if (!current()) return;
      try {
        const block = (await invoke("read_blocks", { sid, limit: 1 })).at(-1);
        if (!current() || block?.source !== "human" || !block.start || block.end || block.exit_code != null) return;
        const hooks = !!armed && block.command.trim().startsWith(armed.prefix) &&
          block.command.includes(' && TINYSSH_HOOK_TTY="$(command tty)" command ' + armed.tool + ' ');
        const tool = hooks ? armed.tool : commandTool(block.command);
        if (!tool) return;
        const key = keyOf(session);
        if (key) update(key, { tool });
        if (Object.hasOwn(agents, tool)) {
          const name = agents[tool as Agent];
          const start = block.start;
          token.tool = tool as Agent;
          const agent = { name, start, hooks };
          token.agent = agent;
          setAgents(prev => new Map(prev).set(sid, agent));
          const project = projectName(await invoke("session_cwd", { sid }));
          if (!project || !current()) return;
          const next = { ...token.agent, project };
          token.agent = next;
          setAgents(prev => new Map(prev).set(sid, next));
        }
      } catch { /* 辅助标识不干扰终端 */ }
    }, 180);
  }, [endCommand, update]);
  const forget = useCallback((row: RemoteSessionRef) => update(remoteKey(row), null), [update]);
  return {
    history, activeAgents, notices, completed, armProjectHooks, signalAgent, toggleHooks, hookNotice, beginCommand, endCommand, forget,
    renameRemote: (row: RemoteSessionRef, alias: string) => update(remoteKey(row), { alias:alias || undefined }),
    rename(session: SessionInfo | undefined, alias: string) {
      const key = keyOf(session);
      if (key) update(key, { alias: alias || undefined });
    },
  };
}

export function sessionSummary(row: RemoteSessionRef, host: string, history: HistoryMap, localName?: string, project?: string) {
  const entry = history[remoteKey(row)];
  const tool = entry?.tool && tools[entry.tool];
  const label = localName || entry?.alias || row.name;
  const name = label && label !== host ? label : project || (tool || t("终端")) + " · " + row.session_id.slice(0, 5);
  return { name, tool, viewed: entry?.viewed };
}

export function viewedAgo(at: number | undefined, now: number) {
  if (!at || at > now + 60000) return "";
  const mins = Math.floor((now - at) / 60000);
  return mins < 1 ? t("刚刚") : mins < 60 ? t("{0} 分钟前", mins)
    : mins < 1440 ? t("{0} 小时前", Math.floor(mins / 60)) : t("{0} 天前", Math.floor(mins / 1440));
}


// 仅对找回会话的入口排序。已打开的侧栏行保持原顺序，避免切换时目标跳动。
export function resumeOrder(rows: RemoteSessionRef[], history: HistoryMap) {
  const rank = (row: RemoteSessionRef) => {
    const entry = history[remoteKey(row)];
    return entry?.tool && Object.hasOwn(agents, entry.tool) ? 1 : 0;
  };
  return [...rows].sort((a, b) => rank(b) - rank(a) ||
    (history[remoteKey(b)]?.viewed ?? 0) - (history[remoteKey(a)]?.viewed ?? 0));
}
