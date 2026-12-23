import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Terminal } from "@xterm/xterm";
import { invoke } from "../adapter/bridge";
import type { BlockInfo, SessionInfo } from "../adapter/wire";
import { t } from "../i18n";
import { isTurnRunning, type ConsoleViewMode } from "./types";

function sameBlock(a: BlockInfo, b: BlockInfo) {
  return a.start === b.start && a.end === b.end && a.command === b.command &&
    a.exit_code === b.exit_code && a.source === b.source && a.exec_id === b.exec_id &&
    a.interactive_screen === b.interactive_screen && a.output === b.output && a.output_ansi === b.output_ansi && a.output_truncated === b.output_truncated;
}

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
  missingMarkers: (sid: string, setting?: boolean) => void,
) {
  const [modes, setModes] = useState<Record<string, ConsoleViewMode>>({});
  const activeConsoleMode = (sid && modes[sid]) || "classic";
  const stream = !splitActive && activeConsoleMode === "stream";
  const terminal = sid ? terms.current.get(sid)?.term : undefined;
  const [page, setPage] = useState<{ sid: string; rows: BlockInfo[] } | null>(null);
  const blocksList = page && page.sid === sid ? page.rows : [];
  const last = blocksList.at(-1);
  const alternate = useAlternateScreen(stream ? terminal : undefined);
  // Linux top 在主屏重画。让出输入和显示，但保留 OSC 133 完成通知。
  const streamAltScreen = alternate || !!(stream && last?.interactive_screen && isTurnRunning(last));
  useLayoutEffect(() => {
    if (!streamAltScreen || !terminal || terminal.element?.closest("[inert]")) return;
    const active = document.activeElement;
    if (active === document.body || active?.matches(".st-modes button")) {
      terminal.focus();
    }
  }, [streamAltScreen, terminal]);
  const streamDrafts = useRef(new Map<string, string>());
  const marked = useRef(new WeakSet<Terminal>());
  const [blocksBusy, setBusy] = useState(false);
  const [blocksErr, setError] = useState<string | null>(null);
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
    if (enter || blocksOpen) setBusy(true);
    try {
      const rows = await invoke("read_blocks", { sid, limit: stream || enter ? 200 : 50 }) ?? [];
      if (request.current !== id || term !== terms.current.get(sid)?.term) return;
      setPage(prev => prev?.sid === sid && prev.rows.length === rows.length &&
        prev.rows.every((row, i) => sameBlock(row, rows[i])) ? prev : { sid, rows });
      setError(null);
      if (enter || stream) {
        // OSC 7 只说明工作目录。缺少命令边界时让用户继续在可见的原生终端输入。
        if (!rows.length && term && !marked.current.has(term)) {
          // 远端提示符可能在前端订阅前已发出，由内核确认是否真正收到过 OSC 133。
          const capability = await invoke("shell_capability", { sid }).catch(() => null);
          if (request.current !== id || term !== terms.current.get(sid)?.term) return;
          if (capability?.integration_present) marked.current.add(term);
          if (!marked.current.has(term)) {
            switchClassic();
            missingMarkers(sid, capability?.host_setting);
            return;
          }
        }
        if (!rows.length && !term) {
          switchClassic();
          missingMarkers(sid);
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
  }, [sid, stream, terms, switchClassic, toast, splitActive, missingMarkers, blocksOpen]);

  // 交互问答、进度刷新只有普通输出，不会重复产生 OSC 133 边界。
  // 只订阅前台运行中的 PTY，合并高频写入，始终最多一个增量读取在途。
  const liveStart = last && isTurnRunning(last) ? last.start : null;
  useLayoutEffect(() => {
    if (!stream || streamAltScreen || !terminal || !sid || !liveStart) return;
    let disposed = false, dirty = false, busy = false;
    let timer: number | undefined;
    const schedule = () => {
      dirty = true;
      if (!disposed && !busy && timer === undefined) timer = window.setTimeout(refresh, 64);
    };
    const refresh = async () => {
      timer = undefined;
      dirty = false;
      busy = true;
      const version = request.current;
      try {
        const rows = await invoke("read_blocks", { sid, limit: 1 });
        const tail = rows.at(-1);
        if (disposed || version !== request.current || !tail || tail.start !== liveStart) return;
        setPage(prev => {
          const old = prev?.rows.at(-1);
          if (!prev || prev.sid !== sid || !old || old.start !== liveStart || !isTurnRunning(old)) return prev;
          if (sameBlock(old, tail)) return prev;
          return { sid, rows: [...prev.rows.slice(0, -1), tail] };
        });
      } catch { /* 保留上次结果，下一次命令边界读取负责错误提示与降级 */ }
      finally {
        busy = false;
        if (dirty) schedule();
      }
    };
    const sub = terminal.onWriteParsed(schedule);
    // C 边界的快照返回前可能已解析了最后一包输出，订阅时补读一次，与新输出合并。
    schedule();
    return () => {
      disposed = true;
      sub.dispose();
      window.clearTimeout(timer);
    };
  }, [stream, streamAltScreen, terminal, sid, liveStart]);

  const toggleConsoleMode = useCallback(() => {
    if (stream) switchClassic();
    else void loadBlocks(true);
  }, [stream, switchClassic, loadBlocks]);
  // 流式视图由 OSC 133 和运行态输出驱动。切回前台或退出备用屏时补读一次。
  const watchBlocks = blocksOpen || (stream && !alternate);
  const blocksActivityRef = useRef<(id: string) => void>(() => {});
  useLayoutEffect(() => {
    blocksActivityRef.current = id => {
      if (sid === id && watchBlocks && terms.current.has(id)) void loadBlocks();
    };
    if (!watchBlocks && alternate) {
      request.current++;
      setBusy(false);
    }
  }, [sid, watchBlocks, alternate, terms, loadBlocks]);
  useEffect(() => {
    if (!sid || !watchBlocks) return;
    const refresh = () => { if (!document.hidden) void loadBlocks(); };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    // 独立命令块面板还需支持没有 OSC 133 的会话。
    const timer = blocksOpen && !stream ? window.setInterval(refresh, 5000) : undefined;
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.clearInterval(timer);
    };
  }, [sid, stream, watchBlocks, blocksOpen, loadBlocks]);

  return { modes, activeConsoleMode, streamAltScreen, streamDrafts, marked, blocksActivityRef,
    blocksList, blocksBusy, blocksErr, loadBlocks, toggleConsoleMode, switchClassic };
}
