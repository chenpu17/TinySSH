import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { SessionInfo } from "../adapter/wire";
import { isImeComposing } from "../app-data";
import { t } from "../i18n";
import { IconSearch, IconX } from "../icons";
import { clampIntoView } from "./ctx-menus";

interface Props {
  attentionOnly: boolean;
  detached?: {label:string; button:ReactNode}[];
  showAll: () => void;
  sessions: SessionInfo[];
  identity: (s: SessionInfo) => string;
  rows: (sessions: SessionInfo[], filtered: boolean) => ReactNode;
  onDismiss: () => void;
}

export function SessionPicker({ detached = [], attentionOnly, showAll, sessions, identity, rows, onDismiss }: Props) {
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const matches = !words.length ? sessions : sessions.filter(s => {
    const key = identity(s).toLowerCase();
    return words.every(word => key.includes(word));
  });
  const waiting = detached.filter(item => words.every(word => item.label.toLowerCase().includes(word)));
  const count = matches.length + waiting.length;
  useLayoutEffect(() => {
    const position = () => {
      const el = menu.current;
      if (!el) return;
      el.style.left = el.style.right = el.style.top = "";
      clampIntoView(el);
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, []);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [query]);
  const clear = () => { setQuery(""); input.current?.focus(); };
  return (
    <div className="tools-menu tm-right session-picker" role="dialog" aria-label={attentionOnly ? t("等待关注") : t("所有标签")} ref={menu}
      onKeyDown={e => {
        if (isImeComposing(e) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (query) clear();
          else onDismiss();
          return;
        }
        if (!["Enter", "ArrowUp", "ArrowDown"].includes(e.key)) return;
        const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(".tm-row .tm-main"));
        const inSearch = e.target === input.current;
        const index = buttons.indexOf(e.target as HTMLButtonElement);
        if (!inSearch && index < 0) return;
        if (e.key === "Enter" && inSearch && words.length && count === 1) {
          e.preventDefault();
          buttons[0]?.click();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const next = e.key === "ArrowDown" ? index + 1 : inSearch ? buttons.length - 1 : index - 1;
          (buttons[next] ?? input.current)?.focus();
        }
      }}>
      {attentionOnly && <div className="attention-head"><strong>{t("等待关注")}</strong>
        <button className="ghost" onClick={() => { clear(); showAll(); }}>{t("全部会话")}</button>
      </div>}
      <div className="session-filter">
        <IconSearch size={15} />
        <input autoFocus ref={input} data-testid="session-filter" aria-label={t("筛选会话")}
          spellCheck={false} autoComplete="off" placeholder={t("搜索会话、主机、地址或工具")}
          value={query} onChange={e => setQuery(e.target.value)} />
        <span className="dim" aria-live="polite">{count}</span>
        {query && <button className="ghost icon-btn" type="button" data-tool-hint=""
          aria-label={t("清空搜索")} onClick={clear}><IconX size={14} /></button>}
      </div>
      <div role="menu" aria-label={attentionOnly ? t("等待关注") : t("所有标签")} className="session-results" ref={results}>
        {!!matches.length && rows(matches, words.length > 0)}
        {waiting.map(item => item.button)}
        {!count &&
          <div className="dim session-no-match" role="status">{t("没有匹配的会话")}</div>}
      </div>
    </div>
  );
}
