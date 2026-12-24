import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BlockInfo, PersistentResumeReport, SessionInfo } from "../adapter/wire";
import { IconSearch, IconX } from "../icons";
import { t } from "../i18n";
import { resumeStatus } from "./resume";
import { CommandComposer } from "./CommandComposer";
import { TurnCard } from "./TurnCard";
import { TurnWindow } from "./TurnWindow";
import { isTurnRunning } from "./types";

export interface StreamConsoleProps {
  drafts: Map<string, string>;
  appendRef?: React.RefObject<((value:string)=>void)|null>;
  inert: boolean;
  onPasteLive: (text: string | null, start: string | null) => void;
  session: SessionInfo;
  username?: string;
  searchRef?: React.RefObject<(() => void) | null>;
  contextBar?: false | ((search: React.ReactNode) => React.ReactNode);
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
  onTakeControl?: () => void;
  takingControl?: boolean;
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
  drafts, appendRef,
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
  searchRef,
  onSwitchClassic,
  onTakeControl,
  takingControl = false,
}: StreamConsoleProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const pinToBottom = useRef<() => void>(() => {});
  const awaitingTurn = useRef(false);
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!searchRef || isAltScreen || !contextBar) return;
    searchRef.current = () => {
      setSearching(true);
      searchInput.current?.focus();
      searchInput.current?.select();
    };
    return () => { searchRef.current = null; };
  }, [searchRef, isAltScreen, !!contextBar]);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const closeSearch = () => {
    setSearching(false);
    setQuery("");
    setFailedOnly(false);
  };
  // 只在检索期间缓存当前查询的匹配结果，增量输出只需检查变化的回合。
  const matches = useMemo(() => {
    const cache = new WeakMap<BlockInfo, boolean>();
    const needle = query.trim().toLowerCase();
    return (block: BlockInfo) => {
      if (failedOnly && (block.exit_code == null || block.exit_code === 0)) return false;
      if (!needle) return true;
      const hit = cache.get(block);
      if (hit !== undefined) return hit;
      const found = block.command.toLowerCase().includes(needle) || block.output.toLowerCase().includes(needle);
      cache.set(block, found);
      return found;
    };
  }, [query, failedOnly]);
  const results = useMemo(() => {
    const indices:number[] = [];
    blocks.forEach((block,i)=>{ if(matches(block)) indices.push(i); });
    return indices;
  }, [blocks, matches]);
  const submitAndFollow = () => {
    closeSearch();
    awaitingTurn.current = true;
    pinToBottom.current();
  };
  const turnKeys = useMemo(() => {
    const seen = new Map<string, number>();
    return blocks.map(b => {
      const id = b.exec_id ?? JSON.stringify([b.start, b.command]);
      const occurrence = seen.get(id) ?? 0;
      seen.set(id, occurrence + 1);
      return id + ":" + occurrence;
    });
  }, [blocks]);

  const tail = blocks.at(-1);
  useLayoutEffect(() => {
    if (!awaitingTurn.current) return;
    awaitingTurn.current = false;
    pinToBottom.current();
  }, [tail?.start, tail?.end, tail?.output]);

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
    const inner = list.firstElementChild as HTMLElement;
    let pinned = true;
    let lastTop = 0;
    let lastHeight = inner.offsetHeight;
    const onGesture = () => { awaitingTurn.current = false; };
    const follow = () => {
      if (!pinned) return;
      list.scrollTop = list.scrollHeight;
      lastTop = list.scrollTop;
      lastHeight = inner.offsetHeight;
    };
    const onScroll = () => {
      const top = list.scrollTop;
      list.toggleAttribute("data-scrolled", top > 0);
      // 历史占位行替换或折叠时，浏览器会先收紧滚动上限，随后才报告新高度。
      // 无滚动手势且内容刚重排的回退不算上翻。读历史期间只在真正回到底部时恢复跟随。
      if (pinned && top < lastTop && awaitingTurn.current && inner.offsetHeight !== lastHeight) {
        follow();
        return;
      }
      if (top < lastTop || !pinned) pinned = list.scrollHeight - top - list.clientHeight < 32;
      lastTop = top;
      if (!pinned) awaitingTurn.current = false;
      setAtBottom(pinned);
    };
    pinToBottom.current = () => {
      pinned = true;
      setAtBottom(true);
      follow();
    };
    pinToBottom.current();
    const gestures = ["wheel", "touchmove", "pointerdown", "keydown"];
    for (const key of gestures) list.addEventListener(key, onGesture, { passive: true });
    list.addEventListener("scroll", onScroll);
    const observer = new ResizeObserver(() => {
      if (list.scrollTop < lastTop) onScroll();
      follow();
    });
    observer.observe(list);
    observer.observe(inner);
    return () => {
      pinToBottom.current = () => {};
      awaitingTurn.current = false;
      observer.disconnect();
      for (const key of gestures) list.removeEventListener(key, onGesture);
      list.removeEventListener("scroll", onScroll);
    };
  }, [session.id, isAltScreen]);

  useLayoutEffect(() => {
    if (isAltScreen || !contextBar) closeSearch();
  }, [isAltScreen, !!contextBar]);
  useLayoutEffect(() => {
    if (query || failedOnly) pinToBottom.current();
  }, [query, failedOnly]);

  // Fullscreen TUI (DEC 1049): yield completely to native xterm canvas with zero chrome!
  if (isAltScreen) {
    return null;
  }

  const status = resumeReport && resumeStatus(resumeReport.quality);
  return (
    <section
      inert={inert}
      className={"sc-root" + (!connected ? " sc-dimmed" : "")}
      data-testid="stream-console"
      aria-label={t("流式命令终端")}
    >
      {contextBar && contextBar(
        <button type="button" className="ghost sc-find-toggle" data-testid="turn-search-toggle"
          title={t("搜索命令和输出")} aria-label={t("搜索命令和输出")} ref={searchToggle}
          aria-expanded={searching} onClick={() => searching ? closeSearch() : setSearching(true)}>
          <IconSearch size={15}/>
        </button>
      )}
      {searching && <div className="sc-find" role="search" onKeyDown={e=>{
        e.stopPropagation();
        if(e.key==="Escape" && !e.nativeEvent.isComposing){
          e.preventDefault();
          closeSearch();
          searchToggle.current?.focus();
        }
      }}>
        <input autoFocus ref={searchInput} data-testid="turn-search" value={query} onChange={e=>setQuery(e.target.value)}
          placeholder={t("搜索命令和输出")} aria-label={t("搜索命令和输出")}/>
        <span className="mono" role="status">{results.length}/{blocks.length}</span>
        <button type="button" className="ghost" data-testid="turn-errors" aria-pressed={failedOnly}
          onClick={()=>setFailedOnly(v=>!v)}>{t("仅失败")}</button>
        <button type="button" className="ghost" aria-label={t("关闭")} onClick={()=>{
          closeSearch(); searchToggle.current?.focus();
        }}><IconX size={14}/></button>
      </div>}
      {recovery}
      <div ref={listRef} className="sc-feed" data-pinned={atBottom}>
        <div className="sc-feed-inner">
          {resumeReport && status && (
            <div
              className={"sc-banner-info sc-resume-banner " + (status.ok ? "sc-resume-ok" : "sc-resume-warn")}
              data-testid="persistent-resume-banner"
            >
              <span>{status.text}</span>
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
            searching && !results.length ? <div className="sc-empty" data-testid="turn-no-results">{t("当前记录中没有匹配的命令")}</div> :
            <TurnWindow>{results.map(i => (
              <TurnCard
                onSwitchClassic={onSwitchClassic}
                key={turnKeys[i]}
                block={blocks[i]}
                index={i}
                cwd={cwd}
                onCopyCommand={(cmd) => onCopyText(cmd, t("已复制命令"))}
                onCopyOutput={(out) => onCopyText(out, t("已复制输出"))}
                onRerun={(cmd) => { submitAndFollow(); onRerunCommand(cmd); }}
                readOnly={!!session.persistent_read_only}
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
        local={session.kind === "local"}
        inert={inert}
        readOnly={!!session.persistent_read_only}
        onTakeControl={onTakeControl}
        takingControl={takingControl}
        sessionId={session.id}
        drafts={drafts} appendRef={appendRef}
        onPasteLive={onPasteLive}
        hostName={username ? `${username}@${session.host_name}` : session.host_name}
        cwd={cwd}
        connected={connected}
        running={running}
        runningStartedAt={running ? blocks[blocks.length - 1]?.start ?? null : null}
        history={history}
        onSubmitCommand={(cmd) => { submitAndFollow(); onSubmitCommand(cmd); }}
        onSendRawKeys={onSendRawKeys && (keys => {
          if (keys === "\r" || keys === "\n") submitAndFollow();
          onSendRawKeys(keys);
        })}
        onInterrupt={onInterrupt}
        onSwitchClassic={onSwitchClassic}
      />
    </section>
  );
}
