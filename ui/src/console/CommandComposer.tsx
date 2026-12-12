import { useRef, useState } from "react";
import { t } from "../i18n";

export interface CommandComposerProps {
  hostName: string;
  cwd: string | null;
  connected: boolean;
  running: boolean;
  history: string[];
  onSubmitCommand: (cmd: string) => void;
  onInterrupt: () => void;
  onSwitchClassic: () => void;
}

export function CommandComposer({
  hostName,
  cwd,
  connected,
  running,
  history,
  onSubmitCommand,
  onInterrupt,
  onSwitchClassic,
}: CommandComposerProps) {
  const [draft, setDraft] = useState("");
  const [histIdx, setHistIdx] = useState<number>(-1);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || !connected) return;
    onSubmitCommand(trimmed);
    setDraft("");
    setHistIdx(-1);
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
  };

  // Running state (OSC 133 C->D): collapse composer into sleek status bar so keyboard
  // input passes straight to the live PTY for sudo passwords / y/n prompts / progress bars.
  if (running) {
    return (
      <div className="sc-composer sc-composer-running" data-testid="stream-running-bar">
        <span className="sc-run-dot" aria-hidden="true" />
        <span className="sc-run-label">
          {t("命令运行中 · 交互输入可切经典终端直通 PTY")}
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
          onClick={onInterrupt}
        >{t("Ctrl+C 中断")}</button>
      </div>
    );
  }

  return (
    <div className="sc-composer" data-testid="stream-composer">
      <div className="sc-composer-ctx">
        <span className={"sc-ctx-dot " + (connected ? "ok" : "err")} aria-hidden="true" />
        <span className="sc-ctx-host mono">{hostName}</span>
        {cwd && <span className="sc-ctx-cwd mono" title={cwd}>{cwd}</span>}
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="ghost sc-mode-chip"
          data-testid="stream-to-classic-btn"
          title={t("切换回经典终端视图")}
          onClick={onSwitchClassic}
        >{t("流式 ⇄ 经典")}</button>
      </div>
      <div className="sc-composer-box">
        <span className="sc-composer-chevron" aria-hidden="true">❯</span>
        <textarea
          ref={textareaRef}
          className="sc-composer-input mono"
          data-testid="stream-composer-input"
          rows={1}
          spellCheck={false}
          disabled={!connected}
          placeholder={
            connected
              ? t("输入命令并按 Enter 执行（Shift+Enter 换行，↑↓ 翻历史）…")
              : t("会话未连接，输入已暂停")
          }
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setHistIdx(-1);
            const el = e.currentTarget;
            el.style.height = "auto";
            el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
              return;
            }
            if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "c") {
              e.preventDefault();
              if (draft.length > 0) {
                setDraft("");
                setHistIdx(-1);
              } else {
                onInterrupt();
              }
              return;
            }
            if (e.key === "ArrowUp" && !draft.includes("\n") && history.length > 0) {
              const el = e.currentTarget;
              if (el.selectionStart === 0 && el.selectionEnd === 0) {
                e.preventDefault();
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
                setDraft("");
              } else {
                setHistIdx(nextIdx);
                setDraft(history[nextIdx] ?? "");
              }
            }
          }}
        />
        <div className="sc-composer-foot">
          <span className="dim sc-composer-hint">
            {t("Shift+Enter 换行 · ↵ 执行")}
          </span>
          <button
            type="button"
            className="sc-send-btn"
            data-testid="stream-composer-submit"
            disabled={!connected || draft.trim().length === 0}
            onClick={submit}
          >{t("执行")}</button>
        </div>
      </div>
    </div>
  );
}
