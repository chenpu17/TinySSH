import { useEffect, useMemo, useRef, useState } from "react";
import type { BlockInfo, PersistentResumeReport, SessionInfo } from "../adapter/wire";
import { t } from "../i18n";
import { CommandComposer } from "./CommandComposer";
import { TurnCard } from "./TurnCard";
import { isTurnRunning } from "./types";

const VISIBLE_TURN_WINDOW = 80;

export interface StreamConsoleProps {
  session: SessionInfo;
  blocks: BlockInfo[];
  cwd: string | null;
  osc133Ready: boolean;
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
  session,
  blocks,
  cwd,
  osc133Ready,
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
  const [showAllTurns, setShowAllTurns] = useState(false);

  const connected = session.state === "Connected" || session.state === "Reconfirming";
  const running = useMemo(
    () => blocks.length > 0 && isTurnRunning(blocks[blocks.length - 1]),
    [blocks],
  );
  const history = useMemo(
    () => blocks.map((b) => b.command).filter((c) => c.trim().length > 0),
    [blocks],
  );

  // Windowed rendering for long sessions (200+ turns stays 60fps)
  const hiddenCount =
    !showAllTurns && blocks.length > VISIBLE_TURN_WINDOW
      ? blocks.length - VISIBLE_TURN_WINDOW
      : 0;
  const visibleBlocks = useMemo(
    () => (hiddenCount > 0 ? blocks.slice(hiddenCount) : blocks),
    [blocks, hiddenCount],
  );

  const lastBlockOutputLen = blocks.length > 0
    ? (blocks[blocks.length - 1].output_ansi?.length ?? blocks[blocks.length - 1].output.length)
    : 0;

  // Auto-follow bottom when new turns arrive or live running block streams output while pinned to bottom
  useEffect(() => {
    if (!atBottom || !listRef.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [blocks.length, lastBlockOutputLen, atBottom]);

  // Fullscreen TUI (DEC 1049): yield completely to native xterm canvas with zero chrome!
  if (isAltScreen) {
    return null;
  }

  return (
    <section
      className={"sc-root" + (!connected ? " sc-dimmed" : "")}
      data-testid="stream-console"
      aria-label={t("流式命令终端")}
    >
      <div
        ref={listRef}
        className="sc-feed"
        onScroll={(e) => {
          const el = e.currentTarget;
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          setAtBottom(dist < 32);
        }}
      >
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
                  ? t("原生持久会话 · 热续流精确接续（0 字节丢失）")
                  : resumeReport.quality === "remote_authoritative_snapshot"
                    ? t("原生持久会话 · 已由远端权威快照恢复（Route B）")
                    : resumeReport.quality === "degraded_gap"
                      ? t("原生持久会话 · 存在回放缺口，请核对远端状态")
                      : t("原生持久会话已接入")}
              </span>
              <span className="dim mono">{resumeReport.session_id.slice(0, 8)}</span>
            </div>
          )}
          {!osc133Ready && (
            <div className="sc-banner-info" data-testid="stream-osc-notice">
              <span>
                {t("当前会话尚未检测到 OSC 133 提示符标记；您仍可在下方发送命令，或随时切回经典终端视图。")}
              </span>
              <button
                type="button"
                className="ghost sc-pill-btn"
                onClick={onSwitchClassic}
              >{t("切经典终端")}</button>
            </div>
          )}

          {hiddenCount > 0 && (
            <button
              type="button"
              className="ghost sc-load-older"
              onClick={() => setShowAllTurns(true)}
            >
              {t("显示更早的 {0} 条命令回合", hiddenCount)}
            </button>
          )}

          {visibleBlocks.length === 0 ? (
            <div className="sc-empty" data-testid="stream-empty">
              <div className="sc-empty-title">
                {t("已就绪 · {0}", session.host_name)}
              </div>
              <div className="sc-empty-sub dim">
                {t("在下方输入命令开始流式回合；运行 vim / htop / claude / codex 等全屏 TUI 时将自动无缝直通原生终端画布。")}
              </div>
            </div>
          ) : (
            visibleBlocks.map((b, i) => (
              <TurnCard
                key={`${hiddenCount + i}-${b.start ?? "s"}-${b.command.slice(0, 24)}`}
                block={b}
                index={hiddenCount + i}
                cwd={cwd}
                onCopyCommand={(cmd) => onCopyText(cmd, t("已复制命令"))}
                onCopyOutput={(out) => onCopyText(out, t("已复制输出"))}
                onRerun={onRerunCommand}
                onOpenUrl={onOpenUrl}
                onOpenPath={onOpenPath}
              />
            ))
          )}
        </div>
      </div>

      {!atBottom && (
        <button
          type="button"
          className="sc-scroll-bottom"
          onClick={() => {
            if (listRef.current) {
              listRef.current.scrollTop = listRef.current.scrollHeight;
              setAtBottom(true);
            }
          }}
        >
          ↓ {t("回到底部")}
        </button>
      )}

      <CommandComposer
        hostName={session.host_name}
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
