import { useEffect, useMemo, useRef, useState } from "react";
import { IconArrowUp, IconClock, IconEye, IconFolder, IconTerminal, IconChevronRight } from "../icons";
import { t } from "../i18n";
import { useStreamCompletion } from "./useStreamCompletion";
import { isMacPlatform } from "../actions";

export interface CommandComposerProps {
  inert: boolean;
  sessionId: string;
  local: boolean;
  drafts: Map<string, string>;
  appendRef?: React.RefObject<((value:string)=>void)|null>;
  /** null 表示使用桌面剪贴板快捷键，粘贴事件则直接提供文本。 */
  onPasteLive: (text: string | null, start: string | null) => void;
  hostName: string;
  cwd: string | null;
  connected: boolean;
  running: boolean;
  runningStartedAt?: string | null;
  history: string[];
  onSubmitCommand: (cmd: string) => void;
  onSendRawKeys?: (keys: string) => void;
  onInterrupt: () => void;
  onSwitchClassic: () => void;
  readOnly?: boolean;
  onTakeControl?: () => void;
  takingControl?: boolean;
}

/** Encode a DOM KeyboardEvent into raw VT/PTY bytes for live running-block passthrough. */
function encodeLiveKeyEvent(e: React.KeyboardEvent): string | null {
  if (e.nativeEvent.isComposing || e.keyCode === 229) return null;
  if (e.metaKey) return null;
  if (e.ctrlKey && !e.altKey) {
    const k = e.key.toLowerCase();
    if (k.length === 1 && k >= "a" && k <= "z") {
      return String.fromCharCode(k.charCodeAt(0) - 96);
    }
    if (k === "[") return "\x1b";
    if (k === "\\") return "\x1c";
    if (k === "]") return "\x1d";
    return null;
  }
  switch (e.key) {
    case "Enter":
      return "\r";
    case "Backspace":
      return "\x7f";
    case "Tab":
      return "\t";
    case "Escape":
      return "\x1b";
    case "ArrowUp":
      return "\x1b[A";
    case "ArrowDown":
      return "\x1b[B";
    case "ArrowRight":
      return "\x1b[C";
    case "ArrowLeft":
      return "\x1b[D";
    case "Home":
      return "\x1b[H";
    case "End":
      return "\x1b[F";
    case "Delete":
      return "\x1b[3~";
    default:
      // 普通字符与输入法走 input；keydown 只编码终端控制键。
      return null;
  }
}

interface FuzzyMatch {
  cmd: string;
  score: number;
}

/** Fast, zero-dependency fuzzy scorer: contiguous substring > ordered subsequence. */
function scoreHistoryItem(cmd: string, query: string): number | null {
  if (!query) return 1;
  const hay = cmd.toLowerCase();
  const q = query.toLowerCase();
  const subIdx = hay.indexOf(q);
  if (subIdx >= 0) {
    // Prefer matches earlier in the command and closer to full command length.
    return 1000 - subIdx * 2 - Math.min(200, hay.length - q.length);
  }
  let qi = 0;
  let consecutive = 0;
  let bonus = 0;
  for (let i = 0; i < hay.length && qi < q.length; i++) {
    if (hay[i] === q[qi]) {
      qi++;
      consecutive++;
      bonus += consecutive * 4;
    } else {
      consecutive = 0;
    }
  }
  if (qi < q.length) return null;
  return 100 + bonus - Math.min(80, hay.length);
}

export function CommandComposer({
  inert,
  sessionId, local,
  drafts, appendRef,
  onPasteLive,
  hostName,
  cwd,
  connected,
  running,
  runningStartedAt = null,
  history,
  onSubmitCommand,
  onSendRawKeys,
  onInterrupt,
  onSwitchClassic,
  readOnly = false,
  onTakeControl,
  takingControl = false,
}: CommandComposerProps) {
  const [draft, updateDraft] = useState(() => drafts.get(sessionId) ?? "");
  const setDraft = (value: string) => {
    if (value) drafts.set(sessionId, value);
    else drafts.delete(sessionId);
    updateDraft(value);
  };
  const historyDraft = useRef("");
  const [histIdx, setHistIdx] = useState<number>(-1);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCursor, setSearchCursor] = useState(0);
  const [elapsedLabel, setElapsedLabel] = useState<string>("");
  const [passthroughFocused, setPassthroughFocused] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const liveCaptureRef = useRef<HTMLTextAreaElement | null>(null);
  const composing = useRef<HTMLTextAreaElement | null>(null);

  // 仅写当前会话草稿，不向运行中的 PTY 发送输入。
  useEffect(() => {
    if (!appendRef) return;
    appendRef.current = value => {
      const old = drafts.get(sessionId) ?? "";
      setDraft(old + (old && !old.endsWith("\n") ? "\n" : "") + value);
      setHistIdx(-1);
      requestAnimationFrame(() => textareaRef.current?.focus());
    };
    return () => { appendRef.current = null; };
  }, [appendRef, sessionId, drafts]);

  // Deduplicated history (most recent first) for Ctrl+R fuzzy search.
  const uniqueRecentHistory = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const item = history[i]?.trim();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
    return out;
  }, [history]);

  const completion = useStreamCompletion(sessionId, local, cwd, connected && !running && !inert && !searchOpen,
    uniqueRecentHistory, text => { setDraft(text); setHistIdx(-1); });

  const searchMatches: FuzzyMatch[] = useMemo(() => {
    const q = searchQuery.trim();
    const list: FuzzyMatch[] = [];
    for (const cmd of uniqueRecentHistory) {
      const score = scoreHistoryItem(cmd, q);
      if (score !== null) {
        list.push({ cmd, score });
      }
    }
    if (q) {
      list.sort((a, b) => b.score - a.score);
    }
    return list.slice(0, 8);
  }, [uniqueRecentHistory, searchQuery]);

  // 仅在终端内部交接焦点，保留用户在文件、搜索框和其他弹窗中的输入位置。
  useEffect(() => {
    if (!connected || inert) return;
    const active = document.activeElement;
    if (active !== document.body &&
        !active?.matches(".term-session.active .xterm-helper-textarea, .st-modes button")) return;
    const target = running ? liveCaptureRef.current : textareaRef.current;
    target?.focus({ preventScroll: true });
  }, [running, runningStartedAt, connected, sessionId, inert]);

  useEffect(() => {
    if (!running) {
      setElapsedLabel("");
      return;
    }
    setSearchOpen(false);
    const baseMs = runningStartedAt ? new Date(runningStartedAt).getTime() : Date.now();
    const tick = () => {
      const secs = Math.max(0, Math.floor((Date.now() - baseMs) / 1000));
      setElapsedLabel(secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, "0")}s`);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [running, runningStartedAt]);

  useEffect(() => {
    if (searchOpen) {
      setSearchCursor(0);
      queueMicrotask(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  const acceptHistoryChoice = (cmd: string) => {
    setDraft(cmd);
    setHistIdx(-1);
    setSearchOpen(false);
    setSearchQuery("");
    queueMicrotask(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(cmd.length, cmd.length);
        el.style.height = "auto";
        el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
      }
    });
  };

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || !connected) return;
    onSubmitCommand(trimmed);
    setDraft("");
    setHistIdx(-1);
    setSearchOpen(false);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  };

  // Observe mode (read-only persistent session): lock both idle composer and
  // running-command passthrough/Ctrl+C so observers never emit accidental input.
  if (readOnly) {
    return (
      <div className="sc-composer" data-testid="stream-composer">
        <div className="sc-composer-ctx">
          <span className="sc-ctx-dot warn" aria-hidden="true" />
          <span className="sc-ctx-host mono">{hostName}</span>
          {cwd && <><IconFolder size={13} /><span className="sc-ctx-cwd mono" title={cwd}>{cwd}</span></>}
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="ghost sc-mode-chip"
            data-testid="stream-to-classic-btn"
            title={t("切换回经典终端视图")}
            onClick={onSwitchClassic}
           aria-label={t("切换回经典终端视图")}><IconTerminal size={15} /></button>
        </div>
        <div className="sc-composer-observe" data-testid="stream-observe-lock" role="status">
          <IconEye size={15} />
          <span>{t("观察模式 · 输入已锁定，正在实时同步远端画面")}</span>
          {onTakeControl && (
            <button
              type="button"
              className="ghost observe-take"
              data-testid="stream-take-control"
              disabled={takingControl}
              onClick={onTakeControl}
            >
              {takingControl ? t("接管中…") : t("接管控制")}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Running state (OSC 133 C->D): collapse composer into sleek status bar with
  // zero-echo direct-to-PTY keyboard passthrough (sudo passwords, y/n, REPLs).
  if (running) {
    return (
      <div
        role="region"
        aria-label={t("命令运行中，键盘输入直通远端 PTY")}
        className={"sc-composer sc-composer-running" + (passthroughFocused ? " sc-passthrough-on" : "")}
        data-testid="stream-running-bar"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          liveCaptureRef.current?.focus();
        }}
        onPaste={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!connected || inert || !onSendRawKeys) return;
          const text = e.clipboardData.getData("text/plain");
          if (text) onPasteLive(text, runningStartedAt);
        }}
      >
        {/* IME 需要可编辑焦点。仅组字期间允许浏览器暂存候选，提交立即清空，
            不进入命令草稿、React 状态或历史。换回合时替换输入节点。 */}
        <textarea
          key={runningStartedAt}
          ref={liveCaptureRef}
          className="sc-live-input"
          data-testid="stream-live-input" data-turn={runningStartedAt ?? undefined}
          disabled={!connected || inert}
          aria-label={t("命令运行中，键盘输入直通远端 PTY")}
          rows={1} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off"
          onFocus={() => setPassthroughFocused(true)}
          onBlur={e => {
            composing.current = null;
            e.currentTarget.value = "";
            setPassthroughFocused(false);
          }}
          onCompositionStart={e => { composing.current = e.currentTarget; }}
          onCompositionEnd={e => {
            const el = e.currentTarget;
            const owner = composing.current === el;
            composing.current = null;
            el.value = "";
            if (owner && document.activeElement === el && !el.disabled && e.data) onSendRawKeys?.(e.data);
          }}
          onInput={e => {
            const el = e.currentTarget;
            const event = e.nativeEvent as InputEvent;
            if (composing.current === el || event.isComposing) return;
            const text = el.value;
            el.value = "";
            if (el.disabled || document.activeElement !== el || !text) return;
            if (event.inputType === "insertText") onSendRawKeys?.(text);
          }}
          onKeyDown={e => {
            if (inert || !connected || e.nativeEvent.isComposing || e.keyCode === 229 ||
                composing.current === e.currentTarget) return;
            // Windows/Linux 的显式复制组合不能变成 SIGINT。
            if (!isMacPlatform() && e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") return;
            if (!isMacPlatform() && !e.metaKey && !e.altKey &&
                ((e.ctrlKey && e.key.toLowerCase() === "v") || (e.shiftKey && e.key === "Insert"))) {
              e.preventDefault();
              e.stopPropagation();
              onPasteLive(null, runningStartedAt);
              return;
            }
            const seq = encodeLiveKeyEvent(e);
            if (seq === null) return;
            e.preventDefault();
            e.stopPropagation();
            if (seq === "\x03") onInterrupt();
            else onSendRawKeys?.(seq);
          }}
        />
        <span className="sc-run-dot" aria-hidden="true" />
        <span className="sc-run-label">
          {passthroughFocused
            ? t("运行中{0} · 键盘已直通 PTY（可直接输入 sudo 密码或 y/n，无明文回显）", elapsedLabel ? ` ${elapsedLabel}` : "")
            : t("运行中{0} · 点击此处直接键入交互输入", elapsedLabel ? ` ${elapsedLabel}` : "")}
        </span>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="ghost sc-pill-btn"
          onClick={onSwitchClassic}
        >{t("切经典视图")}</button>
        <button
          type="button"
          className="danger sc-pill-btn"
          data-testid="stream-ctrl-c"
          disabled={!connected}
          onClick={onInterrupt}
        >{t("Ctrl+C 中断")}</button>
      </div>
    );
  }

  return (
    <div className="sc-composer" data-testid="stream-composer">
      {searchOpen && (
        <div className="sc-hist-popover" data-testid="stream-history-popover" role="dialog" aria-label={t("历史命令模糊搜索")}>
          <div className="sc-hist-head">
            <span className="sc-hist-badge mono">Ctrl+R</span>
            <input
              ref={searchInputRef}
              type="text"
              className="sc-hist-input mono"
              data-testid="stream-history-input"
              placeholder={t("模糊搜索本会话历史命令（↑↓ 选择，Enter 填入，Esc 关闭）…")}
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSearchCursor(0);
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSearchOpen(false);
                  textareaRef.current?.focus();
                  return;
                }
                if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "r")) {
                  e.preventDefault();
                  if (searchMatches.length > 0) {
                    setSearchCursor((c) => (c + 1) % searchMatches.length);
                  }
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  if (searchMatches.length > 0) {
                    setSearchCursor((c) => (c - 1 + searchMatches.length) % searchMatches.length);
                  }
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  const chosen = searchMatches[searchCursor];
                  if (chosen) {
                    acceptHistoryChoice(chosen.cmd);
                  } else {
                    setSearchOpen(false);
                    textareaRef.current?.focus();
                  }
                }
              }}
            />
            <button
              type="button"
              className="ghost sc-act-btn"
              onClick={() => {
                setSearchOpen(false);
                textareaRef.current?.focus();
              }}
            >Esc</button>
          </div>
          <ul className="sc-hist-list" role="listbox">
            {searchMatches.length === 0 ? (
              <li className="sc-hist-empty dim">{t("无匹配历史命令")}</li>
            ) : (
              searchMatches.map((m, idx) => (
                <li key={m.cmd} role="option" aria-selected={idx === searchCursor}>
                  <button
                    type="button"
                    className={"sc-hist-item mono" + (idx === searchCursor ? " on" : "")}
                    data-testid="stream-history-item"
                    onMouseEnter={() => setSearchCursor(idx)}
                    onClick={() => acceptHistoryChoice(m.cmd)}
                  >
                    {m.cmd}
                  </button>
                </li>
              ))
            )}
          </ul>
        </div>
      )}
      {completion.view}
      <div className="sc-composer-ctx">
        <span className={"sc-ctx-dot " + (connected ? "ok" : "err")} aria-hidden="true" />
        <span className="sc-ctx-host mono">{hostName}</span>
        {cwd && <><IconFolder size={13} /><span className="sc-ctx-cwd mono" title={cwd}>{cwd}</span></>}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="ghost sc-mode-chip"
          data-testid="stream-to-classic-btn"
          title={t("切换回经典终端视图")}
          onClick={onSwitchClassic}
         aria-label={t("切换回经典终端视图")}><IconTerminal size={15} /></button>
      </div>
      <div className="sc-composer-box">
        <span className="sc-composer-chevron" aria-hidden="true"><IconChevronRight size={18} /></span>
        <textarea
          ref={textareaRef}
          className="sc-composer-input mono"
          data-testid="stream-composer-input"
          rows={1}
          spellCheck={false}
          disabled={!connected}
          placeholder={
            connected
              ? t("输入命令")
              : t("会话未连接，输入已暂停")
          }
          value={draft}
          aria-autocomplete="list"
          aria-activedescendant={completion.active}
          aria-controls={completion.active ? "stream-completion-list" : undefined}
          onBlur={completion.dismiss}
          onPointerDown={completion.dismiss}
          onCompositionStart={completion.dismiss}
          onChange={(e) => {
            completion.dismiss();
            setDraft(e.target.value);
            setHistIdx(-1);
            const el = e.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (completion.key(e)) { e.preventDefault(); return; }
            if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "r") {
              e.preventDefault();
              setSearchQuery(draft.trim());
              setSearchOpen(true);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
              return;
            }
            if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "c") {
              if (e.currentTarget.selectionStart !== e.currentTarget.selectionEnd) return;
              e.preventDefault();
              if (draft.length > 0) {
                setDraft("");
                setHistIdx(-1);
              } else {
                onInterrupt();
              }
              return;
            }
            if (e.key === "ArrowUp" && (histIdx >= 0 || !draft.includes("\n")) && history.length > 0) {
              const el = e.currentTarget;
              if (el.selectionStart === el.selectionEnd && (el.selectionStart === 0 || histIdx >= 0)) {
                e.preventDefault();
                if (histIdx < 0) historyDraft.current = draft;
                const nextIdx = histIdx < 0 ? history.length - 1 : Math.max(0, histIdx - 1);
                setHistIdx(nextIdx);
                setDraft(history[nextIdx] ?? "");
              }
              return;
            }
            if (e.key === "ArrowDown" && histIdx >= 0) {
              e.preventDefault();
              const nextIdx = histIdx + 1;
              if (nextIdx >= history.length) {
                setHistIdx(-1);
                setDraft(historyDraft.current);
              } else {
                setHistIdx(nextIdx);
                setDraft(history[nextIdx] ?? "");
              }
            }
          }}
        />
        <div className="sc-composer-foot">

          <div className="sc-composer-foot-actions">
            {uniqueRecentHistory.length > 0 && (
              <button
                type="button"
                className="ghost sc-act-btn"
                data-testid="stream-history-btn"
                title={t("模糊搜索命令历史 (Ctrl+R)")}
                onClick={() => {
                  setSearchQuery(draft.trim());
                  setSearchOpen((v) => !v);
                }}
               aria-label={t("历史")}><IconClock size={15} /></button>
            )}
            <button
              type="button"
              className="sc-send-btn"
              data-testid="stream-composer-submit"
              disabled={!connected || draft.trim().length === 0}
              onClick={submit}
             title={t("执行")} aria-label={t("执行")}><IconArrowUp size={18} /></button>
          </div>
        </div>
      </div>
    </div>
  );
}
