import { memo, useMemo, useState } from "react";
import type { BlockInfo } from "../adapter/wire";
import { IconCopy, IconClipboard, IconRotateCcw, IconSearch, IconChevronRight } from "../icons";
import { localeNow, t } from "../i18n";
import { renderAnsiOutput } from "./ansiRender";
import { foldOutputLines, formatTurnDuration, isTurnRunning } from "./types";

export interface TurnCardProps {
  block: BlockInfo;
  index: number;
  cwd: string | null;
  onSwitchClassic?: () => void;
  onCopyCommand: (cmd: string) => void;
  onCopyOutput: (out: string) => void;
  onRerun: (cmd: string) => void;
  readOnly?: boolean;
  onOpenUrl?: (url: string) => void;
  onOpenPath?: (path: string) => void;
}

const AnsiOutput = memo(function AnsiOutput({
  text, onOpenUrl, onOpenPath,
}: Pick<TurnCardProps, "onOpenUrl" | "onOpenPath"> & { text: string; locale: string }) {
  return renderAnsiOutput(text, onOpenUrl, onOpenPath);
});

export function TurnCard({
  block,
  index,
  cwd,
  onSwitchClassic,
  onCopyCommand,
  onCopyOutput,
  onRerun,
  readOnly = false,
  onOpenUrl,
  onOpenPath,
}: TurnCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");

  const running = isTurnRunning(block);
  const duration = useMemo(
    () => formatTurnDuration(block.start, block.end),
    [block.start, block.end],
  );
  const richOutput = block.output_ansi || block.output;
  const folded = useMemo(() => foldOutputLines(richOutput), [richOutput]);

  const filteredLines = useMemo(() => {
    if (!filterQuery.trim() || !richOutput) return null;
    const q = filterQuery.toLowerCase();
    // eslint-disable-next-line no-control-regex
    const stripSgr = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
    return richOutput
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((line) => stripSgr(line).toLowerCase().includes(q));
  }, [richOutput, filterQuery]);

  const statusTone = running
    ? "running"
    : block.exit_code === 0
      ? "ok"
      : block.exit_code !== null
        ? "err"
        : "dim";

  const statusText = running
    ? t("运行中")
    : block.exit_code === 0
      ? `✓${duration ? ` ${duration}` : ""}`
      : block.exit_code !== null
        ? `✗ ${block.exit_code}${duration ? ` · ${duration}` : ""}`
        : duration ?? t("已结束");

  const output = (text: string) => (
    <AnsiOutput text={text} locale={localeNow()} onOpenUrl={onOpenUrl} onOpenPath={onOpenPath} />
  );
  const hasOutput = block.output.trim().length > 0;

  return (
    <article
      className={`sc-turn sc-turn-${statusTone}`}
      data-testid="stream-turn-card"
      data-turn-index={index}
    >
      <header className="sc-turn-head">
        <span className="sc-turn-prompt" aria-hidden="true"><IconChevronRight size={17} /></span>
        <code className="sc-turn-cmd mono" title={block.command}>
          {block.command || t("（交互命令）")}
        </code>
        <div className="sc-turn-meta">
          {running && cwd && <span className="sc-turn-cwd mono" title={cwd}>{cwd}</span>}
          <span className={`sc-turn-status sc-st-${statusTone} mono`}>{statusText}</span>
        </div>
        <div className="sc-turn-actions" role="toolbar" aria-label={t("回合操作")}>
          {block.command && (
            <>
              <button
                type="button"
                className="ghost sc-act-btn"
                title={t("复制命令")} aria-label={t("复制命令")}
                onClick={() => onCopyCommand(block.command)}
              ><IconCopy size={14} /></button>
              <button
                type="button"
                className="ghost sc-act-btn"
                title={readOnly ? t("观察模式下无法执行") : t("重新执行该命令")} aria-label={t("重新执行该命令")}
                disabled={running || readOnly}
                onClick={() => onRerun(block.command)}
              ><IconRotateCcw size={14} /></button>
            </>
          )}
          {hasOutput && (
            <>
              <button
                type="button"
                className="ghost sc-act-btn"
                title={t("复制输出")} aria-label={t("复制输出")}
                onClick={() => onCopyOutput(block.output)}
              ><IconClipboard size={14} /></button>
              <button
                type="button"
                className={"ghost sc-act-btn" + (filterOpen ? " on" : "")}
                aria-pressed={filterOpen} title={t("在块内搜索")} aria-label={t("在块内搜索")}
                onClick={() => {
                  setFilterOpen((v) => !v);
                  if (!expanded) setExpanded(true);
                }}
              ><IconSearch size={14} /></button>
            </>
          )}
        </div>
      </header>

      {filterOpen && hasOutput && (
        <div className="sc-turn-filter">
          <input
            type="text"
            className="sc-filter-input mono"
            placeholder={t("过滤本回合输出行…")}
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Escape") {
                setFilterQuery("");
                setFilterOpen(false);
              }
            }}
          />
          {filteredLines !== null && (
            <span className="dim mono sc-filter-count">
              {t("{0} 行匹配", filteredLines.length)}
            </span>
          )}
        </div>
      )}

      {hasOutput ? (
        <div className="sc-turn-body mono" data-columns={/\S\t+\S|\S {2,}\S[^\n]*(?: {2,}\S|\n[^\n]*\S {2,}\S)/.test(block.output) || undefined}>
          {block.output_truncated && (
            <div className="sc-trunc-note">
              {t("完整输出超出 8 KB 摘要上限，已保留末尾关键输出")}
              {onSwitchClassic && <button type="button" className="ghost" onClick={onSwitchClassic}>
                {t("在经典终端查看回滚记录")}
              </button>}
            </div>
          )}
          {filteredLines !== null ? (
            <pre className="sc-pre">
              {filteredLines.length > 0
                ? output(filteredLines.join("\n"))
                : t("无匹配行")}
            </pre>
          ) : folded.folded && !expanded ? (
            <>
              <pre className="sc-pre">{output(folded.headLines.join("\n"))}</pre>
              <button
                type="button"
                className="ghost sc-fold-bar"
                data-testid="stream-turn-expand"
                aria-expanded="false"
                onClick={() => setExpanded(true)}
              >
                {t("… 省略中间 {0} 行 · 展开全部 {1} 行", folded.omitted, folded.totalLines)}
              </button>
              <pre className="sc-pre">{output(folded.tailLines.join("\n"))}</pre>
            </>
          ) : (
            <>
              <pre className="sc-pre">{output(richOutput)}</pre>
              {folded.folded && expanded && (
                <button
                  type="button"
                  className="ghost sc-fold-bar"
                  aria-expanded="true"
                  onClick={() => setExpanded(false)}
                >
                  {t("收起中间 {0} 行", folded.omitted)}
                </button>
              )}
            </>
          )}
        </div>
      ) : running ? (
        <div className="sc-turn-empty dim" data-testid="stream-turn-running-empty">
          {t("命令执行中，等待输出…")}
        </div>
      ) : block.interactive_screen || block.exit_code !== 0 ? (
        <div className="sc-turn-empty dim">
          {block.interactive_screen ? t("全屏交互已结束") : t("无文本输出")}
        </div>
      ) : null}
    </article>
  );
}
