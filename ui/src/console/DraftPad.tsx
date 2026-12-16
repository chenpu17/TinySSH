import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { inTauri, invoke } from "../adapter/bridge";
import type { SessionInfo } from "../adapter/wire";
import { IconCopy, IconPencil, IconX } from "../icons";
import { SessionSymbol } from "../components/session-symbol";
import { t } from "../i18n";
import { isTurnRunning } from "./types";
import { DraftTemplates } from "./DraftTemplates";
import "./draft-pad.css";

type Context = {
  sessions: SessionInfo[];
  current?: SessionInfo;
  agent?: { name: string; start?: string };
  endpoint: string;
  available: boolean;
  term: () => Terminal | undefined;
  epoch: (term: Terminal) => number | undefined;
  broadcast: () => boolean;
  navigation: () => number;
  interrupted: () => boolean;
  identity: string;
};

function snapshot(p: Context) {
  const term = p.term();
  if (!p.current || !term || !p.available) return;
  const s = p.current;
  return {
    sid: s.id, created: s.created_at, identity: p.identity, host: s.host_name, hostId: s.host_id, endpoint: p.endpoint,
    persistent: JSON.stringify(s.persistent), term, epoch: p.epoch(term),
    agent: p.agent?.name, start: p.agent?.start, buffer: term.buffer.active.type,
  };
}
type Target = NonNullable<ReturnType<typeof snapshot>>;
type Draft = { text: string; target: Target; uncertain?: boolean };

function reason(p: Context, d: Draft) {
  const a = d.target;
  const b = snapshot(p);
  if (d.uncertain) return t("上次写入结果未知，请先核对终端。草稿仅供复制。");
  if (!b || !a.endpoint || !a.start || !a.agent || a.epoch == null ||
      b.sid !== a.sid || b.created !== a.created || b.identity !== a.identity || b.hostId !== a.hostId || b.endpoint !== a.endpoint ||
      b.persistent !== a.persistent || b.term !== a.term || b.epoch !== a.epoch ||
      b.start !== a.start || b.agent !== a.agent || b.buffer !== a.buffer)
    return t("无法确认原工具仍在运行，仅可复制。");
  if (p.current?.state !== "Connected" || p.current.persistent_read_only || p.broadcast())
    return t("需要可写连接并关闭广播，仅可复制。");
  if (!b.term.modes.bracketedPasteMode)
    return t("工具未开启括号粘贴，仅可复制。");
  // 只允许换行，拒绝 ESC、C1 CSI、回车、Tab 等可能中断粘贴或改变焦点的控制字符。
  if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(d.text))
    return t("含有控制字符，仅可复制。");
  return "";
}

export function useDraftPad(props: Context) {
  const latest = useRef(props);
  latest.current = props;
  const cache = useRef(new Map<string, Draft>());
  const [draft, setDraft] = useState<Draft | null>(null);
  const active = useRef<Draft | null>(null);
  const close = () => {
    active.current = null;
    setDraft(null);
  };
  const show = (path?: string) => {
    const target = snapshot(latest.current);
    if (!target || active.current) return;
    // 打开时分配新对象，已收起旧浮层的异步检查不能借同一份草稿继续写入。
    const saved = cache.current.get(target.sid);
    const next = saved ? { ...saved } : { target, text: "" };
    if (path) next.text += (next.text && !next.text.endsWith("\n") ? "\n" : "") + path;
    if (next.text) cache.current.set(target.sid, next);
    active.current = next;
    setDraft(next);
  };
  useEffect(() => {
    for (const sid of cache.current.keys()) {
      if (!props.sessions.some(s => s.id === sid)) cache.current.delete(sid);
    }
  }, [props.sessions]);
  useLayoutEffect(() => {
    if (draft && (props.current?.id !== draft.target.sid || !props.available || props.interrupted())) close();
  });
  const remove = () => {
    if (draft && cache.current.get(draft.target.sid) === draft) cache.current.delete(draft.target.sid);
    if (active.current === draft) close();
  };
  return {
    open: !!draft, close, show: props.available ? () => show() : undefined,
    appendPath: props.available ? (path: string) => show(path) : undefined,
    hasDraft: !!props.current && cache.current.has(props.current.id),
    view: draft && <Pad draft={draft} close={close} remove={remove}
      context={() => latest.current} current={() => active.current === draft}
      update={text => {
        draft.text = text;
        if (text) cache.current.set(draft.target.sid, draft);
        else cache.current.delete(draft.target.sid);
      }} />,
  };
}

function Pad({ draft, close, remove, context, current, update }: {
  draft: Draft; close: () => void; remove: () => void; context: () => Context;
  current: () => boolean; update: (text: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const checking = useRef(false);
  const change = useRef(0);
  const [text, setText] = useState(draft.text);
  const [templates, setTemplates] = useState(false);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const target = draft.target;
  const blocked = reason(context(), draft);
  // 仅在草稿板打开时监听模式变化。持续刷屏不触发渲染。
  const [, refresh] = useState(0);
  useEffect(() => {
    const term = target.term;
    let enabled = term.modes.bracketedPasteMode;
    const sub = term.onWriteParsed(() => {
      if (enabled === term.modes.bracketedPasteMode) return;
      enabled = term.modes.bracketedPasteMode;
      change.current++;
      refresh(n => n + 1);
      setReview(false);
    });
    const buffer = term.buffer.onBufferChange(() => {
      change.current++;
      refresh(n => n + 1);
      setReview(false);
    });
    return () => { sub.dispose(); buffer.dispose(); };
  }, [target]);
  useEffect(() => {
    if (blocked) { change.current++; setReview(false); }
  }, [blocked]);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useLayoutEffect(() => {
    if (!review) input.current?.focus();
    else dialog.current?.focus();
  }, [review]);
  const copy = async () => {
    try {
      if (inTauri) await writeText(text);
      else await navigator.clipboard.writeText(text);
      setMessage(t("已复制"));
    } catch { setMessage(t("复制失败——请手动选中复制")); }
  };
  const paste = async () => {
    if (checking.current || busy || composing.current || !text.trim() || !review) return;
    checking.current = true;
    const nav = context().navigation();
    const mode = change.current;
    const valid = () => current() && change.current === mode && document.hasFocus() && !document.hidden &&
      context().navigation() === nav && !context().interrupted() &&
      draft.text === text && !reason(context(), draft);
    setBusy(true);
    try {
      if (!valid()) throw Error();
      const hits = await invoke("scan_paste_danger", { text });
      if (hits.length) {
        setMessage(t("检测到高风险命令，请返回编辑或复制。"));
        setReview(false);
        return;
      }
      if (!valid()) throw Error();
      const block = (await invoke("read_blocks", { sid: target.sid, limit: 1 })).at(-1);
      if (!valid() || !block || !isTurnRunning(block) || block.source !== "human" || block.start !== target.start)
        throw Error();
      // 一次写入，只投向原会话，不通过广播，不追加提交键。结果未知时锁住原稿。
      draft.uncertain = true;
      try {
        await invoke("send_keys", { sid: target.sid, keys: "\x1b[200~" + text + "\x1b[201~" });
      } catch {
        setMessage(t("上次写入结果未知，请先核对终端。草稿仅供复制。"));
        setReview(false);
        return;
      }
      const focus = current() && context().navigation() === nav && document.hasFocus();
      remove();
      if (focus) requestAnimationFrame(() => {
        if (context().current?.id === target.sid && context().term() === target.term &&
            context().navigation() === nav && !context().interrupted() && !document.querySelector("dialog[open]"))
          target.term.focus();
      });
    } catch {
      setMessage(t("未能核实粘贴目标，草稿已保留。"));
      setReview(false);
    } finally { checking.current = false; setBusy(false); }
  };
  return <dialog ref={dialog} className="draft-pad" data-review={review} data-testid="draft-pad"
    aria-labelledby="draft-title" onCancel={e => { e.preventDefault(); if (!composing.current) close(); }}>
    <header>
      <IconPencil size={16} /><strong id="draft-title">{t("草稿板")}</strong>
      <span className="draft-destination" title={target.endpoint}>
        {target.agent && <SessionSymbol name={target.agent} />}
        <bdi>{[target.agent, target.host, target.endpoint !== target.host && target.endpoint].filter(Boolean).join(" · ")}</bdi>
      </span>
      <button className="ghost" onClick={close} aria-label={t("收起")}><IconX size={15} /></button>
    </header>
    <textarea hidden={review} ref={input} data-testid="draft-text" aria-label={t("草稿")} spellCheck={false}
      autoComplete="off" autoCapitalize="off" placeholder={t("写下需求、代码片段或问题…")} value={text}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
      onChange={e => { update(e.target.value); setText(e.target.value); setMessage(""); }} />
    {templates && !review && <DraftTemplates text={text} insert={value => {
      const field = input.current!;
      field.setRangeText(value, field.selectionStart, field.selectionEnd, "end");
      update(field.value);
      setText(field.value);
      setMessage("");
      setTemplates(false);
      field.focus();
    }} />}
    <div className="draft-note" role="status">{message || blocked || (review
      ? t("请确认当前是工具输入框。若在授权提示或菜单中，请返回。粘贴不会附加回车。")
      : t("仅保留在本次会话中。按 Esc 收起，回车换行。"))}</div>
    <footer>
      <span>{t("{0} 字符", String(Array.from(text).length))}</span>
      {review ? <>
        <button className="ghost" disabled={busy} onClick={() => setReview(false)}>{t("返回编辑")}</button>
        <button className="sc-send-btn" data-testid="draft-paste" disabled={busy || !!blocked}
          onClick={() => void paste()}>{t("粘贴到当前终端")}</button>
      </> : <>
        <button className="ghost" aria-expanded={templates} data-testid="draft-templates"
          onClick={() => setTemplates(!templates)}>{t("模板")}</button>
        <button className="ghost" disabled={!text} data-testid="draft-copy" onClick={() => void copy()}>
          <IconCopy size={14} />{t("复制")}</button>
        <button className="sc-send-btn" data-testid="draft-review" disabled={!text.trim() || !!blocked}
          onClick={() => { if (!composing.current) { setMessage(""); setReview(true); } }}>{t("核对目标")}</button>
      </>}
    </footer>
  </dialog>;
}
