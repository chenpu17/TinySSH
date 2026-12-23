// 欢迎页（App.tsx 拆分⑤）：无活跃会话时的引导区——主行动钮、重连上次会话、最近连接，
// 底部一行启动提示。从 App.tsx 原样出仓，本文件只收 props 呈现，零语义变更。
import { useEffect, useRef, useState } from "react";
import { invoke } from "../adapter/bridge";
import type { Host, RecentHost, RemoteSessionRef, RestoreEntry, SessionInfo } from "../adapter/wire";
import { IconPlus, IconTerminal, IconImport, IconLink, IconChevronRight } from "../icons";
import { isMobilePlatform } from "../platform";
import { t } from "../i18n";
import { COPY_KEY_LABEL, FOCUS_KEY_LABEL, PASTE_KEY_LABEL, isMacPlatform } from "../actions";
import { dateLocale, isImeComposing } from "../app-data";
import { useLongPress } from "../touch";
import { SessionSymbol } from "./session-symbol";
import { sessionSummary, type HistoryMap } from "../workspace/session-history";
import { HostSymbol } from "./host-symbol";

// 主机配置可能已经改过，只显示实际接入时的地址。
function SessionAddress({ sid }: { sid: string }) {
  const [address, setAddress] = useState("");
  useEffect(() => {
    let cancelled = false;
    void invoke("session_detail", { sid }).then(({ username, address, port }) => {
      if (cancelled) return;
      const host = address.includes(":") && !address.startsWith("[") ? `[${address}]` : address;
      setAddress(`${username}@${host}${port === 22 ? "" : ":" + port}`);
    }).catch(() => {}); // 会话可能刚刚关闭。
    return () => { cancelled = true; };
  }, [sid]);
  return <bdi className="welcome-address mono" title={address}>{address}</bdi>;
}

interface WelcomeProps {
  desktopLayout: boolean;
  onSelectSession: (id: string) => void;
  sid: string | null;
  sessions: SessionInfo[];
  hosts: Host[];
  /** 上次退出/刷新时仍打开的主机 id（去重有序；主机已删的行整体过滤） */
  lastSessionHosts: string[];
  recents: RecentHost[];
  recentsHidden: string[];
  /** P3：上次受控退出的现场快照（加密 vault KV；恢复走宿主 onRestoreScene） */
  restoreEntries: RestoreEntry[];
  onRestoreScene: (entries: RestoreEntry[]) => unknown;
  /** 工作空间轮：「重连上次会话」升级为全量恢复（主机 + tmux 窗格/布局/attach），
   * 实现在宿主——组件只管把按钮交给它 */
  onReconnectLast: () => unknown;
  /** 上次运行确实用过 tmux 面板（决定 title 是否承诺窗格/布局恢复——没用过不夸口） */
  hasWorkspacePanes: boolean;
  focusMode: boolean;
  hostbarOpen: boolean;
  createSession: (h: Host) => unknown;
  applyFocus: (on: boolean) => void;
  toggleHostbar: (open: boolean) => void;
  setShowAddHost: (v: boolean) => void;
  setShowImport: (v: boolean) => void;
  openQuickConnect: (target: string) => void;
  setEditingHost: (v: null) => void;
  setPrefillEntry: (v: null) => void;
  setRecentMenu: (m: { x: number; y: number; hostId: string }) => void;
  /** 2.0 远端存活持久会话（稳定身份索引，仅在有条目时置顶渲染，零影响默认欢迎页高度） */
  persistentRefs?: RemoteSessionRef[];
  history?: HistoryMap;
  onReattachPersistent?: (ref: RemoteSessionRef) => unknown;
  onDismissPersistent?: (ref: RemoteSessionRef) => unknown;
}

export function Welcome({
  desktopLayout,
  onSelectSession,
  sid, sessions, hosts, lastSessionHosts, recents, recentsHidden,
  restoreEntries, onRestoreScene, onReconnectLast, hasWorkspacePanes,
  focusMode, hostbarOpen, createSession, applyFocus, toggleHostbar,
  setShowAddHost, setShowImport, openQuickConnect, setEditingHost,
  setPrefillEntry, setRecentMenu,
  persistentRefs = [], history = {}, onReattachPersistent, onDismissPersistent,
}: WelcomeProps) {
  // 在途闸：恢复/重连是长连接流程（逐主机最长 20s），此前按钮无 busy 态，连点
  // 被守卫静默吞掉、本地终端双击还会真的开出两个标签。Promise 落定再放行。
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<"local" | "last" | "scene" | "recent" | null>(null);
  const busyRef = useRef(false);
  // 触屏长按最近连接 → 更多操作菜单（桌面右键的移动端等价物）
  const recentLongPress = useLongPress();
  const destination = useRef<HTMLInputElement>(null);
  const quickConnect = () => {
    openQuickConnect(destination.current?.value ?? "");
    setShowAddHost(false);
    setShowImport(false);
  };
  const run = (key: "local" | "last" | "scene" | "recent", fn: () => unknown) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(key);
    void Promise.resolve().then(fn).catch(() => {
      // 失败提示由宿主统一 toast；这里只负责解锁，避免 unhandled rejection
    }).finally(() => {
      busyRef.current = false;
      setBusy(null);
    });
  };
  return (
    <div className="welcome">
      <div className="welcome-box">
        <div className="welcome-brand">
          <div className="welcome-mark"><IconTerminal size={26} /></div>
          <div className="welcome-title">TinySSH</div>
        </div>
        <div className="welcome-actions">
          <div className="welcome-target">
            <IconLink size={16} />
            <input ref={destination} data-testid="welcome-target" className="mono" aria-label={t("快速连接")}
              placeholder="user@host:port" spellCheck={false} autoComplete="off" autoCapitalize="none"
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isImeComposing(e)) {
                  e.preventDefault();
                  quickConnect();
                }
              }} />
            <button onClick={quickConnect}>{t("快速连接")}</button>
          </div>
          <button className="ghost" onClick={() => { setShowAddHost(true); setShowImport(false); setEditingHost(null); setPrefillEntry(null); }}><IconPlus size={15} /> {t("添加主机")}</button>
          {!isMobilePlatform() && <button className="ghost" data-testid="welcome-import-btn" onClick={() => {
            // 复用取舍：导入 UI 本就完整住在主机栏（hostbar.tsx 挂 SshConfigImportPanel，
            // 预览→分级勾选→导入→行内结果一条龙），欢迎页不重刻极简确认对话框——
            // 把既有面板打开并滚到位即是复用；专注模式下主机栏整列 display:none，
            // 先退专注让主机栏现身再展开导入（巡检实锤，与 Ctrl+K 入口同流程）
            if (focusMode) applyFocus(false);
            if (!hostbarOpen) toggleHostbar(true);
            setShowImport(true); setShowAddHost(false);
          }}><IconImport size={13} /> {t("从 ~/.ssh/config 导入")}</button>}
          {hosts.some((h) => h.id === "local") && (
            <button className="ghost" disabled={busy !== null} onClick={() => run("local", () => {
              const lh = hosts.find((h) => h.id === "local");
              if (lh) return createSession(lh);
            })}><IconTerminal size={13} /> {busy === "local" ? t("正在打开…") : t("打开本地终端")}</button>
          )}
        </div>
        <section className="welcome-resume" aria-label={t("继续上次工作")}>
          <div className="wr-title">{t("继续上次工作")}</div>
        {/* 2.0 远端存活持久会话置顶入口（v2.0-stream-console-and-visual §4）：
            仅在存在已记录的远端持久会话且当前无活跃标签时显示，不影响默认空欢迎页高度 */}
        {sessions.length === 0 && persistentRefs.length > 0 && (() => {
          const rows = persistentRefs
            .map((ref) => ({ ref, h: hosts.find((x) => x.id === ref.host_id) }))
            .filter((x) => x.h);
          if (rows.length === 0) return null;
          return (
            <div className="welcome-recents" data-testid="welcome-persistent-list" aria-label={t("最近的持久会话")}>
              {(expanded ? rows : rows.slice(0, 2)).map(({ ref, h }) => {
                const { name, tool } = sessionSummary(ref, h!.name, history);
                return (
                  <div key={`${ref.host_id}:${ref.session_id}`} className="wr-row wr-persistent-row" data-testid="welcome-persistent-row">
                    <button
                      type="button"
                      className="wr-persistent-main"
                      disabled={busy !== null}
                      title={t("一键接回远端持久会话 {0}（{1}）", name, h!.name)}
                      onClick={() => run("last", () => onReattachPersistent ? onReattachPersistent(ref) : createSession(h!))}
                    >
                      <SessionSymbol name={name} tool={tool} />
                      <bdi className="wr-name">{name}</bdi>
                      <span className="wr-addr mono">{h!.name} · {ref.cols}×{ref.rows}</span>
                      <span className="wr-go">{t("一键接回")}</span>
                    </button>
                    {onDismissPersistent && (
                      <button
                        type="button"
                        className="ghost wr-persistent-dismiss"
                        title={t("从列表移除记录（不终止远端任务）")}
                        aria-label={t("移除记录")}
                        onClick={() => onDismissPersistent(ref)}
                      >×</button>
                    )}
                  </div>
                );
              })}
              {rows.length > 2 && <button className="ghost wr-more" data-testid="welcome-more"
                aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                {expanded ? t("收起") : t("另有 {0} 个持久会话", rows.length - 2)}
              </button>}
            </div>
          );
        })()}
        <div className="wr-choices">
        {/* 十五轮：重连上次会话——上次退出/刷新时仍打开的主机（去重有序）。
            工作空间轮升级为全量恢复：连主机 + 重开 tmux 窗格 + 还原布局 + 主视图
            attach（宿主 restoreLastWorkspace）。仍点了才连，不自动拨号。
            主机已删的行整体过滤；上次没用过面板时 title 不承诺窗格/布局 */}
        {sessions.length === 0 && lastSessionHosts.length > 0 && (() => {
          const rowsH = lastSessionHosts.flatMap((hid) => hosts.find((h) => h.id === hid) ?? []);
          if (rowsH.length === 0) return null;
          return (
            <div className="welcome-recents" aria-label={t("上次会话")}>
              <button className="wr-row" data-testid="reconnect-last" disabled={busy !== null}
                title={`${t("重连 {0}", rowsH.map((h) => h.name).join(t("、")))}${hasWorkspacePanes ? `；${t("同时恢复上次的 tmux 窗格、布局与主视图接入（服务器上已不存在的会话会跳过）")}` : ""}`}
                onClick={() => run("last", onReconnectLast)}>
                <span className="wr-name">{busy === "last" ? t("⟳ 正在恢复上次会话…") : t("⟳ 重连上次会话（{0}）", rowsH.length)}</span>
                <span className="wr-addr">{rowsH.map((h) => h.name).join(t("、"))}</span>
                <span className="wr-go">{busy === "last" ? t("恢复中") : t("恢复")}</span>
              </button>
            </div>
          );
        })()}
        {/* P3：恢复上次现场——受控退出时的屏幕快照（加密 vault KV）。点了才连，
            每条走既有建连全流程；主机已删的条目由宿主恢复逻辑如实跳过并 toast */}
        {sessions.length === 0 && restoreEntries.length > 0 && (() => {
          const rows = restoreEntries
            .map((e) => ({ e, h: hosts.find((x) => x.id === e.host_id) }))
            .filter((r) => r.h);
          if (rows.length === 0) return null;
          const names = rows.map((r) => r.h!.name).join(t("、"));
          let when = rows[0].e.saved_at;
          try { when = new Date(rows[0].e.saved_at).toLocaleString(dateLocale()); } catch { /* 原样 */ }
          // #26：快照里带了 tmux 现场才承诺重新接入（旧快照如实不提）
          const hasTmux = rows.some((r) => !!r.e.tmux_session || (r.e.tmux_panes?.length ?? 0) > 0);
          return (
            <div className="welcome-recents" aria-label={t("恢复现场")}>
              <button className="wr-row" data-testid="restore-scene" disabled={busy !== null}
                title={`${t("快照 {0}", when)}；${restoreEntries.length > rows.length ? t("另有 {0} 个主机已删的条目将跳过。", restoreEntries.length - rows.length) : ""}${t("恢复后终端回到快照画面（滚回保留尾部 300 行）")}${hasTmux ? `；${t("快照时接入的 tmux 会话与面板格子会一并恢复")}` : ""}`}
                onClick={() => run("scene", () => onRestoreScene(restoreEntries))}>
                <span className="wr-name">{busy === "scene" ? t("⏮ 正在恢复现场…") : t("⏮ 恢复上次现场（{0}）", rows.length)}</span>
                <span className="wr-addr">{names} · {t("快照 {0}", when)}</span>
                <span className="wr-go">{busy === "scene" ? t("恢复中") : t("恢复")}</span>
              </button>
            </div>
          );
        })()}
        </div>
        </section>
        {/* R20（§259）：已有主机但无会话 → 最近连接（后端派生、排除 local、上限 5）。
            仅在欢迎页呈现（§261：避免每次连接使侧栏重排）；点击即建连。
            rev-r20 L5：行全部失效（主机刚删的毫秒窗）时不渲染空标题块 */}
        {sessions.length === 0 && recents.length > 0 && (() => {
          // 本轮：隐藏偏好先滤再截 5（隐藏行不占坑）；右键出操作菜单
          const rows = recents
            .filter((r) => !recentsHidden.includes(r.host_id))
            .slice(0, 5)
            .map((r) => {
            const rh = hosts.find((x) => x.id === r.host_id);
            if (!rh) return null;
            return (
              <button key={r.host_id} className="wr-row" disabled={busy !== null}
                title={t("连接 {0}（{1}）；右键更多操作", r.host_name, `${rh.username}@${rh.address}`)}
                onClick={() => { if (recentLongPress.consumeClick()) return; run("recent", () => createSession(rh)); }}
                onPointerDown={(e) => recentLongPress.down(e, () => setRecentMenu({ x: e.clientX, y: e.clientY, hostId: r.host_id }))}
                onPointerMove={(e) => recentLongPress.move(e)}
                onPointerUp={(e) => recentLongPress.up(e)}
                onPointerCancel={(e) => recentLongPress.up(e)}
                onContextMenu={(e) => { e.preventDefault(); setRecentMenu({ x: e.clientX, y: e.clientY, hostId: r.host_id }); }}>
                <span className="wr-name">{r.host_name}</span>
                <span className="wr-addr mono">{rh.username}@{rh.address}</span>
                <span className="wr-go">{t("连接")}</span>
              </button>
            );
          }).filter(Boolean);
          if (rows.length === 0) return null;
          return (
            <div className="welcome-recents" aria-label={t("最近连接")}>
              <div className="wr-title">{t("最近连接")}</div>
              {rows}
            </div>
          );
        })()}
        <div className="dim welcome-note">{sessions.length ? t("已打开的会话（{0}）", sessions.length) : t("暂无会话")}</div>
        {sessions.length > 0 && (
          <div className="welcome-open">
            {sessions.slice(0, 3).map((s) => (
              <button className="ghost" key={s.id} title={s.host_name} onClick={() => onSelectSession(s.id)}>
                {desktopLayout && <HostSymbol id={s.host_id} local={s.kind === "local"} />}
                {!desktopLayout && <span className={"tab-dot " + (s.state === "Connected" ? "ok" : "warn")} />}
                <span className="mono">{s.host_name}</span>
                {desktopLayout && s.kind === "ssh" && <SessionAddress sid={s.id} />}
                {desktopLayout && <span className={"tab-dot " + (s.state === "Connected" ? "ok" : "warn")} />}
                <IconChevronRight size={13} />
              </button>
            ))}
          </div>
        )}
        {/* 启动提示（KI-138）：原为五行教程（标签芯片 + 长句），用户反馈「太占空间，
            没必要整得这么复杂」。压成一行键帽提示，只留三件界面上看不出来的事——
            专注模式键、复制粘贴键、拖文件上传；怎么连主机由上方按钮自己说明，
            标签/分屏看界面即懂，完整键位表在设置 → 快捷键。
            复制粘贴键帽与右键菜单同源（actions.ts 的 COPY/PASTE_KEY_LABEL）：mac ⌘C/⌘V；
            Windows/Linux 是 Ctrl+Shift+C / Ctrl+V——Ctrl+C 有选区时也复制，但无选区是
            SIGINT，键帽不提示，细节放悬停 title。触屏平台没有这些键，整行由 CSS 收起 */}
        <div className="welcome-hints">
          <span><kbd>{FOCUS_KEY_LABEL}</kbd>{t("专注模式")}</span>
          <span title={isMacPlatform() ? t("⌘C 有选中内容时才复制") : t("有选中内容时 Ctrl+C 也可复制，无选中时是中断")}>
            <kbd>{COPY_KEY_LABEL}</kbd><kbd>{PASTE_KEY_LABEL}</kbd>{t("复制粘贴")}
          </span>
          <span>{t("拖入文件即上传")}</span>
        </div>
      </div>
    </div>
  );
}
