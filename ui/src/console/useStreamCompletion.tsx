import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { t } from "../i18n";
import { completeWord, wordAt, type Choice } from "./stream-completion";

type Menu = {
  items: Choice[];
  index: number;
  message?: string;
  pending?: boolean;
  choose?: (choice: Choice) => void;
};
export function useStreamCompletion(
  sid: string,
  local: boolean,
  cwd: string | null,
  enabled: boolean,
  history: string[],
  change: (text: string) => void,
) {
  const [menu, show] = useState<Menu>();
  const generation = useRef(0);
  const selected = useRef<HTMLButtonElement>(null);
  function dismiss() {
    generation.current++;
    show(undefined);
  }
  useLayoutEffect(() => {
    dismiss();
    return () => {
      generation.current++;
    };
  }, [sid, cwd, enabled]);
  useLayoutEffect(() => {
    selected.current?.scrollIntoView({ block: "nearest" });
  }, [menu?.index]);
  function key(e: KeyboardEvent<HTMLTextAreaElement>) {
    const el = e.currentTarget;
    if (!enabled || e.metaKey || e.altKey || e.ctrlKey) {
      dismiss();
      return false;
    }
    if (menu) {
      if (e.key === "Escape") {
        dismiss();
        return true;
      }
      if (menu.pending && (e.key === "Enter" || e.key === "Tab")) return true;
      if (menu.items.length) {
        if (e.key === "Enter" && !e.shiftKey) {
          menu.choose?.(menu.items[menu.index]);
          return true;
        }
        if (["ArrowUp", "ArrowDown", "Tab"].includes(e.key)) {
          const delta = e.key === "ArrowUp" || e.shiftKey ? -1 : 1;
          show({ ...menu, index: (menu.index + delta + menu.items.length) % menu.items.length });
          return true;
        }
      }
      dismiss();
    }
    if (e.key !== "Tab" || e.shiftKey || el.selectionStart !== el.selectionEnd) return false;
    const original = el.value,
      cursor = el.selectionStart;
    const token = wordAt(original, cursor);
    if (!token) return false;
    const seq = ++generation.current;
    const valid = () =>
      generation.current === seq &&
      el.isConnected &&
      document.activeElement === el &&
      el.value === original &&
      el.selectionStart === cursor &&
      el.selectionEnd === cursor;
    const choose = (choice: Choice) => {
      if (!valid()) return;
      dismiss();
      const insert = original[cursor] ? choice.insert.trimEnd() : choice.insert;
      const text = original.slice(0, token.start) + insert + original.slice(cursor);
      change(text);
      const end = token.start + insert.length;
      queueMicrotask(() => {
        if (el.value !== text || document.activeElement !== el) return;
        el.setSelectionRange(end, end);
        el.style.height = "auto";
        el.style.height = Math.min(el.scrollHeight, 140) + "px";
      });
    };
    show({ items: [], index: 0, pending: true, message: t("正在补全…") });
    void completeWord(sid, local, history, token)
      .then((items) => {
        if (!valid()) {
          if (generation.current === seq) dismiss();
          return;
        }
        if (items.length === 1) choose(items[0]);
        else
          show({
            items: items.slice(0, 100),
            index: 0,
            choose,
            message: items.length ? undefined : t("没有匹配项"),
          });
      })
      .catch((err) => {
        if (valid())
          show({ items: [], index: 0, message: err instanceof Error ? err.message : t("无法读取目录") });
      });
    return true;
  }
  const view = menu && (
    <div
      className="sc-hist-popover sc-completion"
      data-testid="stream-completion"
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="sc-hist-empty" role="status">
        {menu.message ?? t("Tab 或 ↑↓ 选择，Enter 填入，Esc 关闭")}
      </div>
      {menu.items.length > 0 && (
        <div className="sc-hist-list" role="listbox" id="stream-completion-list" aria-label={t("补全建议")}>
          {menu.items.map((item, i) => (
            <button
              type="button"
              key={i}
              ref={i === menu.index ? selected : null}
              role="option"
              aria-selected={i === menu.index}
              id={"stream-choice-" + i}
              tabIndex={-1}
              className={"sc-hist-item mono" + (i === menu.index ? " on" : "")}
              onClick={() => menu.choose?.(item)}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
  return { dismiss, key, view, active: menu?.items.length ? "stream-choice-" + menu.index : undefined };
}
