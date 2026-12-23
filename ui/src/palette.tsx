// 十九轮：命令面板（⌘K / Ctrl+K）——应用内动作的键盘直达层。
// 条目由 App 按当前状态构建（sessions/hosts/外观等），本组件只管过滤、键盘
// 导航与分组渲染；执行 = onClose 后再 run（避免面板 DOM 残留时切焦点）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "./i18n";
import {
  IconBlocks, IconClock, IconCommand, IconCopy, IconEye, IconFolder, IconGauge, IconImport,
  IconKeyboard, IconLink, IconMaximize, IconPalette, IconPencil, IconRoute, IconSearch,
  IconServer, IconSliders, IconSplit, IconTerminal, IconX,
} from "./icons";
import { SessionSymbol } from "./components/session-symbol";
import { HostSymbol } from "./components/host-symbol";

function highlight(text: string, pattern: RegExp | null) {
  if (!pattern) return text;
  return text.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);
}

const commandIcons: Record<string, typeof IconCommand> = {
  "quick-connect": IconLink, "dup-tab": IconCopy, "rename-tab": IconPencil,
  "split-active": IconSplit, "split-exit": IconSplit, "term-search": IconSearch,
  projects: IconFolder, "panel-files": IconFolder, "open-log": IconFolder, "panel-forwards": IconRoute,
  "panel-blocks": IconBlocks, "panel-broadcast": IconKeyboard, "close-session": IconX,
  "open-settings": IconSliders, "cycle-appearance": IconPalette, "toggle-hostbar": IconServer,
  "toggle-monitor": IconGauge, "toggle-focus": IconMaximize, "toggle-zen-strip": IconEye,
  "import-sshconfig": IconImport, "restore-scene": IconClock, "reconnect-last": IconClock,
};

function CommandIcon({ item }: { item: PaletteItem }) {
  if (item.id.startsWith("project-")) return <IconFolder size={15} />;
  if (item.agent) return <SessionSymbol name={item.agent} />;
  if (item.host) return <HostSymbol {...item.host} />;
  const Icon = commandIcons[item.id] ?? IconCommand;
  return <Icon size={16} />;
}

export interface PaletteItem {
  id: string;
  title: string;
  /** 右侧弱化说明（快捷键提示 / 主机地址 / 会话状态等） */
  hint?: string;
  agent?: string;
  host?: { id: string; local: boolean };
  /** 分组标题（会话 / 连接 / 当前会话 / 应用），按首次出现排序 */
  group: string;
  /** 参与匹配的补充词（不放主标题的别名，如 host id、英文别名） */
  keywords?: string;
  danger?: boolean;
  run: () => void;
}

export function CommandPalette({ open, items, onClose }: {
  open: boolean;
  items: PaletteItem[];
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
      const previous = document.activeElement;
      const input = inputRef.current;
      input?.focus({ preventScroll: true });
      return () => {
        if (previous instanceof HTMLElement && previous.isConnected &&
            (document.activeElement === input || document.activeElement === document.body)) {
          previous.focus({ preventScroll: true });
        }
      };
    }
  }, [open]);

  const query = q.trim().toLowerCase();
  const words = useMemo(() => query ? [...new Set(query.split(/\s+/))] : [], [query]);
  const pattern = useMemo(() => {
    if (!words.length) return null;
    // 搜索词按字面匹配，长词优先，避免短前缀切断完整主机名。
    const literals = [...words].sort((a, b) => b.length - a.length)
      .map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp("(" + literals.join("|") + ")", "iu");
  }, [words]);
  const filtered = useMemo(() => {
    if (!open) return [];
    if (!words.length) return items;
    return items.filter(it => {
      const text = [it.title, it.hint, it.keywords, it.group].join(" ").toLowerCase();
      return words.every(word => text.includes(word));
    });
  }, [items, words, open]);

  const selected = Math.min(sel, Math.max(filtered.length - 1, 0));
  useEffect(() => {
    listRef.current?.querySelector('[data-sel="1"]')?.scrollIntoView({ block: "nearest" });
  }, [selected, query, open]);

  if (!open) return null;

  const run = (it: PaletteItem) => {
    onClose();
    // 关闭先行、执行延后：attachSession 等动作要落焦点到终端，面板不能在场
    setTimeout(() => it.run(), 0);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    // IME 双查（§7.3 全仓口径，六轮 BF-4）：组合期方向键是候选词导航不能劫持、
    // Enter 是确认候选词不能直跑选中项（macOS WebKit 系组合期仍上抛真实 key 名）
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!filtered.length) return;
      inputRef.current?.focus({ preventScroll: true });
      setSel(Math.max(0, Math.min(selected + (e.key === "ArrowDown" ? 1 : -1), filtered.length - 1)));
    }
    else if (e.key === "Enter") {
      e.preventDefault();
      const it = filtered[selected];
      if (it) run(it);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };
  // 焦点陷阱（审计 P2）：面板是 z-index 90 的视觉模态，但此前只有搜索框绑了
  // ↑↓/Enter/Esc——Tab 一次就把焦点送给背后的主机栏/标签，方向键与 Esc 全部失效。
  // 在面板根接住 Tab 循环；Esc 兜底（输入框未持焦时也能关）。
  const trapKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
    if (e.key !== "Tab") return;
    const root = e.currentTarget;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>(
      'input, button:not(:disabled), [tabindex]:not([tabindex="-1"])',
    )).filter((el) => el.offsetParent !== null);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const cur = document.activeElement as HTMLElement | null;
    if (!cur || !root.contains(cur)) { e.preventDefault(); first.focus(); return; }
    if (e.shiftKey && cur === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
  };

  // 分组按首次出现排序；空结果给可行动文案
  const groups: { name: string; rows: { it: PaletteItem; i: number }[] }[] = [];
  filtered.forEach((it, i) => {
    let g = groups.find((x) => x.name === it.group);
    if (!g) { g = { name: it.group, rows: [] }; groups.push(g); }
    g.rows.push({ it, i });
  });

  return (
    <div className="palette-overlay" data-testid="palette-overlay"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={t("命令面板")} onKeyDown={trapKey}>
        <div className="palette-search">
          <IconSearch size={17} />
          <input
          ref={inputRef}
          className="palette-input"
          data-testid="palette-input"
          aria-label={t("命令面板搜索")}
          spellCheck={false}
          value={q}
          placeholder={t("搜索会话、主机与命令…")}
          onChange={(e) => { setQ(e.target.value); setSel(0); }}
          onKeyDown={onKeyDown}
          />
          {q && <button className="ghost icon-btn" title={t("清空搜索")} aria-label={t("清空搜索")}
            onClick={() => { setQ(""); setSel(0); inputRef.current?.focus(); }}><IconX size={14} /></button>}
        </div>
        <div className="palette-list" ref={listRef}>
          {filtered.length === 0 && (
            <div className="dim" style={{ padding: "10px 12px" }}>{t("无匹配——试试会话名、主机地址或「设置」「快速连接」。")}</div>
          )}
          {groups.map((g) => (
            <div key={g.name}>
              <div className="palette-group">
                {g.name === t("会话") ? <IconTerminal size={14} /> : g.name === t("连接") ? <IconServer size={14} />
                  : g.name === t("应用") ? <IconSliders size={14} /> : <IconCommand size={14} />}
                {g.name}<span className="palette-total" aria-hidden="true">{g.rows.length}</span>
              </div>
              {g.rows.map(({ it, i }) => (
                <button
                  key={it.id}
                  className={"palette-item" + (i === selected ? " palette-sel" : "") + (it.danger ? " palette-danger" : "")}
                  data-sel={i === selected ? "1" : "0"}
                  data-testid={"palette-item-" + it.id}
                  title={[it.title, it.hint].filter(Boolean).join(" · ")}
                  onMouseMove={() => { if (i !== selected && !listRef.current?.contains(document.activeElement)) setSel(i); }}
                  onFocus={() => setSel(i)}
                  onKeyDown={e => { if (e.key === "ArrowDown" || e.key === "ArrowUp") onKeyDown(e); }}
                  onClick={() => run(it)}
                >
                  <span className="palette-symbol" aria-hidden="true"><CommandIcon item={it} /></span>
                  <span className="palette-title">{highlight(it.title, pattern)}</span>
                  {it.hint && <span className="palette-hint">{highlight(it.hint, pattern)}</span>}
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
