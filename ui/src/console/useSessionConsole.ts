import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Terminal } from "@xterm/xterm";
import { invoke } from "../adapter/bridge";
import type { BlockInfo, SessionInfo } from "../adapter/wire";
import { t } from "../i18n";
import type { ConsoleViewMode } from "./types";

type TerminalMap = { current: ReadonlyMap<string, { term: Terminal }> };

// 活动缓冲区是 xterm 的外部状态。切会话时同步读取新实例，避免沿用上一个窗口的备用屏。
function useAlternateScreen(term?: Terminal) {
  const subscribe = useCallback((notify: () => void) => {
    const handle = term?.buffer.onBufferChange(notify);
    return () => handle?.dispose();
  }, [term]);
  const snapshot = useCallback(() => term?.buffer.active.type === "alternate", [term]);
  return useSyncExternalStore(subscribe, snapshot);
}

export function useSessionConsole(
  sid: string | null, sessions: SessionInfo[], terms: TerminalMap,
  blocksOpen: boolean, splitActive: boolean, toast: (kind: "info" | "err", message: string) => void,
) {
  const [modes, setModes] = useState<Record<string, ConsoleViewMode>>({});
  const activeConsoleMode = (sid && modes[sid]) || "classic";
  const stream = !splitActive && activeConsoleMode === "stream";
  const terminal = sid ? terms.current.get(sid)?.term : undefined;
  const streamAltScreen = useAlternateScreen(stream ? terminal : undefined);
  useLayoutEffect(() => {
    if (!streamAltScreen || !terminal || terminal.element?.closest("[inert]")) return;
    const active = document.activeElement;
    if (active === document.body || active?.matches(".st-modes button")) {
      terminal.focus();
    }
  }, [streamAltScreen, terminal]);
  const streamDrafts = useRef(new Map<string, string>());
  const marked = useRef(new WeakSet<Terminal>());
  const [page, setPage] = useState<{ sid: string; rows: BlockInfo[] } | null>(null);
  const [blocksBusy, setBusy] = useState(false);
  const [blocksErr, setError] = useState<string | null>(null);
  const blocksList = page && page.sid === sid ? page.rows : [];
  const request = useRef(0);
  const pendingEnter = useRef(false);

  useEffect(() => {
    const live = new Set(sessions.map(s => s.id));
    for (const id of streamDrafts.current.keys()) if (!live.has(id)) streamDrafts.current.delete(id);
    setModes(prev => Object.keys(prev).some(id => !live.has(id))
      ? Object.fromEntries(Object.entries(prev).filter(([id]) => live.has(id))) : prev);
  }, [sessions]);

  useLayoutEffect(() => {
    setBusy(false);
    setError(null);
    return () => { request.current++; pendingEnter.current = false; };
  }, [sid, splitActive]);

  const switchClassic = useCallback(() => {
    if (!sid) return;
    request.current++;
    pendingEnter.current = false;
    setBusy(false);
    setModes(prev => ({ ...prev, [sid]: "classic" }));
    terms.current.get(sid)?.term.focus();
  }, [sid, terms]);

  // 旧请求迟到（包括 A → B → A）不能覆盖新的回合或重新拉起已经退出的输入框。
  const loadBlocks = useCallback(async (requested = false) => {
    if (!sid || (requested && splitActive)) return;
    if (requested) pendingEnter.current = true;
    const enter = pendingEnter.current;
    const id = ++request.current;
    const term = terms.current.get(sid)?.term;
    setBusy(true);
    try {
      const rows = await invoke("read_blocks", { sid, limit: stream || enter ? 200 : 50 }) ?? [];
      if (request.current !== id || term !== terms.current.get(sid)?.term) return;
      setPage({ sid, rows });
      setError(null);
      if (enter || stream) {
        // OSC 7 只说明工作目录。缺少命令边界时让用户继续在可见的原生终端输入。
        if (!rows.length && (!term || !marked.current.has(term))) {
          switchClassic();
          toast("info", t("未检测到命令标记，已保留经典终端"));
        } else if (enter) {
          setModes(prev => ({ ...prev, [sid]: "stream" }));
        }
      }
    } catch (error) {
      if (request.current !== id) return;
      setError(String((error as { message?: string })?.message ?? error));
      if (enter || stream) {
        switchClassic();
        toast("err", t("读取命令回合失败，已切回经典终端"));
      }
    } finally {
      if (id === request.current) {
        pendingEnter.current = false;
        setBusy(false);
      }
    }
  }, [sid, stream, terms, switchClassic, toast, splitActive]);

  const toggleConsoleMode = useCallback(() => {
    if (stream) switchClassic();
    else void loadBlocks(true);
  }, [stream, switchClassic, loadBlocks]);
  const blocksActivityRef = useRef<(id: string) => void>(() => {});
  useLayoutEffect(() => {
    blocksActivityRef.current = id => {
      if (sid === id && (blocksOpen || stream) && terms.current.has(id)) void loadBlocks();
    };
  }, [sid, blocksOpen, stream, terms, loadBlocks]);
  useEffect(() => {
    if (!sid || (!blocksOpen && !stream)) return;
    void loadBlocks();
    const timer = window.setInterval(() => void loadBlocks(), stream ? 1500 : 5000);
    return () => window.clearInterval(timer);
  }, [sid, stream, blocksOpen, loadBlocks]);

  return { activeConsoleMode, streamAltScreen, streamDrafts, marked, blocksActivityRef,
    blocksList, blocksBusy, blocksErr, loadBlocks, toggleConsoleMode, switchClassic };
}
