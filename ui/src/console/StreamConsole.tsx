import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BlockInfo, PersistentResumeReport, SessionInfo } from "../adapter/wire";
import { t } from "../i18n";
import { CommandComposer } from "./CommandComposer";
import { TurnCard } from "./TurnCard";
import { TurnWindow } from "./TurnWindow";
import { isTurnRunning } from "./types";

export interface StreamConsoleProps {
  drafts: Map<string, string>;
  inert: boolean;
  onPasteLive: (text: string, start: string | null) => void;
  session: SessionInfo;
  username?: string;
  contextBar?: React.ReactNode;
  recovery?: React.ReactNode;
  blocks: BlockInfo[];
  cwd: string | null;
  isAltScreen: boolean;
  resumeReport?: PersistentResumeReport | null;
  onSubmitCommand: (cmd: string) => void;
  onRerunCommand: (cmd: string) => void;
  onSendRawKeys?: (keys: string) => void;
  onCopyText: (text: string, label: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenPath?: (path: string) => void;
  onInterrupt: () => void;
  onSwitchClassic: () => void;
}

/**
 * TinySSH 2.0 Hybrid Stream Console (docs/ux/v2.0-stream-console-and-visual.md).
 *
 * - Renders OSC 133 command turns as restrained conversation-grade cards with automatic
 *   long-output folding, per-turn filtering, and a modern multi-line CommandComposer.
 * - Yields immediately and transparently to the full-screen native xterm canvas whenever
 *   a TUI enters DEC 1049 alternate screen (Claude Code, Codex CLI, vim, htop, less).
 */
export function StreamConsole({
  inert,
  drafts,
  onPasteLive,
  session,
  username, contextBar, recovery,
  blocks,
  cwd,
  isAltScreen,
  resumeReport = null,
  onSubmitCommand,
  onRerunCommand,
  onSendRawKeys,
  onCopyText,
  onOpenUrl,
  onOpenPath,
  onInterrupt,
  onSwitchClassic,
}: StreamConsoleProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const pinToBottom = useRef<() => void>(() => {});
  const turnKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return blocks.map(b => {
      const id = b.exec_id ?? JSON.stringify([b.start, b.command]);
      const occurrence = seen.get(id) ?? 0;
      seen.set(id, occurrence + 1);
      return id + ":" + occurrence;
    });
  }, [blocks]);

  const connected = session.state === "Connected" || session.state === "Reconfirming";
  const running = useMemo(
    () => blocks.length > 0 && isTurnRunning(blocks[blocks.length - 1]),
    [blocks],
  );
  const history = useMemo(
    () => blocks.map((b) => b.command).filter((c) => c.trim().length > 0),
    [blocks],
  );

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let pinned = true;
    let lastTop = 0;
    const onScroll = () => {
      lastTop = list.scrollTop;
      pinned = list.scrollHeight - lastTop - list.clientHeight < 32;
      setAtBottom(pinned);
    };
    const follow = () => {
      // 占位行换成实测高度时，ResizeObserver 可能先于 scroll 事件。保留已经发生的上翻。
      if (list.scrollTop < lastTop) onScroll();
      if (!pinned) return;
      list.scrollTop = list.scrollHeight;
      lastTop = list.scrollTop;
    };
    pinToBottom.current = () => {
      pinned = true;
      lastTop = 0;
      setAtBottom(true);
      follow();
    };
    pinToBottom.current();
    list.addEventListener("scroll", onScroll);
    const observer = new ResizeObserver(follow);
    observer.observe(list);
    if (list.firstElementChild) observer.observe(list.firstElementChild);
    return () => {
      pinToBottom.current = () => {};
      observer.disconnect();
      list.removeEventListener("scroll", onScroll);
    };
  }, [session.id, isAltScreen]);

  // Fullscreen TUI (DEC 1049): yield completely to native xterm canvas with zero chrome!
  if (isAltScreen) {
    return null;
  }

  return (
    <section
      inert={inert}
      className={"sc-root" + (!connected ? " sc-dimmed" : "")}
      data-testid="stream-console"
      aria-label={t("流式命令终端")}
    >
      {contextBar}
      {recovery}
      <div ref={listRef} className="sc-feed" data-pinned={atBottom}>
        <div className="sc-feed-inner">
          {resumeReport && (
            <div
              className={
                "sc-banner-info sc-resume-banner " +
                (resumeReport.quality === "degraded_gap" || resumeReport.quality === "lost"
                  ? "sc-resume-warn"
                  : "sc-resume-ok")
              }
              data-testid="persistent-resume-banner"
            >
              <span>
                {resumeReport.quality === "exact_warm"
                  ? t("原生持久会话 · 已接入")
                  : resumeReport.quality === "remote_authoritative_snapshot"
                    ? t("原生持久会话 · 已由远端权威快照恢复（Route B）")
                    : resumeReport.quality === "degraded_gap"
                      ? t("原生持久会话 · 存在回放缺口，请核对远端状态")
                      : t("原生持久会话已接入")}
              </span>
              <span className="dim mono">{resumeReport.session_id.slice(0, 8)}</span>
            </div>
          )}

          {blocks.length === 0 ? (
            <div className="sc-empty" data-testid="stream-empty">
              <div className="sc-empty-title">
                {t("已就绪 · {0}", session.host_name)}
              </div>
              <div className="sc-empty-sub dim">
                {t("在下方输入命令开始流式回合；运行 vim / htop / claude / codex 等全屏 TUI 时将自动无缝直通原生终端画布。")}
              </div>
            </div>
          ) : (
            <TurnWindow>{blocks.map((b, i) => (
              <TurnCard
                key={turnKeys[i]}
                block={b}
                index={i}
                cwd={cwd}
                onCopyCommand={(cmd) => onCopyText(cmd, t("已复制命令"))}
                onCopyOutput={(out) => onCopyText(out, t("已复制输出"))}
                onRerun={onRerunCommand}
                onOpenUrl={onOpenUrl}
                onOpenPath={onOpenPath}
              />
            ))}</TurnWindow>
          )}
        </div>
      </div>

      {!atBottom && (
        <button
          type="button"
          className="sc-scroll-bottom"
          onClick={() => pinToBottom.current()}
        >
          ↓ {t("回到底部")}
        </button>
      )}

      <CommandComposer
        inert={inert}
        sessionId={session.id}
        drafts={drafts}
        onPasteLive={onPasteLive}
        hostName={username ? `${username}@${session.host_name}` : session.host_name}
        cwd={cwd}
        connected={connected}
        running={running}
        runningStartedAt={running ? blocks[blocks.length - 1]?.start ?? null : null}
        history={history}
        onSubmitCommand={onSubmitCommand}
        onSendRawKeys={onSendRawKeys}
        onInterrupt={onInterrupt}
        onSwitchClassic={onSwitchClassic}
      />
    </section>
  );
}
