import { t } from "../i18n";
import type { SessionInfo } from "../adapter/wire";
import type { ActiveAgents, AgentNotice } from "../workspace/session-history";

type Phase = "output" | "working" | "waiting";

// 进程存在不代表忙，终端静默也不代表等待。只在收到显式提示时才举手。
export function agentPhase(session: SessionInfo, agents: ActiveAgents, live: ReadonlySet<string>,
  notices: ReadonlyMap<string, AgentNotice>, resumed: ReadonlySet<string>): Phase | undefined {
  const agent = agents.get(session.id);
  if (!agent || session.state !== "Connected") return;
  if (agent.phase === "waiting") return "waiting";
  // 未读 BEL/通知不能遮住新一轮的明确工作状态。
  if (agent.phase === "working") return "working";
  if (agent.name === "Codex" && resumed.has(session.id) && live.has(session.id)) return "output";
  if (agent.phase === "done" || notices.has(session.id)) return;
  if (live.has(session.id)) return "output";
}

export function phaseText(phase: Phase) {
  return phase === "waiting" ? t("等待输入") : phase === "working" ? t("处理中…") : t("正在输出");
}

export function AgentActivity({ phase }: { phase: Phase }) {
  return <span className="agent-activity" data-agent-phase={phase} aria-hidden="true">
    {phase === "waiting" ?
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85"
        strokeLinecap="round" strokeLinejoin="round">
        <path d="M7 13V6a1.6 1.6 0 0 1 3.2 0v5V3.9a1.6 1.6 0 1 1 3.2 0V11 5a1.6 1.6 0 0 1 3.2 0v7-4a1.6 1.6 0 1 1 3.2 0v6.2c0 4.7-2.9 7.6-7.3 7.6-3.2 0-5.1-1.4-6.7-4L2.6 13a1.8 1.8 0 0 1 2.8-2.2L7 13Z" />
      </svg> :
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="8" cy="8" r="6" opacity=".24" />
        <path d="M8 2a6 6 0 0 1 6 6" strokeLinecap="round" />
      </svg>}
  </span>;
}
