import { useEffect, useState } from "react";
import { t } from "../i18n";

export interface ConnectionTimelineProps {
  hostName: string;
  phase: string;
  startedAt: number;
  onCancel?: () => void;
}

const STAGES = [
  { id: "connect", label: "建立传输连接" },
  { id: "hostkey", label: "校验主机指纹" },
  { id: "auth", label: "身份认证与会话接入" },
  { id: "ready", label: "就绪" },
] as const;

function phaseToStep(phase: string): number {
  const p = phase.toLowerCase();
  if (p.includes("ready") || p.includes("connected") || p.includes("done")) return 3;
  if (p.includes("auth") || p.includes("2fa") || p.includes("session") || p.includes("shell")) return 2;
  if (p.includes("host") || p.includes("fingerprint") || p.includes("tofu") || p.includes("key")) return 1;
  return 0;
}

/**
 * Restrained inline SSH connection stage timeline (docs/ux/v2.0-stream-console-and-visual.md §3.1).
 * Replaces blank black screen while establishing SSH / ProxyJump / TOFU / 2FA connections.
 */
export function ConnectionTimeline({
  hostName,
  phase,
  startedAt,
  onCancel,
}: ConnectionTimelineProps) {
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, Date.now() - startedAt));
  const step = phaseToStep(phase);

  useEffect(() => {
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 250);
    return () => window.clearInterval(id);
  }, [startedAt]);

  return (
    <div className="conn-timeline-overlay" data-testid="conn-timeline">
      <div className="conn-timeline-card">
        <div className="conn-timeline-head">
          <span className="conn-timeline-host mono">{hostName}</span>
          <span className="dim mono conn-timeline-ms">
            {elapsedMs < 1000 ? `${elapsedMs}ms` : `${(elapsedMs / 1000).toFixed(1)}s`}
          </span>
        </div>
        <ol className="conn-timeline-steps">
          {STAGES.map((st, idx) => {
            const state = idx < step ? "done" : idx === step ? "active" : "pending";
            return (
              <li key={st.id} className={`conn-step conn-step-${state}`}>
                <span className="conn-step-dot" aria-hidden="true">
                  {state === "done" ? "●" : state === "active" ? "◐" : "○"}
                </span>
                <span className="conn-step-label">{t(st.label)}</span>
              </li>
            );
          })}
        </ol>
        {onCancel && (
          <div className="conn-timeline-foot">
            <button type="button" className="ghost" onClick={onCancel}>
              {t("取消")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
