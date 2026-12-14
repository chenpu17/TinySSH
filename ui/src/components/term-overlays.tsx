// 终端工作区覆盖层与浮条（从 App.tsx 拆出，零语义变更）：
// - DisconnectedOverlay（断线横幅 + tmux 现场恢复/挑选）
// - DragUploadOverlay（拖拽上传落点提示）
// - TermSearchBar（⌘F 终端内搜索条）

import type { RefObject } from "react";
import type { SessionInfo } from "../adapter/wire";
import { IconChevronDown, IconChevronUp, IconDownload, IconLink, IconRefresh, IconX } from "../icons";
import type { SearchPrefs, TmuxPrefs } from "../terminal/pane-helpers";
import { t } from "../i18n";

export function DisconnectedOverlay({
  desktop, retry, onStop, detail,
  current,
  splitActive,
  legacyTmux, tmuxPrefs,
  updateTmuxPrefs,
  tmuxBusy,
  reconnecting,
  isPersistent = false,
  restoreTmuxScene,
  reconnectSession,
}: {
  desktop: boolean;
  detail?: string;
  retry?: { attempt: number; max: number };
  onStop: (session: SessionInfo) => Promise<void>;
  current: SessionInfo | undefined;
  splitActive: boolean;
  legacyTmux: boolean;
  tmuxPrefs: TmuxPrefs;
  updateTmuxPrefs: (fn: (p: TmuxPrefs) => TmuxPrefs) => void;
  tmuxBusy: string | null;
  reconnecting: string | null;
  isPersistent?: boolean;
  restoreTmuxScene: (s: SessionInfo, target: string) => Promise<unknown>;
  reconnectSession: (s: SessionInfo) => Promise<unknown>;
}) {
  if (!current || splitActive) return null;
  const trying = current.state === "Degraded" || current.state === "Reconnecting";
  if (current.state !== "Disconnected" && !(desktop && trying)) return null;
  const tm = legacyTmux && current.kind === "ssh" ? (current.tmux ?? null) : null;
  const bound = current.kind === "ssh" ? (current.tmux_bound ?? null) : null;
  const known = tm?.available === true;
  const listed = known ? (tm?.sessions ?? []) : [];
  const scene = bound && (!known || listed.some((x) => x.name === bound)) ? bound : null;
  const declinedAt = tmuxPrefs.declined[current.host_id];
  const suppressed = !scene && !!declinedAt && Date.now() - declinedAt < 30 * 86400e3;
  const live = suppressed ? [] : listed;
  const teach = live.length > 0 && !scene;
  const pick = scene ?? (live.length === 1 ? live[0].name : null);
  const autoOn = tmuxPrefs.auto.has(current.host_id);
  const reconnectOnly = () => {
    if (teach) updateTmuxPrefs((p) => ({ ...p, declined: { ...p.declined, [current.host_id]: Date.now() } }));
    void reconnectSession(current);
  };
  const liveNames = live.map((x) => x.name).join(t("、"));
  if (desktop && (trying || isPersistent || (!pick && !teach))) {
    const manual = reconnecting === current.id;
    const label = trying ? (manual ? t("正在手动重连") : t("正在自动重连"))
      : isPersistent ? t("持久会话连接已中断") : t("会话已断开");
    const hint = isPersistent ? t("远端任务状态尚未确认，接回后将同步画面。")
      : t("画面是断开前的最后状态；键入已拦截，不会发送。");
    return (
      <div className="dead-overlay recovery-overlay">
        <div className="dead-banner recovery" data-testid="session-recovery">
          <span className="recovery-icon" aria-hidden="true">
            {trying ? <IconRefresh size={17} /> : <IconLink size={17} />}
          </span>
          <div className="recovery-copy" role="status">
            <div className="recovery-title">
              <strong>{label}</strong>
              <bdi title={current.host_name}>{current.host_name}</bdi>
              {trying && retry && retry.attempt > 0 && <span className="recovery-step">{retry.attempt} / {retry.max}</span>}
            </div>
            <div className="recovery-detail">{detail ?? hint}</div>
          </div>
          {trying ? !manual && (
            <button className="ghost" onClick={() => void onStop(current)}>{t("停止重试")}</button>
          ) : (
            <button disabled={manual} onClick={() => void reconnectSession(current)}>
              {manual ? t("重连中…") : isPersistent ? t("立即接回") : t("重连恢复")}
            </button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="dead-overlay">
      <div className="dead-banner">
        <div>
          <b>{isPersistent ? t("持久会话连接已中断") : `⛔ ${t("会话已断开")}`}</b>
        </div>
        {isPersistent ? (
          <>
            <div className="dim" style={{ fontSize: "calc(12px * var(--ui-font-scale))", marginTop: 4 }}>
              {t("远端任务状态尚未确认")}
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button disabled={reconnecting !== null} onClick={() => void reconnectSession(current)}>
                {reconnecting === current.id ? t("接回中…") : t("立即接回")}
              </button>
              <span className="dim" style={{ fontSize: "calc(11px * var(--ui-font-scale))" }}>
                {t("重连后自动通过热续流或远端权威快照同步画面")}
              </span>
            </div>
          </>
        ) : pick ? (
          <>
            <div className="dim" style={{ fontSize: "calc(12px * var(--ui-font-scale))", marginTop: 4 }}>
              {teach
                ? t("检测到远端有 tmux 会话在运行（{0}）——里面的程序没停。", liveNames)
                : t("远端会话 {0} 仍在运行。", pick)}
            </div>
            <div className="row" style={{ marginTop: 10, flexWrap: "wrap", alignItems: "center" }}>
              <button data-testid="tmux-restore-btn" disabled={tmuxBusy !== null || reconnecting !== null}
                onClick={() => { void restoreTmuxScene(current, pick); }}>
                {tmuxBusy === current.id ? t("正在恢复现场…") : t("恢复现场")}
              </button>
              <button className="ghost" data-testid="tmux-reconn-only-btn" disabled={reconnecting !== null} onClick={reconnectOnly}>
                {t("仅重连")}
              </button>
              <label className="dim" style={{ fontSize: "calc(11px * var(--ui-font-scale))", display: "inline-flex", alignItems: "center", gap: 4 }}>
                <input type="checkbox" checked={autoOn} data-testid="tmux-auto-chk"
                  onChange={(e) => updateTmuxPrefs((p) => {
                    const a = new Set(p.auto);
                    if (e.target.checked) a.add(current.host_id); else a.delete(current.host_id);
                    return { ...p, auto: a };
                  })} />
                {t("下次断线自动恢复现场")}
              </label>
            </div>
            <div className="dim" style={{ fontSize: "calc(11px * var(--ui-font-scale))", marginTop: 4 }}>
              {t("重连后进入重确认——旧现场待核实，可继续操作")}
            </div>
          </>
        ) : live.length > 0 ? (
          <>
            <div className="dim" style={{ fontSize: "calc(12px * var(--ui-font-scale))", marginTop: 4 }}>
              {t("检测到远端有 tmux 会话在运行（{0}）——里面的程序没停。", liveNames)}
            </div>
            <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}>
              {live.map((x) => (
                <button key={x.name} data-testid={"tmux-pick-" + x.name}
                  disabled={tmuxBusy !== null || reconnecting !== null}
                  onClick={() => { void restoreTmuxScene(current, x.name); }}>
                  {tmuxBusy === current.id ? t("正在恢复现场…") : `${t("恢复现场")}：${x.name}`}
                </button>
              ))}
              <button className="ghost" data-testid="tmux-reconn-only-btn" disabled={reconnecting !== null} onClick={reconnectOnly}>
                {t("仅重连")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="dim" style={{ fontSize: "calc(12px * var(--ui-font-scale))", marginTop: 4 }}>
              {t("画面是断开前的最后状态；键入已拦截，不会发送。")}
            </div>
            <div className="row" style={{ marginTop: 10 }}>
              <button disabled={reconnecting !== null} onClick={() => void reconnectSession(current)}>
                {reconnecting === current.id ? t("重连中…") : t("重连恢复")}
              </button>
              <span className="dim" style={{ fontSize: "calc(11px * var(--ui-font-scale))" }}>{t("重连后进入重确认——旧现场待核实，可继续操作")}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function DragUploadOverlay({
  dragOver,
  sid,
  dragZone,
  sftpPath,
  currentCwd,
}: {
  dragOver: boolean;
  sid: string | null;
  dragZone: "term" | "panel";
  sftpPath: string;
  currentCwd: string | null;
}) {
  if (!dragOver || !sid) return null;
  return (
    <div className="drop-overlay">
      <div className="drop-box">
        <div className="drop-icon"><IconDownload size={34} /></div>
        <div>{t("松开上传到")} {dragZone === "panel"
          ? (sftpPath || t("正在浏览的目录"))
          : (currentCwd ?? t("远程主机"))}</div>
        <div className="dim" style={{ fontSize: "calc(11px * var(--ui-font-scale))", marginTop: 4 }}>{t("拖到文件面板则直接传到正在浏览的目录")}</div>
      </div>
    </div>
  );
}

export function TermSearchBar({
  open,
  sid,
  searchInputRef,
  searchQuery,
  setSearchQuery,
  searchInvalid,
  searchPrefs,
  toggleSearchPref,
  searchResults,
  runSearch,
  closeSearch,
}: {
  open: boolean;
  sid: string | null;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  setSearchQuery: (v: string) => void;
  searchInvalid: boolean;
  searchPrefs: SearchPrefs;
  toggleSearchPref: (k: keyof SearchPrefs) => void;
  searchResults: { resultIndex?: number; resultCount: number } | null;
  runSearch: (q: string, dir?: "next" | "prev") => void;
  closeSearch: () => void;
}) {
  if (!open || !sid) return null;
  return (
    <div className="term-search">
      <input
        ref={searchInputRef}
        autoFocus
        spellCheck={false}
        placeholder={t("搜索终端内容…")}
        value={searchQuery}
        aria-invalid={searchInvalid || undefined}
        title={searchInvalid ? t("正则表达式无效，请检查后再输入") : undefined}
        onChange={(e) => {
          setSearchQuery(e.target.value);
          runSearch(e.target.value);
        }}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") {
            e.preventDefault();
            closeSearch();
            return;
          }
          if (e.key !== "Enter" || !searchQuery) return;
          e.preventDefault();
          runSearch(searchQuery, e.shiftKey ? "prev" : "next");
        }}
      />
      {([
        { key: "caseSensitive", testid: "search-case", label: "Aa", title: t("区分大小写") },
        { key: "wholeWord", testid: "search-word", label: "ab", title: t("全词匹配") },
        { key: "regex", testid: "search-regex", label: ".*", title: t("正则表达式") },
      ] as const).map((o) => (
        <button key={o.key} type="button"
          className={"ghost search-opt" + (searchPrefs[o.key] ? " on" : "")}
          data-testid={o.testid} aria-pressed={searchPrefs[o.key]}
          aria-label={o.title} title={o.title}
          onClick={() => toggleSearchPref(o.key)}
        >{o.label}</button>
      ))}
      <span className="dim mono" style={{ whiteSpace: "nowrap" }}>
        {searchInvalid
          ? t("正则无效")
          : searchQuery && searchResults && searchResults.resultCount > 0
            ? `${(searchResults.resultIndex ?? 0) + 1}/${searchResults.resultCount}`
            : searchQuery
              ? t("无结果")
              : ""}
      </span>
      <button className="ghost" title={t("上一个（⇧⏎）")} aria-label={t("上一个搜索结果")} onClick={() => searchQuery && runSearch(searchQuery, "prev")}><IconChevronUp size={13} /></button>
      <button className="ghost" title={t("下一个（⏎）")} aria-label={t("下一个搜索结果")} onClick={() => searchQuery && runSearch(searchQuery, "next")}><IconChevronDown size={13} /></button>
      <button className="ghost" title={t("关闭（Esc）")} aria-label={t("关闭搜索")} onClick={closeSearch}><IconX size={12} /></button>
    </div>
  );
}
