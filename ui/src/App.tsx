import {AgentDesk, type DeskState, type Task} from "./console/AgentDesk";
import type {ResultItem} from "./console/agent-results";
import { AgentPreview, type PreviewTarget } from "./console/AgentPreview";
import { loopback, resolveFile } from "./console/preview-links";
import { pendingScenes, RestorePrompt, type RestoreChoice } from "./components/restore-prompt";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import {
  invoke, discardInput, MkChannel, inTauri, listen, demoAgeOutput, APP_READY_EVENT,
} from "./adapter/bridge";
import { errMsg, isViewConflict, parseWireError } from "./adapter/errors";
import { MetricsBar } from "./metrics";
import { resolveAction, isMacPlatform, isWindowsPlatform, FOCUS_KEY_LABEL } from "./actions";
import type { AppAction } from "./actions";
import {
  KEYMAP_ACTIONS, KEYMAP_SETTING,
  bindingOf, parseKeymap, parseKeymapReport, conflictOf, formatBinding, terminalReserved, exemptFromTerminal, defaultKeymap,
  type Binding, type KeyActionId,
} from "./keymap";
import { CommandPalette, type PaletteItem } from "./palette";
import {
  registerZoomHotkeys, onZoomChange, currentZoom,
  zoomIn, zoomOut, zoomReset,
} from "./zoom";
import { applyCheckpoint, createOutputFeed, createOutputThrottle, isReplaying, resizeTerm, setCursorDefault, type OutputThrottle } from "./terminal/checkpoint";
import { createTabActivity, REMOTE_POLL_MS, TICK_MS } from "./terminal/activity";
import type { OutputFeed } from "./terminal/checkpoint";
import { terminalFocusTarget } from "./terminal/focus-report";
import { stripMotionOnlyMouseReports } from "./terminal/mouse-guard";
import { isSessionKeySequence, resetExtendedKeys, setExtendedKeys } from "./terminal/extended-keys";
import { installMouseModeGuard, resetMouseReporting } from "./terminal/mouse-mode-guard";
import { repaintAll } from "./terminal/repaint";
import { installAdaptiveSmoothScroll } from "./terminal/scroll";
import { installWheelBatch, displayIntervalMs } from "./terminal/wheel-batch";
import { loadUiFontScale, storeUiFontScale, type UiFontScale } from "./ui-scale";
import { readActiveSid, persistActiveSid } from "./active-sid";
import { loadUiDensity, storeUiDensity, type UiDensity } from "./ui-density";
import { installMacPixelScroll, isScrollbackFull, scrollBelow, syncTrimmedScrollback } from "./terminal/scrollback";
import { isMobilePlatform, markHardwareKeyboard, useHardwareKeyboard } from "./platform";
import { pageEdgeBg } from "./edge-bg";
import { useLongPress, swallowClickOnce } from "./touch";
import { cellAtPoint, wordAt, applyRangeSelection, forgetLinkHoverCell, type CellPos } from "./terminal/touch-select";
import { patchXtermImeGate } from "./terminal/xterm-ime-gate";
import { getXtermCellSize } from "./terminal/xterm-internals";
import {
  MAIN_KEY, defaultLayout, layoutRects, syncLayout, moveTile, resizeAt, equalizeAt, nodeAt, minExtent, dropZone,
  type PaneNode, type PaneTile, type PaneDivider, type DropZone,
} from "./terminal/pane-grid.mjs";
import {
  sameShape, sameJson, hostKeyGateTimedOut, SETTING_TMUX_PREFS, type TmuxPrefs,
  sameTabs, layoutLeafKeys, sessionStateRank, entryFocusSid, idleText,
  type PaneTermEntry, PANE_ZOOM_OFF_SVG, PANE_ZOOM_ON_SVG, PANE_SWAP_SVG, PANE_MAX,
  sanitizeLayoutTree, WEBGL_BUDGET, attachWebgl, detachWebgl, TERM_MIN_CONTRAST,
  PANE_MIN_W, PANE_MIN_H, warnDeadPane, armTmuxPrefix, takeTmuxPrefixKey,
  TMUX_FOLLOW_RENAME, TMUX_FOLLOW_CHORD, TMUX_FOLLOW_UNCONFIRMED,
  scheduleTmuxProbeFollow, setTmuxProbeFollowHook, lastTmuxNotice,
  type SearchPrefs, SEARCH_PREFS_DEFAULT, type TouchBarState,
} from "./terminal/pane-helpers";
import { useForwardPresets } from "./hooks/use-forward-presets";
import { useForwards } from "./hooks/use-forwards";
import { useTmuxPrefs } from "./hooks/use-tmux-prefs";
import { ForwardsPanel } from "./components/forwards-panel";
import { Titlebar, ActivityRail, StatusBar, useDesktopLayout } from "./components/app-chrome";
import {
  RestoreMask, HostKeyDialog, AuthPromptDialog, PasteConfirmDialog, Osc52Dialog, DropUploadDialog,
  type PasteConfirmState, type Osc52AskItem, type PendingDropState,
} from "./components/term-dialogs";
import { ToastStack, BroadcastPopover, type ToastItem } from "./components/app-overlays";
import { ObserveBanner } from "./components/observe-banner";
import { DisconnectedOverlay, DragUploadOverlay, TermSearchBar } from "./components/term-overlays";
import type {
  Host, HostDraft, HostMeta, RecentHost, SshConfigPreview, SshImportOutcome, SessionInfo, AuthDraft,
  PendingHostKey, PendingAuthPrompt,
  IdentityMeta, TransferHandle, DirEntryS, ForwardSpec, ForwardInfo,
  AttemptPhase, AttemptInfo, ErrorPayload, ConnectionEvent, CancelOutcome, SessionStateEvent,
  BeginConnectionOpts,
  TransferTask, CollisionDecision, SessionDetail, PasteHit, BlockInfo, TriggerRule, RemoteSessionRef,
  RestoreEntry, LocalShell, UpdateCheck, UpdaterInfo,
  PaneLayoutNode, WorkspaceTabs,
  TmuxStatus,
  TmuxAttachOutcome,
  TmuxWallCell,
  TmuxWallFit,
  TmuxWallFitResult,
  TmuxWallRestoreItem,
  TmuxWallTarget,} from "./adapter/wire";
import { MonitorView, type MonitorCardHost } from "./components/monitor-view";
import { StreamConsole } from "./console/StreamConsole";
import { ConnectionTimeline } from "./console/ConnectionTimeline";
import { PersistentInstallCard } from "./console/PersistentInstallCard";
import { useProjects } from "./hooks/use-projects";
import { useDraftPad } from "./console/DraftPad";
import { useClipboardImage } from "./console/ClipboardImage";
import { isTurnRunning } from "./console/types";
import { useSessionConsole } from "./console/useSessionConsole";
import { useTabOverflow } from "./workspace/useTabOverflow";
import { distinctLabels, endpointText, hostHints } from "./workspace/identity";
import { environmentTag } from "./workspace/environment";
import { useNotificationTarget } from "./workspace/notification-target";
import { useSessionEndpoints } from "./workspace/useSessionEndpoints";
import { hostTabs, hostMember, readVisits, recentSession, recordVisit, sessionNumbers } from "./workspace/host-tabs";
import { isMonitorPaused, setMonitorPaused as setStoreMonitorPaused, setMonEnabled, syncMonitorTargets } from "./monitor-store";
import {
  IconSliders, IconPlus, IconX, IconChevronUp, IconChevronDown,
  IconDownload, IconFolder, IconMaximize, IconMinimize,
  IconServer, IconBlocks, IconGauge, IconEye,
  IconCommand, IconLink, IconRoute, IconPalette,
} from "./icons";

// macOS 标题栏融合（T33/R12）：Overlay 红绿灯悬浮在 38px 标题区上，.titlebar 留安全区。
// 只在原生模式加类——浏览器 demo 没有标题栏，留白反而是错的（走查可手动加类模拟）。
// native-mac 只标 macOS：84px 红绿灯安全区是 mac 专属（titleBarStyle Overlay 为
// mac-only 字段）。native-win 标 Windows：tauri.windows.conf.json decorations:false 后
// 应用标题行即唯一标题栏，右端 ─ □ ✕ 自绘窗口控件（双标题栏重设计）。
if (inTauri) {
  document.documentElement.classList.add("native-chrome");
  if (isMacPlatform()) document.documentElement.classList.add("native-mac");
  if (isWindowsPlatform()) document.documentElement.classList.add("native-win");
}

// 终端 URL 裸单击的提示节流（5s 一次）：链接已下划线可辨，但远端可伪造输出诱导
// 点击，故未按修饰键只提示不打开；节流避免连点时刷屏。
let linkHintAt = 0;
import { getVersion } from "@tauri-apps/api/app";
import * as clipboard from "@tauri-apps/plugin-clipboard-manager";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { Terminal } from "@xterm/xterm";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { LigaturesAddon } from "@xterm/addon-ligatures";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { ImageAddon } from "@xterm/addon-image";
import { directPreview, matchPaths, oscFile, pathLinkProvider, type PathHit } from "./term-links";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import "@xterm/xterm/css/xterm.css";
// 拆分①抽出的共享层：数据/工具/hooks（app-data）与自包含组件（components/*）
import {
  altMetaSequence, APPEARANCES, APP_VERSION, buildBugReportUrl,
  byName, hostMatches, needsHostPassword, phaseText,
  ChromePalette, ctrlCharOf, dateLocale, exitText,
  FONT_DEFAULT, FONT_MAX, FONT_MIN, friendlyError, inputBlockedState,
  PALETTES, PALETTE_DEFAULT, pathBasename,
  runBench, searchOptions, startupModeOf, type StartupMode, SETTING_AUTO_LOCAL, SETTING_FONT, SETTING_FONT_LEGACY, SETTING_LOCAL_SHELL, SETTING_PALETTE,
  SETTING_TERM_CURSOR_BLINK, SETTING_TERM_CURSOR_STYLE, SETTING_TERM_FONT_FAMILY,
  SETTING_TERM_LETTER_SPACING, SETTING_TERM_LIGATURES, SETTING_TERM_LINE_HEIGHT,
  SETTING_TERM_SCROLLBACK, SETTING_TERM_WHEEL_RATE,
  stateLabel, reconfirmNote, stampLocal, isImeComposing,
  SPLIT_DEGRADE_BELOW, SPLIT_DEGRADE_BELOW_H, SPLIT_FRAC_MAX, SPLIT_FRAC_MIN,
  SPLIT_RECOVER_AT, SPLIT_RECOVER_AT_H, tauriListen, THEMES, ThemePreset,
  TransferCard, themeById, TZ_NOTE, useDialogFocus,
  TERM_FONT_DEFAULT, TERM_FONTS, termFontCss, TERM_LETTER_SPACING_DEFAULT, TERM_LINE_HEIGHT_DEFAULT,
  parseTermLineHeight, TERM_SCROLLBACK_DEFAULT,
  TERM_WHEEL_RATE_DEFAULT, parseTermScrollback, parseTermWheelRate,
  type Appearance, type SettingsCat, type SplitDir, type SplitGroup, type SplitPanes, type TermCursorStyle, type TermWheelRate,
} from "./app-data";
import { joinPath, parentPath, trimPathEnd } from "./path-utils";
import {
  buildWorkspaceTabs, legacySessionsOf, legacyTabs, sanitizeWorkspaceTabs,
  type ArchiveInput, type ArchivePanelInput, type ArchiveTabInput,
} from "./workspace/archive";
import {
  planPanelCount, planSceneRestore, planWorkspaceRestore, restoreDestination, restoredPanel,
  type RestorePanelSpec, type RestorePlan,
} from "./workspace/restore";
import { planLiveRehydrate } from "./workspace/rehydrate";
import { createViewState, mapLayoutKeys, type ViewState } from "./workspace/view-state";
import { adoptTabEntity, adoptViewId, createTabState, deriveTabEntries, displayTabEntries, flattenTabOrder, forgetTabEntity, forgetViewId, newTabId, newViewId, reconcileTabEntities, seedTabOrder, setTabCollapsed, syncTabEntities, tabEntityOfSid, tabShortLabel, type TabEntry, type TabState } from "./workspace/tab-state";
import { localeNow, resolveInitialLocale, setLocale, SETTING_LOCALE, t, type Locale } from "./i18n";
import { WinControls } from "./components/window-controls";
import { QuickConnectForm } from "./components/quick-connect";
import { AddHostForm, addHostCredDirty } from "./components/add-host";
import { SshConfigImportPanel } from "./components/ssh-import";
import { SettingsPanel } from "./components/settings-panel";
import { ConfirmDialogs, type ConfirmState } from "./components/confirm-dialogs";
import { BlocksPanel } from "./components/blocks-panel";
import { Welcome } from "./components/welcome";
import { SessionMenu, type SessionMenuTarget } from "./components/session-menu";
import { CtxMenus } from "./components/ctx-menus";
import { ConnDetail } from "./components/conn-detail";
import { Hostbar } from "./components/hostbar";
import { useForegroundAgents, launchWithAlerts, type AlertTool } from "./workspace/foreground-agents";
import { noticeText, resumeOrder, sessionSummary, useSessionHistory } from "./workspace/session-history";
import { AgentActivity, agentPhase, phaseText as agentPhaseText } from "./components/agent-activity";
import { SessionSymbol } from "./components/session-symbol";
import { HostStart } from "./components/host-start";
import { HostTerminals } from "./components/host-terminals";
import { HostPersistent } from "./components/host-persistent";
import { resumeStatus } from "./console/resume";
import { SessionOfferBar } from "./components/session-offer";
import { useSessionRetention, type SessionOffer } from "./workspace/useSessionRetention";
import { useRemotePersistentSync } from "./workspace/useRemotePersistentSync";
import { localForRemote, mergePersistentRefs, remoteKey } from "./workspace/persistent";
import { HostSymbol } from "./components/host-symbol";
import { ToolHint } from "./components/tool-hint";
import { SessionPicker } from "./components/session-picker";
import { SessionToolbar } from "./components/session-toolbar";
import { MobileKeyBar } from "./components/mobile-keys";
import { AssistBall, ASSIST_BALL_SIZES, type AssistBallSize } from "./components/assist-ball";
import { TouchBar, type TouchBarItem } from "./components/touch-bar";
import { TmuxQuick } from "./components/tmux-quick";
import { normalizeTmuxSessionName } from "./tmux-session-name";
import { TmuxWall } from "./components/tmux-wall";
import { useRemoteEditor } from "./components/remote-editor";
import { FilesPanel, SftpFileMenu, TransferQueueDrawer } from "./components/sftp-panel";

export default function App() {

  // 外接键盘（移动端）：原生把探测结果挂 <html data-hwkb>，这里响应式读入——
  // 有硬件键盘时辅助键条不渲染、连上/切标签也不再跳过终端聚焦（软键盘场景反之）。
  const hwkb = useHardwareKeyboard();

  const termRef = useRef<HTMLDivElement>(null);
  const xtermRef = useRef<Terminal | null>(null);
  const sidRef = useRef<string | null>(null);          // onData 闭包用 ref，避免 stale state
  const subscribedRef = useRef<Set<string>>(new Set()); // 每会话只订阅一次，防重复输出
  // 每会话一个独立 xterm 实例：切换会话 = 显示/隐藏，滚动历史与 vim 全屏状态原地保留
  // （P0 终端品质轮：webgl/liga 记住当前渲染器句柄——连字开关要在两者间热切换）
  const termsRef = useRef<Map<string, {
    term: Terminal; el: HTMLDivElement; search: SearchAddon; tag: HTMLDivElement;
    tagLabel: HTMLSpanElement; zoomBtn: HTMLButtonElement; detachBtn: HTMLButtonElement;
    splitMaxBtn: HTMLButtonElement; splitSwapBtn: HTMLButtonElement; splitExitBtn: HTMLButtonElement;
    scrim: HTMLDivElement; scrimState: HTMLElement; scrimHint: HTMLElement;
    scrimReconnect: HTMLButtonElement; scrimStop: HTMLButtonElement; scrimExit: HTMLButtonElement;
    feed: OutputFeed | null; webgl: WebglAddon | null; liga: LigaturesAddon | null;
  }>>(new Map());
  // tmux 面板（一标签多 tmux 会话）：格子 xterm 实例表，键 = `${sid}:${paneId}`。
  // 与 termsRef 同纪律：命令式 DOM 挂进 #term，React 不渲染这些层；随会话快照对账
  // 增删（bornAt 与 sessionsSnapAtRef 同为 performance.now()：快照起点晚于格子出生，
  // 缺席才算真缺席——乐观开格后才返回的在途旧快照不误杀，乱序到达同样成立）
  const paneTermsRef = useRef<Map<string, PaneTermEntry>>(new Map());
  // 「回滚已满」每会话只提示一次（P2）：调大/改小回滚行数时清空，允许重新提示。
  const scrollbackWarnRef = useRef<Set<string>>(new Set());
  // Android 保活（KI-059）：通知权限每进程只在用户主动建连成功、终端已显示后申请
  // 一次（KI-131：Android 上 request_permission 会阻塞一个 tokio worker，放在握手前
  // 会把连接窗一起冻住；Android 13+ 后台发起的权限请求也可能根本不弹）。
  const keepalivePermAskedRef = useRef(false);
  // 分屏窗格遮罩的「重连」动作经 ref 取最新实现（makeTerm 早于 reconnectSession 声明）。
  const paneReconnectRef = useRef<(s: SessionInfo, action: "stop" | "retry") => void>(() => {});
  // 后台掉线 toast 的动作：切到该会话（attachSession 晚于 applyStateEvent 声明）。
  const attachSessionRef = useRef<(id: string) => Promise<void>>(async () => {});
  // 全终端重画出口（字形图集自愈）：实现挂在字形自愈 effect 里；原生全屏
  // 进出（Tauri setFullscreen/绿灯/Esc）不走 DOM fullscreenchange，由窗口
  // resize 探针在检测到全屏态翻转时调用这里。
  const repaintAllRef = useRef<() => void>(() => {});
  // 每个标签最后一次落焦的视图（主视图或窗格视图的 viewId）：切走再切回时恢复用户
  // 当时选中的 tmux 格子，而不是永远落回主视图（用户反馈：上次选定的子窗口会丢失）。
  // focusin 事件维护，切标签的 focusSession 消费。与窗格布局、最大化、分屏组落焦
  // 同放一处：workspace/view-state.ts（布局/最大化/落焦一律按 viewId 记，改名不动它们）。
  const viewStateRef = useRef<ViewState>(createViewState());
  // 标签结构（分屏组、自定名、手拖顺序、派生条目）：workspace/tab-state.ts 的 TabState。
  // React state 仍是渲染真源，这里是同一份数据的 ref 镜像。
  const tabStateRef = useRef<TabState>(createTabState());
  // ---- 视图身份小工具（布局叶子/最大化/落焦都用 viewId）----
  /** 主视图的 viewId：会话 Ready 时确定（adoptViewId，经 set_view_id 落核心）。 */
  const mainViewIdOf = (s: string): string | null => tabStateRef.current.viewIds[s] ?? null;
  /** 主视图 id 的兜底：正常路径一定已有；没有时就地定一个（只在核心漏收 id 的
   *  异常路径上发生，下次建连会重新同步，不影响存档里的面板对齐）。 */
  const ensureMainViewId = (s: string): string => mainViewIdOf(s) ?? adoptViewId(tabStateRef.current, s);
  /** 窗格视图的 viewId：按 `${sid}:${tmux 会话名}` 认领——名字是核心给的重连/重建
   *  再挂载锚点，改名时随名搬运，所以改名不用动布局树（KI-163）。 */
  const adoptPaneViewId = (s: string, name: string): string => {
    const st = viewStateRef.current;
    const k = `${s}:${name}`;
    let id = st.paneViewIds.get(k);
    if (!id) { id = newViewId(); st.paneViewIds.set(k, id); }
    return id;
  };
  /** 关格/会话关闭：只忘掉仍指向这个视图的名映射（改名后旧名可能已归别的视图）。 */
  const forgetPaneViewId = (s: string, name: string, viewId: string): void => {
    const st = viewStateRef.current;
    if (st.paneViewIds.get(`${s}:${name}`) === viewId) st.paneViewIds.delete(`${s}:${name}`);
  };
  const paneByViewId = (s: string, viewId: string): PaneTermEntry | null => {
    for (const e of paneTermsRef.current.values()) if (e.sid === s && e.viewId === viewId) return e;
    return null;
  };
  /** 该会话当前落焦的视图 id（缺省 = 主视图）。 */
  const focusViewOf = (s: string): string | null => viewStateRef.current.focus.get(s) ?? mainViewIdOf(s);
  // 每份会话列表的快照起点（performance.now()），按数组身份记账。守卫（applyPanes）
  // 必须跟**手上这份数据**走而不是全局时刻：并行在飞的新一轮请求会在应答前就把全局
  // 时刻推新，而 React 的 effect 还可能拿着旧数组在跑——恢复现场开格后 10ms 内被旧
  // 快照误摘、视图身份与布局一起丢（spec 115）。任何派生数组都经 carrySessionsSnapAt
  // 把起点带到新身份上。
  const sessionsSnapAtRef = useRef<WeakMap<SessionInfo[], number>>(new WeakMap());
  const carrySessionsSnapAt = (prev: SessionInfo[], next: SessionInfo[]): SessionInfo[] => {
    const t = sessionsSnapAtRef.current.get(prev);
    if (t !== undefined) sessionsSnapAtRef.current.set(next, t);
    return next;
  };
  // ---- tmux 联动（恢复现场轮）----
  // 恢复动作经 ref 供 applyStateEvent 调用（该回调定义在组件顶部、函数体晚于
  // 恢复函数声明执行——deps 不引用即无 TDZ；同 dispatchRef 惯例）。
  // name 省略 = 恢复**这个视图**绑定着的会话（自动恢复）；auto = 断线重连后的静默
  // 恢复（失败不打扰）。
  const restoreTmuxRef = useRef<((s: SessionInfo, name?: string, auto?: boolean) => Promise<TmuxAttachOutcome | null | undefined>) | null>(null);
  const tmuxRestoringRef = useRef<Set<string>>(new Set()); // 在飞恢复去重（事件+轮询双路防重）
  const [legacyTmux, setLegacyTmux] = useState(() => {
    try { return localStorage.getItem("ui.legacyTmux") === "1"; } catch { return false; }
  });
  const legacyEnabled = (s: SessionInfo) => !s.persistent && (legacyTmux || !!s.tmux_attached || !!s.tmux_bound || !!s.panes?.length);
  const tmuxProbedRef = useRef<Set<string>>(new Set());    // 每会话只静默探测一次
  const tmuxPrefsRef = useRef<TmuxPrefs>({ auto: new Set(), declined: {} });
  const [sid, setSid] = useState<string | null>(null);
  const [locale, setLocaleState] = useState<Locale>(localeNow);
  useLayoutEffect(() => {
    document.documentElement.lang = locale === "en" ? "en" : "zh-CN";
  }, [locale]);
  const [rawSessions, setSessions] = useState<SessionInfo[]>([]);
  const [rawHosts, setHosts] = useState<Host[]>([]);
  // Only the built-in host has a translated display name. Preserve user aliases and snapshot timing.
  const localName = t("本机");
  const sessions = useMemo(() => carrySessionsSnapAt(rawSessions, rawSessions.map(s =>
    s.host_id === "local" ? { ...s, host_name: localName } : s)), [rawSessions, localName]);
  const hosts = useMemo(() => rawHosts.map(h =>
    h.id === "local" ? { ...h, name: localName } : h), [rawHosts, localName]);
  const current = sessions.find((x) => x.id === sid);
  const { history: sessionHistory, rename: renameHistory, renameRemote, activeAgents: commandAgents, notices, completed, armProjectHooks, signalAgent, toggleHooks, hookNotice, beginCommand, endCommand, forget: forgetHistory } = useSessionHistory(current);
  const {activeAgents, remoteAgents, prompts, refreshAgents} = useForegroundAgents(sessions, commandAgents);
  const sessionOnline = !current || current.state === "Connected" || current.state === "Reconfirming";
  const sessionsRef = useRef<SessionInfo[]>([]);
  // 多台主机同时离线时，各会话独立推进重试次数。
  const [retries, setRetries] = useState(new Map<string, { sid: string; attempt: number; max: number }>());
  const [manualRetries, setManualRetries] = useState<ReadonlySet<string>>(new Set());
  const reconnectInFlightRef = useRef(new Set<string>());
  const retriesRef = useRef(retries);
  useEffect(() => {
    sessionsRef.current = sessions;
    retriesRef.current = retries;
    applyPanesRef.current();
  }, [sessions, retries, manualRetries]);
  // 事件应用：会话状态即时更新（免 3s 轮询盲窗）+ 重连计数推进；
  // 终态（Reconfirming/Disconnected/Connected/Closed）清除本会话在途计数
  const remoteEnded = useRef<(s: SessionInfo) => void>(()=>{});
  const applyStateEvent = useCallback((ev: SessionStateEvent) => {
    if (ev.state !== "Connected") discardInput(ev.session_id);
    if (ev.state !== "Connected" && ev.state !== "Degraded") {
      endCommand(ev.session_id);
      const term = termsRef.current.get(ev.session_id)?.term;
      if (term?.options.vtExtensions?.kittyKeyboard) setExtendedKeys(term, false);
    }
    const prev = sessionsRef.current.find((x) => x.id === ev.session_id);
    setSessions((cur) => carrySessionsSnapAt(cur, applyTabOrder(cur.map((s) => (s.id === ev.session_id ? { ...s, state: ev.state } : s)))));
    setRetries((cur) => {
      if (ev.state === "Reconnecting") {
        return new Map(cur).set(ev.session_id, {
          sid: ev.session_id, attempt: ev.attempt ?? 0, max: ev.max_attempts ?? 3,
        });
      }
      if (!cur.has(ev.session_id)) return cur;
      const next = new Map(cur);
      next.delete(ev.session_id);
      return next;
    });
    // #58/KI-098：断连杀掉的 tmux/Claude Code 不走 DECRST 退出路径（OSC 133 兜底
    // 又依赖远端 shell 集成），恢复连接后 1000/1006 上报协议仍挂着——触摸板点击/
    // 滚动被编码成 SGR 报文回显成乱码。会话死亡与重连成功两个时机本地清协议
    //（只改 xterm 状态，不写 PTY 字节）；重连后 tmux 重新 attach 会自行重发开启。
    // 不碰「没死过」的会话（Degraded 同连接恢复），避免误关存活 TUI 的鼠标。
    const diedBefore = !!prev && (prev.state === "Disconnected" || prev.state === "Reconnecting");
    // 常驻会话热续流只补发断线后的差量，存活的 TUI 不会重发鼠标协议。
    // 快照也可能在 Connected 前已恢复。由退出序列、提示符或完整快照负责复位。
    if (!prev?.persistent && (ev.state === "Disconnected"
      || ((ev.state === "Reconfirming" || ev.state === "Connected") && diedBefore))) {
      const deadTerm = termsRef.current.get(ev.session_id)?.term;
      if (deadTerm) resetMouseReporting(deadTerm);
    }
    // tmux 联动：勾了「下次断线自动恢复现场」的主机，断线→重连成功即静默恢复
    //（真实域泵自动重连走这里——tauri 事件即时到达，prev 判定可靠；手动重连的
    // 确定性路径在 reconnectSession 内，demo 域 300ms 轮询的 prev 竞态由彼兜住）。
    // 延迟 1.2s 让重注入/启动命令先落定，capture-pane 才抓得到干净的目标窗格。
    if (ev.state === "Reconfirming" && prev && (prev.state === "Disconnected" || prev.state === "Reconnecting")
      && prev.kind === "ssh" && legacyEnabled(prev) && tmuxPrefsRef.current.auto.has(prev.host_id)
      && !tmuxRestoringRef.current.has(ev.session_id)) {
      window.setTimeout(() => {
        const s = sessionsRef.current.find((x) => x.id === ev.session_id);
        if (s) void restoreTmuxRef.current?.(s, undefined, true);
      }, 1200);
    }
    if (prev?.persistent && ev.state === "Disconnected" && ev.detail === "远端会话已结束") {
      remoteEnded.current(prev);
      return;
    }
    // #46：后台标签掉线不能只有角落里的小圆点——用户盯着当前终端时，不会发现
    // 另一个会话已经死了（反馈里到画面错乱才意识到连接故障）。当前视口内的会话
    // 由 .dead-overlay 就地提示（不重复弹）；这里只报「看不见的那个」。只报最终
    // Disconnected（自动重连期间不打扰），Closed 是用户主动关闭、不报。
    if (ev.state === "Disconnected" && prev && prev.state !== "Disconnected"
      && ev.session_id !== sidRef.current) {
      pushToast("err", t("会话已断开：{0}", prev.host_name), {
        label: t("切换"),
        title: t("切换到该会话（就地查看断线提示与重连）"),
        run: () => { void attachSessionRef.current(ev.session_id).catch(() => {}); },
      });
    }
  }, [endCommand]);
  // 真实环境：session-state 事件（连接事件同款 transformCallback 通道）；
  // 广播滞后时收到 session-state-resync，立即整表对账消除轮询盲窗。
  useEffect(() => {
    if (!inTauri) return;
    const unState = tauriListen(listen<SessionStateEvent>("session-state", (e) => applyStateEvent(e.payload)));
    const unResync = tauriListen(listen<number>("session-state-resync", () => { void refreshListsRef.current(); }));
    return () => { unState(); unResync(); };
  }, [applyStateEvent]);
  // demo 环境：300ms 轮询 session_state_feed（无事件通道的兜底，C1 同款双路镜像）
  useEffect(() => {
    if (inTauri) return;
    const t = setInterval(async () => {
      try {
        const evs = await invoke("session_state_feed") as SessionStateEvent[];
        for (const ev of evs) applyStateEvent(ev);
      } catch { /* 下轮再试 */ }
    }, 300);
    return () => clearInterval(t);
  }, [inTauri, applyStateEvent]);
  // 标签结构存档的武装开关（写者定义在后文「标签结构存档」块，这里只放声明在前的
  // ref 间接层）：建分屏/解散/改组/改名/拖拽排序是用户对结构的明确意图，一经发生
  // 本运行即跟踪落盘。恢复事务照计划重建结构期间不武装（完整成功才武装）。
  const wsArmRef = useRef<() => void>(() => {});
  // 分屏（T19；本轮起每标签独立分组）：一个 SplitGroup = 一次两格分屏，组内保存
  // 方向/占比/组名/最大化态；一个 session 至多属于一个组。A|B、C|D 可共存，切标签
  // 只切「当前显示哪一组」，不替换任何窗格。state 与 ref 镜像并行（ref 供 fitTerminal/
  // 指针回调读最新值，放在 workspace/tab-state.ts 的 TabState）；所有写操作只经
  // commitSplitGroups。
  const [splitGroups, setSplitGroups] = useState<SplitGroup[]>([]);
  // 组标签点击时恢复「上次焦点格」——focusSession 是唯一写点；组解散/剪除时随 gid 回收
  const commitSplitGroups = useCallback((next: SplitGroup[]) => {
    // 标签身份跟着「这张标签」走：并入/解散时迁移实体（规则见 reconcileTabEntities）
    reconcileTabEntities(tabStateRef.current, tabStateRef.current.groups, next);
    tabStateRef.current.groups = next;
    setSplitGroups(next);
  }, []);
  const groupOf = useCallback((sessionSid: string | null | undefined): SplitGroup | null => {
    if (!sessionSid) return null;
    return tabStateRef.current.groups.find((g) => g.main === sessionSid || g.second === sessionSid) ?? null;
  }, []);
  const groupById = useCallback((gid: string): SplitGroup | null =>
    tabStateRef.current.groups.find((g) => g.id === gid) ?? null, []);
  const slotOf = (g: SplitGroup, sessionSid: string): "main" | "second" | null =>
    g.main === sessionSid ? "main" : g.second === sessionSid ? "second" : null;
  const patchGroup = useCallback((gid: string, patch: Partial<Omit<SplitGroup, "id">>) => {
    if (!tabStateRef.current.groups.some((g) => g.id === gid)) return;
    wsArmRef.current();
    commitSplitGroups(tabStateRef.current.groups.map((g) => (g.id === gid ? { ...g, ...patch } : g)));
  }, [commitSplitGroups]);
  // 建组前先把两个成员从各自旧组移出（跨组移动=旧组解散，其伴侣回单窗格）
  const createGroup = useCallback((main: string, second: string, dir: SplitDir, frac = 0.5): SplitGroup | null => {
    if (!main || !second || main === second) return null;
    wsArmRef.current();
    const rest = tabStateRef.current.groups.filter(
      (g) => !(g.main === main || g.second === main || g.main === second || g.second === second),
    );
    const g: SplitGroup = { id: `sg-${++tabStateRef.current.seq}`, main, second, dir, frac, name: null, maximized: null };
    commitSplitGroups([...rest, g]);
    // 建分屏 = 用户此刻的关注动作：组标签若继承了收纳态，展开回关注区
    const ent = tabStateRef.current.tabs.find((e) => e.kind === "group" && e.ref === g.id);
    if (ent) ent.collapsed = false;
    return g;
  }, [commitSplitGroups]);
  const dissolveGroup = useCallback((gid: string) => {
    if (!tabStateRef.current.groups.some((g) => g.id === gid)) return;
    viewStateRef.current.groupFocus.delete(gid);
    commitSplitGroups(tabStateRef.current.groups.filter((g) => g.id !== gid));
  }, [commitSplitGroups]);
  const detachFromAllGroups = useCallback((sessionSid: string): SplitGroup | null => {
    const g = groupOf(sessionSid);
    if (!g) return null;
    viewStateRef.current.groupFocus.delete(g.id);
    commitSplitGroups(tabStateRef.current.groups.filter((x) => x.id !== g.id));
    return g;
  }, [commitSplitGroups, groupOf]);
  const pruneGroups = useCallback((dead: Set<string>) => {
    const next = tabStateRef.current.groups.filter((g) => !dead.has(g.main) && !dead.has(g.second));
    if (next.length !== tabStateRef.current.groups.length) {
      // 身份交给幸存者由 reconcileTabEntities 的解散规则完成（组整个消失，幸存者不在
      // memberOf 里 → 继承组实体；两格都死 → 实体删除）。这里只管场面清理。
      const alive = new Set(next.map((g) => g.id));
      for (const gid of viewStateRef.current.groupFocus.keys()) if (!alive.has(gid)) viewStateRef.current.groupFocus.delete(gid);
      commitSplitGroups(next);
    }
  }, [commitSplitGroups]);
  // 当前显示的组由活动会话派生；props/JSX 继续使用 SplitPanes 形状（SplitGroup 超集）
  const splitPanes = useMemo(
    () => (sid ? splitGroups.find((g) => g.main === sid || g.second === sid) ?? null : null),
    [splitGroups, sid],
  );
  // 标签条条目：由标签实体表 × 会话/分屏组拼出。渲染期先把实体表对齐到现场（新会话
  // 补实体、关掉的删掉），再按实体顺序出条目——实体表是标签身份与顺序的唯一真源。
  const wideDesktop = useDesktopLayout();
  const [hostLayout, setHostLayout] = useState(() => {
    try { return localStorage.getItem("ui.hostTabs") !== "0"; } catch { return true; }
  });
  const [selectedHost, setSelectedHost] = useState<string | null>(null);
  // 恢复时会逐格临时切换终端。只有组装结束后的真实目标才能写回访问顺序。
  const [assembling, setAssembling] = useState(false);
  const [visits] = useState(readVisits);
  const visitsRef = useRef(visits);
  const byHost = wideDesktop && !isMobilePlatform() && hostLayout;
  const workspaceHost = byHost ? hosts.find(h => h.id === (current?.host_id ?? selectedHost)) : undefined;
  // 启动停在欢迎页时，本机终端可能已经就绪。只展示现有标签，不自动连接或跳过欢迎页。
  const initialLocal = byHost && !current && !workspaceHost && !selectedHost
    ? sessions.find(s => s.kind === "local") : undefined;
  const scopeId = byHost ? current?.host_id ?? workspaceHost?.id ?? initialLocal?.host_id ?? null : null;
  const scopeRef = useRef(scopeId);
  useLayoutEffect(() => { scopeRef.current = scopeId; }, [scopeId]);
  // 收纳（collapsed）挂在实体上是 ref 态：切换后靠这个序号触发重算与重渲染。
  const [tabCollapseRev, setTabCollapseRev] = useState(0);
  const tabEntries = useMemo(() => {
    syncTabEntities(tabStateRef.current, sessions, splitGroups);
    return deriveTabEntries(sessions, splitGroups, tabStateRef.current.tabs);
  }, [sessions, splitGroups, tabCollapseRev]);
  // 显示序：未收纳保持原序在前，已收纳保持原序在后（同一行标签条，稳定分区）。
  // 快捷切换/⌘1-9 也按这个序——提示里的序号与眼睛看到的一致。
  const barEntries = useMemo(() => byHost && !scopeId ? [] :
    displayTabEntries(hostTabs(tabEntries, scopeId)), [tabEntries, scopeId, byHost]);
  const entryTarget = (e: TabEntry) =>
    hostMember(e, scopeId, entryFocusSid(e, viewStateRef.current.groupFocus));
  const activeTabId = sid ? tabEntityOfSid(tabStateRef.current, sid)?.id : undefined;
  useLayoutEffect(() => {
    if (assembling || !current?.host_id || !activeTabId || !sid) return;
    if (scopeId) setSelectedHost(scopeId);
    visitsRef.current = recordVisit(visitsRef.current, { host: current.host_id, tab: activeTabId, sid });
    // 仅持久化主机与标签身份，运行期连接 ID 和输入都不写入。
    try {
      localStorage.setItem("ui.hostTabVisits", JSON.stringify(visitsRef.current.map(({ host, tab }) => ({ host, tab }))));
    } catch { /* 隐私模式只在本窗口内记忆 */ }
  }, [assembling, current?.host_id, scopeId, activeTabId, sid]);
  const visibleIds = useMemo(() => new Set(barEntries.map(e => e.tabId)), [barEntries]);
  const collapsedCount = barEntries.filter(e => e.collapsed).length;
  // 标签活跃度的节拍定时器要读最新条目（terminal/activity.ts 的 tick）：渲染期同步，免得为它再开一条依赖链
  tabStateRef.current.entries = tabEntries;
  // 切到某组时，方向选择器跟随该组自己的方向（各组独立旋转）；改名编辑态只属于
  // 发起它的组，切走即取消（否则输入框会冒在新组胶囊上、Enter 写回旧组）
  useEffect(() => {
    if (!splitPanes) {
      if (groupRenamingGidRef.current) finishGroupRename(null);
      return;
    }
    if (splitDirRef.current !== splitPanes.dir) {
      splitDirRef.current = splitPanes.dir;
      setSplitDir(splitPanes.dir);
    }
    if (groupRenamingGidRef.current && groupRenamingGidRef.current !== splitPanes.id) {
      // 切组=取消改名：顺带还原被临时撤下的最大化态并重估新组退化
      finishGroupRename(null);
    }
  }, [splitPanes?.id, splitPanes?.dir]);
  const [splitDir, setSplitDir] = useState<SplitDir>("lr");
  const splitDirRef = useRef<SplitDir>("lr");
  const splitFracRef = useRef(0.5);
  const paneDivRef = useRef<HTMLDivElement | null>(null);
  // 分屏组命名：groupRenaming 是编辑中的文本，gid 记在 ref 里（提交/取消都写回该组）。
  // 改名入口有两处：分割条胶囊（chip）与组标签双击（tab）——source 决定输入框渲染位置，
  // 防止两处 autoFocus 抢焦点、blur 误提交。
  const [groupRenaming, setGroupRenaming] = useState<string | null>(null);
  const groupRenamingGidRef = useRef<string | null>(null);
  const [groupRenamingGid, setGroupRenamingGid] = useState<string | null>(null);
  const [groupRenameSource, setGroupRenameSource] = useState<"tab" | "chip">("chip");
  // 改名从最大化态开始时临时撤下的槽位，结束后还原
  const groupRenameRestoreMaxRef = useRef<"main" | "second" | null>(null);
  // 命令式窗格按钮经 ref 取最新处理函数（makeTerm 早于这些 useCallback 声明）
  const splitPaneActionRef = useRef<{
    toggleMax: (sessionSid: string) => void;
    swap: (sessionSid: string) => void;
    exit: (sessionSid: string) => void;
  }>({ toggleMax: () => {}, swap: () => {}, exit: () => {} });
  // 把占比写进 #term 的 --split-frac（CSS 几何与分割条定位都吃这个变量）。
  // 参数省略=当前组；null=无组（写回 0.5）；number=拖拽中的即时值（松手才提交到组）
  const applySplitFrac = useCallback((g?: SplitGroup | null | number) => {
    const grp = typeof g === "number" ? null : g === undefined ? groupOf(sidRef.current) : g;
    const frac = typeof g === "number" ? g : grp?.frac ?? 0.5;
    splitFracRef.current = frac;
    const el = termRef.current;
    if (el) el.style.setProperty("--split-frac", frac.toFixed(4));
    paneDivRef.current?.setAttribute("aria-valuenow", String(Math.round(frac * 100)));
  }, [groupOf]);
  const [tabNames, setTabNames] = useState<Record<string, string>>({});
  tabStateRef.current.names = tabNames;
  // 同步更新 ref 与 state：避免改名/恢复回填后立即落盘（如退出冲刷或 runRestore 收尾）读到渲染前的旧名
  const applyTabName = useCallback((targetSid: string, name: string | null) => {
    const nextRef = { ...tabStateRef.current.names };
    if (name) nextRef[targetSid] = name;
    else delete nextRef[targetSid];
    tabStateRef.current.names = nextRef;
    setTabNames((m) => {
      if (name ? m[targetSid] === name : !(targetSid in m)) return m;
      const next = { ...m };
      if (name) next[targetSid] = name;
      else delete next[targetSid];
      return next;
    });
  }, []);
  const mergeTabNames = useCallback((patch: Record<string, string>) => {
    if (!Object.keys(patch).length) return;
    tabStateRef.current.names = { ...tabStateRef.current.names, ...patch };
    setTabNames((m) => ({ ...m, ...patch }));
  }, []);
  const { tabbarRef, tabScroll, measureTabbar, scrollTabs } =
    useTabOverflow(sid, tabCollapseRev, barEntries.length, tabNames, scopeId);
  // 文件传输（T20）：卡片列表驱动 UI；核心完成即写审计（payload 带 transfer id），
  // UI 轮询审计把 running 卡对账成 done/failed/cancelled
  const [transfers, setTransfers] = useState<TransferCard[]>([]);
  // R35 §194：传输队列在工作区底部抽屉；后台事件只更新状态条计数，不自动展开
  const [queueOpen, setQueueOpen] = useState(false);
  // R33 §246：按路径下载入口移入文件面板（默认收起）
  const [byPathOpen, setByPathOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // 拖放落点预览：文件面板与终端区的目标目录不同（面板=正在浏览的目录），覆盖层
  // 文案必须跟着指针说真话；面板本身也给一圈虚线高亮。
  const [dragZone, setDragZone] = useState<"term" | "panel">("term");
  const [downloadPath, setDownloadPath] = useState("");
  // 远程文件浏览器（T41 FR-7；C4 R30 路径/元数据；R31 §348/§350 导航/选择/持久化）：
  // 浏览状态和未提交的路径按会话隔离，隐藏项、排序与另存为偏好全局共享。
  const [sftpPath, setSftpPath] = useState("");
  const [sftpPathInput, setSftpPathInput] = useState("");
  const [sftpEntries, setSftpEntries] = useState<DirEntryS[] | null>(null);
  const [sftpLoading, setSftpLoading] = useState(false);
  const [sftpErr, setSftpErr] = useState<string | null>(null);
  const [sftpSel, setSftpSel] = useState<Set<string>>(new Set());
  const [sftpHist, setSftpHist] = useState<string[]>([]);
  const [sftpFwd, setSftpFwd] = useState<string[]>([]);
  const [sftpCursorName, setSftpCursorName] = useState<string | null>(null);
  const sftpSavedRef = useRef(new Map<string, {
    path: string; entries: DirEntryS[] | null; err: string | null; sel: string[];
    hist: string[]; fwd: string[]; anchor: string | null; cursor: string | null;
    filter: string; pathInput: string; editPath: boolean; downloadPath: string; byPathOpen: boolean;
  }>());
  const sftpPrevSidRef = useRef<string | null>(null);
  const sftpAnchorRef = useRef<string | null>(null);
  const sftpPathRef = useRef("");
  const [sftpEditPath, setSftpEditPath] = useState(false);
  const [sftpFilter, setSftpFilter] = useState("");
  const [sftpShowHidden, setShowHidden] = useState(false);
  // 二十一轮：另存为模式（全局视图偏好）——开启后行内下载按钮/下载所选/手输路径/
  // 菜单「下载」都改为弹原生保存对话框；右键「另存为…」无条件直通，不受开关影响
  const [sftpSaveAs, setSftpSaveAs] = useState(false);
  const [sftpSort, setSftpSort] = useState<{ key: "name" | "size" | "mtime"; dir: 1 | -1 }>({ key: "name", dir: 1 });
  const [sftpMenu, setSftpMenu] = useState<{ source: string | null; dir: string; generation: number; name: string; x: number; y: number; isDir?: boolean; kind?: string | null } | null>(null);
  const [sftpListW, setSftpListW] = useState(9999);
  // R33（§354/§356）上传下载入口：拖入终端的确认卡——目标会话在拖放开始时固定（§354
  // 「不随切标签转移」），目录输入预填可信 cwd（brief.cwd → 可见面板浏览目录；都无=
  // 空输入必填，不从不可见面板借用旧路径）
  const [pendingDrop, setPendingDrop] = useState<PendingDropState | null>(null);
  const [pendingDropDir, setPendingDropDir] = useState("");
  const [pendingDropErr, setPendingDropErr] = useState<string | null>(null);
  const [pendingDropBusy, setPendingDropBusy] = useState(false);
  const dropConfirmBusyRef = useRef(false);
  const dropConfirmRef = useRef<HTMLDivElement | null>(null);
  // 上次下载目录（§356；blob transfers 域持久化，首次=null=核心落系统 Downloads）
  const downloadDirRef = useRef<string | null>(null);
  // R41（§6.6/S09）连接详情：独立可关闭对话框（不放右栏，避免与审批共用长滚动页）
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [detailSid, setDetailSid] = useState<string | null>(null);
  // R41（§6.6「保留主机/会话身份」）：累积 sid→主机名，供已关会话清理判别
  const [sessionIdent, setSessionIdent] = useState<Map<string, string>>(() => new Map());
  // R41（§6.6/S11）设置：左侧分类 + 右侧内容单对话框；凭据类目下的新建/删除**显式提交**
  const [settingsCat, setSettingsCat] = useState<SettingsCat>("appearance");
  const [localSshPreselectHostId, setLocalSshPreselectHostId] = useState<string | null>(null);
  const [credNewOpen, setCredNewOpen] = useState(false);
  const [credLabel, setCredLabel] = useState("");
  const [credPem, setCredPem] = useState("");
  const [credPass, setCredPass] = useState("");
  const [credBusy, setCredBusy] = useState(false);
  const [credNewErr, setCredNewErr] = useState<string | null>(null);
  const [credNewOk, setCredNewOk] = useState<IdentityMeta | null>(null);
  // §231「切分类遇未提交敏感表单时先处理草稿」：待切换的目标分类（非空即弹草稿确认）
  const [credDraftTo, setCredDraftTo] = useState<SettingsCat | null>(null);
  // Toast（精致化 §六/P3）：右下角轻通知；普通 2.6s 自动消失，带动作 8s（留出点击
  // 时间）；最多同屏 4 条。动作（0.10.0 轮）：下载完成 toast 附「打开所在文件夹」，
  // 不用为点定位先展开传输抽屉
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeq = useRef(0);
  const pushToast = useCallback((kind: "ok" | "err" | "info", text: string,
    action?: ToastItem["action"], ttlMs?: number) => {
    const id = ++toastSeq.current;
    // DEV 探针：toast 只有 2.6s 生命，满套 UI 负载下 evaluate 往返可能比这更久，
    // 只看 DOM 的断言会漏掉「已经出现过又消失」的 toast。留一份有限历史供 spec
    // 在事后判定；生产构建不挂。
    if (import.meta.env.DEV) {
      const probe = window as unknown as { __t_toasts?: Array<{ kind: string; text: string; at: number }> };
      probe.__t_toasts ??= [];
      probe.__t_toasts.push({ kind, text, at: Date.now() });
      if (probe.__t_toasts.length > 40) probe.__t_toasts.shift();
    }
    setToasts(cur => {
      // 连续打开同一主机的多个终端时，只保留最新一条相同的成功提示。
      const stack = kind === "ok" && !action && ttlMs == null
        ? cur.filter(item => item.kind !== kind || item.text !== text || item.action)
        : cur;
      return [...stack.slice(-3), { id, kind, text, action }];
    });
    // 错误常常是长句（后端原文/shell 失败原因），2.6s 读不完且无法复制；给 6s
    // 并允许点 × 手动关闭（栈本身仍 pointer-events:none，不挡背后操作）。
    // ttlMs：调用方按句子长度自定停留（重确认说明这类长句，KI-137）。
    if (ttlMs !== 0) setTimeout(() => setToasts((cur) => cur.filter((t) => t.id !== id)),
      ttlMs ?? (action ? 8000 : kind === "err" ? 6000 : 2600));
    // 返回 id 供调用方在「被后续 toast 取代」时自行撤下（传输开始提示 → 完成提示）。
    return id;
  }, []);
  // 发送后失联时，服务器可能已执行输入。按原会话提示，绝不展示输入内容。
  const inputWarningAt = useRef(new Map<string, number>());
  const warnUnconfirmed = useCallback((target: string, error: unknown) => {
    if (parseWireError(error).kind !== "input_unconfirmed") return false;
    const recent = inputWarningAt.current;
    const now = Date.now();
    for (const [id, at] of recent) if (now - at >= 6000) recent.delete(id);
    if (recent.has(target)) return true;
    recent.set(target, now);
    const host = sessionsRef.current.find(s => s.id === target)?.host_name;
    const name = tabStateRef.current.names[target];
    const label = [host, name && name !== host ? name : null].filter(Boolean).join(" · ") || target;
    pushToast("err", label + " · " + t("输入未确认，远端可能已执行。请先核对结果，避免重复操作。"), undefined, 9000);
    return true;
  }, [pushToast]);
  // 打开外部链接的唯一入口（KI-063）：失败不再静默吞掉——没有浏览器、被系统拒绝
  // 或链接非法时弹「打开链接失败」，与终端浮条的文案同一句。Android 侧后端已把
  // 隐式 ACTION_VIEW 包成选择器（用户决定用哪个应用打开）。
  const [desk,setDesk]=useState<DeskState>();
  const deskPins=useRef(new Map<string,Map<string,ResultItem>>());
  const [handoff,setHandoff]=useState<{sid:string;identity:string;value:string}>();
  const nextAgent=useRef<()=>boolean>(()=>false);
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const openLinkRef = useRef<(origin:string, value:string, url:boolean, base?:string) => void>(() => {});
  const composerAppend = useRef<((path:string)=>void) | null>(null);
  const openExternal = useCallback((url: string) => {
    if (inTauri) void invoke("open_url", { url }).catch(() => pushToast("err", t("打开链接失败")));
    else window.open(url, "_blank");
  }, [pushToast]);
  // ⌘F 终端内搜索（T16）：SearchAddon 每会话一个实例，随会话保持高亮
  const [searchOpen, setSearchOpen] = useState(false);
  // 搜索所属会话：切标签/关标签时据此清旧高亮，关闭搜索时焦点也回到“发起搜索”的
  // 标签（tmux 格子记忆/放大态由 focusTermFor 恢复，不再固定主终端）。
  const searchSidRef = useRef<string | null>(null);
  // 查找目标：tmux 面板格聚焦时搜该格，而不是永远搜背后的主视图。键 =
  // "main" 或 `${sid}:${paneId}`；searchAddonRef 指向当前真正被搜的实例。
  const searchTargetKeyRef = useRef<string | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  // 首次接入提示（悬浮条，不占终端行——写进流会带偏 shell 光标视角）
  const [attachHint, setAttachHint] = useState(false);
  const [observeTaking, setObserveTaking] = useState(false);
  const [observePulse, setObservePulse] = useState(false);
  const observePulseTimerRef = useRef<number | null>(null);
  const lastObserveHintRef = useRef(0);
  const triggerObservePulse = useCallback(() => {
    setObservePulse(false);
    if (observePulseTimerRef.current !== null) window.clearTimeout(observePulseTimerRef.current);
    queueMicrotask(() => {
      setObservePulse(true);
      observePulseTimerRef.current = window.setTimeout(() => {
        observePulseTimerRef.current = null;
        setObservePulse(false);
      }, 650);
    });
  }, []);
  const noteObserveInputBlockedRef = useRef<(sessionSid: string) => void>(() => {});
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<{ resultCount: number; resultIndex: number | undefined } | null>(null);
  // 查找条开关与非法正则态（本轮）：ref 与 state 同步，事件回调读到最新开关
  const [searchPrefs, setSearchPrefs] = useState<SearchPrefs>(SEARCH_PREFS_DEFAULT);
  const searchPrefsRef = useRef<SearchPrefs>(SEARCH_PREFS_DEFAULT);
  const [searchInvalid, setSearchInvalid] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  // R25 §318 粘贴保护：多行内容 + 远端未开 bracketed paste → 预览确认后才发送；
  // 开关持久化在 workspace blob（ui.v2.terminal.paste_guard，默认开）
  const [pasteGuard, setPasteGuard] = useState(true);
  const pasteGuardRef = useRef(true);
  // 十五轮：选中即复制（PuTTY/Xshell 惯例）——开关持久化在 workspace blob terminal 域（默认关）
  const [copyOnSelect, setCopyOnSelect] = useState(false);
  const copyOnSelectRef = useRef(false);
  // 十六轮：终端响铃（BEL）→ 系统通知开关（默认关；标签闪烁恒开）
  const [bellNotify, setBellNotify] = useState(false);
  const bellNotifyRef = useRef(false);
  const [bellSids, setBellSids] = useState<Set<string>>(new Set());
  const lastBellNotifRef = useRef<Map<string, number>>(new Map());
  // 标签活跃度（terminal/activity.ts）：输出帧到达 → 状态点光环；久未输出 → 空心点。
  // 记账走 ref（每个输出字节零渲染），只有闲置表进 React 状态（边沿才变，且最多一分钟
  // 换一次读数）。节拍定时器只在有会话时跑。
  const [idleMin, setIdleMin] = useState<Record<string, number>>({});
  // 会话菜单行的「正在输出」静态辉光（KI-144）：只在活跃集合边沿进 React 状态；
  // 标签条仍是命令式属性，不为节拍整树重渲染。
  const [liveSids, setLiveSids] = useState<Set<string>>(() => new Set());
  const [resumedOutput, setResumedOutput] = useState(() => new Set<string>());
  const [activity] = useState(() => createTabActivity({
    onResumed: setResumedOutput,
    onIdle: (next) => setIdleMin((prev) => sameJson(prev, next)), // 同值留旧引用，不多渲染一次
    onLive: (ids) => setLiveSids((prev) => {
      if (prev.size === ids.length && ids.every((id) => prev.has(id))) return prev;
      return new Set(ids);
    }),
  }));
  useEffect(() => {
    const watch = new Set<string>();
    for (const [id, agent] of activeAgents) {
      if (agent.name === "Codex" && (agent.phase === "done" ||
        (!agent.phase && notices.get(id)?.kind === "attention"))) watch.add(id);
    }
    activity.watchResume(watch);
  }, [activity, activeAgents, notices]);
  // 接回或链路抖动可能错过唤醒用的 OSC。只在重新出现输出时复核一次，
  // 按主机合并查询。重绘和回显都不能自行解除等待、完成状态。
  const previousLive = useRef(liveSids);
  useEffect(() => {
    for (const id of liveSids) {
      if (previousLive.current.has(id)) continue;
      const phase = activeAgents.get(id)?.phase;
      if (phase === "waiting" || phase === "done") refreshAgents(id);
    }
    previousLive.current = liveSids;
  }, [activeAgents, liveSids, refreshAgents]);
  // 本地输入的各条路径（主终端 / 格子的 onData、捕获层直发、广播扇出）都在闭包里，
  // 经 ref 报给 activity.keyed，不动各自的依赖表
  const activityRef = useRef(activity);
  const prevSidRef = useRef<string | null>(null);
  useEffect(() => {
    // 切到 / 切走都算「看过」：刚离开的那个从离开那一刻重新计时，刚切到的闲置态即刻解除
    const prev = prevSidRef.current;
    prevSidRef.current = sid;
    if (prev && prev !== sid) activity.touch(prev);
    if (sid) activity.touch(sid);
  }, [sid, activity]);
  useEffect(() => {
    if (!sessions.length) return;
    const id = window.setInterval(() => activity.tick({
      now: Date.now(), entries: tabStateRef.current.entries, sessions: sessionsRef.current, activeSid: sidRef.current, bar: tabbarRef.current,
    }), TICK_MS);
    return () => window.clearInterval(id);
  }, [sessions.length, activity]);
  // KI-148：输出帧只发给订阅者，而订阅在点开标签时才建（终端懒挂载）——没点开过的已连接
  // 会话此前一帧都收不到，永不出光环，满 30 分钟必被误报「N 分钟无输出」（Android 活动
  // 重建后只回接上次的标签、广播输入里没点开的目标、Agent 建的会话都会碰到）。核心记着
  // 每个会话的最近输出时刻，这里低频取快照、只给没订阅的会话记账；点开过的仍由帧记账
  // （回显静默只在那条路上有）。定时器与节拍定时器同进退（有会话才跑），每次先看有没有
  // 要记的会话再决定发不发——不随会话列表的变化重起，轮询的节拍一稳，刚出的输出最晚
  // 一个周期就被看到（活跃保持多留的那一个周期以此为前提，见 activity.ts）。
  useEffect(() => {
    if (!sessions.length) return;
    const pending = () => sessionsRef.current.some((s) => s.state === "Connected" && !subscribedRef.current.has(s.id));
    let busy = false;
    const pull = async () => {
      if (!pending() || busy) return; // 没有要记的会话，或上一趟还没回：不发
      busy = true;
      try {
        const rows = await invoke("output_activity");
        for (const r of rows) {
          // 取回的这一刻仍在列表里、已连接且没订阅的才记：等待期间被点开的由帧接管
          const s = sessionsRef.current.find((x) => x.id === r.session_id);
          if (s && s.state === "Connected" && !subscribedRef.current.has(r.session_id)) activity.remote(r.session_id, r.idle_ms);
        }
      } catch {
        // 取不到就等下一拍：活跃度只是装饰，不为它打扰谁
      } finally {
        busy = false;
      }
    };
    const timer = window.setInterval(pull, REMOTE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [sessions.length, activity]);
  // 块失败 toast 的每会话节流（系统通知的节流在 flashAndNotify 内建，两者独立）
  const lastFailToastRef = useRef<Map<string, number>>(new Map());
  // P2-c：OSC 52 写剪贴板策略（allow/ask/deny，默认 ask；workspace blob terminal 域）。
  // 远端程序可借转义序列改写本机剪贴板（tmux/ssh 远端复制回本地靠它），也是剪贴板
  // 投毒的入口——默认每次询问，读取（查询）一律拒绝。
  const [osc52Policy, setOsc52Policy] = useState<"allow" | "ask" | "deny">("ask");
  const osc52PolicyRef = useRef<"allow" | "ask" | "deny">("ask");
  // 写入前的询问卡（同刻新请求覆盖旧待决——last-wins，预览只展最新一条）
  const [osc52Queue, setOsc52Queue] = useState<Osc52AskItem[]>([]);
  // 只渲染队首：多个格子/主机同时请求时逐张处理（旧实现单槽，后到直接覆盖前一张，
  // 前一个远端请求的预览与裁决被静默吞掉）。上限 8 条——不允许远端无限堆卡。
  const osc52Ask = osc52Queue[0] ?? null;
  const shiftOsc52Ask = useCallback(() => setOsc52Queue((q) => q.slice(1)), []);
  const osc52AskRef = useRef<HTMLDivElement | null>(null);
  const [pasteConfirm, setPasteConfirm] = useState<PasteConfirmState | null>(null);
  // P0 终端品质轮：粘贴危险形态的**廉价预筛**——命中词根才过 Rust 扫描（判定唯一在
  // Rust：approval::scan_dangerous 的同一张内置 deny 表 + tree-sitter 逐段 + wrapper
  // 前缀；这里只决定「要不要问」，不做第二份规则）。漏筛=少一次提示，误筛=多一次 IPC。
  const PASTE_DANGER_PREFILTER = /\b(?:rm|dd|mkfs|wipefs|blkdiscard|shred|fdisk|cfdisk|sfdisk|sgdisk|parted|shutdown|reboot|halt|poweroff|chmod|systemctl|sudo|doas|nohup)\b|:\(\)/;
  // P2-a 广播输入（iTerm 同款）：勾选若干会话后，在当前会话打字的每个键序（onData
  // 字符、Ctrl 控制键、⌥ Meta 序列）同时复制发到勾选会话。扇出只是 UI 层多打几次
  // 既有 send_keys——每个目标走同一条 Human 路径（register_outgoing 记块、按各自主
  // 机字符集编码），归属天然正确，不新增后端面。勾选集=「额外目标」：当前会话无论
  // 勾选与否都接收（你打字总在它里面），勾选的含义是「切走后仍接收」。
  const [broadcastTargets, setBroadcastTargets] = useState<string[]>([]);
  const broadcastRef = useRef<string[]>([]);            // onData/Ctrl/⌥ 闭包读 ref，避免 stale state
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const broadcastPopRef = useRef<HTMLDivElement | null>(null);
  // 目标离线的一次性告示记（写入目标自己的终端，切过去能看见）；恢复可达即清除
  const bcastWarnedRef = useRef<Map<string, boolean>>(new Map());
  // 粘贴永不广播：term.paste 触发的 onData 携带整段内容，而危险/多行确认链都是单
  // 会话语义——统一「粘贴只进当前会话」，发粘贴期间压住扇出（paste→onData 同步，
  // 微任务复位即可）。块重跑走 send_keys 直发，不经 onData，天然不广播。
  const bcastSuppressRef = useRef(false);
  // 扇出实现挂在 ref 上：onData 闭包在 createTerm([]) 里定型，不能依赖后声明的 state
  const broadcastSendRef = useRef<(from: string, keys: string) => void>(() => {});
  useEffect(() => {
    broadcastSendRef.current = (from: string, keys: string) => {
      for (const bSid of broadcastRef.current) {
        if (bSid === from) continue;
        const target = sessionsRef.current.find((x) => x.id === bSid);
        if (target?.persistent_read_only) continue;
        const st = target?.state;
        if (!st || inputBlockedState(st)) {
          if (!bcastWarnedRef.current.get(bSid)) {
            bcastWarnedRef.current.set(bSid, true);
            termsRef.current.get(bSid)?.term.write(`\r\n\x1b[33m⚠ ${t("广播：该会话{0}——键入未发送。", !st ? t("已不存在") : t("离线/断线中"))}\x1b[0m\r\n`);
          }
          continue;
        }
        bcastWarnedRef.current.delete(bSid);
        activityRef.current.keyed(bSid); // 落点看得到时（同组分屏）回显同样不算输出
        void invoke("send_keys", { sid: bSid, keys }).catch(e => { warnUnconfirmed(bSid, e); });
      }
    };
  }, []);
  // P2-c：OSC 52 实际写入同样经 ref（makeTerm([]) 闭包只认 ref）。写成功给 toast——
  // 剪贴板被远端改写这件事必须让用户知道；失败如实报（WebView 权限/窗口无焦点都可能）。
  const osc52WriteRef = useRef<(sid: string, text: string) => void>(() => {});
  // P2-c：OSC 52 载荷消费（主终端与 tmux 面板格子同一策略）。载荷 `选择区;base64`：
  // `?` = 查询（读）一律拒绝（远端不得读本机剪贴板）；空载荷吞掉（不做「清空剪贴板」
  // 语义——同样是破坏面）；其余 base64 → UTF-8 解码后按策略 allow=直写、ask=询问卡、
  // deny=静默吞（与主流终端一致）。handler 须同步返回已消费，写入异步走 osc52WriteRef。
  // source = tmux 面板格子的会话名（询问卡标出是哪个格子要写——同标签多格时分得清）。
  const osc52ConsumeRef = useRef((sessionSid: string, data: string, source?: string): boolean => {
    try {
      let b64 = data.slice(data.indexOf(";") + 1).replace(/\s+/g, "");
      if (!b64 || b64 === "?") return true;
      // 稳定轮：载荷上限 256KB——恶意远端推数 MB 序列曾全量解码并驻留 state
      //（ask 卡预览截 400 字符，但解码串与「允许」时的写入全文无界）
      if (b64.length > 256 * 1024) return true;
      b64 = b64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64.length % 4)) % 4);
      const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
      if (osc52PolicyRef.current === "allow") osc52WriteRef.current(sessionSid, text);
      else if (osc52PolicyRef.current === "ask") {
        setOsc52Queue((q) => q.length >= 8 ? q : [...q, { sid: sessionSid, text, source }]);
      }
    } catch { /* 非法 base64：吞 */ }
    return true;
  });
  useEffect(() => {
    osc52WriteRef.current = (sid, text) => {
      const host = sessionsRef.current.find((x) => x.id === sid)?.host_name ?? t("该会话");
      // Promise.resolve 包裹（审查二轮 FE2-5）：无 clipboard API 环境（LAN http
      // 等非安全上下文）navigator.clipboard 为 undefined，?. 短路出 undefined 后
      // 外层 .then/.catch 即同步 TypeError——包一层让链路拿到 rejected promise
      Promise.resolve(inTauri ? clipboard.writeText(text) : navigator.clipboard?.writeText(text))
        .then(() => pushToast("info", t("远端已写入剪贴板（OSC 52）· {0}", host)))
        .catch(() => pushToast("err", t("OSC 52 写剪贴板失败 · {0}（权限拒绝或窗口无焦点）", host)));
    };
  }, [pushToast]);
  const toggleBroadcast = useCallback((t: string) => {
    setBroadcastTargets((cur) => {
      const next = cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t];
      broadcastRef.current = next;
      if (cur.includes(t)) bcastWarnedRef.current.delete(t);
      return next;
    });
  }, []);
  const clearBroadcast = useCallback(() => {
    broadcastRef.current = [];
    bcastWarnedRef.current.clear();
    setBroadcastTargets([]);
  }, []);
  // 会话关闭后从广播集剔除（告示记一并清理）；无变化不 setState
  useEffect(() => {
    const live = new Set(sessions.map((s) => s.id));
    const next = broadcastRef.current.filter((t) => live.has(t));
    if (next.length !== broadcastRef.current.length) {
      broadcastRef.current = next;
      setBroadcastTargets(next);
    }
    for (const k of [...bcastWarnedRef.current.keys()]) if (!live.has(k)) bcastWarnedRef.current.delete(k);
  }, [sessions]);
  // 浮层点外关闭（chip 在浮层外，点它交给自身 toggle，不能双触发）
  useEffect(() => {
    if (!broadcastOpen) return;
    const onDown = (ev: MouseEvent) => {
      const t = ev.target as Node;
      if (broadcastPopRef.current?.contains(t)) return;
      if (document.querySelector('[data-testid="sb-broadcast"]')?.contains(t)) return;
      setBroadcastOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [broadcastOpen]);

  // P2-b 输出触发器：设置卡读写（读失败如实给空表——卡内可重存修复；错误文案由保存路径给）
  const loadTriggers = useCallback(async (): Promise<TriggerRule[]> => {
    try { return (await invoke("read_triggers", {})) as TriggerRule[]; }
    catch { return []; }
  }, []);
  const saveTriggers = useCallback(
    (rules: TriggerRule[]) => invoke("save_triggers", { rules }) as Promise<TriggerRule[]>,
    [],
  );
  // 剪贴板、风险扫描和人工确认均可能跨越命令结束。发送前核对当前回合，
  // 避免原本发给交互程序的内容进入下一条命令或 shell 提示符。
  const pasteLiveTurn = async (targetSid: string, liveStart: string, text: string) => {
    const generation = focusGenRef.current;
    try {
      const rows = await invoke("read_blocks", { sid: targetSid, limit: 1 });
      const last = rows.at(-1);
      const target = termsRef.current.get(targetSid)?.term;
      const state = sessionsRef.current.find(s => s.id === targetSid)?.state;
      if (!target || (state !== "Connected" && state !== "Reconfirming") || generation !== focusGenRef.current ||
          sidRef.current !== targetSid || !last || last.start !== liveStart || !isTurnRunning(last)) {
        pushToast("err", t("交互已切换，未发送"));
        return;
      }
      bcastSuppressRef.current = true;
      try { target.paste(text); } finally { queueMicrotask(() => { bcastSuppressRef.current = false; }); }
    } catch { pushToast("err", t("粘贴检查失败，未发送")); }
  };
  // 十一轮续：粘贴入口统一（⌘V 与终端右键共用）——bracketed paste 语义由 xterm 按远端
  // DECSET 2004 自适配（不补换行不代执行）；远端未开启时多行内容 = 换行立即执行——预览确认后才发。
  // P0 轮：命中内置危险形态（Rust 判定）同样先确认再发——即便远端开着 bracketed paste，
  // 贴进来的 `sudo rm -rf /` 也值得多看一眼（信任模型：人类自己也不盲贴）。
  const pasteTextInto = (term: Terminal, sessionSid: string, text: string, paneKey?: string, liveStart?: string) => {
    if (!text) return;
    // rev-r26 低-5：断线/重连期粘贴与键入同口径拦截（确认框照弹会误导——
    // 确认后字节仍被 onData 拦下）；⚠ 与 onData 告示同文。tmux 面板格子另看
    // 格子自身存活（掉线死亡的格子 onData 同样拦下）
    const psess = sessionsRef.current.find((x) => x.id === sessionSid);
    if (!paneKey && psess?.state === "Connected" && psess.persistent_read_only) {
      noteObserveInputBlockedRef.current(sessionSid);
      return;
    }
    const pst = psess?.state;
    const paneDead = !!paneKey && paneTermsRef.current.get(paneKey)?.alive === false;
    if ((pst && inputBlockedState(pst)) || paneDead) {
      const why = paneDead ? t("窗格已断开") : pst === "Disconnected" ? t("会话已断开") : t("网络中断（自动重连中）");
      term.write(`\r\n\x1b[33m⚠ ${t("{0}——粘贴未发送。", why)}\x1b[0m\r\n`);
      return;
    }
    const multi = pasteGuardRef.current && /[\n\r]/.test(text) && (!!liveStart || !term.modes.bracketedPasteMode);
    const generation = focusGenRef.current;
    const deliver = (risk: PasteHit[]) => {
      if (liveStart && (sidRef.current !== sessionSid || generation !== focusGenRef.current)) {
        pushToast("err", t("交互已切换，未发送"));
        return;
      }
      if (multi || risk.length) {
        const h = sessionsRef.current.find((x) => x.id === sessionSid);
        const paneName = paneKey ? paneTermsRef.current.get(paneKey)?.name : undefined;
        setPasteConfirm({
          sid: sessionSid,
          hostName: paneName ? `${h?.host_name ?? sessionSid.slice(0, 8)} · tmux:${paneName}` : (h?.host_name ?? sessionSid.slice(0, 8)),
          text,
          risk,
          multi,
          kind: "paste",
          paneKey,
          liveStart,
        });
      } else if (liveStart) {
        void pasteLiveTurn(sessionSid, liveStart, text);
      } else {
        bcastSuppressRef.current = true;
        try { term.paste(text); } finally { queueMicrotask(() => { bcastSuppressRef.current = false; }); }
      }
    };
    if (pasteGuardRef.current && PASTE_DANGER_PREFILTER.test(text)) {
      invoke("scan_paste_danger", { text })
        .then((hits) => deliver(hits ?? []))
        .catch(() => liveStart ? pushToast("err", t("粘贴检查失败，未发送")) : deliver([]));
    } else {
      deliver([]);
    }
  };
  const pasteTextIntoRef = useRef(pasteTextInto);
  pasteTextIntoRef.current = pasteTextInto;
  // §7.4 弹窗 focus trap：带遮罩模态的容器 refs（hook 挂在组件顶层，active 随开合）
  const settingsPanelRef = useRef<HTMLDivElement | null>(null);
  // R41（§6.6/S09）：连接详情对话框（独立可关闭，焦点陷阱同其它对话框）
  const detailPanelRef = useRef<HTMLDivElement | null>(null);
  const closeConfirmRef = useRef<HTMLDivElement | null>(null);
  const quitConfirmRef = useRef<HTMLDivElement | null>(null);
  const delHostRef = useRef<HTMLDivElement | null>(null);
  const delIdentRef = useRef<HTMLDivElement | null>(null);
  const pasteConfirmRef = useRef<HTMLDivElement | null>(null);
  const dropCardRef = useRef<HTMLDivElement | null>(null);
  // 巡检补：TOFU 指纹 / 双因素 / 新建主机 / 快速连接四块 hk-mask 同为遮罩模态，
  // 此前没有焦点陷阱——Tab 会逃到遮罩后（可见性为零；zen-auto 藏条还会被
  // focus-within 意外拉出）。容器 ref 同上列，hook 见下方 useDialogFocus 区。
  const hkDlgRef = useRef<HTMLDivElement | null>(null);
  const authDlgRef = useRef<HTMLDivElement | null>(null);
  const addHostDlgRef = useRef<HTMLDivElement | null>(null);
  const quickDlgRef = useRef<HTMLDivElement | null>(null);
  // R25 §322 分屏建立：复用已有会话（菜单直选）。「预武装下一次新建」模式已退役
  // （十一轮 §6.3 修订：对象先存在、操作跟上来——新建会话先落标签，右键标签进分屏）
  const [splitMenu, setSplitMenu] = useState(false);
  const [tmuxMenu, setTmuxMenu] = useState(false);
  // 快接菜单换标签即关：作曲行（会话名/目标/报错）是全局 state，提交对象跟着「当前
  // 标签」走——菜单开着切标签，上个标签敲到一半的「新建会话」会提交给新标签。
  // 关菜单即触发作曲行复位 effect。
  useEffect(() => { setTmuxMenu(false); }, [sid]);
  // tmux 会话大屏（监控墙）：绑定打开它的标签——换标签即关（快照拍的是那台
  // 主机，跨标签续放会拍错机器）。「进格子」复用 openTmuxPane 后收屏。
  const [tmuxWallSid, setTmuxWallSid] = useState<string | null>(null);
  const wallSession = sessions.find((x) => x.id === tmuxWallSid) ?? null;
  useEffect(() => { setTmuxWallSid(null); }, [sid]);

  // 十一轮：标签右键菜单——按状态显隐的会话操作（分屏/重连/复制连接/详情/关闭）
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; sid: string } | null>(null);
  // 十一轮续：右键通道补全——主机卡（连接/收藏/编辑/删除）与终端区（复制/粘贴/全选）
  const [sessionMenu, setSessionMenu] = useState<SessionMenuTarget | null>(null);
  const [hostMenu, setHostMenu] = useState<{ x: number; y: number; hostId: string } | null>(null);
  const [termMenu, setTermMenu] = useState<{ x: number; y: number; sid: string; hasSel: boolean; paneKey?: string } | null>(null);
  // 触屏浮条（KI-052）：终端文字选不中、复制/粘贴无可点入口、链接要修饰键——手机
  // 上三件事合并为「长按选词 → 浮条动作」与「点链接 → 浮条动作」。见 terminal/touch-select.ts。
  const [touchBar, setTouchBar] = useState<TouchBarState | null>(null);
  // 移动端助力球（GitHub #40/#45）：手机没有鼠标滚轮，专注态标签条又吃空间——
  // 右缘悬浮球提供翻页/回到底部，并可在专注态唤出/收起标签与工具栏。
  const [assistOpen, setAssistOpen] = useState(false);
  const [mobileChrome, setMobileChrome] = useState(false);
  // 浮条第二页「更多」：清屏/重置鼠标上报/重绘/重置面板布局——这四项桌面只在终端
  // 右键菜单里，手机没有右键，长期无处可达。页间切换不重定位（浮条原地换组按钮）。
  const [touchMore, setTouchMore] = useState(false);
  // 本轮：最近连接行右键菜单（连接/编辑主机/从最近连接隐藏/删除主机）
  const [recentMenu, setRecentMenu] = useState<{ x: number; y: number; hostId: string } | null>(null);
  // 十四轮：标签重命名——sid → 自定名（覆盖 host_name 展示；复制标签页后同名「本机×2」
  // 无法区分）。前端仍是按 sid 键控的内存态，但 KI-103 起改名经 set_tab_name 同步到后端
  // 会话句柄，随退出快照（RestoreEntry.tab_name）带走、恢复现场后回填——名字不再因重建
  // 新 sid 而丢失（不入 vault 独立键，与快照条目同生同灭）。
  const [renaming, setRenaming] = useState<{ sid: string; value: string } | null>(null);
  const syncPersistentRefNameRef = useRef<(session: SessionInfo, alias: string) => void>(() => {});
  // 提交重命名：空串/纯空白 = 清除自定名回退 host_name（双击重命名与右键菜单共用）
  const commitTabRename = (sid: string, value: string, manual = true) => {
    const v = value.trim();
    const session = sessionsRef.current.find(s => s.id === sid);
    if (manual) renameHistory(session, v);
    wsArmRef.current(); // 改名是结构：跨重启要原样回来
    applyTabName(sid, v || null);
    // KI-103：同步到后端会话句柄——退出快照据此带走自定名，恢复现场后回填，
    // 名字不再因重建新 sid 而丢失。fire-and-forget：会话刚关的竞态后端静默 no-op。
    void invoke("set_tab_name", { sid, name: v ? v : null }).catch(() => {});
    if (manual && session?.persistent) syncPersistentRefNameRef.current(session, v);
    setRenaming(null);
  };
  // ── 收纳（暂不关注）──
  // 胶囊缩短、稳定排到标签条右侧；会话照常在线，点击只打开视图、不自动展开。
  // 状态挂在标签实体（TabEntity.collapsed）上：跟着标签身份走，跨重启随存档保留。
  // 实体是 ref 态，写后用 tabCollapseRev 触发条目重算与重渲染。
  const applyTabCollapsed = useCallback((tabId: string, collapsed: boolean): boolean => {
    if (!setTabCollapsed(tabStateRef.current, tabId, collapsed)) return false;
    wsArmRef.current(); // 收纳是结构：跨重启要原样回来
    setTabCollapseRev((n) => n + 1);
    return true;
  }, []);
  // 单张标签的收纳/展开（带撤销）：胶囊右键与右键菜单共用
  const toggleTabCollapsed = useCallback((tabId: string, collapsed: boolean, label: string) => {
    if (!applyTabCollapsed(tabId, collapsed)) return;
    pushToast("info", collapsed ? t("已收纳「{0}」", label) : t("已展开「{0}」", label), {
      label: t("撤销"), title: t("恢复原样"), run: () => { applyTabCollapsed(tabId, !collapsed); },
    });
  }, [applyTabCollapsed, pushToast]);
  // 右键菜单入口：按会话 sid 找所属标签（分屏成员落到组标签上）
  const sessionCollapsed = useCallback((sessionSid: string): boolean =>
    tabEntityOfSid(tabStateRef.current, sessionSid)?.collapsed === true, []);
  const setSessionCollapsed = useCallback((sessionSid: string, collapsed: boolean) => {
    const ent = tabEntityOfSid(tabStateRef.current, sessionSid);
    if (!ent) return;
    const s = sessionsRef.current.find((x) => x.id === sessionSid);
    toggleTabCollapsed(ent.id, collapsed, tabNames[sessionSid] ?? s?.host_name ?? "");
  }, [tabNames, toggleTabCollapsed]);
  // 全部展开（分隔钮 / 右键菜单）：一次动作一条 toast，不逐张撤销
  const expandAllCollapsedTabs = useCallback(() => {
    let n = 0;
    for (const e of tabStateRef.current.tabs) if (e.collapsed && visibleIds.has(e.id)) { e.collapsed = false; n++; }
    if (!n) return;
    wsArmRef.current();
    setTabCollapseRev((v) => v + 1);
    pushToast("info", t("已展开 {0} 个收纳标签", n));
  }, [pushToast, visibleIds]);
  // 「收纳其余」：当前活动标签保持展开，其余全部缩短排到右侧
  const collapseOtherTabs = useCallback(() => {
    const st = tabStateRef.current;
    const cur = sidRef.current;
    let n = 0; // 本次新收纳的标签数（toast 用）
    let changed = 0; // 实体实际变化的数量（提交用）
    for (const e of st.tabs) {
      if (!visibleIds.has(e.id)) continue;
      const active = e.kind === "session"
        ? e.ref === cur
        : !!st.groups.find((g) => g.id === e.ref && (g.main === cur || g.second === cur));
      const want = !active;
      if ((e.collapsed === true) === want) continue;
      e.collapsed = want;
      changed++;
      if (want) n++;
    }
    // 提交条件看「是否有变化」而不是「新收纳数」：活动标签本身已是短胶囊时，
    // 这次动作只展开它（want=false），收起数仍为 0——旧写法会提前返回，
    // 实体已改却不重渲染/不落盘，直到下一次无关重渲染才静默变长。
    if (!changed) return;
    wsArmRef.current();
    setTabCollapseRev((v) => v + 1);
    if (n) pushToast("info", t("已收纳其余 {0} 个标签——点右侧分隔钮可全部展开", n));
  }, [pushToast, visibleIds]);
  // 分屏组重命名提交（键盘契约与标签重命名同款）：清空提交=退回自动命名。
  // gid 从 ref 取（编辑期间切换/解散组时 ref 会被清空，提交变成 no-op）。
  // 改名从最大化态发起时，胶囊所在的分割条被撤下——先临时还原两格，结束
  // （提交或取消）后把最大化态放回去；改名期间 checkSplitWidth 暂停，否则
  // 窄窗立即退化会把输入框连根卸载（焦点丢失、blur 误提交）。
  const finishGroupRename = (commit: string | null) => {
    const gid = groupRenamingGidRef.current;
    const restoreMax = groupRenameRestoreMaxRef.current;
    groupRenameRestoreMaxRef.current = null;
    if (gid && commit !== null) {
      const v = commit.trim();
      patchGroup(gid, { name: v ? v : null });
    }
    setGroupRenaming(null);
    setGroupRenamingGid(null);
    groupRenamingGidRef.current = null;
    if (gid && restoreMax) patchGroup(gid, { maximized: restoreMax });
    // 取消改名同样要重估退化：临时撤下的退化态不能一直留着
    checkSplitWidthRef.current();
    applyPanesRef.current();
    fitTerminal();
  };
  const beginGroupRename = (gid: string, initial: string, source: "tab" | "chip" = "chip") => {
    const g = groupById(gid);
    // 胶囊只存在于当前可视组；标签条改名可针对非活动组（输入框在标签内，无需先切组）
    if (!g || (source === "chip" && g.main !== sidRef.current && g.second !== sidRef.current)) return;
    // 最大化/退化态不渲染分割条与胶囊——先把布局还原，否则改名框无处出现且状态残留。
    // 标签条改名（source="tab"）不需要胶囊可见，跳过这次布局重排。
    groupRenameRestoreMaxRef.current = source === "chip" ? g.maximized : null;
    if (source === "chip" && (g.maximized || splitDegradedRef.current)) {
      if (g.maximized) patchGroup(gid, { maximized: null });
      splitDegradedRef.current = false;
      setSplitDegraded(false);
      applyPanesRef.current();
      fitTerminal();
    }
    groupRenamingGidRef.current = gid;
    setGroupRenamingGid(gid);
    setGroupRenameSource(source);
    setGroupRenaming(initial);
  };
  const commitGroupRename = (value: string) => finishGroupRename(value);
  const cancelGroupRename = () => finishGroupRename(null);
  // —— 十五轮：标签拖拽排序；拖拽组合分屏轮起改 pointer 自定义拖拽 ——
  // 会话期内的显示顺序事实源；list_sessions 整表刷新（连接/断开触发）后仍按此序渲染。
  // 不入 vault（会话本不跨重启）。⌘1-9 / ⌘⇧[] 读同一数组，快捷键序=所见序。
  // 弃 HTML5 DnD 的原因：wry 为 onDragDropEvent（文件拖入上传）在 WebView2 HWND 上
  // RevokeDragDrop+RegisterDragDrop 换掉了系统 IDropTarget，页内 dragstart 走 OS 拖放
  // 循环根本发不起来——真机拖不动的根因；pointer 事件不进该循环，三端行为一致。
  // 手拖标签序存在 tab-state.ts 的 TabState（order），这里不再单开 ref
  // 拖拽源按条目 key 记（组标签=g:<gid>，会话标签=s:<sid>）——组标签是整体，不再有成员标签
  const [tabDragKey, setTabDragKey] = useState<string | null>(null);
  const tabDragRef = useRef<{
    key: string; sid: string; startX: number; startY: number; pointerId: number;
    srcEl: HTMLElement; active: boolean;
  } | null>(null);
  // 拖后随至的 click 不当「激活标签」：时间戳而非布尔，避免残留吞掉下一次真实点击
  const dragClickSupUntilRef = useRef(0);
  // 触屏长按标签 → 会话操作菜单（桌面右键的移动端等价物，见 touch.ts）
  const tabLongPress = useLongPress();
  // 触屏长按终端 → 选词 + 浮条（KI-052）。xterm 只有鼠标划选，触屏拿不到选区；
  // 计时器触发后同一指针的移动变成「扩选」，抬手保留选区与浮条。
  // down：手指是否仍按着——已触发的长按在浮条关闭前一直留着，靠它区分「还在按」与
  // 「浮条开着」（KI-134 的 contextmenu 守卫只管前者）。
  const touchPressRef = useRef<{
    pointerId: number; timer: number; fired: boolean; down: boolean;
    activeEl: HTMLElement | null;
    anchor: CellPos; x: number; y: number;
    sid: string; paneKey?: string;
    term: Terminal; screen: HTMLElement;
  } | null>(null);
  const cancelTabDrag = useCallback(() => {
    const d = tabDragRef.current;
    if (!d) return;
    tabDragRef.current = null;
    try {
      if (d.srcEl.hasPointerCapture(d.pointerId)) d.srcEl.releasePointerCapture(d.pointerId);
    } catch { /* 指针已释放 */ }
    setTabDragKey(null);
    setTabDropHint(null);
    setTermDropHint(null);
    document.body.classList.remove("tab-dragging");
  }, []);
  // 元素级 pointerup 的兜底：拖动中源标签被关闭/卸载时事件可能不再投递，
  // 光标与落点遮罩会残留到下一次 Esc。window 冒泡阶段监听——正常路径元素处理器
  // 已先清掉 tabDragRef，这里只收拾异常收尾（不执行落点）。
  useEffect(() => {
    if (!tabDragKey) return;
    const onUp = (e: PointerEvent) => {
      const d = tabDragRef.current;
      if (d && d.pointerId === e.pointerId) cancelTabDrag();
    };
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, [tabDragKey, cancelTabDrag]);
  // 源会话被 UI 外路径关闭（Agent/MCP close_session）时立即收尾，不等指针事件
  useEffect(() => {
    const d = tabDragRef.current;
    if (d && !sessions.some((s) => s.id === d.sid)) cancelTabDrag();
  }, [sessions, cancelTabDrag]);
  // Esc 取消标签拖拽：capture 阶段拦下，避免同时关掉其它浮层
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !tabDragRef.current?.active) return;
      e.preventDefault();
      e.stopPropagation();
      // 主 Esc 链同挂 window capture：同目标同阶段 stopPropagation 拦不住它
      e.stopImmediatePropagation();
      cancelTabDrag();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [cancelTabDrag]);
  const [tabDropHint, setTabDropHint] = useState<{ key: string; before: boolean } | null>(null);
  // 拖标签组合分屏：悬在 #term 上时的落点提示（l/r/t/b 象限；null=不在终端区）。
  // pointermove 高频触发——同值复用旧引用，避免整树重渲染（tabDropHint 同款守卫）
  const [termDropHint, setTermDropHint] = useState<"l" | "r" | "t" | "b" | null>(null);
  function applyTabOrder<T extends { id: string }>(list: T[]): T[] {
    const rank = flattenTabOrder(tabStateRef.current);
    if (!rank.length) return list;
    const pos = new Map(rank.map((id, i) => [id, i] as const));
    return [...list].sort((a, b) => (pos.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (pos.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }
  // 标签条目级重排：组标签整体移动——直接搬实体（顺序即标签条顺序），会话表随
  // applyTabOrder 重排；下一次渲染部署条目即按新顺序出。
  const reorderTabEntries = (fromKey: string, toKey: string, before: boolean) => {
    const st = tabStateRef.current;
    const keyOf = (e: (typeof st.tabs)[number]) => (e.kind === "session" ? `s:${e.ref}` : `g:${e.ref}`);
    const from = st.tabs.findIndex((e) => keyOf(e) === fromKey);
    const to = st.tabs.findIndex((e) => keyOf(e) === toKey);
    if (from < 0 || to < 0 || from === to) return;
    // v1 收纳区与关注区各自排序：跨区拖拽不改收纳状态（展开/收纳走分隔钮或菜单），
    // 免得一次拖动同时改顺序与归属
    const fromEnt = st.entries.find((x) => x.key === fromKey);
    const toEnt = st.entries.find((x) => x.key === toKey);
    if (!fromEnt || !toEnt || fromEnt.collapsed !== toEnt.collapsed) return;
    wsArmRef.current(); // 标签序是结构
    const [moved] = st.tabs.splice(from, 1);
    let to2 = st.tabs.findIndex((e) => keyOf(e) === toKey);
    if (!before) to2 += 1;
    st.tabs.splice(to2, 0, moved);
    setSessions(carrySessionsSnapAt(sessionsRef.current, applyTabOrder(sessionsRef.current)));
  };
  // R25 §185 宽度退化：每窗格至少 360 宽——空间不足时只呈现焦点窗格（另一个仍在
  // 当前分屏组中），加宽自动恢复；退化时显示一次可关闭的布局提示
  // 任务面板挤窄左右分屏时只改变呈现方向，不改工作区记录和下次新建偏好。
  const autoStackRef = useRef<string | null>(null);
  const [autoStack, setAutoStack] = useState<string | null>(null);
  const visibleSplit = splitPanes && autoStack === splitPanes.id
    ? { ...splitPanes, dir: "tb" as const } : splitPanes;
  const [splitDegraded, setSplitDegraded] = useState(false);
  const splitDegradedRef = useRef(false);
  const [splitHintOpen, setSplitHintOpen] = useState(false);
  // §185「显示一次」：关闭后本会话内不再重现（rev-r25 M1：与 README 主张对齐）
  const splitHintDismissedRef = useRef(false);
  // 远程 OSC 0/2 标题（T16）：按会话记录，显示在终端头部
  const [oscTitles, setOscTitles] = useState<Record<string, string>>({});
  const [hostsLoaded, setHostsLoaded] = useState(false);
  // list_hosts 最近一次失败（与 hostsLoaded 分开：失败也撤骨架，但主机栏给的是
  // 错误态 + 重试，而不是「还没有主机」的空态）
  const [hostsError, setHostsError] = useState(false);
  // 本地终端一等公民轮：本机 shell 探测清单（设置「本地 Shell」下拉 + 本机右键
  // 「用 … 新开」数据源）与默认选择 id（KV，空串=系统默认 $SHELL/PowerShell 回退）
  const [localShells, setLocalShells] = useState<LocalShell[]>([]);
  const [localShellId, setLocalShellId] = useState("");
  // 保留旧版启动偏好。仅显式选择恢复时允许自动重连远端。
  const [startupMode, setStartupMode] = useState<StartupMode>("ask");
  // i18n 轮：界面语言（App state——变化触发全树重渲染，渲染期 t() 重读模块态；
  // 初值取 t() 模块初值（localStorage），真实域 KV 装载后以此为准覆盖。
  // changeLocale 在 persistSetting 声明之后——deps 数组渲染期求值，先声明会 TDZ）
  // R20（C8 消费）：收藏/最近元数据 + 标签筛选 chip
  const [hostMeta, setHostMeta] = useState<HostMeta[]>([]);
  const [rawRecents, setRecents] = useState<RecentHost[]>([]);
  const recents = useMemo(() => rawRecents.map(h =>
    h.host_id === "local" ? { ...h, host_name: localName } : h), [rawRecents, localName]);
  // 本轮：最近连接右键「从最近连接隐藏」——纯前端偏好（后端列表由 sessions 表
  // 派生，删行会伤会话历史语义）；重连该主机时自动恢复显示
  const [recentsHidden, setRecentsHidden] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("ui.recentsHidden") ?? "[]") as string[]; } catch { return []; }
  });
  const setRecentHidden = (hostId: string, hidden: boolean) => {
    setRecentsHidden((prev) => {
      if (prev.includes(hostId) === hidden) return prev;
      const next = hidden ? [...prev, hostId] : prev.filter((x) => x !== hostId);
      try { localStorage.setItem("ui.recentsHidden", JSON.stringify(next)); } catch { /* 隐私模式忽略 */ }
      return next;
    });
    // 隐藏行立即消失且只能靠再连一次恢复——给一次可撤销的提示，误点有退路
    if (hidden) {
      pushToast("info", t("已从最近连接隐藏——重新连接该主机会自动恢复显示"), {
        label: t("撤销"), title: t("把它恢复到最近连接列表"), run: () => setRecentHidden(hostId, false),
      });
    }
  };
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  // 当前会话工作目录（session_cwd，shell 集成上报）：按 { sid, cwd } 存放，供 SFTP
  // 首载链、定位到终端目录与拖拽上传预填目录使用。
  const [sessionCwd, setSessionCwd] = useState<{ sid: string; cwd: string | null } | null>(null);
  const sessionCwdRef = useRef<string | null>(null);
  useEffect(() => { sessionCwdRef.current = sessionCwd?.sid === sid ? sessionCwd.cwd : null; }, [sessionCwd, sid]);
  // 连接状态机：null=空闲；连接中显示主机名；失败显示错误
  // R23（C1 消费）：attempt 真值表——begin_connection 返回 attempt_id，
  // 相位经 connection-event（真实）/connection_status 轮询（demo）推进；
  // §280 语义不变：connectingIds 由 attempt 派生（按主机隔离）
  const [attempts, setAttempts] = useState<Record<string, { attemptId: string; startedAt: number; hostId: string; phase: AttemptPhase; error: ErrorPayload | null }>>({});
  const attemptsRef = useRef(attempts);
  attemptsRef.current = attempts;
  // attempt_id → host_id（ConnectionEvent 不带 host_id，begin_connection 应答补齐）
  const attemptHostRef = useRef<Map<string, string>>(new Map());
  // 终态事件先于 waiter 到达的缓冲 + 等待者登记（waitForAttempt）
  const attemptFinalRef = useRef<Map<string, AttemptInfo>>(new Map());
  const attemptWaitersRef = useRef<Map<string, (i: AttemptInfo) => void>>(new Map());
  const TERMINAL_PHASES: AttemptPhase[] = ["Ready", "Failed", "Cancelled", "CancelCloseFailed"];
  const settleAttempt = useCallback((info: AttemptInfo) => {
    attemptHostRef.current.set(info.attempt_id, info.host_id);
    if (TERMINAL_PHASES.includes(info.phase)) {
      attemptFinalRef.current.set(info.attempt_id, info);
      setAttempts((s) => {
        if (!(info.attempt_id in s)) return s;
        const n = { ...s };
        delete n[info.attempt_id];
        return n;
      });
      const w = attemptWaitersRef.current.get(info.attempt_id);
      if (w) {
        attemptWaitersRef.current.delete(info.attempt_id);
        attemptFinalRef.current.delete(info.attempt_id);
        w(info);
      }
    } else {
      const now = Date.now();
      setAttempts((s) => ({ ...s, [info.attempt_id]: {
        attemptId: info.attempt_id, startedAt: s[info.attempt_id]?.startedAt ?? now,
        hostId: info.host_id, phase: info.phase, error: info.error,
      } }));
    }
  }, []);
  // §280：连接中按主机隔离（派生自 attempt，真实相位驱动）
  const connectingIds = useMemo(() => new Set(Object.values(attempts).map((a) => a.hostId)), [attempts]);
  const hostAttempt = (hostId: string) => Object.values(attempts).find((a) => a.hostId === hostId) ?? null;
  // 等待 attempt 终态：事件先行则吃缓冲，否则由事件/轮询路径唤醒
  const waitForAttempt = useCallback((attemptId: string) => new Promise<AttemptInfo>((resolve) => {
    const b = attemptFinalRef.current.get(attemptId);
    if (b) {
      attemptFinalRef.current.delete(attemptId);
      resolve(b);
      return;
    }
    attemptWaitersRef.current.set(attemptId, resolve);
  }), []);
  // 相位中文 phaseText 已提升 app-data.ts（仅主机栏连接钮使用）
  // R21（§6.3）：焦点代际——用户导航（attach/开浮层）或离开窗口都会推进；
  // 连接完成时仅当代际未变且窗口前台才落终端焦点，后台完成只更新标签态不抢焦点。
  // R23 消费 C1 事件后在此基础上深化（attempt 级 current-selection 判定）
  const focusGenRef = useRef(0);
  // R21 设置 → 凭据基础管理：凭据列表 + 引用检查删除
  const [identities, setIdentities] = useState<IdentityMeta[]>([]);
  const [credErr, setCredErr] = useState<string | null>(null);
  const [connError, setConnError] = useState<{ title: string; detail: string } | null>(null);
  const [hostKeyQueue, setHostKeyQueue] = useState<PendingHostKey[]>([]);
  const [showAddHost, setShowAddHost] = useState(false);
  // 十七轮「快速连接」：不存主机一次性建连（内存态，重启即失）
  const [showQuickConnect, setShowQuickConnect] = useState(false);
  const quickDestination = useRef("");
  useEffect(() => { if (!showQuickConnect) quickDestination.current = ""; }, [showQuickConnect]);
  // 快速连接在途：取消/✕/Esc 必须真的中止 attempt（此前只关弹窗，慢主机数秒后
  // 仍会冒出「已连接」标签）。draft 建连的真实 host id 是 quick-demo-NNNN /
  // quick-<uuid>，不能按 hostId 在 attempts 里查——记下 attempt_id 才能取消。
  const quickConnectingRef = useRef(false);
  const quickAttemptRef = useRef<string | null>(null);
  // 「提交后 begin_connection_draft 尚未应答就被关窗」的取消意图：应答回来再补取消
  const quickCancelRequestedRef = useRef(false);
  const noteQuickConnecting = useCallback((b: boolean) => { quickConnectingRef.current = b; }, []);
  // 建连同主机在途锁：connectingIds 要等 begin_connection 应答才更新，本机默认
  // new_session:true 又绕过核心幂等——双击本机卡/连接钮会在应答前发出两次建连。
  // 入口同步写、finally 清；只挡并发在途，串行两次点击（含用指定 shell 新开）不受影响。
  const pendingHostsRef = useRef<Set<string>>(new Set());
  // 十九轮：命令面板（⌘K / Ctrl+K / 工具栏按钮）
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [editingHost, setEditingHost] = useState<Host | null>(null);
  // C7（DF7.4 转手工表单）：导入面板把不可直接导入的条目预填进连接表单（upsert_host，零新命令）
  const [prefillEntry, setPrefillEntry] = useState<SshConfigPreview | null>(null);
  const [lastFailed, setLastFailed] = useState<string | null>(null);
  // AppShell（R12→R15）：主机栏开关/宽度。初值仍读 localStorage（首帧同步），
  // blob（ui.v2.workspace）加载后覆盖为事实源——见下方 C8 工作区 effect
  const [hostbarOpen, setHostbarOpen] = useState(() => {
    try { return localStorage.getItem("ui.hostbar") !== "0"; } catch { return true; }
  });
  const [hostbarWidth, setHostbarWidth] = useState(() => {
    try {
      const v = Number.parseInt(localStorage.getItem("ui.hostbar_w") ?? "", 10);
      return Number.isFinite(v) ? Math.min(300, Math.max(200, v)) : 224;
    } catch { return 224; }
  });
  // 监控大屏（大屏轮）：活动栏入口，多服务器资源监控（CPU/内存/网络 +
  // Ascend NPU）。与主机栏互斥，持久键 ui.monitorbar。呈现为盖住
  // 主区的整幅大屏（绝对定位覆盖层，终端不卸载）。
  const [monitorOpen, setMonitorOpen] = useState(() => {
    if (isMobilePlatform()) return false;
    try { return localStorage.getItem("ui.monitorbar") === "1"; } catch { return false; }
  });
  // 采样暂停（store 单例持真值，React 只镜像按钮态）：持久键与监控条的区分开，
  // 两个面板语义独立（监控条暂停≠面板暂停）
  const [monitorPaused, setMonitorPaused] = useState(isMonitorPaused);
  // 采集开关（开关轮）：通用/NPU 两路独立 opt-in，localStorage 持久——开了就
  // 后台持续采（关大屏不中断，store 的 syncMonitorTargets 自持链条），全关零
  // 开销。与 store 初值同源同读（都读 tinyssh.monGeneral/monNpu），双向一致
  const [monGeneral, setMonGeneral] = useState(() => {
    try { return localStorage.getItem("tinyssh.monGeneral") === "1"; } catch { return false; }
  });
  const [monNpu, setMonNpu] = useState(() => {
    try { return localStorage.getItem("tinyssh.monNpu") === "1"; } catch { return false; }
  });
  const [hostQuery, setHostQuery] = useState("");
  // 五轮架构（逐键全树重渲染根治）：主机搜索改非受控 + 150ms 防抖——此前每键
  // setHostQuery 都触发整棵 App 树 reconcile。键入即时上屏（原生 DOM），过滤值
  // 150ms 后落地；Enter 直达读输入框实时值重算，不信渲染闭包里的滞后过滤结果。
  const hostSearchRef = useRef<HTMLInputElement | null>(null);
  const hostDebounceRef = useRef(0);
  useEffect(() => () => { if (hostDebounceRef.current) window.clearTimeout(hostDebounceRef.current); }, []);
  // 右侧任务面板：一次只呈现文件 / 转发 / 命令块之一，缺省关闭
  const [rightPanel, setRightPanel] = useState<null | "files" | "forwards" | "blocks">(null);
  // 面板宽度（用户反馈固定 384 读文件/日志太窄）：左缘抓手拖动，320–560 档；
  // 落 localStorage（同 hostbar/agentbar 宽度的做法，workspace blob 只管开合）。
  const [taskPanelW, setTaskPanelW] = useState(() => {
    try {
      const v = Number.parseInt(localStorage.getItem("ui.taskpanel_w") ?? "", 10);
      return Number.isFinite(v) ? Math.min(560, Math.max(320, v)) : 384;
    } catch { return 384; }
  });
  const [toolsOpen, setToolsOpen] = useState(false);
  const [tabsMenuOpen, setTabsMenuOpen] = useState(false);
  const [attentionOnly, setAttentionOnly] = useState(false);
  useEffect(() => { if (!tabsMenuOpen) setAttentionOnly(false); }, [tabsMenuOpen]);
  // 专注模式小工具栏（用户反馈：连接现有主机与文件是最常用两件事）：
  // 会话工具栏与 .tabbar-admin 在专注态整体隐藏，这里用标签条右侧的紧凑入口补位。
  const [focusHostMenu, setFocusHostMenu] = useState(false);
  const [winW, setWinW] = useState(() => window.innerWidth);
  // 专注模式（F11）：标题栏/主机栏/会话工具栏/状态条全让位 + 系统级全屏，标签条
  // 变 overlay（藏态留 6px 抓手，hover/钉住态滑出）。初值读 localStorage 同步恢复
  // chrome 态（首帧无闪烁，同 zoom.ts 的理由——KV 异步会闪一帧满 chrome）；
  // 系统全屏由首帧 effect 补投。显隐全走 CSS：退出后各区域原样恢复，状态零破坏。
  const [focusMode, setFocusMode] = useState(() => {
    try { return localStorage.getItem("ui.focus") === "1"; } catch { return false; }
  });
  // 专注模式标签条形态（用户反馈二轮「能否保持常驻」）：默认常驻——标签条像常态一样
  // 在流内显示，多标签环境感知（很多用户习惯常驻）；可选自动隐藏（v1 行为：藏条 +
  // 顶缘迷你浮标）。localStorage 记档键 ui.zenStrip，与 zoom 同理首帧同步读。
  const [zenStripAuto, setZenStripAuto] = useState(() => {
    try { return localStorage.getItem("ui.zenStrip") === "auto"; } catch { return false; }
  });
  const setZenStrip = useCallback((auto: boolean) => {
    setZenStripAuto(auto);
    try { localStorage.setItem("ui.zenStrip", auto ? "auto" : "pin"); } catch { /* 隐私模式忽略 */ }
  }, []);
  const zenStripAutoRef = useRef(zenStripAuto);
  zenStripAutoRef.current = zenStripAuto;
  // 专注模式底部资源条（用户反馈 #21）：默认保留——专注态把 chrome 全让位后，
  // 仍需要一眼看到远端 CPU/内存/网络；设置里可关。localStorage 同步读，首帧
  // 即定（与 ui.focus/ui.zenStrip 同工艺），缺省=开。
  const [focusMetrics, setFocusMetrics] = useState(() => {
    try { return localStorage.getItem("ui.focusMetrics") !== "0"; } catch { return true; }
  });
  const changeFocusMetrics = useCallback((on: boolean) => {
    setFocusMetrics(on);
    try { localStorage.setItem("ui.focusMetrics", on ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
  }, []);
  // 移动端自动横屏（GitHub #45）：系统旋转锁打开时也按物理朝向转屏。缺省=开
  // （用户明确要「哪怕没开旋转也能转」），设置里可关；原生侧不落盘，启动时由
  // 下面的 effect 重放。非移动平台不调用（桌面窗口没这个语义）。
  const [autoRotate, setAutoRotate] = useState(() => {
    try { return localStorage.getItem("ui.autoRotate") !== "0"; } catch { return true; }
  });
  const changeAutoRotate = useCallback((on: boolean) => {
    setAutoRotate(on);
    try { localStorage.setItem("ui.autoRotate", on ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
  }, []);
  useEffect(() => {
    if (!inTauri || !isMobilePlatform()) return;
    // 失败静默：原生壳没跟上（旧 APK）时只是没有自动横屏，不该弹错误。
    void invoke("set_auto_orientation", { enabled: autoRotate }).catch(() => {});
  }, [autoRotate]);
  // 桌面端助力球（#40 延伸）：手机经 ToDesk 等远程桌面触控控制本机时需要同一颗
  // 球，但远控注入的是鼠标事件——touch 探测、pointer:coarse 都不可靠，走确定性
  // 开关（设置 → 外观「在桌面端显示助力球」），持久化 ui.assistBall，默认关。
  // 移动端不受此开关影响（始终常显）；面板内容两端一致（「标签与工具栏」除外）。
  const [desktopAssist, setDesktopAssist] = useState(() => {
    try { return localStorage.getItem("ui.assistBall") === "1"; } catch { return false; }
  });
  const changeDesktopAssist = useCallback((on: boolean) => {
    setDesktopAssist(on);
    try { localStorage.setItem("ui.assistBall", on ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
  }, []);
  // 球大小三档（小/中/大 → 32/40/52px）：--assist-ball-size 落 documentElement
  // （ui-scale.ts 同款变量通道），持久化 localStorage（设备级偏好，与开关同域）。
  const [assistBallSize, setAssistBallSize] = useState<AssistBallSize>(() => {
    try {
      const v = localStorage.getItem("ui.assistBallSize");
      return v === "s" || v === "l" ? v : "m";
    } catch { return "m"; }
  });
  useEffect(() => {
    document.documentElement.style.setProperty("--assist-ball-size", `${ASSIST_BALL_SIZES[assistBallSize]}px`);
  }, [assistBallSize]);
  const changeAssistBallSize = useCallback((s: AssistBallSize) => {
    setAssistBallSize(s);
    try { localStorage.setItem("ui.assistBallSize", s); } catch { /* 隐私模式忽略 */ }
  }, []);
  // 球位（拖动 + 边缘吸附后落位）：像素坐标锚 workspace 容器；存储损坏/负值退
  // 回默认锚（CSS right/bottom），由 AssistBall 挂载后钳制越界。
  const [assistBallPos, setAssistBallPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const raw = localStorage.getItem("ui.assistBallPos");
      if (!raw) return null;
      const p = JSON.parse(raw) as { x?: unknown; y?: unknown };
      if (typeof p.x !== "number" || typeof p.y !== "number" || p.x < 0 || p.y < 0) return null;
      return { x: p.x, y: p.y };
    } catch { return null; }
  });
  const changeAssistBallPos = useCallback((p: { x: number; y: number }) => {
    setAssistBallPos(p);
    try { localStorage.setItem("ui.assistBallPos", JSON.stringify(p)); } catch { /* 隐私模式忽略 */ }
  }, []);
  // 原生全屏态（专注模式的真实前提）：focusMode 会隐藏 38px 标题区，而 macOS
  // titleBarStyle=Overlay 的红绿灯是系统悬浮钮，不由 HTML 隐藏——专注态若没真正
  // 全屏（启动恢复被系统拒绝、用户从绿灯/Ctrl⌘F/Esc 退出全屏），三个圆钮会压在
  // 标签条/终端首行上。跟踪 isFullscreen：非全屏的专注态收回 chrome；过渡期由
  // focus-windowed 类给标签条留出 84px 红绿灯安全区（见 styles.css）。
  const [nativeFullscreen, setNativeFullscreen] = useState(false);
  const nativeFullscreenRef = useRef(false);
  const focusModeRef = useRef(focusMode);
  focusModeRef.current = focusMode;
  const focusFsIntentRef = useRef<{ at: number; want: boolean } | null>(null);
  const syncNativeFullscreen = useCallback((fs: boolean) => {
    if (nativeFullscreenRef.current === fs) return;
    nativeFullscreenRef.current = fs;
    setNativeFullscreen(fs);
  }, []);
  // R13 统一分发：keymap 解析（actions.ts）与执行分离；ref 持有最新执行器，
  // 捕获层 effect 与 xterm 键处理器都经它走同一条路。modal/主机栏开合同步 ref。
  const dispatchRef = useRef<(a: AppAction) => boolean>(() => false);
  const modalRef = useRef(false);
  const notificationTarget = useNotificationTarget(sessions, id => {
    const expired = () => pushToast("info", t("原会话已关闭或连接已变化，未切换标签"));
    if (!id) return expired();
    if (modalRef.current) return pushToast("info", t("请先完成当前操作，再从等待关注查看会话"));
    void attachSessionRef.current(id).catch(expired);
  });
  const commandEpoch = useRef(new WeakMap<Terminal, number>());
  // 排除「视图型覆盖层」（监控大屏 / tmux 墙）后的对话框模态：这两者是可被设置
  // 面板盖住的视图（55-58 家族刻意排在设置之下），不能挡住 rail 设置钮
  const dialogModalRef = useRef(false);
  const hostbarOpenRef = useRef(hostbarOpen);
  hostbarOpenRef.current = hostbarOpen;
  const hostbarWidthRef = useRef(hostbarWidth);
  hostbarWidthRef.current = hostbarWidth;

  // 专注模式切换（F11 / 标签条按钮 / 命令面板同一入口）：chrome 态同步落 localStorage；
  // 系统全屏走 Tauri setFullscreen（capability core:window:allow-set-fullscreen）。
  // invoke 失败回滚内存档位与落盘——窗口没动，回滚才有下次切换从真状态起算（同 zoom.ts）；
  // 典型失败面：dev 前端配旧二进制（无新 capability）。进入提示只给本运行第一次，
  // F11 连切不反复轰炸。demo（浏览器）不劫持 F11，面板/按钮只切 chrome 不动全屏。
  const focusHintShownRef = useRef(false);
  // 退出专注时紧凑菜单按钮会随 focusMode 卸载，焦点会落到 body；ref 间接引用
  // 下方的 focusTermFor，退出后把焦点还给该标签上次落焦的终端/格子。
  const focusTermForRef = useRef<(sid: string) => void>(() => {});
  const applyFocus = useCallback((on: boolean, announce = true, opts?: { syncWindow?: boolean }) => {
    // syncWindow=false：系统侧已经/正在离开全屏（绿灯、Esc、启动恢复失败），只收
    // chrome，不再反向调用 setFullscreen——否则会把用户刚退出的窗口又推进全屏。
    const syncWindow = opts?.syncWindow !== false;
    if (syncWindow) focusFsIntentRef.current = { at: performance.now(), want: on };
    setFocusMode(on);
    // 移动端专注态默认收标签条/工具栏（#45）；进出专注都从「收起」重新开始，
    // 不把上一次「唤出」的状态带进新一段专注。
    setMobileChrome(false);
    if (!on) {
      setFocusHostMenu(false); // 退出专注：紧凑连接菜单没有宿主了
      requestAnimationFrame(() => {
        const sid = sidRef.current;
        if (sid) focusTermForRef.current(sid);
      });
    }
    try { localStorage.setItem("ui.focus", on ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
    if (!inTauri) {
      // 七轮 B7-5：demo 域 F11 归浏览器（native 门控），退出靠顶部「退出专注」钮——
      // 原提示只说不切全屏、不说怎么退，补一句出口（native 分支文案不变）
      if (announce) pushToast("info", on ? t("已进入专注模式（浏览器演示不切系统全屏）· 点右上角专注图标返回") : t("已退出专注模式"));
      return;
    }
    if (isMobilePlatform()) {
      // Android/iOS 没有窗口全屏：Tauri window 插件在移动端不初始化，
      // getCurrentWindow() 直接抛「Plugin window not initialized」——0.12.16
      // 模拟器实测点专注钮每点必报「专注模式切换失败」。移动端专注 = 只收 chrome
      // （标题栏/主机栏/工具栏/底部导航让位），退出仍是同一颗标签条专注图标。
      if (!syncWindow) return;
      if (announce) pushToast("info", on ? t("已进入专注模式") : t("已退出专注模式"));
      return;
    }
    if (!syncWindow) return;
    getCurrentWindow().setFullscreen(on)
      .then(() => {
        // macOS 原生全屏是动画过渡：延迟探测校准真实态（onResized 的判定同基准）
        setTimeout(() => {
          void getCurrentWindow().isFullscreen()
            .then((fs) => syncNativeFullscreen(fs))
            .catch(() => {});
        }, 600);
        if (announce && on && !focusHintShownRef.current) {
          focusHintShownRef.current = true;
          pushToast("info", zenStripAutoRef.current
            ? t("专注模式：{0} 退出 · 鼠标移到顶部唤出标签", FOCUS_KEY_LABEL)
            : t("专注模式：{0} 退出 · 标签条常驻（{1} 可切自动隐藏）", FOCUS_KEY_LABEL, formatBinding(keymapRef.current.palette, isMacPlatform())));
        }
      })
      .catch((e) => {
        setFocusMode(!on);
        try { localStorage.setItem("ui.focus", on ? "0" : "1"); } catch { /* 忽略 */ }
        pushToast("err", t("专注模式切换失败：{0}", errMsg(e).slice(0, 80)));
      });
  }, [pushToast, syncNativeFullscreen]);

  // 原生全屏跟踪：专注模式的前提是全屏，但用户可用绿灯/Ctrl⌘F/Esc 在系统层退出。
  // 非全屏的专注态立即收回 chrome（红绿灯会压在标签条/终端上），而不是留下一个
  // 「专注模式但非全屏」的半态。刚发起切换的 2s 是系统动画/启动补投窗口，不据此
  // 回滚；Windows/Linux 无红绿灯，但同一语义（专注=全屏）一并成立。
  useEffect(() => {
    if (!inTauri || isMobilePlatform()) return; // 移动端没有窗口全屏（见 applyFocus）
    const win = getCurrentWindow();
    let alive = true;
    let un: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastFs: boolean | null = null;
    const probe = () => {
      void win.isFullscreen().then((fs) => {
        if (!alive) return;
        // 原生全屏进出（不是 DOM fullscreenchange）是字形图集自愈的可靠时机：
        // 系统层重排了图层，重画一次代价小、用户预期内。
        if (lastFs !== null && lastFs !== fs) repaintAllRef.current();
        lastFs = fs;
        syncNativeFullscreen(fs);
        if (fs || !focusModeRef.current) return;
        const intent = focusFsIntentRef.current;
        if (intent && performance.now() - intent.at < 2000) return;
        applyFocus(false, false, { syncWindow: false });
      }).catch(() => {});
    };
    // 拖窗/缩放期间 onResized 逐 tick 触发——300ms 防抖，语义同 WinControls。
    const probeSoon = () => { if (timer) clearTimeout(timer); timer = setTimeout(probe, 300); };
    probe();
    win.onResized(() => probeSoon())
      .then((f) => { un = () => { try { void f(); } catch { /* 已卸载 */ } }; })
      .catch(() => {});
    return () => { alive = false; un?.(); if (timer) clearTimeout(timer); };
  }, [applyFocus, syncNativeFullscreen]);

  // 启动恢复：chrome 态已由 useState 初值同步恢复；系统全屏在首帧后补投（invoke
  // 异步，可能闪一帧任务栏——与缩放首帧权衡同理）。恢复给一次性轻提示，用户重开
  // 窗口时不必回想「怎么退出去」。补投失败或系统拒绝全屏时必须回滚 chrome——否则
  // 会停在「专注模式但非全屏」，红绿灯直接压在标签条上（用户截图实测）。
  useEffect(() => {
    if (!inTauri || isMobilePlatform()) return; // 移动端专注态只收 chrome，不补投全屏
    const win = getCurrentWindow();
    let on = false;
    try { on = localStorage.getItem("ui.focus") === "1"; } catch { /* 忽略 */ }
    if (!on) {
      void win.isFullscreen().then(syncNativeFullscreen).catch(() => {});
      return;
    }
    focusFsIntentRef.current = { at: performance.now(), want: true };
    const rollback = () => {
      setFocusMode(false);
      try { localStorage.setItem("ui.focus", "0"); } catch { /* 忽略 */ }
    };
    win.setFullscreen(true)
      .then(() => {
        // 系统可能忽略/延迟全屏请求：动画结束后复核，没进全屏就回滚 chrome。
        // 成功提示也放到复核之后，避免先报「已恢复」再报「已退出」自相矛盾。
        setTimeout(() => {
          void win.isFullscreen().then((fs) => {
            syncNativeFullscreen(fs);
            if (fs) {
              pushToast("info", t("已恢复专注模式 · {0} 退出", FOCUS_KEY_LABEL));
              return;
            }
            rollback();
            pushToast("info", t("未能恢复全屏，已退出专注模式"));
          }).catch(() => {
            // 探测失败（IPC 瞬断）不等于全屏失败：保持现状，按成功提示
            pushToast("info", t("已恢复专注模式 · F11 退出"));
          });
        }, 700);
      })
      .catch(() => {
        rollback();
        pushToast("err", t("未能恢复专注模式（系统全屏不可用）"));
      });
    // 仅首帧：focusMode 后续变化都走 applyFocus，此处不依赖它
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshLists = useCallback(async () => {
    try {
      // UX 八轮：先取数后 setState——结构无变化时复用旧引用（sameShape），
      // 3s 轮询数据没变则整树与下游 effect 全部静默，不再每轮空转。
      // 七轮：六个查询原本串行 await（每 3s 六趟往返），彼此无依赖——并成一批，
      // 空闲空转从「六趟之和」压到「最慢一趟」；任一失败仍整体抛出（行为不变）
      const snapAt = performance.now();
      const [sessionsRaw, nextHosts, nextMeta, nextRecents] = await Promise.all([
        (invoke("list_sessions") as Promise<SessionInfo[]>).catch(() => null),
        (invoke("list_hosts") as Promise<Host[]>).catch(() => null),
        // R20：收藏/最近元数据（失败不阻断列表——空 meta 即全部视为未收藏）
        invoke("list_host_metadata").then((v) => v as HostMeta[]).catch(() => null),
        invoke("list_recent_hosts").then((v) => v as RecentHost[]).catch(() => null),
      ]);
      if (sessionsRaw) {
        const nextSessions = applyTabOrder(sessionsRaw);
        // 快照起点跟这份数组一起落账（请求起点是保守值：数据可能是请求发出后片刻的
        // 状态，但不会早于起点；消费方见 applyPanes 的 bornAt 守卫）。
        sessionsSnapAtRef.current.set(nextSessions, snapAt);
        setSessions((prev) => sameShape(prev, nextSessions));
      }
      if (nextHosts) {
        setHosts((prev) => sameShape(prev, nextHosts));
        setHostsError(false);
      } else {
        // 单查询降级：失败不阻断其他列表，但主机栏必须如实呈现错误态（可重试）
        setHostsError(true);
      }
      if (nextMeta) setHostMeta((prev) => sameShape(prev, nextMeta));
      if (nextRecents) setRecents((prev) => sameShape(prev, nextRecents));
      setHostsLoaded(true); // §5.6：首载完成后 skeleton 才撤
    } catch {
      // 审核低-5：首载失败也必须撤骨架给出空态出口（否则永久骨架 + 未处理 rejection）；
      // 3s 轮询自愈，错误不逐条打扰（连接类失败另有常驻横幅）
      setHostsLoaded(true);
    }
  }, []);
  const refreshListsRef = useRef(refreshLists);
  refreshListsRef.current = refreshLists;

  // R41（§6.6「保留主机/会话身份」）：累积 sid→主机名。会话关闭后从 sessions 消失，
  // 但它的记录还要能标出「当时是哪台主机」——故只增不删，查不到时如实显示短 id。
  useEffect(() => {
    setSessionIdent((prev) => {
      let next: Map<string, string> | null = null;
      for (const s of sessions) {
        if (!prev.has(s.id)) {
          if (!next) next = new Map(prev);
          next.set(s.id, s.host_name);
        }
      }
      return next ?? prev;
    });
  }, [sessions]);

  // R41（§6.6/S09）连接详情：**独立可关闭对话框**。取的是后端连接时身份快照，
  // 不按 host_id 回查现配置——主机改过名/改过址，详情仍显示连接当时的值（§6.1）。
  const openSessionDetail = useCallback(async (s: SessionInfo | null | undefined) => {
    const sid = s?.id ?? null;
    if (!sid) { setDetailErr(t("未接入会话——连接主机后可在「工具 → 连接详情」查看")); setDetail(null); setDetailSid(null); return; }
    setDetailSid(sid); setDetail(null); setDetailErr(null);
    try {
      const d = await invoke("session_detail", { sid });
      if (sidRef.current !== sid) return; // 过期响应丢弃，防跨会话串台
      setDetail(d);
    } catch (e) {
      if (sidRef.current !== sid) return;
      setDetailErr(friendlyError(e));
    }
  }, []);

  const enableIntegration = useRef<(host: Host, sid: string) => Promise<void>>(async () => {});
  const restoreStreams = useRef(new Set<string>());
  const [streamOnReady, setStreamOnReady] = useState<string | null>(null);
  const missingMarkers = useCallback((id: string, setting?: boolean) => {
    const session = sessionsRef.current.find(s => s.id === id);
    if (!session || session.kind !== "ssh" || session.persistent) {
      pushToast("info", t("未检测到命令标记，已保留经典终端"));
      return;
    }
    const host = hosts.find(h => h.id === session.host_id);
    if (host && setting === false && !host.shell_integration) {
      pushToast("info", t("此主机未启用 Shell 集成。开启后将新建连接，保留当前终端。"), {
        quick: { label: t("开启并新建连接"), run: () => void enableIntegration.current(host, id) },
        label: t("编辑主机…"), title: host.name,
        run: async () => {
          if (sidRef.current !== id || document.querySelector(".hk-mask")) return;
          const latest = await invoke("list_hosts").catch(() => []);
          const target = latest.find(h => h.id === host.id);
          if (!target || sidRef.current !== id || document.querySelector(".hk-mask")) return;
          setShowImport(false); setPrefillEntry(null); setEditingHost(target); setShowAddHost(true);
        },
      }, 12000);
    } else if (host?.shell_integration && setting === false) {
      pushToast("info", t("Shell 集成已开启，请新建连接后再切换流式视图。"), undefined, 6500);
    } else {
      pushToast("info", t("未检测到命令标记。请等待提示符出现后重试，或使用支持 Shell 集成的 Bash、Zsh、Fish。"), undefined, 8000);
    }
  }, [hosts, pushToast]);
  const streamSearchRef = useRef<(() => void) | null>(null);
  const { modes: consoleModes, activeConsoleMode, streamAltScreen, streamDrafts, marked, blocksActivityRef,
    blocksList, blocksBusy, blocksErr, loadBlocks, toggleConsoleMode, switchClassic,
  } = useSessionConsole(sid, sessions, termsRef, rightPanel === "blocks", !!splitPanes, pushToast, missingMarkers);
  // 流式提交通过命令接口发送。切换时也要清空原始按键/粘贴的广播目标。
  useLayoutEffect(() => {
    if (activeConsoleMode !== "stream" || streamAltScreen || splitPanes) return;
    if (!broadcastOpen && broadcastTargets.length === 0) return;
    setBroadcastOpen(false);
    clearBroadcast();
    pushToast("info", t("流式视图仅向当前会话发送输入，广播已关闭。请切到经典终端使用广播。"));
  }, [activeConsoleMode, streamAltScreen, splitPanes, broadcastOpen, broadcastTargets.length, clearBroadcast, pushToast]);
  useEffect(() => {
    if (!sid || activeConsoleMode !== "stream") return;
    const term = termsRef.current.get(sid)?.term;
    if (term?.options.vtExtensions?.kittyKeyboard) setExtendedKeys(term, false);
  }, [sid, activeConsoleMode]);
  useEffect(() => {
    if (sid && !splitPanes && !assembling && restoreStreams.current.has(sid) && streamOnReady !== sid) {
      setStreamOnReady(sid);
      return;
    }
    if (!streamOnReady) return;
    if (sid !== streamOnReady || splitPanes) { setStreamOnReady(null); return; }
    // 只等待这次用户明确发起的新连接，收到真实命令标记后再切换。
    let stopped = false;
    let timer: number;
    let tries = 0;
    const check = async () => {
      const term = termsRef.current.get(streamOnReady)?.term;
      const ready = term && (marked.current.has(term) ||
        (await invoke("shell_capability", { sid: streamOnReady }).catch(() => null))?.integration_present);
      if (stopped) return;
      if (ready && term) {
        restoreStreams.current.delete(streamOnReady);
        setStreamOnReady(null);
        marked.current.add(term);
        if (activeConsoleMode !== "stream") void loadBlocks(true);
      } else if (++tries >= 10) {
        restoreStreams.current.delete(streamOnReady);
        setStreamOnReady(null);
        pushToast("info", t("未检测到命令标记，已保留经典终端"));
      } else timer = window.setTimeout(check, 400);
    };
    void check();
    return () => { stopped = true; clearTimeout(timer); };
  }, [assembling, streamOnReady, sid, splitPanes, marked, activeConsoleMode, loadBlocks, pushToast]);
  // 2.0 远端存活持久会话稳定身份清单（仅稳定 RemoteSessionRef，绝不含 lease/token）
  const retention = useSessionRetention(pushToast);
  const { preferred: preferredHosts } = retention;
  const [startupConfigured, setStartupConfigured] = useState(false);
  const [persistentRefs, setPersistentRefs] = useState<RemoteSessionRef[]>([]);
  const [persistentModal, setPersistentModal] = useState<{
    sid: string;
    hostId: string;
    hostName: string;
    targetArch: string;
    targetVersion?: string;
    installedVersion?: string;
    versionState?: import("./adapter/wire").RemoteDaemonProbe["version_state"];
    installed: boolean;
    supported: boolean;
    detail: string | null;
    bundleDir: string;
    statusMessage: string | null;
    errorMessage?: string | null;
    busy: boolean;
    restartPending?: boolean;
    refreshNonce?: number;
  } | null>(null);
  const helperOpInFlightRef = useRef(false);
  const [persistentResumeBySid, setPersistentResumeBySid] = useState<
    Record<string, import("./adapter/wire").PersistentResumeReport>
  >({});
  const refRevision = useRef(0);
  const refreshPersistentRefs = useCallback(async () => {
    const token = ++refRevision.current;
    const rows = await invoke("list_persistent_refs").catch(() => null);
    if (token === refRevision.current && Array.isArray(rows)) setPersistentRefs(rows);
  }, []);
  useEffect(() => { void refreshPersistentRefs(); }, [sid, refreshPersistentRefs]);
  const probeHostId = !sid && workspaceHost && workspaceHost.id !== "local" ? workspaceHost.id : null;
  const remotePersistent = useRemotePersistentSync(sessions, persistentRefs, retention.muted, refreshPersistentRefs, probeHostId);
  const checkRemotePersistentForHost = useCallback(async (host: Host) => {
    if (host.id === "local") return;
    try {
      const rows = await remotePersistent.probeHost(host.id, false);
      if (rows === null) {
        pushToast("info", t("{0} 当前未检测到运行中的远端持久会话", host.name));
      } else if (rows.length === 0) {
        pushToast("info", t("{0} 远端助手已就绪，暂无运行中的持久会话", host.name));
      } else {
        pushToast("ok", t("已在 {0} 发现 {1} 个运行中的远端持久会话", host.name, rows.length));
      }
    } catch (e) {
      pushToast("err", friendlyError(e));
    }
  }, [remotePersistent.probeHost, pushToast]);
  const navPersistentRefs = useMemo(
    () => mergePersistentRefs(persistentRefs, remotePersistent.liveByHost),
    [persistentRefs, remotePersistent.liveByHost],
  );
  const savedPersistentKeys = useMemo(
    () => new Set(persistentRefs.map(remoteKey)),
    [persistentRefs],
  );
  // 持久会话改名同步到本机 Vault 索引（保持当前侧栏行顺序不变，同时落盘免得清空 localStorage 或恢复时回退旧名）
  const syncPersistentRefName = useCallback((row: RemoteSessionRef, alias: string, hostName: string) => {
    const key = remoteKey(row);
    const nextName = alias || hostName || row.name;
    if (row.name === nextName) return;
    setPersistentRefs((cur) => cur.map((r) => remoteKey(r) === key ? { ...r, name: nextName } : r));
    void invoke("save_persistent_ref", { item: { ...row, name: nextName } }).catch(() => {});
  }, []);
  syncPersistentRefNameRef.current = (session, alias) => {
    if (!session.persistent) return;
    const saved = persistentRefs.find((r) =>
      r.host_id === session.host_id && r.session_id === session.persistent?.[0] && r.session_epoch === session.persistent[1]);
    if (saved) syncPersistentRefName(saved, alias, session.host_name);
  };
  const patchArchivedPersistentTitleRef = useRef<(row: RemoteSessionRef, title: string | null) => void>(() => {});
  const renameRemoteSession = useCallback((row: RemoteSessionRef, value: string) => {
    const v = value.trim();
    renameRemote(row, v);
    if (savedPersistentKeys.has(remoteKey(row))) {
      const hostName = hosts.find((h) => h.id === row.host_id)?.name ?? "";
      syncPersistentRefName(row, v, hostName);
    }
    patchArchivedPersistentTitleRef.current(row, v || null);
  }, [renameRemote, savedPersistentKeys, hosts, syncPersistentRefName]);
  const dismissPersistentRef = useCallback((ref: RemoteSessionRef) => {
    void invoke("remove_persistent_ref", { hostId: ref.host_id, sessionId: ref.session_id, epoch:ref.session_epoch })
      .then(() => { forgetHistory(ref); return refreshPersistentRefs(); })
      .catch(e => pushToast("err", friendlyError(e)));
  }, [refreshPersistentRefs, pushToast, forgetHistory]);
  remoteEnded.current = session => {
    const row = persistentRefs.find(r => localForRemote([session],r));
    if (row) dismissPersistentRef(row);
    remotePersistent.refreshHost(session.host_id);
    pushToast("info", t("远端会话已结束"));
  };
  const openPersistentModal = useCallback((sess: Pick<SessionInfo,"id" | "host_id" | "host_name">) => {
    retention.dismiss(sess.host_id);
    setPersistentModal({
      sid: sess.id,
      hostId: sess.host_id,
      hostName: sess.host_name,
      targetArch: t("探测远端平台中…"),
      installed: false,
      supported: false,
      detail: null,
      bundleDir: "",
      statusMessage: null,
      busy: false,
    });
    void invoke("probe_persistent_host", { sid: sess.id })
      .then((probe) => {
        setPersistentModal((cur) => cur && cur.sid === sess.id ? {
          ...cur,
          targetArch: `${probe.target_os}/${probe.target_arch} (${probe.target_abi})`,
          installed: probe.installed,
          targetVersion: probe.target_version,
          installedVersion: probe.installed_version?.match(/^tinyssh-sessiond ([0-9A-Za-z.+-]{1,64})(?: |$)/)?.[1],
          versionState: probe.version_state,
          supported: probe.supported,
          detail: probe.detail,
        } : cur);
      })
      .catch((e) => {
        setPersistentModal((cur) => cur && cur.sid === sess.id ? {
          ...cur, supported: false, detail: friendlyError(e),
          targetArch: t("探测失败"),
        } : cur);
      });
  }, [retention.dismiss]);
  // 三个持久入口统一遵守前台导航。列表与存档照常更新，迟到的连接不能接管键盘。
  const finishPersistentOpen = useCallback(async (id: string, navigation: number, split?: (target: string) => Promise<void>) => {
    await Promise.all([refreshLists(), refreshPersistentRefs()]);
    if (navigation !== focusGenRef.current || document.hidden || !document.hasFocus() ||
      hostKeyQueueRef.current.length || authPromptQueueRef.current.length) return false;
    if (split) await split(id);
    await attachSessionRef.current(id);
    return true;
  }, [refreshLists, refreshPersistentRefs]);
  // 更新切换远端磁盘版本；若无运行中持久会话则自动重启空闲旧助手立即生效，否则保持现有任务不断。
  const updateHelper = async () => {
    const modal = persistentModal;
    if (!modal?.installed || modal.busy || modal.versionState !== "older" || helperOpInFlightRef.current) return;
    helperOpInFlightRef.current = true;
    setPersistentModal(cur => cur?.sid === modal.sid
      ? { ...cur, busy: true, errorMessage: null, statusMessage: t("正在校验签名并部署远端助手…") }
      : cur);
    try {
      const result = await invoke("install_persistent_daemon", { sid: modal.sid, bundleDir: modal.bundleDir.trim() || null });
      let statusMessage = t("已部署 v{0}，助手下次启动生效。现有任务继续运行。", result.version);
      let restartedNow = false;
      let needsManualRestart = false;
      let shouldRefresh = false;
      setPersistentModal(cur => cur?.sid === modal.sid
        ? { ...cur, statusMessage: t("正在重启远端助手…") }
        : cur);
      try {
        const restart = await invoke("restart_persistent_daemon", { sid: modal.sid, force: false });
        if (restart.restarted) {
          restartedNow = true;
          shouldRefresh = true;
          statusMessage = t("已更新至 v{0} 并已重启助手立即生效。", result.version);
        } else if (restart.active_sessions > 0) {
          needsManualRestart = true;
          shouldRefresh = true;
          statusMessage = t("已部署 v{0}；当前有 {1} 个运行中会话，助手下次启动或手动重启后生效。", result.version, String(restart.active_sessions));
        }
      } catch {
        // 磁盘升级已成功；自动重启失败时保留手动重启入口并保守提示下次启动生效
        needsManualRestart = true;
      }
      setPersistentModal(cur => cur?.sid === modal.sid ? {
        ...cur, busy: false, errorMessage: null, installedVersion: result.version,
        versionState: "current",
        restartPending: restartedNow ? false : needsManualRestart,
        refreshNonce: shouldRefresh ? (cur.refreshNonce ?? 0) + 1 : cur.refreshNonce,
        statusMessage,
      } : cur);
    } catch (e) {
      const msg = friendlyError(e);
      setPersistentModal(cur => cur?.sid === modal.sid ? { ...cur, busy: false, statusMessage: null, errorMessage: msg } : cur);
      pushToast("err", msg);
    } finally {
      helperOpInFlightRef.current = false;
    }
  };
  const restartHelper = async (force: boolean) => {
    const modal = persistentModal;
    if (!modal?.installed || modal.busy || helperOpInFlightRef.current) return null;
    helperOpInFlightRef.current = true;
    setPersistentModal(cur => cur?.sid === modal.sid
      ? { ...cur, busy: true, errorMessage: null, statusMessage: t("正在重启远端助手…") }
      : cur);
    try {
      const report = await invoke("restart_persistent_daemon", { sid: modal.sid, force });
      if (report.restarted) {
        const msg = report.running_version
          ? t("助手已重启，正在运行 v{0}。", report.running_version)
          : t("助手已重启，新版本已生效。");
        setPersistentModal(cur => cur?.sid === modal.sid ? {
          ...cur, busy: false, errorMessage: null, statusMessage: msg,
          restartPending: false,
          refreshNonce: (cur.refreshNonce ?? 0) + 1,
        } : cur);
        if (force) {
          remotePersistent.applyDirectory(modal.hostId, []);
          void refreshPersistentRefs();
          void refreshLists();
        }
      } else {
        setPersistentModal(cur => cur?.sid === modal.sid ? {
          ...cur, busy: false, statusMessage: null,
          refreshNonce: report.active_sessions > 0 ? (cur.refreshNonce ?? 0) + 1 : cur.refreshNonce,
        } : cur);
      }
      return report;
    } catch (e) {
      const msg = friendlyError(e);
      setPersistentModal(cur => cur?.sid === modal.sid ? { ...cur, busy: false, statusMessage: null, errorMessage: msg } : cur);
      pushToast("err", msg);
      return null;
    } finally {
      helperOpInFlightRef.current = false;
    }
  };
  const runPersistentTool = useCallback(async (id: string, remoteId: string, epoch: string, tool: AlertTool, fresh: boolean) => {
    const nav = focusGenRef.current;
    await launchWithAlerts({sid:id, remoteId, epoch}, tool, fresh, () =>
      nav === focusGenRef.current && sidRef.current === id && !groupOf(id) && !broadcastRef.current.length &&
      !hostKeyQueueRef.current.length && !authPromptQueueRef.current.length &&
      sessionsRef.current.some(s => s.id === id && s.state === "Connected" && !s.persistent_read_only &&
        s.persistent?.[0] === remoteId && s.persistent[1] === epoch));
    refreshAgents(id);
  }, [groupOf, refreshAgents]);
  const launchInCurrent = async (target: SessionInfo, tool: AlertTool) => {
    if (!target.persistent || !persistentModal || persistentModal.busy || target.id !== persistentModal.sid) return;
    setPersistentModal({...persistentModal,busy:true,statusMessage:t("正在核对当前终端…")});
    try {
      await runPersistentTool(target.id, ...target.persistent, tool, false);
      setPersistentModal(null);
    } catch (error) {
      setPersistentModal(cur => cur?.sid === target.id ? {...cur,busy:false,statusMessage:null} : cur);
      refreshAgents(target.id);
      pushToast("err", error instanceof Error ? error.message : friendlyError(error));
    }
  };
  const confirmPersistentSession = async (name: string, tool?: AlertTool, offer?: SessionOffer, restore = false) => {
    const target = offer ? {
      sid:offer.sid, hostId:offer.hostId, hostName:offer.hostName, installed:offer.probe.installed,
      targetArch:offer.probe.target_os + "/" + offer.probe.target_arch, supported:true, detail:null,
      targetVersion:offer.probe.target_version, bundleDir:"", statusMessage:null, busy:false,
    } : persistentModal;
    if (!target || target.busy || pendingHostsRef.current.has(target.hostId)) return;
    if (!sessionsRef.current.some(s => s.id === target.sid && s.host_id === target.hostId && s.state === "Connected")) {
      pushToast("err",t("主机或会话已变更，请重新选择")); return;
    }
    pendingHostsRef.current.add(target.hostId);
    retention.dismiss(target.hostId);
    const navigation = ++focusGenRef.current;
    setPersistentModal({...target, busy:true, errorMessage: null,
      statusMessage:target.installed ? t("正在接入远端持久会话…") : t("正在校验签名并部署远端助手…")});
    try {
      if (!target.hostId.startsWith("quick-")) {
        // 旧标签可能仍指向编辑前的地址。部署只针对当前配置中同一账号的连接。
        const [snapshot, configured] = await Promise.all([
          invoke("session_detail",{sid:target.sid}), invoke("list_hosts"),
        ]);
        const saved = configured.find(h=>h.id === target.hostId);
        if (!saved || endpointText(snapshot) !== endpointText(saved) ||
            (snapshot.fingerprint && saved.fingerprint && snapshot.fingerprint !== saved.fingerprint)) {
          throw new Error(t("主机或会话已变更，请重新选择"));
        }
      }
      if (!target.installed) {
        const inst = await invoke("install_persistent_daemon", {
          sid: target.sid,
          bundleDir: target.bundleDir.trim() || null,
        });
        setPersistentModal((cur) => cur ? {
          ...cur,
          installed: true, installedVersion: inst.version, versionState: "current",
          statusMessage: t("助手 v{0} 已验签部署，正在接入持久会话…", inst.version),
        } : cur);
      }
      if (offer || !target.installed) retention.configure(target.hostId, true);
      const res = await invoke("open_persistent_session", {
        hostId: target.hostId,
        sessionName: name,
      });
      setPersistentResumeBySid((prev) => ({ ...prev, [res.session_id]: res.report }));
      setPersistentModal(null);
      if (restore) changeStartup("restore");
      commitTabRename(res.session_id, name, false);
      void invoke("set_view_id", { sid: res.session_id, viewId: ensureMainViewId(res.session_id) }).catch(() => {});
      const foreground = await finishPersistentOpen(res.session_id, navigation);
      if (tool) {
        if (!foreground) { pushToast("err", t("当前标签或输入目标已改变，未启动工具")); return; }
        try {
          await runPersistentTool(res.session_id, res.report.session_id, res.report.session_epoch, tool, true);
        } catch (error) {
          pushToast("err", error instanceof Error ? error.message : friendlyError(error));
        }
        return;
      }
      const status = resumeStatus(res.report.quality);
      pushToast(status.ok ? "ok" : "err", name + " · " + status.text);
    } catch (e) {
      const msg = friendlyError(e);
      setPersistentModal((cur) => cur ? { ...cur, busy: false, statusMessage: null, errorMessage: msg } : cur);
      pushToast("err", msg);
    }
    finally { pendingHostsRef.current.delete(target.hostId); }
  };
  const attachingRef = useRef(new Set<string>());
  const [attaching, setAttaching] = useState<ReadonlySet<string>>(new Set());
  const reattachPersistentRef = useCallback(async (ref: RemoteSessionRef) => {
    const key = remoteKey(ref);
    if (attachingRef.current.has(key)) return;
    const navigation = ++focusGenRef.current;
    attachingRef.current.add(key);
    setAttaching(new Set(attachingRef.current));
    try {
      // Closed 事件与 React 列表回填之间仍可点到旧标签。以核心此刻的附件为准。
      const existing = localForRemote(await invoke("list_sessions"), ref);
      if (navigation !== focusGenRef.current) return;
      if (existing) {
        await attachSessionRef.current(existing.id);
        if (existing.state === "Disconnected") paneReconnectRef.current(existing, "retry");
        return;
      }
      const hostName = hosts.find((h) => h.id === ref.host_id)?.name ?? "";
      const alias = sessionHistory[key]?.alias?.trim() || "";
      const sessionName = alias || ref.name;
      const customTitle = alias || (ref.name && ref.name !== hostName ? ref.name.trim() : "");
      const res = await invoke("open_persistent_session", {
        hostId: ref.host_id,
        remoteSessionId: ref.session_id,
        remoteSessionEpoch: ref.session_epoch,
        sessionName,
      });
      if (customTitle) commitTabRename(res.session_id, customTitle, false);
      else wsArmRef.current();
      void invoke("set_view_id", { sid: res.session_id, viewId: ensureMainViewId(res.session_id) }).catch(() => {});
      setPersistentResumeBySid((prev) => ({ ...prev, [res.session_id]: res.report }));
      const foreground = await finishPersistentOpen(res.session_id, navigation);
      const opened = sessionsRef.current.find((x) => x.id === res.session_id);
      if (opened?.persistent_read_only) {
        pushToast("info", sessionName + " · " + t("已进入观察模式（另一设备正在控制）"));
      } else {
        const status = resumeStatus(res.report.quality);
        pushToast(status.ok ? "ok" : "err", sessionName + " · " + status.text);
      }
      if (foreground) return res.session_id;
    } catch (e) {
      void refreshPersistentRefs();
      pushToast("err", friendlyError(e));
    } finally {
      attachingRef.current.delete(key);
      setAttaching(new Set(attachingRef.current));
    }
  }, [pushToast, finishPersistentOpen, sessionHistory, refreshPersistentRefs, hosts]);

  // 最近失败块（blocks 数组内下标；exit 已知且非 0）——「跳到最近失败」的高亮与跳转目标
  const blocksFailIdx = blocksList.reduce(
    (acc, b, i) => (b.exit_code !== null && b.exit_code !== 0 ? i : acc), -1);
  // 块重跑：与粘贴同一条安全链（危险形态 Rust 扫描 + 多行确认），确认后 send_keys
  // 命令+\r——经核心 register_outgoing，块归因人类（不借 term.paste：bracketed paste
  // 会把 \r 包进粘贴体，bash 只插入不执行，等于没跑）。
  const rerunCommand = useCallback((sessionSid: string, cmd: string) => {
    if (!cmd) return;
    const psess = sessionsRef.current.find((x) => x.id === sessionSid);
    if (psess?.state === "Connected" && psess.persistent_read_only) {
      noteObserveInputBlockedRef.current(sessionSid);
      return;
    }
    const pst = psess?.state;
    if (pst && inputBlockedState(pst)) {
      pushToast("err", pst === "Disconnected" ? t("会话已断开——重跑未发送") : t("网络中断（自动重连中）——重跑未发送"));
      return;
    }
    const multi = pasteGuardRef.current && /[\n\r]/.test(cmd);
    const deliver = (risk: PasteHit[]) => {
      if (multi || risk.length) {
        const h = sessionsRef.current.find((x) => x.id === sessionSid);
        setPasteConfirm({
          sid: sessionSid,
          hostName: h?.host_name ?? sessionSid.slice(0, 8),
          text: cmd,
          risk,
          multi,
          kind: "rerun",
        });
      } else {
        activityRef.current.keyed(sessionSid); // 人发的命令与键盘输入同口径：随后的回显不算输出
        void invoke("send_keys", { sid: sessionSid, keys: cmd + "\r" })
          .catch(e => { if (!warnUnconfirmed(sessionSid, e)) pushToast("err", t("重跑发送失败")); });
      }
    };
    if (pasteGuardRef.current && PASTE_DANGER_PREFILTER.test(cmd)) {
      invoke("scan_paste_danger", { text: cmd })
        .then((hits) => deliver(hits ?? []))
        .catch(() => deliver([]));
    } else {
      deliver([]);
    }
  }, [pushToast]);
  const copyBlock = useCallback((text: string, what = "命令") => {
    try {
      const p = inTauri ? clipboard.writeText(text) : navigator.clipboard?.writeText(text);
      void Promise.resolve(p).catch(() => {});
    } catch { /* 演示环境无剪贴板：静默 */ }
    pushToast("ok", t("已复制{0}", t(what)));
  }, [pushToast]);
  // 块定位：search addon 文本搜索（best-effort）——FR-10 明示行号跨实现不对齐，
  // 不承诺精确滚动；同名命令命中搜索方向上最近一处（光标在底部=最近一次出现）。
  const locateBlock = useCallback((targetSid: string, cmd: string) => {
    const addon = termsRef.current.get(targetSid)?.search;
    if (!addon) { pushToast("info", t("终端未挂载——接入会话后再定位")); return; }
    addon.findPrevious(cmd, searchOptions());
  }, [pushToast]);

  // R41（§6.6/S11）设置 → 凭据：新建走**显式提交**（生成 / 粘贴私钥），与连接表单同后端。
  // 列表刷新复用既有 refreshIdentities（R21：面板打开与删除后共用）。
  const submitNewIdentity = useCallback(async (req: import("./adapter/wire").IdentityReq) => {
    setCredNewErr(null); setCredNewOk(null); setCredBusy(true);
    try {
      const meta = await invoke("create_identity", { req });
      setCredNewOk(meta);
      // 提交成功后销毁前端敏感字段（§269：明文不留在通用状态里）
      setCredPem(""); setCredPass("");
      // 落库成功才刷新列表（未提交/失败都不动列表，保持「显式提交」语义）
      try { setIdentities(await invoke("list_identities")); } catch { /* 列表降级保留旧值 */ }
    } catch (e) {
      setCredNewErr(friendlyError(e));
    } finally {
      setCredBusy(false);
    }
  }, []);

  // §231：凭据类目下若有未提交的敏感草稿，切分类前先让用户处置（丢弃 / 留下）
  const switchSettingsCat = useCallback((next: SettingsCat) => {
    if (next === "credentials") { setCredDraftTo(null); setSettingsCat(next); return; }
    const dirty = credPem.trim() !== "" || credPass.trim() !== "";
    if (settingsCat === "credentials" && dirty) { setCredDraftTo(next); return; }
    setCredDraftTo(null); setSettingsCat(next);
  }, [settingsCat, credPem, credPass]);

  // R42（§6.7）：从协作视图/首次委托对话框引导到「设置 → Agent 接入」——复用同一设置
  // 实例（§231「不叠加多个窗口」），并在返回后由用户**单独确认**转交。
  const openSettingsAt = useCallback((cat: SettingsCat) => {
    setCredDraftTo(null);
    setSettingsCat(cat);
    setShowSettings(true);
  }, []);

  const discardCredDraft = useCallback(() => {
    // 丢弃草稿 = 清空前端敏感字段（凭据库里没有半成品，取消不落库）
    setCredPem(""); setCredPass(""); setCredLabel(""); setCredNewErr(null);
    setSettingsCat(credDraftTo ?? "appearance");
    setCredDraftTo(null);
  }, [credDraftTo]);

  // R41（§6.6/S09）：连接详情是**独立可关闭对话框**——遮罩点击、✕、Esc 三条路都关它
  // （vis-r41 B4：此前只挂了遮罩与 ✕，Esc 链漏了这一层，与同轮新增的设置对话框行为不一致）。
  const closeDetail = useCallback(() => {
    setDetail(null); setDetailErr(null); setDetailSid(null);
  }, []);

  // R41（§231/§269）：关闭设置即销毁前端敏感草稿——凭据库里没有半成品。
  // 凭据守卫（六轮 D6-4 同族）：Esc/✕ 对未提交的私钥草稿做双击确认——第一次
  // 只提示，第二次才真清（设置凭据分区拦截卡的轻量版；纯浏览不拦）。
  const settingsCredGuardRef = useRef(false);
  const closeSettings = useCallback(() => {
    // 设置里发起的录键不随面板关闭而消失：录键监听是全局 capture，
    // 设置一关就再没有「正在录键」的提示，后续键盘输入会被静默吞掉。先清干净。
    if (keyCaptureRef.current) setKeyCapture(null);
    if ((credPem.trim() !== "" || credPass.trim() !== "") && !settingsCredGuardRef.current) {
      settingsCredGuardRef.current = true;
      escKeepFocusRef.current = true;
      pushToast("info", t("凭据表单里有未提交的私钥内容——再按一次 Esc 或 ✕ 确认丢弃"));
      return;
    }
    settingsCredGuardRef.current = false;
    setCredPem(""); setCredPass(""); setCredLabel("");
    setCredNewErr(null); setCredNewOk(null); setCredNewOpen(false); setCredDraftTo(null);
    setShowSettings(false);
  }, [credPem, credPass, pushToast]);

  // 新建/编辑主机的关闭守卫（六轮 D6-4）：凭据草稿（密码/私钥/口令）非空时
  // 双击确认，纯连接信息直接关。Esc 链与 ✕/取消钮三口共用。
  const addHostGuardRef = useRef(false);
  // 表单在途保存：Esc/✕ 与「取消」钮同口径停手（upsert 已发出，关框撤不回，成功
  // 回调还会建连——否则「取消」实际是「保存并连接」）
  const addHostSavingRef = useRef(false);
  const onAddHostSavingChange = useCallback((v: boolean) => { addHostSavingRef.current = v; }, []);
  const closeAddHost = useCallback(() => {
    if (addHostSavingRef.current) {
      escKeepFocusRef.current = true;
      pushToast("info", t("正在保存——完成后会自动关闭；保存失败可再取消"));
      return;
    }
    if (addHostCredDirty.value && !addHostGuardRef.current) {
      addHostGuardRef.current = true;
      escKeepFocusRef.current = true;
      pushToast("info", t("表单里有未提交的凭据（密码/私钥/口令）——再按一次 Esc 或 ✕ 确认丢弃"));
      return;
    }
    addHostGuardRef.current = false;
    addHostCredDirty.value = false;
    setShowAddHost(false); setEditingHost(null); setPrefillEntry(null);
  }, [pushToast]);

  // 七轮（交付前审查）：守卫复位不只挂在 closeAddHost 上——成功保存、切到快速连接、
   // 导入面板等路径都直接 setShowAddHost(false)。表单一关就复位，避免下一次打开
   // 继承「已提示过一次」的状态、首按 Esc 静默丢凭据
  useEffect(() => {
    if (!showAddHost) addHostGuardRef.current = false;
  }, [showAddHost]);

  const refreshCwd = useCallback(async (s: string) => {
    try {
      const cwd = await invoke("session_cwd", { sid: s });
      if (sidRef.current !== s) return;
      setSessionCwd((prev) => (prev && prev.sid === s && prev.cwd === cwd ? prev : { sid: s, cwd }));
    } catch { /* 会话已关 */ }
  }, []);

  // R20：收藏切换——本地先翻（无闪烁），后端确认；失败回读真实状态
  const toggleFavorite = useCallback(async (hostId: string, next: boolean) => {
    setHostMeta((prev) => {
      const i = prev.findIndex((m) => m.host_id === hostId);
      if (i < 0) return [...prev, { host_id: hostId, favorite: next, last_connected_at: null }];
      const cp = [...prev];
      cp[i] = { ...cp[i], favorite: next };
      return cp;
    });
    try {
      await invoke("set_host_favorite", { hostId, favorite: next });
    } catch {
      void refreshLists(); // 持久化失败：回读，UI 不停留在假状态
    }
  }, [refreshLists]);

  useEffect(() => {
    refreshLists();
    // 本地终端一等公民轮：探测清单 + 已选默认 shell（失败静默——下拉空、建连走默认解析）
    invoke("list_local_shells").then((v) => setLocalShells(v)).catch(() => {});
    invoke("get_setting", { key: SETTING_LOCAL_SHELL }).then((v) => setLocalShellId(v ?? "")).catch(() => {});
    invoke("bench_mode").then((b) => {
      if (b) runBench();
    });
  }, [refreshLists]);

  // 外接键盘探测（移动端装配）：原生读输入设备表，返回 true=硬件键盘在线。
  // 启动与窗口回焦各查一次（蓝牙/OTG 可能在运行中插拔，回焦是便宜的复查点），
  // 结果写 <html data-hwkb> 供 useHardwareKeyboard / CSS 消费；失败静默——按
  // 软键盘路径走（辅助键条常驻、不自动聚焦终端）。桌面装配不调用。
  useEffect(() => {
    if (!inTauri || !isMobilePlatform()) return;
    const probe = () => {
      void invoke("has_hardware_keyboard")
        .then((present) => markHardwareKeyboard(!!present))
        .catch(() => { /* 旧核心/探测失败：保持既有标记 */ });
    };
    probe();
    window.addEventListener("focus", probe);
    return () => window.removeEventListener("focus", probe);
  }, []);

  // Android 保活补口（KI-059 v1）：回前台/从隐藏变可见时让 Rust 立即重算一次——
  // Android 12+ 可能拒绝过后台启动前台服务，此时服务并未起来而 Rust 侧计数早已
  // 下发；这个补口把服务补起。同步等 Rust 快照，不读前端 session 状态。失败静默
  // （保活是尽力而为），桌面装配不调用。
  useEffect(() => {
    if (!inTauri || !isMobilePlatform()) return;
    const sync = () => {
      if (document.visibilityState === "hidden") return;
      void invoke("keepalive_sync").catch(() => { /* 旧核心/失败静默 */ });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") sync();
    };
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  // 本地终端一等公民轮：启动即有一个可敲命令的本地终端（真实模式专属——demo 域
  // 豁免：55 个 spec 的初始态是「2 个演示会话+欢迎页」，自动开会全炸；真实链路
  // 由真机验证钉住）。仅一次；先内联读默认 shell（与上方 state 装载无序，读毕再连）。
  // 默认不自动连接 SSH，用户可以在设置中选择恢复。
  // 只属于冷启动：F5/Ctrl+R 重载 WebView 时核心进程与会话都还在，前端却从头挂载——
  // 此前每重载一次就多开一个本机标签。以核心会话表为准（决策时现取，不吃 state
  // 装载时序）：已有任何未关闭会话即是重载续用，不开、回到重载前的标签；取不到时保留当前页面。
  // 重载前的活动标签记在 localStorage（active-sid.ts）：冷启动不会误吃上次运行的值——
  // 是否回看的是「它是否仍在册」，会话不跨进程重启，陈旧值永远对不上。此前记在
  // sessionStorage，而 Android 的活动重建会换一个全新 WebView，它随旧 WebView 一起
  // 没了（KI-135）。首拍 sid=null 是挂载初值不是用户离开标签：这个页面还没有过活动标签就
  // 不动存储——不能用「只跳过第一次」的布尔闸门，StrictMode dev 下 effect 会重放一遍，第二遍
  // 就把值抹了（spec 106 实锤）；有过活动标签之后再变回 null 才是「回到欢迎页」，如实抹掉。
  const [reloadSid] = useState<string | null>(() => readActiveSid());
  const hadSidRef = useRef(false);
  useEffect(() => {
    if (sid) {
      hadSidRef.current = true;
      persistActiveSid(sid);
    } else if (hadSidRef.current) {
      persistActiveSid(null);
    }
  }, [sid]);
  const [startupReady, setStartupReady] = useState(false);
  const startupRan = useRef(false);
  useEffect(() => {
    // 首载失败（hostsError）不武装：等重试成功、hosts 到位后再走自动开本地终端，
    // 否则 startupRan 提前置位，之后即使列表恢复也不会再自动开
    if (!inTauri || !startupReady || !hostsLoaded || hostsError || startupRan.current) return;
    startupRan.current = true;
    void (async () => {
      try {
        const live = ((await invoke("list_sessions")) as SessionInfo[]).filter((s) => s.state !== "Closed");
        if (live.length > 0) {
          // 重载续用：先把标签现场（自定名/顺序/收纳/视图身份）从工作空间存档与
          // 会话句柄认回来——WebView 内容进程被回收后 Tauri 自动 reload 时，核心
          // 会话还在而前端内存态全丢（v1.1.1 反馈：用久了名字变回原始名、顺序也变）
          await rehydrateLiveTabs(live);
          // 仍在册才回；装载期间用户已点了别的标签就不抢
          if (reloadSid && !sidRef.current && live.some((s) => s.id === reloadSid)) void attachSession(reloadSid);
          return;
        }
      } catch { return; } // 会话表未知时绝不重复建连。
      if (sidRef.current || sessionsRef.current.length || restoringRef.current) return;
      if (startupMode === "welcome") return;
      if (startupMode === "restore" && !isMobilePlatform()) {
        if (remainingScenes.length) await restoreScenes(remainingScenes, true);
        return;
      }
      if (sidRef.current || sessionsRef.current.length || restoringRef.current) return;
      if (startupMode === "ask" && remainingScenes.length && !isMobilePlatform()) {
        const choice = await new Promise<RestoreChoice>(resolve => setRestorePrompt({ resolve }));
        if (sidRef.current || sessionsRef.current.length || restoringRef.current) return;
        if (choice !== "skip") {
          if (choice === "always") changeStartup("restore");
          await restoreScenes(remainingScenes, true);
          return;
        }
      }
      const lh = hosts.find((h) => h.id === "local");
      if (!lh) return;
      try {
        const chosen = (await invoke("get_setting", { key: SETTING_LOCAL_SHELL })) ?? "";
        if (chosen) setLocalShellId(chosen);
        // state 本拍不生效（闭包里 localShellId 还是旧值）——显式解析成 path 走
        // 第参传给 createSession，别让默认 shell 是否生效取决于 promise 竞速
        if (chosen) {
          const shells = localShells.length ? localShells : ((await invoke("list_local_shells")) as LocalShell[]);
          if (!localShells.length) setLocalShells(shells);
          const path = shells.find((s) => s.id === chosen)?.path;
          if (path) { void createSession(lh, false, undefined, path, false); return; }
        }
      } catch { /* 读失败走默认解析 */ }
      void createSession(lh, false, undefined, undefined, false);
    })();
    // createSession / attachSession 声明在后（TDZ：deps 数组渲染期求值不可引用）；effect
    // 体运行时已初始化，闭包捕获安全。startupRan 保证仅首装执行一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startupReady, hostsLoaded, hosts, hostsError]);

  // 列表轮询：会话状态（断线/重连/重确认）与工作目录自动刷新
  useEffect(() => {
    const t = setInterval(() => {
      refreshLists();
      if (sidRef.current) refreshCwd(sidRef.current);
      // 终端尺寸对账：docker ps 等按 PTY 宽度排版，PTY 与 xterm 失配时表格折行错乱。
      // xterm（用户所见）为权威单向校正后端——任何一环丢掉的 resize 在 3s 内自动收敛。
      // 分屏（T19）时左右两个 pane 各自对账。
      const sp = groupOf(sidRef.current);
      const visiblePanes: string[] = sp ? [sp.main, sp.second] : sidRef.current ? [sidRef.current] : [];
      for (const p of visiblePanes) {
        const t = termsRef.current.get(p)?.term;
        if (!t) continue;
        // 五轮架构：pty_size 轻探针（只回 cols/rows 两个数）——此前误用 read_screen，
        // 每 pane 每 3s 序列化整屏网格只为比对宽高
        invoke("pty_size", { sid: p })
          .then((sz) => {
            if (sz[0] !== t.cols || sz[1] !== t.rows) {
              void invoke("resize", { sid: p, cols: t.cols, rows: t.rows }).catch(() => {});
            }
          })
          .catch(() => {});
      }
    }, 3000);
    return () => clearInterval(t);
  }, [refreshLists, refreshCwd]);

  // P2-b 输出触发器命中：toast + 标签铃。
  // demo 域无事件通道——命中路径由 Rust triggers_tests 钉住，UI 侧只管呈现。
  useEffect(() => {
    if (!inTauri) return;
    return tauriListen(
      listen<{ sid: string; rule_name: string; action: string; matched: string }>(
        "trigger-event",
        (e) => {
          const ev = e.payload;
          pushToast("info", t("触发器「{0}」命中：{1}", ev.rule_name, ev.matched.slice(0, 80)));
          setBellSids((cur) => {
            if (cur.has(ev.sid)) return cur;
            const n = new Set(cur);
            n.add(ev.sid);
            return n;
          });
        },
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 2.0 终端桌面/标签提醒（OSC 9 / 99 / 777，面向 Claude Code / Codex 长驻任务完成提醒）
  useEffect(() => {
    if (!inTauri) return;
    return tauriListen(
      listen<{ session_id: string; source: string; title: string | null; body: string; ts_unix: number }>(
        "terminal-notification",
        (e) => {
          const ev = e.payload;
          const msg = ev.title ? `${ev.title}：${ev.body}` : ev.body;
          const isBg = ev.session_id !== sidRef.current;
          pushToast(
            "info",
            msg.slice(0, 140),
            isBg
              ? {
                  label: t("查看"),
                  title: t("切换到触发提醒的终端标签"),
                  run: () => void attachSessionRef.current(ev.session_id),
                }
              : undefined,
          );
          if (isBg) {
            setBellSids((cur) => {
              if (cur.has(ev.session_id)) return cur;
              const n = new Set(cur);
              n.add(ev.session_id);
              return n;
            });
          }
        },
      ),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // R23（C1 消费）：connection-event 相位推进。真实环境走事件；demo 环境无事件
  // 通道，由下方轮询兜底（同一 settleAttempt 出口，语义一致）
  useEffect(() => {
    if (!inTauri) return;
    return tauriListen(
      listen<ConnectionEvent>("connection-event", (e) => {
        const ev = e.payload;
        settleAttempt({
          attempt_id: ev.attempt_id,
          host_id: attemptHostRef.current.get(ev.attempt_id) ?? "",
          actor: "human",
          phase: ev.phase,
          session_id: ev.session_id,
          created_at: "",
          error: ev.error,
        });
      }),
    );
  }, [settleAttempt]);
  // demo 轮询：对每个在途 attempt 拉 connection_status 至终态（300ms）
  useEffect(() => {
    if (inTauri) return;
    const t = setInterval(async () => {
      for (const a of Object.values(attemptsRef.current)) {
        try {
          const info = (await invoke("connection_status", { attemptId: a.attemptId })) as AttemptInfo;
          settleAttempt(info);
        } catch {
          /* attempt 未知（已被结算）：下轮自然消失 */
        }
      }
    }, 300);
    return () => clearInterval(t);
  }, [inTauri, settleAttempt]);

  // C10 resync 事件（R11，修复基线断链）：核心 Lagged/Resync → window 推送，
  // 按 (session_id, subscription_id) 路由到对应终端的订阅水位状态机。
  useEffect(() => {
    if (!inTauri) return;
    return tauriListen(
      listen<{ session_id: string; from_seq: number | null; subscription_id: string }>("resync", (e) => {
        termsRef.current.get(e.payload.session_id)?.feed?.onResyncEvent(e.payload.subscription_id);
      }),
    );
  }, []);

  // 主机指纹待决（T17）：初始拉取 + 事件推送；弹窗按到达顺序逐个出示。
  // 浏览器 demo 无事件通道，用同一命令轮询兜底（TOFU shim 的挂起建连靠它发现）。
  // 2FA 认证提示（路线图⑩）同一套拉取/推送模式。
  const [authPromptQueue, setAuthPromptQueue] = useState<PendingAuthPrompt[]>([]);
  const [authAnswer, setAuthAnswer] = useState("");
  // rev-r21 M2：完成检查读队列实时镜像（createSession 闭包捕获的是点击帧旧值）
  const hostKeyQueueRef = useRef<PendingHostKey[]>([]);
  const authPromptQueueRef = useRef<PendingAuthPrompt[]>([]);
  useEffect(() => { hostKeyQueueRef.current = hostKeyQueue; }, [hostKeyQueue]);
  useEffect(() => { authPromptQueueRef.current = authPromptQueue; }, [authPromptQueue]);
  useEffect(() => {
    if (!inTauri) return;
    const unHk = tauriListen(
      listen<PendingHostKey>("hostkey-event", (ev) => {
        const item = ev.payload;
        if (gateDecidedRef.current.has(item.id)) return; // 近期已决，不回弹
        setHostKeyQueue((q) => (q.some((x) => x.id === item.id) ? q : [...q, item]));
      }),
    );
    const unAp = tauriListen(
      listen<PendingAuthPrompt>("authprompt-event", (ev) => {
        const item = ev.payload;
        if (gateDecidedRef.current.has(item.id)) return;
        setAuthPromptQueue((q) => (q.some((x) => x.id === item.id) ? q : [...q, item]));
      }),
    );
    const unHkResync = tauriListen(listen<number>("hostkey-resync", () => { void reconcileQueuesRef.current(); }));
    const unApResync = tauriListen(listen<number>("authprompt-resync", () => { void reconcileQueuesRef.current(); }));
    return () => { unHk(); unAp(); unHkResync(); unApResync(); };
  }, []);
  const reconcileQueuesRef = useRef<() => Promise<void>>(async () => {});
  // R23（对账式门队列）：核心侧作废（取消/超时→hk_pending/ap_pending 移除）后 FE
  // 必须消散遮罩——权威列表驱动增删双向对账；近期已决 id 短窗内不回弹（answer
  // invoke 在途窗口的竞态）。真实环境事件管快增、本对账管删；demo 环境全靠对账。
  const gateDecidedRef = useRef<Map<string, number>>(new Map());
  const reconcileQueues = useCallback(async () => {
    try {
      const [hk, ap] = await Promise.all([
        invoke("pending_host_keys") as Promise<PendingHostKey[]>,
        invoke("pending_auth_prompts") as Promise<PendingAuthPrompt[]>,
      ]);
      const now = Date.now();
      for (const [id, ts] of gateDecidedRef.current) if (now - ts > 5000) gateDecidedRef.current.delete(id);
      setHostKeyQueue((q) => {
        const ids = new Set(hk.map((x) => x.id));
        const kept = q.filter((x) => ids.has(x.id));
        const added = hk.filter((x) => !q.some((y) => y.id === x.id) && !gateDecidedRef.current.has(x.id));
        return kept.length === q.length && added.length === 0 ? q : [...kept, ...added];
      });
      setAuthPromptQueue((q) => {
        const ids = new Set(ap.map((x) => x.id));
        const kept = q.filter((x) => ids.has(x.id));
        const added = ap.filter((x) => !q.some((y) => y.id === x.id) && !gateDecidedRef.current.has(x.id));
        return kept.length === q.length && added.length === 0 ? q : [...kept, ...added];
      });
    } catch { /* 后端不可达：下轮再对账 */ }
  }, []);
  reconcileQueuesRef.current = reconcileQueues;
  // 原生空闲时依靠事件唤醒。建连、重连或已有确认框时再对账，防止漏掉取消/超时。
  // demo 没有推送通道，保留单条轮询链，慢 IPC 不重叠。
  const gateActive = connectingIds.size > 0 || !!hostKeyQueue.length || !!authPromptQueue.length ||
    sessions.some(s => s.state === "Reconnecting" || s.state === "Degraded");
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    const poll = async () => {
      await reconcileQueues();
      if (!stopped && (!inTauri || gateActive)) timer = window.setTimeout(poll, inTauri ? 1000 : 400);
    };
    void poll();
    const checkFocus = () => { if (!gateActive) void reconcileQueues(); };
    if (inTauri) window.addEventListener("focus", checkFocus);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener("focus", checkFocus);
    };
  }, [gateActive, reconcileQueues]);
  const answerAuthPrompt = async (id: string, answer: string) => {
    gateDecidedRef.current.set(id, Date.now());
    setAuthPromptQueue((q) => q.filter((x) => x.id !== id));
    setAuthAnswer("");
    try { await invoke("answer_auth_prompt", { id, answer }); } catch { /* 已超时/不存在 */ }
  };

  // 字体轮：终端字体面预取 + 就绪后全量重绘。canvas/WebGL 字形图集按绘制时刻
  // 已加载的字体取字形——默认字体（Maple 1.7MB）晚于首帧就绪时，先画的 CJK/
  // 框线会以回退链/空白入册；预取把加载提前到建连之前，fonts.ready 后再对全部
  // 存活终端清绘制模型并 refresh，陈旧纹理坐标与回退字形一并淘汰（#47）。
  useEffect(() => {
    if (typeof document === "undefined" || !document.fonts) return;
    void document.fonts.load('14px "Maple Mono CN Term"', "你好abc┌─0");
    void document.fonts.load('bold 14px "Maple Mono CN Term"', "你好abc┌─0");
    void document.fonts.load('bold 14px "Maple Mono CN CJK Bold"', "你好abc┌─0");
    // JetBrains 是设置里可选的第二内置字体：同样预取，避免切字体后首个图集
    // 用回退字形烘焙（切字体的 option 变更会重建图集，但预取让首帧就正确）
    void document.fonts.load('14px "JetBrains Mono Term"', "abc┌─0");
    // 圈号回退（#20）：PingFang SC/Segoe UI Symbol 的正圆圈号。local() 面不会
    // 被 canvas 首绘自动拉取，显式预取，靠下面的 loadingdone 重刷把图集换成正圆。
    void document.fonts.load('14px "TinySSH Symbol Fallback"', "①②③④⑤⑥⑦⑧⑨");
    let cancelled = false;
    let refreshTimer = 0;
    const refreshTerm = (term: Terminal) => {
      try {
        // 强制一次 fontFamily option change：xterm 的 setter 对同值直接 return，
        // 直接回写同一字体栈**不会**触发 handleFontChange。先追加一个同族 fallback
        // 再还原，两次 setter 都实际变化，渲染器重测 cell 并换到已就绪字体的图集。
        // 这里只换装，不逐个 refresh：共享图集场景必须等全部终端换完后整组清模型，
        // 否则先刷的终端仍可能留着兄弟终端换装前的纹理坐标（#47）。
        const fam = term.options.fontFamily;
        term.options.fontFamily = `${fam}, monospace`;
        term.options.fontFamily = fam;
      } catch { /* 终端已释放 */ }
    };
    const refreshAll = () => {
      // 主视图与 tmux 格子同一批：先全部完成字体面切换，再统一清绘制模型 + refresh。
      const entries = [...termsRef.current.values(), ...paneTermsRef.current.values()];
      for (const e of entries) refreshTerm(e.term);
      repaintAll(entries);
    };
    // fonts.ready 只覆盖启动时刻；终端字体栈里的 CJK 兜底（MiSans VF 按
    // unicode-range 分片）会在输出新字时才按需加载——loadingdone 300ms 合帧
    // 重刷一次，避免「首见字形以回退字体入图集」的永久发虚；也避免 MiSans
    // 多分片连续加载时逐片全量重绘。
    const onFontsDone = () => {
      if (refreshTimer) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = 0;
        if (!cancelled) refreshAll();
      }, 300);
    };
    if (typeof document.fonts.addEventListener === "function") {
      document.fonts.addEventListener("loadingdone", onFontsDone);
    }
    void document.fonts.ready.then(() => {
      if (!cancelled) refreshAll();
    });
    return () => {
      cancelled = true;
      if (refreshTimer) window.clearTimeout(refreshTimer);
      if (typeof document.fonts.removeEventListener === "function") {
        document.fonts.removeEventListener("loadingdone", onFontsDone);
      }
    };
    // termsRef 是稳定 Map：只挂一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 字形图集自愈（2026-11-09 实测：v0.11.6 长时间使用后终端文字变成别的字形，
  // 选择只临时恢复，退出 macOS 全屏才彻底恢复）。xterm 5.5 的 WebGL 字形图集在
  // 长时间高熵输出（CJK/框线/emoji 混排、多终端共享图集）后存在错位缺陷，上游
  // xterm 6.1 的共享图集页布局修复已纳入；本兜底继续保留，覆盖
  // 上下文丢失/旧缓存等残余路径——在「窗口重新获得焦点 / 从隐藏变可见 / 原生全屏态
  // 翻转」这些用户愿意接受一次瞬时重画的时刻统一清各终端绘制模型并重绘（原生全屏由窗口
  // resize 探针读 isFullscreen 判定——Tauri 的全屏不触发 DOM fullscreenchange）。
  // 合帧 120ms，避免 focus 与 visibilitychange 连续触发重复烘焙；右键「重绘终端
  // 画面」是随时可用的手动出口。
  // 注意（GitHub #39/#52）：必须整组交给 repaintAll，且它**不调 clearTextureAtlas**。
  // 图集按配置共享，手动清空一端仍会让兄弟端的旧模型失效。上游 0.20 beta 已经
  // 对页布局版本做逐 renderer 广播，应用层重绘继续只清绘制模型。
  useEffect(() => {
    if (typeof window === "undefined") return;
    let timer = 0;
    const repaintAllTerms = () => {
      repaintAll([...termsRef.current.values(), ...paneTermsRef.current.values()]);
    };
    repaintAllRef.current = repaintAllTerms;
    const repair = () => {
      if (document.visibilityState === "hidden" || timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        repaintAllTerms();
      }, 120);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") repair();
    };
    window.addEventListener("focus", repair);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("fullscreenchange", repair);
    return () => {
      if (timer) window.clearTimeout(timer);
      repaintAllRef.current = () => {};
      window.removeEventListener("focus", repair);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("fullscreenchange", repair);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // tmux 面板拖拽布局（2026-11-02）：按标签记的用户布局树——未拖过无条目（沿用自动平铺，
  // 与 paneGrid 同几何）；拖过之后新开的格子从最大格分一半、关掉的格子空间还给邻居。
  // 前端内存态：重连不丢（同 sid），格子全关/关标签即弃（格子本身也不跨重启）。
  // 补探针挂钩：先探针、回包后再拉清单——主视图此刻接在哪个会话上（tmux_attached）、
  // 绑定跟到的新名（tmux_bound）由核心在探针里对账，随 list_sessions 下发；两发并发
  // 时清单可能先于探针返回，读到的是旧世界
  useEffect(() => {
    setTmuxProbeFollowHook((sid) => {
      const session = sessionsRef.current.find(s => s.id === sid);
      if (!session || !legacyEnabled(session)) return;
      void invoke("tmux_probe", { sid })
        .catch(() => { /* 探测失败保留旧清单 */ })
        .finally(() => { void refreshListsRef.current(); });
    });
    return () => { setTmuxProbeFollowHook(null); };
  }, [legacyTmux]);
  // 最近一次排版结果（拖拽命中与像素换算用）：哪个标签、哪棵树、各格几何与分隔条
  const paneLayoutLastRef = useRef<{ sid: string; root: PaneNode; tiles: PaneTile[]; dividers: PaneDivider[] } | null>(null);
  const paneDivsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  // 窗格最大化（保留格子外框）：{ sid, viewId } 单值——一次只放大一格；换标签不套用
  // （别的标签照常网格），切回自动恢复；格被关/掉线重建后不在清单即自然还原。
  // viewId = 该会话主视图的 id 表示放大主视图；改名不影响（KI-163）。
  // 建格监听里触发的重排走 ref（layoutTmuxPanes 定义在建格之后）
  const paneRelayoutRef = useRef<() => void>(() => {});
  // 最大化/还原只改 CSS 盒尺寸，xterm 不会自己跟——布局后必须显式 fit（主视图
  // resize PTY；格子 tmux_pane_resize），否则放大后留白、远端 TUI 仍按旧尺寸绘制。
  const paneFitRef = useRef<() => void>(() => {});
  // 标签结构存档的补写走 ref（写者 persistWorkspace 定义在组件更后；排版/拖拽/缩放/
  // 落焦路径经此触发 1.5s 防抖写——布局树、缩放、落焦是 ref 态，不触发 sessions state）
  const wsSaveKickRef = useRef<() => void>(() => {});
  const flushWorkspaceForExitRef = useRef<() => Promise<void>>(async () => {});
  // 拖拽控制器走 ref：命令式 DOM 的监听在建格时挂一次，实现随渲染更新（读的全是 ref）。
  // 收尾一律带 pointerId：第二根指针（触摸/笔）的抬起不得结束第一根的拖动
  const tileDragApiRef = useRef<{
    down: (ev: PointerEvent, key: string, owner: string, src: HTMLElement, handle: HTMLElement) => void;
    move: (ev: PointerEvent) => void;
    finish: (apply: boolean, pointerId?: number) => void;
    /** 排版后核对：被拖的格子/名牌已不在（远端结束、换装、关标签）→ 取消拖动，不留残态 */
    sweep: () => void;
  }>({ down: () => {}, move: () => {}, finish: () => {}, sweep: () => {} });
  const paneDivApiRef = useRef<{
    down: (ev: PointerEvent, el: HTMLDivElement) => void;
    move: (ev: PointerEvent) => void;
    end: (pointerId?: number) => void;
    equalize: (el: HTMLDivElement) => void;
  }>({ down: () => {}, move: () => {}, end: () => {}, equalize: () => {} });
  /** 标题栏挂拖动：按住拖到别的格子——中央互换、四边对半分开（主视图名牌与格子标题栏同用）。
   * key 传 getter 时按下瞬间现取（格子名随 tmux 侧改名刷新，闭包不得钉死旧名）。 */
  const bindTileDrag = (handle: HTMLElement, key: string | (() => string), owner: string, src: HTMLElement) => {
    handle.addEventListener("pointerdown", (ev) => tileDragApiRef.current.down(ev, typeof key === "function" ? key() : key, owner, src, handle));
    handle.addEventListener("pointermove", (ev) => tileDragApiRef.current.move(ev));
    handle.addEventListener("pointerup", (ev) => tileDragApiRef.current.finish(true, ev.pointerId));
    handle.addEventListener("pointercancel", (ev) => tileDragApiRef.current.finish(false, ev.pointerId));
    handle.addEventListener("lostpointercapture", (ev) => tileDragApiRef.current.finish(false, ev.pointerId));
  };

  // 全局 WebGL 上下文计数（主终端 + 格子）：预算闸门与焦点提升共用同一口径。
  const glInUse = useCallback(() => {
    let n = 0;
    for (const e of termsRef.current.values()) if (e.webgl) n++;
    for (const e of paneTermsRef.current.values()) if (e.webgl) n++;
    return n;
  }, []);

  // 终端实例工厂：每个会话一个独立 xterm。
  const makeTerm = useCallback((sessionSid: string) => {
    const mount = termRef.current;
    if (!mount) return null;
    const el = document.createElement("div");
    const initialReadOnly = sessionsRef.current.some(
      (x) => x.id === sessionSid && x.state === "Connected" && x.persistent_read_only,
    );
    el.className = initialReadOnly ? "term-session term-readonly" : "term-session";
    if (initialReadOnly) el.dataset.readonly = "1";
    el.dataset.sid = sessionSid;
    mount.appendChild(el);
    // 分屏（T19）会话名牌：平时隐藏，进入分屏后由 applyPanes 填主机名并显示；
    // tmux 面板网格里它是主视图的标题栏，可抓着拖动换位。统一视图语义：所有
    // 窗格的 × 都只关闭当前视图——主视图的 × 只在挂着 tmux 时出现，点它 = 分离
    // tmux 回 shell（标签、tmux 会话、面板格子都不受影响）；不挂 tmux 的主视图
    // 没有可单独关闭的视图，故不显示 ×（关闭整个标签仍走标签上的 ×）。
    const tag = document.createElement("div");
    tag.className = "pane-tag";
    const tagLabel = document.createElement("span");
    tagLabel.className = "pane-tag-label";
    const zoomBtn = document.createElement("button");
    zoomBtn.className = "ghost icon-btn pane-tag-btn main-zoom-btn";
    zoomBtn.setAttribute("data-testid", "main-zoom");
    zoomBtn.title = t("最大化主视图（保留标题栏）");
    zoomBtn.setAttribute("aria-label", zoomBtn.title);
    zoomBtn.innerHTML = PANE_ZOOM_OFF_SVG;
    zoomBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const cur = viewStateRef.current.zoom;
      const mainVid = ensureMainViewId(sessionSid);
      const same = cur && cur.sid === sessionSid && cur.viewId === mainVid;
      viewStateRef.current.zoom = same ? null : { sid: sessionSid, viewId: mainVid };
      wsSaveKickRef.current(); // 缩放态是 ref，随存档走：补一次防抖写
      paneRelayoutRef.current();
      paneFitRef.current();
      // 缩放会隐藏/显示格子并卸掉原落焦元素：布局后把焦点还给当前可见终端
      // （放大时即主视图，还原时按 paneLastFocus 记忆回落），键盘输入不丢一帧。
      focusTermForRef.current(sessionSid);
    });
    const detachBtn = document.createElement("button");
    detachBtn.className = "ghost icon-btn pane-tag-btn main-detach-btn";
    detachBtn.setAttribute("data-testid", "main-detach");
    detachBtn.title = t("关闭此 tmux 视图（回到 shell，tmux 会话继续运行）");
    detachBtn.setAttribute("aria-label", detachBtn.title);
    detachBtn.textContent = "×";
    detachBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const name = sessionsRef.current.find((x) => x.id === sessionSid)?.tmux_attached;
      if (!name) return; // 已分离（按钮应已收起）：幂等
      void (async () => {
        try {
          await invoke("tmux_detach", { sid: sessionSid });
          pushToast("ok", t("已从 tmux 分离：{0}（tmux 会话仍在远端运行）", name));
          void refreshListsRef.current();
          // 按钮随 tmux 视图卸载，焦点会掉到 body：明确还给主视图终端。
          requestAnimationFrame(() => focusTermForRef.current(sessionSid));
        } catch (e) {
          pushToast("err", t("分离 tmux 失败：{0}", errMsg(e)));
        }
      })();
    });
    tag.append(tagLabel, zoomBtn, detachBtn);
    // 分屏窗格的直接控制（Termius 式可见入口）：最大化/还原、交换、退出分屏。
    // 只在 .term-session.pane-* 下由 CSS 显示；动作经 ref 取最新处理函数。
    const splitMaxBtn = document.createElement("button");
    splitMaxBtn.className = "ghost icon-btn pane-tag-btn pane-split-btn pane-max-btn";
    splitMaxBtn.setAttribute("data-testid", "pane-max");
    splitMaxBtn.title = t("最大化此窗格");
    splitMaxBtn.setAttribute("aria-label", splitMaxBtn.title);
    splitMaxBtn.innerHTML = PANE_ZOOM_OFF_SVG;
    splitMaxBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      splitPaneActionRef.current.toggleMax(sessionSid);
    });
    const splitSwapBtn = document.createElement("button");
    splitSwapBtn.className = "ghost icon-btn pane-tag-btn pane-split-btn pane-swap-btn";
    splitSwapBtn.setAttribute("data-testid", "pane-swap");
    splitSwapBtn.title = t("交换两个窗格");
    splitSwapBtn.setAttribute("aria-label", splitSwapBtn.title);
    splitSwapBtn.innerHTML = PANE_SWAP_SVG;
    splitSwapBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      splitPaneActionRef.current.swap(sessionSid);
    });
    const splitExitBtn = document.createElement("button");
    splitExitBtn.className = "ghost icon-btn pane-tag-btn pane-split-btn pane-exit-btn";
    splitExitBtn.setAttribute("data-testid", "pane-exit");
    splitExitBtn.title = t("退出分屏（两个会话都保留）");
    splitExitBtn.setAttribute("aria-label", splitExitBtn.title);
    splitExitBtn.textContent = "×";
    splitExitBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      splitPaneActionRef.current.exit(sessionSid);
    });
    tag.append(splitMaxBtn, splitSwapBtn, splitExitBtn);
    el.appendChild(tag);
    bindTileDrag(tag, () => ensureMainViewId(sessionSid), sessionSid, el);
    // 分屏窗格状态遮罩（每格独立）：只有本格掉线/重连中时蒙住本格，另一格保持可用。
    // 只在分屏槽位下由 CSS 显示；单窗格断线仍走全局 .dead-overlay（分屏场景不再渲染它）。
    const scrim = document.createElement("div");
    scrim.className = "pane-scrim";
    scrim.setAttribute("data-testid", "pane-state-scrim");
    scrim.dataset.state = "Connected";
    const scrimState = document.createElement("b");
    scrimState.className = "pane-scrim-state";
    scrimState.setAttribute("role", "status");
    const scrimHint = document.createElement("span");
    scrimHint.className = "pane-scrim-hint";
    const scrimActions = document.createElement("div");
    scrimActions.className = "pane-scrim-actions";
    // 操作另一格的连接时，键盘输入仍应留在原窗格。
    scrimActions.addEventListener("mousedown", (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
    });
    const scrimReconnect = document.createElement("button");
    scrimReconnect.type = "button";
    scrimReconnect.setAttribute("data-testid", "pane-scrim-reconnect");
    scrimReconnect.textContent = t("重连");
    scrimReconnect.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const s = sessionsRef.current.find((x) => x.id === sessionSid);
      if (s) paneReconnectRef.current(s, "retry");
    });
    // 两个独立按钮，按下时自动重试恰好结束也不会把松开误作手动重连。
    const scrimStop = document.createElement("button");
    scrimStop.type = "button";
    scrimStop.className = "ghost";
    scrimStop.setAttribute("data-testid", "pane-scrim-stop");
    scrimStop.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const s = sessionsRef.current.find((x) => x.id === sessionSid);
      if (s) paneReconnectRef.current(s, "stop");
    });
    const scrimExit = document.createElement("button");
    scrimExit.type = "button";
    scrimExit.className = "ghost";
    scrimExit.setAttribute("data-testid", "pane-scrim-exit");
    scrimExit.textContent = t("退出分屏");
    scrimExit.addEventListener("click", (ev) => {
      ev.stopPropagation();
      splitPaneActionRef.current.exit(sessionSid);
    });
    scrimActions.append(scrimReconnect, scrimStop, scrimExit);
    const scrimCard = document.createElement("div");
    scrimCard.className = "pane-scrim-card";
    scrimCard.append(scrimState, scrimHint, scrimActions);
    scrim.append(scrimCard);
    el.appendChild(scrim);
    // 经典终端的裸路径与 OSC 8 共享预览策略，后者的显示文本可能只有文件名。
    let hoveredFile: PathHit | undefined;
    const showFile = (hit: PathHit) => {
      hoveredFile = hit;
      const session = sessionsRef.current.find(x => x.id === sessionSid);
      let path = hit.path;
      if (sessionSid === sidRef.current && sessionCwdRef.current && !path.startsWith("~/")) {
        try { path = resolveFile(path, sessionCwdRef.current, session?.kind === "local"); }
        catch { /* 无法确认路径时仅显示原文 */ }
      }
      const hint = directPreview(hit) ? t("单击预览文件") : t("按住 Ctrl 或 ⌘ 单击预览文件");
      const title = [session?.host_name, path, hint].join(" · ");
      if (term.element) term.element.title = title;
      return () => {
        if (hoveredFile !== hit) return;
        hoveredFile = undefined;
        if (term.element?.title === title) term.element.removeAttribute("title");
      };
    };
    let leaveOsc: (() => void) | undefined;
    const wantsPreview = (hit: PathHit, ev: MouseEvent) =>
      !isMobilePlatform() && ev.button === 0 && !ev.shiftKey && (ev.metaKey || ev.ctrlKey || directPreview(hit));
    const openWebLink = (ev: MouseEvent, url: string) => {
      if (!/^https?:\/\//i.test(url) || ev.button !== 0) return;
      if (isMobilePlatform()) {
        swallowClickOnce();
        setTouchBar({ kind: "link", x: ev.clientX, y: ev.clientY, url });
        return;
      }
      if (!(ev.metaKey || ev.ctrlKey)) {
        const now = Date.now();
        if (now - linkHintAt > 5000) {
          linkHintAt = now;
          pushToast("info", t("链接未打开：按住 {0} 再单击（终端输出可被远端伪造，避免误点）", isMacPlatform() ? "⌘" : "Ctrl"));
        }
        return;
      }
      openLinkRef.current(sessionSid, url, true);
    };
    // allowProposedApi：SearchAddon（registerDecoration，⌘F 高亮计数）、
    // WebLinksAddon（registerLinkProvider）与 linkHandler（OSC 8 激活）均为 proposed API
    const term = new Terminal({
      // 字号/主题（路线图⑥）走 refs：makeTerm 早于偏好载入，载入后由 changeFontSize/
      // applyDerivedTerminal 对已有实例统一改 options 补齐（二十二轮起主题=派生缓存）。
      // P0 终端品质轮：外观五项（字体族/光标样式/闪烁/滚屏行数/字距）同走 refs，
      // 载入后由 applyTermPrefs 补齐存量实例。
      fontSize: fontRef.current,
      cursorBlink: initialReadOnly ? false : termCursorBlinkRef.current,
      cursorStyle: initialReadOnly ? "underline" : termCursorStyleRef.current,
      scrollback: termScrollbackRef.current,
      letterSpacing: termLetterSpacingRef.current, allowProposedApi: true,
      // UX 二轮精修：xterm 默认字体是 courier-new（Windows 上观感老旧）；行高 1.15 给
      // 行间喘息感；滚轮 100ms 平滑滚动 + Alt 快滚；跨格字形重缩放防框线/符号断裂。
      // UX 六轮：首位内置全量 JetBrains Mono（"JetBrains Mono Term"，styles.css @font-face，
      // 1182 字形含框线/箭头/powerline）——全平台同一等宽字形，框线不再逐格回退系统字体；
      // SF Mono/Cascadia 仅作加载失败兜底。P0 轮起字体族可由用户选（含 Nerd Font 等）。
      fontFamily: termFontFamilyRef.current,
      lineHeight: termLineHeightRef.current,
      // 平滑滚屏（用户反馈 mac 上滚动不跟手）：Windows 滚轮是逐格跳变，100ms 补间
      // 让它顺滑；macOS 触控板给的是像素级连续 delta，xterm 的线性补间每个事件重启
      // 起点、松手后再滑 100ms，反而落后手指——本地终端（Terminal/iTerm/VS Code
      // 默认值 0）都是 1:1 直跟，故 mac 关掉平滑。
      smoothScrollDuration: isMacPlatform() ? 0 : 100,
      // xterm 6 起快滚修饰键固定为 Alt（fastScrollModifier 已移除），只留倍率。
      fastScrollSensitivity: 5,
      rescaleOverlappingGlyphs: true,
      // 字体轮目检（2026-10-23，Edge/WebView2 155 实测）：xterm 6.1 从 Terminal
      // 选项移除了 customGlyphs，WebGL addon 仍默认开启程序化字形，因此在 addon
      // 选项中显式关闭。框线/块元素继续走内置字体字形，避免运行时几何绘制缺格。
      // tmux/彩色底 TUI 的对比度兜底（见 TERM_MIN_CONTRAST）：主题派生只保证
      // 「ANSI 彩字 × 终端底」，管不到程序自带的「彩底 × 黑字」。
      minimumContrastRatio: TERM_MIN_CONTRAST,
      theme: { ...derivedThemeRef.current.theme },
      // OSC 8 超链接激活（T16）：WebLinksAddon 只管裸 URL 正则检测，
      // OSC 8 由核心 linkHandler 路由（不设则核心弹 confirm 对话框）
      linkHandler: {
        // 默认只向 handler 交付 http(s)，file:///… 会丢失并误用标签文字。
        allowNonHttpProtocols: !isMobilePlatform(),
        hover: (_, uri) => {
          const hit = oscFile(uri);
          if (hit) leaveOsc = showFile(hit);
        },
        leave: () => { leaveOsc?.(); leaveOsc = undefined; },
        activate: (ev, uri) => {
          if (/^https?:\/\//i.test(uri)) return openWebLink(ev, uri);
          const hit = oscFile(uri);
          if (!hit || isMobilePlatform() || ev.button !== 0 || ev.shiftKey || term.hasSelection()) return;
          if (wantsPreview(hit, ev)) openLinkRef.current(sessionSid, uri, false);
          else pushToast("info", t("按住 Ctrl 或 ⌘ 单击预览文件"));
        },
      },
    });
    // macOS 中文输入法全角标点首击丢失（xterm 5.5.0 去重门缺陷，见 terminal/xterm-ime-gate.ts）
    patchXtermImeGate(term);
    // 远端 TUI 退出后残留鼠标上报：离开备用屏/回到提示符时自动关协议（KI-001 补强）
    term.loadAddon({ activate() {}, dispose: installMouseModeGuard(term) });
    term.open(el);
    // xterm 先在 screen 记录按下的链接，再在父节点向 TUI 上报鼠标。
    // 预览点击只走本地链接，不能再触发 agy 自己的鼠标动作。
    term.element?.querySelector<HTMLElement>(".xterm-screen")?.addEventListener("mousedown", ev => {
      if (hoveredFile && wantsPreview(hoveredFile, ev) && term.modes.mouseTrackingMode !== "none") {
        ev.preventDefault();
        ev.stopPropagation();
        term.clearSelection();
        term.focus();
      }
    });
    // Linkifier clears hover on leave but caches the last cell. Returning
    // directly to that cell must evaluate the link again (also on desktop).
    term.element?.querySelector(".xterm-screen")?.addEventListener("mouseleave", () => forgetLinkHoverCell(term));
    // 原生菜单/系统粘贴落到 xterm textarea 时，xterm 自带的 DOM paste 监听会直接
    // triggerDataEvent → onData，绕过 pasteTextInto 的危险扫描、多行确认与广播抑制
    // （macOS NSMenu 的 ⌘V 在 WebView keydown 之前就被消费，自定义键处理器收不到）。
    // 在终端容器捕获阶段统一收口：preventDefault + 停传后走人类粘贴同一入口。
    el.addEventListener("paste", (ev) => {
      const e = ev as ClipboardEvent;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      e.preventDefault();
      e.stopImmediatePropagation();
      if (text) pasteTextIntoRef.current(term, sessionSid, text);
    }, true);
    // 精确触摸板 1:1 直跟，经典滚轮保留 100ms 补间（见 terminal/scroll.ts）。
    if (isMacPlatform()) installMacPixelScroll(term);
    else term.loadAddon({ activate() {}, dispose: installAdaptiveSmoothScroll(term, el, 100) });
    // tmux/全屏 TUI 鼠标上报下的滚轮节流：报文按「设置 → 终端 → 滚轮上报频率」
    // 匀速下发（默认 60 次/秒，可跟随刷新率），甩动只保留最新方向/位置，避免远端
    // copy-mode 排队重绘越滚越滞后（见 terminal/wheel-batch.ts）。
    term.loadAddon({ activate() {}, dispose: installWheelBatch(term, { intervalMs: wheelIntervalMs }) });
    // 「回到底部」浮钮（主终端）：普通屏 + 视口离开底部时出现，带剩余行数。
    // ALT 备用屏（全屏 TUI）没有可回的历史，不显示；tmux 格子另挂一份更小的。
    const scrollBottom = document.createElement("button");
    scrollBottom.type = "button";
    scrollBottom.className = "term-scroll-bottom";
    scrollBottom.setAttribute("data-testid", "term-scroll-bottom");
    scrollBottom.hidden = true;
    // 不抢终端焦点：按下即抹掉默认聚焦行为，click 仍会派发
    scrollBottom.addEventListener("pointerdown", (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    scrollBottom.addEventListener("click", (ev) => {
      ev.stopPropagation();
      term.scrollToBottom();
    });
    el.appendChild(scrollBottom);
    let scrollBottomText = "";
    const syncScrollBottom = () => {
      const below = scrollBelow(term);
      if (below <= 0) { if (!scrollBottom.hidden) scrollBottom.hidden = true; return; }
      const label = t("↓ 回到底部（下方 {0} 行）", below);
      if (label !== scrollBottomText) { scrollBottomText = label; scrollBottom.textContent = label; }
      if (scrollBottom.hidden) scrollBottom.hidden = false;
    };
    term.onScroll(syncScrollBottom);
    // 回滚满提示（P2，仅主终端）：每会话一次；≥500ms 节流，避免逐帧判定。
    // tmux 格子不提示——远端自己管缓冲，说「本地回滚满」会撒谎。
    let lastScrollbackCheck = 0;
    term.onWriteParsed(() => {
      syncTrimmedScrollback(term);
      syncScrollBottom();
      const now = Date.now();
      if (now - lastScrollbackCheck < 500) return;
      lastScrollbackCheck = now;
      if (scrollbackWarnRef.current.has(sessionSid)) return;
      if (!isScrollbackFull(term)) return;
      scrollbackWarnRef.current.add(sessionSid);
      pushToast("info", t("终端回滚已满（{0} 行历史）：更早输出已丢弃；可在「设置 → 终端 → 回滚行数」调大上限", term.options.scrollback ?? 0));
    });
    // 扩展字符宽度（P0 终端品质轮）：CJK/emoji 宽度按 Unicode 11 表判定——xterm 内置
    // 表基于 Unicode 6，中文/emoji 混排会串格（宽字符占 1 列、ZWJ 序列拆散）。新版表
    // 严格更好，不设开关，恒开。
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    // 渲染器（P0 轮起二选一）：连字依赖 character joiner，仅 DOM 渲染器实现，与 WebGL
    // 合成互斥——连字开则不上 WebGL，关则维持 UX 八轮的 WebGL 优先：高吞吐输出（构建
    // 日志/大 cat）下 DOM 渲染器是首要 CPU 瓶颈；初始化失败（无 GPU/远程桌面）或运行中
    // 上下文丢失时释放 addon 自动回落 DOM 渲染器，主题热更与搜索装饰不受影响
    let webgl: WebglAddon | null = null;
    let liga: LigaturesAddon | null = null;
    if (termLigaRef.current) {
      liga = new LigaturesAddon();
      term.loadAddon(liga);
    } else if (glInUse() < WEBGL_BUDGET) {
      // 全局预算闸门（#22）：主终端此前无条件挂 WebGL，多标签涨破浏览器 ~16 上限
      // 触发驱逐回落 DOM。超预算的新实例先落 DOM，焦点切到它时由提升 effect 收回
      // 一个后台主终端的名额让给它（见 sid 提升 effect）。
      try {
        const w = new WebglAddon({ customGlyphs: false });
        w.onContextLoss(() => { try { w.dispose(); } catch { /* 已释放 */ } const e = termsRef.current.get(sessionSid); if (e?.webgl === w) e.webgl = null; });
        term.loadAddon(w);
        webgl = w;
      } catch { webgl = null; /* DOM 渲染器兜底 */ }
    }
    // 终端内搜索（⌘F，T16）：每会话独立实例，高亮随会话保留
    const searchAddon = new SearchAddon();
    searchAddon.onDidChangeResults((r) => {
      // 只更新「当前正在搜的那个终端」的计数：面板格与主视图各有一个实例，
      // 不设门会让背后实例的回调把面板查找的 1/N 覆盖掉
      if (searchAddonRef.current === searchAddon) {
        setSearchResults({ resultCount: r.resultCount, resultIndex: r.resultIndex });
      }
    });
    term.loadAddon(searchAddon);
    term.loadAddon(new WebLinksAddon(openWebLink));
    term.registerLinkProvider(pathLinkProvider(term, (hit, ev) => {
      if (ev.button !== 0 || ev.shiftKey || term.hasSelection()) return;
      if (wantsPreview(hit, ev)) {
        openLinkRef.current(sessionSid, hit.text, false);
        return;
      }
      Promise.resolve(inTauri ? clipboard.writeText(hit.text) : navigator.clipboard?.writeText(hit.text))
        .then(() => pushToast("ok", t("已复制路径 {0}", hit.text)))
        .catch(() => pushToast("err", t("复制路径失败（权限拒绝或窗口无焦点）")));
    }, showFile));
    // 图片协议（P2）：sixel + iTerm2（OSC 1337）内嵌图渲染，恒开（ghostty/iTerm
    // 语义；ssh 里 cat 图片/带图工具直接可见）。默认存储上限内自动淘汰最旧图。
    const imgAddon = new ImageAddon();
    term.loadAddon(imgAddon);
    // 远程设置的标题（OSC 0/2，T16）：按会话记录，显示在终端头部。
    // 稳定轮：远端可高频刷标题（时钟/循环 printf）——150ms 合帧 + 同值跳过，
    // 不再逐条 setState 整树重渲染（OSC 133 标记同款去抖口径）
    let titlePending: string | null = null;
    let titleTimer: number | null = null;
    term.onTitleChange((t) => {
      if (!t) return;
      titlePending = t;
      if (titleTimer === null) {
        titleTimer = window.setTimeout(() => {
          titleTimer = null;
          const v = titlePending;
          titlePending = null;
          if (v) setOscTitles((prev) => (prev[sessionSid] === v ? prev : { ...prev, [sessionSid]: v }));
        }, 150);
      }
    });
    // 十五轮：选中即复制——划选非空立即写系统剪贴板（清选不写；PuTTY/Xshell 语义）。
    // onSelectionChange 是 IEvent<void>（xterm 5.5），选区内容回调里自取
    term.onSelectionChange(() => {
      if (!copyOnSelectRef.current) return;
      const sel = term.getSelection();
      if (!sel) return;
      Promise.resolve(inTauri ? clipboard.writeText(sel) : navigator.clipboard?.writeText(sel)).catch(() => {});
    });
    // 十六轮：BEL→标签闪烁（恒开，6s 自清）+ 系统通知（开关+窗口失焦门+每会话 10s 节流）。
    // 长命令完成的通用信号：用户切走窗口后远端任务结束/需要关注时主动提示。
    // P2-c：OSC 9（远端主动通知，iTerm2 惯例）走同一通路——闪烁恒开，通知同门同节流；
    // 策略即既有「响铃时系统通知」开关，不另立旋钮。
    let bellLit = false;
    const flashAndNotify = (body: string, suffix = "") => {
      // 稳定轮：BEL 风暴闸——已亮则跳过（远端循环 \007 曾每条造新 Set + 新
      // 6s timer 打满渲染）；亮/灭沿只在边沿各 setState 一次
      if (!bellLit) {
        bellLit = true;
        setBellSids((cur) => new Set(cur).add(sessionSid));
        setTimeout(() => {
          bellLit = false;
          setBellSids((cur) => { const n = new Set(cur); n.delete(sessionSid); return n; });
        }, 6000);
      }
      if (!bellNotifyRef.current || !inTauri) return;
      if (document.hasFocus()) return;
      const now = Date.now();
      if (now - (lastBellNotifRef.current.get(sessionSid) ?? 0) < 10_000) return;
      lastBellNotifRef.current.set(sessionSid, now);
      void (async () => {
        const source = sessionsRef.current.find(x => x.id === sessionSid);
        if (!source) return;
        const host = source.host_name;
        try {
          let granted = await isPermissionGranted();
          if (!granted) granted = (await requestPermission()) === "granted";
          if (granted) sendNotification({ id: notificationTarget(source), title: `🔔 ${host}${suffix}`, body });
        } catch { /* 通知失败静默——标签闪烁仍在 */ }
      })();
    };
    const background = () => sidRef.current !== sessionSid || !document.hasFocus();
    term.onBell(() => {
      if (background()) signalAgent(sessionSid);
      flashAndNotify(t("终端响铃（BEL）：远端可能有命令完成或需要关注"), t(" — 终端响铃"));
    });
    term.parser.registerOscHandler(9, (data) => {
      // ConEmu 的 OSC 9;4 是进度条，不是用户通知。
      if (data.startsWith("4;")) return false;
      const agent = background() && data && signalAgent(sessionSid);
      flashAndNotify(agent ? agent.name + " · " + t("等待关注") : data.slice(0, 200) || t("远端通知"));
      return true;
    });
    term.parser.registerOscHandler(777, (data) => {
      if (data.startsWith("TinySSH;")) {
        if (termsRef.current.get(sessionSid)?.term === term &&
            sessionsRef.current.some(s => s.id === sessionSid && s.state === "Connected")) {
          refreshAgents(sessionSid);
          const notice = hookNotice(sessionSid, data, background());
          if (notice) flashAndNotify(notice.name + " · " + noticeText(notice));
        }
        return true;
      }
      if (!background() || !data.startsWith("notify;")) return false;
      const agent = signalAgent(sessionSid);
      if (!agent) return false;
      flashAndNotify(agent.name + " · " + t("等待关注"));
      return true;
    });
    term.parser.registerOscHandler(52, (data) => osc52ConsumeRef.current(sessionSid, data));
    // OSC 133 唤醒命令块视图。用途只从核心的命令块读取，不看按键、标题或输出。
    let blocksMarkTimer: number | null = null;
    term.parser.registerOscHandler(133, (data) => {
      const parts = data.split(";");
      const kind = parts[0]?.trim();
      if (kind === "A" || kind === "B" || kind === "C" || kind === "D") {
        if ((kind === "A" || kind === "D") && term.buffer.active.type === "normal" &&
            term.options.vtExtensions?.kittyKeyboard) resetExtendedKeys(term);
        marked.current.add(term);
        if (kind === "C" || kind === "D") commandEpoch.current.set(term, (commandEpoch.current.get(term) ?? 0) + 1);
        if (kind === "C") {
          const session = sessionsRef.current.find(s => s.id === sessionSid);
          if (session?.state === "Connected") beginCommand(session, () =>
            termsRef.current.get(sessionSid)?.term === term &&
            sessionsRef.current.some(s => s.id === sessionSid && s.state === "Connected"));
        } else if (kind === "A") endCommand(sessionSid, "prompt");
        if (blocksMarkTimer === null) {
          blocksMarkTimer = window.setTimeout(() => {
            blocksMarkTimer = null;
            blocksActivityRef.current(sessionSid);
          }, 16);
        }
      }
      // 块失败通知：D 标记带退出码（`133;D;<code>`，FinalTerm/iTerm2 惯例）且非零
      // 时提示。标签闪烁恒开；系统通知走「响铃时系统通知」既有开关 + 窗口失焦门
      // + 节流（flashAndNotify 内建——与 OSC 9 同款策略，不另立旋钮）；当前会话
      // 不 toast（正看着终端，失败直接可见），后台会话才 toast 点名失败命令
      // （read_blocks 取最新块对账——D 广播前屏幕已吃进标记，块必已闭合；取不到
      // 或退出码对不上就只报退出码，不虚构命令）。每会话 10s 节流防失败循环刷屏。
      if (kind === "D") {
        const code = /^\d{1,3}$/.test(parts[1]?.trim() ?? "") ? Number(parts[1]) : NaN;
        const agent = endCommand(sessionSid, background() && Number.isInteger(code) ? code : "prompt");
        if (agent === "completed") {
          flashAndNotify(t("长命令已完成"));
          return false;
        }
        if (agent && background() && Number.isInteger(code)) {
          // 只报告程序退出，不从文本猜测批准请求。通知中不带启动参数和路径。
          flashAndNotify(t("{0} 已退出（退出码 {1}）", agent.name, code));
          return false;
        }
        if (Number.isInteger(code) && code !== 0) {
          flashAndNotify(t("❌ 命令失败（exit {0}）", code), t(" — 命令失败"));
          if (sidRef.current !== sessionSid) {
            const now = Date.now();
            if (now - (lastFailToastRef.current.get(sessionSid) ?? 0) >= 10_000) {
              lastFailToastRef.current.set(sessionSid, now);
              void (async () => {
                let cmd = "";
                try {
                  const rows = await invoke("read_blocks", { sid: sessionSid, limit: 1 }) as BlockInfo[];
                  const hit = rows?.[rows.length - 1];
                  if (hit && hit.exit_code === code) cmd = hit.command;
                } catch { /* 取不到就只报退出码 */ }
                const host = sessionsRef.current.find((x) => x.id === sessionSid)?.host_name ?? t("该会话");
                pushToast("err", t("❌ {0} 命令失败（exit {1}）{2}", host, code, cmd ? `：${cmd}` : ""));
              })();
            }
          }
        }
      }
      return false; // 不消费：xterm 维持对 133 的默认忽略，后续行为不变
    });
    // dev 门控探针钩子（e2e/冒烟专用；release 构建不存在）：
    // 暴露 xterm 实例供注入脚本做全缓冲断言（B11 无丢字/重复）
    if (import.meta.env.DEV) {
      const w = window as unknown as { __t_terms?: Map<string, Terminal>; __t_liga?: Set<string>; __t_pathmatch?: typeof matchPaths; __t_img?: Map<string, ImageAddon>; __t_gl?: () => { budget: number; inUse: number } };
      w.__t_terms ??= new Map();
      w.__t_terms.set(sessionSid, term);
      // P0 轮：连字生效集合（character joiner 不进 options，无公开可读面——spec 断言用）
      w.__t_liga ??= new Set();
      if (liga) w.__t_liga.add(sessionSid); else w.__t_liga.delete(sessionSid);
      // 可点击路径（P2）：纯匹配器直测面
      w.__t_pathmatch = matchPaths;
      // 图片协议（P2）：addon 实例（getImageAtBufferCell 断言渲染发生）
      w.__t_img ??= new Map();
      w.__t_img.set(sessionSid, imgAddon);
      // WebGL 预算探针面（#22）：预算与在用计数，供探针核对「应用意图 vs 浏览器真实存活」
      w.__t_gl = () => ({ budget: WEBGL_BUDGET, inUse: glInUse() });
    }
    // 键盘保真：Ctrl+C/D/L、方向键、Esc、Tab、F 键全部原样进 PTY；
    // 只拦 macOS ⌘ 组合（剪贴板/防误触），不干扰任何控制键。
    // Option/Alt 的 Meta 转发在 window 捕获层做（见下方 onKey）——WKWebView 里
    // ⌥字母 会进文本输入系统变特殊字符（⌥b=∫），xterm 层的 keydown 收不到。
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      if (!ev.metaKey) return true;
      const key = ev.key.toLowerCase();
      if (key === "c") {
        if (term.hasSelection()) {
          const sel = term.getSelection();
          // Tauri 原生剪贴板（无 WKWebView 授权气泡）；浏览器 demo 走 navigator
          Promise.resolve(inTauri ? clipboard.writeText(sel) : navigator.clipboard?.writeText(sel))
            .catch(() => {});
          ev.preventDefault();
          return false;
        }
        return true; // 无选中 → xterm 原生 copy 事件
      }
      if (key === "v") {
        // R25 §318：粘贴语义收口在 pasteTextInto（终端右键「粘贴」同源）
        Promise.resolve(inTauri
          ? clipImage.read().then((t) => pasteTextIntoRef.current(term, sessionSid, t))
          : navigator.clipboard?.readText().then((t) => pasteTextIntoRef.current(term, sessionSid, t))
        ).catch(() => {});
        ev.preventDefault();
        return false;
      }
      if (key === "a") {
        term.selectAll();
        ev.preventDefault();
        return false;
      }
      if (key === "f") {
        // ⌘F 走统一 keymap（R13 §7.2 同一分发源）——window 捕获层已处理绝大多数
        // 场景，此处兜底同源解析。模态期 resolveAction 返回 null → 落到下方兜底吞掉。
        const a = resolveAction(ev, {
          modal: modalRef.current,
          native: inTauri,
          inForm: false, // 此处理器只在 xterm textarea 焦点下触达，不属表单焦点
          hasSessions: sessionsRef.current.length > 0,
          hasActiveTab: !!sidRef.current,
          keymap: keymapRef.current,
        });
        if (a && dispatchRef.current(a)) {
          ev.preventDefault();
          ev.stopPropagation();
          return false;
        }
      }
      // 其余 ⌘ 快捷键（⌘R 刷新等）不得进入终端
      ev.preventDefault();
      ev.stopPropagation();
      return false;
    });
    // onData 直接归属本会话：终端实例与会话一一对应，无 stale closure。
    let deadWarned = false;
    term.onData((d) => {
      // 触摸板/鼠标悬停防护：远端开启 any-motion（1003）后，无按键移动会被
      // xterm 编码成 SGR/X10 报告；应用退出而模式未复位时，这些报告会原样进 PTY
      // 并被 shell 回显成满屏 `35;x;yM`。只丢弃无按键移动，点击/拖动/滚轮保留。
      // 普通屏里出现移动报告几乎必然是残留协议（真正需要 hover 的 TUI 都在备用屏）：
      // 顺手关掉协议，后续滚轮/点击不再继续灌报文（无 shell 集成的场景也能自愈）。
      const data = stripMotionOnlyMouseReports(d);
      if (data !== d && term.buffer.active.type === "normal") resetMouseReporting(term);
      if (!data) return;
      // 死会话/断线输入拦截（P2-7 + R26 §6.4）：PTY 已死（含自动重连中——通道
      // 不存在），键入只会静默进黑洞或排队给未来连接——明说，不假装
      const targetSession = sessionsRef.current.find((x) => x.id === sessionSid);
      if (targetSession?.state === "Connected" && targetSession.persistent_read_only) {
        noteObserveInputBlockedRef.current(sessionSid);
        return;
      }
      const st = targetSession?.state;
      if (st && inputBlockedState(st)) {
        if (!deadWarned) {
          deadWarned = true;
          const why = st === "Disconnected" ? t("会话已断开") : t("网络中断（自动重连中）");
          term.write(`\r\n\x1b[33m⚠ ${t("{0}——键入未发送。", why)}\x1b[0m\r\n`);
        }
        return;
      }
      deadWarned = false;
      // 主视图 attach 了 tmux 时 C-b 同样武装（见 tmuxPrefixArm）：前缀后一键的输入法标点还原；
      // 消费的是 C-b $ → 改名框要弹，排补探针让名牌在改名提交后跟上；别的前缀和弦
      //（C-b s / ( / ) / L 换会话、C-b d 分离）之后也补——名牌显示的是「本视图的
      // 客户端接在哪个会话上」，核心只能靠探针读清单对账，不补就要等下次开菜单
      const { keys, chord, dollar } = takeTmuxPrefixKey(sessionSid, data);
      if (dollar) scheduleTmuxProbeFollow(sessionSid, TMUX_FOLLOW_RENAME);
      else if (chord) scheduleTmuxProbeFollow(sessionSid, TMUX_FOLLOW_CHORD);
      if (keys) activityRef.current.keyed(sessionSid); // 标签活跃度：本地输入的回显不算输出
      invoke("send_keys", { sid: sessionSid, keys }).catch((e) => {
        if (warnUnconfirmed(sessionSid, e)) return;
        term.write(`\r\n\x1b[31m✕ ${errMsg(e)}\x1b[0m\r\n`);
      });
      // 广播扇出（P2-a）：主发之后复制到勾选会话（目标逐会话过离线闸，见 broadcastSendRef）
      if (!bcastSuppressRef.current && broadcastRef.current.length && !isSessionKeySequence(keys)) {
        broadcastSendRef.current(sessionSid, keys);
      }
    });
    return {
      term, el, search: searchAddon, tag, tagLabel, zoomBtn, detachBtn,
      splitMaxBtn, splitSwapBtn, splitExitBtn,
      scrim, scrimState, scrimHint, scrimReconnect, scrimStop, scrimExit,
      feed: null as OutputFeed | null, webgl, liga,
    };
  }, []);

  // ---- tmux 面板（一标签多 tmux 会话）：格子 xterm 工厂 / 订阅 / 销毁 / 布局 ----
  // 主终端工厂的精简同构：字体/主题/光标/滚屏同走 refs；WebGL 按预算挂、上下文丢失
  // 回落 DOM；不挂搜索/路径链接，OSC 只挂 52（剪贴板写入策略与主终端同一套——tmux
  // 复制模式与 claude code 的复制都走它）。格子定位是「同时看」，深度操作切主视图。
  // 输入直写格子通道（tmux_pane_input），绝不经主会话 send_keys。
  const closeTmuxPaneRef = useRef<(sid: string, paneId: number) => Promise<void>>(async () => {});
  const paneClosedRef = useRef<Map<string, number>>(new Map());
  const makePaneTerm = useCallback((sid: string, paneId: number, name: string): PaneTermEntry | null => {
    const mount = termRef.current;
    if (!mount) return null;
    // 视图身份先认领：同一 tmux 会话名重建/重连时沿用同一个 viewId，布局树/最大化/
    // 落焦里的引用因此跨重连成立；改名走映射搬运（对账 effect），viewId 不变。
    const viewId = adoptPaneViewId(sid, name);
    const cell = document.createElement("div");
    cell.className = "tmux-cell";
    cell.dataset.sid = sid;
    cell.dataset.paneId = String(paneId);
    cell.dataset.tmux = name;
    cell.dataset.viewId = viewId;
    cell.setAttribute("data-testid", "tmux-cell");
    cell.style.display = "none";
    const head = document.createElement("div");
    head.className = "tmux-cell-head";
    const label = document.createElement("span");
    label.className = "tmux-cell-name mono";
    label.setAttribute("data-testid", "tmux-cell-name");
    label.textContent = name;
    const stateTag = document.createElement("span");
    stateTag.className = "tmux-cell-state";
    stateTag.textContent = t("已断开 · 重连后自动恢复");
    // 最大化/还原（用户拍板：在 × 左边；放大保留外框——标题栏常显，还原钮就在框上）
    const zoomBtn = document.createElement("button");
    zoomBtn.className = "ghost icon-btn tmux-cell-zoom";
    zoomBtn.setAttribute("data-testid", "tmux-cell-zoom");
    zoomBtn.title = t("最大化窗格（保留标题栏）");
    zoomBtn.setAttribute("aria-label", zoomBtn.title);
    zoomBtn.innerHTML = PANE_ZOOM_OFF_SVG;
    zoomBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const cur = viewStateRef.current.zoom;
      const same = cur && cur.sid === sid && cur.viewId === viewId;
      viewStateRef.current.zoom = same ? null : { sid, viewId };
      wsSaveKickRef.current(); // 同主视图缩放
      paneRelayoutRef.current();
      paneFitRef.current();
      // 同主视图缩放：还原后焦点回到该格（仍可见），放大时落在被放大的格上。
      focusTermForRef.current(sid);
    });
    const closeBtn = document.createElement("button");
    closeBtn.className = "ghost icon-btn tmux-cell-close";
    closeBtn.setAttribute("data-testid", "tmux-cell-close");
    closeBtn.title = t("关闭窗格（只断开此视图，tmux 会话继续运行）");
    closeBtn.setAttribute("aria-label", closeBtn.title);
    closeBtn.textContent = "×";
    head.append(label, stateTag, zoomBtn, closeBtn);
    const body = document.createElement("div");
    body.className = "tmux-cell-body";
    cell.append(head, body);
    mount.appendChild(cell);
    const term = new Terminal({
      fontSize: fontRef.current, cursorBlink: termCursorBlinkRef.current,
      cursorStyle: termCursorStyleRef.current, scrollback: termScrollbackRef.current,
      letterSpacing: termLetterSpacingRef.current, allowProposedApi: true,
      fontFamily: termFontFamilyRef.current, lineHeight: termLineHeightRef.current,
      smoothScrollDuration: isMacPlatform() ? 0 : 100,
      // xterm 6 起快滚修饰键固定为 Alt（fastScrollModifier 已移除），只留倍率。
      fastScrollSensitivity: 5,
      rescaleOverlappingGlyphs: true,
      // 格子恒显示 tmux（默认样式就是彩底黑字），对比度兜底无条件开
      minimumContrastRatio: TERM_MIN_CONTRAST,
      theme: { ...derivedThemeRef.current.theme },
    });
    // tmux 格子与主终端同一输入法路径（原型已装则幂等跳过）
    patchXtermImeGate(term);
    // tmux 格子同样防残留上报（tmux 自身退出/崩溃时 1003 可能留着）
    term.loadAddon({ activate() {}, dispose: installMouseModeGuard(term) });
    term.open(body);
    // Linkifier clears hover on leave but caches the last cell. Returning
    // directly to that cell must evaluate the link again (also on desktop).
    term.element?.querySelector(".xterm-screen")?.addEventListener("mouseleave", () => forgetLinkHoverCell(term));
    // 与主终端同一收口：系统粘贴不得绕过 pasteTextInto（危险/多行确认、面板格子存活门）。
    body.addEventListener("paste", (ev) => {
      const e = ev as ClipboardEvent;
      const text = e.clipboardData?.getData("text/plain") ?? "";
      e.preventDefault();
      e.stopImmediatePropagation();
      if (text) pasteTextIntoRef.current(term, sid, text, key);
    }, true);
    term.loadAddon({ activate() {}, dispose: installAdaptiveSmoothScroll(term, body, isMacPlatform() ? 0 : 100) });
    // 面板格子与主终端同一滚轮节流路径（同一频率设置，tmux 鼠标上报时避免远端排重绘）
    term.loadAddon({ activate() {}, dispose: installWheelBatch(term, { intervalMs: wheelIntervalMs }) });
    // 「回到底部」浮钮（tmux 格子，小号）：视口离开底部才出现。远端 copy-mode 由
    // tmux 接管视口——鼠标上报开着时滚轮直发远端，本地 viewportY 不动，故此处
    // 自然不出现（只看本地真滚过的场景，不谎报远端缓冲）。
    const scrollBottom = document.createElement("button");
    scrollBottom.type = "button";
    scrollBottom.className = "term-scroll-bottom pane";
    scrollBottom.setAttribute("data-testid", "pane-scroll-bottom");
    scrollBottom.hidden = true;
    scrollBottom.addEventListener("pointerdown", (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    scrollBottom.addEventListener("click", (ev) => {
      ev.stopPropagation();
      term.scrollToBottom();
    });
    body.appendChild(scrollBottom);
    let scrollBottomText = "";
    const syncScrollBottom = () => {
      const below = scrollBelow(term);
      if (below <= 0) { if (!scrollBottom.hidden) scrollBottom.hidden = true; return; }
      const label = t("↓ 回到底部（下方 {0} 行）", below);
      if (label !== scrollBottomText) { scrollBottomText = label; scrollBottom.textContent = label; }
      if (scrollBottom.hidden) scrollBottom.hidden = false;
    };
    term.onScroll(syncScrollBottom);
    term.onWriteParsed(syncScrollBottom);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    // 面板格也有查找（与主终端同款实例）：⌘F 聚焦哪格就搜哪格，不再只搜背后主视图
    const searchAddon = new SearchAddon();
    searchAddon.onDidChangeResults((r) => {
      if (searchAddonRef.current === searchAddon) {
        setSearchResults({ resultCount: r.resultCount, resultIndex: r.resultIndex });
      }
    });
    term.loadAddon(searchAddon);
    let webgl: WebglAddon | null = null;
    let liga: LigaturesAddon | null = null;
    // 渲染器与主终端同构（找茬四轮 C3）：连字开=DOM+LigaturesAddon（joiner 仅
    // DOM 实现）、关=WebGL 优先按全局预算（#22 起主终端与格子共用 WEBGL_BUDGET，
    // 计数走 glInUse()，不再各自算）——此前格子恒挂 WebGL，用户开连字后主视图
    // 走 DOM、格子仍 WebGL，同一屏两种字形引擎（连字只对主视图生效）。
    if (termLigaRef.current) {
      try {
        liga = new LigaturesAddon();
        term.loadAddon(liga);
      } catch { liga = null; }
    } else if (glInUse() < WEBGL_BUDGET) {
      try {
        const w = new WebglAddon({ customGlyphs: false });
        w.onContextLoss(() => { try { w.dispose(); } catch { /* 已释放 */ } const e = paneTermsRef.current.get(`${sid}:${paneId}`); if (e?.webgl === w) e.webgl = null; });
        term.loadAddon(w);
        webgl = w;
      } catch { webgl = null; /* DOM 渲染器兜底 */ }
    }
    // 名字现取（改名跟随会把条目名换掉，闭包钉建格时参数=询问卡源标签停在旧名）
    term.parser.registerOscHandler(52, (data) => {
      const curName = paneTermsRef.current.get(`${sid}:${paneId}`)?.name ?? name;
      return osc52ConsumeRef.current(sid, data, curName);
    });
    term.loadAddon(new WebLinksAddon((ev, url) => {
      // 格子与主终端同一移动端语义：点按弹浮条；桌面保持原有「裸点即开」
      if (isMobilePlatform()) {
        swallowClickOnce();
        setTouchBar({ kind: "link", x: ev.clientX, y: ev.clientY, url });
        return;
      }
      openLinkRef.current(sid, url, true);
    }));
    term.onSelectionChange(() => {
      if (!copyOnSelectRef.current) return;
      const sel = term.getSelection();
      if (!sel) return;
      Promise.resolve(inTauri ? clipboard.writeText(sel) : navigator.clipboard?.writeText(sel)).catch(() => {});
    });
    const key = `${sid}:${paneId}`;
    // 面板格同样接 BEL / OSC 9（与主终端同一套开关与失焦门）：此前只有主视图会
    // 闪标签/发通知，面板里跑的长命令结束完全无声。格子标题亮 6s 作为就地信号。
    let paneBellLit = false;
    const paneBell = (body: string) => {
      if (!paneBellLit) {
        paneBellLit = true;
        cell.classList.add("bell");
        setTimeout(() => { paneBellLit = false; cell.classList.remove("bell"); }, 6000);
      }
      if (!bellNotifyRef.current || !inTauri) return;
      if (document.hasFocus()) return;
      const now = Date.now();
      if (now - (lastBellNotifRef.current.get(key) ?? 0) < 10_000) return;
      lastBellNotifRef.current.set(key, now);
      void (async () => {
        const source = sessionsRef.current.find(x => x.id === sid);
        if (!source) return;
        const host = source.host_name;
        try {
          let granted = await isPermissionGranted();
          if (!granted) granted = (await requestPermission()) === "granted";
          if (granted) sendNotification({ id: notificationTarget(source), title: `🔔 ${host} · ${name}`, body });
        } catch { /* 通知失败静默——格子标题闪烁仍在 */ }
      })();
    };
    term.onBell(() => paneBell(t("终端响铃（BEL）：远端可能有命令完成或需要关注")));
    term.parser.registerOscHandler(9, (data) => { paneBell(data.slice(0, 200) || t("远端通知")); return true; });
    // 背景合批节流（#22）：格子隐藏（整标签切走 / 被最大化挤出）时输出合批降频，
    // 不再逐帧解析+渲染抢 CPU；applyPanes 改显示时 resume 冲净，恢复后一字不差。
    const throttle = createOutputThrottle({
      term, isVisible: () => cell.style.display !== "none",
      onOutput: (visible) => activity.note(sid, visible), // 标签活跃度：格子输出记在所属会话名下
    });
    const entry: PaneTermEntry = { sid, paneId, name, viewId, term, cell, body, zoomBtn, search: searchAddon, webgl, liga, bornAt: performance.now(), alive: true, deadWarned: false, throttle };
    // ⌘ 组合（mac）：复制/粘贴/全选作用于本格，其余 ⌘ 不进格子通道（主终端同口径）
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown" || !ev.metaKey) return true;
      const k = ev.key.toLowerCase();
      if (k === "c") {
        if (!term.hasSelection()) return true;
        const sel = term.getSelection();
        Promise.resolve(inTauri ? clipboard.writeText(sel) : navigator.clipboard?.writeText(sel)).catch(() => {});
      } else if (k === "v") {
        Promise.resolve(inTauri ? clipboard.readText() : navigator.clipboard?.readText())
          .then((txt) => { if (txt) pasteTextIntoRef.current(term, sid, txt, key); })
          .catch(() => {});
      } else if (k === "a") {
        term.selectAll();
      }
      ev.preventDefault();
      ev.stopPropagation();
      return false;
    });
    term.onData((d) => {
      // 同主终端：丢弃触摸板/悬停产生的无按键移动报告，避免灌进 tmux 面板。
      // 普通屏里的移动报告按残留协议处理（关掉后续报文），备用屏的 TUI 不受影响。
      const data = stripMotionOnlyMouseReports(d);
      if (data !== d && term.buffer.active.type === "normal") resetMouseReporting(term);
      if (!data) return;
      if (!entry.alive) {
        warnDeadPane(entry);
        return;
      }
      entry.deadWarned = false;
      // 消费的是 C-b $ → 格子里改名框要弹：排补探针（标题随对账跟上）
      const { keys, dollar } = takeTmuxPrefixKey(key, data);
      if (dollar) scheduleTmuxProbeFollow(sid, TMUX_FOLLOW_RENAME);
      if (keys) activityRef.current.keyed(sid); // 格子的输出记在所属会话名下，输入同口径
      invoke("tmux_pane_input", { sid, paneId, keys }).catch((e) => {
        term.write(`\r\n\x1b[31m✕ ${errMsg(e)}\x1b[0m\r\n`);
      });
    });
    closeBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void closeTmuxPaneRef.current(sid, paneId);
    });
    // 点格子标题栏即聚焦本格（按钮除外）；焦点格指示走 CSS :focus-within（主视图同判据）
    head.addEventListener("mousedown", (ev) => {
      if (ev.target === closeBtn || ev.target === zoomBtn) return;
      ev.preventDefault();
      term.focus();
    });
    head.title = t("拖动标题栏可移动位置：落在格子中央互换，落在边缘对半分开");
    bindTileDrag(head, viewId, sid, cell);
    // 调试/取证钩子（曾仅 DEV 注册——真机 release 排障读不到表，改为无条件注册；
    // 两行 Map 开销，disposePane 同步删除）
    const w = window as unknown as { __t_pane_terms?: Map<string, Terminal>; __t_pane_layout?: Map<string, PaneNode> };
    w.__t_pane_terms ??= new Map();
    w.__t_pane_terms.set(key, term);
    w.__t_pane_layout = viewStateRef.current.layout; // 工作空间轮：布局树取证（同一 Map 引用）
    return entry;
  }, []);

  // 被摘的格子握着焦点时记一笔：同一视图随后在本标签重建（掉线重连原位换装）→ 排版后
  // 焦点交给它，而不是留在兜底的主终端（用户以为还在原格里，接着打的字会进主视图）
  const paneFocusHandoffRef = useRef<{ sid: string; viewId: string; at: number } | null>(null);
  // forgetViewId=false：同名继任格马上要来（掉线重连换装，pane_id 变了但 tmux 会话还是
  // 那一个）——「名 → 视图 id」映射留住，新格认领同一个视图 id，落焦交接与布局树才接得上。
  // 只有视图真的走了（远端结束、用户关格、会话关闭）才忘。
  const disposePane = useCallback((key: string, forgetViewId = true) => {
    const e = paneTermsRef.current.get(key);
    if (!e) return;
    const hadFocus = e.cell.contains(document.activeElement);
    paneTermsRef.current.delete(key);
    if (viewStateRef.current.focus.get(e.sid) === e.viewId) {
      const m = mainViewIdOf(e.sid);
      if (m) viewStateRef.current.focus.set(e.sid, m);
      else viewStateRef.current.focus.delete(e.sid);
    }
    if (forgetViewId) forgetPaneViewId(e.sid, e.name, e.viewId);
    detachWebgl(e);
    e.throttle.dispose();
    try { e.term.dispose(); } catch { /* 已释放 */ }
    e.cell.remove();
    // 被摘的格子握着焦点：元素移除不触发 focusout，焦点会悬空在 body（mac 原生 Ctrl
    // 拦截还会按残留的 pane_id 改投死格）——交还活动会话的主终端
    if (hadFocus && sidRef.current) {
      paneFocusHandoffRef.current = { sid: e.sid, viewId: e.viewId, at: Date.now() };
      termsRef.current.get(sidRef.current)?.term.focus();
    }
    (window as unknown as { __t_pane_terms?: Map<string, Terminal> }).__t_pane_terms?.delete(key);
  }, []);

  // 建格并订阅格子输出（单订阅者：订阅即接走核心侧积压——attach 首屏重绘随之到达）。
  // 通道回调先核对实例仍在册：格子已销毁后迟到的帧不得写进已 dispose 的终端。
  const ensurePaneTerm = useCallback(async (sid: string, paneId: number, name: string) => {
    const key = `${sid}:${paneId}`;
    if (paneTermsRef.current.has(key)) return;
    const made = makePaneTerm(sid, paneId, name);
    if (!made) return;
    paneTermsRef.current.set(key, made);
    const channel = MkChannel();
    channel.onmessage = (msg) => {
      if (paneTermsRef.current.get(key) !== made) return;
      // 流终结（核心已摘除此格：用户 exit / C-b d / 重建换装 / 会话关闭）：即刻对账
      // 而非干等 3s 快照；pane_id 永不复用，同键 5s 内不因在途旧快照重建
      if (msg === "eof") {
        paneClosedRef.current.set(key, Date.now());
        // 收尾提示（[detached ...]/[exited]）与 EOF 同批到达：xterm 的写入是排队
        // 异步解析的，若快照先回来把格子摘掉，lastTmuxNotice 会读到空缓冲、toast
        // 退化成「远端会话已退出/分离」。先冲净合批积压，再用空写回调等队列排空后对账。
        made.throttle.flushNow();
        made.term.write("", () => { void refreshListsRef.current(); });
        return;
      }
      const bytes = msg instanceof Uint8Array ? msg : msg instanceof ArrayBuffer ? new Uint8Array(msg) : null;
      if (bytes) made.throttle.write(bytes);
    };
    try {
      await invoke("tmux_pane_subscribe", { sid, paneId, onEvent: channel });
    } catch {
      disposePane(key); // 格子已不在核心侧（快照滞后）：收掉，下一轮对账以真相为准
    }
  }, [makePaneTerm, disposePane]);

  // 分隔条（拖拽布局）：每条 = 布局树里某容器相邻两子节点的边界，命令式元素按「容器路径/
  // 下标」复用——拖动中树形不变、元素不重建，指针捕获不丢。静态分隔线仍由格子 1px 边框
  // 承担，条只是 8px 命中区，悬停/拖动时亮 accent。
  const syncPaneDividers = useCallback((dividers: PaneDivider[]) => {
    const mount = termRef.current;
    const live = paneDivsRef.current;
    const seen = new Set<string>();
    const pct = (x: number) => `${(x * 100).toFixed(4)}%`;
    for (const d of dividers) {
      const id = `${d.path.join(".")}/${d.index}`;
      seen.add(id);
      let el = live.get(id);
      if (!el) {
        const div = document.createElement("div");
        div.className = "tmux-div";
        div.setAttribute("data-testid", "tmux-div");
        div.setAttribute("role", "separator");
        div.addEventListener("pointerdown", (ev) => paneDivApiRef.current.down(ev, div));
        div.addEventListener("pointermove", (ev) => paneDivApiRef.current.move(ev));
        div.addEventListener("pointerup", (ev) => paneDivApiRef.current.end(ev.pointerId));
        div.addEventListener("pointercancel", (ev) => paneDivApiRef.current.end(ev.pointerId));
        div.addEventListener("lostpointercapture", (ev) => paneDivApiRef.current.end(ev.pointerId));
        div.addEventListener("dblclick", () => paneDivApiRef.current.equalize(div));
        mount?.appendChild(div);
        live.set(id, div);
        el = div;
      }
      el.dataset.path = d.path.join(".");
      el.dataset.index = String(d.index);
      el.dataset.dir = d.dir;
      el.classList.toggle("div-v", d.dir === "row");
      el.classList.toggle("div-h", d.dir === "col");
      el.setAttribute("aria-orientation", d.dir === "row" ? "vertical" : "horizontal");
      el.title = t("拖拽调整大小；双击均分");
      if (d.dir === "row") {
        el.style.left = `calc(${pct(d.x)} - 4px)`; el.style.top = pct(d.y);
        el.style.width = "8px"; el.style.height = pct(d.len);
      } else {
        el.style.top = `calc(${pct(d.y)} - 4px)`; el.style.left = pct(d.x);
        el.style.height = "8px"; el.style.width = pct(d.len);
      }
    }
    // 拖动中的条被删（远端结束/换装改了树形）：元素被移除时 lostpointercapture 派发到
    // document、元素自己的监听收不到——此处先收尾，不留 resize 光标与陈旧拖动态
    for (const [id, el] of live) {
      if (seen.has(id)) continue;
      if (el.classList.contains("dragging")) paneDivApiRef.current.end();
      el.remove();
      live.delete(id);
    }
  }, []);

  // 布局：活动会话（非分屏）有格子 → 主视图 + 格子按布局树平铺；否则清掉全部内联几何
  // （单 pane 的 inset:0 与分屏的类几何原样生效）。用户没拖过=自动平铺（defaultLayout，
  // 最大化钮换装：zoom 态钮=还原图标+文案，常态钮=最大化图标+文案。建格时默认
  // 常态；掉线换装重建的格子（新 DOM 默认态）与跨标签切换的对齐都在排版后由此统一刷
  // 浏览器会把 SVG 的自闭合元素序列化为成对标签，不能用 innerHTML 与原串比较。
  // 在按下与松开之间替换图标会让浏览器丢弃 click，尤其是后台会话刷新时。
  const syncZoomIcon = (button: HTMLButtonElement, on: boolean) => {
    if ((button.dataset.zoomed === "true") === on) return;
    button.dataset.zoomed = String(on);
    button.innerHTML = on ? PANE_ZOOM_ON_SVG : PANE_ZOOM_OFF_SVG;
  };
  const syncAllZoomBtns = () => {
    const z = viewStateRef.current.zoom;
    const active = sidRef.current;
    const main = active ? termsRef.current.get(active) : null;
    if (main) {
      const on = z != null && z.sid === active && z.viewId === mainViewIdOf(active!);
      const title = on ? t("还原主视图（回到网格）") : t("最大化主视图（保留标题栏）");
      if (main.zoomBtn.title !== title) main.zoomBtn.title = title;
      if (main.zoomBtn.getAttribute("aria-label") !== title) main.zoomBtn.setAttribute("aria-label", title);
      syncZoomIcon(main.zoomBtn, on);
    }
    for (const e of paneTermsRef.current.values()) {
      const on = z != null && z.sid === e.sid && z.viewId === e.viewId;
      const title = on ? t("还原窗格（回到网格）") : t("最大化窗格（保留标题栏）");
      // 等值跳过（找茬四轮 B6）：innerHTML setter 无条件「删子树+重解析」、
      // textContent 同值也重建文本节点——拖分隔条的 pointermove 热路径每帧
      // layoutTmuxPanes 时，5 格满配=每帧 5 次 SVG 重解析纯 churn
      if (e.zoomBtn.title !== title) e.zoomBtn.title = title;
      if (e.zoomBtn.getAttribute("aria-label") !== title) e.zoomBtn.setAttribute("aria-label", title);
      syncZoomIcon(e.zoomBtn, on);
    }
  };

  // 与 paneGrid 同几何：主视图在首、格子按快照顺序——核心愿望清单序，重建原位换装不挪位；
  // 乐观开格（快照未含）按出生序垫后）；拖过=该标签的布局树，先与在场格子对账。
  const layoutTmuxPanes = useCallback(() => {
    const mount = termRef.current;
    const active = sidRef.current;
    const cells: PaneTermEntry[] = [];
    if (active && !groupOf(active)) {
      const seen = new Set<string>();
      for (const p of sessionsRef.current.find((x) => x.id === active)?.panes ?? []) {
        const k = `${active}:${p.pane_id}`;
        const e = paneTermsRef.current.get(k);
        if (e) { cells.push(e); seen.add(k); }
      }
      const extra = [...paneTermsRef.current.entries()]
        .filter(([k, e]) => e.sid === active && !seen.has(k))
        .map(([, e]) => e)
        .sort((a, b) => a.bornAt - b.bornAt);
      cells.push(...extra);
    }
    const place = (el: HTMLElement, g: { left: number; top: number; width: number; height: number } | null) => {
      if (!g) { el.style.left = ""; el.style.top = ""; el.style.right = ""; el.style.bottom = ""; return; }
      el.style.left = `${(g.left * 100).toFixed(4)}%`;
      el.style.top = `${(g.top * 100).toFixed(4)}%`;
      el.style.right = `${((1 - g.left - g.width) * 100).toFixed(4)}%`;
      el.style.bottom = `${((1 - g.top - g.height) * 100).toFixed(4)}%`;
    };
    // 布局按视图 id 认格（改名不改布局；同一视图重建/重连沿用同一 id，先到者排）
    const byKey = new Map<string, PaneTermEntry>();
    for (const e of cells) if (!byKey.has(e.viewId)) byKey.set(e.viewId, e);
    const mainVid = active ? ensureMainViewId(active) : null;
    const shown = new Set(byKey.values());
    for (const e of paneTermsRef.current.values()) if (!shown.has(e)) e.cell.style.display = "none";
    for (const [s, e] of termsRef.current) {
      if (s !== active || byKey.size === 0) place(e.el, null);
    }
    // 摘树按「会话已不在」认，但恢复事务进行中会话表还没补齐（恢复出的新 sid 尚在
    // 路上）——此间摘会把刚播种的布局当成已关闭会话删掉，切回该标签只能退回自动平铺
    if (wsSuspendRef.current === 0) {
      for (const s of [...viewStateRef.current.layout.keys()]) {
        if (!sessionsRef.current.some((x) => x.id === s)) viewStateRef.current.layout.delete(s);
      }
    }
    mount?.classList.toggle("has-tmux-panes", byKey.size > 0);
    if (!mount || !active || byKey.size === 0) {
      // 格子全关 = 布局作废（下次开面板从自动平铺起）；分屏只是暂时藏起格子，布局留着
      if (active && !groupOf(active)) viewStateRef.current.layout.delete(active);
      // 最大化残记就地清掉（无格可放大）；主视图 display 交还类规则（zoom 曾置 none）
      if (active && viewStateRef.current.zoom?.sid === active) viewStateRef.current.zoom = null;
      const m0 = active ? termsRef.current.get(active) : null;
      if (m0) m0.el.style.display = "";
      paneLayoutLastRef.current = null;
      syncPaneDividers([]);
      tileDragApiRef.current.sweep();
      syncAllZoomBtns();
      return;
    }
    const keys = mainVid ? [mainVid, ...byKey.keys()] : [...byKey.keys()];
    let root = viewStateRef.current.layout.get(active) ?? null;
    if (root) {
      const box = mount.getBoundingClientRect();
      root = syncLayout(root, keys, box.height > 0 ? box.width / box.height : 16 / 9);
      if (root) {
        viewStateRef.current.layout.set(active, root);
        wsSaveKickRef.current(); // 拖拽/均分/分隔条都汇经此处（防抖在实现侧）
      }
    }
    // 手机窄屏自动平铺最多 2 列：3 列时每格正文不足 12 列，而 fitDimsOf 有 20 列
    // 下限（tmux 也按 20 列重绘），实际内容会被格子右缘裁掉。桌面 3 列观感不变。
    root ??= defaultLayout(keys, isMobilePlatform() ? 2 : 3);
    if (!root) return;
    const { tiles, dividers } = layoutRects(root);
    paneLayoutLastRef.current = { sid: active, root, tiles, dividers };
    const main = termsRef.current.get(active);
    if (main) {
      // 主视图名牌：格子各有标题栏，主视图同样标出它看的是什么（tmux 会话或主机 shell）。
      // tmux-attached 只控制 × 的出现——不挂 tmux 时没有可单独关闭的视图。
      const cur = sessionsRef.current.find((x) => x.id === active);
      const tagText = cur?.tmux_attached ? `tmux:${cur.tmux_attached}` : (cur?.host_name ?? "");
      if (main.tagLabel.textContent !== tagText) main.tagLabel.textContent = tagText;
      main.tag.classList.toggle("tmux-attached", !!cur?.tmux_attached);
      const tagTitle = t("拖动标题栏可移动位置：落在格子中央互换，落在边缘对半分开");
      if (main.tag.title !== tagTitle) main.tag.title = tagTitle;
    }
    // 最大化分支（用户拍板：放大保留外框）：整幅只呈放大的那一格——主视图与兄弟
    // 格暂隐、分隔条撤收、布局树冻结（还原时重算）。zoom 残记（格被关/掉线重建后
    // 不在清单）就地清掉自然还原。还原钮就在格子/主视图标题栏上。
    const zoom = viewStateRef.current.zoom;
    const zoomMain = !!zoom && zoom.sid === active && zoom.viewId === mainVid;
    const zoomEntry = zoom && zoom.sid === active && zoom.viewId !== mainVid
      ? (byKey.get(zoom.viewId) ?? null)
      : null;
    if (zoom && zoom.sid === active && !zoomMain && !byKey.has(zoom.viewId)) viewStateRef.current.zoom = null;
    if (zoomMain) {
      if (main) {
        main.el.style.display = "";
        place(main.el, { left: 0, top: 0, width: 1, height: 1 });
      }
      for (const e of paneTermsRef.current.values()) e.cell.style.display = "none";
      syncPaneDividers([]);
      tileDragApiRef.current.sweep();
      paneLayoutLastRef.current = null;
      syncAllZoomBtns();
      return;
    }
    if (zoomEntry) {
      if (main) { place(main.el, null); main.el.style.display = "none"; }
      for (const e of paneTermsRef.current.values()) if (e !== zoomEntry) e.cell.style.display = "none";
      zoomEntry.cell.style.display = "flex";
      place(zoomEntry.cell, { left: 0, top: 0, width: 1, height: 1 });
      syncPaneDividers([]);
      tileDragApiRef.current.sweep();
      paneLayoutLastRef.current = null;
      syncAllZoomBtns();
      return;
    }
    if (main) main.el.style.display = "";
    for (const tl of tiles) {
      if (tl.key === mainVid) { if (main) place(main.el, tl); continue; }
      const e = byKey.get(tl.key);
      if (e) { e.cell.style.display = "flex"; place(e.cell, tl); }
    }
    syncPaneDividers(dividers);
    tileDragApiRef.current.sweep();
    syncAllZoomBtns();
    // 焦点交接：握焦点的视图所在格被摘后同一视图在本标签重建（掉线原位换装）→ 焦点
    // 给它。只在焦点仍停在兜底的主终端时交接（用户已点去别处就不抢）；5s 内有效
    const ho = paneFocusHandoffRef.current;
    if (ho && (Date.now() - ho.at > 5000 || ho.sid !== active)) paneFocusHandoffRef.current = null;
    else if (ho) {
      const succ = byKey.get(ho.viewId);
      if (succ) {
        paneFocusHandoffRef.current = null;
        if (!document.activeElement || document.activeElement === document.body || main?.el.contains(document.activeElement)) succ.term.focus();
      }
    }
  }, [syncPaneDividers, groupOf]);
  // 最大化钮的 click 监听在建格时挂一次，重排实现随渲染更新（ref 间接层）
  paneRelayoutRef.current = layoutTmuxPanes;

  // 终端区域（含内容下方空白）点击即聚焦当前会话终端。
  // 搜索框/显示设置必须排除：两个浮层都挂在本容器里，点它们会冒泡到这里把焦点
  // 抢回终端——搜索词落进生产 shell（UX 走查实锤）、设置面板键盘连续操作失效。
  useEffect(() => {
    const wrap = termRef.current?.parentElement;
    if (!wrap) return;
    const onFocus = (ev: MouseEvent) => {
      const t = ev.target as HTMLElement | null;
      // tmux 面板格子自管焦点（xterm mousedown 聚焦本格）——不得被抢回主终端；面板分隔条
      // 同理（拖完/双击均分后的 click 冒泡到这里会把焦点从格子抢到主终端，接着打的字进错地方）
      if (t?.closest?.(".term-search, .term-settings, .dead-overlay, .tmux-cell, .tmux-div, .sc-root, .conn-timeline-overlay")) return;
      xtermRef.current?.focus();
    };
    wrap.addEventListener("click", onFocus);
    return () => wrap.removeEventListener("click", onFocus);
  }, []);


    // 窗口级 Ctrl+字符 接管（捕获阶段）：中文输入法在 WKWebView 的 textarea 里
    // 会吞掉 Ctrl+字母（进入拼音组合，keydown 以 229 告终），xterm 收不到控制键——
    // top/vim 因此停不下来。这里在捕获阶段自行编码控制字符直发后端，绕过 IME。
    // 真实输入控件（搜索框/表单）不劫持（保留其编辑语义）；方向键/F 键等长键值交给 xterm。
    useEffect(() => {
      const onKey = (ev: KeyboardEvent) => {
        // §7.4/native 同口径：只在「终端确实拥有焦点且无模态层」时转发控制字符。
        // 模态期（确认/指纹/双因素）一律放行——⌘W 开确认后焦点仍留终端，
        // Ctrl+C 不得再杀远端前台进程（rev-r13 中-1）；焦点在别处（按钮/输入框）
        // 也不转发，与 native 侧 note_terminal 门一致。
        if (modalRef.current) return;
        const ael = document.activeElement;
        if (!(ael && ael.classList.contains("xterm-helper-textarea"))) return;
        // tmux 面板格子焦点：控制字符/Meta 序列改投该格通道——主会话 send_keys 绝不
        // 代收（否则 Ctrl+C 打进主视图的前台进程）；格子掉线时吞掉不发
        const paneCell = (ael as HTMLElement).closest?.(".tmux-cell") as HTMLElement | null;
        const paneHit = paneCell ? (paneTermsRef.current.get(`${paneCell.dataset.sid}:${paneCell.dataset.paneId}`) ?? null) : null;
        const toPane = (keys: string) => {
          if (paneHit?.alive) {
            activityRef.current.keyed(paneHit.sid);
            void invoke("tmux_pane_input", { sid: paneHit.sid, paneId: paneHit.paneId, keys }).catch(() => {});
          } else if (paneHit) warnDeadPane(paneHit);
        };
        // Option/Alt → Meta 序列（ESC 前缀）：readline 词跳转（⌥←/⌥→/⌥⌫）、
        // tmux M-键绑定。必须在捕获层拦截：⌥字母 在 WKWebView 会进文本输入系统
        // 变特殊字符（⌥b=∫），xterm 的 keydown 收不到。⌘/Ctrl+⌥ 归各自分支。
        if (ev.altKey && !ev.ctrlKey && !ev.metaKey) {
          const seq = altMetaSequence(ev.code, ev.shiftKey);
          if (!seq) return;
          ev.preventDefault();
          ev.stopPropagation();
          armTmuxPrefix(null); // Meta 序列本身就是前缀后的命令键（如 C-b M-1 排版）
          if (paneHit) { toPane(seq); return; }
          const s0 = sidRef.current;
          const s0Info = s0 ? sessionsRef.current.find((x) => x.id === s0) : undefined;
          if (!s0 || !s0Info || inputBlockedState(s0Info.state)) return;
          if (s0Info.persistent_read_only) {
            noteObserveInputBlockedRef.current(s0);
            return;
          }
          activityRef.current.keyed(s0);
          void invoke("send_keys", { sid: s0, keys: seq }).catch(e => { warnUnconfirmed(s0, e); });
          broadcastSendRef.current(s0, seq);
          return;
        }
        if (ev.metaKey || ev.altKey) return;
        if (!ev.ctrlKey && !(ev.key === "Insert" && ev.shiftKey)) return;
        // Windows/Linux 键盘剪贴板：终端聚焦时 Ctrl+C/V 会先被本层编码成 \x03/\x16，
        // 键盘复制粘贴实际不可用。按 Windows Terminal 惯例接管：Ctrl+C 有选区复制、
        // 无选区仍是 SIGINT；Ctrl+V / Ctrl+Shift+V / Shift+Insert 走人类粘贴同一入口。
        if (!isMacPlatform() && !ev.metaKey && !ev.altKey) {
          const key = ev.key.toLowerCase();
          const focusedTerm = paneHit?.term ?? termsRef.current.get(sidRef.current ?? "")?.term;
          const paneKey = paneHit ? `${paneHit.sid}:${paneHit.paneId}` : undefined;
          const copy = () => {
            const sel = focusedTerm?.getSelection() ?? "";
            if (sel) {
              Promise.resolve(inTauri ? clipboard.writeText(sel) : navigator.clipboard?.writeText(sel)).catch(() => {});
              return true;
            }
            return false;
          };
          const paste = () => {
            const sid = paneHit?.sid ?? sidRef.current;
            if (!focusedTerm || !sid) return;
            Promise.resolve(inTauri ? (paneKey ? clipboard.readText() : clipImage.read()) : navigator.clipboard?.readText())
              .then((txt) => { if (txt) pasteTextIntoRef.current(focusedTerm, sid, txt, paneKey); })
              .catch(() => {});
          };
          const shiftInsert = ev.key === "Insert" && ev.shiftKey;
          if (shiftInsert || (ev.ctrlKey && key === "v")) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            paste();
            return;
          }
          const explicitCopy = ev.ctrlKey && ev.shiftKey && key === "c";
          if (explicitCopy || (ev.ctrlKey && !ev.shiftKey && key === "c")) {
            if (copy() || explicitCopy) {
              ev.preventDefault();
              ev.stopImmediatePropagation();
              return;
            }
            // Ctrl+C 无选区：继续走下面的 C0 编码（SIGINT）
          }
        }
        // Ctrl+1…9 是固定切标签键（actions.ts tab-switch）。数字不在可重绑键位表里，
        // 直发层不能把 Ctrl+2…8 编成 NUL/ESC/FS…/DEL 抢先吞掉；stopPropagation
        // （不 immediate）挡住 xterm 目标，同节点后注册的 action 层仍能切标签。
        if (!isMacPlatform() && !ev.shiftKey && !ev.altKey && /^[1-9]$/.test(ev.key)) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
        // 键位表豁免（键位配置轮）：组合被 ui.keymap.v1 占用即豁免——不再编码 C0
        // 直发 PTY，动作层（同节点后注册的监听器，stopPropagation 挡不住=正是目的）
        // 接手。bindingOf 以平台主修饰键判定：mac 真按 Ctrl 不豁免（⌘ 系才归应用），
        // Win/Linux Ctrl 命中即豁免；shift/alt 逐位精确比对，未绑定的 Ctrl+Shift+字
        // 母仍进 shell。ev.key 为主、ev.code 兜底（注入器/RDP 的 keydown 可能缺
        // scan code——直键三键轮实证过 code 空串打穿纯 code 匹配）。demo 不豁免：
        // Ctrl+D 保留 shell EOF，Ctrl+T/W 是浏览器保留键本就到不了这里。
        // 终端保留键（Win/Linux Ctrl+B = tmux 前缀）永不豁免，直达主视图/格子。
        // DEV 下 spec 可置 window.__t_keymapExempt=true 走同一豁免分支（release 剔除）——
        // 否则这条 Tauri-only 路径在 demo 里永远测不到（UI 套件全绿≠真机可键入）。
        if (inTauri || (import.meta.env.DEV && (window as unknown as { __t_keymapExempt?: boolean }).__t_keymapExempt === true)) {
          const evb = bindingOf(ev, isMacPlatform());
          if (evb && exemptFromTerminal(keymapRef.current, evb, isMacPlatform())) {
            ev.preventDefault();
            ev.stopPropagation();
            return;
          }
        }
        if (paneHit) {
          let pk: string | null = null;
          if (ev.key.length === 1) pk = ev.key;
          else if (ev.code?.startsWith("Key")) pk = ev.code.slice(3).toLowerCase();
          else if (ev.code === "BracketLeft") pk = "[";
          else if (ev.code === "BracketRight") pk = "]";
          else if (ev.code === "Backslash") pk = "\\";
          else if (ev.code === "Space") pk = " ";
          const pcc = pk ? ctrlCharOf(pk) : null;
          if (pcc === null) return;
          ev.preventDefault();
          ev.stopImmediatePropagation();
          toPane(pcc);
          // 格子恒是 tmux 客户端：C-b 即前缀，武装下一键的输入法标点还原
          armTmuxPrefix(pcc === "\x02" && paneHit.alive ? `${paneHit.sid}:${paneHit.paneId}` : null);
          return;
        }
        const s = sidRef.current;
        if (!s) return;
        // 死会话/断线拦截：Ctrl 控制字符不进死通道（黑洞/排队）
        const sInfo = sessionsRef.current.find((x) => x.id === s);
        const scur = sInfo?.state;
        if (!scur || inputBlockedState(scur)) {
          ev.preventDefault();
          ev.stopPropagation();
          return;
        }
        if (sInfo?.persistent_read_only) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          noteObserveInputBlockedRef.current(s);
          return;
        }
        // IME 组合期间 key 可能是 "Process"/keyCode 229 —— 用物理键位 ev.code 解码
        let key: string | null = null;
        if (ev.key.length === 1) key = ev.key;
        else if (ev.code?.startsWith("Key")) key = ev.code.slice(3).toLowerCase();
        else if (ev.code === "BracketLeft") key = "[";
        else if (ev.code === "BracketRight") key = "]";
        else if (ev.code === "Backslash") key = "\\";
        else if (ev.code === "Space") key = " ";
        if (!key) return;
        const cc = ctrlCharOf(key);
        if (cc === null) return;
        ev.preventDefault();
        // stopImmediatePropagation：键已被终端消费（C0 直发 PTY），同节点的 action
        // 分发器不得再解析同一事件——stopPropagation 挡不住同节点监听，W4 以来
        // Windows 原生下 Ctrl+W/K/B/F 曾「进 shell 同时触发应用动作」双路径
        // （Ctrl+W = werase 还关标签、Ctrl+K = kill-line 还开命令面板）。
        // 死会话分支不在此列：吞的是直发，action 照常解析（Ctrl+W 关死标签是正道）。
        ev.stopImmediatePropagation();
        activityRef.current.keyed(s);
        void invoke("send_keys", { sid: s, keys: cc }).catch(e => { warnUnconfirmed(s, e); });
        broadcastSendRef.current(s, cc);
        // 主视图只在确知 attach 了 tmux 时武装（手动敲的 tmux 无从得知，宁缺不错：
        // 非 tmux 下 C-b 是 readline 光标左移，紧随其后打的中文标点是真文本）
        armTmuxPrefix(cc === "\x02" && sessionsRef.current.find((x) => x.id === s)?.tmux_attached ? s : null);
      };
      window.addEventListener("keydown", onKey, { capture: true });
      return () => window.removeEventListener("keydown", onKey, { capture: true });
    }, []);

  // 终端聚焦状态上报 native 层：native Ctrl 键接管只在 xterm 聚焦时生效，
  // 搜索框等输入控件不受影响。tmux 面板焦点在格子 xterm 时连同 pane_id 上报——
  // native Ctrl 接管（mac IME 绕行）据此改投格子通道，不把 Ctrl+C 打进主视图。
  // 关闭模态后的补报也走这里（按实际 DOM 焦点推导），避免漏 pane_id。
  const noteTerminalFocus = useCallback((focused: boolean, el?: Element | null) => {
    const { sid, paneId } = terminalFocusTarget(el ?? document.activeElement, sidRef.current);
    void invoke("note_terminal", { sid, focused, paneId }).catch(() => {});
  }, []);
  useEffect(() => {
    const report = noteTerminalFocus;
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.classList?.contains("xterm-helper-textarea")) return;
      // 记住焦点所在的视图：主视图 = 该会话的 viewId，tmux 格子 = 格子自己的 viewId。
      // 切标签时 focusSession 按此恢复，用户不会每次都被送回主视图。
      const cell = t.closest(".tmux-cell") as HTMLElement | null;
      let focusedSid: string | null = null;
      let focusedView: string | null = null;
      if (cell?.dataset.viewId) {
        focusedSid = cell.dataset.sid ?? null;
        focusedView = cell.dataset.viewId;
      } else {
        const sess = t.closest(".term-session") as HTMLElement | null;
        if (sess?.dataset.sid) { focusedSid = sess.dataset.sid; focusedView = mainViewIdOf(sess.dataset.sid); }
      }
      if (focusedSid && focusedView) {
        // 落焦记录变了才补写（存档记「上次落焦的视图」；focusin 高频，防抖在实现侧）
        if (viewStateRef.current.focus.get(focusedSid) !== focusedView) wsSaveKickRef.current();
        viewStateRef.current.focus.set(focusedSid, focusedView);
      }
      report(true, t);
    };
    const onFocusOut = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.classList?.contains("xterm-helper-textarea")) report(false, t);
    };
    // §7.4：WebView 整窗失焦/回焦对称同步——焦点不出 document 时 focusout 不触发，
    // native 层会以失焦状态继续拦截 ⌃字母；⌘Tab 切回时 focusin 同样不触发，
    // 需按当前 DOM 焦点补报（rev-r13 低-4）
    const xtermFocused = () => {
      const t = document.activeElement;
      return !!(t instanceof HTMLElement && t.classList.contains("xterm-helper-textarea"));
    };
    const onWinBlur = () => report(false, document.activeElement);
    const onWinFocus = () => { if (xtermFocused()) report(true, document.activeElement); };
    window.addEventListener("blur", onWinBlur);
    window.addEventListener("focus", onWinFocus);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      window.removeEventListener("blur", onWinBlur);
      window.removeEventListener("focus", onWinFocus);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, [noteTerminalFocus]);

  // 终端尺寸自适应 + PTY 对齐（backend resize）。按「可见 pane」逐个校准：
  // 单 pane = 活动会话全幅；分屏 = 左右各按自身元素盒子（半幅）计算——
  // 每个 pane 的 xterm 尺寸与其 PTY 一一对应。
  // 量取终端目标几何。xterm 5.5 无公开 dimensions 属性（fork API，恒 undefined →
  // fit 静默失效、xterm 恒停在构造默认 80×24，13px 时恰好与正确值重合而长期未暴露）——
  // cell 尺寸改经 _core 私有路径取（与官方 addon-fit 实现同源）。渲染器首帧未就绪返回
  // null，由调用方决定重试。padEl：被量盒子的内边距来源（.term-session 有留白 padding；
  // ensureSessionTerm 量的是 #term，须改传会话层元素扣掉同一组 padding）
  const fitDimsOf = useCallback((term: Terminal, el: HTMLElement, padEl?: HTMLElement): { cols: number; rows: number } | null => {
    const cell = getXtermCellSize(term);
    if (!cell) return null;
    const cw = cell.width;
    const ch = cell.height;
    // clientWidth 含 padding：不扣会把 PTY 算宽 2×padding，attach 后二次校准引重排
    const ps = getComputedStyle(padEl ?? el);
    const padX = (parseFloat(ps.paddingLeft) || 0) + (parseFloat(ps.paddingRight) || 0);
    const padY = (parseFloat(ps.paddingTop) || 0) + (parseFloat(ps.paddingBottom) || 0);
    return {
      cols: Math.max(20, Math.min(400, Math.floor((el.clientWidth - padX) / cw))),
      // rows 下限 3：手机横屏 + 软键盘全高时容器只有 ~74px（≈3.5 行），旧下限 6
      // 会算出 126px 的终端——比容器高，光标行被裁到视口外（0.12.16 模拟器实测
      // 「看得见字、看不见自己在哪」）。3 行是 PTY 仍可用的下限，桌面不受影响。
      rows: Math.max(3, Math.min(200, Math.floor((el.clientHeight - padY) / ch))),
    };
  }, []);
  const fitOne = useCallback(async (target: string, retry = 0) => {
    const entry = termsRef.current.get(target);
    if (!entry) return;
    const { term, el } = entry;
    // 隐藏中的会话（display:none）clientWidth 为 0：不按 0 尺寸校准
    if (el.clientWidth < 60 || el.clientHeight < 60) return;
    const dims = fitDimsOf(term, el);
    if (!dims) {
      // 渲染器首帧未就绪：9px 兜底会把列数算错（PTY 宽度随之错位，
      // docker ps 等按宽度排版的输出会折行错乱）——等一帧重测，最多 5 次
      const t = term as unknown as { __fitRetries?: number };
      t.__fitRetries = (t.__fitRetries ?? 0) + 1;
      if (t.__fitRetries <= 5) setTimeout(() => void fitOne(target), 120);
      return;
    }
    if (term.cols !== dims.cols || term.rows !== dims.rows) {
      // 检查点重放解析在途（#33/#19）：此刻改尺寸会让排队中的重放 payload 按新网格
      // 解析——长行截断、CUP 落错行，恢复屏与核心网格分叉。PTY 侧 resize 一并延后
      // （核心网格与前端必须同步走），解析完成后由 onCheckpointSettled 触发的 fit
      // 补做；这里的定时重试只作兜底（20 次封顶，term 已销毁时自然退出）。
      if (!resizeTerm(term, dims.cols, dims.rows)) {
        if (retry < 20) setTimeout(() => void fitOne(target, retry + 1), 60);
        return;
      }
      invoke("resize", { sid: target, cols: dims.cols, rows: dims.rows }).catch(() => {});
    }
  }, [fitDimsOf]);
  // tmux 面板格子：按格子正文盒子量（标题栏不占行），尺寸变化经 window_change 下发
  // （tmux client 按新尺寸重绘）。隐藏格子不量；渲染器未就绪重试同 fitOne。
  const fitPane = useCallback((e: PaneTermEntry) => {
    if (e.cell.style.display === "none" || e.body.clientWidth < 40 || e.body.clientHeight < 30) return;
    const dims = fitDimsOf(e.term, e.body);
    if (!dims) {
      const r = e.term as unknown as { __fitRetries?: number };
      r.__fitRetries = (r.__fitRetries ?? 0) + 1;
      if (r.__fitRetries <= 5) setTimeout(() => fitPane(e), 120);
      return;
    }
    if (e.term.cols !== dims.cols || e.term.rows !== dims.rows) {
      e.term.resize(dims.cols, dims.rows);
      if (e.alive) invoke("tmux_pane_resize", { sid: e.sid, paneId: e.paneId, cols: dims.cols, rows: dims.rows }).catch(() => {});
    }
  }, [fitDimsOf]);
  const fitTerminal = useCallback(() => {
    const sp = groupOf(sidRef.current);
    const targets = sp ? [sp.main, sp.second] : sidRef.current ? [sidRef.current] : [];
    for (const t of targets) void fitOne(t);
    for (const e of paneTermsRef.current.values()) fitPane(e);
  }, [fitOne, fitPane, groupOf]);
  // 缩放/最大化等命令式入口经 ref 取最新 fit（必须在 fitTerminal 声明之后赋值）
  paneFitRef.current = fitTerminal;
  useEffect(() => {
    const el = termRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { checkSplitWidthRef.current(); fitTerminal(); }, 150);
    });
    ro.observe(el);
    return () => { if (timer) clearTimeout(timer); ro.disconnect(); };
  }, [fitTerminal]);
  // 分屏建立/退出/换副窗格时也重估宽度退化态
  useEffect(() => { checkSplitWidthRef.current(); }, [splitPanes]);

  // ---- 拖拽布局：分隔条调大小 / 标题栏换位（控制器经 ref 给命令式元素调用）----
  // 分隔条：按下记下容器像素盒与两侧最小占比（嵌套格按当前占比反推最小像素，见
  // minExtent），拖动即改两侧权重并重排，每 150ms 校准一次 PTY 几何、松手再校准终态
  // （分屏分割条同节奏）。
  const paneDivDragRef = useRef<{
    sid: string; path: number[]; index: number; dir: "row" | "col"; pointerId: number;
    origin: number; size: number; minA: number; minB: number; lastFit: number; el: HTMLDivElement;
    /** 按下点相对边界的偏移（像素）：按相对位移拖，单击 1px 抖动不让边界跳到指针处 */
    grab: number;
    /** 按下时的树形签名：拖动中开/关格改了树形 → path/index 可能指向别的边界，即刻收尾 */
    shape: string;
  } | null>(null);
  const layoutShape = (l: { tiles: PaneTile[]; dividers: PaneDivider[] }) =>
    `${l.tiles.map((x) => x.key).join("|")}#${l.dividers.map((d) => `${d.path.join(".")}/${d.index}`).join(",")}`;
  const endPaneDivDrag = () => {
    const dg = paneDivDragRef.current;
    if (!dg) return;
    paneDivDragRef.current = null;
    dg.el.classList.remove("dragging");
    try { if (dg.el.hasPointerCapture(dg.pointerId)) dg.el.releasePointerCapture(dg.pointerId); } catch { /* 已释放 */ }
    document.body.classList.remove("tile-resizing", "tile-resize-x", "tile-resize-y");
    fitTerminal();
  };
  paneDivApiRef.current = {
    down: (ev, el) => {
      if (ev.button !== 0 || paneDivDragRef.current) return;
      const last = paneLayoutLastRef.current;
      const mount = termRef.current;
      if (!last || !mount || last.sid !== sidRef.current) return;
      const path = el.dataset.path ? el.dataset.path.split(".").map(Number) : [];
      const index = Number(el.dataset.index);
      const d = last.dividers.find((x) => x.index === index && x.path.join(".") === path.join("."));
      const node = nodeAt(last.root, path);
      if (!d || !node?.kids) return;
      ev.preventDefault();
      const r = mount.getBoundingClientRect();
      const horiz = d.dir === "row";
      const size = horiz ? d.box.width * r.width : d.box.height * r.height;
      if (size <= 0) return;
      const axis = horiz ? "x" : "y";
      const origin = horiz ? r.left + d.box.left * r.width : r.top + d.box.top * r.height;
      const tw = node.kids.reduce((s, k) => s + k.w, 0) || 1;
      const cur = node.kids.slice(0, index + 1).reduce((s, k) => s + k.w, 0) / tw;
      el.setPointerCapture(ev.pointerId);
      paneDivDragRef.current = {
        sid: last.sid, path, index, dir: d.dir, pointerId: ev.pointerId,
        origin, size,
        minA: minExtent(node.kids[index], axis, PANE_MIN_W, PANE_MIN_H) / size,
        minB: minExtent(node.kids[index + 1], axis, PANE_MIN_W, PANE_MIN_H) / size,
        lastFit: 0, el,
        grab: (horiz ? ev.clientX : ev.clientY) - (origin + cur * size),
        shape: layoutShape(last),
      };
      el.classList.add("dragging");
      document.body.classList.add("tile-resizing", horiz ? "tile-resize-x" : "tile-resize-y");
    },
    move: (ev) => {
      const dg = paneDivDragRef.current;
      if (!dg || ev.pointerId !== dg.pointerId) return;
      // 抬起漏收（捕获已丢）/条已被删：不再按陈旧 origin/size 改布局
      if (!dg.el.isConnected || (ev.buttons & 1) === 0) { endPaneDivDrag(); return; }
      const base = paneLayoutLastRef.current;
      if (!base || base.sid !== dg.sid || sidRef.current !== dg.sid || layoutShape(base) !== dg.shape) { endPaneDivDrag(); return; }
      const pt = (dg.dir === "row" ? ev.clientX : ev.clientY) - dg.grab;
      const next = resizeAt(base.root, dg.path, dg.index, (pt - dg.origin) / dg.size, dg.minA, dg.minB);
      if (next !== base.root) {
        viewStateRef.current.layout.set(dg.sid, next);
        layoutTmuxPanes();
      }
      const now = performance.now();
      if (now - dg.lastFit > 150) { dg.lastFit = now; fitTerminal(); }
    },
    end: (pointerId) => {
      const dg = paneDivDragRef.current;
      if (!dg || (pointerId !== undefined && pointerId !== dg.pointerId)) return;
      endPaneDivDrag();
    },
    equalize: (el) => {
      const last = paneLayoutLastRef.current;
      if (!last || last.sid !== sidRef.current) return;
      const next = equalizeAt(last.root, el.dataset.path ? el.dataset.path.split(".").map(Number) : []);
      if (JSON.stringify(next) === JSON.stringify(last.root)) return; // 已均分：不把自动平铺翻成自定义
      viewStateRef.current.layout.set(last.sid, next);
      layoutTmuxPanes();
      fitTerminal();
    },
  };

  // 标题栏拖动：5px 阈值区分点击与拖动；过阈值后被拖格半透明、落点提示框预演「落下后
  // 被拖格的真实位置」（所见即所得）；松手应用，Esc/指针丢失取消。只在面板网格里生效。
  const tileDragRef = useRef<{
    sid: string; key: string; src: HTMLElement; handle: HTMLElement; pointerId: number;
    x0: number; y0: number; active: boolean; target: { key: string; zone: DropZone } | null; hint: HTMLDivElement | null;
  } | null>(null);
  const tileDragEsc = useRef((ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    tileDragApiRef.current.finish(false);
  }).current;
  // 窗口级兜底：把手元素被移除（格子远端结束/关标签）后捕获已丢，抬起落不到把手上——
  // 窗口捕获阶段按 pointerId 收尾（把手自己的监听若也收到，finish 已是空操作）
  const tileDragWinUp = useRef((ev: PointerEvent) => {
    tileDragApiRef.current.finish(ev.type === "pointerup", ev.pointerId);
  }).current;
  tileDragApiRef.current = {
    down: (ev, key, owner, src, handle) => {
      if (ev.button !== 0 || tileDragRef.current) return;
      if ((ev.target as Element | null)?.closest?.("button")) return;
      const last = paneLayoutLastRef.current;
      if (!last || owner !== sidRef.current || last.sid !== owner || !last.tiles.some((x) => x.key === key)) return;
      handle.setPointerCapture(ev.pointerId);
      tileDragRef.current = {
        sid: owner, key, src, handle, pointerId: ev.pointerId,
        x0: ev.clientX, y0: ev.clientY, active: false, target: null, hint: null,
      };
      window.addEventListener("pointerup", tileDragWinUp, true);
      window.addEventListener("pointercancel", tileDragWinUp, true);
    },
    move: (ev) => {
      const dg = tileDragRef.current;
      if (!dg || ev.pointerId !== dg.pointerId) return;
      // 被拖的格子/名牌已不在，或抬起漏收：取消，不留半透明/提示框/grabbing 光标
      if (!dg.src.isConnected || !dg.handle.isConnected || (ev.buttons & 1) === 0) { tileDragApiRef.current.finish(false); return; }
      if (!dg.active) {
        if (Math.abs(ev.clientX - dg.x0) + Math.abs(ev.clientY - dg.y0) < 5) return;
        dg.active = true;
        document.body.classList.add("tile-dragging");
        dg.src.classList.add("tile-drag-src");
        const hint = document.createElement("div");
        hint.className = "tile-drop-hint";
        hint.setAttribute("data-testid", "tile-drop-hint");
        hint.style.display = "none";
        const zone = document.createElement("div");
        zone.className = "tdh-zone";
        const label = document.createElement("span");
        label.className = "tdh-label";
        zone.append(label);
        hint.append(zone);
        termRef.current?.appendChild(hint);
        dg.hint = hint;
        window.addEventListener("keydown", tileDragEsc, true);
      }
      const last = paneLayoutLastRef.current;
      const mount = termRef.current;
      if (!last || !mount || last.sid !== dg.sid || sidRef.current !== dg.sid) { tileDragApiRef.current.finish(false); return; }
      const r = mount.getBoundingClientRect();
      const fx = (ev.clientX - r.left) / r.width;
      const fy = (ev.clientY - r.top) / r.height;
      const hit = last.tiles.find((x) => fx >= x.left && fx < x.left + x.width && fy >= x.top && fy < x.top + x.height);
      dg.target = hit && hit.key !== dg.key
        ? { key: hit.key, zone: dropZone((fx - hit.left) / hit.width, (fy - hit.top) / hit.height) }
        : null;
      const hint = dg.hint;
      if (!hint) return;
      const after = dg.target
        ? layoutRects(moveTile(last.root, dg.key, dg.target.key, dg.target.zone)).tiles.find((x) => x.key === dg.key)
        : null;
      if (!dg.target || !after) { hint.style.display = "none"; delete hint.dataset.zone; return; }
      hint.dataset.zone = dg.target.zone;
      hint.style.left = `${(after.left * 100).toFixed(4)}%`;
      hint.style.top = `${(after.top * 100).toFixed(4)}%`;
      hint.style.width = `${(after.width * 100).toFixed(4)}%`;
      hint.style.height = `${(after.height * 100).toFixed(4)}%`;
      const label = hint.querySelector(".tdh-label");
      if (label) label.textContent = dg.target.zone === "center" ? t("交换位置") : "";
      hint.style.display = "block";
    },
    finish: (apply, pointerId) => {
      const dg = tileDragRef.current;
      if (!dg || (pointerId !== undefined && pointerId !== dg.pointerId)) return;
      tileDragRef.current = null;
      window.removeEventListener("keydown", tileDragEsc, true);
      window.removeEventListener("pointerup", tileDragWinUp, true);
      window.removeEventListener("pointercancel", tileDragWinUp, true);
      try { if (dg.handle.hasPointerCapture(dg.pointerId)) dg.handle.releasePointerCapture(dg.pointerId); } catch { /* 已释放 */ }
      dg.hint?.remove();
      dg.src.classList.remove("tile-drag-src");
      document.body.classList.remove("tile-dragging");
      if (!apply || !dg.active || !dg.target) return;
      const last = paneLayoutLastRef.current;
      if (!last || last.sid !== dg.sid) return;
      const next = moveTile(last.root, dg.key, dg.target.key, dg.target.zone);
      if (next === last.root) return;
      viewStateRef.current.layout.set(dg.sid, next);
      layoutTmuxPanes();
      fitTerminal();
      setTimeout(() => fitTerminal(), 150);
    },
    sweep: () => {
      const dg = tileDragRef.current;
      if (!dg) return;
      const last = paneLayoutLastRef.current;
      if (!dg.src.isConnected || !dg.handle.isConnected || !last || last.sid !== dg.sid || !last.tiles.some((x) => x.key === dg.key)) {
        tileDragApiRef.current.finish(false);
      }
    },
  };
  // 右键「重置面板布局」：弃掉该标签的布局树，回到自动平铺（分屏期间格子都藏着，不出此项）
  const paneLayoutCustom = (s: string) => !groupOf(s) && viewStateRef.current.layout.has(s);
  const resetPaneLayout = (s: string) => {
    if (!viewStateRef.current.layout.delete(s)) return;
    layoutTmuxPanes();
    fitTerminal();
    setTimeout(() => fitTerminal(), 150);
  };

  // tmux 面板对账：会话快照（3s 轮询 + 开关格后的即时刷新 + 格子流终结即刷）是格子的
  // 唯一事实源。快照有、本地无 → 建格订阅；本地有、快照无 → 收格（快照请求早于格子
  // 出生则缺席不作数——乐观开格；刚关的格子 5s 内不因旧快照重建）；alive 变化 → 遮罩
  // 开合。同名新 pane_id = 重连原位换装。
  const mainTagSigRef = useRef<string | null>(null);
  useEffect(() => {
    const want = new Map<string, { sid: string; paneId: number; name: string; alive: boolean }>();
    for (const s of sessions) {
      // 连接一掉（300ms 状态事件即到）立即蒙灰：格子通道随连接同死，不等 3s 清单
      // 轮询带回 alive=false（Degraded/重连中的格子此前会亮着收不到字）
      const connOk = s.state === "Connected" || s.state === "Reconfirming";
      for (const p of s.panes ?? []) want.set(`${s.id}:${p.pane_id}`, { sid: s.id, paneId: p.pane_id, name: p.tmux_session, alive: p.alive && connOk });
    }
    const now = Date.now();
    for (const [k, at] of paneClosedRef.current) if (now - at > 5000) paneClosedRef.current.delete(k);
    // 主视图名牌即时换装：layout 只在格子开合/改名/拖拽时跑，attach/改名跟随不经过它——
    // 按签名比对直接重写名牌文本（attach 记录或主机名变了才写，3s 轮询空转零动作）
    const curActive = sessions.find((x) => x.id === sidRef.current);
    const tagSig = curActive ? `${curActive.tmux_attached ?? ""}|${curActive.host_name}` : null;
    if (tagSig !== mainTagSigRef.current) {
      mainTagSigRef.current = tagSig;
      const main = sidRef.current ? termsRef.current.get(sidRef.current) : null;
      if (main && curActive) {
        // 与 applyPanes 同一口径：非 Connected 态带状态后缀（简化版曾只写裸主机名，
        // 会把分屏焦点格刚刷上的「已断开/重连中…/已重连 · 待核实」覆盖掉）
        const stTail = curActive.state === "Connected" ? "" : ` · ${stateLabel(curActive.state).text}`;
        main.tagLabel.textContent = (curActive.tmux_attached ? `tmux:${curActive.tmux_attached}` : curActive.host_name) + stTail;
        main.tag.classList.toggle("tmux-attached", !!curActive.tmux_attached);
      }
    }
    let changed = false;
    for (const [k, e] of [...paneTermsRef.current.entries()]) {
      const w = want.get(k);
      if (!w) {
        // 守卫用这份数据自己的快照起点（不是全局最新时刻）：出生晚于快照起点的格子
        // 可能只是这份旧快照还没它，不等于远端没了（见 sessionsSnapAtRef 注释）
        if ((sessionsSnapAtRef.current.get(sessions) ?? 0) <= e.bornAt && sessions.some((x) => x.id === e.sid)) continue;
        // 远端结束（格内 exit / C-b d / 会话被 kill / 重连后已不存在）：格子消失要给个
        // 交代。会话仍在且快照里没有同名新格（排除重建换装与关标签）才提示，附 tmux 的
        // 收尾提示行；用户点 × 关格不走这里（closeTmuxPane 已先行收格并自带提示）
        const sess = sessions.find((x) => x.id === e.sid);
        // 同名新格在清单里 = 重连换装（同一个 tmux 会话换了 pane_id 重新挂载）：给个
        // toast 是误导，且视图没走——映射留着，新格认领同一视图 id。
        const replaced = !!sess && (sess.panes ?? []).some((p) => p.tmux_session === e.name);
        if (sess && !replaced) {
          const notice = lastTmuxNotice(e.term);
          pushToast("info", notice
            ? t("窗格已结束：{0} — {1}", e.name, notice)
            : t("窗格已结束：{0}（远端会话已退出、分离或不存在）", e.name));
        }
        disposePane(k, !replaced);
        changed = true;
        continue;
      }
      if (e.name !== w.name) {
        // 改名跟随：核心按不可变 tmux session_id 对账后快照带回新名——格子标题/数据集
        // 换新名；布局树/最大化/落焦记的是 viewId，**不用动**（KI-163）。只有「名 →
        // 视图 id」的再挂载映射随名搬运，下一次重建/重连还认得出同一个视图。
        const old = e.name;
        e.name = w.name;
        e.cell.dataset.tmux = w.name;
        const lbl = e.cell.querySelector<HTMLElement>(".tmux-cell-name");
        if (lbl) lbl.textContent = w.name;
        const st = viewStateRef.current;
        const oldKey = `${e.sid}:${old}`;
        if (st.paneViewIds.get(oldKey) === e.viewId) st.paneViewIds.delete(oldKey);
        st.paneViewIds.set(`${e.sid}:${w.name}`, e.viewId);
        changed = true;
      }
      if (e.alive !== w.alive) {
        e.alive = w.alive;
        if (w.alive) e.deadWarned = false;
        e.cell.classList.toggle("dead", !w.alive);
        changed = true;
      }
    }
    for (const [k, w] of want) {
      if (paneTermsRef.current.has(k) || paneClosedRef.current.has(k)) continue;
      changed = true;
      void ensurePaneTerm(w.sid, w.paneId, w.name).then(() => {
        const e = paneTermsRef.current.get(k);
        if (e && !w.alive) { e.alive = false; e.cell.classList.add("dead"); }
        layoutTmuxPanes();
        fitTerminal();
      });
    }
    if (changed) { layoutTmuxPanes(); fitTerminal(); }
  }, [sessions, ensurePaneTerm, disposePane, layoutTmuxPanes, fitTerminal, pushToast]);

  // 运行时切语言：格子标题栏是命令式 DOM（React 不重渲染），已建格子的文案在此重写
  useEffect(() => {
    for (const e of termsRef.current.values()) {
      const title = t("关闭此 tmux 视图（回到 shell，tmux 会话继续运行）");
      if (e.detachBtn.title !== title) {
        e.detachBtn.title = title;
        e.detachBtn.setAttribute("aria-label", title);
      }
    }
    for (const e of paneTermsRef.current.values()) {
      const st = e.cell.querySelector(".tmux-cell-state");
      if (st) st.textContent = t("已断开 · 重连后自动恢复");
      const cb = e.cell.querySelector<HTMLButtonElement>(".tmux-cell-close");
      if (cb) {
        cb.title = t("关闭窗格（只断开此视图，tmux 会话继续运行）");
        cb.setAttribute("aria-label", cb.title);
      }
      const hd = e.cell.querySelector<HTMLElement>(".tmux-cell-head");
      if (hd) hd.title = t("拖动标题栏可移动位置：落在格子中央互换，落在边缘对半分开");
    }
    layoutTmuxPanes(); // 分隔条与主视图名牌的提示文案随排版重写
    // 分屏窗格按钮（最大化/交换/退出）的 title/aria 也是命令式 DOM，随语言重写
    applyPanesRef.current();
  }, [locale, layoutTmuxPanes]);

  // —— 显示设置（路线图⑥）：字号/主题，vault 持久化（跨进程记忆）——
  // 状态供 UI 渲染；ref 供 makeTerm 闭包与快捷键读取（避开 stale closure）
  const [fontSize, setFontSize] = useState(FONT_DEFAULT);
  const [showSettings, setShowSettings] = useState(false);
  // T34：原生菜单「设置…⌘,」→ 打开显示设置面板；应用版本号（关于面板同源）
  const [appVersion, setAppVersion] = useState<string | null>(null);
  // 版本号轮：编译时间（build.rs 注入的编译期常量；演示域 demo 镜像回 null，
  // 关于卡略去「编译于」段）
  const [buildTime, setBuildTime] = useState<string | null>(null);
  // 发布轮：应用内版本检查（启动静默查一次 GitHub Release；有新版才 toast，
  // 关于卡常驻更新行）。任何失败折算 hasUpdate=false，静默不扰。
  const [updateInfo, setUpdateInfo] = useState<UpdateCheck | null>(null);
  // #27：定时检查的去重与节流——同一版本只主动提醒一次（标题栏徽标常驻），
  // 检查在途不叠发；focus 补查以「距上次检查」为准，休眠唤醒不会漏。
  const updateNotifiedRef = useRef<string | null>(null);
  const updateCheckBusyRef = useRef(false);
  const updateCheckAtRef = useRef(0);
  const runUpdateCheck = useCallback((initial = false) => {
    // 移动端随商店分发，装配层没有 updater（命令恒 unsupported）——不发起请求，
    // 也不留「有新版本」的假徽标/假 toast（桌面行为不变）。
    if (isMobilePlatform()) return;
    if (updateCheckBusyRef.current) return;
    updateCheckBusyRef.current = true;
    updateCheckAtRef.current = Date.now();
    invoke("check_update")
      .then((u: UpdateCheck) => {
        // 启动首查照旧写回（含失败态）；后续静默轮不因一次网络抖动抹掉已有更新行
        if (initial || !u.error) setUpdateInfo(u);
        if (u.hasUpdate && u.latest && updateNotifiedRef.current !== u.latest) {
          updateNotifiedRef.current = u.latest;
          pushToast("info", t("新版本 v{0} 已发布", u.latest), {
            label: t("打开发布页"), title: u.url ?? "",
            run: () => { if (u.url) openExternal(u.url); },
          });
        }
      })
      .catch(() => { /* 静默：网络失败不打扰，下个周期再试 */ })
      .finally(() => { updateCheckBusyRef.current = false; });
  }, [pushToast]);
  // updater 轮：自动更新能力面（demo 域恒 null → 关于卡不出现按钮；?autoupdater
  // 场景例外）与安装 busy / 下载进度
  const [updaterCap, setUpdaterCap] = useState<UpdaterInfo | null>(null);
  const [updaterBusy, setUpdaterBusy] = useState(false);
  const [updaterProgress, setUpdaterProgress] = useState<{ downloaded: number; total?: number | null } | null>(null);
  useEffect(() => {
    if (!updaterBusy || !inTauri) return;
    let alive = true;
    let unlisten: (() => void) | null = null;
    void listen<{ downloaded: number; total?: number | null }>("updater-progress", (ev) => {
      if (alive && ev.payload && typeof ev.payload.downloaded === "number") {
        setUpdaterProgress(ev.payload);
      }
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [updaterBusy]);
  const autoUpdate = useCallback(() => {
    if (updaterBusy) return;
    setUpdaterBusy(true);
    setUpdaterProgress(null);
    // 自动更新安装会走受控重启并采集退出快照：提前冲刷标签结构存档与流式视图标记，
    // 保证重启后的「恢复上次现场」与 quit_app 一样保留改名/分屏/布局。
    void flushWorkspaceForExitRef.current()
      .then(() => invoke("updater_install"))
      .then((changed) => {
        setUpdaterBusy(false);
        setUpdaterProgress(null);
        if (!changed) pushToast("info", t("已是最新版本"));
      })
      .catch((e) => {
        setUpdaterBusy(false);
        setUpdaterProgress(null);
        pushToast("err", t("自动更新失败：{0}", friendlyError(e)));
      });
  }, [updaterBusy, pushToast]);
  // 本轮：手动检测更新——启动自动检测（上方 effect）之外随时可查；结果如实三态
  //（新版本 toast/已是最新带版本号/检测失败原因），结果写回 updateInfo 让更新行即时出现
  const [checkBusy, setCheckBusy] = useState(false);
  const checkUpdateNow = useCallback(() => {
    if (checkBusy) return;
    setCheckBusy(true);
    invoke("check_update")
      .then((u: UpdateCheck) => {
        // 检测失败不写回：启动检测已建立的更新行不因一次网络抖动被抹掉；
        // 成功路径（含干净无更新）照常写回，更新行即时出现/消失
        if (!u.error) setUpdateInfo(u);
        updateCheckAtRef.current = Date.now();
        if (u.hasUpdate && u.latest) {
          updateNotifiedRef.current = u.latest;
          pushToast("info", t("新版本 v{0} 已发布", u.latest), {
            label: t("打开发布页"), title: u.url ?? "",
            run: () => { if (u.url) openExternal(u.url); },
          });
        } else if (u.error) {
          pushToast("err", u.error);
        } else {
          pushToast("ok", t("已是最新（v{0}）", u.current));
        }
      })
      .catch((e) => pushToast("err", friendlyError(e)))
      .finally(() => setCheckBusy(false));
  }, [checkBusy, pushToast]);
  // 发布轮：诊断包导出——固定落 <数据目录>/diagnostics/（无对话框），toast 带「打开所在文件夹」
  const [diagBusy, setDiagBusy] = useState(false);
  const exportDiagnostics = useCallback(() => {
    if (diagBusy) return;
    setDiagBusy(true);
    invoke("export_diagnostics")
      .then((p) => pushToast("ok", t("诊断包已导出（不含凭据与主机信息）"), {
        label: t("打开所在文件夹"), title: p,
        run: () => { invoke("reveal_path", { path: p }).catch(() => {}); },
        quick: {
          label: t("去 GitHub 反馈"),
          run: () => openExternal(buildBugReportUrl(appVersion ?? APP_VERSION, buildTime)),
        },
      }))
      .catch((e) => pushToast("err", t("诊断包导出失败：{0}", friendlyError(e))))
      .finally(() => setDiagBusy(false));
  }, [diagBusy, pushToast, openExternal, appVersion, buildTime]);
  useEffect(() => {
    if (!inTauri) return;
    // 走统一分发（R13 §7.2）：原生菜单加速器与键盘快捷键同一 action 语义
    const un = tauriListen(
      listen("menu-settings", () => { dispatchRef.current({ id: "settings" }); }),
    );
    // 原生「全选」⌘A：菜单已在 WebView 之前消费，按当前焦点分派。
    // 终端/格子 → xterm 缓冲全选；表单 → 输入框全选；其余交回 WebView。
    const unSelectAll = tauriListen(listen("menu-select-all", () => {
      const el = document.activeElement as HTMLElement | null;
      for (const e of [...termsRef.current.values(), ...paneTermsRef.current.values()]) {
        if (e.term.element?.contains(el)) { e.term.selectAll(); return; }
      }
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) { el.select(); return; }
      document.execCommand("selectAll");
    }));
    getVersion().then(setAppVersion).catch(() => {});
    invoke("get_build_time").then((t) => setBuildTime(t ?? null)).catch(() => {});
    return () => { un(); unSelectAll(); };
  }, []);
  // 启动只读摘要。即使没有变更也说明同步方向，异常与待补密码保留到手动关闭。
  useEffect(() => {
    if (isMobilePlatform()) return;
    let active = true;
    void invoke("beta_sync_status").then(report => {
      if (!active || !report) return;
      if ("beta_available" in report) {
        if (!localStorage.getItem("tinyssh.betaMigration.seen")) {
          pushToast("info", t("发现 Beta 主机库。退出 Beta 后，可在设置 → 凭据中预览并选择要导入的变更。"), undefined, 10000);
          localStorage.setItem("tinyssh.betaMigration.seen", "1");
        }
      } else if ("failed" in report) {
        pushToast("err", t("正式版主机同步失败，已保留 Beta 数据。请检查主密钥和数据库版本。"), undefined, 0);
      } else if ("missing" in report) {
        pushToast("info", t("未找到正式版主机库。Beta 启动时会自动检查并单向导入主机。"), undefined, 6500);
      } else {
        const parts = [report.added || report.updated
          ? t("已从正式版单向同步主机，新增 {0} 台，更新 {1} 台。", report.added, report.updated)
          : t("已检查正式版主机，无新增或更新。Beta 的修改不会回写。")];
        if (report.conflicts) parts.push(t("跳过 {0} 台存在冲突的主机。", report.conflicts));
        if (report.needs_password) parts.push(t("{0} 台主机的密码无法解密，点击「待补密码」主机重新填写。", report.needs_password));
        pushToast("info", parts.join(" "), undefined, report.needs_password || report.conflicts ? 0 : 6500);
      }
    }).catch(() => {
      if (active) pushToast("err", t("无法读取启动同步结果，请检查主机列表。"), undefined, 0);
    });
    return () => { active = false; };
  }, [pushToast]);
  // 发布轮/自更新轮：版本检查与能力面 demo 域也走镜像（桥层分流）——check_update
  // 默认恒 hasUpdate=false；?autoupdater 场景可达「有新版 + 可自动更新」整条 UI 链
  // （真实换身/重启只在 Tauri 域存在，demo 桩如实回「已是最新」）。
  useEffect(() => {
    invoke("updater_info").then(setUpdaterCap).catch(() => {});
    runUpdateCheck(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // #27：升级主动提醒——启动一次之外每 6 小时静默重查；窗口重新获得焦点时若距
  // 上次检查超过 6 小时也补查（休眠唤醒/长时间后台）。新版本只在首次发现时 toast，
  // 标题栏小徽标常驻到升级，点按打开发布页。
  useEffect(() => {
    const every = 6 * 60 * 60 * 1000;
    const iv = window.setInterval(() => runUpdateCheck(false), every);
    const onFocus = () => {
      if (Date.now() - updateCheckAtRef.current >= every) runUpdateCheck(false);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(iv);
      window.removeEventListener("focus", onFocus);
    };
  }, [runUpdateCheck]);
  const fontRef = useRef(FONT_DEFAULT);
  // —— P0 终端品质轮：外观五项 + 连字（vault settings KV，demo 退 localStorage，与字号同工艺）——
  // 状态供设置面板回显；ref 供 makeTerm 闭包与即时应用函数读取（避开 stale closure）
  const [termFont, setTermFont] = useState(TERM_FONT_DEFAULT);
  const termFontFamilyRef = useRef(termFontCss(TERM_FONT_DEFAULT));
  const [termLiga, setTermLiga] = useState(false);
  const termLigaRef = useRef(false);
  const [termCursorStyle, setTermCursorStyle] = useState<TermCursorStyle>("block");
  const termCursorStyleRef = useRef<TermCursorStyle>("block");
  const [termCursorBlink, setTermCursorBlink] = useState(true);
  const termCursorBlinkRef = useRef(true);
  const [termScrollback, setTermScrollback] = useState(TERM_SCROLLBACK_DEFAULT);
  const termScrollbackRef = useRef(TERM_SCROLLBACK_DEFAULT);
  const [termLetterSpacing, setTermLetterSpacing] = useState(TERM_LETTER_SPACING_DEFAULT);
  const termLetterSpacingRef = useRef(TERM_LETTER_SPACING_DEFAULT);
  // 行高（主题⑧轮）：此前两处构造硬编码 1.15，现为偏好项；缺省仍 1.15，舒适
  // 阅读预设会调到 1.30（新增键，旧用户不感知变化）
  const [termLineHeight, setTermLineHeight] = useState(TERM_LINE_HEIGHT_DEFAULT);
  const termLineHeightRef = useRef(TERM_LINE_HEIGHT_DEFAULT);
  // 舒适阅读预设（主题⑧轮，可选）：一键「16px / 1.30 行高 / 关光标闪烁 / 零字距」，
  // 原值只记在本次会话内存里供撤销；切主题永不改写这些偏好，预设必须显式点击
  const comfortPrevRef = useRef<{ font: number; lineHeight: number; blink: boolean; letterSpacing: number } | null>(null);
  const [comfortActive, setComfortActive] = useState(false);
  // 滚轮上报频率（KI-004）：state 供设置回显；ref 供 wheel-batch 的间隔提供者逐次
  // 读取——运行中改档无需重装补丁；「跟随刷新率」由 displayIntervalMs 实测（30–120Hz）。
  const [termWheelRate, setTermWheelRate] = useState<TermWheelRate>(TERM_WHEEL_RATE_DEFAULT);
  const termWheelRateRef = useRef<TermWheelRate>(TERM_WHEEL_RATE_DEFAULT);
  // 界面字号（KI-024 口径②）：只作用于 UI 文字（主机卡/菜单/状态栏…），终端字号
  // 独立。首帧前 main.tsx 已按 localStorage 恢复根变量；这里只做设置回显与改档。
  const [uiFontScale, setUiFontScaleState] = useState<UiFontScale>(() => loadUiFontScale());
  // 界面密度（#24）：紧凑档压矮标题栏/标签栏/会话工具栏/状态条四条 chrome；
  // 首帧前 main.tsx 已恢复根属性，这里只做设置回显与改档。
  const [uiDensity, setUiDensityState] = useState<UiDensity>(() => loadUiDensity());
  const wheelIntervalMs = useCallback(
    () => (termWheelRateRef.current === "auto" ? displayIntervalMs() : 1000 / termWheelRateRef.current),
    [],
  );
  // 二十二轮主题统一：终端配色恒由「色板×深浅」派生（无独立预设、无联动开关）。
  // derivedThemeRef 缓存最近一次派生结果，makeTerm 建实例时直接取用（早于启动
  // 派生到达时是深色基础派生值，启动尾部统一刷新一次）
  const derivedThemeRef = useRef<{ theme: Record<string, string> }>({
    theme: { ...THEMES[0].theme },
  });
  // R27：应用外观三态（跟随系统/深色/浅色）——深浅仍独立成档（§7.1/§244），
  // 事实源 = ui.v2.workspace blob 的 chrome 域（V5 迁移已为老用户写入映射值）
  const [appearance, setAppearance] = useState<Appearance>("system");
  const appearanceRef = useRef<Appearance>("system");
  // UX 五轮：整页缩放档位（事实源在 zoom.ts，这里只做设置下拉回显）
  const [zoomLevel, setZoomLevel] = useState(currentZoom);
  // 主题色板（data-theme，默认炭灰——无 CSS 块命中即继承 :root 石墨基底）
  const [palette, setPalette] = useState(PALETTE_DEFAULT);
  const paletteRef = useRef(PALETTE_DEFAULT);
  // 键位表（键位配置轮）：可重绑动作的当前表，缺省=默认表。ref 供 window 捕获层的
  // 两个监听器（注册于挂载期、闭包不换）与控制字符直发层读取；state 供设置面板回显
  const [keymap, setKeymap] = useState<Record<KeyActionId, Binding>>(() => parseKeymap(null, isMacPlatform()));
  const keymapRef = useRef(keymap);
  const applyKeymap = useCallback((km: Record<KeyActionId, Binding>) => {
    keymapRef.current = km;
    setKeymap(km);
  }, []);
  // 录入态：正在等待「按下新组合」的动作 id；录入期整体按模态层处理（其余 ⌘ 组合吞掉）
  const [keyCapture, setKeyCapture] = useState<KeyActionId | null>(null);
  const keyCaptureRef = useRef<KeyActionId | null>(null);
  keyCaptureRef.current = keyCapture;
  // C8 工作区偏好串行化链（hostbar/外观共用；声明提前供 changeAppearance 使用）
  const wsWriteChain = useRef<Promise<unknown>>(Promise.resolve());

  const applyChrome = useCallback((resolved: "dark" | "light") => {
    // CSS 变量层挂 documentElement（深浅遮罩/玻璃/阴影一起换）；Tauri 下原生窗口
    // 外观同步（Overlay 红绿灯深浅渲染）。镜像进 localStorage 供 index.html 首帧
    // 脚本在 CSS 生效前应用，杜绝浅色用户每次启动先闪一屏深色。
    document.documentElement.dataset.chrome = resolved;
    try { localStorage.setItem("ui.chrome", resolved); } catch { /* 隐私模式忽略 */ }
    // 移动端系统栏图标跟随应用主题（KI-060）：边到边下图标明暗由原生控制，
    // 系统深浅与应用深浅不一致时纯白图标会压在浅色界面上（1.22:1 不可读）。
    if (inTauri && isMobilePlatform()) {
      void invoke("set_system_bars_light", { light: resolved === "light" }).catch(() => {});
    }
  }, [inTauri]);

  const applyPalette = useCallback((id: string) => {
    document.documentElement.dataset.theme = id;
    try { localStorage.setItem("ui.palette", id); } catch { /* 隐私模式忽略 */ }
  }, []);

  // 连点色板时只保留最后一次收尾，避免前一次的计时器截断当前过渡。
  const chromeTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    window.clearTimeout(chromeTimer.current);
    document.documentElement.classList.remove("theme-switching");
  }, []);
  const pulseChrome = useCallback(() => {
    const el = document.documentElement;
    window.clearTimeout(chromeTimer.current);
    if (el.dataset.theme === "eink" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.classList.remove("theme-switching");
      return;
    }
    el.classList.add("theme-switching");
    chromeTimer.current = window.setTimeout(() => el.classList.remove("theme-switching"), 320);
  }, []);

  // 移动端：导航栏下方那条窗口底色跟页面底色走（来龙去脉见 edge-bg.ts）。原生在
  // set_system_bars_light 里向 window.__tinysshEdgeBg 取色——命令线不变、图标深浅
  // 幂等；页面负责在底色可能变化的时机重取：每次提交后、视口变化后，取到新值才通知
  // 原生。主题切换有 320ms 色彩过渡（.theme-switching），过渡中取到的是中间值，脉冲
  // 期间沿路跟几拍，最后一拍落在过渡结束后，取到终值。
  const edgeBgRef = useRef("");
  useEffect(() => {
    // 取色函数在浏览器 demo 里也挂上（只读、无副作用），spec 据此验证取色结果
    const w = window as unknown as { __tinysshEdgeBg?: () => string };
    w.__tinysshEdgeBg = pageEdgeBg;
    if (!inTauri || !isMobilePlatform()) return () => { delete w.__tinysshEdgeBg; };
    let timers: number[] = [];
    const sample = () => {
      const c = pageEdgeBg();
      if (c === edgeBgRef.current) return;
      edgeBgRef.current = c;
      void invoke("set_system_bars_light", { light: document.documentElement.dataset.chrome === "light" }).catch(() => {});
    };
    const schedule = () => {
      sample();
      if (!document.documentElement.classList.contains("theme-switching")) return;
      for (const t of timers) window.clearTimeout(t);
      timers = [90, 180, 270, 360, 480].map((ms) => window.setTimeout(sample, ms));
    };
    schedule();
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("resize", schedule);
      for (const t of timers) window.clearTimeout(t);
      delete w.__tinysshEdgeBg;
    };
  });

  // 写失败必须出声：外观/键位/偏好都在这条通路，静默吞掉会让用户以为已保存，
  // 重启后才发现回到旧值。滑块逐帧写，提示按 5s 窗口去重。
  const settingWriteErrRef = useRef(false);
  const noteSettingWriteErr = useCallback((why: string) => {
    if (settingWriteErrRef.current) return;
    settingWriteErrRef.current = true;
    pushToast("err", t("设置未能保存：{0}", why));
    window.setTimeout(() => { settingWriteErrRef.current = false; }, 5000);
  }, [pushToast]);
  const persistSetting = useCallback((key: string, value: string) => {
    if (inTauri) void invoke("set_setting", { key, value }).catch((e) => noteSettingWriteErr(errMsg(e)));
    else try { localStorage.setItem(key, value); } catch { noteSettingWriteErr(t("浏览器存储不可用")); }
  }, [inTauri, noteSettingWriteErr]);

  // ---- tmux 联动偏好（恢复现场轮；已拆出 hooks/use-tmux-prefs.ts）----
  const { tmuxPrefs, updateTmuxPrefs } = useTmuxPrefs(tmuxPrefsRef);

  // i18n 轮：切语言（设置面板唯一调用口）——写 t() 模块态 + App state 触发全树
  // 重渲染刷新读数 + 双域持久化（真实域 vault KV / demo 域 persistSetting 的 localStorage）
  const changeLocale = useCallback((l: Locale) => {
    setLocale(l);
    setLocaleState(l);
    persistSetting(SETTING_LOCALE, l);
  }, [persistSetting]);

  const changeFontSize = useCallback((n: number) => {
    const next = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(n)));
    if (next === fontRef.current) return;
    fontRef.current = next;
    setFontSize(next);
    persistSetting(SETTING_FONT, String(next));
    // 已有会话即时改 options；隐藏会话的 PTY 宽高在重新激活时校准（attachSession 内 fitTerminal）
    for (const [, e] of termsRef.current) e.term.options.fontSize = next;
    for (const e of paneTermsRef.current.values()) e.term.options.fontSize = next;
    void fitTerminal();
    // 渲染器 cell 尺寸在下一帧才反映新字号：立即 fit 拿到旧尺寸会算出相同列数、
    // PTY 不跟随（走查实证 stty 恒 80 列）。延迟校准与 attachSession 的二次校准同理。
    setTimeout(() => void fitTerminal(), 150);
  }, [persistSetting, fitTerminal]);

  // P0 终端品质轮：外观五项即时应用到全部实例（新实例由 makeTerm 读 refs 继承）
  const applyTermPrefs = useCallback(() => {
    // 检查点重放的光标形状/闪烁同步取这里（避免 attach 把偏好冲回默认）
    setCursorDefault(termCursorStyleRef.current, termCursorBlinkRef.current);
    for (const [s, e] of termsRef.current) {
      const ro = sessionsRef.current.some((x) => x.id === s && x.state === "Connected" && x.persistent_read_only);
      e.term.options.fontFamily = termFontFamilyRef.current;
      e.term.options.cursorStyle = ro ? "underline" : termCursorStyleRef.current;
      e.term.options.cursorBlink = ro ? false : termCursorBlinkRef.current;
      e.term.options.scrollback = termScrollbackRef.current;
      e.term.options.letterSpacing = termLetterSpacingRef.current;
      e.term.options.lineHeight = termLineHeightRef.current;
    }
    for (const e of paneTermsRef.current.values()) {
      e.term.options.fontFamily = termFontFamilyRef.current;
      e.term.options.cursorStyle = termCursorStyleRef.current;
      e.term.options.cursorBlink = termCursorBlinkRef.current;
      e.term.options.scrollback = termScrollbackRef.current;
      e.term.options.letterSpacing = termLetterSpacingRef.current;
      e.term.options.lineHeight = termLineHeightRef.current;
    }
  }, []);
  // 影响 cell 度量的改动（字体族/字距）后重排 + 重算 PTY——与改字号同工艺：
  // 立即 fit 拿的是旧 cell 尺寸，150ms 后补一次（渲染器下一帧才反映新度量）
  const refitAfterMetrics = useCallback(() => {
    void fitTerminal();
    setTimeout(() => void fitTerminal(), 150);
  }, [fitTerminal]);
  const changeTermFont = useCallback((id: string) => {
    setTermFont(id);
    termFontFamilyRef.current = termFontCss(id);
    applyTermPrefs();
    refitAfterMetrics();
    persistSetting(SETTING_TERM_FONT_FAMILY, id);
  }, [applyTermPrefs, refitAfterMetrics, persistSetting]);
  const changeTermCursorStyle = useCallback((s: TermCursorStyle) => {
    setTermCursorStyle(s);
    termCursorStyleRef.current = s;
    applyTermPrefs();
    persistSetting(SETTING_TERM_CURSOR_STYLE, s);
  }, [applyTermPrefs, persistSetting]);
  const changeTermCursorBlink = useCallback((on: boolean) => {
    setTermCursorBlink(on);
    termCursorBlinkRef.current = on;
    applyTermPrefs();
    persistSetting(SETTING_TERM_CURSOR_BLINK, on ? "1" : "0");
  }, [applyTermPrefs, persistSetting]);
  const changeTermScrollback = useCallback((n: number) => {
    setTermScrollback(n);
    termScrollbackRef.current = n;
    // 上限变了：上一轮「已满」的结论作废，允许新上限再次提示
    scrollbackWarnRef.current.clear();
    applyTermPrefs();
    persistSetting(SETTING_TERM_SCROLLBACK, String(n));
  }, [applyTermPrefs, persistSetting]);
  const changeTermLetterSpacing = useCallback((n: number) => {
    setTermLetterSpacing(n);
    termLetterSpacingRef.current = n;
    applyTermPrefs();
    refitAfterMetrics();
    persistSetting(SETTING_TERM_LETTER_SPACING, String(n));
  }, [applyTermPrefs, refitAfterMetrics, persistSetting]);
  // 行高（主题⑧轮）：与字距同工艺——影响 cell 高度，改完立即 fit + 150ms 补一次
  const changeTermLineHeight = useCallback((n: number) => {
    setTermLineHeight(n);
    termLineHeightRef.current = n;
    applyTermPrefs();
    refitAfterMetrics();
    persistSetting(SETTING_TERM_LINE_HEIGHT, String(n));
  }, [applyTermPrefs, refitAfterMetrics, persistSetting]);
  // 舒适阅读预设（主题⑧轮）：应用 = 16px / 1.30 行高 / 关闪烁 / 零字距；首次应用
  // 时快照原值，撤销原样回放。主题/专注切换从不改这些偏好，预设只由按钮进入。
  const applyComfortPreset = useCallback(() => {
    if (!comfortPrevRef.current) {
      comfortPrevRef.current = {
        font: fontRef.current,
        lineHeight: termLineHeightRef.current,
        blink: termCursorBlinkRef.current,
        letterSpacing: termLetterSpacingRef.current,
      };
    }
    changeFontSize(16);
    changeTermLineHeight(1.3);
    changeTermCursorBlink(false);
    changeTermLetterSpacing(0);
    setComfortActive(true);
  }, [changeFontSize, changeTermLineHeight, changeTermCursorBlink, changeTermLetterSpacing]);
  const undoComfortPreset = useCallback(() => {
    const p = comfortPrevRef.current;
    if (!p) return;
    comfortPrevRef.current = null;
    changeFontSize(p.font);
    changeTermLineHeight(p.lineHeight);
    changeTermCursorBlink(p.blink);
    changeTermLetterSpacing(p.letterSpacing);
    setComfortActive(false);
  }, [changeFontSize, changeTermLineHeight, changeTermCursorBlink, changeTermLetterSpacing]);
  const changeTermWheelRate = useCallback((r: TermWheelRate) => {
    setTermWheelRate(r);
    termWheelRateRef.current = r;
    // 切到「跟随刷新率」立即起一轮实测，不必等用户先滚一下才准。
    if (r === "auto") displayIntervalMs();
    persistSetting(SETTING_TERM_WHEEL_RATE, String(r));
  }, [persistSetting]);
  // 界面字号：根变量即时生效（styles.css 的 calc 直接吃新值），localStorage 同步
  // 落盘供下次启动首帧前恢复。
  const changeUiFontScale = useCallback((n: UiFontScale) => {
    setUiFontScaleState(n);
    storeUiFontScale(n);
  }, []);
  // 界面密度：根属性即时生效（styles.css 的 --chrome-*-h 直接吃新档），localStorage
  // 同步落盘供下次启动首帧前恢复。
  const changeUiDensity = useCallback((d: UiDensity) => {
    setUiDensityState(d);
    storeUiDensity(d);
  }, []);
  // 连字开关（P0 轮）：真开/真关渲染器——开 = 释放 WebGL 换 DOM 渲染器（character
  // joiner 仅 DOM 实现）再载 LigaturesAddon；关 = 卸 addon、重挂 WebGL（失败回落 DOM）。
  // 逐实例热切换，不重建缓冲（滚动历史与在跑程序原地保留）；新建实例由 makeTerm 继承
  // （格子终端同构，找茬四轮 C3——热切换遍历双表，格子与主视图一起换装）。
  const applyLigatures = useCallback((on: boolean) => {
    const entries: Array<[string, { term: Terminal; webgl: WebglAddon | null; liga: LigaturesAddon | null }]> = [
      ...[...termsRef.current.entries()],
      ...[...paneTermsRef.current.entries()].map(([k, v]): [string, PaneTermEntry] => [`pane:${k}`, v]),
    ];
    for (const [key, e] of entries) {
      if (on) {
        if (e.webgl) detachWebgl(e); // 走统一释放（含 loseContext，#22），不裸 dispose 泄漏预算
        if (!e.liga) {
          const l = new LigaturesAddon();
          try { e.term.loadAddon(l); e.liga = l; } catch { /* 载入失败：维持无连字 */ }
        }
      } else {
        if (e.liga) { try { e.liga.dispose(); } catch { /* 已释放 */ } e.liga = null; }
        // 关连字重挂 WebGL 也走全局预算（#22）：此前无条件逐实例挂，多标签下一关
        // 连字就涨破上限重新触发驱逐。超预算的实例留 DOM，焦点提升 effect 再优先
        // 保可见主终端。attachWebgl 的 onContextLoss 会把被驱逐句柄置空（计数如实）。
        if (!e.webgl && glInUse() < WEBGL_BUDGET) attachWebgl(e);
      }
      if (import.meta.env.DEV) {
        const probe = window as unknown as { __t_liga?: Set<string> };
        probe.__t_liga ??= new Set();
        if (e.liga) probe.__t_liga.add(key); else probe.__t_liga.delete(key);
      }
    }
  }, []);
  const changeTermLigatures = useCallback((on: boolean) => {
    setTermLiga(on);
    termLigaRef.current = on;
    applyLigatures(on);
    persistSetting(SETTING_TERM_LIGATURES, on ? "1" : "0");
  }, [applyLigatures, persistSetting]);

  // 二十二轮主题统一：色板联动终端的派生——终端底/前景/光标/选区取**当下生效的
  // chrome token**（data-theme×data-chrome 计算值，随色板与外观即时变化）；经
  // scratch 节点解析成 rgb()（token 声明值可能是 color-mix(...)，xterm 的 css 色
  // 解析器不认，必须用 resolved 值）。主题②轮起 ANSI 16 色按族取 --ansi-0..15
  // （styles.css 各族块写实色，ui/test/ansi-gen.mjs 生成、双审计独立复核）；
  // 某槽未声明时逐键回落深/浅基础预设（THEMES，本底做过 WCAG 校验）。
  // 派生结果写入 derivedThemeRef 供 makeTerm 取初值。
  const deriveTerminalTheme = useCallback((chrome: "dark" | "light") => {
    const resolveTokenColor = (name: string): string => {
      const scratch = document.createElement("span");
      scratch.style.color = `var(${name})`;
      document.body.appendChild(scratch);
      const v = getComputedStyle(scratch).color;
      scratch.remove();
      return v;
    };
    const base = themeById(chrome);
    const ANSI_KEYS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
      "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
    const rootStyle = getComputedStyle(document.documentElement);
    const ansi: Record<string, string> = {};
    ANSI_KEYS.forEach((key, i) => {
      if (rootStyle.getPropertyValue(`--ansi-${i}`).trim()) ansi[key] = resolveTokenColor(`--ansi-${i}`);
    });
    return {
      theme: {
        ...base.theme,
        ...ansi,
        background: resolveTokenColor("--bg"),
        foreground: resolveTokenColor("--text"),
        cursor: resolveTokenColor("--accent"),
        cursorAccent: resolveTokenColor("--bg"),
        // 选区（可读性轮）：文字用加亮/压暗后的正文色、底用 accent 混终端底——
        // 浅色 22%（失焦 8%）、深色 30%（失焦 12%），36 态选中文字均 ≥4.5:1
        // （wcag-themes.mjs 门）；失焦底明显降级且与激活态可区分。
        selectionBackground: resolveTokenColor("--term-sel-bg"),
        selectionForeground: resolveTokenColor("--term-sel-fg"),
        selectionInactiveBackground: resolveTokenColor("--term-sel-inactive"),
      },
    };
  }, []);
  const applyDerivedTerminal = useCallback(() => {
    const { theme } = deriveTerminalTheme(document.documentElement.dataset.chrome === "light" ? "light" : "dark");
    derivedThemeRef.current = { theme: { ...theme } };
    for (const [, e] of termsRef.current) {
      e.term.options.theme = { ...theme };
    }
    for (const e of paneTermsRef.current.values()) {
      e.term.options.theme = { ...theme };
    }
  }, [deriveTerminalTheme]);

  // 外观应用（不落库）：system 按 prefers-color-scheme 现场解析；Tauri 原生窗口
  // system 态 setTheme(null) 归还系统跟随
  const applyAppearance = useCallback((a: Appearance) => {
    appearanceRef.current = a;
    setAppearance(a);
    applyChrome(a === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : a);
    if (inTauri) void getCurrentWindow().setTheme(a === "system" ? null : a).catch(() => {});
    // 二十二轮主题统一：外观变化（含启动 blob 重放）带动终端派生
    applyDerivedTerminal();
  }, [applyChrome, inTauri, applyDerivedTerminal]);

  // 外观落库（blob chrome 域，走串行化链防与 hostbar 写交错丢更新）
  const changeAppearance = useCallback((a: Appearance) => {
    pulseChrome();
    applyAppearance(a);
    wsWriteChain.current = wsWriteChain.current
      .then(() => invoke("get_workspace"))
      .then((ws) => invoke("set_workspace", { ws: { ...ws, chrome: a } }))
      .catch((e) => noteSettingWriteErr(errMsg(e)));
  }, [applyAppearance, pulseChrome, noteSettingWriteErr]);

  // 主题色板切换：即时预览 + KV 落库（demo=localStorage）。
  const changePalette = useCallback((id: string) => {
    if (!PALETTES.some((p) => p.id === id) || id === paletteRef.current) return;
    paletteRef.current = id;
    setPalette(id);
    applyPalette(id);
    pulseChrome();
    persistSetting(SETTING_PALETTE, id);
    // 二十二轮主题统一：色板即主题——终端恒随派生
    applyDerivedTerminal();
    // 静林专注单窗格换色会改 .term-session 的 padding（6×10 ↔ 10×14），而 #term
    // 自身盒尺寸不变、它的 ResizeObserver 不响；不补一次 fit，xterm 网格会按旧内容
    // 区算列数，末列被 padding 盖住（GitHub #73 审核发现）。
    refitAfterMetrics();
  }, [applyPalette, pulseChrome, persistSetting, applyDerivedTerminal, refitAfterMetrics]);

  // 跟随系统：系统外观变化实时跟随（仅 system 态挂监听）
  useEffect(() => {
    if (appearance !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      applyChrome(mq.matches ? "dark" : "light");
      // 二十二轮主题统一：深浅翻转带动终端派生
      applyDerivedTerminal();
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [appearance, applyChrome, applyDerivedTerminal]);

  // UX 五轮：整页缩放——Ctrl/⌘±0 键盘经 R13 keymap→dispatch→zoom.ts，滚轮在此注册。
  // useLayoutEffect：上次档位的恢复必须发生在首帧 paint 前（useEffect 会先画一帧 100%
  // 再跳变）；先订阅再注册，注册内同步恢复才能把档位刷进设置回显；注销必须接——
  // StrictMode dev 双跑，漏接 = 滚轮监听双注册（一档跳 0.2）
  useLayoutEffect(() => {
    const un = onZoomChange(setZoomLevel);
    const unreg = registerZoomHotkeys({ isTauri: inTauri, notify: pushToast });
    return () => { un(); unreg(); };
  }, [inTauri, pushToast]);

  // 键位表载入（两域共用）：存量自定义若让位给默认值（例：主机栏迁到 Ctrl+Shift+B 而该键
  // 已被别的动作占用）——一次性告知并回写解析结果，下次启动不再重复提示。
  const loadKeymap = useCallback((raw: string) => {
    const mac = isMacPlatform();
    const { map, lost } = parseKeymapReport(raw, mac);
    applyKeymap(map);
    if (lost.length === 0) return;
    persistSetting(KEYMAP_SETTING, JSON.stringify(map));
    const label = (id: KeyActionId) => t(KEYMAP_ACTIONS.find((a) => a.id === id)?.label ?? id);
    for (const l of lost) {
      pushToast("info", t("快捷键冲突：「{0}」原设 {1}，让给了「{2}」，已恢复为 {3}", label(l.id), formatBinding(l.was, mac), label(l.by), formatBinding(map[l.id], mac)),
        { label: t("去设置"), title: t("打开 设置 → 快捷键"), run: () => openSettingsAt("keys") });
    }
  }, [applyKeymap, persistSetting, pushToast, openSettingsAt]);

  // 启动载入偏好（Tauri=vault，浏览器=localStorage）；早于载入创建的实例一并补齐。
  // 二十二轮主题统一：只载字号/色板/外观三样，尾部统一派生终端一次——ui.theme /
  // ui.theme.follow 老 KV 不再读（历史值残留无害），终端配色由色板×深浅唯一决定。
  useEffect(() => {
    const applyFont = (f: number | null) => {
      if (f !== null && f >= FONT_MIN && f <= FONT_MAX) changeFontSize(f);
    };
    // R20 登记「chrome blob 消费归 R27」：外观事实源 = blob chrome 域（demo 同契约）
    const applyChromeBlob = (ws: { chrome?: string } | null) => {
      const c = ws?.chrome;
      if (c === "system" || c === "dark" || c === "light") applyAppearance(c);
    };
    // 主题色板启动载入（合法值才覆盖）；**缺省也必须显式写 data-theme**——不写
    // 属性时 CSS 落回 :root 石墨基底，出厂默认名存实亡（2026-10-27 切默认东京夜时实锤）
    const loadPalette = (v: string | null) => {
      if (v && PALETTES.some((p) => p.id === v) && v !== paletteRef.current) {
        paletteRef.current = v;
        setPalette(v);
      }
      applyPalette(paletteRef.current);
    };
    // P0 终端品质轮：外观五项 + 连字的取值（get 缺省 null；坏值逐键回落默认——
    // 键名/合法域见 app-data 的 SETTING_TERM_*/TERM_*）。载入后统一补齐存量实例
    // （首屏可能在偏好落定前就建了终端），连字开则逐实例切渲染器。
    const applyTermQuality = (get: (k: string) => string | null) => {
      const fid = get(SETTING_TERM_FONT_FAMILY);
      if (fid && TERM_FONTS.some((f) => f.id === fid)) {
        termFontFamilyRef.current = termFontCss(fid);
        setTermFont(fid);
      }
      const cs = get(SETTING_TERM_CURSOR_STYLE);
      if (cs === "block" || cs === "bar" || cs === "underline") {
        termCursorStyleRef.current = cs;
        setTermCursorStyle(cs);
      }
      const cb = get(SETTING_TERM_CURSOR_BLINK);
      if (cb !== null) {
        const on = cb !== "0";
        termCursorBlinkRef.current = on;
        setTermCursorBlink(on);
      }
      const sb = parseTermScrollback(get(SETTING_TERM_SCROLLBACK));
      termScrollbackRef.current = sb;
      setTermScrollback(sb);
      const ls = Number(get(SETTING_TERM_LETTER_SPACING));
      if (Number.isFinite(ls) && ls >= 0 && ls <= 4) {
        termLetterSpacingRef.current = ls;
        setTermLetterSpacing(ls);
      }
      // 行高（主题⑧轮）：缺省/坏值回落 1.15（旧用户口径），合法档按最近档吸附
      const lh = parseTermLineHeight(get(SETTING_TERM_LINE_HEIGHT));
      termLineHeightRef.current = lh;
      setTermLineHeight(lh);
      // 滚轮上报频率：坏值/缺省回 60 次/秒；"auto" 等实测完成后由提供者自动取用
      const wr = parseTermWheelRate(get(SETTING_TERM_WHEEL_RATE));
      termWheelRateRef.current = wr;
      setTermWheelRate(wr);
      if (wr === "auto") displayIntervalMs();
      const lg = get(SETTING_TERM_LIGATURES);
      if (lg !== null) {
        const on = lg === "1";
        termLigaRef.current = on;
        setTermLiga(on);
      }
      applyTermPrefs();
      if (termLigaRef.current) applyLigatures(true);
    };
    if (!inTauri) {
      // 隐私模式（禁 Cookie/受限 WebView）下 localStorage 访问即抛 SecurityError——
      // demo 引导读偏好统一包 try（审查二轮 FE2-3；下方 applyTermQuality 同款既有
      // 实践），拿不到走各自默认值
      const safeGet = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
      const raw = Number(safeGet(SETTING_FONT) ?? safeGet(SETTING_FONT_LEGACY));
      applyFont(Number.isFinite(raw) && raw > 0 ? raw : null);
      loadPalette(safeGet(SETTING_PALETTE));
      // 键位表（键位配置轮）：demo 走 localStorage，坏串/缺省回落默认表
      const kmRaw = safeGet(KEYMAP_SETTING);
      if (kmRaw) loadKeymap(kmRaw);
      // P0 终端品质：同源 localStorage（persistSetting 的 demo 分支写入）
      applyTermQuality((k) => { try { return localStorage.getItem(k); } catch { return null; } });
      invoke("get_workspace")
        .then(applyChromeBlob)
        .catch(() => {})
        .then(() => applyDerivedTerminal());
      return;
    }
    const fontP = invoke("get_setting", { key: SETTING_FONT })
      .then((f) => (f === null ? invoke("get_setting", { key: SETTING_FONT_LEGACY }) : Promise.resolve(f)))
      .then((f) => applyFont(f === null ? null : Number(f)))
      .catch(() => {});
    const paletteP = invoke("get_setting", { key: SETTING_PALETTE }).then(loadPalette).catch(() => {});
    // i18n 轮：语言与字体/色板同通路（vault KV；demo 分支上面那段走 persistSetting 的
    // localStorage 落点，t() 模块初值已从 localStorage 读到）。KV 与初值不一致时以 KV 为准。
    // KV 无有效值=首次启动：跟随 OS 语言定初始界面语——只落模块态+localStorage 即时
    // 缓存，不写 KV：用户在设置里显式选择前保持「跟随系统」语义（OS 变则界面跟着变）。
    const localeP = invoke("get_setting", { key: SETTING_LOCALE })
      .then((v) => {
        if (v !== "en" && v !== "zh") {
          const l = resolveInitialLocale(null, navigator.languages?.length ? navigator.languages : [navigator.language]);
          if (localeNow() !== l) { setLocale(l); setLocaleState(l); }
          return;
        }
        if (localeNow() !== v) { setLocale(v); setLocaleState(v); }
      })
      .catch(() => {});
    const keymapP = invoke("get_setting", { key: KEYMAP_SETTING })
      .then((v) => { if (typeof v === "string" && v) loadKeymap(v); })
      .catch(() => {});
    const wsP = invoke("get_workspace").then(applyChromeBlob).catch(() => {});
    // P0 终端品质：七键一次并发回读（任一路失败回落该键默认，不拖累其余）；
    // 只在存量实例上补齐，不阻塞下面的主题派生
    void Promise.all(
      [
        SETTING_TERM_FONT_FAMILY, SETTING_TERM_LIGATURES, SETTING_TERM_CURSOR_STYLE,
        SETTING_TERM_CURSOR_BLINK, SETTING_TERM_SCROLLBACK, SETTING_TERM_LETTER_SPACING,
        SETTING_TERM_LINE_HEIGHT,
      ].map((k) =>
        invoke("get_setting", { key: k })
          .then((v) => [k, v === null ? null : String(v)] as const)
          .catch(() => [k, null] as const),
      ),
    ).then((pairs) => {
      const m = new Map(pairs);
      applyTermQuality((k) => m.get(k) ?? null);
    });
    // 字号/色板/外观三路都落定后派生一次（applyAppearance/loadPalette 内部亦有派生，
    // 这里兜底「全部缺省」的首次启动路径）
    void Promise.all([fontP, paletteP, wsP]).then(() => {
      applyDerivedTerminal();
      // Windows 原生窗口保持隐藏直到持久化色板与深浅外观都回填完成；双 rAF
      // 确保用户看到的就是稳定首帧，而不是“浅色骨架 → 深色 → 正式主题”的跳变。
      requestAnimationFrame(() => requestAnimationFrame(() => {
        window.dispatchEvent(new Event(APP_READY_EVENT));
      }));
    });
  }, [inTauri, changeFontSize, applyAppearance, applyPalette, applyDerivedTerminal, loadKeymap, applyTermPrefs, applyLigatures]);

  // ---- C8 工作区偏好（R15）：blob（ui.v2.workspace）为主机栏开合/宽度的事实源 ----
  // 整取整存（DF8.1）：写前读最新 blob 再覆盖 hostbar 域，不整读缓存陈值；
  // 链式串行化（rev-r15 L2）——⌘B 与拖宽连发时按序落库，避免两次读改写交错以陈宽覆盖。
  const persistHostbarPrefs = useCallback((open: boolean, width: number) => {
    wsWriteChain.current = wsWriteChain.current
      .then(() => invoke("get_workspace"))
      .then((ws) => invoke("set_workspace", { ws: { ...ws, hostbar: { open, width } } }))
      .catch(() => {});
  }, []);
  // 首载：blob 有值 → 覆盖 localStorage 初值；blob 无值（首次）→ 一次性迁入 R12
  // 的 localStorage 暂存（旧键保留不删，回退兼容）
  useEffect(() => {
    invoke("get_workspace")
      .then((ws) => {
        // R25 §318：终端偏好域（paste_guard 缺省/未写入 = 开）
        if (ws.terminal) {
          pasteGuardRef.current = ws.terminal.paste_guard;
          setPasteGuard(ws.terminal.paste_guard);
          // 十五轮：选中即复制（缺省/未写入 = 关）
          if (ws.terminal.copy_on_select !== undefined) {
            copyOnSelectRef.current = ws.terminal.copy_on_select;
            setCopyOnSelect(ws.terminal.copy_on_select);
          }
          // 十六轮：响铃通知（缺省/未写入 = 关）
          if (ws.terminal.bell_notify !== undefined) {
            bellNotifyRef.current = ws.terminal.bell_notify;
            setBellNotify(ws.terminal.bell_notify);
          }
          // P2-c：OSC 52 写剪贴板策略（缺省/未知值 = ask）
          const o52 = ws.terminal.osc52;
          const pol = o52 === "allow" || o52 === "deny" ? o52 : "ask";
          osc52PolicyRef.current = pol;
          setOsc52Policy(pol);
        }
        // R33 §356：上次下载目录（缺省/null = 落系统 Downloads）
        if (ws.transfers?.download_dir) downloadDirRef.current = ws.transfers.download_dir;
        if (ws.hostbar) {
          setHostbarOpen(ws.hostbar.open);
          setHostbarWidth(Math.min(300, Math.max(200, ws.hostbar.width)));
          return;
        }
        let open = true;
        let width = 224;
        try {
          open = localStorage.getItem("ui.hostbar") !== "0";
          const v = Number.parseInt(localStorage.getItem("ui.hostbar_w") ?? "", 10);
          if (Number.isFinite(v)) width = Math.min(300, Math.max(200, v));
        } catch { /* 隐私模式忽略 */ }
        wsWriteChain.current = wsWriteChain.current
          .then(() => invoke("set_workspace", { ws: { ...ws, hostbar: { open, width } } }))
          .catch(() => {});
      })
      .catch(() => {});
  }, []);

  // 主机栏开合与拖宽（200–300，§4.2）；grip 用指针捕获，拖动即改宽、松手落盘
  //（落盘三处：localStorage 兼容留写 + C8 blob 事实源）
  // R25 §318：粘贴保护开关——链式串行化写 terminal 域。
  // 十六轮重构：terminal 域写入收口到 writeTerminalPrefs（显式合并三键）——逐键各写
  // 一份字面量迟早再互踩（十五轮 changePasteGuard 整域替换抹掉 copy_on_select 即前科）
  const writeTerminalPrefs = useCallback((patch: Partial<{ paste_guard: boolean; copy_on_select: boolean; bell_notify: boolean; osc52: "allow" | "ask" | "deny" }>) => {
    wsWriteChain.current = wsWriteChain.current
      .then(() => invoke("get_workspace"))
      .then((ws) => invoke("set_workspace", { ws: { ...ws, terminal: {
        paste_guard: ws.terminal?.paste_guard ?? true,
        copy_on_select: ws.terminal?.copy_on_select ?? false,
        bell_notify: ws.terminal?.bell_notify ?? false,
        osc52: ws.terminal?.osc52 === "allow" || ws.terminal?.osc52 === "deny" ? ws.terminal.osc52 : "ask",
        ...patch,
      } } }))
      .catch((e) => noteSettingWriteErr(errMsg(e)));
  }, [noteSettingWriteErr]);
  const changePasteGuard = useCallback((pg: boolean) => {
    setPasteGuard(pg);
    pasteGuardRef.current = pg;
    writeTerminalPrefs({ paste_guard: pg });
  }, [writeTerminalPrefs]);
  // 兼容旧版 0/1，自动重连必须显式选择。
  const changeStartup = useCallback((mode: StartupMode) => {
    setStartupConfigured(true);
    setStartupMode(mode);
    persistSetting(SETTING_AUTO_LOCAL, mode === "restore" || mode === "ask" ? mode : mode === "local" ? "1" : "0");
  }, [persistSetting]);
  // 十五轮：选中即复制开关（默认关）
  const changeCopyOnSelect = useCallback((on: boolean) => {
    setCopyOnSelect(on);
    copyOnSelectRef.current = on;
    writeTerminalPrefs({ copy_on_select: on });
  }, [writeTerminalPrefs]);
  // 十六轮：响铃通知开关（默认关）
  const changeBellNotify = useCallback((on: boolean) => {
    setBellNotify(on);
    bellNotifyRef.current = on;
    writeTerminalPrefs({ bell_notify: on });
  }, [writeTerminalPrefs]);
  // P2-c：OSC 52 写剪贴板策略（默认 ask）
  const changeOsc52Policy = useCallback((v: "allow" | "ask" | "deny") => {
    setOsc52Policy(v);
    osc52PolicyRef.current = v;
    writeTerminalPrefs({ osc52: v });
  }, [writeTerminalPrefs]);

  // —— 标签结构存档（十七轮；取代十五轮按主机记的会话清单）——
  // blob 的 tabs 域按结构记「上次的画面」：标签有序；每张标签是一到两个面板（分屏
  // 标签带方向/占比/组名/最大化/落焦）；每个面板 = 一条连接上的视图集合（主机、
  // 自定名、主视图接着的 tmux 会话、格子序、布局树、缩放、落焦）。两个恢复入口
  // （恢复上次现场 / 重连上次会话）共用同一个恢复事务照它重建。旧形状 sessions 域
  // 按主机记，表达不了同主机多标签与分屏——降级兼容期由 tabs 派生后一并落盘。
  // 单一写者：只有 persistWorkspace 写 tabs / sessions 两域。
  // 武装规则：本运行用户主动建连成功、对结构做过动作（分屏/改名/拖拽排序）、或
  // 一次恢复事务完整成功，才允许写——启动装载/demo 预置/自动本机不武装也不写
  //（否则下次启动瞬间就用预置清单覆盖上次运行的结构；关掉自动本机也不该清空它）。
  // 取消或部分失败的恢复不武装：盘上结构原样留给下次重试。运行期持续落盘 =
  // 强杀/崩溃也保得住；受控退出前再冲刷一次（confirmQuit），与退出快照出自同一拍。
  const [wsArchive, setWsArchive] = useState<WorkspaceTabs | null>(null);
  const wsArmedRef = useRef(false);
  // 恢复事务进行中 >0：建到一半的结构不落盘
  const wsSuspendRef = useRef(0);
  const wsSaveTimerRef = useRef<number | null>(null);
  wsArmRef.current = () => {
    if (restoringRef.current) return; // 恢复事务照计划重建的结构不算用户动作
    wsArmedRef.current = true;
  };
  // 采集运行态 → 存档输入（标签序）。在写链里执行，读的全是 ref（最新值），不经
  // 渲染闭包。单面板标签的自定名记在标签上；分屏标签的标签名是组名，成员自定名
  // 各记在面板上——与标签条的命名模型一一对应。
  const collectWorkspace = useCallback((): ArchiveInput => {
    const sessionPanel = (s: SessionInfo): ArchivePanelInput => {
      const names: string[] = [];
      for (const p of s.panes ?? []) if (!names.includes(p.tmux_session)) names.push(p.tmux_session);
      // attach 与格子重名不成立（核心防呆保证），这里兜底过滤——两路视图撞车不变式
      const attached = s.tmux_attached && !names.includes(s.tmux_attached) ? s.tmux_attached : null;
      // 落焦/最大化/布局在运行态按 viewId 记；存档换成 tmux 会话名（主视图用 MAIN_KEY
      // 哨兵）——重启后按名重新接入同一批视图，viewId 与名字对不上的一律不进存档。
      const mainVid = mainViewIdOf(s.id);
      const nameOfView = (viewId: string): string | null => {
        if (mainVid && viewId === mainVid) return MAIN_KEY;
        return paneByViewId(s.id, viewId)?.name ?? null;
      };
      let focus: string | null = null;
      const last = viewStateRef.current.focus.get(s.id);
      if (last && last !== mainVid) focus = nameOfView(last);
      const zoom = viewStateRef.current.zoom;
      return {
        hostId: s.host_id,
        persistent: s.persistent,
        title: tabStateRef.current.names[s.id] ?? null,
        shell: s.kind === "local" ? s.local_shell ?? null : null,
        // 视图身份（会话建立时定，恢复后回填）：存档与退出快照据此对齐面板
        viewId: mainVid,
        tmux: attached,
        panes: names.slice(0, PANE_MAX),
        layout: sanitizeLayoutTree(mapLayoutKeys(viewStateRef.current.layout.get(s.id) ?? null, nameOfView)),
        zoom: zoom?.sid === s.id ? nameOfView(zoom.viewId) : null,
        focus,
      };
    };
    const tabs: ArchiveTabInput[] = [];
    let active: number | null = null;
    const cur = sidRef.current;
    // 标签身份随实体表走（一并入/解散就迁好），采集时原样取出
    tabStateRef.current.entries.forEach((e, i) => {
      if (e.kind === "session") {
        tabs.push({ tabId: e.tabId, title: tabStateRef.current.names[e.session.id] ?? null, split: null, panels: [sessionPanel(e.session)], collapsed: e.collapsed });
        if (e.session.id === cur) active = i;
        return;
      }
      const g = e.group;
      const main = e.members.find((m) => m.id === g.main);
      const second = e.members.find((m) => m.id === g.second);
      if (main && second) {
        tabs.push({
          tabId: e.tabId,
          title: g.name,
          split: {
            dir: g.dir, frac: g.frac, maximized: g.maximized,
            focus: viewStateRef.current.groupFocus.get(g.id) === g.second ? "second" : "main",
          },
          panels: [sessionPanel(main), sessionPanel(second)],
          collapsed: e.collapsed,
        });
      } else if (main || second) {
        // 成员刚走、组尚未剪除的一瞬：按还在的那一格记
        tabs.push({ tabId: e.tabId, title: null, split: null, panels: [sessionPanel((main ?? second)!)], collapsed: e.collapsed });
      } else return;
      if (g.main === cur || g.second === cur) active = i;
    });
    return { tabs, active };
  }, []);
  // 写盘：get → 合并 → set（整取整存原子写），tabs 与由它派生的旧形状 sessions 一次
  // 写两域。返回写链上的 Promise（受控退出前冲刷要等它落地）。未武装/挂起 = 不写。
  // force=true 用于受控退出/自动更新重启前的冲刷：即使结构未变也要刷新 saved_at，
  // 确保与核心随后采集的退出快照在同一窗口（SAME_RUN_SLACK_MS）内，不致被判陈旧丢弃。
  const persistWorkspace = useCallback((force = false): Promise<void> => {
    if (!wsArmedRef.current || wsSuspendRef.current > 0) return Promise.resolve();
    const next = buildWorkspaceTabs(collectWorkspace(), Date.now());
    const legacy = legacySessionsOf(next.tabs);
    const write: Promise<void> = wsWriteChain.current
      .then(() => invoke("get_workspace"))
      .then((ws) => {
        // 恢复收尾与延迟布局保存可能采集到同一份结构，避免只更新 saved_at。
        const sessions = { last: legacy.last, panes: legacy.panes };
        if (!force && ws.tabs?.v === next.v && sameTabs(ws.tabs, next) &&
          JSON.stringify(ws.sessions) === JSON.stringify(sessions)) return;
        return invoke("set_workspace", { ws: { ...ws, tabs: next, sessions } });
      })
      .then(() => { setWsArchive((cur) => (!force && sameTabs(cur, next) ? cur : next)); })
      .catch(() => {});
    wsWriteChain.current = write;
    return write;
  }, [collectWorkspace]);
  const flushWorkspaceForExit = useCallback(async () => {
    if (wsSaveTimerRef.current !== null) {
      window.clearTimeout(wsSaveTimerRef.current);
      wsSaveTimerRef.current = null;
    }
    try {
      const streamViews = Object.keys(consoleModes).filter(id => consoleModes[id] === "stream")
        .concat([...restoreStreams.current]).map(id => mainViewIdOf(id)).filter(Boolean);
      await Promise.race([
        Promise.allSettled([
          persistWorkspace(true),
          invoke("set_setting", { key: "ui.v2.restore.streams", value: JSON.stringify(streamViews) }),
        ]),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    } catch { /* 存档失败不拦退出 */ }
  }, [consoleModes, persistWorkspace]);
  flushWorkspaceForExitRef.current = flushWorkspaceForExit;
  const scheduleWsSave = useCallback(() => {
    if (wsSaveTimerRef.current !== null) window.clearTimeout(wsSaveTimerRef.current);
    wsSaveTimerRef.current = window.setTimeout(() => { wsSaveTimerRef.current = null; void persistWorkspace(); }, 1500);
  }, [persistWorkspace]);
  wsSaveKickRef.current = scheduleWsSave; // 排版/缩放/落焦路径的 ref 间接层（wsSaveKickRef 声明在前）
  // 会话集合/分屏/自定名一变即写；布局树、缩放、落焦是 ref 态，经 wsSaveKickRef 防抖补写
  useEffect(() => { void persistWorkspace(); }, [sessions, splitGroups, tabNames, tabCollapseRev, persistWorkspace]);
  // 离线持久会话改名同步修补存档与待恢复快照里的标题，避免下次恢复把用户刚改的新名覆回旧名
  patchArchivedPersistentTitleRef.current = (row, title) => {
    const matchPersistent = (hostId: string, persistent?: [string, string] | null) =>
      hostId === row.host_id && persistent?.[0] === row.session_id && persistent?.[1] === row.session_epoch;
    const patchTabs = (arch: WorkspaceTabs | null): { next: WorkspaceTabs; changed: boolean } | null => {
      if (!arch) return null;
      let changed = false;
      const tabs = arch.tabs.map((tab) => {
        let tabChanged = false;
        const panels = tab.panels.map((p) => {
          if (!matchPersistent(p.host_id, p.persistent) || (p.title ?? null) === title) return p;
          tabChanged = true;
          return { ...p, title };
        });
        if (!tabChanged) return tab;
        changed = true;
        return !tab.split && panels.length === 1 ? { ...tab, title, panels } : { ...tab, panels };
      });
      return { next: changed ? { ...arch, tabs } : arch, changed };
    };
    setRestoreEntries((cur) => {
      let changed = false;
      const next = cur.map((e) => {
        if (!matchPersistent(e.host_id, e.persistent) || (e.tab_name ?? null) === title) return e;
        changed = true;
        return { ...e, tab_name: title };
      });
      return changed ? next : cur;
    });
    setWsArchive((cur) => {
      const patched = patchTabs(cur);
      return patched?.changed ? patched.next : cur;
    });
    wsWriteChain.current = wsWriteChain.current
      .then(() => invoke("get_workspace"))
      .then((ws) => {
        const patched = patchTabs(sanitizeWorkspaceTabs(ws?.tabs ?? null));
        if (!patched?.changed) return;
        return invoke("set_workspace", { ws: { ...ws, tabs: patched.next } });
      })
      .catch(() => {});
  };
  // WebView 重载（macOS 上内容进程被系统回收后 Tauri 自动 reload；Windows/Linux 的
  // F5/Ctrl+R 与渲染进程崩溃恢复同理）后的标签现场回填：Rust 侧会话仍在，前端的
  // 自定名/标签序/收纳/分屏组却在页面内存里随 reload 全丢了。按工作空间存档认领活
  // 会话（以 view_id 身份，规则见 workspace/rehydrate.ts）与句柄的 tab_name 回填，
  // 两格都认回的分屏整组重建；认不出的按事实展示（名字回落 host_name、顺序按创建
  // 序），不猜。
  const rehydrateLiveTabs = useCallback(async (live: SessionInfo[]) => {
    let arch: WorkspaceTabs | null = null;
    try {
      const ws = await invoke("get_workspace");
      arch = sanitizeWorkspaceTabs(ws?.tabs ?? null);
    } catch { /* 存档读不到：只用句柄事实（名字随列表下发、顺序按创建序） */ }
    const plan = planLiveRehydrate(arch, live);
    const st = tabStateRef.current;
    // 视图身份沿用句柄里的（建连时 set_view_id 同步过）：退出快照与存档按同一 id 对齐面板
    for (const s of live) {
      const vid = s.view_id?.trim();
      if (vid) st.viewIds[s.id] = vid;
    }
    // 分屏组是运行态概念（组 id 不存档），重新发号；组标签身份与两格成员沿用存档。
    // 直接写 ref 不走 commitSplitGroups：这里没有旧组可迁移，且回填不是用户结构动作。
    const groupRef = new Map<unknown, string>();
    const groups: SplitGroup[] = [];
    for (const t of plan.tabs) {
      if (t.kind !== "group") continue;
      const id = `sg-${++st.seq}`;
      groups.push({
        id,
        main: t.group.main,
        second: t.group.second,
        dir: t.group.dir,
        frac: t.group.frac,
        name: t.group.name,
        maximized: t.group.maximized,
      });
      if (t.group.focus) {
        viewStateRef.current.groupFocus.set(id, t.group.focus === "second" ? t.group.second : t.group.main);
      }
      groupRef.set(t, id);
    }
    st.groups = groups;
    // 实体表 = 标签身份与顺序的唯一真源：按计划序整表重建（回填只在首装执行一次，
    // 此时实体要么还没建、要么是刚才按后端序临时建的，直接换掉）
    const usedIds = new Set<string>();
    st.tabs = plan.tabs.map((t) => {
      const id = t.tabId && !usedIds.has(t.tabId) ? t.tabId : newTabId();
      usedIds.add(id);
      const ref = t.kind === "group" ? groupRef.get(t)! : t.sid;
      const kind = t.kind === "group" ? "group" as const : "session" as const;
      return t.collapsed ? { id, kind, ref, collapsed: true } : { id, kind, ref };
    });
    const names: Record<string, string> = {};
    for (const t of plan.tabs) {
      if (t.kind === "group") {
        for (const m of t.group.members) if (m.title) names[m.sid] = m.title;
      } else if (t.title) names[t.sid] = t.title;
    }
    mergeTabNames(names);
    // 会话表按计划序摆正（refreshLists 的 applyTabOrder 也按实体序，先摆省一拍）
    const pos = new Map<string, number>();
    plan.tabs.forEach((t, i) => {
      if (t.kind === "group") {
        pos.set(t.group.main, i);
        pos.set(t.group.second, i);
      } else {
        pos.set(t.sid, i);
      }
    });
    const ordered = [...live].sort((a, b) =>
      (pos.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (pos.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    setSplitGroups(groups);
    setSessions((prev) => carrySessionsSnapAt(prev, sameShape(prev, ordered)));
    setTabCollapseRev((n) => n + 1);
    // 认领到存档面板 = 存档就是本运行的现场：武装后照常跟随结构落盘。一条都没认到
    // 说明存档来自上一次运行（或根本没有）——不武装，免得把上一轮现场覆盖成只剩
    // 当前活会话的空壳；用户下一次结构动作再按常规武装。
    if (plan.matched > 0) wsArmedRef.current = true;
  }, []);
  // 启动读一次存档。不再依赖「当前没有会话」：自动本机占着首屏时清单同样要就位，
  // 命令面板的恢复入口才出得来。tabs 域优先；升级前的库、或新版本从没武装过时
  // 盘上只有 sessions 域——换算成标签结构，入口照常出现。
  const lastSessionHosts = useMemo(() => (wsArchive ? legacySessionsOf(wsArchive.tabs).last : []), [wsArchive]);
  const lastWorkspaceCombos = useMemo(() => (wsArchive ? legacySessionsOf(wsArchive.tabs).panes : []), [wsArchive]);
  // —— P3 会话现场恢复：欢迎页「恢复上次现场」数据源（退出快照，vault KV 加密）——
  const [restoreEntries, setRestoreEntries] = useState<RestoreEntry[]>([]);
  const remainingScenes = useMemo(() => pendingScenes(restoreEntries, hosts, sessions), [restoreEntries, hosts, sessions]);
  const [restorePrompt, setRestorePrompt] = useState<{ resolve: (choice: RestoreChoice) => void } | null>(null);
  // 恢复进行中的全屏阻断层（用户要求）：恢复是串行建连+重放，中途点击（关标签/
  // 切会话/再点恢复）既没意义也可能搅乱格子重开——罩住吃掉点击，附进度文案。
  // ref 只防重入不重渲染，这里要渲染遮罩所以另立 state；finally 一并清。
  const [restoring, setRestoring] = useState<{ done: number; total: number } | null>(null);
  useEffect(() => {
    let dead = false;
    void Promise.all([
      invoke("get_workspace").catch(() => null),
      invoke("read_restore", {}).catch(() => [] as RestoreEntry[]),
      Promise.resolve().then(() => inTauri
        ? invoke("get_setting", { key: SETTING_AUTO_LOCAL })
        : localStorage.getItem(SETTING_AUTO_LOCAL)).catch(() => null),
    ]).then(([ws, entries, mode]) => {
      if (dead) return;
      setWsArchive(sanitizeWorkspaceTabs(ws?.tabs ?? null) ?? legacyTabs(ws?.sessions ?? null));
      setRestoreEntries(entries);
      setStartupConfigured(mode != null);
      setStartupMode(startupModeOf(mode));
      setStartupReady(true);
    });
    return () => { dead = true; };
  }, []);
  const toggleHostbar = useCallback((open: boolean, focusSearch?: boolean) => {
    setHostbarOpen(open);
    // 键盘开栏即落焦点到搜索框（找茬四轮 D2）：此前只翻状态——有会话时 Tab 全被
    // xterm 吃掉（\t 直发 shell），纯键盘用户够不到主机列表（palette 能补「键盘连
    // 主机」、补不了「到达列表 UI」）。鼠标/rail 开栏不传本参不抢焦点（§6.3 焦点
    // 纪律）；焦点归还走 Esc/再按热键的既有链。
    if (open && focusSearch) {
      window.setTimeout(() => hostSearchRef.current?.focus(), 0);
    }
    // 活动栏轮：左栏视图互斥——展开主机栏即收起监控（双写各自持久键）
    if (open) {
      setMonitorOpen(false);
      try { localStorage.setItem("ui.monitorbar", "0"); } catch { /* 隐私模式忽略 */ }
    }
    try { localStorage.setItem("ui.hostbar", open ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
    persistHostbarPrefs(open, hostbarWidthRef.current);
  }, [persistHostbarPrefs]);
  // 移动端：会话一连上就收起主机栏——手机上主机栏是全屏覆盖层，不收起会把
  // 刚连上的终端整个挡住。桌面保持原行为（并排布局里主机栏不挡终端，便于随手切主机）。
  // 依赖只看 sid：用户带会话主动打开主机栏时不会被立刻弹回去。
  useEffect(() => {
    if (sid && document.documentElement.dataset.platform && hostbarOpenRef.current) {
      toggleHostbar(false);
    }
  }, [sid, toggleHostbar]);
  // Android 返回键：原生侧（MainActivity）调用 window.__tinysshBack()，返回 true 表示
  // 前端已消费（关弹层/面板），false 交给系统退出应用。SPA 没有可回退的历史，
  // 不接管时返回键会直接退 App。具体消费顺序见 closeTopOverlayRef 之后的赋值——
  // 与 Esc 共用同一条「栈顶」链，任何新弹层只要接进 Esc 链就自动获得返回键出口。
  const backHandlerRef = useRef<() => boolean>(() => false);
  useEffect(() => {
    const w = window as unknown as { __tinysshBack?: () => boolean };
    w.__tinysshBack = () => backHandlerRef.current();
    return () => { delete w.__tinysshBack; };
  }, []);
  // 监控大屏开关（大屏轮）：与主机栏互斥——开一个关另一个，关闭也落盘。
  const toggleMonitor = useCallback((open: boolean) => {
    setMonitorOpen(open);
    try { localStorage.setItem("ui.monitorbar", open ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
    if (open) {
      if (hostbarOpenRef.current) toggleHostbar(false);
    }
  }, [toggleHostbar]);
  const toggleMonitorPause = useCallback(() => {
    setMonitorPaused((p) => {
      const next = !p;
      setStoreMonitorPaused(next);
      try { localStorage.setItem("tinyssh.monitorPaused", next ? "1" : "0"); } catch { /* 隐私模式忽略 */ }
      return next;
    });
  }, []);
  // 采集开关 toggle（开关轮）：React 态落地后由 effect 推给 store（store 负责落
  // 盘与在存条目的差量收拾），这里只翻状态
  const toggleMonGeneral = useCallback(() => setMonGeneral((g) => !g), []);
  const toggleMonNpu = useCallback(() => setMonNpu((g) => !g), []);
  // 开关 → store：落盘 + 差量收拾（关掉的一路清历史/拆条目）。先推开关再同步
  // 目标（目标同步 effect 在 monitorCards 之后声明，同一次提交内按序执行）
  useEffect(() => {
    setMonEnabled({ general: monGeneral, npu: monNpu });
  }, [monGeneral, monNpu]);
  const gripDrag = useRef(false);
  const gripOffset = useRef(0);
  const gripWidth = (x: number) => Math.min(300, Math.max(200, Math.round(x - gripOffset.current)));
  const gripRaf = useRef(0);
  const gripDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    gripOffset.current = e.clientX - hostbarWidth;
    gripDrag.current = true;
  };
  const gripMove = (e: React.PointerEvent<HTMLDivElement>) => {
    // e.buttons 兜底 pointercancel/失焦后残留的拖拽态（rev-r12 LOW-4）；pointermove
    // 高频（>屏幕刷新率）——rAF 合帧 + 同值跳过，拖把手不再按事件频率整树重渲染
    if (!gripDrag.current || e.buttons === 0) return;
    if (gripRaf.current) return;
    const x = e.clientX;
    gripRaf.current = requestAnimationFrame(() => {
      gripRaf.current = 0;
      if (!gripDrag.current) return;
      const w = gripWidth(x);
      setHostbarWidth((cur) => (cur === w ? cur : w));
    });
  };
  const gripUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!gripDrag.current) return;
    gripDrag.current = false;
    if (gripRaf.current) { cancelAnimationFrame(gripRaf.current); gripRaf.current = 0; }
    e.currentTarget.releasePointerCapture(e.pointerId);
    // 落盘用事件坐标重算而非渲染帧闭包值（分离事件序列下前者才是最新）
    const w = gripWidth(e.clientX);
    setHostbarWidth(w);
    try { localStorage.setItem("ui.hostbar_w", String(w)); } catch { /* 隐私模式忽略 */ }
    persistHostbarPrefs(hostbarOpenRef.current, w);
  };
  const hostQueryN = hostQuery.trim().toLowerCase();
  // R20（§4.2 主机栏）：收藏置顶分组（有收藏→「收藏/其他主机」两组；无收藏→「全部主机」）、
  // 组内名称排序（byName 见 app-data）、标签 chip 筛选
  const metaById = new Map(hostMeta.map((m) => [m.host_id, m]));
  const isFav = (h: Host) => metaById.get(h.id)?.favorite === true;
  // 本地终端一等公民轮：本机从过滤链摘出——置顶「本机」节常驻，不受搜索/标签
  // 筛选影响（内置条目心智：永远在那，编辑/删除入口同轮移除）
  const localHost = hosts.find((h) => h.id === "local") ?? null;
  const poolHosts = hosts.filter((h) => h.id !== "local");
  // 是否有非本地会话在开——端口转发是 SSH 专属能力，纯本机（或空）时收起全部
  // 入口（rail/状态条/工具菜单/⌘K），点了才报错不如不摆（本机一等公民轮口径）。
  // ⌘K 恢复枢纽同用此条件：本地 PTY 标签不算「有会话」。
  const remoteOpen = sessions.some((s) => s.kind !== "local");
  const allTags = [...new Set(hosts.flatMap((h) => h.tags ?? []))].sort((a, b) => a.localeCompare(b, "zh"));
  // rev-r20 M1：活跃标签经编辑/删除在全部主机上消失后 chip 不再渲染，tagFilter 残留会
  // 让列表恒空且无清除入口——失效筛选自动失效
  const activeTag = tagFilter !== null && allTags.includes(tagFilter) ? tagFilter : null;
  const tagFiltered = activeTag ? poolHosts.filter((h) => (h.tags ?? []).includes(activeTag)) : poolHosts;
  const matchingHosts = (query: string) => {
    const matches = query ? tagFiltered.filter(h => hostMatches(h, query)) : [...tagFiltered];
    return matches.sort((a, b) => Number(isFav(b)) - Number(isFav(a)) || byName(a, b));
  };
  const filteredHosts = matchingHosts(hostQueryN);
  const favHosts = filteredHosts.filter(isFav);
  const otherHosts = filteredHosts.filter((h) => !isFav(h));
  // R21 凭据基础管理：被引用凭据集（设置面板「使用中/未绑定」标记的 UI 对账面——
  // 核心删除侧仍有引用检查兜底，两侧口径同源 identity_id）
  const referencedIdentityIds = new Set(
    hosts.flatMap((h) => (h.identity_id ? [h.identity_id] : [])),
  );
  // 窄窗完整视图断点（§4.2）：可用宽度 < 主机栏 + 560 + 面板宽 → 面板改中央完整视图。
  // 面板需求与实际面板宽一致（rev-r12 M1：此前按 320 算断点但面板钉死 384，
  // 终端实测可被压到 504 < 规范下限 560）；16px 回差双阈值防临界抖动。
  // 可拖宽后断点吃当前宽度——拖动越线会切完整视图，所以抓手同时把上限钳在
  // 「终端保底 560」，正常拖动只会停在边界，不触发整层切换。
  const panelNeed = taskPanelW;
  // 活动栏轮：availW 扣当前打开的左栏视图（主机栏或 Agent 视图，互斥不同时开）。
  // 大屏轮：监控改主区覆盖层（不挤占终端宽度），不再参与 availW 计算
  const availW = winW - (hostbarOpen ? hostbarWidth : 0);
  // 右侧活动栏 44px 常驻：终端可用宽 = availW - 面板 - 44，故拖宽上限随之收
  const tpMaxW = Math.max(320, Math.min(560, availW - 560 - 44));
  const tpGripDrag = useRef(false);
  const tpGripRaf = useRef(0);
  const tpGripDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    tpGripDrag.current = true;
  };
  const tpGripMove = (e: React.PointerEvent<HTMLDivElement>) => {
    // 与 hostbar/agentbar 抓手同款 rAF 合帧 + 同值跳过，拖动不按事件频率整树重渲染
    if (!tpGripDrag.current || e.buttons === 0) return;
    if (tpGripRaf.current) return;
    const x = e.clientX;
    tpGripRaf.current = requestAnimationFrame(() => {
      tpGripRaf.current = 0;
      // 面板贴右缘：右边界取实际盒子（它不随宽度变），宽度 = 右缘 - 指针 x
      const right = taskPanelRef.current?.getBoundingClientRect().right ?? window.innerWidth;
      const w = Math.min(tpMaxW, Math.max(320, Math.round(right - x)));
      setTaskPanelW((cur) => (cur === w ? cur : w));
    });
  };
  const tpGripUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!tpGripDrag.current) return;
    tpGripDrag.current = false;
    if (tpGripRaf.current) { cancelAnimationFrame(tpGripRaf.current); tpGripRaf.current = 0; }
    e.currentTarget.releasePointerCapture(e.pointerId);
    const right = taskPanelRef.current?.getBoundingClientRect().right ?? window.innerWidth;
    const w = Math.min(tpMaxW, Math.max(320, Math.round(right - e.clientX)));
    setTaskPanelW(w);
    try { localStorage.setItem("ui.taskpanel_w", String(w)); } catch { /* 隐私模式忽略 */ }
  };
  const [tpFull, setTpFull] = useState(false);
  useEffect(() => {
    if (rightPanel === null) { setTpFull(false); return; }
    // §186/§187（R12）：面板并排的底线是终端区保住最小可读宽度，不足才退
    // 中央完整视图（关闭面板即恢复原分屏，分屏不拆）。分屏同理（GitHub #60
    // 修正）：不再无条件整屏——并排后**每个分格**≥300px 就并排（600=2×300，
    // 44 是右侧活动栏），只有窄窗口两格 + 面板真放不下才整屏；±16 防抖与
    // 单窗格分支同节奏，避免 resize 临界抖动。
    const th = (splitPanes ? 644 : 560) + panelNeed;
    if (availW < th - 16) setTpFull(true);
    else if (availW > th + 16) setTpFull(false);
  }, [availW, panelNeed, rightPanel, splitPanes]);
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const tmuxMenuRef = useRef<HTMLDivElement | null>(null);
  const tabsMenuRef = useRef<HTMLDivElement | null>(null);
  // 移动端紧凑标签切换器（GitHub #45）：与桌面「标签列表」共用 tabsMenuOpen，
  // 但菜单宿主不同，外部点击判定要把两处都算进去。
  const mobileTabsRef = useRef<HTMLDivElement | null>(null);
  const focusHostMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!toolsOpen && !tabsMenuOpen && !tmuxMenu && !focusHostMenu) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (toolsOpen && !toolsRef.current?.contains(t)) setToolsOpen(false);
      if (tabsMenuOpen && !tabsMenuRef.current?.contains(t) && !mobileTabsRef.current?.contains(t)) setTabsMenuOpen(false);
      if (tmuxMenu && !tmuxMenuRef.current?.contains(t)) setTmuxMenu(false);
      if (focusHostMenu && !focusHostMenuRef.current?.contains(t)) setFocusHostMenu(false);
    };
    window.addEventListener("mousedown", onDown, true);
    return () => window.removeEventListener("mousedown", onDown, true);
  }, [toolsOpen, tabsMenuOpen, tmuxMenu, focusHostMenu]);
  useEffect(() => {
    // resize 连发期间防抖 120ms（与终端 fit 防抖同节奏）：availW/tpFull 判定、
    // 文件菜单定位都不需要逐帧精度，不必按事件频率整树重渲染
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => { if (t) clearTimeout(t); t = setTimeout(() => setWinW(window.innerWidth), 120); };
    window.addEventListener("resize", on);
    return () => { window.removeEventListener("resize", on); if (t) clearTimeout(t); };
  }, []);

  // Esc 关浮层（R13）：三个模态（确认/指纹/双因素）最优先——它们视觉上也最上层；
  // 其余非模态浮层按固定序（搜索→设置→菜单→表单），非严格开叠序（§7.3 未细化
  // 非模态次序，固定序与 R12 行为一致——rev-r13 低-3 如实登记）。指纹 Esc=取消
  // 连接、双因素 Esc=取消认证，与各自「取消」按钮同语义。ref 持有（闭包引用
  // 后文定义的处理器，无求值顺序问题）。
  // 聚焦某会话“上次落焦的子窗口”，返回实际聚焦的格子（主视图为 null）。
  // 单窗格优先恢复记忆格；zoom 态只认被放大的格（其余格子 display:none）；
  // 分屏、格已关、格已死、格不可见都回落主视图。focusSession 与关浮层共用，
  // 避免 restoreTermFocus 永远聚焦主终端把 viewStateRef.current.focus 覆盖成 main。
  const focusTermFor = useCallback((target: string): PaneTermEntry | null => {
    const entry = termsRef.current.get(target);
    if (!entry) return null;
    let restored: PaneTermEntry | null = null;
    if (!groupOf(target)) {
      const mainVid = mainViewIdOf(target);
      const zoom = viewStateRef.current.zoom;
      if (zoom?.sid === target && zoom.viewId === mainVid) {
        if (!isMobilePlatform() || hwkb) entry.term.focus();
        return null;
      }
      if (zoom?.sid === target) {
        const z = paneByViewId(target, zoom.viewId);
        restored = z && z.alive && z.cell.style.display !== "none" ? z : null;
      }
      if (!restored) {
        const remembered = viewStateRef.current.focus.get(target);
        if (remembered && remembered !== mainVid) {
          const pane = paneByViewId(target, remembered);
          if (pane && pane.alive && pane.cell.style.display !== "none") restored = pane;
        }
      }
    }
    // 移动端不程序化抢焦点：连上/切标签时软键盘会立刻顶起、遮住半屏输出；
    // 用户点终端时 xterm 自己聚焦。落焦记录（paneLastFocus）仍照常维护。
    // 外接键盘在线（hwkb）时没有软键盘弹出问题，恢复桌面行为——登录后直接可打字。
    if (!isMobilePlatform() || hwkb) {
      if (restored) restored.term.focus();
      else entry.term.focus();
    }
    return restored;
  }, [groupOf, hwkb]);
  focusTermForRef.current = focusTermFor;

  // 移动端辅助键条出口（Esc/Tab/Ctrl/方向键）：投给「该会话当前落焦的终端实例」。
  // term.input() 会走该实例自己的 onData（死会话拦截、tmux 前缀武装、广播扇出、
  // tmux 格子直写通道），与用户敲键盘同一条路，不另开旁路，也不在 App 层重算目标。
  const sendMobileKey = useCallback((data: string) => {
    const target = sidRef.current;
    if (!target) return;
    const remembered = focusViewOf(target);
    const pane = remembered && remembered !== mainViewIdOf(target) ? paneByViewId(target, remembered) : null;
    const entry = pane?.alive ? pane : termsRef.current.get(target);
    if (!entry) return;
    // 方向键与 Home/End 编码跟随 DECCKM（application cursor keys）：vim/tmux
    // copy-mode 等全屏应用开着该模式时要发 SS3（ESC O A / ESC O H），CSI
    // （ESC [ A / ESC [ H）会被当普通序列吞掉。助力球键排新增的 Home/End 同规。
    let out = data;
    if (data.length === 3 && data.startsWith("\x1b[") && "ABCDHF".includes(data[2]) &&
        entry.term.modes.applicationCursorKeysMode) {
      out = "\x1bO" + data[2];
    }
    entry.term.input(out);
  }, []);

  // 助力球动作目标（GitHub #40）：与辅助键条同一口径——该会话当前落焦的终端实例
  // （tmux 格子优先，回退主视图）。
  const assistTerm = useCallback(() => {
    const target = sidRef.current;
    if (!target) return null;
    const remembered = focusViewOf(target);
    const pane = remembered && remembered !== mainViewIdOf(target) ? paneByViewId(target, remembered) : undefined;
    const entry = pane?.alive ? pane : termsRef.current.get(target);
    return entry?.term ?? null;
  }, []);

  // 助力球滚动（KI-102）：分两种屏走两条真实通道，都不另开旁路——
  //  · 正常屏：xterm 本地 scrollback（scrollPages/scrollToBottom），不进 PTY；
  //  · 备用屏（tmux/vim 全屏）：本地没有历史，旧版翻页是 no-op（用户在 tmux 里
  //    点「上翻」毫无反应）。改为**合成触摸板滚轮事件**派发到终端根元素——命中的
  //    是 xterm 处理真实触摸板滚轮的同一个监听器，行为与用户手势完全一致：tmux
  //    `mouse on` 时 xterm 把滚轮编码成 SGR 报文（ESC[<64/65;…M）发给 tmux，由
  //    tmux 滚它自己的历史；没开鼠标上报的全屏应用，真实触摸板滚轮本就无处可滚
  //    （alternateScroll 默认关），合成事件同样静默——不谎发按键、不另造滚动。
  //    一屏像素=rows×cellH，按帧分散成小 delta 流（实测同步派发会被 xterm 合帧、
  //    报文偏少），报文量等同触摸板「一屏轻拂」。回到底部=向下强拂三屏（尽力回到
  //    实时边缘，与用力下拂触摸板同义）。
  const assistScroll = useCallback((action: "up" | "down" | "bottom") => {
    const term = assistTerm();
    if (!term) return;
    if (term.buffer.active.type === "normal") {
      if (action === "up") term.scrollPages(-1);
      else if (action === "down") term.scrollPages(1);
      else term.scrollToBottom();
      return;
    }
    const el = term.element;
    if (!el) return;
    const screen = el.querySelector(".xterm-screen");
    const cellH = screen && term.rows > 0 ? screen.getBoundingClientRect().height / term.rows : 20;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dir = action === "up" ? -1 : 1;
    const frames = Math.max(1, Math.round(term.rows * (action === "bottom" ? 3 : 1)));
    let i = 0;
    const step = () => {
      // 会话中途关闭/卸载即停，别往死终端派发
      if (i >= frames || !el.isConnected) return;
      el.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true, cancelable: true, deltaMode: 0, deltaY: dir * cellH,
        clientX: cx, clientY: cy,
      }));
      i += 1;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, [assistTerm]);

  // 助力球「粘贴剪贴板」：与 ⌘V / 右键粘贴同一收口 pasteTextInto（危险扫描/
  // 多行确认审批链不旁路）。目标解析与 assistTerm 同口径（tmux 格子优先），
  // 且必须把 paneKey 一并传下去——确认框投递按 paneKey 找格子终端，漏传会把
  // 确认后的字节错投主终端（审核轮 review-pointer 高危：格子级粘贴路径全都
  // 带 paneKey，3251/3369/3762/5777）。权限被拒/无 API toast 一眼可见。
  const assistPaste = useCallback(() => {
    const target = sidRef.current;
    if (!target) return;
    const remembered = focusViewOf(target);
    const pane = remembered && remembered !== mainViewIdOf(target) ? paneByViewId(target, remembered) : undefined;
    const entry = pane?.alive ? pane : termsRef.current.get(target);
    if (!entry) return;
    // 粘贴确认链按格子键（`${sid}:${paneId}`）找回格子终端——焦点记的是 viewId，这里换回来
    const paneKey = pane?.alive ? `${pane.sid}:${pane.paneId}` : undefined;
    const read = inTauri ? clipboard.readText() : navigator.clipboard?.readText();
    if (!read) {
      pushToast("err", t("读取剪贴板失败（权限拒绝或窗口无焦点）"));
      return;
    }
    Promise.resolve(read)
      .then((text) => {
        if (!text) { pushToast("info", t("剪贴板为空")); return; }
        pasteTextIntoRef.current(entry.term, target, text, paneKey);
      })
      .catch(() => pushToast("err", t("读取剪贴板失败（权限拒绝或窗口无焦点）")));
  }, [inTauri, pushToast]);

  // ── 触屏终端交互（KI-052）：长按选词 / 拖动扩选 / 点链接浮条 ──
  // 命中解析与右键菜单同一口径：先看 tmux 格子（data-sid/paneId），再按各会话容器
  // 矩形命中（分屏各自独立），最后回退焦点窗格。坐标映射见 terminal/touch-select.ts。
  const resolveTermTouchTarget = useCallback((clientX: number, clientY: number, targetEl: EventTarget | null) => {
    const cellEl = (targetEl as HTMLElement | null)?.closest?.(".tmux-cell") as HTMLElement | null;
    if (cellEl) {
      const pk = `${cellEl.dataset.sid}:${cellEl.dataset.paneId}`;
      const pe = paneTermsRef.current.get(pk);
      const screen = cellEl.querySelector<HTMLElement>(".xterm-screen");
      if (pe && screen) return { term: pe.term, screen, sid: pe.sid, paneKey: pk };
    }
    for (const [s, en] of termsRef.current) {
      const r = en.el.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        const screen = en.el.querySelector<HTMLElement>(".xterm-screen");
        return screen ? { term: en.term, screen, sid: s } : null;
      }
    }
    const focused = [...termsRef.current.entries()].find(([, en]) =>
      en.el.classList.contains("active") || en.el.classList.contains("pane-focused"));
    const s = focused?.[0] ?? sidRef.current;
    const en = s ? termsRef.current.get(s) : undefined;
    const screen = en?.el.querySelector<HTMLElement>(".xterm-screen");
    return en && screen ? { term: en.term, screen, sid: s! } : null;
  }, []);

  const cancelTermTouchPress = () => {
    const p = touchPressRef.current;
    if (!p) return;
    if (p.timer) window.clearTimeout(p.timer);
    touchPressRef.current = null;
  };

  // 选区浮动条弹出的那一刻手指往往还按着（或刚抬起）：随后的合成 click 会打到
  // 刚出现的遮罩上把浮条立刻关掉——与右键菜单同一口实锤，吞一次 click。
  const showTermSelectionBar = (p: NonNullable<typeof touchPressRef.current>) => {
    const span = wordAt(p.term, p.anchor.row, p.anchor.col);
    if (span) {
      p.term.select(span.col, span.row, span.len);
      // 拖动扩选从词首起算（iOS 同直觉）；按在空白处退化为整行时同理
      p.anchor = { col: span.col, row: span.row };
    }
    swallowClickOnce();
    setTouchBar({ kind: "sel", sid: p.sid, paneKey: p.paneKey, x: p.x, y: p.y });
  };

  const onTermPointerDown = (ev: ReactPointerEvent<HTMLDivElement>) => {
    if (ev.pointerType !== "touch" || !isMobilePlatform()) return;
    if ((ev.target as HTMLElement).closest?.("button, input, textarea")) return;
    const hit = resolveTermTouchTarget(ev.clientX, ev.clientY, ev.target);
    if (!hit) return;
    // 这次点按随后补发的 mousemove 要被 xterm 当成一次新的移入（KI-133）
    forgetLinkHoverCell(hit.term);
    const cell = cellAtPoint(hit.term, hit.screen, ev.clientX, ev.clientY);
    if (!cell) return;
    cancelTermTouchPress();
    const p = {
      pointerId: ev.pointerId, timer: 0, fired: false, down: true,
      // 按下时聚焦着的终端输入框（哪个窗格不论）：浏览器原生长按处理会把焦点拿走，
      // 吞掉 contextmenu 后由守卫还回去
      activeEl: document.activeElement instanceof HTMLElement
        && document.activeElement.classList.contains("xterm-helper-textarea") ? document.activeElement : null,
      anchor: cell, x: ev.clientX, y: ev.clientY,
      sid: hit.sid, paneKey: hit.paneKey, term: hit.term, screen: hit.screen,
    };
    touchPressRef.current = p;
    p.timer = window.setTimeout(() => {
      p.timer = 0;
      p.fired = true;
      if (touchPressRef.current === p) showTermSelectionBar(p);
    }, 480);
  };

  const onTermPointerMove = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const p = touchPressRef.current;
    if (!p || ev.pointerType !== "touch" || ev.pointerId !== p.pointerId) return;
    if (!p.fired) {
      const dx = ev.clientX - p.x;
      const dy = ev.clientY - p.y;
      // 超过 10px 视为滚动/拖拽手势，不抢成选区
      if (dx * dx + dy * dy > 100) cancelTermTouchPress();
      return;
    }
    const cell = cellAtPoint(p.term, p.screen, ev.clientX, ev.clientY);
    if (cell) applyRangeSelection(p.term, p.anchor, cell);
  };

  const onTermPointerUp = (ev: ReactPointerEvent<HTMLDivElement>) => {
    const p = touchPressRef.current;
    if (!p || ev.pointerId !== p.pointerId) return;
    if (p.timer) window.clearTimeout(p.timer);
    // 手指已抬起：此后到达的 contextmenu 不再是这次长按的补发，放行
    p.down = false;
    // 已触发的选区保留（浮条仍在）；未触发就只是普通点按/滚动，状态清掉
    if (!p.fired) touchPressRef.current = null;
  };

  // 选中后拖动扩选：浏览器默认把单指移动当滚动，会把拖动变成滚屏。仅当长按已
  // 触发时在捕获/原生层拦掉 touchmove 的默认行为（React 的 pointermove 无法
  // 取消浏览器滚动）。滚动/点按未触发时完全放行。
  useEffect(() => {
    const el = termRef.current;
    if (!el) return;
    const onTouchMove = (ev: TouchEvent) => {
      if (touchPressRef.current?.fired) ev.preventDefault();
    };
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => el.removeEventListener("touchmove", onTouchMove);
  }, []);

  // 触屏长按期间吞掉系统补发的 contextmenu（KI-134）：安卓长按到点后浏览器会补发
  // contextmenu，落点看谁先到——xterm 自己的监听借机把隐藏输入框挪到指下并聚焦（软
  // 键盘弹出、视口变矮、resize，xterm 在 resize 时清掉刚选好的词，浮条还在、「复制」
  // 拿到空串）；长按定时器与系统补发只差约 20ms，主线程一忙顺序反过来，右键菜单盖在
  // 选区浮条上；补发更晚时指下已是浮条的全屏遮罩，遮罩自己的 contextmenu 把刚弹出的
  // 浮条当场关掉。故挂在 window 捕获阶段（遮罩不在 #term 里），落点不论，只要终端上
  // 有手指按着就吞；抬起后放行（遮罩上的右键照旧关浮条）。鼠标右键没有触摸的
  // pointerdown，不受影响。
  // 吞掉之后还要还焦点：浏览器原生长按处理在派发 contextmenu 之前就把焦点从终端隐藏
  // 输入框上拿走了（焦点随它试图落的原生选区走），此前全靠 xterm 自己的监听顺手聚焦
  // 回来；事件被吞后没人还，软键盘收起→视口变矮→resize，刚选的词又被清掉。
  useEffect(() => {
    const onTouchContextMenu = (ev: MouseEvent) => {
      const p = touchPressRef.current;
      if (!p || !p.down) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (p.activeEl?.isConnected) p.activeEl.focus({ preventScroll: true });
    };
    window.addEventListener("contextmenu", onTouchContextMenu, true);
    return () => window.removeEventListener("contextmenu", onTouchContextMenu, true);
  }, []);

  // 切标签/会话即收起浮条：选区属于原终端实例，跨会话留一条浮条会作用于错对象
  useEffect(() => { setTouchBar(null); }, [sid]);
  // 浮条收起后长按态一并复位：fired 还留着的话，后续单指滚动会被 touchmove 的
  // preventDefault 一直挡掉（终端滑不动，且没有任何可见提示）。
  useEffect(() => { if (!touchBar) { touchPressRef.current = null; setTouchMore(false); } }, [touchBar]);

  const touchBarTerm = (b: TouchBarState | null): { term: Terminal; sid: string; paneKey?: string } | null => {
    if (!b || b.kind !== "sel") return null;
    if (b.paneKey) {
      const pe = paneTermsRef.current.get(b.paneKey);
      return pe ? { term: pe.term, sid: pe.sid, paneKey: b.paneKey } : null;
    }
    const en = termsRef.current.get(b.sid);
    return en ? { term: en.term, sid: b.sid } : null;
  };

  const closeTouchBar = (clearSelection = true) => {
    if (clearSelection) {
      const target = touchBarTerm(touchBar);
      if (target) {
        try { target.term.clearSelection(); } catch { /* 实例已销毁：无需清理 */ }
      }
    }
    setTouchBar(null);
  };

  const touchBarItems = (): TouchBarItem[] => {
    if (!touchBar) return [];
    if (touchBar.kind === "link") {
      return [
        { label: t("打开链接"), testid: "touch-link-open", onClick: () => {
          const url = touchBar.url;
          setTouchBar(null);
          openExternal(url);
        } },
        { label: t("复制链接"), testid: "touch-link-copy", onClick: () => {
          const url = touchBar.url;
          setTouchBar(null);
          Promise.resolve(inTauri ? clipboard.writeText(url) : navigator.clipboard?.writeText(url))
            .then(() => pushToast("ok", t("已复制链接")))
            .catch(() => pushToast("err", t("复制失败（权限拒绝或窗口无焦点）")));
        } },
        { label: t("取消"), testid: "touch-link-cancel", onClick: () => setTouchBar(null) },
      ];
    }
    const target = touchBarTerm(touchBar);
    const bar = touchBar; // 已排除 link 分支：这里是选区态，paneKey 随浮条带走
    // 第二页「更多」：终端维护四件套（桌面只在右键菜单里，触屏没有右键）。
    // 第二页「更多」：终端维护四件套（桌面只在右键菜单里，触屏没有右键）。
    // 重绘走全局入口：整组清绘制模型 + refresh，不碰共享图集（上游 #6014 /
    // GitHub #39/#47/#52——clearTextureAtlas 会波及共享图集的兄弟终端。
    if (touchMore) {
      const items: TouchBarItem[] = [
        { label: t("清屏"), testid: "touch-clear", onClick: () => {
          setTouchBar(null);
          try { target?.term.clear(); } catch { /* 实例已销毁：无屏可清 */ }
        } },
        { label: t("重置鼠标上报"), testid: "touch-mouse-reset", onClick: () => {
          setTouchBar(null);
          if (target) resetMouseReporting(target.term);
        } },
        { label: t("重绘画面"), testid: "touch-redraw", onClick: () => {
          setTouchBar(null);
          repaintAllRef.current();
        } },
      ];
      if (paneLayoutCustom(bar.sid)) {
        items.push({ label: t("重置面板布局"), testid: "touch-pane-reset", onClick: () => {
          setTouchBar(null);
          resetPaneLayout(bar.sid);
        } });
      }
      items.push(
        { label: t("返回"), testid: "touch-back", onClick: () => setTouchMore(false) },
        { label: t("取消"), testid: "touch-cancel", onClick: () => closeTouchBar() },
      );
      return items;
    }
    const copy = () => {
      const text = target?.term.getSelection() ?? "";
      if (!text) { closeTouchBar(); return; }
      // 复制后保留选区（与桌面高亮一致），只收浮条
      setTouchBar(null);
      Promise.resolve(inTauri ? clipboard.writeText(text) : navigator.clipboard?.writeText(text))
        .then(() => pushToast("ok", t("已复制 {0} 个字符", String(text.length))))
        .catch(() => pushToast("err", t("复制失败（权限拒绝或窗口无焦点）")));
    };
    const paste = () => {
      if (!target) { setTouchBar(null); return; }
      setTouchBar(null);
      // 与 ⌘V/右键粘贴同一条链：危险形态扫描、多行确认、断线拦截都在 pasteTextInto
      Promise.resolve(inTauri ? clipboard.readText() : (navigator.clipboard?.readText() ?? Promise.reject(new Error("clipboard unavailable"))))
        .then((text) => { if (text) pasteTextIntoRef.current(target.term, target.sid, text, bar.paneKey); })
        .catch(() => pushToast("err", t("粘贴失败（剪贴板不可读）")));
    };
    return [
      { label: t("复制"), testid: "touch-copy", onClick: copy },
      { label: t("粘贴"), testid: "touch-paste", onClick: paste },
      { label: t("全选"), testid: "touch-select-all", onClick: () => {
        // 全选后浮条留在原位：整屏选区如果没有「复制」入口就是死路一条
        // （再长按会把选区重置成单个词）。与「复制」保留选区同一取向。
        target?.term.selectAll();
      } },
      { label: t("更多"), testid: "touch-more", onClick: () => setTouchMore(true) },
      { label: t("取消"), testid: "touch-cancel", onClick: () => closeTouchBar() },
    ];
  };

  // §7.4：关闭工具后恢复到其触发前的有效焦点——工具均从终端场景触发，恢复即
  // 聚焦活动终端/该标签上次落焦的格子（focusin 链会自动恢复 native Ctrl 上报）。
  const restoreTermFocus = () => {
    const sid = sidRef.current;
    if (!sid) return;
    focusTermFor(sid);
  };
  const escKeepFocusRef = useRef(false);
  const closeTopOverlayRef = useRef<() => boolean>(() => false);
  closeTopOverlayRef.current = (): boolean => {
    if (preview) { setPreview(null); return true; }
    if (desk) { setDesk(undefined); return true; }
    if (projects.open) { projects.close(); return true; }
    if (draftPad.open) { draftPad.close(); return true; }
    // 文件动作菜单 z-index 高于一切遮罩（z200），先关它、且只关它（保留文件面板）。
    // 它此前不在这条链里：移动端返回会先关掉整个文件面板，菜单孤零零留在终端上。
    if (sftpMenu) { setSftpMenu(null); return true; }
    if (quitSummary) { if (!quitBusyRef.current) void cancelQuit(); return true; }
    const ap = authPromptQueue[0];
    if (ap) { void answerAuthPrompt(ap.id, ""); return true; }
    const hk = hostKeyQueue[0];
    if (hk) { void decideHostKey(hk, false); return true; }
    // 在途确认（关闭中/删除中）不得用 Esc 假装取消：操作仍在核心继续，遮罩消失
    // 只会让人以为已取消——与「取消」钮一致保持禁用。
    if (confirm) { if (!confirmBusyRef.current) setConfirm(null); return true; }
    if (pasteConfirm) { setPasteConfirm(null); return true; }
    // P2-c：OSC 52 询问卡同属模态链——Esc 即拒绝（关卡不写剪贴板）
    if (osc52Ask) { shiftOsc52Ask(); return true; }
    // 拖拽上传确认卡同样是模态（全屏遮罩+焦点陷阱）——Esc 链此前漏出（审计 F5）
    if (pendingDrop) { setPendingDrop(null); return true; }
    // 命令面板是带遮罩模态、可叠开在非模态浮层之上——Esc 先关视觉顶层（R3-B-8）
    if (persistentModal) { if (!persistentModal.busy) setPersistentModal(null); return true; }
    if (paletteOpen) { setPaletteOpen(false); return true; }
    // 触屏选区/链接浮条（z66）压在设置遮罩（z56/57）之上：先关浮条并清选区；
    // 「更多」页里返回只回第一页（与页内「返回」同义），不一步收掉整个浮条
    if (touchBar) { if (touchMore) setTouchMore(false); else closeTouchBar(); return true; }
    // 助力球菜单遮罩（z65）压在设置之上：先收菜单。它此前不在这条链里——Android
    // 返回键会一路落到链尾，带着活动会话直接退 App；桌面 Esc 由菜单自己的捕获
    // 监听吃掉，到不了这里。
    if (assistOpen) { setAssistOpen(false); return true; }
    // 设置遮罩层级高于搜索/大屏：可视顶层优先，不能让 Esc 先关被压在下面的搜索
    if (showSettings) { closeSettings(); return true; }
    // 大屏覆盖层/广播输入/传输抽屉：非模态但同属浮层链——纯键盘用户要有 Esc 出口
    if (tmuxWallSid) { setTmuxWallSid(null); return true; }
    if (monitorOpen) { toggleMonitor(false); return true; }
    if (broadcastOpen) { setBroadcastOpen(false); return true; }
    if (queueOpen) { setQueueOpen(false); return true; }
    if (detail || detailErr) { closeDetail(); return true; }
    if (tabMenu) { setTabMenu(null); return true; }
    if (sessionMenu) { setSessionMenu(null); return true; }
    if (hostMenu) { setHostMenu(null); return true; }
    if (termMenu) { setTermMenu(null); return true; }
    if (recentMenu) { setRecentMenu(null); return true; }
    if (splitMenu) { setSplitMenu(false); return true; }
    // tmux 新建会话的内嵌表单：先取消表单、保留 tmux 菜单（已输入的会话名不能
    // 跟着整层一起丢；输入框聚焦时第一次返回还会被 IME 吃掉）
    if (tmuxCreateOpen) { setTmuxCreateOpen(false); setTmuxCreateName(""); setTmuxCreateErr(null); return true; }
    if (tmuxMenu) { setTmuxMenu(false); return true; }
    if (searchOpen) { closeSearch(); return true; }
    if (toolsOpen) { setToolsOpen(false); return true; }
    if (tabsMenuOpen) { setTabsMenuOpen(false); return true; }
    if (focusHostMenu) { setFocusHostMenu(false); return true; }
    if (showAddHost || editingHost) { closeAddHost(); return true; }
    if (showQuickConnect) { closeQuickConnect(); return true; } // UX2 走查：快速连接对话框的键盘出口（FE7 同族漏网）
    if (showImport) { setShowImport(false); return true; }
    return false;
  };
  // 移动端返回键（Android 系统返回）：复用上面的「栈顶」链——远程触发的询问卡
  // （主机指纹确认、OSC 52 剪贴板、粘贴审批、认证提示）都在这条链里，先前只抄了
  // 弹层子集，指纹卡/textbox 卡打开时按返回会直接退 App。之后补移动端特有：
  // 键位录入选键态（Esc 由录键器自己吞，系统返回到不了键盘）、内联改名的取消
  // （桌面由输入框本地处理）、整屏任务面板（rightPanel，窄屏是全屏覆盖层，Esc
  // 链里没有它）。主机列表是移动端首页：无会话时返回直接退 App；带会话时收起
  // 回终端。
  backHandlerRef.current = () => {
    if (keyCaptureRef.current) { setKeyCapture(null); return true; }
    // 改名输入框是内联编辑态：桌面 Esc 由输入框本地吞掉（不进浮层链，也不触发
    // 终端回焦——回焦引起的 blur 会把本应丢弃的编辑提交）；返回键没有输入框
    // 本地监听，只能在这里取消。取消 = 丢弃，不提交。
    if (renaming) { setRenaming(null); return true; }
    if (groupRenamingGidRef.current) { cancelGroupRename(); return true; }
    if (closeTopOverlayRef.current()) return true;
    if (rightPanel) { setRightPanel(null); return true; }
    if (sid && hostbarOpenRef.current) { toggleHostbar(false); return true; }
    return false;
  };

  dispatchRef.current = (a: AppAction): boolean => {
    switch (a.id) {
      case "esc": {
        // 守卫型关闭（凭据草稿/一次性 Token）首次 Esc 只提示不关：此时不能把焦点
        // 还给终端，否则「对话框还在、输入框却失焦」，后续键入直接进远端 shell。
        escKeepFocusRef.current = false;
        const handled = closeTopOverlayRef.current();
        const keep = escKeepFocusRef.current;
        escKeepFocusRef.current = false;
        if (handled && !keep) restoreTermFocus();
        return handled;
      }
      case "search":
        if (!sidRef.current) return false; // 无活动会话不劫持（保持既有语义）
        openSearch();
        return true;
      case "zoom-in": zoomIn(); return true;
      case "zoom-out": zoomOut(); return true;
      case "zoom-reset": zoomReset(); return true;
      case "hostbar":
        // 键盘路径（Ctrl+Shift+B）：开栏即落焦点搜索框（D2）
        toggleHostbar(!hostbarOpenRef.current, !hostbarOpenRef.current);
        return true;
      case "palette":
        // ⌘K 命令面板（十九轮）：模态层不叠开（同 settings 门）；resolveAction
        // 已按模态门吞键，此处门是菜单加速器等不经解析器的入口的对齐
        if (modalRef.current) return false;
        setPaletteOpen(true);
        return true;
      case "settings":
        // 菜单加速器不经 resolveAction 的模态门（NSMenu 在 WebView 之前消费），
        // 这里补同一条 §7.3 规则：对话框打开时不叠开面板。监控大屏/tmux 墙是
        // 视图型覆盖层，设置面板本就在它们之上（rail 设置钮可点开），不算阻挡。
        if (dialogModalRef.current) return false;
        setShowSettings(true);
        return true;
      case "tab-switch": {
        // 一组一标签：⌘1-9 按可见标签（组=一格）跳转，组标签落到上次焦点成员。
        // 收纳后的短胶囊排在右侧：序号按显示序，与提示里的「⌘N」一致
        const e = barEntries[a.index];
        if (!e) return false;
        void attachSession(entryTarget(e)).catch((er) => pushToast("err", errMsg(er)));
        return true;
      }
      case "tab-cycle": {
        const entries = barEntries;
        if (!entries.length) return false;
        const cur = sidRef.current;
        let i0 = entries.findIndex((e) => (e.kind === "group"
          ? e.group.main === cur || e.group.second === cur
          : e.session.id === cur));
        if (i0 < 0) i0 = 0;
        const e = entries[(i0 + a.dir + entries.length) % entries.length];
        void attachSession(entryTarget(e)).catch((er) => pushToast("err", errMsg(er)));
        return true;
      }
      case "tab-close": {
        const cur = sidRef.current;
        if (!cur) return false;
        const curSession = sessionsRef.current.find((x) => x.id === cur);
        if (curSession) requestCloseSession(curSession);
        else void disconnectSid(cur);
        return true;
      }
      case "tab-new": {
        if (workspaceHost) {
          if (!connectingIds.has(workspaceHost.id)) void createSession(workspaceHost);
          return true;
        }
        // 直键 Ctrl+T（UX 六轮）：镜像工具栏「新建连接」按钮。表单已改居中对话框
        // （用户反馈二轮）——主机栏不必展开、专注模式也不必退出（mask 可盖全屏）
        setShowAddHost(true);
        setShowImport(false);
        setShowQuickConnect(false);
        return true;
      }
      case "term-local": {
        // Ctrl+Shift+T（本地终端一等公民轮）：直连「本机」开本地 shell——
        // 与 ⌘K「打开本地终端」/置顶本机卡同路径（shell 默认选择在 createSession 单点）
        const lh = hosts.find((h) => h.id === "local");
        if (lh) void createSession(lh);
        return !!lh;
      }
      case "split-toggle": {
        // 直键 Ctrl+D（UX 六轮）：与工具栏分屏按钮同路径——已分屏先退（两会话都
        // 保留）；未分屏弹「会话选择」菜单（方向左右/上下在菜单内选择）
        if (splitPanes) void exitSplit();
        else setSplitMenu(true);
        return true;
      }
      case "focus-toggle":
        // F11 专注模式（固定键）：与标签条按钮/命令面板同走 applyFocus 单入口
        applyFocus(!focusMode);
        return true;
      default: return false;
    }
  };

  // 唯一的 ⌘ 组合捕获层（R13）：keymap 解析 + dispatchRef 执行。模态期解析器
  // 直接返回 null（除 Esc 交浮层链）——模态层不串输入。
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      // 键位录入期整体让路（键位配置轮）：Esc 在这里会被当「关最上层浮层」把设置
      // 对话框关掉（closeTopOverlay 链含 showSettings）——录入期的 Esc 只该取消录入，
      // 由录入监听（注册序在其后）独家消费
      if (keyCaptureRef.current) return;
      // §7.4：表单编辑焦点判定（终端 textarea 不算——终端里 ⌘ 组合照常响应）
      const ae = document.activeElement;
      if (ae?.closest(".draft-pad") && (ev.isComposing || ev.keyCode === 229)) return;
      if (ev.key === "Escape" && (ae?.closest(".session-picker") || ae?.closest(".sc-composer")?.querySelector(".sc-completion"))) return;
      const inForm = !!(ae instanceof HTMLElement &&
        (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT" || ae.isContentEditable) &&
        !ae.classList.contains("xterm-helper-textarea"));
      const a = resolveAction(ev, {
        modal: modalRef.current,
        native: inTauri,
        inForm,
        hasSessions: sessionsRef.current.length > 0,
        hasActiveTab: !!sidRef.current,
        keymap: keymapRef.current,
      });
      if (!a && !inForm && !ev.isComposing && !ev.repeat && !ev.altKey && ev.shiftKey && (ev.ctrlKey || ev.metaKey) &&
          ev.code === "Period" && !modalRef.current && !isMobilePlatform() && nextAgent.current()) {
        ev.preventDefault(); ev.stopPropagation(); return;
      }
      if (!a) return;
      // 大屏键入焦点（.tw-input，监控墙隐藏输入框）：键入不触发应用动作——
      // Ctrl+W 在 shell 里是 werase 不是关标签、Ctrl+F 是向历史搜索不是开查找
      // （与终端 textarea 的 W4 豁免同口径，监控墙轮）。仅 Esc 例外放行：
      // 浮层链优先（有浮层关浮层，无浮层 dispatch false 原样透传给键入通道）。
      // tmux 新建会话作曲行（.tmux-create-input）是整段全拦（含 Esc）：Esc 在
      // 这里是「取消作曲」，走 keymap 浮层链会连菜单一起关掉
      if (document.activeElement?.classList.contains("tmux-create-input")) return;
      // #29 文件重命名输入（.sftp-rename-input）与新建文件夹输入（.sftp-mkdir-input）
      // 同款整段全拦（含 Esc）：Esc 在这里是「取消这一行输入」，走 keymap 浮层链会连
      // 整个动作菜单一起关掉（或被别的浮层先消费掉）
      if (document.activeElement?.classList.contains("sftp-rename-input")
        || document.activeElement?.classList.contains("sftp-mkdir-input")) return;
      if (a.id !== "esc" && document.activeElement?.classList.contains("tw-input")) return;
      // 墙键入态（.tw-input 聚焦）的 Esc 归会话：窗口捕获先于墙自己的 document
      // 监听，若在这里走浮层链会把墙关掉（Esc 送 vim 的语义当场丢失）。
      // 非键入态照旧交浮层链，由墙的 document 监听逐级退出。
      if (a.id === "esc" && document.activeElement?.classList.contains("tw-input")) return;
      if (dispatchRef.current(a)) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, []);

  // 分屏窗格按钮的状态（图标/文案）随组与最大化槽位同步；locale 切换也经同一处刷新
  const syncSplitPaneButtons = useCallback((e: {
    splitMaxBtn: HTMLButtonElement; splitSwapBtn: HTMLButtonElement; splitExitBtn: HTMLButtonElement;
  }, sessionSid: string, g: SplitGroup | null) => {
    const slot = g ? slotOf(g, sessionSid) : null;
    const maxOn = !!g && g.maximized === slot;
    syncZoomIcon(e.splitMaxBtn, maxOn);
    e.splitMaxBtn.title = maxOn ? t("还原双窗格") : t("最大化此窗格");
    e.splitMaxBtn.setAttribute("aria-label", e.splitMaxBtn.title);
    e.splitSwapBtn.title = t("交换两个窗格");
    e.splitSwapBtn.setAttribute("aria-label", e.splitSwapBtn.title);
    e.splitExitBtn.title = t("退出分屏（两个会话都保留）");
    e.splitExitBtn.setAttribute("aria-label", e.splitExitBtn.title);
  }, []);

  // 由 splitGroups/sidRef 统一同步各终端层的显示类（display 归它管，React 不渲染这些层）：
  // 单 pane：活动会话 .active；分屏：只显示活动会话所在的组，主格=左半/上半（dir），
  // 副格=另一半，焦点 pane 加高亮与名牌。§185 退化态：只呈现焦点窗格全幅；最大化态：
  // 同组另一格 pane-hidden（仍留在标签中），分割条由 JSX 撤收。
  const applyPanes = useCallback(() => {
    // 背景合批节流（#22）：可见性任何变化（切标签/分屏/缩放）都冲净此刻可见终端的积压
    // 输出——恢复后画面与逐帧直写逐字节等价；不可见者继续低频合批。resume 按 live 可见
    // 性只冲可见者，幂等（无积压即 no-op）。主终端读 live sid（已先行更新）即冲；格子读
    // cell.display——那是本函数布版时才落定的，故排到 microtask 待同步布版完再冲。
    for (const e of termsRef.current.values()) e.feed?.resume();
    queueMicrotask(() => { for (const e of paneTermsRef.current.values()) e.throttle.resume(); });
    const sp = groupOf(sidRef.current);
    const degraded = !!sp && !sp.maximized && splitDegradedRef.current;
    // 普通分屏与 tmux 网格一样，只保留各子视图自己的细框；窄窗退化成普通
    // 单终端时没有子视图描边，必须恢复 #term 总框，不能把唯一边界也撤掉。
    termRef.current?.classList.toggle("has-split-panes", !!sp && !degraded);
    const stacked = sp?.dir === "tb" || sp?.id === autoStackRef.current;
    const clsMain = stacked ? "pane-top" : "pane-left";
    const clsSecond = stacked ? "pane-bottom" : "pane-right";
    // 每格遮罩按自身状态刷新：Reconfirming 仍可操作（不断言断开），其余非 Connected
    // 态蒙住本格；非聚焦格同样有，且只盖本格——不压暗另一格。
    const syncPaneScrim = (e: NonNullable<ReturnType<typeof termsRef.current.get>>, session: SessionInfo | undefined, inPane: boolean) => {
      const state = session?.state ?? "Disconnected";
      // 只有当前分屏槽位里的窗格才带 pane-dead：退出分屏后该会话回到单窗格，
      // 断线提示交还全局 .dead-overlay，别把陈旧标记留在 DOM 上
      e.el.classList.toggle("pane-dead", inPane && state !== "Connected" && state !== "Reconfirming");
      if (e.scrim.dataset.state !== state) e.scrim.dataset.state = state;
      if (!inPane || state === "Connected" || state === "Reconfirming") return;
      const manual = !!session && reconnectInFlightRef.current.has(session.id);
      const auto = !manual && (state === "Degraded" || state === "Reconnecting");
      const retry = auto && session ? retriesRef.current.get(session.id) : undefined;
      const label = manual ? t("正在手动重连") : auto ? t("正在自动重连") +
        (retry && retry.attempt > 0 ? ` · ${retry.attempt} / ${retry.max}` : "") : stateLabel(state).text;
      if (e.scrimState.textContent !== label) e.scrimState.textContent = label;
      const hint = auto || manual ? t("正在重建连接；键入已拦截") : t("此窗格已断开；另一格不受影响");
      if (e.scrimHint.textContent !== hint) e.scrimHint.textContent = hint;
      e.scrimStop.hidden = !auto;
      e.scrimReconnect.hidden = auto;
      e.scrimReconnect.disabled = manual || !session || state !== "Disconnected";
      const btnLabel = manual ? t("重连中…") : session?.persistent ? t("立即接回") : t("重连");
      if (e.scrimExit.textContent !== t("退出分屏")) e.scrimExit.textContent = t("退出分屏");
      if (e.scrimStop.textContent !== t("停止重试")) e.scrimStop.textContent = t("停止重试");
      if (e.scrimReconnect.textContent !== btnLabel) e.scrimReconnect.textContent = btnLabel;
    };
    for (const [s, e] of termsRef.current) {
      e.el.classList.remove("active", "pane-left", "pane-right", "pane-top", "pane-bottom",
        "pane-focused", "pane-hidden", "pane-max");
      const ss = sessionsRef.current.find((x) => x.id === s);
      const slot = sp && !degraded ? slotOf(sp, s) : null;
      syncPaneScrim(e, ss, !!slot);
      if (sp && !degraded) {
        if (slot) {
          e.el.classList.add(slot === "main" ? clsMain : clsSecond);
          if (sp.maximized) {
            if (sp.maximized === slot) e.el.classList.add("pane-max");
            else e.el.classList.add("pane-hidden");
          }
          // 名牌带非连接态后缀（找茬五轮 C-4，镜像 tmux-cell-state 语义）：分屏
          // 副格装着断开会话时正文是黑腔，此前名牌只有裸主机名——「黑屏像坏了」。
          // 文案统一取 stateLabel（Reconfirming=已重连 · 待核实，不再误标「重连中…」）
          const stTail = !ss
            ? ""
            : ss.state !== "Connected"
              ? ` · ${stateLabel(ss.state).text}`
              : ss.persistent_read_only
                ? ` · ${t("观察中")}`
                : "";
          const label = ss?.persistent && tabStateRef.current.names[s];
          e.tagLabel.textContent = (label && label !== ss?.host_name ? label + " · " : "") +
            (ss?.host_name ?? s.slice(0, 12)) + stTail;
          if (s === sidRef.current) e.el.classList.add("pane-focused");
          syncSplitPaneButtons(e, s, sp);
        }
      } else if (s === sidRef.current) {
        e.el.classList.add("active");
      }
    }
    // 组切换时把该组自己的占比写回 CSS（无组=0.5）；分割条 aria 同步。
    // 拖拽中不重置：state feed/切组触发的 applyPanes 会把逐帧 live frac 打回旧值
    if (!splitDragRef.current) applySplitFrac(sp);
    // tmux 面板格子：显示与几何随同一时机重算（切会话/进出分屏/快照变化）
    layoutTmuxPanes();
  }, [layoutTmuxPanes, groupOf, applySplitFrac, syncSplitPaneButtons]);

  // 分屏名牌跟随主机名：会话列表变化（新建/改名）后重刷，防新建会话名牌暂显 sid
  const applyPanesRef = useRef<() => void>(() => {});
  applyPanesRef.current = applyPanes;

  // §185 宽度退化（分屏⑥轮起按方向取度量）：左右双格各 <360 宽、上下双格各 <190 高
  // 即退化单窗格（恢复带 6px 迟滞防阈值抖动；竖排底限更宽松——行少尚可滚动，
  // 列太窄必折行）。最大化态不退化（单格全幅没有宽度问题）
  const checkSplitWidth = useCallback(() => {
    const el = termRef.current;
    if (!el) return;
    // 改名期间布局被临时还原（最大化/退化都撤下）：此处不重估，否则窄窗
    // 立即退化，分割条与输入框一起消失（blur 还会把半截文本提交掉）
    if (groupRenamingGidRef.current) return;
    const sp = groupOf(sidRef.current);
    const wasStacked = autoStackRef.current === sp?.id;
    const stack = sp && sp.dir === "lr" && !sp.maximized &&
      el.closest(".desktop-workspace .content")?.querySelector(".task-panel:not(.tp-full)") &&
      el.clientWidth < (wasStacked ? SPLIT_RECOVER_AT : SPLIT_DEGRADE_BELOW) &&
      el.clientHeight >= (wasStacked ? SPLIT_DEGRADE_BELOW_H : SPLIT_RECOVER_AT_H)
      ? sp.id : null;
    const changed = autoStackRef.current !== stack;
    if (changed) {
      autoStackRef.current = stack;
      setAutoStack(stack);
    }
    const tb = sp?.dir === "tb" || stack !== null;
    const m = tb ? el.clientHeight : el.clientWidth;
    const below = tb ? SPLIT_DEGRADE_BELOW_H : SPLIT_DEGRADE_BELOW;
    const recover = tb ? SPLIT_RECOVER_AT_H : SPLIT_RECOVER_AT;
    const next = !!sp && !sp.maximized && (splitDegradedRef.current ? m < recover : m < below);
    if (changed || next !== splitDegradedRef.current) {
      splitDegradedRef.current = next;
      setSplitDegraded(next);
      if (next && !splitHintDismissedRef.current) setSplitHintOpen(true);
      applyPanes();
      fitTerminal();
    }
  }, [applyPanes, fitTerminal, groupOf]);
  const checkSplitWidthRef = useRef<() => void>(() => {});
  checkSplitWidthRef.current = checkSplitWidth;

  // 分割条拖拽（分屏⑥轮，补齐 Windows Terminal/iTerm2/tmux 的基本习惯）：主格占比
  // 0.2~0.8 夹取（任一侧都不小于可读下限），pointer capture 全程跟手；拖动中每 150ms
  // 校准一次 PTY 几何，松手才把占比提交到当前组。双击复位对半；Esc 取消回原值。
  const splitDragRef = useRef<{
    gid: string; dir: SplitDir; startFrac: number; startPt: number;
    total: number; lastFit: number; pointerId: number;
  } | null>(null);
  const onDivDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const mount = termRef.current;
    const g = groupOf(sidRef.current);
    if (!mount || !g) return;
    const r = mount.getBoundingClientRect();
    const dir = autoStackRef.current === g.id ? "tb" : g.dir;
    e.currentTarget.setPointerCapture(e.pointerId);
    splitDragRef.current = {
      gid: g.id,
      dir,
      startFrac: g.frac,
      startPt: dir === "tb" ? e.clientY : e.clientX,
      total: dir === "tb" ? r.height : r.width,
      lastFit: 0,
      pointerId: e.pointerId,
    };
    document.body.classList.add("split-dragging", dir === "tb" ? "split-drag-tb" : "split-drag-lr");
  }, [groupOf]);
  const onDivMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const dg = splitDragRef.current;
    if (!dg || dg.pointerId !== e.pointerId || !(e.buttons & 1)) return;
    const pt = dg.dir === "tb" ? e.clientY : e.clientX;
    const frac = Math.min(SPLIT_FRAC_MAX, Math.max(SPLIT_FRAC_MIN, dg.startFrac + (pt - dg.startPt) / dg.total));
    if (frac !== splitFracRef.current) applySplitFrac(frac);
    const now = performance.now();
    if (now - dg.lastFit > 150) { dg.lastFit = now; fitTerminal(); }
  }, [applySplitFrac, fitTerminal]);
  // 结束拖拽：restore=true（Esc）=回到按下时的占比；否则提交当前值到组
  const endDivDrag = useCallback((restore = false, pointerId?: number) => {
    const dg = splitDragRef.current;
    if (!dg) return;
    // 第二根手指/另一指针抬起不能结束本次拖拽
    if (pointerId !== undefined && dg.pointerId !== pointerId) return;
    splitDragRef.current = null;
    document.body.classList.remove("split-dragging", "split-drag-lr", "split-drag-tb");
    const frac = restore ? dg.startFrac : splitFracRef.current;
    patchGroup(dg.gid, { frac });
    // 拖动期间可能已切到别的组：CSS 只回写活动组，别把旧组占比画到新组上
    applySplitFrac(groupOf(sidRef.current)?.id === dg.gid ? frac : undefined);
    fitTerminal();
  }, [patchGroup, applySplitFrac, fitTerminal, groupOf]);
  const onDivUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => endDivDrag(false, e.pointerId), [endDivDrag]);
  const onDivCancel = useCallback((e: ReactPointerEvent<HTMLDivElement>) => endDivDrag(false, e.pointerId), [endDivDrag]);
  const onDivLostCapture = useCallback((e: ReactPointerEvent<HTMLDivElement>) => endDivDrag(false, e.pointerId), [endDivDrag]);
  // Esc 取消分割条拖拽：恢复到按下时的占比（捕获阶段拦下，不关别的浮层）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !splitDragRef.current) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      endDivDrag(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [endDivDrag]);
  const resetSplitFrac = useCallback(() => {
    const g = groupOf(sidRef.current);
    if (!g) return;
    patchGroup(g.id, { frac: 0.5 });
    applySplitFrac(0.5);
    fitTerminal();
  }, [groupOf, patchGroup, applySplitFrac, fitTerminal]);
  // 键盘微调：delta=±0.02/±0.10；absolute 用于 Home/End
  const nudgeSplitFrac = useCallback((delta: number, absolute?: number) => {
    const g = groupOf(sidRef.current);
    if (!g) return;
    const next = Math.min(SPLIT_FRAC_MAX, Math.max(SPLIT_FRAC_MIN, absolute ?? g.frac + delta));
    if (Math.abs(next - g.frac) < 1e-6) return;
    patchGroup(g.id, { frac: next });
    applySplitFrac(next);
    fitTerminal();
  }, [groupOf, patchGroup, applySplitFrac, fitTerminal]);

  // 聚焦某会话（点标签/点 pane/⌘1-9 共用）：只挪焦点不动布局——分屏时点右 pane
  // 不会把终端内容左右对调。rev-r21 M1：应用内导航推进焦点代际（§6.3——慢建连
  // 期间切到别的会话，完成时不得抢回视图）
  const focusSession = useCallback((target: string) => {
    focusGenRef.current++;
    const entry = termsRef.current.get(target);
    if (!entry) return;
    // 最大化的是另一格时点它的标签：先还原两格。否则目标格仍是 display:none，
    // 标签高亮换了、屏幕没换，focus() 落不到可见终端上（键入无落点）。
    const g = groupOf(target);
    if (g) viewStateRef.current.groupFocus.set(g.id, target);
    if (g?.maximized && (g.maximized === "main" ? g.main : g.second) !== target) {
      patchGroup(g.id, { maximized: null });
    }
    if (sidRef.current !== target) {
      setSid(target);
      sidRef.current = target;
      xtermRef.current = entry.term;
      refreshCwd(target);
      // 先按目标组的方向重估退化态（上一组的退化态不能带过来），再同步显示类
      checkSplitWidthRef.current();
      applyPanes();
    }
    // 恢复该标签上次落焦的子窗口（用户反馈：切走再切回总是回第一个/主视图）。
    const restored = focusTermFor(target);
    void invoke("note_terminal", { sid: target, focused: true, paneId: restored?.paneId ?? null }).catch(() => {});
  }, [applyPanes, refreshCwd, focusTermFor, groupOf, patchGroup]);

  // 焦点提升（#22）：激活会话变化时优先保「正在看」的主终端用 WebGL。新建超预算的
  // 主终端先落 DOM，切到它时若预算已满，从一个后台主终端收回名额让给它——后台退
  // DOM 无碍（正是要降开销的对象），可见终端始终拿快渲染器，滚动流畅。连字开则跳过
  // （DOM+连字是用户意图）；分屏组成员（main/second）视为可见，不收回它们的名额。
  useEffect(() => {
    if (!sid || termLigaRef.current) return;
    const entry = termsRef.current.get(sid);
    if (!entry || entry.webgl) return;
    if (glInUse() < WEBGL_BUDGET) { attachWebgl(entry); return; }
    // 名额用尽时，快速浏览标签先沿用已有 DOM 渲染器，停留后才回收后台
    // 上下文。WebKit 同步释放和重建会拖慢点击；文字与键盘焦点不等待 GPU。
    const timer = window.setTimeout(() => {
      if (sidRef.current !== sid || termsRef.current.get(sid) !== entry ||
          termLigaRef.current || entry.webgl || !entry.el.isConnected) return;
      if (glInUse() >= WEBGL_BUDGET) {
        const group = groupOf(sid);
        const victim = Array.from(termsRef.current).find(([key, other]) =>
          key !== sid && key !== group?.main && key !== group?.second && other.webgl);
        if (!victim) return;
        detachWebgl(victim[1]);
      }
      attachWebgl(entry);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [sid, glInUse, groupOf]);

  // 点到哪个 pane 就聚焦哪个会话（事件委托挂在 #term 上，覆盖单 pane 与分屏）
  useEffect(() => {
    const mount = termRef.current;
    if (!mount) return;
    const onDown = (ev: MouseEvent) => {
      const pane = (ev.target as HTMLElement).closest?.(".term-session") as HTMLElement | null;
      const target = pane?.dataset.sid;
      if (target) {
        // 点主视图本身 = 明确选择主视图，别让上一次格子记忆把焦点抢回去
        const m = mainViewIdOf(target);
        if (m) viewStateRef.current.focus.set(target, m);
        else viewStateRef.current.focus.delete(target);
        focusSession(target);
      }
    };
    mount.addEventListener("mousedown", onDown);
    return () => mount.removeEventListener("mousedown", onDown);
  }, [focusSession]);

  // 确保会话有终端实例并完成输出订阅（attachSession 与进入分屏共用；
  // MCP 建的会话可能从未被人类 attach 过，进分屏前也要先建）
  const ensureSessionTerm = useCallback(async (sessionSid: string): Promise<boolean> => {
    // 返回「本次是否新建了 term」：只有新建才可能发生 fit 缩行 reflow（毁损态），
    // realign 只对新建执行——纯焦点切换复用既有实例，强制对齐会拽走用户滚动位
    if (!termRef.current || termsRef.current.has(sessionSid)) return false;
    const made = makeTerm(sessionSid);
    if (!made) return false;
    termsRef.current.set(sessionSid, made);
    // 首渲染前把几何对齐到位（term + 核心 PTY 一次到位）：检查点直接按目标尺寸
    // 渲染，attach 后不再发生「已渲染内容」的重排——消灭登录横幅被 SIGWINCH 提示符
    // 重绘 + xterm/alacritty 双侧重排打碎的窗口（Windows 上每次登录复现的横幅错位；
    // R11「跨 resize 重放漂移」的可视形态：create_session 不带尺寸，PTY 以默认
    // 120×32 启动，attach 时的 resize 撞上仍在流式输出的 MOTD）。渲染器未就绪则
    // 短暂轮询；超时放弃走旧路径（订阅后由 fitTerminal 兜底，行为同旧版）。
      // 量常驻容器 #term 而非 .term-session：后者要等 focusSession 加 .active 才可见
      // （display:none 时 clientWidth=0），而激活后它铺满同一盒子，尺寸相同。
      // #term 自身无 padding，留白在 .term-session 上——padding 按会话层元素扣（padEl）
      const fitBox = termRef.current;
      for (let i = 0; i < 8; i++) {
        // 容器尚未布局（display:none / 首帧）：不按 0 尺寸对齐（会被钳到 20×6），
        // 直接走旧路径——订阅后由 fitTerminal 兜底
        if (!fitBox || fitBox.clientWidth < 60 || fitBox.clientHeight < 60) break;
        const dims = fitDimsOf(made.term, fitBox, made.el);
      if (dims) {
        if (made.term.cols !== dims.cols || made.term.rows !== dims.rows) {
          made.term.resize(dims.cols, dims.rows);
          // 等核心 resize 完成再订阅：之后检查点即目标几何；SIGWINCH 触发的提示符
          // 重绘字节要么已进检查点网格、要么按序落在网格光标处，不再有重排错位
          await invoke("resize", { sid: sessionSid, cols: dims.cols, rows: dims.rows }).catch(() => {});
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 90));
    }
    // 输出订阅（每会话仅一次，C10）：subscribe 返回 {subscription_id, checkpoint,
    // start_seq}；检查点应用前的早到帧由 feed 暂存，应用后按序消费 seq > start_seq。
    const term = made.term;
    const feed = createOutputFeed({
      term,
      sid: sessionSid,
      // 背景节流（#22）：仅当前激活会话与其分屏伙伴视为可见，其余标签输出合批降频，
      // 不再逐帧解析+渲染抢 CPU。读 live sid/分组，切标签由 focusSession 的 resume 冲净。
      isVisible: () => {
        const cur = sidRef.current;
        if (sessionSid === cur) return true;
        const g = tabStateRef.current.groups.find((gr) => gr.main === cur || gr.second === cur);
        return !!g && (g.main === sessionSid || g.second === sessionSid);
      },
      // 标签活跃度：输出帧到达即记账（后台合批降频不影响——记账在合批之前）
      onOutput: (visible) => activity.note(sessionSid, visible),
      // 重放解析完成后补做 fit（#33/#19）：attach 链里被重放门延后的尺寸校准
      // 在此立即落地，不再等下一个 ResizeObserver 兜底
      onCheckpointSettled: () => fitTerminal(),
    });
    made.feed = feed;
    const channel = MkChannel() as { onmessage?: (msg: unknown) => void };
    channel.onmessage = (msg) => feed.onMessage(msg);
    // 先注册通道、后调 subscribe：注册起核心即缓存 live，检查点前的早到帧不丢
    let attach: Parameters<typeof feed.begin>[0];
    try {
      attach = await invoke("subscribe_output", { sid: sessionSid, onEvent: channel });
    } catch (err) {
      // 订阅失败自愈（审计 F1）：termsRef 已在本函数头部登记——不撤销的话后续
      // 重试在 has() 处早退，会话标签永远静默（黑屏无输出、无自愈入口）
      endCommand(sessionSid);
      termsRef.current.delete(sessionSid);
      made.feed = null;
      detachWebgl(made);
      try { made.term.dispose(); } catch { /* 已销毁则忽略 */ }
      made.el.remove();
      throw err;
    }
    feed.begin(attach);
    subscribedRef.current.add(sessionSid);
    // 首次接入提示改为不占终端行的悬浮条（自动淡出）：写进终端流会把 shell 的
    // 光标视角带偏——后续远端输出全部接在提示语之后渲染。
    setAttachHint(true);
    window.setTimeout(() => setAttachHint(false), 6000);
    return true;
  }, [makeTerm, fitDimsOf, fitTerminal]);

  const attachSession = useCallback(async (newSid: string) => {
    // rev-r21 M1：attach 亦属用户导航（标签点击/完成落定共用入口）——推进焦点代际。
    // createSession 完成检查先于调用本函数，此处推进只影响后续完成者（并发双完成
    // 第二个自动转后台 toast，更合 §6.3）
    const navigation = ++focusGenRef.current;
    if (!termRef.current) return;
    const fresh = await ensureSessionTerm(newSid);
    // WebView reload 回填分屏组时，首次 attach 只带旧活动成员；另一格仍只有
    // SplitGroup、没有终端实例，界面会停在“分割线 + 空白副格”。切换标签也不会
    // 自动补建另一格（组标签再次点击仅是 no-op）。attach 任一组成员时把同组
    // 另一格一并挂起，保证重载现场和普通进入分屏一样是两格可用。
    const attachedGroup = tabStateRef.current.groups.find(
      (g) => g.main === newSid || g.second === newSid,
    );
    if (attachedGroup) {
      await ensureSessionTerm(
        attachedGroup.main === newSid ? attachedGroup.second : attachedGroup.main,
      );
    }
    // 每标签独立分屏：点标签只切「当前显示哪一组」，绝不替换任何窗格；
    // 目标会话属于哪组就显示哪组，不属于任何组就显示单窗格。
    if (navigation !== focusGenRef.current) return;
    focusSession(newSid);
    fitTerminal();
    // R3-C-1：checkpoint 按核心网格写入（预对齐量的是接入前 #term——欢迎页下无
    // 会话工具条，比激活态高约 68px≈3-4 行；且写入与 attach 链的 fit 存在竞速），
    // 后续 fit 缩行时 xterm 固定光标的视口相对位、把顶部内容推进 scrollback——
    // 光标悬到空区、视口停在空行段（矮窗口接入整屏空白、1366×768 首行卷出的根因）。
    // fit 收敛后对齐：视口滚到最后一个非空行（scrollToLine 钳到 scrollback 底——
    // 正常场景=滚底 no-op，毁损场景=对齐回内容尾）；光标悬在内容尾之下的空区时
    // 写绝对定位序列送回内容尾行尾，与核心 PTY 光标语义重新对齐（回显从提示符
    // 后继续而非悬空处）。400/700ms 补拍覆盖 350ms 二次 fit 的缩行与迟到的回放帧。
    // 行号口径（找茬四轮 C1，P1）：光标位置按**缓冲绝对行**（baseY+cursorY）度量
    // ——viewportY 随滚动位浮动，旧代码混算会在 scrollToLine 平滑滚动半途测错、
    // CUP 又写死「tail+1」当视口行（tail 是绝对行号），两拍全部空放：1366×768
    // 下检查点（32 行）按接入前高度预对齐、attach 后工具条压矮缩行 reflow 把
    // 光标钉在垫行，回显脱离提示符两行。CUP 是视口相对行，写时按 ydisp 现算。
    const realignAfterFit = (retry = 0) => {
      const term = termsRef.current.get(newSid)?.term;
      if (!term) return;
      // 重放解析在途（#33/#19）：缓冲还是重放前/半解析状态，此刻测出的内容尾与光标
      // 绝对行都是旧几何——等解析完成再来（重放必然结束，重试自终止）
      if (isReplaying(term)) {
        if (retry < 20) setTimeout(() => realignAfterFit(retry + 1), 60);
        return;
      }
      const b = term.buffer.active;
      if (b.length === 0) return;
      let tail = b.length - 1;
      while (tail > 0 && !(b.getLine(tail)?.translateToString(true) ?? "").trim()) tail--;
      // 最小滚动：内容尾恰好入视口即可（scrollToLine 内部钳 scrollback 底——
      // 正常场景=滚底 no-op，毁损场景=整段内容回到可视区）
      term.scrollToLine(Math.max(0, tail - term.rows + 1));
      const cursorAbs = b.baseY + b.cursorY;
      if (cursorAbs > tail) {
        const curLine = b.getLine(cursorAbs);
        if (!curLine || !curLine.translateToString(true).trim()) {
          // 光标悬在内容尾之下的空区（缩行 reflow 所致）——送回内容尾行尾，
          // 与核心 PTY 光标语义重新对齐（后续回显从提示符后继续而非悬空处）
          const line = b.getLine(tail);
          const col = line ? line.translateToString(true).length : 0;
          const row = Math.max(1, tail - b.viewportY + 1);
          term.write(`\x1b[${row};${col + 1}H`);
        }
      }
      // 滚动/光标归位后渲染层可能滞留旧 scroll 锚（内容行不重绘、光标按旧位
      // 画）——整屏标脏强制重绘（幂等，正常场景无副作用）
      term.refresh(0, term.rows - 1);
    };
    // 门控（复审轮 P1）：realign 只对本次新建的 term 执行——fit 缩行 reflow 只
    // 发生在「检查点按接入前高度预对齐 + attach 后工具条压矮」的新建路径；焦点
    // 切换/重连复用实例（rows 未变、无 reflow），强制对齐会把用户上翻的阅读位
    // 拽回内容尾（R3-C-1 修复引入的回归，此处收口）
    if (fresh) {
      realignAfterFit();
      setTimeout(() => realignAfterFit(), 400);
      setTimeout(() => realignAfterFit(), 700);
    }
    // 布局与字体稳定后再校准一次（首次 fit 可能撞上渲染器尺寸未就绪）
    setTimeout(() => void fitTerminal(), 350);
  }, [ensureSessionTerm, focusSession, fitTerminal]);
  attachSessionRef.current = attachSession;

  // 无激活会话：隐藏所有会话终端（实例保留，点击左侧会话即恢复），显示欢迎页
  const detach = useCallback((keepGroups = false) => {
    if (!keepGroups) commitSplitGroups([]);
    focusGenRef.current++;
    setGroupRenaming(null);
    setGroupRenamingGid(null);
    groupRenamingGidRef.current = null;
    setSid(null);
    sidRef.current = null;
    xtermRef.current = null;
    setSessionCwd(null);
    void invoke("note_terminal", { sid: null, focused: false }).catch(() => {});
    for (const [, e] of termsRef.current) {
      e.el.classList.remove("active", "pane-left", "pane-right", "pane-top", "pane-bottom",
        "pane-focused", "pane-hidden", "pane-max");
    }
  }, [commitSplitGroups]);

  const openHost = (host: Host) => {
    if (needsHostPassword(host)) { editMissingPassword(host); return; }
    if (!byHost && connectingIds.has(host.id)) return;
    if (byHost) setRightPanel(null);
    const target = recentSession(tabEntries, host.id, visitsRef.current, { liveOnly: !byHost });
    if (target) {
      void attachSession(target.id).catch(e => pushToast("err", errMsg(e)));
    } else if (!byHost) {
      void createSession(host);
    } else {
      detach(true);
      setSelectedHost(host.id);
      setSplitMenu(false);
      setSearchOpen(false);
      setTermMenu(null);
    }
  };

  // 进入/调整分屏：把 target 放到副 pane（主 pane 与焦点不动）。dir 缺省沿用记住的
  // 上次方向（splitDirRef）。活动会话已有组时：target 是成员=同向 no-op/异向旋转；
  // 屏外 target=先溶解它自己的组，再替换副 pane。活动会话无组时新建组。
  const enterSplitWith = useCallback(async (target: string, dir?: SplitDir) => {
    const d = dir ?? splitDirRef.current;
    splitDirRef.current = d;
    setSplitDir(d);
    const g = groupOf(sidRef.current);
    const movedFrom = g && target !== g.main && target !== g.second
      ? detachFromAllGroups(target)
      : null;
    if (movedFrom) {
      const label = sessionsRef.current.find((x) => x.id === target)?.host_name ?? target.slice(0, 8);
      pushToast("info", t("已从原分屏移出 {0}，原分屏已解散", label));
    }
    if (g) {
      if (target === g.main || target === g.second) {
        if (d === g.dir) return; // 同向且成员不变：无操作
        patchGroup(g.id, { dir: d });
      } else {
        // 替换「另一格」：活动会话始终留在自己的槽位（焦点在副格时替换主格，
        // 否则被替换的正是当前会话，组还在但视图退回单窗格、看起来毫无反应）
        const focusSlot = sidRef.current === g.second ? "second" : "main";
        const otherSlot = focusSlot === "main" ? "second" : "main";
        const patch: Partial<Omit<SplitGroup, "id">> =
          otherSlot === "main" ? { main: target } : { second: target };
        // 显式方向（菜单里的左右/上下）要写进组；无参调用保持该组既有方向
        if (dir) patch.dir = d;
        // 最大化时被替换的可能是隐藏格：还原两格，让替换结果看得见
        if (g.maximized) patch.maximized = null;
        patchGroup(g.id, patch);
      }
    } else {
      if (!sidRef.current || target === sidRef.current) return;
      if (!createGroup(sidRef.current, target, d)) return;
    }
    await ensureSessionTerm(target);
    applySplitFrac();
    applyPanes();
    fitTerminal();
    checkSplitWidthRef.current();
    setTimeout(() => void fitTerminal(), 150);
    // 工具栏点击会把焦点留在按钮上——把焦点送回终端，打字不中断
    if (sidRef.current) focusSession(sidRef.current);
  }, [ensureSessionTerm, applySplitFrac, applyPanes, fitTerminal, focusSession,
    groupOf, detachFromAllGroups, patchGroup, createGroup]);

  // 退出分屏：只解散指定组（缺省=活动组），所有标签保留；活动组解散后幸存会话
  // 继续以单窗格显示，其它组不受影响。
  const exitSplit = useCallback((gid?: string) => {
    const g = gid ? groupById(gid) : groupOf(sidRef.current);
    if (!g) return;
    const wasActive = g.main === sidRef.current || g.second === sidRef.current;
    if (groupRenamingGidRef.current === g.id) {
      setGroupRenaming(null);
      setGroupRenamingGid(null);
      groupRenamingGidRef.current = null;
    }
    wsArmRef.current();
    dissolveGroup(g.id);
    if (!wasActive) return;
    splitDegradedRef.current = false;
    setSplitDegraded(false);
    applyPanes();
    fitTerminal();
    checkSplitWidthRef.current();
    setTimeout(() => void fitTerminal(), 150);
    if (sidRef.current) focusSession(sidRef.current);
  }, [groupById, groupOf, dissolveGroup, applyPanes, fitTerminal, focusSession]);

  // 旋转指定组（右键菜单按被右键标签的组操作；可能是非活动组）
  const rotateSplitGroup = useCallback((gid: string, dir: SplitDir) => {
    const g = groupById(gid);
    if (!g || g.dir === dir) return;
    const active = g.main === sidRef.current || g.second === sidRef.current;
    // 全局方向记忆只代表活动组：旋转后台组不应劫持活动组的「分屏方向」选择器
    if (active) {
      splitDirRef.current = dir;
      setSplitDir(dir);
    }
    patchGroup(gid, { dir });
    if (active) {
      applySplitFrac();
      applyPanes();
      fitTerminal();
      checkSplitWidthRef.current();
      setTimeout(() => void fitTerminal(), 150);
    }
  }, [groupById, patchGroup, applySplitFrac, applyPanes, fitTerminal]);

  // 窗格按钮：最大化/还原（按槽位）、交换两格、退出本组（命令式 DOM 经 ref 调用）
  const toggleSplitMax = useCallback((sessionSid: string) => {
    const g = groupOf(sessionSid);
    if (!g) return;
    // 点到非活动格的控制钮（鼠标或键盘 Tab 到达）：先把该格变成活动会话，
    // 否则最大化把另一格藏起来后，焦点/标签高亮还留在隐藏终端上。
    if (sidRef.current !== sessionSid) focusSession(sessionSid);
    const slot = slotOf(g, sessionSid);
    if (!slot) return;
    const next = g.maximized === slot ? null : slot;
    patchGroup(g.id, { maximized: next });
    // 最大化没有退化问题；还原后由 checkSplitWidth 重新按宽度判定
    splitDegradedRef.current = false;
    setSplitDegraded(false);
    applyPanes();
    fitTerminal();
    checkSplitWidthRef.current();
    requestAnimationFrame(() => focusTermForRef.current(sessionSid));
    setTimeout(() => { fitTerminal(); focusTermForRef.current(sessionSid); }, 150);
  }, [groupOf, patchGroup, applyPanes, fitTerminal, focusSession]);

  const swapSplit = useCallback((sessionSid: string) => {
    const g = groupOf(sessionSid);
    if (!g) return;
    // 交换也是一种「指向该格」的操作：非活动格先激活，交换后焦点仍跟着这个会话。
    if (sidRef.current !== sessionSid) focusSession(sessionSid);
    // 最大化槽位跟着会话走：只换 main/second 会让被聚焦会话落进 pane-hidden，
    // 全屏换成另一格、焦点却指向隐藏终端（键入无落点）
    const maximized = g.maximized === "main" ? "second" : g.maximized === "second" ? "main" : null;
    patchGroup(g.id, { main: g.second, second: g.main, maximized });
    applyPanes();
    fitTerminal();
    setTimeout(() => {
      fitTerminal();
      focusTermForRef.current(sessionSid);
    }, 150);
  }, [groupOf, patchGroup, applyPanes, fitTerminal, focusSession]);

  splitPaneActionRef.current = {
    toggleMax: toggleSplitMax,
    swap: swapSplit,
    exit: (sessionSid: string) => {
      const g = groupOf(sessionSid);
      if (g) exitSplit(g.id);
    },
  };

  // 拖拽组合分屏（标签拖到终端区松手）：把 target 放到指定槽位（main=左/上，
  // second=右/下）。与 enterSplitWith 的差别：主格槽允许「被拖者当主格」（原焦点
  // 退副格），且落点格拿焦点——拖放是指向动作，焦点跟手。已分屏时落到另一格=
  // 替换（被拖者本在屏内即交换两格），落到自己格由调用方无操作。dir 仅建屏时生效。
  const placeInSplit = useCallback(async (target: string, slot: "main" | "second", dir?: SplitDir) => {
    const g = groupOf(sidRef.current);
    if (!g) {
      const focus = sidRef.current;
      if (!focus || focus === target) return; // 单会话无可组合对象
      const d = dir ?? splitDirRef.current;
      splitDirRef.current = d;
      setSplitDir(d);
      // 目标来自另一组时其原组同样解散——与「有组」分支同款如实提示
      const movedFrom = detachFromAllGroups(target);
      if (movedFrom) {
        const label = sessionsRef.current.find((x) => x.id === target)?.host_name ?? target.slice(0, 8);
        pushToast("info", t("已从原分屏移出 {0}，原分屏已解散", label));
      }
      const main = slot === "main" ? target : focus;
      const second = slot === "main" ? focus : target;
      if (!createGroup(main, second, d)) return;
    } else if (target === g.main || target === g.second) {
      if ((slot === "main") === (target === g.main)) return; // 落到自己所在格
      const maximized = g.maximized === "main" ? "second" : g.maximized === "second" ? "main" : null;
      patchGroup(g.id, { main: g.second, second: g.main, maximized }); // 交换两格
    } else {
      const movedFrom = detachFromAllGroups(target);
      if (movedFrom) {
        const label = sessionsRef.current.find((x) => x.id === target)?.host_name ?? target.slice(0, 8);
        pushToast("info", t("已从原分屏移出 {0}，原分屏已解散", label));
      }
      patchGroup(g.id, slot === "main" ? { main: target } : { second: target });
    }
    focusGenRef.current++; // 拖放同属用户导航（rev-r21 M1 焦点代际）
    await ensureSessionTerm(target);
    applySplitFrac();
    applyPanes();
    fitTerminal();
    checkSplitWidthRef.current();
    setTimeout(() => void fitTerminal(), 150);
    focusSession(target);
  }, [ensureSessionTerm, applySplitFrac, applyPanes, fitTerminal, focusSession,
    groupOf, detachFromAllGroups, patchGroup, createGroup]);

  // 拖拽组合分屏：指针命中的分屏格（已分屏时提示与落格都按真实窗格几何，不做死象限）。
  // 两格矩形贴合处（分割条覆盖的缝）按主格优先；最大化时另一格 display:none，矩形
  // 为 0 不会命中，自然落到可见格。
  const paneAtPoint = (x: number, y: number): "main" | "second" => {
    const sp = groupOf(sidRef.current);
    if (sp && termRef.current) {
      // 退化态只剩焦点窗格可见，pane-* 类已撤（矩形不可命中）：落格取「另一格」，
      // 保持当前看的会话不被替换；默认 main 会在焦点为副格时悄悄换掉隐藏主格。
      if (splitDegradedRef.current) {
        return sidRef.current === sp.second ? "main" : "second";
      }
      for (const slot of ["main", "second"] as const) {
        const el = termRef.current.querySelector(sp.dir === "tb" || sp.id === autoStackRef.current
          ? (slot === "main" ? ".pane-top" : ".pane-bottom")
          : (slot === "main" ? ".pane-left" : ".pane-right"));
        const r = el?.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0
          && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return slot;
      }
    }
    return "main";
  };

  // 标签拖拽命中：指针下的目标条目（纵向 band 判定在调用方）；横向 ±3px 容差吃药丸缝隙。
  // 身份用 data-key（组标签=整体），data-sid 只是组标签的焦点成员，不能拿来判定来源。
  const tabAtPoint = (x: number, y: number): { key: string; before: boolean } | null => {
    for (const el of document.querySelectorAll(".tab")) {
      const r = el.getBoundingClientRect();
      if (y < r.top || y > r.bottom || x < r.left - 3 || x > r.right + 3) continue;
      const key = (el as HTMLElement).dataset.key;
      if (!key) continue;
      return { key, before: x < r.left + r.width / 2 };
    }
    return null;
  };

  // 拖拽松手裁决（一组一标签）：标签条内=按条目重排（组标签整体移动）；终端区=
  // 仅独立会话可建屏/换格，组标签拖进终端区无操作（成员没有自己的标签可拆）。
  const finishTabDrag = (drag: { key: string; sid: string }, x: number, y: number) => {
    const bar = tabbarRef.current?.getBoundingClientRect();
    const inStrip = !!bar && x >= bar.left && x <= bar.right && y >= bar.top && y <= bar.bottom;
    const tr = termRef.current?.getBoundingClientRect();
    const inTerm = !!tr && x >= tr.left && x <= tr.right && y >= tr.top && y <= tr.bottom;
    if (inStrip) {
      const hit = tabAtPoint(x, y);
      if (!hit || hit.key === drag.key) return; // 拖回自己的标签：无操作
      reorderTabEntries(drag.key, hit.key, hit.before);
      return;
    }
    if (drag.key.startsWith("g:")) return; // 组标签是工作区整体，不能落进终端区
    if (inTerm && sessionsRef.current.length >= 2 && tr) {
      const from = drag.sid;
      // 拖活动会话本身且无组：没有可组合对象（placeInSplit 的自我保护同款）
      if (from === sidRef.current && !groupOf(from)) return;
      const sp = groupOf(sidRef.current);
      let slot: "main" | "second";
      let dir: SplitDir | undefined;
      if (sp) {
        slot = paneAtPoint(x, y);
      } else {
        const dx = (x - (tr.left + tr.width / 2)) / tr.width;
        const dy = (y - (tr.top + tr.height / 2)) / tr.height;
        const horiz = Math.abs(dx) > Math.abs(dy);
        slot = (horiz ? dx < 0 : dy < 0) ? "main" : "second";
        dir = horiz ? "lr" : "tb";
      }
      void placeInSplit(from, slot, dir);
    }
  };

  // 用户关闭和后台回收走同一条主机内回退路径。最后一个标签关闭时，
  // 不把键盘交给其他主机，也不解散与当前主机无关的分屏。
  const restoreHostAfterClose = useCallback((id: string) => {
    const hostId = scopeRef.current;
    if (!hostId || sidRef.current !== id) return false;
    const next = recentSession(tabStateRef.current.entries, hostId, visitsRef.current, { exclude: id });
    detach(true);
    setSelectedHost(hostId);
    if (next) void attachSessionRef.current(next.id).catch(e => pushToast("err", errMsg(e)));
    else setRightPanel(null);
    return true;
  }, [detach, pushToast]);

  // 关闭会话（标签 ×/⌘W/工具菜单共用，§6.4 统一「关闭会话」语义）：核心确认关闭
  // 后才 dispose；失败保留标签、画面与重试入口（§337）
  const disconnectSid = useCallback(async (id: string) => {
    let refocus = false;
    try {
      await invoke("close_session", { sid: id });
    } catch (e) {
      setConnError({ title: t("关闭会话失败"), detail: errMsg(e) + t("——标签与画面保留，可再次关闭重试") });
      return false; // §6.4 关闭失败：不 dispose、不动标签
    }
    subscribedRef.current.delete(id);
    const entry = termsRef.current.get(id);
    if (entry) {
      // 显式退订（C10 主清理路径；close_session 兜底自动清理）
      entry.feed?.dispose();
      detachWebgl(entry);
      entry.term.dispose();
      entry.el.remove();
      endCommand(id);
      termsRef.current.delete(id);
      viewStateRef.current.focus.delete(id);
      forgetViewId(tabStateRef.current, id);
      for (const k of [...viewStateRef.current.paneViewIds.keys()]) if (k.startsWith(`${id}:`)) viewStateRef.current.paneViewIds.delete(k);
      forgetTabEntity(tabStateRef.current, "session", id);
      scrollbackWarnRef.current.delete(id);
      if (viewStateRef.current.zoom?.sid === id) viewStateRef.current.zoom = null;
    }
    // 只解散被关会话所在的那一组；幸存者回单窗格。其它组完全不受影响。
    const g = groupOf(id);
    if (g) {
      // 组身份交给幸存者：解散时整组消失、幸存者不在 memberOf 里，reconcileTabEntities
      // 会把组实体改成幸存者的单标签实体（主格正是被关的那个也成立）
      if (groupRenamingGidRef.current === g.id) {
        setGroupRenaming(null);
        setGroupRenamingGid(null);
        groupRenamingGidRef.current = null;
      }
      dissolveGroup(g.id);
      if (sidRef.current === id && !restoreHostAfterClose(id)) {
        const survivor = g.main === id ? g.second : g.main;
        if (termsRef.current.has(survivor)) {
          // 走 focusSession 的统一激活语义（重估退化态、applyPanes、恢复子窗口记忆）：
          // 组已解散，原最大化态随组消失，不会留下指向隐藏格的焦点。
          focusSession(survivor);
          refocus = true;
        } else {
          detach();
        }
      }
    } else if (sidRef.current === id && !restoreHostAfterClose(id)) {
      // 关的是焦点会话：激活右侧邻居、没有再找左侧（浏览器标签页惯例；六轮 D6-2
      // 此前恒落数组首个有 term 的=关中/右标签都跳最左）。termsRef 门控保留
      // （从未接入的标签没有实例，不算「还开着的会话」）。
      const order = sessionsRef.current;
      const idx = order.findIndex((s) => s.id === id);
      let next: (typeof order)[number] | undefined;
      for (let i = idx + 1; i < order.length && !next; i++) {
        if (order[i].id !== id && termsRef.current.has(order[i].id)) next = order[i];
      }
      for (let i = Math.min(idx, order.length) - 1; i >= 0 && !next; i--) {
        if (order[i].id !== id && termsRef.current.has(order[i].id)) next = order[i];
      }
      if (next) {
        // 同库激活语义：目标可能属于别的分屏组（多组共存），直接写 sid 会带着
        // 上一组的退化/最大化显示态过去。
        focusSession(next.id);
        refocus = true;
      } else {
        detach();
      }
    }
    applyPanes();
    fitTerminal();
    // 关掉活动标签后浏览器的焦点随被删元素落到 body——不还焦点的话下一次键盘
    // 输入进不了任何终端（用户必须先用鼠标点一下）。布局落定后再聚焦新活动会话，
    // 并按该标签的记忆恢复主视图/格子。
    if (refocus && sidRef.current) requestAnimationFrame(() => focusTermFor(sidRef.current!));
    refreshLists();
    return true;
  }, [detach, applyPanes, fitTerminal, refreshLists, focusTermFor,
    groupOf, dissolveGroup, focusSession, restoreHostAfterClose]);

  // 稳定轮：termsRef 对账——会话从后端消失（Agent 经 MCP close_session 等 UI 外
  // 关闭路径）时标签随 3s 轮询消失，但 xterm/WebGL 上下文/订阅/DOM 无人释放
  // （WebGL 上下文浏览器上限 ~16 个，只涨不跌直到新终端建不出渲染器）。守卫：
  // sessionIdent 只增不删且仅在轮询见过该 sid 后才有——刚建连还没进轮询的新会话
  // 不会被误杀。分屏成员被外部关闭则退分屏、焦点自动落存活会话（同款语义）。
  useEffect(() => {
    const alive = new Set(sessions.map((s) => s.id));
    const dead: string[] = [];
    for (const [id, entry] of [...termsRef.current]) {
      if (alive.has(id) || !sessionIdent.has(id)) continue;
      entry.feed?.dispose();
      detachWebgl(entry);
      entry.term.dispose();
      entry.el.remove();
      endCommand(id);
      termsRef.current.delete(id);
      subscribedRef.current.delete(id);
      viewStateRef.current.focus.delete(id);
      for (const k of [...viewStateRef.current.paneViewIds.keys()]) if (k.startsWith(`${id}:`)) viewStateRef.current.paneViewIds.delete(k);
      if (viewStateRef.current.zoom?.sid === id) viewStateRef.current.zoom = null;
      dead.push(id);
    }
    if (!dead.length) return;
    const deadSet = new Set(dead);
    setPersistentResumeBySid(prev => {
      if (!dead.some(id => prev[id])) return prev;
      const next = { ...prev };
      for (const id of dead) delete next[id];
      return next;
    });
    // 任何成员死亡 → 该组解散；幸存者（若也还活着）优先接管焦点
    const affected = tabStateRef.current.groups.filter((g) => deadSet.has(g.main) || deadSet.has(g.second));
    const survivor = affected.flatMap((g) => [g.main, g.second]).find((id) => !deadSet.has(id)) ?? null;
    if (groupRenamingGidRef.current && affected.some((g) => g.id === groupRenamingGidRef.current)) {
      setGroupRenaming(null);
      setGroupRenamingGid(null);
      groupRenamingGidRef.current = null;
    }
    pruneGroups(deadSet);
    if (sidRef.current && deadSet.has(sidRef.current) && !restoreHostAfterClose(sidRef.current)) {
      const nextId = survivor && termsRef.current.has(survivor)
        ? survivor
        : sessionsRef.current.find((s) => !deadSet.has(s.id) && termsRef.current.has(s.id))?.id;
      // 幸存会话可能与其它活着的会话共组（多组共存）：按统一激活语义切换，
      // 顺带重估退化态并恢复该标签的子窗口焦点记忆。
      if (nextId && termsRef.current.has(nextId)) focusSession(nextId);
      else detach();
    }
    applyPanes();
    fitTerminal();
  }, [sessions, sessionIdent, detach, applyPanes, fitTerminal, focusSession, pruneGroups, restoreHostAfterClose]);

  // 危险动作确认（P1-5/P1-4）：断开活会话、删除主机都先过弹层；死会话直接关（无需确认）
  const [confirm, setConfirm] = useState<
    ConfirmState | null
  >(null);
  // R23（§6.4 关闭活动会话）：确认框展示可查证影响（转发数可查；任务/传输未知如实标注）
  const [confirmImpact, setConfirmImpact] = useState<{ forwards: number } | null>(null);
  useEffect(() => {
    if (confirm?.kind !== "closeSession") { setConfirmImpact(null); return; }
    let alive = true;
    invoke("list_forwards", { sid: confirm.sid })
      .then((fs) => { if (alive) setConfirmImpact({ forwards: (fs as ForwardInfo[]).length }); })
      .catch(() => { if (alive) setConfirmImpact(null); });
    return () => { alive = false; };
  }, [confirm]);
  // 主窗口退出先汇总影响，持久会话仅释放本地连接。
  const [quitSummary, setQuitSummary] = useState<{ sessions: SessionInfo[]; forwards: number } | null>(null);
  // §7.4 弹窗 focus trap（调用须在全部相关 state 声明之后；hook 序恒定）
  useDialogFocus(showSettings, settingsPanelRef);
  // R41 视觉复验 M2：草稿确认框消解时（「留下继续编辑」/「丢弃草稿并切换」）被点的按钮
  // 随之从 DOM 移除，焦点落回 body——`useDialogFocus` 的 keydown 挂在对话框上，此后 Tab
  // 不再冒泡到框内，陷阱失效、可 Tab 逃到背景。消解后把焦点收回框内（同干净打开的落点）。
  useEffect(() => {
    if (credDraftTo !== null) return;
    const box = settingsPanelRef.current;
    if (!showSettings || !box || box.contains(document.activeElement)) return;
    const first = Array.from(
      box.querySelectorAll<HTMLElement>("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"),
    ).filter((n) => !(n instanceof HTMLButtonElement && n.disabled) && n.offsetParent !== null)[0];
    first?.focus();
  }, [credDraftTo, showSettings]);
  useDialogFocus(!!detail || !!detailErr, detailPanelRef);
  useDialogFocus(confirm?.kind === "closeSession", closeConfirmRef);
  useDialogFocus(!!quitSummary, quitConfirmRef);
  useDialogFocus(confirm?.kind === "deleteHost", delHostRef);
  useDialogFocus(confirm?.kind === "deleteIdentity", delIdentRef);
  useDialogFocus(!!pasteConfirm, pasteConfirmRef);
  useDialogFocus(!!osc52Ask, osc52AskRef);
  useDialogFocus(!!pendingDrop, dropCardRef);
  useDialogFocus(hostKeyQueue.length > 0, hkDlgRef);
  useDialogFocus(authPromptQueue.length > 0, authDlgRef);
  useDialogFocus(showAddHost, addHostDlgRef);
  useDialogFocus(showQuickConnect, quickDlgRef);
  // 窗口收窄或软键盘抬起会使字段重新排版，已聚焦的输入框不会再次触发 focus。
  useEffect(() => {
    const dialog = showAddHost ? addHostDlgRef.current : showQuickConnect ? quickDlgRef.current : null;
    const fields = dialog?.querySelector(".connection-fields");
    if (!fields) return;
    const observer = new ResizeObserver(() => {
      const active = document.activeElement;
      if (active && fields.contains(active)) {
        (active.closest(".ah-field") ?? active).scrollIntoView({ block: "nearest" });
      }
    });
    observer.observe(fields);
    return () => observer.disconnect();
  }, [showAddHost, showQuickConnect]);
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    const un = tauriListen(
      listen("app-close-requested", () => {
        (async () => {
          try {
            const ss = (await invoke("list_sessions")) as SessionInfo[];
            let fw = 0;
            for (const s of ss) {
              try { fw += ((await invoke("list_forwards", { sid: s.id })) as ForwardInfo[]).length; } catch { /* 单会话失败不阻塞汇总 */ }
            }
            if (alive) setQuitSummary({ sessions: ss, forwards: fw });
          } catch {
            if (alive) setQuitSummary({ sessions: [], forwards: 0 });
          }
        })();
      }),
    );
    return () => { alive = false; un(); };
  }, [inTauri]);
  const [quitBusy, setQuitBusy] = useState(false);
  const quitBusyRef = useRef(false);
  const confirmQuit = async () => {
    if (!quitSummary || quitBusyRef.current) return;
    quitBusyRef.current = true;
    setQuitBusy(true);
    // 应用退出仅释放持久附件。只有用户在单会话确认框明确选择结束才终止 PTY。
    // 受控退出前冲刷标签结构存档：核心随后采集退出快照，两者出自同一拍——
    // 「恢复上次现场」才能拿快照定成员、拿存档补分屏与布局（planSceneRestore）。
    // 防抖补写若还挂着就此结算；写链卡住不得拦住退出（2s 放行）。
    await flushWorkspaceForExitRef.current();
    // 会话收口已下沉 quit_app（shutdown_all：close_session 同口径 + 卡住强制
    // 摘表的超时预算）——FE 逐个 close 曾可能被悬挂会话卡死在退出前一步。
    try { await invoke("quit_app"); } catch { /* demo 无此命令 */ }
    // 成功路径应用随即退出；失败/演示域到此复位，允许重试。
    quitBusyRef.current = false;
    setQuitBusy(false);
  };
  const cancelQuit = async () => {
    setQuitSummary(null);
    // 解除 Rust 侧关闭看护：用户只是犹豫，不是 webview 死亡（稳定轮兜底配套）
    try { await invoke("cancel_app_close"); } catch { /* demo 无此命令 */ }
  };
  // 模态层信号（R13 §7.3）：确认/指纹/双因素/退出汇总任一打开即 true——⌘ 组合全吞，Esc 交给浮层链。
  // 新建/快速连接（二轮拨壳成 hk-mask 全屏遮罩）与设置面板（pop-mask）同为遮罩模态，
  // 巡检补进列表：此前不在列——对话框开着 Ctrl+W/⌘1-9/F11 仍在遮罩后执行
  // （关标签/切标签/把窗口切全屏），Ctrl+T 还会把快速连接里已填的表单悄悄换成新建。
  // 现场恢复中（restoring）同样收进（审核轮：恢复遮罩只挡指针，⌘K/⌘T 曾在遮罩
  // 后照常派发——同主机新会话会被恢复探测误认成恢复目标，checkpoint 落错对象）。
  const endpoints = useSessionEndpoints(sessions);
  const sessionEndpoint = (s: SessionInfo) => {
    const endpoint = endpoints.get(s.id);
    return endpoint ? endpointText(endpoint) : s.kind === "local" ? s.host_name : "";
  };
  const sessionIdentity = (s:SessionInfo) => JSON.stringify([s.id,s.created_at,s.host_id,s.persistent,endpoints.get(s.id)]);
  const previewIdentity = current ? sessionIdentity(current) : "";
  const deskValid = ()=>!!desk && sidRef.current===desk.sid && desk.identity===previewIdentity && current?.state==="Connected";
  useLayoutEffect(()=>{
    if(desk&&!deskValid())setDesk(undefined);
    const ids=new Set(sessions.filter(s=>s.state==="Connected").map(sessionIdentity));
    for(const key of deskPins.current.keys())if(!ids.has(key))deskPins.current.delete(key);
  },[sessions,desk,previewIdentity,endpoints]);
  const previewValid = () => !!preview && sidRef.current === preview.sid && preview.identity === previewIdentity &&
    current?.state === "Connected";
  useLayoutEffect(() => {
    if (preview && !previewValid()) setPreview(null);
  });
  openLinkRef.current = (origin, raw, url, base) => {
    if (!current || current.id !== origin || origin !== sidRef.current) return;
    const tunnel = current.kind === "ssh" && loopback(raw);
    if (url && (isMobilePlatform() || !tunnel && !/^file:\/\/(?:localhost)?\//i.test(raw))) {
      if (/^https?:\/\//i.test(raw)) openExternal(raw);
      return;
    }
    if (current.state !== "Connected" || isMobilePlatform()) return;
    setPreview({sid:origin, raw, identity:previewIdentity, host:sessionEndpoint(current) || current.host_name,
      local:current.kind==="local", cwd:base ?? null});
  };
  const editor = useRemoteEditor(sid, pushToast);
  const clipImage = useClipboardImage({
    current, endpoint: current ? sessionEndpoint(current) : "",
    term: () => sidRef.current ? termsRef.current.get(sidRef.current)?.term : undefined,
    blocked: () => modalRef.current, generation: () => focusGenRef.current,
    turn: term => commandEpoch.current.get(term),
    broadcast: broadcastTargets.length > 0, toast: pushToast,
    paste: (term, id, path) => pasteTextIntoRef.current(term, id, path),
  });
  const draftPad = useDraftPad({
    sessions, current, agent: current && commandAgents.get(current.id),
    endpoint: current ? sessionEndpoint(current) : "",
    available: !isMobilePlatform() && !splitPanes && !current?.panes?.length &&
      (activeConsoleMode === "classic" || streamAltScreen),
    term: () => sidRef.current ? termsRef.current.get(sidRef.current)?.term : undefined,
    broadcast: () => broadcastRef.current.length > 0,
    epoch: term => commandEpoch.current.get(term), navigation: () => focusGenRef.current,
    interrupted: () => !!(confirm || authPromptQueue.length || hostKeyQueue.length || quitSummary ||
      pasteConfirm || osc52Ask || pendingDrop || paletteOpen || persistentModal || monitorOpen || tmuxWallSid),
    identity: JSON.stringify(current && endpoints.get(current.id)) ?? "",
  });
  useEffect(()=>{
    if(!handoff)return;
    setHandoff(undefined);
    const append=draftPad.appendPath ?? composerAppend.current;
    if(!current || current.id!==handoff.sid || sidRef.current!==handoff.sid || current.state!=="Connected" ||
      handoff.identity!==previewIdentity || current.persistent_read_only || current.panes?.length || splitPanes ||
      broadcastRef.current.length || !append || document.hidden || !document.hasFocus() || document.querySelector("dialog[open]")){
      pushToast("info",t("目标终端已变化，未加入草稿"));return;
    }
    append(handoff.value);
    pushToast("ok",t("已加入目标草稿，未发送"));
  },[handoff]);
  const projects = useProjects({
    armProjectHooks,
    refs: persistentRefs, attaching, history: sessionHistory,
    resume: ref => void reattachPersistentRef(ref),
    host: current ? hosts.find(h => h.id === current.host_id) : workspaceHost,
    hosts, current, sessions, endpoints, cwd: sessionCwd?.sid === sid ? sessionCwd.cwd : null,
    active: () => sidRef.current, navigation: () => focusGenRef.current,
    blocked: () => modalRef.current || broadcastRef.current.length > 0 || !!splitPanes,
    pick: target => void attachSession(target), toast: pushToast,
    connect: (h, onDone) => createSession(h, false, undefined, undefined, true, { onDone, newProject: true }),
  });
  const dialogModal = !!(desk || preview || projects.open || draftPad.open || editor.modal || clipImage.open || paletteOpen || persistentModal || authPromptQueue.length > 0 || hostKeyQueue.length > 0 || confirm || quitSummary || pasteConfirm || osc52Ask || splitMenu || tmuxMenu || tabMenu || sessionMenu || hostMenu || termMenu || recentMenu || pendingDrop || keyCapture
    || detail || detailErr || showAddHost || showQuickConnect || showSettings
    || !!restoring);
  const modal = !!(desk || preview || projects.open || draftPad.open || editor.modal || clipImage.open || paletteOpen || persistentModal || authPromptQueue.length > 0 || hostKeyQueue.length > 0 || confirm || quitSummary || pasteConfirm || osc52Ask || splitMenu || tmuxMenu || tabMenu || sessionMenu || hostMenu || termMenu || recentMenu || pendingDrop || keyCapture
    || detail || detailErr || showAddHost || showQuickConnect || showSettings
    // 大屏覆盖层与 tmux 墙是整幅视觉顶层：不收进模态门的话，Ctrl/⌘F 会在遮罩
    // 后面打开看不见的搜索框并抢焦，Ctrl/⌘W 还会在墙后面弹「关闭会话」确认。
    || monitorOpen || !!tmuxWallSid
    || !!restoring);
  modalRef.current = modal;
  dialogModalRef.current = dialogModal;

  // 键位录入（键位配置轮）：等待「按下新组合」期间吞掉一切键盘事件——Esc 取消、
  // lone modifier 等组合、其余组合校验后落表。capture 监听注册在两个既有监听之后，
  // 但它们都被模态门按住（resolveAction 模态返 null、直发层 modalRef 早退），此
  // 处理器是唯一消费者；preventDefault+stopImmediatePropagation 断掉 xterm 下传。
  useEffect(() => {
    if (!keyCapture) return;
    const onKey = (ev: KeyboardEvent) => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (ev.key === "Escape") { setKeyCapture(null); return; }
      const evb = bindingOf(ev, isMacPlatform());
      if (!evb) return; // lone modifier：等组合齐
      if (!evb.primary) { pushToast("err", t("快捷键需带 Ctrl（mac 为 ⌘）")); return; }
      if (evb.alt) { pushToast("err", t("Alt 组合暂不支持（终端里 Alt+字母 是 Meta 序列）")); return; }
      if (terminalReserved(evb, isMacPlatform())) {
        pushToast("err", t("{0} 留给终端（tmux 前缀键），请换一个组合", formatBinding(evb, false)));
        return;
      }
      const clash = conflictOf(keymapRef.current, keyCapture, evb);
      if (clash) {
        pushToast("err", t("与「{0}」冲突，先给后者换键", t(KEYMAP_ACTIONS.find((a) => a.id === clash)?.label ?? clash)));
        return;
      }
      const next = { ...keymapRef.current, [keyCapture]: evb };
      applyKeymap(next);
      persistSetting(KEYMAP_SETTING, JSON.stringify(next));
      pushToast("ok", t("已设为 {0}", formatBinding(evb, isMacPlatform())));
      setKeyCapture(null);
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [keyCapture, applyKeymap, pushToast]);
  // 设置页单条「重置」：默认键已被别的动作改占 → 拒绝并说明（同录键器冲突口径）——
  // 不落出两条同键的表（动作分发只认先命中者，另一条静默失效，重载后还会被丢回默认）
  const resetKeyBinding = useCallback((id: KeyActionId) => {
    const def = defaultKeymap(isMacPlatform())[id];
    const clash = conflictOf(keymapRef.current, id, def);
    if (clash) {
      pushToast("err", t("与「{0}」冲突，先给后者换键", t(KEYMAP_ACTIONS.find((a) => a.id === clash)?.label ?? clash)));
      return;
    }
    const next = { ...keymapRef.current, [id]: def };
    applyKeymap(next);
    persistSetting(KEYMAP_SETTING, JSON.stringify(next));
  }, [applyKeymap, persistSetting, pushToast]);
  // §7.4：原生 Ctrl 拦截只在终端拥有焦点且无模态层时转发——模态打开即使终端仍持
  // DOM 焦点（弹层未 autofocus）也先停；关闭后按实际 DOM 焦点恢复上报。
  // 必须走 noteTerminalFocus 推导 pane_id：否则从 tmux 格子打开的确认/粘贴/OSC52
  // 卡关闭后 pane_id 被清空，macOS 原生 Ctrl+C 会改投主视图而不是当前格子。
  useEffect(() => {
    noteObserveInputBlockedRef.current = (sessionSid: string) => {
      if (sidRef.current === sessionSid) triggerObservePulse();
      const now = Date.now();
      if (now - lastObserveHintRef.current >= 3000) {
        lastObserveHintRef.current = now;
        pushToast("info", t("当前为观察模式，输入已锁定；另一端断开后可点「接管控制」"));
      }
    };
  }, [pushToast, triggerObservePulse]);
  useEffect(() => () => {
    if (observePulseTimerRef.current !== null) window.clearTimeout(observePulseTimerRef.current);
  }, []);
  useEffect(() => {
    for (const [s, e] of termsRef.current) {
      const ss = sessions.find((x) => x.id === s);
      const ro = !!(ss?.state === "Connected" && ss.persistent_read_only);
      e.el.classList.toggle("term-readonly", ro);
      if (ro) e.el.dataset.readonly = "1";
      else delete e.el.dataset.readonly;
      e.term.options.cursorBlink = ro ? false : termCursorBlinkRef.current;
      e.term.options.cursorStyle = ro ? "underline" : termCursorStyleRef.current;
    }
  }, [sessions]);
  const takePersistentControl = useCallback(async (targetSid: string) => {
    if (observeTaking) return;
    setObserveTaking(true);
    try {
      const acquired = await invoke("acquire_persistent_writer", { sid: targetSid });
      if (acquired) {
        await refreshLists();
        void fitTerminal();
        termsRef.current.get(targetSid)?.term.focus();
        pushToast("ok", t("已接管控制权，现在可以输入"));
      } else {
        triggerObservePulse();
        pushToast("info", t("另一设备仍持有控制权，请先在另一端断开连接后再试"));
      }
    } catch (e) {
      pushToast("err", friendlyError(e));
    } finally {
      setObserveTaking(false);
    }
  }, [observeTaking, refreshLists, fitTerminal, pushToast, triggerObservePulse]);
  useEffect(() => {
    if (!inTauri) return;
    if (modal || current?.persistent_read_only) {
      noteTerminalFocus(false);
      return;
    }
    const t = document.activeElement;
    if (t instanceof HTMLElement && t.classList.contains("xterm-helper-textarea")) {
      noteTerminalFocus(true, t);
    }
  }, [modal, inTauri, noteTerminalFocus, current?.persistent_read_only]);
  const requestCloseSession = (s: SessionInfo, action: "choose" | "detach" | "end" = "choose") => {
    if (s.state === "Disconnected") { void disconnectSid(s.id); return; }
    const writable = s.persistent && !s.persistent_read_only && s.state === "Connected" ? s.persistent : undefined;
    if (action === "end" && !writable) return;
    const ask = () => setConfirm({kind:"closeSession", sid:s.id, hostId:s.host_id,
      hostName:sessionLabels.get(s.id) || s.host_name, persistent:!!s.persistent,
      paneCount:s.panes?.length ?? 0, terminate:action === "end" ? writable : undefined,
      choice:action === "choose" ? writable : undefined });
    // 自动断开只能跳过无传输、无转发的关闭确认。查询失败时保留人工确认。
    if (s.persistent && action !== "end" && retention.detach && !transfers.some(x =>
      (!x.sid || x.sid === s.id) && ["running","queued","committing","cancelling","awaiting"].includes(x.status))) {
      void Promise.all([invoke("list_forwards",{sid:s.id}), invoke("list_transfers")]).then(([rows,tasks]) => {
        if (rows.length || tasks.some(x => x.session_id === s.id &&
          ["Running","Queued","Committing","Cancelling","AwaitingDecision","OutcomeUnknown"].includes(x.status))) ask();
        else void disconnectSid(s.id);
      }, ask);
      return;
    }
    ask();
  };
  const deleteHost = async (id: string) => {
    try {
      await invoke("delete_host", { id });
      projects.removeHost(id);
      retention.configure(id, false, true);
      await refreshLists();
    } catch (e) {
      setConnError({ title: t("删除主机失败"), detail: friendlyError(e) });
    }
  };
  // 危险确认的在途守卫：慢后端/真实 SSH 下双击会重复 invoke，第二次在第一次成功
  // 后失败并弹「删除失败」，用户明明成功却以为出错。busy 期间二次点击直接丢弃。
  const [confirmBusy, setConfirmBusy] = useState(false);
  const confirmBusyRef = useRef(false);
  const confirmAction = async (action?: "end" | "remember") => {
    if (!confirm || confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    setConfirmBusy(true);
    try {
      if (confirm.kind === "closeSession") {
        const terminate = confirm.terminate ?? (action === "end" ? confirm.choice : undefined);
        if (action === "end" && !terminate) return;
        if (terminate) {
          const [remoteId, epoch] = terminate;
          try {
            await invoke("terminate_attached_session", { sid: confirm.sid, remoteId, epoch });
            pushToast("ok", t("远端已接受终止请求"));
            const ref = persistentRefs.find(x => x.host_id === confirm.hostId && x.session_id === remoteId && x.session_epoch === epoch);
            if (ref) forgetHistory(ref);
            await refreshPersistentRefs();
            remotePersistent.refreshHost(confirm.hostId);
          } catch (e) {
            pushToast("err", friendlyError(e));
            return;
          }
        }
        const ok = await disconnectSid(confirm.sid);
        if (ok && confirm.choice && !terminate && action === "remember") retention.rememberDetach(true);
      }
      else if (confirm.kind === "deleteHost") await deleteHost(confirm.id);
      else {
        // R21 凭据删除：核心引用检查兜底（IdentityInUse 列占用主机），前端不自行判定
        try {
          await invoke("delete_identity", { id: confirm.id });
          setCredErr(null);
        } catch (e) {
          setCredErr(friendlyError(e));
        }
        await refreshIdentities();
      }
      setConfirm(null);
    } finally {
      confirmBusyRef.current = false;
      setConfirmBusy(false);
    }
  };

  // R21 设置 → 凭据基础管理：列表加载（面板打开时）与删除后刷新共用
  const refreshIdentities = useCallback(async () => {
    try {
      setIdentities(await invoke("list_identities"));
    } catch {
      /* 面板内展示面，失败下次打开重取 */
    }
  }, []);
  useEffect(() => {
    if (showSettings) { setCredErr(null); void refreshIdentities(); } // rev-r21 L1：开沿清残留错误
  }, [showSettings, refreshIdentities]);

  // ⌘1–9 / ⌘W / ⌘⇧[] / Esc 已并入上方统一 action 分发（R13）

  // 查找执行统一入口（本轮）：非法正则时 addon 内部 new RegExp 会抛 SyntaxError——
  // 在此包住并转为输入框 aria-invalid +「正则无效」，绝不向 React 事件处理器外抛
  // （否则一次输入就把页面打崩）。清掉旧高亮与旧计数，避免界面与新查询自相矛盾。
  const runSearch = useCallback((query: string, dir: "next" | "prev" = "next") => {
    const addon = searchAddonRef.current;
    if (!addon) return;
    if (!query) {
      addon.clearDecorations();
      setSearchInvalid(false);
      return;
    }
    try {
      const opts = searchOptions(searchPrefsRef.current);
      if (dir === "prev") addon.findPrevious(query, opts);
      else addon.findNext(query, opts);
      setSearchInvalid(false);
    } catch {
      addon.clearDecorations();
      setSearchResults(null);
      setSearchInvalid(true);
    }
  }, []);

  // 切开关即重跑当前查询：addon 按 caseSensitive/regex/wholeWord 变化重算高亮与计数
  const toggleSearchPref = (key: keyof SearchPrefs) => {
    const next = { ...searchPrefsRef.current, [key]: !searchPrefsRef.current[key] };
    searchPrefsRef.current = next;
    setSearchPrefs(next);
    if (searchQuery) {
      // addon-search 0.16 的 findNext/findPrevious 先写 lastSearchOptions 再调
      // shouldUpdateHighlighting，选项变化永远比较不出去，高亮与计数会停在旧选项
      // （隔离复现：不区分大小写 3 处 → 切区分后仍报 3，实际选区已按新选项走）。
      // 先清掉缓存的查询词强制下一次查找全量重算；0.14 无此回归。
      try {
        searchAddonRef.current?.clearDecorations();
      } catch {
        /* addon 已释放 */
      }
      runSearch(searchQuery);
    } else setSearchInvalid(false);
  };

  // 打开搜索：目标跟随当前焦点——tmux 面板格聚焦则搜该格，否则主视图。
  // 右键菜单知道命中的 paneKey，直接传更可靠（焦点此时在菜单上）。
  const openSearch = useCallback((paneKey?: string) => {
    const owner = sidRef.current;
    if (!owner) return;
    if (!paneKey && streamSearchRef.current) {
      streamSearchRef.current();
      return;
    }
    const target = terminalFocusTarget(document.activeElement, owner);
    const key = paneKey
      ?? (target.paneId != null ? `${target.sid}:${target.paneId}` : "main");
    const addon = key === "main"
      ? termsRef.current.get(owner)?.search ?? null
      : paneTermsRef.current.get(key)?.search ?? null;
    searchSidRef.current = owner;
    // 目标格已关/未挂 addon：回落主视图，不要让查找框对着空气
    searchTargetKeyRef.current = addon ? key : "main";
    searchAddonRef.current = addon ?? termsRef.current.get(owner)?.search ?? null;
    setSearchOpen(true);
    setTimeout(() => searchInputRef.current?.focus(), 0);
  }, []);

  // 关闭搜索：清“发起搜索”那个会话的高亮，焦点还给该标签上次落焦的终端/格子
  // （tmux 格子聚焦或最大化时不再被拉回隐藏的主视图）。
  const closeSearch = useCallback((restoreFocus = true) => {
    setSearchOpen(false);
    // 关闭即清查询与计数：否则重开时输入框与「1/N」还停在上一轮的值，但高亮
    // 已被 clearDecorations 清掉，界面自相矛盾。
    setSearchQuery("");
    setSearchResults(null);
    // 查找条开关随关闭复位（会话内临时偏好，不落 vault）
    searchPrefsRef.current = SEARCH_PREFS_DEFAULT;
    setSearchPrefs(SEARCH_PREFS_DEFAULT);
    setSearchInvalid(false);
    // 清「实际被搜的那个终端」的高亮（主视图或面板格）
    searchAddonRef.current?.clearDecorations();
    searchAddonRef.current = null;
    searchTargetKeyRef.current = null;
    searchSidRef.current = null;
    if (!restoreFocus) return;
    const sid = sidRef.current;
    if (sid) focusTermForRef.current(sid);
    else xtermRef.current?.focus();
  }, []);

  // 切标签/关标签：搜索属于发起它的会话，不能让查询与高亮跟着跑到下一个会话
  // （否则搜索框留在屏幕上但已失焦，下一次键入直接进新 shell）。
  useEffect(() => {
    if (!searchOpen) return;
    if (streamSearchRef.current) closeSearch(false);
    else if (searchSidRef.current && searchSidRef.current !== sid) closeSearch();
  }, [sid, searchOpen, closeSearch, activeConsoleMode, streamAltScreen, splitPanes]);
  // 旧 Esc 浮层链已并入统一 action 分发（closeTopOverlayRef，R13）。
  // 输入控件语义：无浮层时 Esc 原样透传（搜索框自带关闭不变）；
  // 有浮层时浮层优先消费（§7.3）——与旧「INPUT/TEXTAREA 一律不劫持」相比，
  // 浮层开着时 Esc 不再被输入框吞掉。

  // macOS 窗口标题跟随当前会话主机（T16）；浏览器 demo 同步 document.title
  useEffect(() => {
    const cur = sessions.find((s) => s.id === sid);
    const title = cur ? `${cur.host_name} — TinySSH` : t("TinySSH — 原生持久 SSH 工作台");
    document.title = title;
    if (inTauri) void getCurrentWindow().setTitle(title).catch(() => {});
  }, [sid, sessions, locale]);

  // 指纹确认决定：本地先移除（后端决定即从待决表清掉）；挂起的 create_session 随决定继续或报错
  const decideHostKey = async (item: PendingHostKey, accept: boolean) => {
    gateDecidedRef.current.set(item.id, Date.now());
    setHostKeyQueue((q) => q.filter((x) => x.id !== item.id));
    try {
      await invoke("decide_host_key", { id: item.id, accept });
    } catch {
      /* 已超时/不存在，无需处理 */
    }
  };

  // R21（§6.3）：焦点代际推进——浮层「打开沿」推进（关闭不推进：用户刚回到当前
  // 会话属已知意图，此后完成的连接仍不得从当前会话抢焦点，代际已含开浮层那跳）。
  // 门卡（TOFU/2FA）不入列——它们属于连接自身流程，置位会误伤前台「信任后落终端」
  // 从首连提示进入的安装进度属于本次建连，自身不能作废已登记的前台导航。
  const overlayOpen = searchOpen || paletteOpen || broadcastOpen || (!!persistentModal && !persistentModal.busy) || monitorOpen || !!tmuxWallSid || showSettings || showAddHost || showImport
    || toolsOpen || tabsMenuOpen || focusHostMenu || rightPanel !== null || !!confirm || !!pendingDrop;
  const overlayPrevRef = useRef(overlayOpen);
  useEffect(() => {
    if (overlayOpen && !overlayPrevRef.current) focusGenRef.current++;
    overlayPrevRef.current = overlayOpen;
  }, [overlayOpen]);
  useEffect(() => {
    // WKWebView 可在仍有焦点时变为隐藏。即使回到前台，也不能恢复旧的自动启动意图。
    const onBlur = () => { focusGenRef.current++; };
    const onVisibility = () => { if (document.hidden) onBlur(); };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // ---- 文件传输（T20；C5 R32 注册表对账）----
  const upsertTransfer = useCallback((c: TransferCard) => {
    setTransfers((cur) => {
      const i = cur.findIndex((x) => x.id === c.id);
      if (i < 0) return [c, ...cur];
      const next = [...cur];
      next[i] = c;
      return next;
    });
  }, []);

  // 注册表 → 卡片（呈现态映射；R34 全量状态：提交窗口/待决/未知/跳过/中断各归其位）
  const taskToCard = useCallback((t: TransferTask): TransferCard => ({
    id: t.id,
    kind: t.kind,
    name: pathBasename(t.kind === "Upload" ? t.source : t.dest),
    remote: t.kind === "Upload" ? t.dest : t.source,
    local: t.kind === "Upload" ? t.source : t.dest,
    sid: t.session_id,
    status: t.status === "Succeeded" ? "done"
      : t.status === "Failed" ? "failed"
      : t.status === "Cancelled" ? "cancelled"
      : t.status === "Queued" ? "queued"
      : t.status === "Cancelling" ? "cancelling"
      : t.status === "Committing" ? "committing"
      : t.status === "AwaitingDecision" ? "awaiting"
      : t.status === "OutcomeUnknown" ? "unknown"
      : t.status === "Skipped" ? "skipped"
      : t.status === "Interrupted" ? "interrupted"
      : "running",
    bytes: t.bytes_done,
    total: t.total ?? null,
    error: t.error ?? undefined,
    rev: t.revision,
    prompt: t.decision_prompt
      ? {
          target_path: t.decision_prompt.target_path,
          reason: t.decision_prompt.reason,
          size: t.decision_prompt.target_stat?.size ?? null,
          mtime: t.decision_prompt.target_stat?.mtime ?? null,
        }
      : null,
  }), []);

  // 事件帧应用（id+revision 幂等；真实 id 之外的 pending- 占位不受影响）。
  // UX 八轮：传输进度事件高频（大文件期间每秒数十条），逐条 setState 即逐条整树
  // 重渲染——120ms 尾随合帧封顶 ~8 次/秒；决定走乐观锁（StaleDecision 自愈），
  // 百毫秒级显示延迟不伤正确性
  const transferBufRef = useRef<TransferTask[]>([]);
  const transferTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushTransfers = useCallback(() => {
    transferTimerRef.current = null;
    const batch = transferBufRef.current;
    if (batch.length === 0) return;
    transferBufRef.current = [];
    setTransfers((cur) => {
      let next = cur;
      for (const t of batch) {
        const card = taskToCard(t);
        const i = next.findIndex((x) => x.id === card.id);
        if (i < 0) next = [card, ...next];
        else if (next[i] !== card) {
          if (next === cur) next = [...cur];
          next[i] = card;
        }
      }
      return next;
    });
  }, [taskToCard]);
  const applyTransferTask = useCallback((t: TransferTask) => {
    transferBufRef.current.push(t);
    if (transferTimerRef.current !== null) return;
    transferTimerRef.current = setTimeout(flushTransfers, 120);
  }, [flushTransfers]);

  // 注册表全量对账（UI 重挂/事件漏收兜底）：pending- 占位卡保留（尚未拿到真实 id）
  const refreshTransfers = useCallback(async () => {
    try {
      const list = await invoke("list_transfers") as TransferTask[];
      setTransfers((cur) => [
        ...cur.filter((c) => c.id.startsWith("pending-")),
        ...list.map(taskToCard),
      ]);
    } catch { /* 下轮再试 */ }
  }, [taskToCard]);

  // 冲突决策卡必须浮出（用户实测 mac：同文件第二次下载「没有响应」——真实链路是
  // 目标已存在 → 传输进 AwaitingDecision 决策卡〔跳过/覆盖〕，而决策卡只活在传输
  // 抽屉里，抽屉关着就什么提示都没有，300s 决策窗超时静默取消更显「没响应」）。
  // AwaitingDecision 是拦住传输等人裁决的阻塞问题，不属于 R35 §194「后台事件只
  // 更新计数不自动展开」的范围——那条管的是进度噪音；每张卡只自动展开一次。
  const decisionAutoOpenedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    // 「看见即视为已提示」：抽屉开着时到达的卡同样入已见集合——否则用户关闭
    // 抽屉的第一次动作会被本 effect 立即顶回（多卡时要连关 N 次）
    if (decisionAutoOpenedRef.current.size > 200) {
      // 只清已终结卡：在决卡被误清会重新变 fresh 顶回抽屉
      const alive = new Set(transfers.filter((t) => t.status === "awaiting" && t.prompt).map((t) => t.id));
      for (const id of decisionAutoOpenedRef.current) if (!alive.has(id)) decisionAutoOpenedRef.current.delete(id);
    }
    const fresh = transfers.find((t) => t.status === "awaiting" && t.prompt && !decisionAutoOpenedRef.current.has(t.id));
    if (!fresh) return;
    decisionAutoOpenedRef.current.add(fresh.id);
    if (!queueOpen) setQueueOpen(true);
  }, [transfers, queueOpen]);

  // C6/R34：冲突决定提交（乐观锁 expect_revision=卡片所见 revision）。
  // StaleDecision/InvalidTransferState = 卡片已过期——刷新对账 + reject 留痕
  //（任务已推进时 reject 幂等 no-op，不会误伤在途待决卡）
  const decideCollision = useCallback(async (card: TransferCard, decision: CollisionDecision) => {
    if (!card.rev) return;
    try {
      await invoke("submit_collision_decision", { id: card.id, decision, expectRevision: card.rev });
      void refreshTransfers();
    } catch (e) {
      const kind = (e as { kind?: string })?.kind;
      if (kind === "stale_decision" || kind === "invalid_transfer_state") {
        pushToast("err", kind === "stale_decision" ? t("决定已过期（任务已推进），卡片已刷新") : t("任务状态已变化，卡片已刷新"));
        try { await invoke("reject_expired_decision", { id: card.id }); } catch { /* 幂等收尾 */ }
        void refreshTransfers();
      } else {
        pushToast("err", t("决定提交失败：{0}", friendlyError(e)));
      }
    }
  }, [pushToast, refreshTransfers]);

  // C6/R34：OutcomeUnknown 重新核实——只有 journal verified 证据能翻成功，
  // 否则保持未知（不自动重发/覆盖/清理）
  const verifyOutcome = useCallback(async (id: string) => {
    try {
      await invoke("verify_transfer_outcome", { id });
      void refreshTransfers();
    } catch (e) {
      pushToast("err", t("核实失败：{0}", friendlyError(e)));
    }
  }, [pushToast, refreshTransfers]);

  // C5/R35 §364：失败重试——创建新任务重新校验连接/源/冲突（不携带覆盖授权）；
  // OutcomeUnknown 结构化拒绝——通用重试绝不作为核实替代（§374）
  const retryTransfer = useCallback(async (id: string) => {
    try {
      await invoke("retry_transfer", { id });
      void refreshTransfers();
    } catch (e) {
      const kind = (e as { kind?: string })?.kind;
      pushToast("err", kind === "invalid_transfer_state"
        ? t("该任务不可重试：结果未知请先「重新核实」")
        : t("重试失败：{0}", friendlyError(e)));
    }
  }, [pushToast, refreshTransfers]);

  // R35 S08「定位」：下载=访达显示本地目标；上传=文件面板导航到目标目录
  //（仅目标会话=当前会话时；跨会话定位不静默改道）
  const locateTransfer = useCallback(async (card: TransferCard) => {
    if (card.kind === "Download") {
      try {
        await invoke("reveal_path", { path: card.local });
      } catch (e) {
        pushToast("err", t("定位失败：{0}", friendlyError(e)));
      }
      return;
    }
    if (card.sid && card.sid === sidRef.current) {
      setRightPanel("files");
      const dir = parentPath(card.remote) || "/";
      void navigateTo(dir);
    } else {
      pushToast("err", t("目标在其他会话——切换到对应会话后可定位"));
    }
  }, [pushToast]);

  // 「立即打开」：系统默认程序打开下载完成的本地文件（与「定位」同源校验——
  // 后端只开已存在的路径；无关联扩展名由系统「打开方式」兜底，前端不预判扩展名）
  const openTransfer = useCallback(async (card: TransferCard) => {
    try {
      await invoke("open_path", { path: card.local });
    } catch (e) {
      pushToast("err", t("打开失败：{0}", friendlyError(e)));
    }
  }, [pushToast]);

  // 拖拽上传：目标目录优先取远程文件区正在浏览的目录（T41），否则现场简报 cwd。
  // 先挂 pending 卡占位，拿到真实 TransferHandle 后换 id（终态对账按真实 id 匹配审计）。
  // pending 卡 id 序号（R31）：同毫秒批量发起多张卡时防 id 碰撞
  // R33 §354：sid 可显式指定——确认卡路径下目标会话在拖放开始时固定，不取聚焦 sid
  const pendingSeqRef = useRef(0);
  // #44：首次传输不能只有传输抽屉里的字节数在动——用户不知道「已经开始了」。
  // 300ms 内合批（批量上传/下载逐文件调用，逐个弹会刷屏）→ 一次提示带「查看进度」
  // 动作直开传输抽屉，不必先去状态栏找计数。R35 的「不自动展开抽屉」仍成立：
  // 这只是可点忽略的 toast，不抢视图。
  const startNoticeRef = useRef<{ kind: "Upload" | "Download" | ""; names: string[]; timer: number | null; toastId: number | null }>({
    kind: "", names: [], timer: null, toastId: null,
  });
  // 已发开始提示的传输 id（真 handle）。传输一落终态就按 id 撤下开始提示——同一笔
  // 不必留两条 toast（完成提示带的动作更该被点到）；同时取消未到点的合批定时器，
  // 免得「传输比 300ms 还快完成」时开始提示在完成之后才冒出来。
  const startNoticeIdsRef = useRef<Set<string>>(new Set());
  const clearStartNotice = useCallback(() => {
    const b = startNoticeRef.current;
    if (b.timer !== null) { window.clearTimeout(b.timer); b.timer = null; }
    b.kind = ""; b.names = [];
    if (b.toastId === null) return;
    const id = b.toastId;
    b.toastId = null;
    setToasts((cur) => cur.filter((t) => t.id !== id));
  }, []);
  const noticeTransferStart = useCallback((kind: "Upload" | "Download", name: string, id?: string) => {
    const b = startNoticeRef.current;
    if (id) startNoticeIdsRef.current.add(id);
    if (b.timer !== null) window.clearTimeout(b.timer);
    if (b.kind !== kind) { b.kind = kind; b.names = []; }
    b.names.push(name);
    b.timer = window.setTimeout(() => {
      const n = b.names.length;
      const text = b.kind === "Upload"
        ? (n === 1 ? t("开始上传：{0}", b.names[0]) : t("开始上传 {0} 个文件", n))
        : (n === 1 ? t("开始下载：{0}", b.names[0]) : t("开始下载 {0} 个文件", n));
      b.toastId = pushToast("info", text, {
        label: t("查看进度"),
        title: t("打开传输队列查看进度"),
        run: () => setQueueOpen(true),
      });
      b.kind = ""; b.names = []; b.timer = null;
    }, 300);
  }, [pushToast]);
  const startUploads = useCallback(async (paths: string[], destDir?: string, sid?: string) => {
    const s = sid ?? sidRef.current;
    const cwd = destDir ?? (s ? sessionCwdRef.current : undefined);
    for (const p of paths) {
      const name = pathBasename(p);
      const tempId = `pending-${Date.now()}-${++pendingSeqRef.current}-${name}`;
      if (!s) {
        upsertTransfer({ id: tempId, kind: "Upload", name, remote: "—", local: p, status: "failed", error: t("未接入会话——先连接并聚焦一台主机再拖入文件") });
        continue;
      }
      if (!cwd) {
        upsertTransfer({ id: tempId, kind: "Upload", name, remote: "—", local: p, status: "failed", error: t("无法确定远程目录（shell 集成未上报 cwd），未上传") });
        continue;
      }
      const remote = joinPath(cwd, name);
      upsertTransfer({ id: tempId, kind: "Upload", name, remote, local: p, status: "running" });
      try {
        const h = await invoke("upload_file", { sid: s, local: p, remote });
        // transfer-event 可能在 invoke 返回前已写入真实 id：已存在则直接移除占位卡，避免重复 key 与僵尸行
        setTransfers((cur) => cur.some((x) => x.id === h.id)
          ? cur.filter((c) => c.id !== tempId)
          : cur.map((c) => (c.id === tempId ? { ...c, id: h.id, remote: h.remote, local: h.local } : c)));
        noticeTransferStart("Upload", name, h.id);
      } catch (e) {
        setTransfers((cur) => cur.map((c) => (c.id === tempId ? { ...c, status: "failed", error: friendlyError(e) } : c)));
      }
    }
  }, [upsertTransfer, noticeTransferStart]);

  // R33 §356：下载目录落库（blob transfers 域，串行化链防交错丢更新；同值不重写）
  const persistDownloadDir = useCallback((dir: string) => {
    if (downloadDirRef.current === dir) return;
    downloadDirRef.current = dir;
    wsWriteChain.current = wsWriteChain.current
      .then(() => invoke("get_workspace"))
      .then((ws) => invoke("set_workspace", { ws: { ...ws, transfers: { download_dir: dir } } }))
      .catch(() => {});
  }, []);

  // 下载：远端绝对路径 → 本地。§356 目标=上次下载目录/同名文件（首次=null→核心落
  // 系统 Downloads）；另存为走原生保存对话框（取消=不建卡不传输），确认后记忆其目录。
  // 卡片显示完整本地目标（handle 回填的 h.local），不以文件名相同推断成功。
  // 二十一轮：另存为模式开启时（sftpSaveAs），除显式 saveAs:false 的路径外全部
  // 弹对话框——模式是入口级默认，右键「另存为…」（saveAs:true）不受影响。
  // 0.10.0 轮：批量下载（下载所选多选）由调用方先选好目录、经 opts.local 直给——
  // 一次目录选择器替代逐文件保存框，文件名沿用远端原名。
  const downloadRemote = useCallback(async (rp: string, opts?: { saveAs?: boolean; local?: string; sid?: string }) => {
    const s = opts?.sid ?? sidRef.current;
    if (!s || !rp) return;
    const name = pathBasename(rp);
    const saveAs = opts?.saveAs ?? sftpSaveAs;
    let local: string | null = null;
    if (opts?.local) {
      local = opts.local;
      const dir = parentPath(local);
      if (dir) persistDownloadDir(dir);
    } else if (saveAs) {
      try {
        const picked = await invoke("pick_save_file", { defaultName: name, defaultDir: downloadDirRef.current });
        if (!picked) return; // 用户取消——不发起传输
        local = picked;
        const dir = parentPath(local);
        if (dir) persistDownloadDir(dir);
      } catch (e) {
        pushToast("err", t("另存为失败：{0}", friendlyError(e)));
        return;
      }
    } else if (downloadDirRef.current) {
      local = joinPath(downloadDirRef.current, name);
    }
    const tempId = `pending-dl-${Date.now()}-${++pendingSeqRef.current}`;
    upsertTransfer({ id: tempId, kind: "Download", name, remote: rp, local: local ?? "…", status: "running" });
    try {
      const h = await invoke("download_file", { sid: s, remote: rp, local });
      setTransfers((cur) => cur.some((x) => x.id === h.id)
        ? cur.filter((c) => c.id !== tempId)
        : cur.map((c) => (c.id === tempId ? { ...c, id: h.id, remote: h.remote, local: h.local } : c)));
      noticeTransferStart("Download", name, h.id);
    } catch (e) {
      setTransfers((cur) => cur.map((c) => (c.id === tempId ? { ...c, status: "failed", error: friendlyError(e) } : c)));
    }
  }, [upsertTransfer, persistDownloadDir, pushToast, sftpSaveAs, noticeTransferStart]);

  const startDownload = async () => {
    const rp = downloadPath.trim();
    if (!rp) return;
    setDownloadPath("");
    await downloadRemote(rp);
  };

  // ---- 远程文件浏览器（T41 FR-7；C4 R30 路径/元数据/过期响应保护）----
  // C02 请求代际：同会话内快速连续导航（输入连击回车/父目录+刷新竞速）时，
  // 晚到的旧响应不得覆盖新路径——仅按 sid 判别不够（同会话内无 sid 变化），补代际
  const sftpGenRef = useRef(0);
  useLayoutEffect(() => { sftpPathRef.current = sftpPath; }, [sftpPath]);
  const loadDir = useCallback(async (p: string, generation?: number): Promise<boolean> => {
    const s = sidRef.current;
    if (!s || !p.trim()) return false;
    const gen = generation ?? ++sftpGenRef.current;
    setSftpLoading(true); setSftpErr(null);
    try {
      const es = await invoke("sftp_list", { sid: s, path: p.trim() });
      if (sidRef.current !== s || sftpGenRef.current !== gen) return false; // 过期结果丢弃（H1/C02）
      setSftpEntries(es);
      if (sftpPathRef.current !== p.trim()) {
        // 换目录 = 换选择域：选择/光标随目录走，不跨目录保留（恢复面按会话快照承担）
        setSftpSel(new Set()); sftpAnchorRef.current = null; setSftpCursorName(null);
      } else {
        // 刷新后已消失的文件不再参与选择或后续操作。
        const names = new Set(es.map(e => e.name));
        setSftpSel(prev => new Set([...prev].filter(name => names.has(name))));
        setSftpCursorName(prev => prev && names.has(prev) ? prev : null);
        if (sftpAnchorRef.current && !names.has(sftpAnchorRef.current)) sftpAnchorRef.current = null;
      }
      setSftpPath(p.trim());
      setSftpPathInput(p.trim());
      return true;
    } catch (e) {
      if (sidRef.current === s && sftpGenRef.current === gen) {
        setSftpErr(friendlyError(e));
        // 列表清空（审查二轮 UX2-10②）：错误条与旧目录列表同屏会被误读为当前
        // 目录内容——导航失败诚实清场；面包屑/路径不动（用户仍在原目录语境）
        setSftpEntries([]);
        setSftpSel(new Set()); sftpAnchorRef.current = null; setSftpCursorName(null);
      }
      return false;
    } finally {
      if (sidRef.current === s && sftpGenRef.current === gen) setSftpLoading(false);
    }
  }, []);

  // C4（§352）：手动路径导航先规范化（canonical path）再列目录——前端不猜路径，
  // 不存在/权限不足按后端可区别错误如实呈现。
  // R31：成功换路径记入「返回」栈并清「前进」栈（刷新/首载不走这里，不入栈）
  const navigateTo = useCallback(async (p: string): Promise<boolean> => {
    const s = sidRef.current;
    if (!s || !p.trim()) return false;
    const from = sftpPathRef.current;
    const genAtStart = ++sftpGenRef.current;
    try {
      const r = await invoke("sftp_resolve_path", { sid: s, path: p.trim() });
      if (sidRef.current !== s || sftpGenRef.current !== genAtStart) return false;
      const ok = await loadDir(r.canonical, genAtStart);
      if (ok && r.canonical !== from && sidRef.current === s) {
        setSftpHist((h) => from ? [...h.slice(-49), from] : h);
        setSftpFwd([]);
      }
      return ok;
    } catch (e) {
      // rev-r30 中-1：迟到失败响应不得写入已切换会话的浏览器（与 loadDir 同纪律）；
      // rev-r31 低-6：补代际守卫——重叠导航下晚到的 resolve 错误不得挂到新路径横幅
      if (sidRef.current === s && sftpGenRef.current === genAtStart) {
        setSftpErr(friendlyError(e));
        // 同 loadDir（审查二轮 UX2-10②）：resolve 失败同样清列表，不给「错误条
        // + 旧目录内容」的误读同屏
        setSftpEntries([]);
        setSftpLoading(false);
        setSftpSel(new Set()); sftpAnchorRef.current = null; setSftpCursorName(null);
      }
      return false;
    }
  }, [loadDir]);

  // 链接回调按会话保持稳定，避免无关状态变化让所有历史回合重新解析 ANSI。
  const openStreamUrl = useCallback((url: string) => {
    if (sid) openLinkRef.current(sid, url, true);
  }, [sid]);
  const openStreamPath = useCallback((raw: string) => {
    if (!sid || sid !== sidRef.current) return;
    if (!raw.startsWith("/") || /\.[^/]+$|:\d+$|#L\d+$/i.test(raw)) {
      openLinkRef.current(sid, raw, false);
      return;
    }
    const path = raw.replace(/\/+$/, "") || "/";
    void invoke("sftp_stat", { sid, path }).then(st => {
      if (sid !== sidRef.current) return;
      if (!st.is_dir) return openLinkRef.current(sid, raw, false);
      setRightPanel("files");
      void navigateTo(path);
    }).catch(() => {
      if (sid !== sidRef.current) return;
      setRightPanel("files");
      void navigateTo(path.slice(0, path.lastIndexOf("/")) || "/");
    });
  }, [sid, navigateTo]);

  // R31 §350 返回/前进：栈内存的是已访问 canonical 路径，直接 loadDir（不再入栈）。
  // 只在目标加载成功时提交历史。失败、切会话和被新导航取代都不消费栈。
  const sftpGoBack = useCallback(async () => {
    if (!sftpHist.length) return;
    const from = sftpPathRef.current;
    const target = sftpHist[sftpHist.length - 1];
    if (!await loadDir(target)) return;
    setSftpHist((h) => h.slice(0, -1));
    if (from) setSftpFwd((f) => [...f.slice(-49), from]);
  }, [sftpHist, loadDir]);
  const sftpGoFwd = useCallback(async () => {
    if (!sftpFwd.length) return;
    const from = sftpPathRef.current;
    const target = sftpFwd[sftpFwd.length - 1];
    if (!await loadDir(target)) return;
    setSftpFwd((f) => f.slice(0, -1));
    if (from) setSftpHist((h) => [...h.slice(-49), from]);
  }, [sftpFwd, loadDir]);

  // C4：符号链接点击——stat 探明目标（is_dir 为跟随语义）再决定进入/下载；
  // 悬空链接 stat 的 canonical 为 null 但 is_dir 仍可得，失败如实报错不猜。
  // 双击/Enter 同语义（activate）；进目录走 navigateTo（入返回栈）
  const openSymlink = useCallback(async (e: DirEntryS) => {
    const s = sidRef.current;
    if (!s || !sftpPath) return;
    const full = joinPath(sftpPath, e.name);
    try {
      const st = await invoke("sftp_stat", { sid: s, path: full });
      if (sidRef.current !== s) return;
      if (st.is_dir) await navigateTo(full);
      else await downloadRemote(full);
    } catch (err) {
      if (sidRef.current === s) setSftpErr(friendlyError(err));
    }
  }, [sftpPath, navigateTo, downloadRemote]);

  // R31 §348 按会话保存浏览状态：切走存快照、切回恢复（路径/条目/错误/选择/历史）；
  // 无快照的新会话清空待命，§348 首载链照常。会话关闭由下方 prune 清快照。
  const sftpFirstSidRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const prev = sftpPrevSidRef.current;
    if (prev && prev !== sid) {
      sftpSavedRef.current.set(prev, {
        path: sftpPath, entries: sftpEntries, err: sftpErr,
        sel: [...sftpSel], hist: sftpHist, fwd: sftpFwd, anchor: sftpAnchorRef.current,
        filter: sftpFilter, cursor: sftpCursorName, editPath: sftpEditPath,
        pathInput: sftpPathInput, byPathOpen, downloadPath,
      });
    }
    sftpPrevSidRef.current = sid;
    // 作废在途响应：恢复快照后，旧会话晚到的 loadDir 不得覆盖恢复态
    //（gen 全局递增即可使 sid+gen 双守卫拒绝一切在途结果）
    sftpGenRef.current++;
    setSftpMenu(null);
    // 在途响应被作废时其 finally 不再清 loading——切会话统一复位，防骨架卡死
    setSftpLoading(false);
    const saved = sid ? sftpSavedRef.current.get(sid) : undefined;
    if (saved) {
      setSftpPath(saved.path); setSftpPathInput(saved.pathInput); setSftpEntries(saved.entries);
      setSftpErr(saved.err); setSftpSel(new Set(saved.sel)); setSftpHist(saved.hist); setSftpFwd(saved.fwd);
      sftpAnchorRef.current = saved.anchor;
    } else {
      setSftpEntries(null); setSftpErr(null); setSftpSel(new Set()); setSftpHist([]); setSftpFwd([]);
      sftpAnchorRef.current = null;
      // rev-r31 低-5：无快照的新会话同样清路径——面包屑短暂显示上一会话路径是残留
      setSftpPath(""); setSftpPathInput("");
      setSessionCwd(null);
    }
    setSftpCursorName(saved?.cursor ?? null);
    setSftpFilter(saved?.filter ?? "");
    setSftpEditPath(saved?.editPath ?? false);
    setByPathOpen(saved?.byPathOpen ?? false);
    setDownloadPath(saved?.downloadPath ?? "");
    sftpFirstSidRef.current = saved?.entries != null ? sid : null;
    // 快照读取只在切会话时刻发生——依赖刻意收窄（同既有 H1 纪律）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);
  // 会话关闭：清该会话快照（不残留死会话浏览态）
  const sftpAliveKey = sessions.map((x) => x.id).join("\u0001");
  useEffect(() => {
    const alive = new Set(sftpAliveKey ? sftpAliveKey.split("\u0001") : []);
    for (const k of [...sftpSavedRef.current.keys()]) if (!alive.has(k)) sftpSavedRef.current.delete(k);
  }, [sftpAliveKey]);
  // §348 首次打开链：本次连接可信 cwd → SFTP 初始目录（resolve null）→ 手动输入。
  // session_cwd 到达（cwd 可用性已知）才起链；每会话一次（有快照恢复的会话不再首载——
  // 恢复的位置优先），后续浏览位置不回跳。
  useEffect(() => {
    if (rightPanel !== "files" || !sid || sftpFirstSidRef.current === sid || !sessionCwd || sessionCwd.sid !== sid) return;
    sftpFirstSidRef.current = sid;
    void (async () => {
      if (sessionCwd.cwd) {
        // 首载也走 resolve，避免把未经后端确认的 shell cwd 直接当成 SFTP 浏览面。
        // Windows 本机会话会在这里得到 `\\?\C:\…` 的规范路径。
        const pending = navigateTo(sessionCwd.cwd);
        const gen = sftpGenRef.current;
        const ok = await pending;
        if (ok || sidRef.current !== sid || sftpGenRef.current !== gen) return;
      }
      const gen = ++sftpGenRef.current;
      try {
        const r = await invoke("sftp_resolve_path", { sid, path: null });
        if (sidRef.current !== sid || sftpGenRef.current !== gen) return;
        await loadDir(r.canonical, gen);
      } catch (e) {
        if (sidRef.current === sid && sftpGenRef.current === gen) setSftpErr(friendlyError(e));
      }
    })();
  }, [rightPanel, sid, sessionCwd, loadDir, navigateTo]);

  // R31 §350 显示列表：隐藏项过滤 + 名称筛选 + 排序（目录恒在前；
  // 未知大小/时间恒排后且不参与方向翻转——不以 0 冒充，§352）
  const sftpShown = useMemo(() => {
    if (!sftpEntries) return [] as DirEntryS[];
    const q = sftpFilter.trim().toLowerCase();
    const rows = sftpEntries.filter((e) =>
      (sftpShowHidden || !(e.hidden || e.name.startsWith(".")))
      && (!q || e.name.toLowerCase().includes(q)));
    const nameCmp = (a: DirEntryS, b: DirEntryS) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    const dir = sftpSort.dir;
    const cmp = (a: DirEntryS, b: DirEntryS): number => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      if (sftpSort.key === "name") return dir * nameCmp(a, b);
      const av = sftpSort.key === "size" ? a.size : a.mtime;
      const bv = sftpSort.key === "size" ? b.size : b.mtime;
      if (av == null && bv == null) return nameCmp(a, b);
      if (av == null) return 1;
      if (bv == null) return -1;
      return dir * (av - bv) || nameCmp(a, b);
    };
    return rows.slice().sort(cmp);
  }, [sftpEntries, sftpFilter, sftpShowHidden, sftpSort]);
  const sftpCursor = useMemo(() => sftpCursorName == null ? -1 :
    sftpShown.findIndex(entry => entry.name === sftpCursorName), [sftpShown, sftpCursorName]);
  // R31 §350 选择：单击选中、⌘/Ctrl 切换、Shift 范围（锚点行）；多选下载只取文件，
  // 目录/特殊文件给明确信息（§350「目录下载给明确信息」——不静默跳过）
  const sftpRowClick = useCallback((e: DirEntryS, idx: number, ev: React.MouseEvent) => {
    if (ev.shiftKey && sftpAnchorRef.current) {
      const ai = sftpShown.findIndex((x) => x.name === sftpAnchorRef.current);
      const lo = ai < 0 ? idx : Math.min(ai, idx);
      const hi = ai < 0 ? idx : Math.max(ai, idx);
      setSftpSel(new Set(sftpShown.slice(lo, hi + 1).map((x) => x.name)));
    } else if (ev.metaKey || ev.ctrlKey) {
      setSftpSel((prev) => { const n = new Set(prev); if (n.has(e.name)) n.delete(e.name); else n.add(e.name); return n; });
      sftpAnchorRef.current = e.name;
    } else {
      setSftpSel(new Set([e.name]));
      sftpAnchorRef.current = e.name;
    }
    setSftpCursorName(e.name);
    sftpListRef.current?.focus({ preventScroll: true });
  }, [sftpShown]);
  const sftpActivate = useCallback((e: DirEntryS, at?: { x: number; y: number }) => {
    if (!sessionOnline) return;
    // Enter/双击激活：目录进入、链接探明（R30 语义）、文件弹可用动作（不直接执行 §350）
    if (e.is_dir) void navigateTo(joinPath(sftpPathRef.current, e.name));
    else if (e.kind === "symlink") void openSymlink(e);
    else if (at) setSftpMenu({ source: sidRef.current, dir: sftpPathRef.current, generation: sftpGenRef.current, name: e.name, x: at.x, y: at.y, isDir: e.is_dir, kind: e.kind });
  }, [navigateTo, openSymlink, sessionOnline]);
  // #29：右键任意条目开同一动作菜单（含目录——重命名/删除对目录同样可用）。
  // 双击语义不变（目录进入/链接探明/文件弹菜单），右键只是多一条入口。
  const sftpContextMenu = useCallback((e: DirEntryS, ev: React.MouseEvent | React.PointerEvent) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (!sessionOnline) return;
    setSftpMenu({ source: sidRef.current, dir: sftpPathRef.current, generation: sftpGenRef.current, name: e.name, x: ev.clientX, y: ev.clientY, isDir: e.is_dir, kind: e.kind });
  }, [sessionOnline]);
  useEffect(() => { if (!sessionOnline) setSftpMenu(null); }, [sessionOnline]);
  const downloadBatch = useCallback(async (s: string, targets: string[], active: () => boolean = () => true) => {
    // 0.10.0 轮：另存为模式下批量（>1 个文件）只弹**一次目录选择器**——用户反馈
    // 「每个文件都要选保存太繁」。取消=整批不发起；单文件仍走逐文件另存（可改名）。
    // 模式关时维持既有语义：直接落上次下载目录，零对话框。
    let batchDir: string | null = null;
    if (sftpSaveAs && targets.length > 1) {
      try {
        batchDir = await invoke("pick_save_dir", { defaultDir: downloadDirRef.current });
      } catch (e) {
        pushToast("err", t("选择目录失败：{0}", friendlyError(e)));
        return false;
      }
      if (!batchDir) return false; // 用户取消——整批不发起
    }
    for (const target of targets) {
      if (!active()) return false;
      await downloadRemote(target, { sid: s, local: batchDir ? joinPath(batchDir, pathBasename(target)) : undefined });
    }
    return true;
  }, [downloadRemote, pushToast, sftpSaveAs]);
  const sftpDownloadSelected = useCallback(async () => {
    const s = sidRef.current;
    if (!s || !sftpEntries || sftpSel.size === 0) return;
    const byName = new Map(sftpEntries.map((e) => [e.name, e]));
    let skippedDirs = 0, skippedOther = 0;
    const targets: string[] = [];
    for (const n of sftpSel) {
      const e = byName.get(n);
      if (!e) continue;
      if (e.is_dir) skippedDirs++;
      else if (e.kind === "other") skippedOther++;
      else targets.push(joinPath(sftpPathRef.current, n));
    }
    if (!await downloadBatch(s, targets)) return;
    if (skippedDirs > 0 || skippedOther > 0) {
      const parts: string[] = [];
      if (skippedDirs > 0) parts.push(t("{0} 个目录", skippedDirs));
      if (skippedOther > 0) parts.push(t("{0} 个特殊文件", skippedOther));
      pushToast("info", targets.length > 0
        ? t("已开始下载 {0} 个文件；{1}不支持直接下载", targets.length, parts.join(t("、")))
        : t("{0}不支持直接下载——请进入目录选择其中的文件", parts.join(t("、"))));
    }
  }, [sftpEntries, sftpSel, downloadBatch, pushToast]);

  // R31 §350 键盘导航：列表容器获焦后方向键移动光标、Home/End 跳端、Enter 激活
  //（目录进入/文件动作菜单）、Space 切换选中；不与筛选输入抢键（各自 onKeyDown 独立）
  const sftpListRef = useRef<HTMLDivElement | null>(null);
  const sftpListKey = (ev: React.KeyboardEvent) => {
    if (ev.target !== ev.currentTarget || isImeComposing(ev)) return;
    const n = sftpShown.length;
    if (!n) return;
    const cur = sftpCursor;
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(ev.key)) {
      ev.preventDefault();
      const next = ev.key === "Home" ? 0 : ev.key === "End" ? n - 1
        : ev.key === "ArrowDown" ? Math.min(n - 1, cur + 1) : Math.max(0, cur - 1);
      if (ev.shiftKey) {
        const anchor = sftpShown.findIndex(row => row.name === sftpAnchorRef.current);
        const start = anchor >= 0 ? anchor : Math.max(0, cur);
        sftpAnchorRef.current = sftpShown[start].name;
        setSftpSel(new Set(sftpShown.slice(Math.min(start, next), Math.max(start, next) + 1).map(row => row.name)));
      } else sftpAnchorRef.current = sftpShown[next].name;
      setSftpCursorName(sftpShown[next].name);
    }
    else if (ev.key === "Enter") {
      if (cur < 0 || cur >= n) return;
      ev.preventDefault();
      const el = sftpListRef.current?.querySelector<HTMLElement>(`[data-idx="${cur}"]`);
      const r = el?.getBoundingClientRect();
      sftpActivate(sftpShown[cur], r ? { x: r.left + 60, y: r.bottom + 2 } : undefined);
    } else if (ev.key === " ") {
      if (cur < 0 || cur >= n) return;
      ev.preventDefault();
      const name = sftpShown[cur].name;
      setSftpSel((prev) => { const x = new Set(prev); if (x.has(name)) x.delete(name); else x.add(name); return x; });
      sftpAnchorRef.current = name;
    }
  };
  useEffect(() => {
    if (sftpCursor < 0) return;
    sftpListRef.current?.querySelector(`[data-idx="${sftpCursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sftpCursor]);
  // 面包屑溢出时滚到末端（当前目录可见）。vis-r31 低发现：窄窗载入时滚末端与面板
  // 宽度落定有一帧竞态（effect 跑在收窄前 no-op，此后无人重滚、当前段被裁）——
  // 滚动同时挂到宽度观察器，宽度落定/变化即重滚
  const sftpCrumbsRef = useRef<HTMLDivElement | null>(null);
  const sftpScrollCrumbs = useCallback(() => {
    const el = sftpCrumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, []);
  useEffect(() => { sftpScrollCrumbs(); }, [sftpPath, sftpEditPath, sftpScrollCrumbs]);
  // 面板宽度跟随（§350 窄面板依次收起）：≤300 只留名称，≤340 收时间，其余全列
  const sftpWrapRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = sftpWrapRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => { setSftpListW(el.clientWidth); sftpScrollCrumbs(); });
    ro.observe(el);
    setSftpListW(el.clientWidth);
    return () => ro.disconnect();
  }, [rightPanel, sftpScrollCrumbs]);
  // 文件动作菜单（双击/Enter 文件→可用动作，不直接执行 §350）：点外/Esc 关；
  // rev-r31 低-7：打开即移焦入菜单（键盘 Enter 激活路径可达；Esc 即关）
  const sftpProjectActions = () => {
    if (!sftpMenu || isMobilePlatform() || current?.kind !== "ssh" || current.state !== "Connected" ||
        sftpLoading || sftpErr || splitPanes) return {};
    const { source, dir, generation, name, kind, isDir } = sftpMenu;
    const path = joinPath(dir, name);
    const valid = () => {
      if (!source || source !== sidRef.current || source !== current.id || source !== sftpPrevSidRef.current ||
          dir !== sftpPathRef.current || generation !== sftpGenRef.current ||
          !sftpEntries?.some(e => e.name === name && e.kind === kind && e.is_dir === isDir) ||
          !path.startsWith("/") || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(path)) {
        pushToast("info", t("无法核实远端路径，请重新选择。"));
        return false;
      }
      return true;
    };
    const reference = projects.files.reference(path);
    return {
      onPreviewFile: !isDir && kind !== "symlink" ? () => {
        if (valid()) openLinkRef.current(current.id, path, false);
      } : undefined,
      onDraftPath: draftPad.appendPath ? () => { if (valid()) draftPad.appendPath?.(path); } : undefined,
      onProject: isDir && kind !== "symlink" ? () => { if (valid()) projects.files.fromFolder(path); } : undefined,
      reference: reference && { ...reference, valid },
    };
  };
  const sftpMenuRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!sftpMenu) return;
    // 记住打开前的焦点（列表行/文件格）：菜单卸载后还给原处。此前 Esc 关闭焦点
    // 落到 body，方向键/Enter 全断，用户要重新 Tab 一整圈回列表。
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    sftpMenuRef.current?.querySelector("button")?.focus();
    const onDown = (e: MouseEvent) => { if (!sftpMenuRef.current?.contains(e.target as Node)) setSftpMenu(null); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setSftpMenu(null); };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey);
      if (opener && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [sftpMenu]);

  // ---- 端口转发（T42 FR-8；已拆出 hooks/use-forwards.ts）----
  const {
    forwards,
    fwdKind, setFwdKind,
    fwdPort, setFwdPort,
    fwdLAddr, setFwdLAddr,
    fwdHost, setFwdHost,
    fwdTPort, setFwdTPort,
    fwdBusy,
    fwdExposeAck, setFwdExposeAck,
    fwdFieldErr, setFwdFieldErr,
    fwdStopping,
    fwdStopErr,
    fwdErrA11y,
    addForward,
    stopForward, refreshForwards,
  } = useForwards(sid, sidRef, pushToast);
  const presets = useForwardPresets(sid, sessions, hosts, endpoints, pushToast, refreshForwards);

  // C5（R32）传输对账（替代旧 800ms 审计猜测轮询——「完成/取消不靠审计猜测」）：
  // 真实环境 = transfer-event 即时推送 + 挂载时 list_transfers 全量对账；
  // demo = 800ms 轮询 list_transfers（模拟事件通道的双路镜像，session-state 同工艺）
  useEffect(() => {
    if (!inTauri) return;
    const unEvent = tauriListen(
      listen<TransferTask>("transfer-event", (e) => applyTransferTask(e.payload)),
    );
    const unResync = tauriListen(
      listen<number>("transfer-resync", () => { void refreshTransfers(); }),
    );
    void refreshTransfers();
    return () => {
      unEvent();
      unResync();
    };
  }, [inTauri, applyTransferTask, refreshTransfers]);
  useEffect(() => {
    if (inTauri) return;
    const t = setInterval(() => void refreshTransfers(), 800);
    return () => clearInterval(t);
  }, [inTauri, refreshTransfers]);

  // 传输终态 toast（§六）：从任意非终态（queued/running/committing/awaiting/cancelling）
  // 迁移到 done/failed/unknown 时通知；卡片本身仍常显，即时失败（prev=undefined）有卡可见不重复 toast；
  // 取消是用户主动动作不打扰。上传落盘到当前正在浏览的目录时自动刷新文件面板。
  const prevTransferStatus = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    let shouldRefreshDir = false;
    for (const tv of transfers) {
      const prev = prevTransferStatus.current.get(tv.id);
      const wasActive = prev === "queued" || prev === "running" || prev === "committing"
        || prev === "awaiting" || prev === "cancelling";
      // 终态先撤开始提示（#44）：完成/失败 toast 取代「开始上传/下载」，两条不叠。
      // 只认登记过的 id——旧卡早已终态，不能让新发起的那笔被误撤。
      if ((tv.status === "done" || tv.status === "failed" || tv.status === "cancelled"
        || tv.status === "skipped" || tv.status === "interrupted" || tv.status === "unknown")
        && startNoticeIdsRef.current.delete(tv.id)) clearStartNotice();
      if (wasActive && tv.status === "done") {
        const action = tv.kind === "Download" && !tv.local.startsWith("pending") && tv.local !== "…"
          ? { label: t("打开所在文件夹"), title: t("在文件管理器中显示下载的文件"), run: () => { void locateTransfer(tv); } }
          : tv.kind === "Upload" && tv.sid && tv.sid === sidRef.current
            ? { label: t("查看文件"), title: t("在文件面板打开目标目录"), run: () => { void locateTransfer(tv); } }
            : undefined;
        pushToast("ok", t("传输完成：{0}", tv.name), action);
        if (tv.kind === "Upload" && tv.sid === sidRef.current && rightPanelRef.current === "files" && sftpPathRef.current) {
          const uploadedDir = parentPath(tv.remote);
          if (uploadedDir && trimPathEnd(uploadedDir) === trimPathEnd(sftpPathRef.current)) {
            shouldRefreshDir = true;
          }
        }
      }
      if (wasActive && tv.status === "failed") {
        pushToast("err", t("传输失败：{0}——{1}", tv.name, tv.error ?? t("未知错误")));
      }
      if (wasActive && tv.status === "unknown") {
        pushToast("err", t("传输结果未知：{0}——请打开传输队列核实", tv.name), {
          label: t("查看队列"),
          title: t("打开传输队列核实结果"),
          run: () => setQueueOpen(true),
        });
      }
      prevTransferStatus.current.set(tv.id, tv.status);
    }
    if (shouldRefreshDir && sftpPathRef.current) {
      void loadDir(sftpPathRef.current);
    }
  }, [transfers, pushToast, locateTransfer, clearStartNotice, loadDir]);

  // R33 §354 拖放落点分区：文件面板落点=直接上传到正在浏览的目录（不确认）；
  // 其余落点（终端等）=目标确认卡。物理像素→逻辑像素后与面板实测矩形求交，
  // 面板分区仅在面板开着且显示文件页时存在。demo 域经 window.__demoDrop 走同一逻辑。
  // 面板开合/浏览路径经 ref 读取（探针实证 300ms 窗内 hook 重注册竞态——闭包捕获
  // 旧 rightPanel 会借到已关闭面板的路径，违 §354）——同源判别用 ref 不用闭包
  const taskPanelRef = useRef<HTMLElement | null>(null);
  const rightPanelRef = useRef<null | "files" | "forwards" | "blocks">(null);
  useEffect(() => { rightPanelRef.current = rightPanel; }, [rightPanel]);
  const beginDropUploads = useCallback((paths: string[], pos?: { x: number; y: number }) => {
    if (!paths.length) return;
    const s = sidRef.current;
    if (!s) {
      // 失败卡躺在默认关闭的传输抽屉里，落地瞬间没有可见反馈——用户会以为已上传
      pushToast("err", t("没有活动会话——先连接主机，再拖文件上传"));
      void startUploads(paths, undefined);
      return;
    }
    const activeSession = sessionsRef.current.find((x) => x.id === s);
    if (activeSession && activeSession.state !== "Connected") {
      pushToast("err", t("当前会话未连接，请先重连后再上传"));
      return;
    }
    const rp = rightPanelRef.current;
    let zone: "panel" | "term" = "term";
    if (pos && rp === "files") {
      const r = taskPanelRef.current?.getBoundingClientRect();
      if (r && pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom) zone = "panel";
    }
    // 面板打开且已定位具体浏览目录时直接上传；若面板尚未加载目录则退回确认卡，避免静默落到未知目录
    if (zone === "panel" && sftpPathRef.current) { void startUploads(paths, sftpPathRef.current, s); return; }
    // 可信目标=该会话 session_cwd（shell 集成上报，与定位钮同源）；不可信而面板可见
    // 且正在浏览 → 以浏览目录预填；不可见面板旧路径一律不借用（§354）——面板关闭时
    // 即使曾浏览过也不预填，留空必填
    const prefill = sessionCwdRef.current || (rp === "files" ? sftpPathRef.current : "") || "";
    setPendingDropDir(prefill);
    setPendingDropErr(null);
    setPendingDrop({ paths, sid: s });
  }, [startUploads, pushToast]);

  // 拖拽事件（Tauri drag-drop，浏览器演示模式无此通道）：enter/over 显示覆盖层，drop 分区
  useEffect(() => {
    if (!inTauri) return;
    let un: (() => void) | undefined;
    let dead = false;
    getCurrentWindow()
      .onDragDropEvent((ev: { payload: DragDropEvent }) => {
        const p = ev.payload;
        const zoneAt = (pos?: { x: number; y: number }): "term" | "panel" => {
          if (!pos || rightPanelRef.current !== "files") return "term";
          const r = taskPanelRef.current?.getBoundingClientRect();
          return r && pos.x >= r.left && pos.x <= r.right && pos.y >= r.top && pos.y <= r.bottom
            ? "panel" : "term";
        };
        if (p.type === "enter" || p.type === "over") {
          setDragOver(true);
          if ("position" in p && p.position) {
            const dpr = window.devicePixelRatio || 1;
            setDragZone(zoneAt({ x: p.position.x / dpr, y: p.position.y / dpr }));
          }
        } else if (p.type === "leave") setDragOver(false);
        else if (p.type === "drop") {
          setDragOver(false);
          // position 是物理像素（相对 webview 左上），CSS 矩形是逻辑像素——除以 dpr 再比
          const dpr = window.devicePixelRatio || 1;
          beginDropUploads(p.paths, { x: p.position.x / dpr, y: p.position.y / dpr });
        }
      })
      .then((f: () => void) => {
        if (dead) f();
        else un = f;
      });
    return () => {
      dead = true;
      un?.();
    };
  }, [beginDropUploads]);

  // demo 域拖放判别钩子：demo 无 OS 拖放通道，探针经 demo_drag_drop 预置路径+逻辑
  // 坐标，走与原生相同的分区/确认逻辑（坐标口径=逻辑像素，与 CSS 矩形同域）
  useEffect(() => {
    if (inTauri) return;
    (window as unknown as { __demoDrop?: (paths: string[], x?: number, y?: number) => void }).__demoDrop =
      (paths, x, y) => beginDropUploads(paths, x !== undefined && y !== undefined ? { x, y } : undefined);
    return () => { delete (window as unknown as { __demoDrop?: unknown }).__demoDrop; };
  }, [inTauri, beginDropUploads]);

  // 二十一轮：demo 域命令探针（__demoDrop 同族）——spec 预置 demo_pick_result 等
  // 判别钩子用；仅浏览器演示态存在，原生应用不暴露
  useEffect(() => {
    if (inTauri) return;
    (window as unknown as { __demoInvoke?: (cmd: string, args?: unknown) => Promise<unknown> }).__demoInvoke =
      (cmd, args) => (invoke as (c: string, a?: unknown) => Promise<unknown>)(cmd, args ?? {});
    // KI-148 同族：没点开过的会话归后端快照记账，spec 回拨它的「最近输出」要连后端记录一起拨
    (window as unknown as { __demoAgeOutput?: (sid: string, ms: number) => boolean }).__demoAgeOutput = demoAgeOutput;
    return () => {
      delete (window as unknown as { __demoInvoke?: unknown }).__demoInvoke;
      delete (window as unknown as { __demoAgeOutput?: unknown }).__demoAgeOutput;
    };
  }, [inTauri]);

  // §354 切标签使未确认的目标选择失效——不静默改投另一主机；目标会话关闭同理
  useEffect(() => {
    if (!pendingDrop) return;
    if (pendingDrop.sid === sid) return;
    setPendingDrop(null);
    pushToast("err", t("上传已取消：目标会话已切换"));
  }, [sid, pendingDrop, pushToast]);

  // 确认卡提交：目录必填（无可信 cwd 时不预填），确认时刻仍按拖放开始固定的会话上传。
  // 输入目录先 sftp_resolve_path 归一（相对路径/.. 按服务端语义解析，与 navigateTo
  // 同工艺）；解析失败=目录不可用——卡保持打开如实报错，不猜不投（rev-r33 低-2）
  const confirmDropUpload = useCallback(async () => {
    const pd = pendingDrop;
    if (!pd || dropConfirmBusyRef.current) return;
    const dir = pendingDropDir.trim();
    if (!dir) return;
    dropConfirmBusyRef.current = true;
    setPendingDropBusy(true);
    setPendingDropErr(null);
    try {
      const r = await invoke("sftp_resolve_path", { sid: pd.sid, path: dir });
      setPendingDrop(null);
      void startUploads(pd.paths, r.canonical, pd.sid);
    } catch (e) {
      setPendingDropErr(friendlyError(e));
    } finally {
      dropConfirmBusyRef.current = false;
      setPendingDropBusy(false);
    }
  }, [pendingDrop, pendingDropDir, startUploads]);

  // R33 §353 文件面板「上传」：原生文件选择器（多选）；目标=正在浏览的目录；
  // 取消=不发起。浏览器 demo 域由 pick_upload_files mock 承接同一命令面。
  const pickAndUpload = useCallback(async () => {
    const s = sidRef.current;
    if (!s || !sftpPath) { pushToast("err", t("先连接主机并进入一个目录再上传")); return; }
    try {
      const paths = await invoke("pick_upload_files");
      if (!paths.length) return;
      void startUploads(paths, sftpPath, s);
    } catch (e) {
      pushToast("err", t("打开文件选择器失败：{0}", friendlyError(e)));
    }
  }, [sftpPath, startUploads, pushToast]);

  // 十八轮：会话日志开关——后端 pump tap 落盘（后台输出不漏），路径经 toast 呈现
  const toggleSessionLog = async (s: SessionInfo) => {
    try {
      const r = await invoke("set_session_logging", { sid: s.id, enabled: !s.logging }) as string | null;
      setSessions((cur) => carrySessionsSnapAt(cur, cur.map((x) => (x.id === s.id ? { ...x, logging: !s.logging } : x))));
      if (r) pushToast("ok", t("已开始记录会话日志：{0}", r));
      else pushToast("info", t("已停止记录会话日志"));
    } catch (e) {
      pushToast("err", friendlyError(e));
    }
  };

  const openSessionLogFolder = async (sid: string) => {
    try {
      const p = await invoke("session_log_path", { sid }) as string | null;
      if (p) await invoke("reveal_path", { path: p });
      else pushToast("info", t("该会话未在记录日志"));
    } catch (e) {
      pushToast("err", friendlyError(e));
    }
  };

  // KI-131：保活通知权限只在连接落定、终端已显示之后申请。Android 上
  // request_permission 经 run_mobile_plugin 做阻塞 recv（单核模拟器只有 1 个 tokio
  // worker），放在 begin_connection 前会把握手、10s 连接窗与焦点判断一起冻住——首连
  // 3/4 失败。拒答/插件不可用只影响通知可见性，保活服务照常运行。
  const askKeepaliveNotifPermission = () => {
    if (!inTauri || !isMobilePlatform() || keepalivePermAskedRef.current) return;
    keepalivePermAskedRef.current = true;
    void (async () => {
      try {
        if (!(await isPermissionGranted())) await requestPermission();
      } catch { /* 权限插件不可用/被拒：保活降级为无通知，不打扰用户 */ }
    })();
  };

  const editMissingPassword = (host: Host) => {
    setEditingHost(host);
    setPrefillEntry(null);
    setShowImport(false);
    setShowAddHost(true);
  };

  enableIntegration.current = async (host, source) => {
    const valid = () => sidRef.current === source && !modalRef.current && !pendingHostsRef.current.has(host.id);
    try {
      const latest = (await invoke("list_hosts")).find(h => h.id === host.id);
      if (!valid() || !latest || latest.address !== host.address || latest.username !== host.username ||
          latest.port !== host.port || latest.startup_command !== host.startup_command) {
        pushToast("info", t("主机或会话已变更，请重新选择"));
        return;
      }
      const { id, name, address, username, port, tags, charset, jump_host_id, startup_command } = latest;
      await invoke("upsert_host", { host: {
        id, name, address, username, port, tags: tags ?? [], charset: charset ?? "utf-8",
        jump_host_id, startup_command, shell_integration: true, auth: "Keep",
      } });
      await refreshLists();
      if (!valid()) return;
      await createSession({ ...latest, shell_integration: true }, false, undefined, undefined, true, {
        onDone: target => { if (target && target === sidRef.current) setStreamOnReady(target); },
      });
    } catch (e) { pushToast("err", friendlyError(e)); }
  };
  const openHere = async (source: SessionInfo, host: Host, split: boolean) => {
    const origin = source.id;
    const epoch = focusGenRef.current;
    const path = await invoke("session_cwd", { sid: origin }).catch(() => null);
    if (origin !== sidRef.current || focusGenRef.current !== epoch) return;
    if (!path || !/^\/(?!\/)[\p{L}\p{N}._ +@,()\/-]*$/u.test(path) || path.includes("/../") ||
        path.endsWith("/..") || path.length > 2048) {
      pushToast("info", t("没有可安全继承的目录，请检查 Shell 集成"));
      return;
    }
    const actual = endpoints.get(origin);
    if (source.kind === "ssh" && (!actual || endpointText(actual) !== endpointText(host))) {
      pushToast("info", t("主机或会话已变更，请重新选择"));
      return;
    }
    const onDone = async (target: string | null) => {
      if (!target || (sidRef.current !== target && sidRef.current !== origin)) return;
      const visible = sidRef.current;
      const gen = focusGenRef.current;
      for (let i = 0; i < 12; ++i) {
        const ready = await invoke("shell_capability", { sid: target }).catch(() => null);
        if (sidRef.current !== visible || gen !== focusGenRef.current || modalRef.current) return;
        if (ready?.integration_present && ready.prompt_ready) {
          try { await invoke("enter_workspace_dir", { source: origin, sid: target, path }); }
          catch (e) { pushToast("err", friendlyError(e)); }
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      pushToast("info", t("新终端未就绪，已保留默认目录"));
    };
    await createSession(host, split, undefined, source.local_shell ?? undefined, true, { onDone });
  };
  const createSession = async (
    host: Host,
    intoSplit = false,
    draft?: HostDraft,
    localShellPath?: string,
    localNew = true,
    observer?: { restoring?: boolean; localCwd?: string; newProject?: boolean; onAttempt?: (attemptId: string) => void; onDone?: (sid: string | null) => void; viewId?: string | null },
    direct = false,
  ) => {
    if (!draft && needsHostPassword(host)) {
      editMissingPassword(host);
      observer?.onDone?.(null);
      return false;
    }
    // 同主机并发建连闸（主机卡/连接钮共用）：在 begin_connection 应答前
    // connectingIds 仍是空的，双击会真的发两次 begin；本机 new_session 又绕过
    // 核心幂等，最终出现两个终端。锁按 hostId 粒度且只在本次调用生命周期内持有，
    // 不挡用户串行再点一次「用指定 shell 新开」。
    const lockId = host.id;
    if (pendingHostsRef.current.has(lockId)) {
      observer?.onDone?.(null);
      return false;
    }
    pendingHostsRef.current.add(lockId);
    if (!observer?.restoring && !direct && !draft && host.id !== "local" && preferredHosts.has(host.id)) {
      const navigation = ++focusGenRef.current;
      setRecentHidden(host.id, false);
      setConnError(null);
      try {
        const res = await invoke("open_persistent_session", { hostId: host.id, sessionName: host.name });
        setPersistentResumeBySid(prev => ({ ...prev, [res.session_id]: res.report }));
        wsArmRef.current();
        void invoke("set_view_id", { sid: res.session_id, viewId: ensureMainViewId(res.session_id) }).catch(() => {});
        const foreground = await finishPersistentOpen(res.session_id, navigation, intoSplit ? enterSplitWith : undefined);
        observer?.onDone?.(foreground ? res.session_id : null);
        const status = resumeStatus(res.report.quality);
        if (!status.ok) pushToast("err", host.name + " · " + status.text);
        else if (!foreground) pushToast("ok", t("已连接 {0}", host.name));
        return true;
      } catch (e) {
        observer?.onDone?.(null);
        setConnError({title:t("无法新建持久会话 · {0}", host.name),
          detail:friendlyError(e) + " " + t("未改用普通 SSH。可右键主机新建普通 SSH，再检查助手。")});
        return false;
      } finally { pendingHostsRef.current.delete(lockId); }
    }
    // 本轮：任何建连路径都恢复「从最近连接隐藏」的主机——重新连了就是「最近」
    setRecentHidden(host.id, false);
    // §6.3：点击时刻的焦点代际——完成时代际未变且窗口前台才落终端焦点
    const gen0 = focusGenRef.current;
    setConnError(null);
    let attemptId: string | null = null;
    try {
      // R23（C1 消费）：begin_connection → attempt_id，终态经事件/轮询回回；
      // 门挂起期间主机卡可取消（§302 等待中可取消）。
      // 十七轮：draft 在场 = 快速连接——begin_connection_draft 注册内存态主机
      // 后走同一条 attempt 路径；真实 id 经 attempt 回带（门匹配/失败标记全用它）
      // 本地终端一等公民轮：本机建连带上所选 shell——显式 localShellPath 优先
      //（本机右键「用 … 新开」），否则按 KV 默认选择换算成路径；重连 respawn 复用。
      // 显式入口默认 new_session（「新开」语义绕过幂等合并——在途时第二次带不同
      // shell 的选择会被合并吞掉）；仅启动自动开传 false 保幂等。
      let opts: BeginConnectionOpts | undefined = observer?.newProject ? { new_session: true } : undefined;
      if (host.id === "local" && !draft) {
        const chosen = localShellPath ?? (localShellId ? localShells.find((s) => s.id === localShellId)?.path : undefined);
        if (chosen || localNew) {
          opts = { ...(chosen ? { local_shell: chosen } : {}), ...(localNew ? { new_session: true } : {}) };
        }
      }
      // 新一次 draft 提交：清掉上一次关窗留下的取消意图（否则会误杀本次）
      if (observer?.restoring) opts = { ...opts, new_session: true, restoring: true, local_cwd: observer.localCwd };
      if (draft) quickCancelRequestedRef.current = false;
      const a = await (draft
        ? invoke("begin_connection_draft", { draft, opts: {} })
        : invoke("begin_connection", { hostId: host.id, opts })) as AttemptInfo;
      if (draft && a.host_id) host = { ...host, id: a.host_id };
      attemptId = a.attempt_id;
      observer?.onAttempt?.(a.attempt_id);
      if (draft) {
        // 应答回来立刻记 attempt_id（不等到 settle）：✕/Esc 此刻起能真取消。
        quickAttemptRef.current = a.attempt_id;
        // 用户在 begin 应答前就关了弹窗：那时没有 attempt 可取消，补在这里
        if (quickCancelRequestedRef.current) {
          quickCancelRequestedRef.current = false;
          quickAttemptRef.current = null;
          void cancelAttempt(a.attempt_id);
          return false;
        }
      }
      settleAttempt(a);
      // 同步 demo/本机可能已把终态放进缓冲：先取缓冲，再登记 waiter，
      // 杜绝「settle 已消费 waiter、waitForAttempt 后注册」的白等窗口。
      const bufferedFinal = attemptFinalRef.current.get(a.attempt_id);
      const final = bufferedFinal
        ? (attemptFinalRef.current.delete(a.attempt_id), bufferedFinal)
        : await waitForAttempt(a.attempt_id);
      if (final.phase === "Ready" && final.session_id) {
        setLastFailed(null);
        // 视图身份：每个面板的主视图在会话建立时确定一个稳定 id（恢复事务带计划里的
        // id 回来，普通建连新生成），并同步到核心——退出快照随条目带走，下次恢复按
        // 身份把滚回认回面板（同主机分屏两半结构签名全等时，只有 id 认得出谁是谁）。
        const vid = adoptViewId(tabStateRef.current, final.session_id, observer?.viewId ?? null);
        void invoke("set_view_id", { sid: final.session_id, viewId: vid }).catch(() => {});
        // 标签结构存档的武装点——只有用户主动建连成功才武装；启动自动本机（localNew=
        // false）不武装，否则一启动就用「只有一个本机标签」覆盖上次运行的结构。恢复
        // 事务建的会话由事务收尾统一裁决（完整成功才武装），这里 wsArmRef 自己会让路。
        if (localNew) wsArmRef.current();
        await refreshLists();
        if (intoSplit) {
          // 十三轮：右键活动标签「复制标签页到右侧/下侧」——显式参数直达（无跨点击的
          // 挂起状态，非已退役的预武装模式）：这条连接就是副格，建好即进分屏
          await enterSplitWith(final.session_id);
          await attachSession(final.session_id);
          if (!direct && !draft && !observer) {
            void retention.suggest(host, final.session_id, () => sidRef.current === final.session_id);
          }
          if (localNew) askKeepaliveNotifPermission();
          observer?.onDone?.(final.session_id);
          pushToast("ok", t("已连接 {0}（{1}侧分屏）", host.name, splitDirRef.current === "tb" ? t("下") : t("右")));
          return;
        }
        // rev-r21 M2：他主机门挂起中（用户注意力在其输入框，遮罩不持 DOM 焦）完成
        // 不抢焦——否则后续验证码 keystroke 误落已完成会话的远端 shell。本主机门在
        // attempt 终态前必已闭（应答先同步 splice 队列再 invoke），不受扰。
        // R21-L6 勘误闭环：gatesBusy 改按 host_id 精确匹配（wire 已补 host_id）
        // ProxyJump：跳板门卡的 host_id 是跳板主机——按 attempt 归属判定他机门
        //（attempt_id 缺失的旧事件回落 host_id 比对）
        // §6.3「窗口在前台」：真实失焦（他应用激活）期间完成不切视图不抢焦，
        // 只查 document.hidden 挡不住窗口级失焦（r23a 原生实证）
        const foreignGate = (x: { host_id?: string; attempt_id?: string | null }) =>
          x.attempt_id ? x.attempt_id !== attemptId : x.host_id !== host.id;
        const gatesBusy = hostKeyQueueRef.current.some(foreignGate)
          || authPromptQueueRef.current.some(foreignGate);
        if (restoringRef.current) {
          // 恢复事务在途：视图落位由事务收尾统一决定（多面板并行建连，谁的 Ready
          // 先到不该决定最后停在哪个标签），这里只报一声
          pushToast("ok", t("已连接 {0}", host.name));
        } else if (focusGenRef.current === gen0 && !document.hidden && document.hasFocus() && !gatesBusy) {
          await attachSession(final.session_id);
          if (!direct && !draft && !observer && localNew) {
            void retention.suggest(host, final.session_id, () => sidRef.current === final.session_id);
          }
          if (localNew) askKeepaliveNotifPermission();
          pushToast("ok", t("已连接 {0}", host.name));
        } else {
          // 后台完成：只更新标签态，不切视图不抢焦点（点击标签进入）
          pushToast("ok", t("已连接 {0}——点击标签进入", host.name));
        }
        // 返回值供快速连接表单决定是否关闭对话框（失败时保留已填内容重试）
        observer?.onDone?.(final.session_id);
        return true;
      } else if (final.phase === "Cancelled") {
        pushToast("info", t("已取消连接 {0}", host.name));
      } else if (final.phase === "CancelCloseFailed") {
        // 取消时已 Ready 且关闭失败：会话真实存在（无隐藏连接），如实告之从标签关闭
        await refreshLists();
        setConnError({
          title: t("取消 {0} 时会话已建立且关闭失败", host.name),
          detail: t("会话保留在标签栏——不再需要时请从标签 × 或 {0} 关闭", formatBinding(keymap["tab-close"], isMacPlatform())),
        });
      } else {
        // Failed：失败走 conn-error 常驻横幅（可行动文案），标签不建（attempt 未过门）
        // 七轮 A7-2：用户自己拒绝指纹（host_key_rejected）不是「地址/凭据有问题」——
        // 不标 lastFailed（卡上那句「检查地址与凭据后重试」会把人往死胡同引），
        // 文案改说「再连一次会重新询问」，重连即恢复
        const rejected = final.error?.kind === "host_key_rejected";
        const gateTimedOut = rejected && hostKeyGateTimedOut(final.error?.message);
        if (!rejected) setLastFailed(host.id);
        const reason = final.error ? friendlyError({ kind: final.error.kind, message: final.error.message }) : t("未知原因");
        setConnError({
          title: t("连接 {0}（{1}@{2}:{3}）失败", host.name, host.username, host.address, host.port),
          detail: rejected
            ? reason + (gateTimedOut
              ? t("——等待指纹确认超时；再次连接会重新出示指纹")
              : t("——这是你主动拒绝的结果；再次连接会重新出示指纹"))
            : reason + t("——也可在主机卡上看到失败提示，修正后重试"),
        });
        // 移动端主机栏独占主区域，tab 条里的失败横幅在栏内看不到（KI-074）：补 toast 兜底
        if (isMobilePlatform()) pushToast("err", t("连接 {0} 失败", host.name) + "：" + reason);
      }
    } catch (e) {
      // 同上：拒绝指纹走抛错路径时同样不污染「上次连接失败」标记
      const pe = parseWireError(e);
      const rejected = pe.kind === "host_key_rejected";
      const gateTimedOut = rejected && hostKeyGateTimedOut(pe.message);
      if (!rejected) setLastFailed(host.id);
      const reason = friendlyError(e);
      setConnError({
        title: t("连接 {0}（{1}@{2}:{3}）失败", host.name, host.username, host.address, host.port),
        detail: rejected
          ? reason + (gateTimedOut
            ? t("——等待指纹确认超时；再次连接会重新出示指纹")
            : t("——这是你主动拒绝的结果；再次连接会重新出示指纹"))
          : reason + t("——也可在主机卡上看到失败提示，修正后重试"),
      });
      // 同上：移动端主机栏内看不到横幅（KI-074）
      if (isMobilePlatform()) pushToast("err", t("连接 {0} 失败", host.name) + "：" + reason);
    } finally {
      observer?.onDone?.(null);
      pendingHostsRef.current.delete(lockId);
      if (draft && attemptId && quickAttemptRef.current === attemptId) quickAttemptRef.current = null;
      if (attemptId) {
        attemptWaitersRef.current.delete(attemptId);
        attemptFinalRef.current.delete(attemptId);
        attemptHostRef.current.delete(attemptId);
        setAttempts((s) => {
          if (!(attemptId !== null && attemptId in s)) return s;
          const n = { ...s };
          delete n[attemptId];
          return n;
        });
      }
    }
    return false;
  };

  const waitMountedTerminal = async (sid: string) => {
    const t0 = Date.now();
    for (;;) {
      const entry = termsRef.current.get(sid);
      if (entry) return entry;
      if (Date.now() - t0 > 5000) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const closeSessionForFailedRestore = async (sid: string) => {
    try { await invoke("close_session", { sid }); } catch { /* 已取消/关闭 */ }
    forgetViewId(tabStateRef.current, sid);
    forgetTabEntity(tabStateRef.current, "session", sid);
    await refreshLists();
  };

  // —— 恢复事务（十七轮）：「恢复上次现场」与「重连上次会话」共用一套执行器 ——
  // 「恢复什么」先由纯函数算成计划（workspace/restore.ts），这里只管照计划执行，分三步：
  //   1 建连  不同主机并行、同主机串行（同主机并发闸本就挡着；串行保住标签按计划序
  //           建立）。每个面板走既有建连全流程——TOFU/双因素原样把关，点了才连；普通
  //           连接 20s 无进展即取消，门等待不计时。同主机某面板连不上，该主机剩余面板
  //           不再尝试（连接本身有问题，不是某一格的问题）。
  //   2 装扮  按计划序逐个面板：回填自定名 → 建终端 → 重放快照（若有）→ 主视图按名
  //           接回 tmux → 格子逐个重开 → 播种布局 → 缩放/落焦。串行是硬约束：格子排版、
  //           尺寸校准、布局树清洗都只认「当前活动会话」，并行会互相改写。
  //   3 组装  全部面板结算后再组分屏（两格都成才建；先建组会让开格被「分屏模式下不可
  //           并入面板」的防呆挡住）、排标签序、把活动标签落到计划指定的那张。
  // 事务期间建连完成不自己切视图（createSession 认 restoringRef），视图落位只在这里
  // 决定。两种模式的差别只有「用户能不能插手」：
  //   scene      「恢复上次现场」带遮罩可取消。取消 = 整笔作废：关掉本次恢复建的全部
  //              会话、不消费任何快照（未处理的留在入口里重试）。
  //   workspace  「重连上次会话」后台进行不拦手。欢迎页起步（没有活动标签）时事务带着
  //              视图逐个面板走；已有活动标签（命令面板入口）则只后台建终端、不切视图，
  //              收尾时用户中途没导航过才落到计划的活动标签（§6.3 焦点纪律）。
  // 恢复一律新建会话：既有的会话与标签原样不动、排在计划标签之前。
  const restoringRef = useRef(false);
  const restoreCancelRef = useRef(false);
  const restoreAttemptsRef = useRef<Set<string>>(new Set());
  const runRestore = async (plan: RestorePlan, mode: "scene" | "workspace" | "startup"): Promise<Set<RestoreEntry> | null> => {
    if (restoringRef.current) return null;
    restoringRef.current = true;
    setAssembling(true);
    restoreCancelRef.current = false;
    wsSuspendRef.current++;
    const masked = mode !== "workspace";
    const panels = plan.tabs.flatMap((tab) => tab.panels);
    const total = planPanelCount(plan);
    let busy = 0; // 在飞面板数
    let settled = 0; // 已结算面板数（连上，或已判失败）
    // 遮罩进度「正在处理 n/total」：n = 已结算数 + 在飞数（起步时在飞数还没记上，按 1 起），
    // 全部结算后恒等于 total
    const progress = () => {
      if (!masked) return;
      const done = settled >= total ? total : Math.min(total, settled + Math.max(1, busy));
      setRestoring({ done, total });
    };
    // 每个面板的结算：sid = 承载它的会话（失败为 null）；ok = 面板完整恢复；gone = 主机已删
    const out = new Map<RestorePanelSpec, { sid: string | null; ok: boolean; gone: boolean }>();
    const created: string[] = []; // 本次恢复新建的会话（取消时全部关闭）
    const ready: Array<{ spec: RestorePanelSpec; sid: string }> = [];
    // #26：tmux 现场恢复的失败归位——会话已被 kill（gone）与暂时没并入（failed）分开
    // 汇总，批量恢复完一次性如实说清，不逐格弹错。
    const paneGone: string[] = [];
    const paneFailed: string[] = [];
    let panesOk = 0;
    let navGen = focusGenRef.current; // 事务自己切过视图后的焦点代际；对不上 = 用户中途导航过
    let roaming = sidRef.current === null; // 欢迎页起步：没有谁会被切视图打扰
    const mark = (spec: RestorePanelSpec, sid: string | null, ok: boolean, gone = false) => {
      out.set(spec, { sid, ok, gone });
      settled++;
      progress();
    };
    // 每条恢复直接持有 attempt ID：普通连接 20s 无进展即取消；门等待不计时；取消恢复
    // 会结算在途 attempt，不留下迟到会话（KI-104）。
    // shell：本机面板建会话时选的 shell（存档/快照按标签记）；null = 默认解析
    const restoreConnect = async (host: Host, shell: string | null, viewId: string | null, localCwd?: string): Promise<{ sid: string | null; timedOut: boolean }> => {
      let attemptId: string | null = null;
      let closed = false;
      let resolveSid: (sid: string | null) => void = () => {};
      const connected = new Promise<string | null>((resolve) => { resolveSid = resolve; });
      const close = (sid: string | null) => {
        if (closed) return;
        closed = true;
        resolveSid(sid);
      };
      void createSession(host, false, undefined, shell ?? undefined, true, {
        restoring: true, localCwd,
        onAttempt: (id) => {
          attemptId = id;
          restoreAttemptsRef.current.add(id);
          // begin_connection 应答前点了取消：拿到真实 ID 后立即补取消。
          if (restoreCancelRef.current) void invoke("cancel_connection", { attemptId: id }).catch(() => {});
        },
        onDone: close,
        // 恢复的面板沿用存档里的视图 id（旧存档没有则建连时新生成）
        viewId,
      });
      const t0 = Date.now();
      let gateMs = 0;
      let gateSince: number | null = null;
      let timedOut = false;
      let cancelRequested = false;
      for (;;) {
        const gated = hostKeyQueueRef.current.some((g) => g.attempt_id === attemptId)
          || authPromptQueueRef.current.some((g) => g.attempt_id === attemptId);
        const now = Date.now();
        if (gated) {
          if (gateSince === null) gateSince = now;
        } else if (gateSince !== null) {
          gateMs += now - gateSince;
          gateSince = null;
        }
        if (restoreCancelRef.current && !cancelRequested) {
          cancelRequested = true;
          if (attemptId) await invoke("cancel_connection", { attemptId }).catch(() => {});
        }
        if (!cancelRequested && !gated && now - t0 - gateMs > 20000) {
          timedOut = true;
          cancelRequested = true;
          if (attemptId) await invoke("cancel_connection", { attemptId }).catch(() => {});
        }
        if (closed) break;
        await Promise.race([connected, new Promise((r) => setTimeout(r, 100))]);
      }
      if (attemptId) restoreAttemptsRef.current.delete(attemptId);
      return { sid: await connected, timedOut };
    };
    // 给面板建终端。欢迎页起步（或事务正带着视图走）走 attachSession——与建连完成
    // 落终端同一条路，新建实例的 fit 缩行对齐（realign）只在这条路上做；用户另有活动
    // 标签时只在后台建终端、不切视图——正敲的键不会被导进新标签。
    const mount = async (sid: string) => {
      if (focusGenRef.current !== navGen) roaming = false;
      if (!termsRef.current.has(sid)) {
        if (roaming) {
          await attachSession(sid);
          navGen = focusGenRef.current;
        } else {
          await ensureSessionTerm(sid);
        }
      }
      return waitMountedTerminal(sid);
    };
    const persistentAliasOf = (hostId: string, persistent?: [string, string]): string | null => {
      if (!persistent) return null;
      const alias = sessionHistory[remoteKey({ host_id: hostId, session_id: persistent[0], session_epoch: persistent[1] })]?.alias?.trim();
      return alias || null;
    };
    const restorePersistent = async (hostId: string, [remoteSessionId, remoteSessionEpoch]: [string, string],
      title: string | null, view: string | null) => {
      try {
        const effectiveTitle = persistentAliasOf(hostId, [remoteSessionId, remoteSessionEpoch]) ?? title;
        const savedName = persistentRefs.find(x => x.host_id === hostId && x.session_id === remoteSessionId &&
          x.session_epoch === remoteSessionEpoch)?.name;
        const res = await invoke("open_persistent_session", { hostId, remoteSessionId, remoteSessionEpoch,
          sessionName: effectiveTitle ?? savedName });
        const vid = adoptViewId(tabStateRef.current, res.session_id, view);
        void invoke("set_view_id", { sid: res.session_id, viewId: vid }).catch(() => {});
        setPersistentResumeBySid(prev => ({ ...prev, [res.session_id]: res.report }));
        await refreshLists();
        const status = resumeStatus(res.report.quality);
        if (!status.ok) pushToast("err", (effectiveTitle || hostId) + " · " + status.text);
        return { sid: res.session_id, timedOut: false };
      } catch (e) {
        void refreshPersistentRefs();
        pushToast("err", friendlyError(e));
        return { sid: null, timedOut: false };
      }
    };
    const dress = async (spec: RestorePanelSpec, sid: string) => {
      // 存档里的名字（tmux 会话名 / MAIN_KEY 哨兵）→ 运行态的视图 id
      const viewIdOfName = (name: string): string | null => {
        if (name === MAIN_KEY) return mainViewIdOf(sid);
        for (const p of paneTermsRef.current.values()) if (p.sid === sid && p.name === name) return p.viewId;
        return null;
      };
      // KI-103：回填自定名——恢复重建的是新 sid，名字须重新附着；同时再同步一次后端
      // 句柄：本次恢复的会话若再次受控退出，快照仍带名（同生同灭）。持久会话优先采用
      // 用户最新的本地别名（含离线改名），避免旧快照把新名覆盖回去。
      const title = (spec.persistent ? persistentAliasOf(spec.hostId, spec.persistent) : null) ?? spec.title;
      if (title) {
        applyTabName(sid, title);
        void invoke("set_tab_name", { sid, name: title }).catch(() => {});
      }
      const entry = await mount(sid);
      if (!entry) {
        // 挂载失败：回收这条恢复连接，避免留下没有快照、没有提示的裸会话
        if (created.includes(sid)) await closeSessionForFailedRestore(sid);
        throw new Error("restore: terminal not mounted");
      }
      if (restoreCancelRef.current) throw new Error("restore: cancelled");
      if (spec.persistent) return; // sessiond owns the live screen, including the alternate buffer.
      const e = spec.content;
      if (e) {
        let when = e.saved_at;
        try { when = new Date(e.saved_at).toLocaleString(dateLocale()); } catch { /* 原样 */ }
        // 先重放再公告：applyCheckpoint 会重置缓冲（尺寸对齐+清屏），先写会被擦掉
        // 离线历史附着在新 Shell 上，不可沿用旧进程的鼠标协议。
        applyCheckpoint(entry.term, { ...e.checkpoint, modes: { ...e.checkpoint.modes, mouse: undefined } });
        entry.term.write(`\r\n\x1b[2m—— ${t("已恢复上次会话现场（快照 {0}）", when)}——\x1b[0m\r\n`);
        // R3-C-1 同修：快照网格小于当前视口时 applyCheckpoint 缩行会把内容顶出可视区
        entry.term.scrollToBottom();
      }
      // #26：快照只记画面，tmux 是活的远端现场——主视图按名重新接入（既有 tmux_restore
      // 链路：重连全机器 + capture-pane 补史 + 注入 attach），面板格子按序逐格重开。
      // createSession 的 onDone 可早于 React 的 sessions effect（attach 里首个 await 会让
      // effect 抢跑，但这不是契约）。直接查权威会话表；查不到时等一帧让已提交的列表
      // 刷新落到 ref，不能因陈旧闭包跳过 tmux 恢复。
      let s = sessionsRef.current.find((x) => x.id === sid);
      if (!s) {
        const listed = (await invoke("list_sessions")) as SessionInfo[];
        s = listed.find((x) => x.id === sid);
        if (!s) {
          await new Promise((r) => setTimeout(r, 0));
          s = sessionsRef.current.find((x) => x.id === sid);
        }
      }
      if (!s) return;
      if (spec.tmux) await restoreTmuxRef.current?.(s, spec.tmux, !masked);
      if (spec.panes.length > 0) {
        const opened: string[] = [];
        for (const name of spec.panes.slice(0, PANE_MAX)) {
          const r = await openTmuxPaneCore(s, name, true);
          if (r.ok) opened.push(name);
          else if (r.gone) { if (!paneGone.includes(name)) paneGone.push(name); }
          else if (!paneFailed.includes(name)) paneFailed.push(name);
        }
        panesOk += opened.length;
        // 播种布局：实开格子是保存树叶子（除主视图）的子集即套用——syncLayout 会摘掉
        // 没开成的键、权重在兄弟间重摊（全等才套用会让一格 Gone 连坐整棵树落自动
        // 平铺）；后台标签的格子几何在切回该标签时由 layoutTmuxPanes 按播种树套用。
        // 存档叶键是 tmux 会话名，运行树按 viewId 记：名字 → 视图 id 在此翻译一次
        //（实开的格子出生时已按名认领 id；主视图用会话的 viewId）。
        const layout = sanitizeLayoutTree(spec.layout);
        const want = layout ? layoutLeafKeys(layout).filter((k) => k !== MAIN_KEY) : [];
        if (layout && want.length > 0 && opened.length > 0 && opened.every((k) => want.includes(k))) {
          const zid = viewIdOfName(MAIN_KEY);
          const tree = zid ? mapLayoutKeys(layout, (k) => viewIdOfName(k)) : null;
          if (tree) {
            viewStateRef.current.layout.set(sid, tree);
            if (sidRef.current === sid) layoutTmuxPanes();
          }
        }
      }
      // 缩放与落焦在运行态按 viewId 记（视图还在才指；格子在服务器上已没了就不指向空气）
      const zoomId = spec.zoom ? viewIdOfName(spec.zoom) : null;
      if (zoomId) {
        viewStateRef.current.zoom = { sid, viewId: zoomId };
        if (sidRef.current === sid) { layoutTmuxPanes(); fitTerminal(); }
      }
      const focusId = (spec.focus ? viewIdOfName(spec.focus) : null) ?? mainViewIdOf(sid);
      if (focusId) viewStateRef.current.focus.set(sid, focusId);
    };
    try {
      progress();
      // ── 1 建连 ──
      const queues = new Map<string, RestorePanelSpec[]>();
      for (const p of panels) {
        const q = queues.get(p.hostId);
        if (q) q.push(p); else queues.set(p.hostId, [p]);
      }
      await Promise.all([...queues].map(async ([hostId, queue]) => {
        const host = hosts.find((x) => x.id === hostId);
        if (!host) {
          // 主机已删不是可重试失败：入口只展示主机在场的条目，保留会变成永远点不到
          // 的残项——明确消费
          for (const spec of queue) mark(spec, null, false, true);
          return;
        }
        for (let i = 0; i < queue.length; i++) {
          if (restoreCancelRef.current) return;
          const spec = queue[i];
          busy++;
          progress();
          const r = spec.persistent
            ? await restorePersistent(hostId, spec.persistent, spec.title, spec.viewId)
            : await restoreConnect(host, spec.shell, spec.viewId, spec.content?.local_cwd);
          busy--;
          if (!r.sid || r.timedOut || restoreCancelRef.current) {
            // 超时/取消时核心已经（或将）结算取消；若恰逢已 Ready，cancel_connection 的
            // already_ready 契约负责关闭，绝不重放一个已不属于恢复流程的迟到会话
            if (r.sid) await closeSessionForFailedRestore(r.sid);
            mark(spec, null, false);
            if (spec.persistent && !restoreCancelRef.current) continue;
            for (const rest of queue.slice(i + 1)) mark(rest, null, false);
            return;
          }
          created.push(r.sid);
          out.set(spec, { sid: r.sid, ok: true, gone: false });
          settled++;
          ready.push({ spec, sid: r.sid });
          progress();
        }
      }));

      // ── 2 装扮 ──
      for (const { spec, sid } of ready) {
        if (restoreCancelRef.current) break;
        busy++;
        progress();
        try {
          await dress(spec, sid);
        } catch {
          // 装扮中途异常（重放/tmux 重接/开格任一抛出）不外抛——外抛会跳过下面的汇总
          // 与条目收窄。连接留作普通标签（不重放半截现场），该面板不计成功、条目不消费
          out.set(spec, { sid, ok: false, gone: false });
        }
        busy--;
        settled++;
        progress();
      }

      // ── 3 组装 ──
      if (!restoreCancelRef.current) {
        const sidOf = (p: RestorePanelSpec) => out.get(p)?.sid ?? null;
        const live = (p: RestorePanelSpec) => out.get(p)?.ok === true && !!sidOf(p);
        const newIds = new Set(created);
        const order: string[] = [];
        // 既有标签保持当前显示序在前，计划标签的面板按计划序接在后面
        for (const en of deriveTabEntries(sessionsRef.current, tabStateRef.current.groups, tabStateRef.current.tabs)) {
          for (const id of en.kind === "session" ? [en.session.id] : en.members.map((m) => m.id)) {
            if (!newIds.has(id) && !order.includes(id)) order.push(id);
          }
        }
        for (const p of panels) {
          const id = sidOf(p);
          if (live(p) && id && !order.includes(id)) order.push(id);
        }
        // 实体表按这个序摆（新会话补实体），身份稍后按计划回填
        seedTabOrder(tabStateRef.current, tabStateRef.current.groups, order);
        setSessions((cur) => carrySessionsSnapAt(cur, applyTabOrder(cur)));
        for (const tab of plan.tabs) {
          const [a, b] = tab.panels;
          if (!tab.split || !a || !b || !live(a) || !live(b)) continue;
          // 标签身份沿用存档：先种到主格会话的单标签实体上，createGroup 迁移实体时
          // 把身份带进组标签（事务重试同一张标签不能换 identity）
          if (tab.tabId) adoptTabEntity(tabStateRef.current, "session", sidOf(a)!, tab.tabId);
          const g = createGroup(sidOf(a)!, sidOf(b)!, tab.split.dir, tab.split.frac);
          if (!g) continue;
          patchGroup(g.id, { name: tab.title, maximized: tab.split.maximized });
          viewStateRef.current.groupFocus.set(g.id, sidOf(restoredPanel(tab, live) ?? a)!);
        }
        // 没组装成分屏的标签（单面板，或分屏只恢复出一半）：身份落到成功的那一格
        for (const tab of plan.tabs) {
          if (!tab.tabId) continue;
          const [a, b] = tab.panels;
          if (tab.split && a && b && live(a) && live(b)) continue; // 已在上面落到组键
          const hit = tab.panels.find((p) => live(p));
          const sid = hit ? sidOf(hit) : null;
          if (sid) adoptTabEntity(tabStateRef.current, "session", sid, tab.tabId);
        }
        // 收纳状态按计划回填（身份可能刚由 adoptTabEntity 补上）
        for (const tab of plan.tabs) {
          if (!tab.collapsed || !tab.tabId) continue;
          const ent = tabStateRef.current.tabs.find((x) => x.id === tab.tabId);
          if (ent) ent.collapsed = true;
        }
        applyPanes();
        fitTerminal();
        try {
          const saved: unknown = JSON.parse(await invoke("get_setting", { key: "ui.v2.restore.streams" }) ?? "[]");
          if (Array.isArray(saved)) for (const spec of panels) {
            const id = sidOf(spec);
            if (id && spec.viewId && saved.includes(spec.viewId)) restoreStreams.current.add(id);
          }
        } catch { /* 旧记录默认经典视图 */ }
        const { panel, emptyHost } = restoreDestination(plan, live, byHost ? visitsRef.current : null);
        const target = panel && sidOf(panel);
        const gatesBusy = hostKeyQueueRef.current.length > 0 || authPromptQueueRef.current.length > 0;
        // 冷启动可能早于窗口获得焦点。只在应用内部选中上次标签，不激活系统窗口。
        const mayFocus = focusGenRef.current === navGen && !gatesBusy &&
          (mode === "startup" || (!document.hidden && document.hasFocus()));
        if (mayFocus && emptyHost && roaming) {
          detach(true);
          setSelectedHost(emptyHost);
        } else if (mayFocus && target) {
          await attachSession(target);
          askKeepaliveNotifPermission();
          applyPanes();
          checkSplitWidthRef.current();
          fitTerminal();
          setTimeout(() => void fitTerminal(), 150);
        }
      }
    } catch (e) {
      pushToast("err", friendlyError(e));
    } finally {
      if (restoreCancelRef.current) {
        // 取消 = 整笔作废：本次恢复建的会话全部关掉，遮罩撤下之前收干净
        await Promise.all(created.map((sid) => closeSessionForFailedRestore(sid).catch(() => {})));
      }
      wsSuspendRef.current--;
      restoringRef.current = false;
      setAssembling(false);
      restoreAttemptsRef.current.clear();
      if (masked) setRestoring(null);
    }
    const cancelled = restoreCancelRef.current;
    const okPanel = (p: RestorePanelSpec) => out.get(p)?.ok === true;
    const gonePanel = (p: RestorePanelSpec) => out.get(p)?.gone === true;
    const hostName = (p: RestorePanelSpec) => hosts.find((h) => h.id === p.hostId)?.name ?? p.hostId;
    if (cancelled) {
      if (masked) pushToast("info", t("已取消恢复，未处理的现场仍保留，可稍后重试"));
    } else if (masked) {
      const restored = panels.filter((p) => p.content && okPanel(p)).length;
      // 部分成功不能把失败条目一起清掉：一台连不上，另一台的现场入口也会消失，
      // 失败条目本会话内再也无法重试
      const skipped = panels.filter((p) => p.content && !okPanel(p))
        .map((p) => (gonePanel(p) ? p.hostId : hostName(p)));
      if (restored > 0) pushToast("ok", t("已恢复 {0} 个会话现场", restored));
      if (skipped.length > 0) {
        pushToast("err", t("{0} 个现场未恢复（主机已删或连接未就绪）：{1}——未恢复的条目仍保留在上次现场入口，可重试",
          skipped.length, skipped.join(t("、"))));
      }
    } else {
      const okHosts = new Set(panels.filter(okPanel).map((p) => p.hostId));
      const failedHosts = [...new Set(panels.filter((p) => !okPanel(p) && !gonePanel(p)).map(hostName))];
      if (panesOk > 0) {
        pushToast("ok", t("已恢复上次工作空间：{0} 个主机 · {1} 个 tmux 窗格", String(okHosts.size), String(panesOk)));
      }
      if (failedHosts.length > 0) {
        pushToast("err", t("{0} 个主机未恢复（20 秒内未连上，或停在指纹/双因素确认）：{1}",
          String(failedHosts.length), failedHosts.join(t("、"))));
      }
    }
    if (!cancelled && paneGone.length > 0) {
      pushToast("err", t("{0} 个 tmux 会话已不在服务器，已跳过：{1}", String(paneGone.length), paneGone.join(t("、"))));
    }
    if (!cancelled && paneFailed.length > 0) {
      pushToast("err", t("{0} 个 tmux 窗格未能并入面板：{1}", String(paneFailed.length), paneFailed.join(t("、"))));
    }
    // 武装与落盘：一次恢复事务完整成功（全部面板恢复出来；主机已删与 tmux 会话已不在
    // 不算失败）才武装。取消/部分成功不动盘上的结构，留给下次重试
    if (!cancelled && panels.every((p) => okPanel(p) || gonePanel(p))) wsArmedRef.current = true;
    // 解除挂产后补一次写：组装里的状态更新渲染时事务还在挂起期，那一拍 effect 的写
    // 被拦下了（没武装时这里是空操作）
    await new Promise((r) => setTimeout(r, 60));
    void persistWorkspace();
    if (cancelled) return null;
    // 只消费成功（或主机已删）的条目；失败的留着才能重试
    const consumed = new Set<RestoreEntry>();
    for (const p of panels) if (p.content && (okPanel(p) || gonePanel(p))) consumed.add(p.content);
    return consumed;
  };
  // 入口一：欢迎页「恢复上次现场」——成员以退出快照为准（按钮上的条数就是它），
  // 结构（分屏的另一半、布局、标签序）向工作空间存档借
  const restoreScenes = async (entries: RestoreEntry[], startup = false) => {
    const consumed = await runRestore(planSceneRestore(wsArchive, entries), startup ? "startup" : "scene");
    if (consumed) setRestoreEntries((cur) => cur.filter((e) => !consumed.has(e)));
  };
  // 入口二：「重连上次会话」——照存档逐标签重建，不带滚回内容
  const restoreLastWorkspace = async () => {
    const plan = planWorkspaceRestore(wsArchive);
    if (plan) await runRestore(plan, "workspace");
  };
  // DEV 探针（release 剔除）：命令面板的「重连上次会话」只在没有远端标签时列出，demo
  // 预置又都是远端标签——spec 113 要验「已有活动标签时后台恢复、既有标签不动」，
  // 真实域靠启动自动本机标签占着首屏进入这条路径，demo 里经此直接调入口
  if (import.meta.env.DEV) {
    (window as unknown as { __t_workspace?: { reconnect: () => void; autolocal: () => void; flushExit: () => Promise<void> } }).__t_workspace = {
      reconnect: () => { void restoreLastWorkspace(); },
      // 启动自动本机（§ 首装 effect）的等价调用：同一条 createSession，localNew=false
      // 不武装存档写入。effect 本身有 inTauri 门（demo 不跑），spec 116 经此验
      // 「自动本机不冲掉上次的标签结构」
      autolocal: () => {
        const lh = hosts.find((h) => h.id === "local");
        if (lh) void createSession(lh, false, undefined, undefined, false);
      },
      flushExit: () => flushWorkspaceForExitRef.current(),
    };
  }

  const cancelRestore = () => {
    restoreCancelRef.current = true;
    for (const id of restoreAttemptsRef.current) {
      void invoke("cancel_connection", { attemptId: id }).catch(() => {});
    }
  };

  // §302/§6.2：等待中可取消——终态经核心串行裁决，已取消只在核心确认后呈示。
  // 按 attemptId 取消（draft 建连的真实 attempt 无法用 hostId 反查），
  // 主机卡的 cancelConnect 与快速连接的 closeQuickConnect 共用这一个出口。
  const cancelAttempt = async (attemptId: string) => {
    try {
      const r = await invoke("cancel_connection", { attemptId }) as CancelOutcome;
      if (r.outcome === "already_ready") {
        // 成功已提交：核心已将刚建立的会话一并关闭（契约序列 1 无 session 遗留）——
        // 对账刷新标签；不存在隐藏连接
        await refreshLists();
        pushToast("info", t("取消时连接已完成——该会话已随之关闭"));
      } else if (r.outcome === "cancel_close_failed") {
        // 会话保留（关闭失败=恢复入口）：如实告之从标签关闭
        await refreshLists();
        setConnError({
          title: t("取消时会话已建立且关闭失败"),
          detail: t("会话保留在标签栏——不再需要时请从标签 × 或 {0} 再次关闭", formatBinding(keymap["tab-close"], isMacPlatform())),
        });
      }
      // cancelled / not_found：终态事件（或 demo 轮询）负责结算卡片与门
    } catch (e) {
      pushToast("err", friendlyError(e));
    }
  };
  const cancelConnect = async (hostId: string) => {
    const a = hostAttempt(hostId);
    if (!a) return;
    await cancelAttempt(a.attemptId);
  };

  // 快速连接关闭口（✕/取消/Esc 共用）：在途时先真取消 attempt，避免弹窗关了、
  // 数秒后仍建出标签并提示「已连接」。取消结果由核心终态与既有 toast 如实呈现。
  const closeQuickConnect = () => {
    quickConnectingRef.current = false;
    const aid = quickAttemptRef.current;
    if (aid) {
      quickAttemptRef.current = null;
      void cancelAttempt(aid);
    } else {
      // begin_connection_draft 尚未应答：先记取消意图，应答回来由 createSession 补取消
      quickCancelRequestedRef.current = true;
    }
    setShowQuickConnect(false);
  };

  // 断线会话一键重连：核心重建传输 + 重启泵 + 重注入；UI 订阅不变，输出自动恢复
  const reconnecting = sid && manualRetries.has(sid) ? sid : null;
  const autoReconn = sid && !reconnecting ? retries.get(sid) : undefined;
  // 重连在途去重：右键菜单/标签列表/横幅可能在同一拍各发一次，核心对第二次返回
  // 「重连已在进行中」——UI 把它当失败弹红条，用户看到的是一次成功 + 一次假失败。
  // R26（§6.4「可停止重试」）：核心旗标 ≤250ms 生效落 Disconnected；失败如实提示
  const stopRetry = async (s: SessionInfo) => {
    try {
      await invoke("stop_auto_reconnect", { sid: s.id });
      pushToast("info", t("已停止 {0} 的自动重连", s.host_name));
    } catch (e) { pushToast("err", friendlyError(e)); }
  };
  const reconnectSession = async (s: SessionInfo) => {
    // 双击/多入口同拍重入：第二发被核心以「重连已在进行中」拒绝，别把它当失败弹红
    if (reconnectInFlightRef.current.has(s.id)) return;
    reconnectInFlightRef.current.add(s.id);
    const gen0 = focusGenRef.current; // §6.3：重连完成不抢走用户期间转移的焦点
    const origin = sidRef.current;
    setManualRetries(new Set(reconnectInFlightRef.current));
    if (origin && origin !== s.id) {
      requestAnimationFrame(() => {
        if (sidRef.current !== origin || focusGenRef.current !== gen0 || document.activeElement !== document.body) return;
        const composer = document.querySelector<HTMLTextAreaElement>(".sc-composer-input");
        if (composer) composer.focus({ preventScroll: true });
        else focusTermForRef.current(origin);
      });
    }
    try {
      await invoke("reconnect_session", { sid: s.id });
      await refreshLists();
      const gatesBusy = hostKeyQueueRef.current.some((x) => x.host_id !== s.host_id)
        || authPromptQueueRef.current.some((x) => x.host_id !== s.host_id);
      // 从列表、右键或另一窗格重连，只修复连接，不把输入切到后台主机。
      if (!rightPanelRef.current && (!origin || origin === s.id) && sidRef.current === origin && focusGenRef.current === gen0
        && !document.hidden && document.hasFocus() && !gatesBusy) {
        await attachSession(s.id);
      }
      pushToast("ok", t("已重连 {0}", s.host_name));
      // tmux 联动：勾了「下次自动」的主机，手动重连成功即静默恢复现场（确定性
      // 路径——demo 域 300ms 轮询会让事件钩子的 prev 判定错过窗口；真实域泵自动
      // 重连由 applyStateEvent 的事件钩子覆盖）。延迟 1.2s 等重注入/启动命令落定。
      if (s.kind === "ssh" && legacyEnabled(s) && tmuxPrefsRef.current.auto.has(s.host_id)
        && !tmuxRestoringRef.current.has(s.id)) {
        window.setTimeout(() => {
          const sf = sessionsRef.current.find((x) => x.id === s.id);
          if (sf) void restoreTmuxRef.current?.(sf, undefined, true);
        }, 1200);
      }
    } catch (e) {
      setConnError({ title: t("重连 {0} 失败", s.host_name), detail: friendlyError(e) });
    } finally {
      reconnectInFlightRef.current.delete(s.id);
      setManualRetries(new Set(reconnectInFlightRef.current));
    }
  };

  // 分屏窗格遮罩的「重连」按钮复用它（同一去重/错误提示路径，不新建重复会话）
  paneReconnectRef.current = (s, action) => {
    if (reconnectInFlightRef.current.has(s.id)) return;
    if (action === "retry" && s.state === "Disconnected") void reconnectSession(s);
    if (action === "stop" && (s.state === "Reconnecting" || s.state === "Degraded")) void stopRetry(s);
  };

  // ---- tmux 联动（恢复现场轮）：对用户的唯一承诺是「远端现场，断线也丢不了」----
  // 恢复 = 重连全机器 + capture-pane 补史（写入本地 scrollback）+ 接入，一个按钮一次
  // 点击。auto=true（勾了「下次自动」的断线重连）时静默进行，失败不打扰；核心侧
  // 注入带 2s 敲键守卫，绝不插队进用户正在输入的命令行。
  // 怎么接入（已在目标 / 只指挥本视图自己的客户端 switch-client / 向主 PTY 注入首次
  // attach）由核心按服务器清单裁决；这里只认回执——confirmed 才说「已恢复现场」，
  // 未确认如实转述原因。文案先于事实（命令一发出就报成功）正是「标签被切错却提示
  // 已接入」的温床。
  const [tmuxBusy, setTmuxBusy] = useState<string | null>(null);
  const attachTmux = (
    s: SessionInfo, name: string, windows: number, history: string | null, auto: boolean,
    onOutcome?: (out: TmuxAttachOutcome) => void,
  ): Promise<TmuxAttachOutcome | null> => {
    // onOutcome：接入结论的提示交给调用方（新建会话要把「已创建」和接入结果并成
    // 一句）；被拒/出错也交过去（confirmed=false + 原因），调用方拿 null
    const go = () => invoke("tmux_attach", { sid: s.id, session: name, auto })
      .then((out) => {
        if (onOutcome) onOutcome(out);
        else if (out.confirmed) pushToast("ok", t("已恢复现场（tmux {0} · {1} 个窗口）", out.session, String(windows)));
        else if (!auto && out.note) pushToast("info", out.note);
        if (!out.confirmed) {
          // 迟到的接入（前台程序退出后 shell 才读到 attach 行）靠补探针对账进记录
          scheduleTmuxProbeFollow(s.id, TMUX_FOLLOW_UNCONFIRMED);
        }
        // 七轮 A7-3：快接钮文案读 sessions[].tmux_attached，核心侧已置位但事件
        // 通道不带该字段——不主动对账就要等下一拍 3s 轮询，toast 与钮文案脱节
        // 最多 3s（实测 2.47s）。这里立刻拉一次列表（失败无害，轮询兜底）
        void refreshListsRef.current();
        return out;
      })
      .catch((e) => {
        // 下发前复查被拒 / 链路出错：也是一份回执（confirmed=false + 原因）——有调用方
        // 就交给它并成一句话，没有就提示。规则拒绝（同一会话不做两路视图）即使是
        // 自动恢复也说一句：静默会让人以为自动恢复失灵；其余失败自动模式保持安静
        const note = friendlyError(e);
        if (onOutcome) onOutcome({ confirmed: false, session: name, note });
        else if (!auto) pushToast("err", note);
        else if (isViewConflict(e)) pushToast("info", note);
        return null;
      });
    // 二段式：先补史再 attach——attach 后 tmux 立刻重绘整屏，必须先把近史写进
    // 本地 scrollback（capture-pane 行以 \n 分隔，xterm 需要 \r\n 防阶梯）。
    if (history && history.trim()) {
      const term = termsRef.current.get(s.id)?.term;
      if (term) {
        const body = "\r\n" + history.replace(/\r?\n/g, "\r\n");
        return new Promise<TmuxAttachOutcome | null>((resolve) => {
          term.write(body.endsWith("\r\n") ? body : body + "\r\n", () => { resolve(go()); });
        });
      }
    }
    return go();
  };
  // 回执：TmuxAttachOutcome = 核心给了接入结论（confirmed，或没接上的原因 note；被拒与
  // 出错也并成它，调用方只需认 confirmed 与 note）；null = 出错/被拒且没有调用方（已
  // 提示）；undefined = 没有可恢复的目标，或同一标签的恢复正在途（本次让路）。
  const restoreTmuxScene = async (
    s: SessionInfo, name?: string, auto = false,
    onOutcome?: (out: TmuxAttachOutcome | undefined) => void,
  ): Promise<TmuxAttachOutcome | null | undefined> => {
    // 同一标签的恢复正在途：本次让路（在途那次会给出结论）；要结论的调用方拿到
    // undefined，由它自己把「没有接入」说清楚
    if (tmuxRestoringRef.current.has(s.id)) {
      onOutcome?.(undefined);
      return undefined;
    }
    tmuxRestoringRef.current.add(s.id);
    if (!auto) setTmuxBusy(s.id);
    try {
      // 不带名字 = 恢复**这个视图**接着过的会话（核心按视图记的绑定，没接过就不接）；
      // 带名字 = 用户点名（断线横幅 / 快接菜单 / 命令面板 / 启动恢复的快照）。
      const plan = await invoke("tmux_restore", { sid: s.id, session: name ?? null });
      if (plan.target) {
        return await attachTmux(s, plan.target.name, plan.target.windows, plan.history, auto, onOutcome);
      }
      // 目标已不在（点名的会话被 kill、快照里记的会话已消失）：静默回退普通终端，
      // 如实说一句不弹错；自动恢复保持安静（没接过 tmux 的标签没有绑定本是常态）。
      if (!auto) {
        if (onOutcome) onOutcome(undefined);
        else pushToast("info", t("远端会话已不在（可能已被关闭）——已回到普通终端"));
      }
      return undefined;
    } catch (e) {
      // 规划期被拒（核心在补史**之前**就拒的准入：同一会话不做两路视图等——终端里
      // 不留被拒会话的近史）或链路出错：也是一份回执（confirmed=false + 原因）。有
      // 调用方就交给它并成一句话，没有就提示（规则拒绝在自动恢复里也说一句，
      // 与 attachTmux 同口径）
      const note = friendlyError(e);
      if (onOutcome) onOutcome({ confirmed: false, session: name ?? "", note });
      else if (!auto) pushToast("err", note);
      else if (isViewConflict(e)) pushToast("info", note);
      return null;
    } finally {
      tmuxRestoringRef.current.delete(s.id);
      if (!auto) setTmuxBusy(null);
    }
  };
  restoreTmuxRef.current = restoreTmuxScene;

  // tmux 静默探测：SSH 会话首次活着的窗口里打一发（exec_fresh 独立通道零屏污
  // 染），结果进核心随 list_sessions 下发——断线横幅与 ⌘K 的数据源。失败不打扰，
  // 横幅降级为普通重连呈现；核心保留上次结果，断线后再探也拿不到新的。
  useEffect(() => {
    for (const s of sessions) {
      if (s.kind !== "ssh" || !legacyEnabled(s) || tmuxProbedRef.current.has(s.id)) continue;
      if (s.state !== "Connected" && s.state !== "Reconfirming") continue;
      tmuxProbedRef.current.add(s.id);
      // 坑 83：真实核心对 SSH 会话无条件回 Some(TmuxStatus)（未探测=available:false
      // 默认值）——判 `s.tmux` 真值会让静默探针在真域一次都不发（demo 未探测是
      // null，套件全绿纯属镜像语义差异）。必须判 available；每会话只探一次由
      // 上面的 probedRef 守卫（available=false 探过也不会重发）。
      if (s.tmux?.available) continue; // 核心已带可用清单（重连保留语义）
      invoke("tmux_probe", { sid: s.id })
        .then((st: TmuxStatus) => {
          setSessions((cur) => carrySessionsSnapAt(cur, applyTabOrder(cur.map((x) => (x.id === s.id ? { ...x, tmux: st } : x)))));
        })
        .catch(() => { /* 保持无清单态，横幅按无 tmux 呈现 */ });
    }
  }, [sessions, legacyTmux]);

  // tmux 快接菜单（工具栏钮）：主动接入的唯一常驻入口。开菜单重探一发（静默探
  // 测每会话只打一发，清单可能陈旧；exec_fresh 独立通道零屏污染）；点选走恢复
  // 现场同链路（补史→接入）。接入结论由调用方按回执说话（onOutcome），没给就按
  // 默认文案提示。
  const refreshTmuxList = (s: SessionInfo) => {
    invoke("tmux_probe", { sid: s.id })
      .then((st: TmuxStatus) => {
        setSessions((cur) => carrySessionsSnapAt(cur, applyTabOrder(cur.map((x) => (x.id === s.id ? { ...x, tmux: st } : x)))));
        // 顺手拉一次会话清单：菜单行上「另一标签」的标注读的是别的标签此刻接着
        // 什么（3s 轮询的快照）——开菜单这一刻对齐一次，少拿陈旧快照标人
        void refreshListsRef.current();
      })
      .catch(() => { /* 探测失败保留旧清单，不打扰 */ });
  };
  const pickTmuxSession = (
    s: SessionInfo, name: string, onOutcome?: (out: TmuxAttachOutcome | undefined) => void,
  ) => {
    setTmuxMenu(false);
    return restoreTmuxScene(s, name, false, onOutcome);
  };
  // 跨标签标注：同一主机的另一个标签（活着的）此刻正在主视图或面板格子里看这个
  // 会话。同一主机的标签共用一个 tmux 服务器，「哪个标签看哪个会话」是核心按视图
  // 记的事实（tmux_attached / panes），这里只读不记。只做标注——拦不拦由核心按
  // 服务器清单裁决（这里可能滞后），被拒时核心的文案说得出在哪个标签。
  const tmuxViewedElsewhere = (s: SessionInfo, name: string): boolean =>
    sessionsRef.current.some((o) => o.id !== s.id && o.kind === "ssh" && o.host_id === s.host_id
      && (o.state === "Connected" || o.state === "Reconfirming")
      && (o.tmux_attached === name || (o.panes ?? []).some((p) => p.alive && p.tmux_session === name)));
  // 面板中的会话一键切主视图（找茬四轮 D6）：收齐同名窗格再走既有接入链——此前
  // 菜单行 disabled+「先关窗格」，切回主视图要两跳。格是纯视图（detach 零损失可
  // 随时重开），收格后终态单视图，落在面板双向防呆（不许两路并存）允许侧。
  const promotePaneToMain = async (s: SessionInfo, name: string) => {
    setTmuxMenu(false);
    // 并行收格（找茬五轮 B-7）：串行 await 把 N 格 RTT 累加进关键路径，通道堵时
    // 点了菜单长时间无动作——与 closeTmuxPane 注释「界面不该陪着等」自相矛盾。
    // detach 先于接入的次序由 Promise.all 全 settle 后再接入保住；核心侧
    // tmux_pane_close 本轮起自带 3s 预算+后台补发（A-4），挂起面已收窄
    const closes: Promise<void>[] = [];
    for (const [, e] of [...paneTermsRef.current]) {
      if (e.sid === s.id && e.name === name) closes.push(closeTmuxPaneRef.current(e.sid, e.paneId));
    }
    await Promise.all(closes);
    void restoreTmuxScene(s, name);
  };

  // ---- 新建 tmux 会话（快接菜单作曲行）：远端 new-session -d，建好按目标落位 ----
  // 名字白名单/同名预检在 core；这里管 UX：成功=关作曲行+刷清单+走目标链路
  // （main=pickTmuxSession 接入链，接入结果按回执说话；panel=openTmuxPaneCore 直接
  // 开格——建好即 attach 主视图的话「＋面板」对主视图会话是禁用的，新会话再也
  // 进不了面板）；失败=错误就地 role=alert，作曲行保持打开可改可重提。
  const [tmuxCreateOpen, setTmuxCreateOpen] = useState(false);
  const [tmuxCreateName, setTmuxCreateName] = useState("");
  const [tmuxCreateErr, setTmuxCreateErr] = useState<string | null>(null);
  const [tmuxCreateBusy, setTmuxCreateBusy] = useState(false);
  const [tmuxCreateTarget, setTmuxCreateTarget] = useState<"main" | "panel">("main");
  const submitTmuxCreate = async (s: SessionInfo) => {
    const requestedName = tmuxCreateName.trim();
    const name = normalizeTmuxSessionName(requestedName);
    if (!name || tmuxCreateBusy) return;
    // 面板目标先过防呆再建：建出孤儿会话（面板又进不去）比报错更糟。核心侧
    // 仍会兜底，这里只为「不建了就失败」把原因说在作曲行里
    if (tmuxCreateTarget === "panel") {
      if (groupOf(s.id)) { setTmuxCreateErr(t("分屏模式下不可并入面板——请先退出分屏")); return; }
      if ((s.panes ?? []).length >= PANE_MAX) {
        setTmuxCreateErr(t("面板已满（最多 {0} 个窗格）——请先关掉一个窗格，或改为接入主视图", "5"));
        return;
      }
    }
    setTmuxCreateBusy(true); setTmuxCreateErr(null);
    try {
      await invoke("tmux_session_create", { sid: s.id, name });
      setTmuxCreateOpen(false); setTmuxCreateName("");
      refreshTmuxList(s);
      if (requestedName !== name) {
        pushToast("info", t("tmux 名称兼容：「{0}」已转为「{1}」", requestedName, name));
      }
      if (tmuxCreateTarget === "panel") {
        setTmuxMenu(false);
        // 复用开格链（自带「已并入面板」toast / 聚焦新格 / 清单刷新 / 错误 toast）；
        // 建都建成了，开格失败不再弹第二条——清单里能看见它，重开菜单点「＋面板」即可
        void openTmuxPaneCore(s, name, false);
      } else {
        // 「建成」与「接入」是两件事，文案不能先于事实：接入被拒/让路/未确认时
        // 各自如实说（核心的回执带原因），成功文案用核心确认的会话名
        void pickTmuxSession(s, name, (out) => {
          if (!out) {
            pushToast("info", t("已创建 tmux 会话「{0}」，但没有接进主视图——可在 tmux 菜单里点选接入", name));
          } else if (out.confirmed) {
            pushToast("ok", t("已创建并接入 tmux 会话「{0}」", out.session));
          } else {
            pushToast("info", t("已创建 tmux 会话「{0}」——{1}", name, out.note ?? t("tmux 尚未确认本视图接入")));
          }
        });
      }
    } catch (e) {
      setTmuxCreateErr(friendlyError(e));
    } finally {
      setTmuxCreateBusy(false);
    }
  };
  // 菜单关（点选/开面板/点外）即弃作曲行残态——下次打开是干净的（目标回默认）
  useEffect(() => {
    if (!tmuxMenu) {
      setTmuxCreateOpen(false); setTmuxCreateName(""); setTmuxCreateErr(null);
      setTmuxCreateTarget("main");
    }
  }, [tmuxMenu]);

  // ---- tmux 面板（一标签多 tmux 会话）：开格 / 关格 ----
  // 开格核心：同连接附加交互通道跑 `tmux -u attach`（核心侧防呆：同会话两路视图、
  // 同名格、上限、存在性核验）。返回即乐观建格（不等 3s 快照），布局 + fit 后聚焦新格。
  // quiet=true（工作空间恢复）：不打扰——不弹 per-格 toast、不抢焦点；Gone（tmux
  // 会话已不在服务器）单独归类给调用方做汇总。核心把 Gone 落成 invalid_input +
  // 「tmux 会话不存在」文案（handle.rs pane_open_inner；demo 镜像同文案），消息
  // 判别是既有错误契约下最窄的可靠归位。
  const openTmuxPaneCore = async (s: SessionInfo, name: string, quiet = false): Promise<{ ok: boolean; gone: boolean }> => {
    if (groupOf(s.id)) {
      if (!quiet) pushToast("info", t("分屏模式下不可并入面板——请先退出分屏"));
      return { ok: false, gone: false };
    }
    try {
      const main = termsRef.current.get(s.id)?.term;
      const cols = main ? Math.max(20, Math.floor(main.cols / 2)) : 80;
      const rows = main ? Math.max(6, main.rows) : 24;
      const p = await invoke("tmux_pane_open", { sid: s.id, session: name, cols, rows });
      await ensurePaneTerm(s.id, p.pane_id, p.tmux_session);
      layoutTmuxPanes();
      fitTerminal();
      setTimeout(() => fitTerminal(), 150);
      if (!quiet) paneTermsRef.current.get(`${s.id}:${p.pane_id}`)?.term.focus(); // quiet 不抢焦点：活动标签会把用户正敲的键导进新格（恢复等待期用户已在主视图干活）
      if (!quiet) pushToast("ok", t("已并入面板：{0}", name));
      void refreshLists();
      return { ok: true, gone: false };
    } catch (e) {
      if (!quiet) { pushToast("err", errMsg(e)); return { ok: false, gone: false }; }
      const pe = parseWireError(e);
      return { ok: false, gone: pe.kind === "invalid_input" && pe.message.includes("不存在") };
    }
  };
  const openTmuxPane = (s: SessionInfo, name: string) => {
    setTmuxMenu(false);
    void openTmuxPaneCore(s, name, false);
  };

  // 关格：只拆客户端通道（detach），tmux 会话与其中进程继续运行。先收格再通知核心——
  // 后端关通道可能卡在写锁上（远端停读时的写入），界面不该陪着等；核心侧已不存在
  // （掉线摘除/重建换装）同样照常收格。关闭时刻记入 paneClosedRef——在途的旧快照
  // 仍列着它时，对账 5s 内不重建（防关了又闪回）。
  const closeTmuxPane = async (sid: string, paneId: number) => {
    const key = `${sid}:${paneId}`;
    const e = paneTermsRef.current.get(key);
    // 正在搜这个格：先收查找框，别把 addon 指到已 dispose 的终端
    if (searchTargetKeyRef.current === key) closeSearch();
    paneClosedRef.current.set(key, Date.now());
    disposePane(key);
    layoutTmuxPanes();
    fitTerminal();
    setTimeout(() => fitTerminal(), 150);
    if (e) pushToast("ok", t("已关闭窗格：{0}（tmux 会话仍在运行）", e.name));
    // 只回到“记忆中的子窗口”：关的是未聚焦格时别把焦点从另一个格子抢回主视图
    if (sid === sidRef.current) focusTermFor(sid);
    try { await invoke("tmux_pane_close", { sid, paneId }); } catch { /* 已不在核心侧：照常收格 */ }
    void refreshLists();
  };
  closeTmuxPaneRef.current = closeTmuxPane;

  // 墙 props 稳定化（找茬四轮 B3 的 memo 前提）：内联闭包每渲染换引用 = TmuxWall
  // 的 memo 形同虚设，App 每 3s 的整树 diff 直接砸进墙的逐字符 ANSI 重算。deps 钉
  // wallSession（sameShape 复用旧引用——数据没变时回调引用稳定）；openTmuxPane 走
  // ref 斩断依赖链。
  const openTmuxPaneRef = useRef(openTmuxPane);
  openTmuxPaneRef.current = openTmuxPane;
  const wallFetchCells = useCallback(async (): Promise<Array<[string, TmuxWallCell]>> => {
    if (!wallSession) return [];
    // targets 在**请求发出时**定格并配好格键——回包与键成对，await 窗口
    // 内 3s 会话轮询改清单（杀/建/改名）也不会单拍错位
    const src = wallSession.tmux?.sessions ?? [];
    const cells = await invoke("tmux_wall_snapshot", {
      sid: wallSession.id,
      targets: src.map((x) => ({ id: x.id ?? "", name: x.name })),
    });
    return cells.map((c, i) => [src[i] ? (src[i].id || src[i].name) : "", c]);
  }, [wallSession]);
  const wallSendInput = useCallback(
    async (target: TmuxWallTarget, lit: string, keys: string[]): Promise<TmuxWallCell> =>
      invoke("tmux_wall_input", { sid: wallSession?.id ?? "", target, lit, keys }),
    [wallSession],
  );
  // 墙视图粘贴收口（与主终端同一张危险形态表）：墙走服务端 send-keys -l 字面
  // 通道，没有 bracketed paste——多行粘贴的每个换行都会被远端立即执行，因此
  // 换行一律先确认。确认后回调 accept 把文本送回墙的字面批量。
  const wallPasteAcceptRef = useRef<((text: string) => void) | null>(null);
  const requestWallPaste = useCallback((text: string, accept: (text: string) => void) => {
    if (!text) return;
    const deliver = (risk: PasteHit[]) => {
      const multi = /[\n\r]/.test(text);
      if (multi || risk.length) {
        wallPasteAcceptRef.current = accept;
        setPasteConfirm({
          sid: wallSession?.id ?? "",
          hostName: `${wallSession?.host_name ?? t("该会话")} · ${t("tmux 墙")}`,
          text,
          risk,
          multi,
          kind: "wall",
        });
      } else {
        accept(text);
      }
    };
    if (pasteGuardRef.current && PASTE_DANGER_PREFILTER.test(text)) {
      invoke("scan_paste_danger", { text })
        .then((hits) => deliver(hits ?? []))
        .catch(() => deliver([])); // 扫描失败不阻断人类操作：退回多行确认口径
    } else {
      deliver([]);
    }
  }, [wallSession]);
  // 确认框任何关闭路径（发送/取消/Esc/点遮罩）都丢弃待决 accept，防迟到确认
  // 把旧文本送进已变的墙。
  useEffect(() => {
    if (!pasteConfirm) wallPasteAcceptRef.current = null;
  }, [pasteConfirm]);
  // pane 贴格子：resize 成格子字符预算（守卫在核心；attach 客户端在场照样贴），
  // 返回每格原样回执供关墙恢复留存。失败静默——300ms 节拍的 pane_height 就是
  // 反馈环，contain 缩放兜底照常呈现。
  const wallFitPanes = useCallback(
    async (fits: TmuxWallFit[]): Promise<TmuxWallFitResult[]> => {
      if (!wallSession || !fits.length) return [];
      return await invoke("tmux_wall_fit", { sid: wallSession.id, fits });
    },
    [wallSession],
  );
  // 关墙恢复：sid 由墙组件 prop 钉死后随调用带回（组件卸载 cleanup 拿到的是
  // 最后提交渲染闭包的 prop，不受「关墙置空 wallSession」竞态影响），回调本身
  // 零依赖不换引用，也不会把 A 墙的迟到恢复串到 B 的连接上。
  const wallRestorePanes = useCallback(async (sid: string, items: TmuxWallRestoreItem[]) => {
    if (!sid || !items.length) return;
    await invoke("tmux_wall_fit_restore", { sid, items });
  }, []);
  const wallPromote = useCallback(
    (name: string) => {
      setTmuxWallSid(null);
      const s = wallSession;
      if (s) void openTmuxPaneRef.current(s, name);
    },
    [wallSession],
  );
  const wallClose = useCallback(() => setTmuxWallSid(null), []);

  const currentCwd = sessionCwd?.sid === sid ? sessionCwd.cwd : null;
  // 后台会话断线必须出声：盯着 A 标签时 B 掉线此前无任何提示（重连横幅只属于
  // 当前会话），切过去才发现命令没跑。只在进入 Disconnected 的那一拍提示一次；
  // Degraded/Reconnecting 是自动重连的中间态，不打扰。
  const prevSessionStatesRef = useRef(new Map<string, string>());
  useEffect(() => {
    const prev = prevSessionStatesRef.current;
    const next = new Map<string, string>();
    const lost: string[] = [];
    for (const s of sessions) {
      next.set(s.id, s.state);
      const was = prev.get(s.id);
      if (was !== s.state && s.state !== "Connected") discardInput(s.id);
      if (was && was !== "Disconnected" && s.state === "Disconnected" && s.kind === "ssh" && s.id !== sidRef.current) {
        lost.push(s.host_name);
      }
    }
    for (const id of prev.keys()) if (!next.has(id)) discardInput(id);
    prevSessionStatesRef.current = next;
    if (lost.length) pushToast("err", t("后台会话已断开：{0}", lost.join(t("、"))));
  }, [sessions, pushToast]);
  // 重确认提示（KI-137，§6.4）：当前会话进入「已重连 · 待核实」的那一拍弹一次
  // toast 说明语义。状态本身仍全程可见：标签琥珀点 + 工具栏状态胶囊（title 带同一句说明）。
  // 只认状态迁移的那一拍：页面刚载入时已是重确认态的会话不补弹。
  const prevReconfirmRef = useRef(new Map<string, string>());
  useEffect(() => {
    const prev = prevReconfirmRef.current;
    prevReconfirmRef.current = new Map(sessions.map((s) => [s.id, s.state] as const));
    const cur = sessions.find((s) => s.id === sidRef.current);
    if (cur && cur.state === "Reconfirming" && prev.has(cur.id) && prev.get(cur.id) !== "Reconfirming") {
      pushToast("info", reconfirmNote(), undefined, 6000);
    }
  }, [sessions, pushToast]);

  const currentHost = current ? hosts.find((h) => h.id === current.host_id) : undefined;
  // UX 五轮：默认编码 UTF-8 不再上状态条（没有 ssh client 关心默认编码；GBK 例外
  // 保留——乱码排查信号，编码自适应的入口仍在连接详情/主机编辑）
  const sbLeft = current
    ? `${currentHost?.address === "local" ? t("本地") : "SSH"}${currentHost?.charset === "gbk" ? " · GBK" : ""}`
    : t("未连接");
  // R35 状态条计数=进行中任务（排队/传输/提交/取消中/待决——§194 后台事件只更新计数）
  const runningTransfers = transfers.filter((t) => t.status === "running" || t.status === "queued" || t.status === "committing" || t.status === "cancelling" || t.status === "awaiting").length;
  // 冲突待裁决数（计数含 awaiting 但裸数字不引人——warn 色提醒「有卡在等人」）
  const awaitingTransfers = transfers.filter((t) => t.status === "awaiting").length;
  // §358 队列行须展示「主机/会话」——抽屉是窗口级（list_transfers 全量、跨会话），
  // 会话不再由所在面板隐含，故按 sid 回查主机名；会话已不在时回退短 id（如实不虚构）。
  const hostLabel = (sid?: string): string =>
    !sid ? "—" : sessions.find((s) => s.id === sid)?.host_name ?? sid.slice(0, 8);
  // 分屏组命名：自动名=两成员显示名相连，渲染期从成员实时推导（成员替换/
  // 交换自动名跟随）；组 name 非空=用户改过名，钉住不跟随。散伙即随组丢弃。
  const memberLabel = (id: string) =>
    tabNames[id] ?? sessions.find((x) => x.id === id)?.host_name ?? id;
  const splitGroupLabelOf = (g: SplitGroup) =>
    g.name ?? `${memberLabel(g.main)} + ${memberLabel(g.second)}`;
  const splitGroupLabel = splitPanes ? splitGroupLabelOf(splitPanes) : null;
  // R35 rev 中-1：重试必须在**在场会话**内重跑（核心 retry_transfer 按旧 session_id
  // 取会话；会话不持久化，重启恢复的 Interrupted 其会话必然已不在 → SessionNotFound）。
  // 故仅当原会话仍在时给「重试」钮，否则如实告知（不渲染必死的钮）；pending- 占位卡
  // 无真实 id 同理（rev 低-1）。
  const canRetry = (t: TransferCard): boolean =>
    !t.id.startsWith("pending-") && !!t.sid && sessions.some((s) => s.id === t.sid);

  // 十九轮：命令面板条目——按当前状态构建（会话/连接/当前会话操作/应用动作）。
  // 置于组件尾部：引用的 handler 全部已初始化（TDZ 敏感）。
  // 五轮架构审计：曾是 useMemo——但依赖里 createSession/toggleSessionLog/takeover
  // 等是每次渲染新建的普通函数，memo 从未命中，徒留 24 项依赖数组的维护负担与
  // 「已优化」的错觉；数组本身构建很便宜（几个循环），改为普通求值。
  const nextAppearance = APPEARANCES[(APPEARANCES.findIndex((a) => a.id === appearance) + 1) % APPEARANCES.length];
  const resumeRows = useMemo(() => resumeOrder(persistentRefs, sessionHistory), [persistentRefs, sessionHistory]);
  const navResumeRows = useMemo(() => resumeOrder(navPersistentRefs, sessionHistory), [navPersistentRefs, sessionHistory]);
  const paletteItems = (() => {
    const items: PaletteItem[] = [];
    const active = sessions.find((x) => x.id === sid);
    const stLabel = (s: SessionInfo) => (s.id === sid ? t("当前") : s.state === "Connected" ? t("已连接") : s.state === "Disconnected" ? t("已断开") : s.state);
    for (const s of sessions) {
      const notice = notices.get(s.id);
      const info = activeAgents.get(s.id) ?? notice;
      const agent = info?.name;
      items.push({
        agent, id: "goto-" + s.id, group: t("会话"),
        host: { id: s.host_id, local: s.kind === "local" },
        title: t("切换到 {0}", tabNames[s.id] ?? s.host_name),
        hint: [info?.project, agent, notice ? noticeText(notice) : stLabel(s)].filter(Boolean).join(" · "), keywords: s.host_name + " 切换",
        run: () => { void attachSession(s.id).catch((e) => pushToast("err", errMsg(e))); },
      });
    }
    if (hosts.some((h) => h.address === "local" || h.id === "local")) {
      items.push({
        id: "local-term", group: t("连接"), title: t("打开本地终端"), hint: t("本机 PTY"),
        host: { id: "local", local: true },
        run: () => { const lh = hosts.find((h) => h.id === "local"); if (lh) void createSession(lh); },
      });
    }
    // 本地终端一等公民轮：启动自动开本地终端占据首屏后，恢复枢纽收进面板常驻可达
    //（「点了才连」语义不变，TOFU/双因素照旧）。仅过滤已经打开的现场，其他主机仍可恢复。
    if (remainingScenes.length > 0) {
      items.push({
        id: "restore-scene", group: t("连接"), title: t("恢复上次现场（{0}）", remainingScenes.length),
        hint: t("受控退出时的屏幕快照——恢复走完整建连流程"), keywords: "恢复 现场 快照 restore",
        run: () => { void restoreScenes(remainingScenes); },
      });
    }
    if (!remoteOpen && lastSessionHosts.length > 0) {
      const rowsH = lastSessionHosts.flatMap((hid) => hosts.find((h) => h.id === hid) ?? []);
      if (rowsH.length > 0) {
        const namesH = rowsH.map((h) => h.name).join(t("、"));
        items.push({
          id: "reconnect-last", group: t("连接"), title: t("重连上次会话（{0}）", rowsH.length),
          // 上次没用过 tmux 面板时不承诺窗格/布局恢复（如实）
          hint: lastWorkspaceCombos.length > 0 ? `${namesH} · ${t("含上次的 tmux 窗格与布局")}` : namesH,
          keywords: "重连 上次 会话 恢复 工作空间 reconnect workspace",
          run: () => { void restoreLastWorkspace(); },
        });
      }
    }
    for (const h of hosts) {
      if (h.id === "local") continue;
      items.push({
        id: "conn-" + h.id, group: t("连接"),
        host: { id: h.id, local: false },
        title: t("连接 {0}", h.name),
        hint: `${h.username}@${h.address}:${h.port}`, keywords: [h.address, h.username, ...(h.tags ?? []), "连接"].join(" "),
        run: () => { void createSession(h).catch((e) => pushToast("err", errMsg(e))); },
      });
    }
    items.push({
      id: "quick-connect", group: t("连接"), title: t("快速连接（不存主机，临时连接一次）"),
      keywords: "一次性 临时 connect",
      run: () => { setShowQuickConnect(true); setShowAddHost(false); setShowImport(false); },
    });
    const projectHost = active ? hosts.find(h => h.id === active.host_id) : workspaceHost;
    if (paletteOpen && projectHost && !splitPanes && !isMobilePlatform()) {
      items.push({ id: "projects", group: t("连接"), title: t("项目收藏"), hint: projectHost.name,
        keywords: "project folder 目录", run: () => projects.show() });
      // 仅在面板打开时组织当前主机的搜索项，选择后先核对，绝不直接建连。
      projects.list.forEach((p, i) => items.push({
        id: "project-" + i, group: t("项目收藏"), title: p.name, hint: p.path,
        keywords: [p.tool, p.path, projectHost.name].join(" "), run: () => projects.show(p),
      }));
    }
    if (active) {
      const menuHost = hosts.find((x) => x.id === active.host_id);
      if (menuHost) {
        items.push({
          id: "dup-tab", group: t("当前会话"), title: t("复制标签页（同主机新会话：{0}）", menuHost.name),
          run: () => { void createSession(menuHost); },
        });
      }
      items.push({
        id: "rename-tab", group: t("当前会话"), title: t("重命名标签…"),
        run: () => setRenaming({ sid: active.id, value: tabNames[active.id] ?? active.host_name }),
      });
      // 分屏入口（六轮 C6-3）：分屏已有工具栏/右键菜单/Ctrl+D 三条活入口，但 ⌘K
      // 自认「唯一全模式可达层」而分屏缺席=可发现性死角（搜「分屏/split」零结果，
      // 同量级的复制/重命名/关闭都在列）。
      // 七轮（交付前审查）：不再镜像已删的标签 hover 钮，而是镜像真实可执行的动作——
      // 已分屏且当前会话是成员时给「退出分屏」（此前列「放到右侧分屏」但
      // enterSplitWith 首行自指卫兵直接 return，面板关掉、界面零变化=静默 no-op，
      // 正是删标签钮的理由）；只有一个会话时也无可分对象，不列。
      if (splitPanes && (splitPanes.main === active.id || splitPanes.second === active.id)) {
        items.push({
          id: "split-exit", group: t("当前会话"), title: t("退出分屏（两个会话都保留）"),
          keywords: "分屏 split 退出 unsplit 左右 上下 并排",
          run: () => { void exitSplit(); },
        });
      } else if (sessions.length > 1) {
        items.push({
          id: "split-active", group: t("当前会话"),
          // 活动会话无组时选「分屏」必须让用户挑第二个会话——直接 enterSplitWith(active)
          // 是自指卫兵静默 no-op（旧实现的面板零变化）；打开会话选择菜单
          title: t("分屏（选择{0}侧会话）…", splitDir === "tb" ? t("下") : t("右")),
          keywords: "分屏 split 左右 上下 并排",
          run: () => { setSplitMenu(true); },
        });
      }
      // tmux 联动：当前主机有 tmux 会话清单时给按需切换入口——会话管理器的最终
      // 形态不是面板，是命令面板里几行按需出现的条目；无 tmux 时一个字都不多。
      const atmux = active.kind === "ssh" && legacyEnabled(active) ? active.tmux : null;
      if (atmux?.available && atmux.sessions.length > 0
        && (active.state === "Connected" || active.state === "Reconfirming")) {
        for (const ms of atmux.sessions) {
          // 已在面板格子里的会话不能切进主视图（同一会话不做两路视图）：不列出，
          // 免得点了只换来一条防呆报错（快接钮菜单是禁用并写明原因）
          if ((active.panes ?? []).some((p) => p.tmux_session === ms.name)) continue;
          // 另一标签正在看：照常列出并标注（核心才是权威，点了由核心裁决）
          const elsewhere = tmuxViewedElsewhere(active, ms.name);
          items.push({
            id: "tmux-" + ms.name, group: t("当前会话"),
            title: t("切换到 tmux 会话：{0}（{1} 窗口）", ms.name, String(ms.windows))
              + (elsewhere ? ` · ${t("另一标签正在查看")}` : ""),
            keywords: `tmux ${ms.name} attach 恢复 现场`,
            run: () => { void restoreTmuxScene(active, ms.name); },
          });
        }
      }
      items.push({
        id: "toggle-log", group: t("当前会话"),
        title: active.logging ? t("停止记录会话日志") : t("记录会话日志"),
        hint: t("输出落 data/logs"),
        run: () => { void toggleSessionLog(active); },
      });
      if (active.logging) {
        items.push({
          id: "open-log", group: t("当前会话"), title: t("打开日志文件夹"),
          run: () => { void openSessionLogFolder(active.id); },
        });
      }
      // 专注模式巡检补：session-toolbar/工具菜单整条隐藏后，下面这些动作此前
      // 只剩键盘路径或完全无入口（接管并停止、文件/转发面板）。⌘K 面板是唯一
      // 全模式可达层——专注下照样可用，入口在此补齐。
      items.push({
        id: "term-search", group: t("当前会话"), title: t("搜索终端内容"), hint: formatBinding(keymap.search, isMacPlatform()),
        keywords: "查找 search",
        run: () => { dispatchRef.current({ id: "search" }); },
      });
      items.push({
        id: "panel-files", group: t("当前会话"),
        title: rightPanel === "files" ? t("关闭文件面板") : t("打开文件面板"),
        keywords: "sftp 上传 下载 目录浏览",
        run: () => setRightPanel(rightPanel === "files" ? null : "files"),
      });
      if (remoteOpen) {
        items.push({
          id: "panel-forwards", group: t("当前会话"),
          title: rightPanel === "forwards" ? t("关闭端口转发面板") : t("打开端口转发面板"),
          keywords: "隧道 tunnel",
          run: () => setRightPanel(rightPanel === "forwards" ? null : "forwards"),
        });
      }
      items.push({
        id: "panel-blocks", group: t("当前会话"),
        title: rightPanel === "blocks" ? t("关闭命令块面板") : t("打开命令块面板"),
        keywords: "命令 块 blocks 历史 重跑",
        run: () => setRightPanel(rightPanel === "blocks" ? null : "blocks"),
      });
      // P2-a 广播输入：专注模式藏了状态栏，⌘K 是唯一全模式可达入口（巡检补入口同款）
      items.push({
        id: "panel-broadcast", group: t("当前会话"),
        title: broadcastTargets.length > 0 ? t("广播输入（已勾选 {0} 个会话）", broadcastTargets.length) : t("广播输入…"),
        keywords: "broadcast 多会话 同步键入 同发",
        run: () => setBroadcastOpen(true),
      });
      items.push({
        id: "close-session", group: t("当前会话"), title: t("关闭会话（{0}）", tabNames[active.id] ?? active.host_name),
        danger: true, keywords: "关闭 断开",
        run: () => requestCloseSession(active),
      });
    }
    items.push({
      id: "open-settings", group: t("应用"), title: t("打开设置"), keywords: "偏好 字号 外观 编码",
      run: () => setShowSettings(true),
    });
    {
      const next = nextAppearance;
      items.push({
        id: "cycle-appearance", group: t("应用"),
        title: t("外观切换为「{0}」", t(next.label)), hint: t("跟随系统 / 深色 / 浅色 循环"),
        keywords: "主题 深浅 暗色 亮色",
        run: () => changeAppearance(next.id),
      });
    }
    items.push({
      id: "toggle-hostbar", group: t("应用"),
      title: hostbarOpen ? t("隐藏主机栏") : t("显示主机栏"), hint: formatBinding(keymap.hostbar, isMacPlatform()),
      run: () => toggleHostbar(!hostbarOpen),
    });
    if (!isMobilePlatform()) {
      items.push({
        id: "toggle-monitor", group: t("应用"),
        title: monitorOpen ? t("关闭资源监控大屏") : t("打开资源监控大屏（多服务器 + Ascend NPU）"),
        hint: t("活动栏"), keywords: "监控 资源 cpu 内存 网络 npu ascend 仪表 监视 面板",
        run: () => toggleMonitor(!monitorOpen),
      });
    }
    items.push({
      id: "toggle-focus", group: t("应用"),
      title: focusMode ? t("退出专注模式") : t("进入专注模式（界面全让位给终端）"),
      hint: FOCUS_KEY_LABEL, keywords: "全屏 zen focus 专注 沉浸 极简",
      run: () => applyFocus(!focusMode),
    });
    items.push({
      id: "toggle-zen-strip", group: t("应用"),
      title: zenStripAuto ? t("专注模式标签条：改为常驻") : t("专注模式标签条：改为自动隐藏"),
      hint: zenStripAuto ? t("当前：自动隐藏（顶缘浮标唤出）") : t("当前：常驻"),
      keywords: "标签 常驻 隐藏 自动 专注",
      run: () => { setZenStrip(!zenStripAuto); pushToast("ok", zenStripAuto ? t("专注模式标签条已改为常驻") : t("专注模式标签条已改为自动隐藏（顶缘浮标唤出）")); },
    });
    if (!isMobilePlatform()) items.push({
      id: "import-sshconfig", group: t("应用"), title: t("导入 ~/.ssh/config"),
      run: () => { if (focusMode) applyFocus(false); if (!hostbarOpen) toggleHostbar(true); setShowImport(true); setShowAddHost(false); setEditingHost(null); setPrefillEntry(null); },
    });
    return items;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  })();


  // 专注模式（F11）标签条钉住态：焦点/重要事实在标签条上时不可藏——hover 依赖
  // 鼠标，这些态鼠标可能根本不在窗口（键盘流、后台响铃、断线横幅）。钉住时标签
  // 条回流到常规槽位（CSS .zen-pin），绝不悬浮遮盖断线/接管等 notice。
  // 空会话也钉（巡检补）：浮标要 sessions>0 才渲染，专注+自动隐藏+零标签时整条
  // 只剩 6px 抓手，「新建连接」钮无从发现——没有标签时条就留在眼前。
  // 标签右键菜单/分屏菜单也钉（巡检补）：.ctx-menu 44、.split-menu 43 都低于
  // 滑出条的 45——钉住回流 static 后整条落到 z41 遮罩之下，菜单不被压住。
  // Reconfirming 仍钉（KI-137）：重确认横幅已改成一次性 toast，专注态工具栏
  // 状态胶囊是藏起的，标签上的琥珀点是这段时间唯一常显的状态。
  // 自主模式横幅与「接管停止结果」也钉：两者都排在工作区顶部，静林把自动隐藏条
  // 改成不透明 --bg 后，悬停展开会整块盖住它们（GitHub #73 审核发现）。
  const zenPin = sessions.length === 0 || searchOpen || !!renaming || tabsMenuOpen || focusHostMenu || !!tabMenu || !!splitMenu || !!connError
    || bellSids.size > 0
    || (current != null && (
      current.state === "Degraded" || current.state === "Reconnecting"
      || current.state === "Disconnected" || current.state === "Reconfirming"
    ));

  // 监控大屏卡片数据（大屏轮）：按**服务器**去重——同一台机器的多条 SSH 连接
  // 合一张卡（×N 徽标），采样也只走一条通道（monitor-store 按键单例，多条连接
  // 对同一台机器各轮一遍 exec 是纯浪费）。键 = user@address:port（保存主机回查
  // 得到；快速连接的主机不在 hosts 里，退回 @主机名——同名去重，异名不去）。
  // Closed/Disconnected 不进大屏——已停采的机器不占卡片；Degraded/Reconnecting
  // 保留存在感。代言会话选代表：优先 Connected、再当前激活标签，稳定不抖动；
  // 代表关闭时同机其余会话自动顶上（store 重绑，历史曲线不断）。
  const monitorCards: MonitorCardHost[] = useMemo(() => {
    const keyOf = (s: SessionInfo): string => {
      const h = hosts.find((x) => x.id === s.host_id);
      return h ? `${h.username}@${h.address}:${h.port}` : `@${s.host_name}`;
    };
    const groups = new Map<string, SessionInfo[]>();
    for (const s of sessions) {
      // 本机监控轮：local 会话进大屏——probe_metrics 按 kind 分支原生采样，
      // 本地与远端都是终端，监控同权（键 user@local:0 天然一卡一机）。
      if ((s.kind !== "ssh" && s.kind !== "local") || s.state === "Closed" || s.state === "Disconnected") continue;
      const k = keyOf(s);
      const g = groups.get(k);
      if (g) g.push(s); else groups.set(k, [s]);
    }
    const rank = (s: SessionInfo): number => ((s.state === "Connected" ? 0 : 1) * 2 + (s.id === sid ? 0 : 1));
    return [...groups.entries()].map(([key, g]) => {
      const rep = [...g].sort((a, b) => rank(a) - rank(b))[0];
      return {
        key,
        sid: rep.id,
        hostName: rep.host_name,
        user: hosts.find((h) => h.id === rep.host_id)?.username,
        state: rep.state,
        active: g.some((s) => s.id === sid),
        dup: g.length,
        tabNames: g.map((s) => tabNames[s.id] ?? s.host_name),
      };
    });
  }, [sessions, hosts, sid, tabNames]);

  // 在连服务器 → store（开关轮）：条目生命周期的唯一入口。monitorCards 随会话
  // 清单（3s 轮询）重算，effect 跟着重跑——新连接自动开采、关掉的连接自动拆
  // 链；大屏关着也照跑（采集跟开关走，不跟面板走）。放在 monitorCards 声明后：
  // deps 数组内联求值，前置会 TDZ 炸
  useEffect(() => {
    syncMonitorTargets(monitorCards.map((c) => ({ key: c.key, sid: c.sid })));
  }, [monitorCards, monGeneral, monNpu]);

  // 会话清单行：桌面「标签列表」与移动端紧凑切换器共用（GitHub #45 把标签按钮行
  // 收成一颗下拉）。切换走 attachSession；关闭走 requestCloseSession，与标签 ✕
  // 同一确认契约（活动会话先确认影响）。
  const hints = useMemo(() => hostHints(hosts), [hosts]);
  const actual = sid ? endpoints.get(sid) : undefined;
  const changedHost = actual && workspaceHost && endpointText(actual) !== endpointText(workspaceHost);
  const contextHint = changedHost ? endpointText(actual) : scopeId && hints.get(scopeId);
  const previousNumbers = useRef(new Map<string, number>());
  const numbers = useMemo(() => sessionNumbers(sessions, previousNumbers.current), [sessions]);
  useLayoutEffect(() => { previousNumbers.current = numbers; }, [numbers]);
  const sessionLabels = useMemo(() => {
    const labels = new Map<string, string>();

    for (const s of sessions) {
      const remote = s.persistent && navPersistentRefs.find(r => r.host_id === s.host_id &&
        r.session_id === s.persistent?.[0] && r.session_epoch === s.persistent[1]);
      const project = (activeAgents.get(s.id) ?? notices.get(s.id))?.project;
      labels.set(s.id, remote ? sessionSummary(remote, s.host_name, sessionHistory, tabNames[s.id], project).name
        : tabNames[s.id] || project || t("终端 {0}", numbers.get(s.id)!));
    }
    return distinctLabels(sessions, labels, numbers);
  }, [tabNames, sessions, numbers, navPersistentRefs, sessionHistory, activeAgents, notices, locale]);
  const switchLayout = (enabled: boolean) => {
    setHostLayout(enabled);
    if (!enabled) setSelectedHost(null);
    try { localStorage.setItem("ui.hostTabs", enabled ? "1" : "0"); } catch { /* 仅当前窗口 */ }
  };
  const waitingHosts = new Map<string,number>();
  const addWaiting = (host: string) => waitingHosts.set(host,(waitingHosts.get(host) ?? 0) + 1);
  const attentionSessions = sessions.filter(s => {
    const waiting = activeAgents.get(s.id)?.phase === "waiting";
    if (waiting) addWaiting(s.host_id);
    return waiting || notices.has(s.id) || completed.has(s.id);
  });
  const detachedWaiting = navPersistentRefs.flatMap(row => {
    const key = remoteKey(row);
    const agent = remoteAgents.get(key);
    if (agent?.phase !== "waiting" || localForRemote(sessions,row)) return [];
    addWaiting(row.host_id);
    const host = hosts.find(h => h.id === row.host_id);
    const label = [host?.name, sessionHistory[key]?.alias || row.name, agent.name, t("等待输入")].filter(Boolean).join(" · ");
    return [{label, button: <div key={key} className="tm-row">
      <button className="tm-main" role="menuitem" disabled={attaching.has(key)} title={label}
        data-testid="waiting-reattach" onClick={() => { setTabsMenuOpen(false); void reattachPersistentRef(row); }}>
        <SessionSymbol name={agent.name}/><span className="tab-label">{label}</span>
        <AgentActivity phase="waiting"/><span className="tm-state">{t("接回")}</span>
      </button>
    </div>}];
  });
  const sessionMenuRows = (visible = sessions, filtered = false) => (
    <>
      {sessions.length === 0 && <div className="dim" style={{ padding: "6px 10px" }}>{t("暂无会话")}</div>}
      {visible.map((s) => {
        const st = stateLabel(s.state);
        const label = byHost ? s.host_name + " · " + sessionLabels.get(s.id)
          : tabNames[s.id] ?? s.host_name;
        const source = desktopLayout ? sessionEndpoint(s) : "";
        const notice = notices.get(s.id);
        const info = activeAgents.get(s.id) ?? notice;
        const agent = info?.name;
        // KI-144：菜单行同步标签活跃度——久未输出改报「N 分钟无输出」+ 空心点 + 非当前行
        // 文字退一档；正在输出只做静态辉光（菜单是瞬时界面，光环节拍只服务标签条）。
        const idle = idleMin[s.id];
        const live = liveSids.has(s.id);
        const status = info?.phase === "waiting" ? t("等待输入") : info?.phase === "done" ? t("本轮已完成") :
          notice ? noticeText(notice) : completed.has(s.id) ? t("长命令已完成") : idle !== undefined ? idleText(idle) : st.text;
        return (
          <div className={"tm-row" + (sid === s.id ? " tm-active" : "")
            + (idle !== undefined ? " tm-idle" : "") + (live ? " tm-live" : "")}
            key={s.id} data-sid={s.id}>
            <button className="tm-main" role="menuitem" title={[label, info?.project, agent, source !== label && source, status].filter(Boolean).join(" · ")}
              onClick={() => { setTabsMenuOpen(false); void attachSession(s.id); }}>
              {desktopLayout && (agent ? <SessionSymbol name={agent} /> : <HostSymbol id={s.host_id} local={s.kind === "local"} />)}
              {!desktopLayout && <span className={"tab-dot " + st.cls} aria-hidden="true" />}
              <span className="tab-label">{label}{info?.project && !label.includes(info.project) && <span> · {info.project}</span>}{agent && !label.includes(agent) && <span className="tm-agent"> · {agent}</span>}</span>
              {desktopLayout && <span className={"tab-dot " + st.cls} aria-hidden="true" />}
              <span className={"mono tm-state " + (idle !== undefined ? "dim" : st.cls)}>{status}</span>
              {source && source !== label && <bdi className="tm-source">{source}</bdi>}
            </button>
            {s.state === "Disconnected" && (
              <button className="tm-act" title={t("重连该会话")} disabled={manualRetries.has(s.id)}
                onClick={() => { setTabsMenuOpen(false); reconnectSession(s); }}>{t("重连")}</button>
            )}
            <button className="tm-act tm-close" data-testid={"m-tab-close-" + s.id}
              title={t("关闭会话 {0}", s.host_name)} aria-label={t("关闭会话 {0}", s.host_name)}
              onClick={() => { setTabsMenuOpen(false); requestCloseSession(s); }}><IconX size={11} /></button>
          </div>
        );
      })}
      {/* 收纳批量入口（随标签列表菜单）：收纳其余 / 展开全部。只在有意义时出现。
          用 tm-batch 而不是 tm-row：它们不是会话行（不计入会话数/关闭动作）。
          移动端标签条（.tabbar）被隐藏，收纳没有可见表现——与标签条显隐同源收起入口 */}
      {!filtered && !isMobilePlatform() && barEntries.length > 1 && (
        <div className="tm-batch">
          <button className="tm-main" role="menuitem" data-testid="tm-collapse-others"
            title={t("把除当前标签外的其余标签收成短胶囊，排到标签条右侧（会话保持在线）")}
            onClick={() => { setTabsMenuOpen(false); collapseOtherTabs(); }}>
            <span className="tab-label">{t("收纳其余 {0} 个标签", barEntries.length - 1)}</span>
          </button>
        </div>
      )}
      {!filtered && !isMobilePlatform() && collapsedCount > 0 && (
        <div className="tm-batch">
          <button className="tm-main" role="menuitem" data-testid="tm-expand-collapsed"
            title={t("把已收纳的短胶囊恢复为完整长度")}
            onClick={() => { setTabsMenuOpen(false); expandAllCollapsedTabs(); }}>
            <span className="tab-label">{t("展开全部收纳（{0}）", collapsedCount)}</span>
          </button>
        </div>
      )}
    </>
  );

  const desktopLayout = wideDesktop && !isMobilePlatform() && !focusMode;
  // 侧栏按完整标签顺序列出会话，跨主机分屏的两个成员可各自直达。
  const ordinaryByHost = useMemo(() => {
    const groups = new Map<string, SessionInfo[]>();
    if (!desktopLayout) return groups;
    for (const entry of displayTabEntries(tabEntries)) {
      for (const session of entry.kind === "group" ? entry.members : [entry.session]) {
        if (session.persistent || session.state === "Closed") continue;
        const key = session.host_id.startsWith("quick-") ? "quick-" : session.host_id;
        const group = groups.get(key);
        if (group) group.push(session);
        else groups.set(key, [session]);
      }
    }
    return groups;
  }, [desktopLayout, tabEntries]);
  const ordinaryTerminals = (hostId: string, title: string) => {
    const rows = ordinaryByHost.get(hostId);
    return rows && <HostTerminals title={title} rows={rows} current={sid} labels={sessionLabels}
      agents={activeAgents} notices={notices} live={liveSids} resumed={resumedOutput} endpoint={sessionEndpoint}
      onSelect={target => {
        if (byHost) setRightPanel(null);
        void attachSession(target).catch(e => pushToast("err", errMsg(e)));
      }} />;
  };
  const dockActions = desktopLayout && hostbarOpen;
  const [streamMetrics, setStreamMetrics] = useState(false);
  const reading = desktopLayout && current && !splitPanes && activeConsoleMode === "stream" && !streamAltScreen;
  // 分屏因空间不足收为单格时，不再挂载窗格遮罩，恢复入口交回单终端。
  const paneRecovery = !!splitPanes && (!splitDegraded || !!splitPanes.maximized);
  const legacyRecovery = !!current && legacyEnabled(current);
  const panelCoversTerm = desktopLayout && !!rightPanel && tpFull;
  const panelRecovery = panelCoversTerm && !legacyRecovery;
  const inlineRecovery = reading && !legacyRecovery && !panelRecovery;
  const recovery = (
    <DisconnectedOverlay
      desktop={desktopLayout}
      retry={autoReconn}
      onStop={stopRetry}
      legacyTmux={legacyRecovery}
      detail={panelRecovery && rightPanel === "files"
        ? sftpEntries ? t("当前显示断线前的目录快照，重连后请刷新。") : t("重连后可浏览远程文件。")
        : undefined}
      current={current}
      splitActive={paneRecovery && !panelRecovery}
      tmuxPrefs={tmuxPrefs}
      updateTmuxPrefs={updateTmuxPrefs}
      tmuxBusy={tmuxBusy}
      reconnecting={reconnecting}
      isPersistent={!!current?.persistent}
      restoreTmuxScene={restoreTmuxScene}
      reconnectSession={reconnectSession}
    />
  );
  const statusRequired = queueOpen || runningTransfers > 0 || broadcastOpen || broadcastTargets.length > 0 || forwards.length > 0;
  const collapseStatus = reading && !streamMetrics && !statusRequired;
  const workspaceActions = (
    <>
      <button className="ghost icon-btn" title={inTauri ? t("命令面板（{0}）", formatBinding(keymap.palette, isMacPlatform())) : t("命令面板")} aria-label={t("命令面板")} data-testid="palette-open"
        onClick={() => setPaletteOpen(true)}><IconCommand size={14} /></button>
      <button className={"ghost icon-btn" + (focusMode ? " ts-open" : "")} data-testid="focus-toggle"
        title={focusMode ? t("退出专注模式（{0}）", FOCUS_KEY_LABEL)
          : zenStripAuto ? t("专注模式（{0}）：隐藏标题栏/主机栏/工具栏并系统全屏，标签条藏为顶缘浮标", FOCUS_KEY_LABEL)
          : t("专注模式（{0}）：隐藏标题栏/主机栏/工具栏并系统全屏，标签条保持常驻", FOCUS_KEY_LABEL)}
        aria-pressed={focusMode} aria-label={focusMode ? t("退出专注模式") : t("进入专注模式")}
        onClick={() => { setTmuxMenu(false); setTabsMenuOpen(false); applyFocus(!focusMode); }}>
        {focusMode ? <IconMinimize size={14} /> : <IconMaximize size={14} />}
      </button>
      <button className="ghost icon-btn tabbar-admin" title={t("快速连接（不保存主机，临时连接一次）")} aria-label={t("快速连接")} data-testid="quick-connect-open" onClick={() => { setShowQuickConnect(true); setShowAddHost(false); setShowImport(false); }}><IconLink size={14} /></button>
      {dockActions && (
        <button className="ghost icon-btn" data-testid="cycle-appearance"
          data-tool-hint=""
          aria-label={t("外观切换为「{0}」", t(nextAppearance.label))}
          onClick={() => changeAppearance(nextAppearance.id)}><IconPalette size={15} /></button>
      )}
    </>
  );
  const activityRail = (
    <ActivityRail
      settingsDocked={dockActions}
      hostbarOpen={hostbarOpen}
      toggleHostbar={toggleHostbar}
      keymap={keymap}
      monitorOpen={monitorOpen}
      toggleMonitor={toggleMonitor}
      monGeneral={monGeneral}
      monNpu={monNpu}
      showSettings={showSettings}
      onOpenSettings={() => dispatchRef.current({ id: "settings" })}
    />
  );
  const agentTasks:Task[]=[];
  for(const s of sessions){
    const notice=notices.get(s.id);
    const agent=activeAgents.get(s.id)??notice;
    if(!agent)continue;
    const phase=agentPhase(s,activeAgents,liveSids,notices,resumedOutput);
    const attention=s.state==="Connected" && (phase==="waiting"||(!phase&&notice?.kind==="attention"));
    const status=s.state!=="Connected"?stateLabel(s.state).text:phase?agentPhaseText(phase):
      notice?noticeText(notice):agent.phase==="done"?t("本轮已完成"):t("状态未知");
    agentTasks.push({id:s.id,label:[...new Set([s.host_name,sessionLabels.get(s.id),agent.project].filter(Boolean))].join(" · "),
      agent:agent.name,status,attention,pick:()=>void attachSession(s.id)});
  }
  for(const ref of navPersistentRefs){
    if(localForRemote(sessions,ref))continue;
    const key=remoteKey(ref),agent=remoteAgents.get(key);
    if(!agent)continue;
    agentTasks.push({id:key,label:[hosts.find(h=>h.id===ref.host_id)?.name,sessionHistory[key]?.alias||ref.name].filter(Boolean).join(" · "),
      agent:agent.name,status:agent.phase==="waiting"?t("等待输入"):t("已分离"),attention:agent.phase==="waiting",
      disabled:attaching.has(key),detached:true,pick:()=>void reattachPersistentRef(ref)});
  }
  agentTasks.sort((a,b)=>Number(b.attention)-Number(a.attention));
  nextAgent.current=()=>{
    const rows=agentTasks.filter(task=>task.attention&&!task.detached);
    if(!rows.length)return false;
    rows[(rows.findIndex(task=>task.id===sid)+1)%rows.length].pick();
    return true;
  };
  const openDesk=()=>{
    if(!current||current.state!=="Connected")return;
    const term=termsRef.current.get(current.id)?.term;
    const sel=window.getSelection();
    const selected=sel?.anchorNode?.parentElement?.closest(".sc-pre")&&sel.focusNode?.parentElement?.closest(".sc-pre") ? sel.toString() : term?.getSelection()??"";
    if(!deskPins.current.has(previewIdentity))deskPins.current.set(previewIdentity,new Map());
    setDesk({sid:current.id,identity:previewIdentity,tab:selected?"handoff":"results",selection:selected,cwd:currentCwd??"",term});
  };
  const taskRail = (
    <div className="rb-rail" data-testid="rb-rail" aria-label={t("任务面板视图")}>
      {!isMobilePlatform() && current && <button className="rail-btn" data-testid="agent-desk-open"
        disabled={current.state!=="Connected"} title={t("Agent 工作台")} aria-label={t("Agent 工作台")}
        onMouseDown={e=>e.preventDefault()} onClick={openDesk}><IconBlocks size={17}/></button>}
      <button className={"rail-btn" + (rightPanel === "files" ? " ts-open" : "")} data-testid="rb-files"
        data-tool-hint="" aria-label={t("文件面板")} aria-pressed={rightPanel === "files"}
        onClick={() => setRightPanel(rightPanel === "files" ? null : "files")}><IconFolder size={17} /></button>
      {!desktopLayout && remoteOpen && (
        <button className={"rail-btn" + (rightPanel === "forwards" ? " ts-open" : "")} data-testid="rb-forwards"
          title={t("端口转发")} aria-label={t("端口转发面板")} aria-pressed={rightPanel === "forwards"}
          onClick={() => setRightPanel(rightPanel === "forwards" ? null : "forwards")}><IconRoute size={17} /></button>
      )}
      {!desktopLayout && <button className={"rail-btn" + (rightPanel === "blocks" ? " ts-open" : "")} data-testid="rb-blocks"
        title={t("命令块")} aria-label={t("命令块面板")} aria-pressed={rightPanel === "blocks"}
        onClick={() => setRightPanel(rightPanel === "blocks" ? null : "blocks")}><IconBlocks size={17} /></button>}
    </div>
  );
  const keyboardTerm = current && current.state === "Connected" && !current.persistent &&
    !current.persistent_read_only && !isMobilePlatform() && activeConsoleMode === "classic"
    ? termsRef.current.get(current.id)?.term : undefined;
  const sessionToolbar = current && (
    <SessionToolbar
      compact={desktopLayout}
      hookAgent={!isMobilePlatform() ? commandAgents.get(current.id) : undefined}
      onHooks={start => toggleHooks(current.id, start)}
      extendedKeys={!!keyboardTerm?.options.vtExtensions?.kittyKeyboard}
      onExtendedKeys={keyboardTerm ? () => {
        if (sidRef.current !== current.id || termsRef.current.get(current.id)?.term !== keyboardTerm) return;
        const enable = !keyboardTerm.options.vtExtensions?.kittyKeyboard;
        if (!setExtendedKeys(keyboardTerm, enable)) pushToast("err", t("此终端不支持扩展键盘"));
        else if (enable) pushToast("info", t("仅当前终端开启。请启动支持 Kitty 键盘协议的工具。"));
      } : undefined}
      onProjects={!isMobilePlatform() && currentHost ? () => projects.show() : undefined}
      onDraft={draftPad.show} hasDraft={draftPad.hasDraft}
      current={current} cwd={currentCwd} sid={sid} oscTitles={oscTitles}
      searchOpen={searchOpen} splitMenu={splitMenu} splitPanes={visibleSplit} autoStacked={autoStack === splitPanes?.id}
      keyHint={(id) => formatBinding(keymap[id], isMacPlatform())}
      toolsOpen={toolsOpen} toolsRef={toolsRef}
      dispatchRef={dispatchRef} setSplitMenu={setSplitMenu}
      setToolsOpen={setToolsOpen} setRightPanel={setRightPanel}
      exitSplit={exitSplit}
      rotateSplit={() => {
        if (splitPanes) rotateSplitGroup(splitPanes.id, splitPanes.dir === "lr" ? "tb" : "lr");
      }}
      openSessionDetail={openSessionDetail} toggleSessionLog={toggleSessionLog}
      requestCloseSession={requestCloseSession}
      broadcastArmed={broadcastTargets.length} openBroadcast={() => setBroadcastOpen(true)}
      canForward={remoteOpen}
      tmuxMenu={tmuxMenu} setTmuxMenu={setTmuxMenu} tmuxMenuRef={tmuxMenuRef}
      onPickTmux={(name) => pickTmuxSession(current, name)}
      onPromotePaneToMain={(name) => void promotePaneToMain(current, name)}
      onAddTmuxPane={(name) => void openTmuxPane(current, name)}
      onOpenWall={() => { setTmuxMenu(false); setTmuxWallSid(current.id); }}
      tmuxCreateOpen={tmuxCreateOpen} tmuxCreateName={tmuxCreateName}
      tmuxCreateErr={tmuxCreateErr} tmuxCreateBusy={tmuxCreateBusy}
      tmuxCreateTarget={tmuxCreateTarget} onTmuxCreateTarget={setTmuxCreateTarget}
      onTmuxCreateOpen={() => { setTmuxCreateOpen(true); setTmuxCreateTarget("main"); setTmuxCreateErr(null); }}
      onTmuxCreateCancel={() => { setTmuxCreateOpen(false); setTmuxCreateName(""); setTmuxCreateErr(null); }}
      onTmuxCreateName={setTmuxCreateName}
      onTmuxCreateSubmit={() => void submitTmuxCreate(current)}

      paneNames={(current.panes ?? []).map((p) => p.tmux_session)}
      paneCapReached={(current.panes ?? []).length >= PANE_MAX}
      splitActive={!!splitPanes}
      isViewedElsewhere={(name) => tmuxViewedElsewhere(current, name)}
      renderTmuxQuick={!focusMode && legacyEnabled(current)}
      onRefreshTmux={() => refreshTmuxList(current)}
      consoleMode={activeConsoleMode}
      onToggleConsoleMode={isMobilePlatform() ? undefined : toggleConsoleMode}
      onOpenPersistent={() => openPersistentModal(current)}
    />
  );

  return (
    <div className={"app-shell" + (desktopLayout ? " desktop-workspace" : "") + (focusMode ? " focus-mode" : "") + (focusMode && zenStripAuto ? " zen-auto" : "")
      + (nativeFullscreen ? " native-fullscreen" : "")
      + (focusMode && mobileChrome ? " m-chrome-open" : "")
      + (focusMode && focusMetrics ? " focus-metrics" : "")
      + (focusMode && inTauri && isMacPlatform() && !nativeFullscreen ? " focus-windowed" : "")}>
      {restorePrompt && <RestorePrompt entries={remainingScenes} allowAlways={true}
        choose={choice => { setRestorePrompt(null); restorePrompt.resolve(choice); }} />}
      {!isMobilePlatform() && <ToolHint />}
      {/* 标题区 38（§4.2）：整行拖拽区；红绿灯安全区由 .native-chrome 留白；可交互控件不在拖拽链上 */}
      <Titlebar
        buildTime={buildTime}
        appVersion={appVersion}
        updateInfo={updateInfo}
        openExternal={openExternal}
        onOpenAbout={() => { setSettingsCat("about"); setShowSettings(true); }}
      >{desktopLayout && activityRail}</Titlebar>
      <div className="workspace">
        {!desktopLayout && activityRail}
        {hostbarOpen && (
          /* 主机栏（拆分⑤出仓 components/hostbar.tsx，零语义变更）：搜索防抖、
             标签筛选、收藏分组卡片、导入面板挂载点、设置钮与宽度抓手 */
          <Hostbar
            restoreAction={!restoring && remainingScenes.length > 0 && sessions.length > 0 && !isMobilePlatform()
              ? { count: remainingScenes.length, run: () => void restoreScenes(remainingScenes) } : undefined}
            onLayout={desktopLayout ? switchLayout : undefined}
            attentionCount={desktopLayout ? attentionSessions.length + detachedWaiting.length : 0}
            onAttention={() => { setAttentionOnly(true); setTabsMenuOpen(true); }}
            byHost={byHost} onOpenHost={openHost}
            waitingHosts={waitingHosts}
            alerts={notices.size ? new Set([...bellSids, ...notices.keys()]) : bellSids}
            hints={hints}
            actions={dockActions ? workspaceActions : undefined}
            quickSessions={ordinaryTerminals("quick-", t("快速连接"))}
            hostSessions={(h, expanded) => {
              if (h.id === "local") return ordinaryTerminals(h.id, t("本地终端"));
              const rows = (!sid && byHost && h.id === scopeId ? navResumeRows : navPersistentRefs).filter(r => r.host_id === h.id);
              return <>
                {ordinaryTerminals(h.id, t("普通 SSH"))}
                <HostPersistent remoteAgents={remoteAgents} live={liveSids} resumed={resumedOutput} notices={notices}
                  activeAgents={activeAgents} history={sessionHistory} host={h.name} rows={rows} savedKeys={savedPersistentKeys} names={tabNames} current={sid} sessions={sessions}
                  selected={expanded || !byHost || h.id === scopeId} pending={attaching} onOpen={row=>void reattachPersistentRef(row)}
                  onMenu={(row, x, y) => setSessionMenu({row,x,y})} />
              </>;
            }}
            settingsOpen={showSettings}
            hostbarWidth={hostbarWidth} hosts={hosts} activeHostId={scopeId ?? current?.host_id}
            sessions={sessions} hostsLoaded={hostsLoaded} hostsError={hostsError}
            matchingHosts={matchingHosts} favHosts={favHosts} otherHosts={otherHosts}
            localHost={localHost} localShells={localShells}
            onLocalShell={(path) => { const lh = hosts.find((h) => h.id === "local"); if (lh) void createSession(lh, false, undefined, path); }}
            allTags={allTags} activeTag={activeTag}
            connectingIds={connectingIds} lastFailed={lastFailed}
            showImport={showImport} showAddHost={showAddHost} attempts={attempts}
            hostSearchRef={hostSearchRef} hostDebounceRef={hostDebounceRef}
            hostQuery={hostQuery} setHostQuery={setHostQuery}
            gripDrag={gripDrag} gripDown={gripDown} gripMove={gripMove} gripUp={gripUp}
            dispatchRef={dispatchRef}
            setTagFilter={setTagFilter} setShowImport={setShowImport}
            setShowAddHost={setShowAddHost} setEditingHost={setEditingHost}
            setPrefillEntry={setPrefillEntry} setHostMenu={setHostMenu}
            createSession={createSession}
            cancelConnect={cancelConnect}
            refreshLists={refreshLists}
          />
        )}
        <main className="main">
        {monitorOpen && (
          /* 监控大屏（大屏轮 / 开关轮修订）：整幅主区覆盖层（main 已
             position:relative）——终端/标签条不卸载、会话照常收数，关闭即露出
             原视图。按服务器去重一卡一机；采样在 monitor-store 单例、由通用/
             NPU 两枚开关驱动后台持续采集——关大屏链条不停，重开历史直接在，
             全关零开销（未开启空态）；卡片头点击跳该机终端并收起大屏 */
          <MonitorView
            cards={monitorCards}
            swGeneral={monGeneral}
            swNpu={monNpu}
            paused={monitorPaused}
            onToggleGeneral={toggleMonGeneral}
            onToggleNpu={toggleMonNpu}
            onTogglePause={toggleMonitorPause}
            onOpenSession={(target) => { void attachSession(target); toggleMonitor(false); }}
            onClose={() => {
              toggleMonitor(false);
              // 关屏焦点回 rail（审查二轮 UX2-6③）：✕ 点击路径焦点落 body，纯键盘用户断链；
              // Esc 关闭路径走 restoreTermFocus 回终端，不经过这里
              document.querySelector<HTMLElement>('[data-testid="rail-monitor"]')?.focus();
            }}
          />
        )}
        {wallSession && wallSession.kind === "ssh" && wallSession.tmux?.available && (
          /* tmux 会话大屏（监控墙）：整幅主区覆盖层（MonitorView 同款位）。快照
             拍的是打开它的那台主机；「进格子」复用 openTmuxPane（面板链路：
             attach/改名跟随/愿望清单全复用）后收屏让位给工作台 */
          <TmuxWall
            hostName={wallSession.host_name}
            sid={wallSession.id}
            sessions={wallSession.tmux?.sessions ?? []}
            fetchCells={wallFetchCells}
            sendInput={wallSendInput}
            fitPanes={wallFitPanes}
            restorePanes={wallRestorePanes}
            requestPaste={requestWallPaste}
            onPromote={wallPromote}
            onClose={wallClose}
          />
        )}
        {/* 双接管按钮的语义说明不再常显（用户反馈：占一行没用处）——完整语义
            已在两钮的 title 悬停提示里（接管=冻结/待审批作废/跑着的不中断；
            接管并停止=再尝试停止/结果逐条显示），随用随看不占空间 */}
        {/* 重确认（§6.4）不再常驻横幅：进入时弹一次 toast，状态由标签琥珀点与
            工具栏「已重连 · 待核实」胶囊全程显示（KI-137，见 prevReconfirmRef） */}
        {/* 桌面由当前布局就地显示恢复操作；其他布局沿用状态条。仅自动重试允许停止。 */}
        {current && !desktopLayout && (current.state === "Degraded" || current.state === "Reconnecting") && (
          reconnecting === current.id ? (
            <div className="notice-bar err">
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                ⏳ {t("手动重连中——")}{current.host_name}{t("（最多 3 次尝试）")}
              </span>
            </div>
          ) : (
            <div className="notice-bar err">
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                ⛔ {t("网络中断——自动重连中")}{autoReconn?.sid === current.id && autoReconn.attempt > 0 ? t("（第 {0}/{1} 次）", autoReconn.attempt, autoReconn.max) : "…"}
              </span>
              <button className="danger" onClick={() => void stopRetry(current)}>{t("停止重试")}</button>
            </div>
          )
        )}
        {!desktopLayout && current?.state === "Disconnected" && (
          <div className="notice-bar err">
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              ⛔ {t("会话已断开——画面为断开前状态，键入已拦截")}
            </span>
            <button disabled={reconnecting !== null} onClick={() => void reconnectSession(current)}>
              {reconnecting === current.id ? t("重连中…") : t("重连恢复")}
            </button>
          </div>
        )}
        {/* 标签页（T19）：每个会话一签，状态点随连接状态变色；◫ 进/换分屏，✕ 关闭（⌘W） */}
        {/* 溢出结构（五人走查·林姐）：滚动钮与尾部控件钉在行内，不随标签流滚走
            ——此前「＋」在溢出时也一起消失 */}
        {/* 专注模式顶缘迷你浮标（tmux 状态条的最小形态）：藏条时唯一可见物——活动
            标签名 + 标签数，给多标签用户环境提示（首轮实测反馈：纯 6px 抓手在浅色
            主题下不可见，「上面还压着标签」无从得知）。放在 tabbar-row 之前：hover
            浮标经相邻选择器展开标签条，鼠标下移即被条自身 :hover 接管，无缝续期。
            zenPin（钉住回流 static）时不渲染——static 元素不吃 z-index，浮标会反过来
            盖在标签条上，而钉住态整条已在眼前，浮标纯属多余。 */}
        {focusMode && zenStripAuto && sessions.length > 0 && !zenPin && (
          <div className="zen-pill" aria-hidden="true">
            <IconChevronDown size={10} />
            {tabNames[sid ?? ""] ?? current?.host_name ?? "TinySSH"}
            {sessions.length > 1 ? ` · ${sessions.length}` : ""}
          </div>
        )}
        <div className={"tabbar-row" + (byHost && desktopLayout ? " scoped-tabs" : "") + (focusMode && zenStripAuto && zenPin ? " zen-pin" : "")}
          inert={monitorOpen || !!tmuxWallSid} data-tauri-drag-region>
          {scopeId && (
            <span className="host-context" data-testid="host-context"
              title={current ? sessionEndpoint(current) : workspaceHost && endpointText(workspaceHost)}>
              <bdi>{current?.host_name ?? workspaceHost?.name ?? initialLocal?.host_name}</bdi>
              {contextHint && <bdi className="host-context-hint">{contextHint}</bdi>}
            </span>
          )}
          {/* 移动端紧凑标签切换（GitHub #45）：桌面式标签按钮行在手机上白占一整行，
              收成一颗「当前会话 + 数量」下拉；长按/右键出会话菜单（重命名/分屏/关闭），
              重命名输入框就地渲染在这颗钮的位置（原行内输入框随标签条一起隐藏）。 */}
          {isMobilePlatform() && (
            <div className="m-tabswitch" ref={mobileTabsRef} data-testid="m-tabswitch-wrap">
              {renaming ? (
                <input className="tab-rename m-tabswitch-rename" value={renaming.value} autoFocus
                  onFocus={(ev) => ev.currentTarget.select()}
                  aria-label={t("重命名标签")}
                  onChange={(ev) => setRenaming({ sid: renaming.sid, value: ev.target.value })}
                  onClick={(ev) => ev.stopPropagation()}
                  onKeyDown={(ev) => {
                    ev.stopPropagation();
                    if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
                    if (ev.key === "Enter") commitTabRename(renaming.sid, renaming.value);
                    else if (ev.key === "Escape") setRenaming(null);
                  }}
                  onBlur={() => commitTabRename(renaming.sid, renaming.value)}
                />
              ) : (() => {
                const st = stateLabel(current?.state ?? "");
                return (
                  <button type="button" className={"m-tabswitch-btn" + (tabsMenuOpen ? " ts-open" : "")}
                    data-testid="m-tabswitch"
                    aria-haspopup="menu" aria-expanded={tabsMenuOpen}
                    aria-label={t("会话切换：{0}", sid ? (tabNames[sid] ?? current?.host_name ?? "") : t("暂无会话"))}
                    title={t("切换会话（长按打开会话菜单：重命名/分屏/关闭）")}
                    onClick={() => {
                      if (tabLongPress.consumeClick()) return; // 长按已弹会话菜单
                      setTabsMenuOpen(!tabsMenuOpen);
                    }}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      if (sid) setTabMenu({ x: ev.clientX, y: ev.clientY, sid });
                    }}
                    onPointerDown={(ev) => {
                      // 触屏没有右键：长按（480ms，与标签条同一门）出会话菜单。
                      if (ev.button !== 0 || !sid) return;
                      tabLongPress.down(ev, () => setTabMenu({ x: ev.clientX, y: ev.clientY, sid }));
                    }}
                    onPointerUp={(ev) => tabLongPress.up(ev)}
                    onPointerCancel={(ev) => tabLongPress.up(ev)}
                  >
                    <span className={"tab-dot " + (sid ? st.cls : "dim")} aria-hidden="true" />
                    <span className="tab-label">{sid ? (tabNames[sid] ?? current?.host_name ?? "") : t("暂无会话")}</span>
                    {sessions.length > 1 && <span className="tab-count">{sessions.length}</span>}
                    <IconChevronDown size={12} />
                  </button>
                );
              })()}
              {tabsMenuOpen && (
                <div className="tools-menu m-tabs-menu" role="menu" data-testid="m-tabs-menu">
                  {sessionMenuRows()}
                </div>
              )}
            </div>
          )}
          {tabScroll.overflow && (
            <button className="tab-scroll" aria-label={t("向左滚动标签")}
              disabled={!tabScroll.left}
              title={tabScroll.left
                ? t("左侧还有 {0} 个会话被收起——点击展开（{1} 可循环切换）", tabScroll.hiddenL, isMacPlatform() ? "⌘⇧[" : "Ctrl+Shift+[")
                : t("已到标签栏最左端")}
              onClick={() => scrollTabs(-1)}>‹</button>
          )}
          <div className="tabbar" ref={tabbarRef} onScroll={measureTabbar} data-tauri-drag-region
            data-overflow={tabScroll.overflow} data-can-left={tabScroll.left} data-can-right={tabScroll.right}
            role="tablist" aria-label={t("会话标签")}>
            {barEntries.map((e, i) => {
              // 一组一标签：组标签 = 一个工作区；成员不再单独占位
              const entryKey = e.key;
              // 第一条收纳胶囊前放分隔钮（│N）：既是收纳区标记，也是「全部展开」入口。
              // 仍在同一行标签条里，不折行
              const firstCollapsed = e.collapsed && (i === 0 || !barEntries[i - 1].collapsed);
              const group = e.kind === "group" ? e.group : null;
              const sess = e.kind === "session" ? e.session : null;
              const members = e.kind === "group" ? e.members : [e.session];
              const groupActive = !!group && !!sid && members.some((m) => m.id === sid);
              const active = group ? groupActive : sid === sess?.id;
              // 组标签的 data-sid/操作对象 = 当前焦点成员（点它就能回到该格）
              const rep = groupActive ? sid! : entryTarget(e);
              const repSession = members.find((m) => m.id === rep) ?? members[0];
              // 状态点：组取最差成员——按会话状态显式排（见 sessionStateRank），
              // 不按展示色档位：Disconnected 的 dim 会输给 Connected 的 ok。
              const worst = members.reduce<SessionInfo | null>(
                (a, b) => (!a || sessionStateRank(b.state) > sessionStateRank(a.state) ? b : a), null);
              // 已断开会话在组标签上提为 warn 档（dim 会看起来像「空闲」而不是「掉线」）
              const st = worst && (worst.state === "Disconnected" || worst.state === "Closed")
                ? { text: t("已断开"), cls: "warn" }
                : stateLabel(worst?.state ?? "");
              // 组标签逐成员报状态（「A 已连接 · B 已断开」）——只报最差会让用户
              // 不知道该处理哪一格
              const info = activeAgents.get(rep);
              const agent = !group && info?.name;
              const notice = members.map(m => notices.get(m.id)).find(Boolean);
              const project = !group && (info ?? notice)?.project;
              const memberState = group
                ? members.map((m) => `${tabNames[m.id] ?? m.host_name} ${stateLabel(m.state).text}`).join(" · ")
                : agent ? st.text + " · " + t("{0} 运行中", agent) : st.text;
              const phases = members.map(m => agentPhase(m, activeAgents, liveSids, notices, resumedOutput));
              const phase = phases.includes("waiting") ? "waiting" : phases.find(Boolean);
              const memberStatusText = [memberState, phase && agentPhaseText(phase), project, !agent && notice?.name, notice && noticeText(notice)].filter(Boolean).join(" · ");
              // 十四轮：标签自定名（复制标签页后同名标签的区分），无则回退主机名。
              // 收纳态只显示前两个字，完整名称在悬停提示与可访问名称里
              const peer = scopeId && members.find(m => m.host_id !== scopeId);
              const label = group ? (byHost && !group.name && peer
                ? t("与 {0} 分屏", peer.host_name) : splitGroupLabelOf(group)) : byHost || sess?.persistent ? sessionLabels.get(sess!.id)!
                : project && !tabNames[rep] ? sessionLabels.get(rep) + " · " + repSession.host_name
                : tabNames[sess!.id] ?? sess!.host_name;
              const shortLabel = tabShortLabel(label);
              const bellLit = members.some((m) => bellSids.has(m.id));
              // 久未输出（terminal/activity.ts）：全部成员都闲置才算组标签闲置，报最近
              // 活跃的那一格的时长；有成员断线 / 重连中时 idleMin 里没有它，整组不判
              const idleMins = members.every((m) => idleMin[m.id] !== undefined)
                ? Math.min(...members.map((m) => idleMin[m.id]))
                : null;
              return (
                <Fragment key={e.key}>
                {firstCollapsed && (
                  <button type="button" className="tab-collapse-gate" data-testid="tab-collapse-gate"
                    title={t("已收纳 {0} 个标签——点击全部展开", collapsedCount)}
                    aria-label={t("已收纳 {0} 个标签，点击全部展开", collapsedCount)}
                    onClick={expandAllCollapsedTabs}>│{collapsedCount}</button>
                )}
                <div
                  data-key={e.key}
                  data-sid={rep}
                  data-gid={group?.id}
                  data-notice={notice?.kind}
                  data-readonly={members.some(x => x.persistent_read_only) ? "1" : undefined}
                  data-collapsed={e.collapsed ? "true" : undefined}
                  className={"tab" + (active ? " tab-active" : "") + (group ? " tab-pane" : "")
                    + (e.collapsed ? " tab-collapsed" : "")
                    + (bellLit ? " tab-bell" : "")
                    + (idleMins !== null ? " tab-idle" : "")
                    + (tabDragKey === e.key ? " tab-drag-src" : "")
                    + (tabDropHint?.key === e.key ? (tabDropHint.before ? " tab-drop-before" : " tab-drop-after") : "")}
                  onPointerDown={(ev) => {
                    // pointer 自定义拖拽（原因见 tabDragRef 注释）：仅左键且不在子控件
                    // （✕/重命名输入框）上才起拖；不 preventDefault——保住 click、
                    // 双击重命名、中键关闭
                    if (ev.button !== 0) return;
                    if (ev.target instanceof Element && ev.target.closest("button, input")) return;
                    // 长按出菜单与拖拽共用一个 pointerdown：不动 480ms 即弹会话菜单，
                    // 位移超阈值（长按判定内）或抬起即取消，拖拽逻辑不受影响
                    tabLongPress.down(ev, () => setTabMenu({ x: ev.clientX, y: ev.clientY, sid: rep }));
                    dragClickSupUntilRef.current = 0;
                    tabDragRef.current = {
                      key: e.key, sid: rep, startX: ev.clientX, startY: ev.clientY,
                      pointerId: ev.pointerId, srcEl: ev.currentTarget, active: false,
                    };
                    ev.currentTarget.setPointerCapture(ev.pointerId);
                  }}
                  onPointerMove={(e) => {
                    tabLongPress.move(e);
                    const drag = tabDragRef.current;
                    if (!drag || drag.key !== entryKey || drag.pointerId !== e.pointerId) return;
                    if (!(e.buttons & 1)) { cancelTabDrag(); return; }
                    if (!drag.active) {
                      // 起拖要求「位移够大」且「指针已离开标签本体」：标签内部滑动
                      // 哪怕 20px 也只是普通点击，杜绝单击标签冒出分屏落点提示
                      const dx = e.clientX - drag.startX;
                      const dy = e.clientY - drag.startY;
                      if (Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
                      const r = drag.srcEl.getBoundingClientRect();
                      const pad = 4;
                      if (e.clientX >= r.left - pad && e.clientX <= r.right + pad
                        && e.clientY >= r.top - pad && e.clientY <= r.bottom + pad) return;
                      drag.active = true;
                      setTabDragKey(entryKey);
                      document.body.classList.add("tab-dragging");
                    }
                    // 悬停提示：标签条=插入位；终端区=组合分屏落格（已分屏按命中格）；
                    // 其余区域清空。同值复用旧引用，拖拽悬停不整树重渲染
                    const bar = tabbarRef.current?.getBoundingClientRect();
                    const tr = termRef.current?.getBoundingClientRect();
                    const inStrip = !!bar && e.clientX >= bar.left && e.clientX <= bar.right && e.clientY >= bar.top && e.clientY <= bar.bottom;
                    const inTerm = !!tr && e.clientX >= tr.left && e.clientX <= tr.right && e.clientY >= tr.top && e.clientY <= tr.bottom;
                    if (inStrip) {
                      const hit = tabAtPoint(e.clientX, e.clientY);
                      // 插入位提示与落点裁决一致：跨收纳区不提示（v1 只在区内重排）
                      const srcEnt = tabStateRef.current.entries.find((x) => x.key === drag.key);
                      const hitEnt = hit ? tabStateRef.current.entries.find((x) => x.key === hit.key) : null;
                      const sameZone = !!srcEnt && !!hitEnt && srcEnt.collapsed === hitEnt.collapsed;
                      setTermDropHint((cur) => (cur ? null : cur));
                      // 组标签也可在条内重排——插入位提示与落点裁决一致
                      setTabDropHint((cur) => {
                        const next = hit && hit.key !== drag.key && sameZone ? hit : null;
                        return next && cur?.key === next.key && cur?.before === next.before ? cur : next;
                      });
                    } else {
                      setTabDropHint((cur) => (cur ? null : cur));
                      // 组标签是工作区整体：不进终端区落格，无提示
                      if (!drag.key.startsWith("g:") && inTerm && sessionsRef.current.length >= 2 && tr) {
                        const sp = groupOf(sidRef.current);
                        let zone: "l" | "r" | "t" | "b";
                        if (sp) {
                          const hitSlot = paneAtPoint(e.clientX, e.clientY);
                          // 拖到自己所在格：没有可执行落点，不渲染提示
                          if (slotOf(sp, drag.sid) === hitSlot) {
                            setTermDropHint((cur) => (cur ? null : cur));
                            return;
                          }
                          zone = hitSlot === "main"
                            ? (sp.dir === "tb" || autoStackRef.current === sp.id ? "t" : "l")
                            : (sp.dir === "tb" || autoStackRef.current === sp.id ? "b" : "r");
                        } else {
                          // 拖的是活动会话本身且它没有组：没有可组合的对象
                          // （placeInSplit 会 no-op），不渲染落点提示——提示必须与
                          // 落点裁决一致
                          if (drag.sid === sidRef.current) {
                            setTermDropHint((cur) => (cur ? null : cur));
                            return;
                          }
                          const dx = (e.clientX - (tr.left + tr.width / 2)) / tr.width;
                          const dy = (e.clientY - (tr.top + tr.height / 2)) / tr.height;
                          zone = Math.abs(dx) > Math.abs(dy) ? (dx < 0 ? "l" : "r") : (dy < 0 ? "t" : "b");
                        }
                        setTermDropHint((cur) => (cur === zone ? cur : zone));
                      } else {
                        setTermDropHint((cur) => (cur ? null : cur));
                      }
                    }
                  }}
                  onPointerUp={(ev) => {
                    tabLongPress.up(ev);
                    const drag = tabDragRef.current;
                    if (!drag || drag.key !== entryKey || drag.pointerId !== ev.pointerId) return;
                    const wasActive = drag.active;
                    const snap = { key: drag.key, sid: drag.sid };
                    cancelTabDrag();
                    if (!wasActive) return; // 未起拖=纯点击，click 事件照常激活
                    dragClickSupUntilRef.current = performance.now() + 300;
                    finishTabDrag(snap, ev.clientX, ev.clientY);
                  }}
                  onPointerCancel={(ev) => {
                    tabLongPress.up(ev);
                    const d = tabDragRef.current;
                    if (d?.key === entryKey && d.pointerId === ev.pointerId) cancelTabDrag();
                  }}
                  onLostPointerCapture={(ev) => {
                    const d = tabDragRef.current;
                    if (d?.key === entryKey && d.pointerId === ev.pointerId) cancelTabDrag();
                  }}
                  // 闲置时长进提示与可访问名称：「正在输出」不进——它边沿频繁，为一句提示词整树重渲染不值。
                  // 收纳态提示里给完整名称（胶囊上只有两个字）并说明点击行为
                  title={`${label} · ${memberStatusText}${desktopLayout && oscTitles[rep] ? ` · ${oscTitles[rep]}` : ""}${desktopLayout && active && currentCwd && !group ? ` · ${currentCwd}` : ""}${group ? ` · ${t("{0} 个窗格", members.length)}` : ""}${idleMins !== null ? ` · ${idleText(idleMins)}` : ""}${i < 9 ? ` · ${isMacPlatform() ? "⌘" : "Ctrl+"}${i + 1}` : ""}${e.collapsed ? ` · ${t("已收纳（点击仍可打开）")}` : ""}`}
                  aria-label={`${t("{0}，{1}", label, memberStatusText)}${group ? t("，{0} 个窗格", members.length) : ""}${idleMins !== null ? t("，{0}", idleText(idleMins)) : ""}${i < 9 ? t("，{0}{1}", isMacPlatform() ? "⌘" : "Ctrl+", i + 1) : ""}${e.collapsed ? t("，已收纳（点击仍可打开）") : ""}`}
                  tabIndex={0}
                  role="tab"
                  aria-selected={active}
                  onKeyDown={(ev) => {
                    // R20-H1 同款守卫（R27 tab-x 键盘化后必须）：子按钮上的
                    // Enter/Space 冒泡到标签处理器会 preventDefault 吞掉按钮默认点击、
                    // 误触 attachSession——只有标签本体直接按键才激活
                    if (ev.target !== ev.currentTarget) return;
                    if (!ev.altKey && !ev.metaKey && !ev.ctrlKey && !ev.shiftKey &&
                        ["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) {
                      // 手动激活：浏览标签时不切换远端输入目标。
                      const tabs = Array.from(tabbarRef.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
                      const index = tabs.indexOf(ev.currentTarget);
                      if (index < 0) return;
                      ev.preventDefault();
                      ev.stopPropagation();
                      const next = ev.key === "Home" ? 0 : ev.key === "End" ? tabs.length - 1
                        : (index + (ev.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                      tabs[next].focus({ preventScroll: true });
                      tabs[next].scrollIntoView({ block: "nearest", inline: "nearest" });
                      return;
                    }
                    if (ev.key === "Enter" || ev.key === " ") {
                      ev.preventDefault();
                      if (group && active) return; // 已激活组标签：保留当前焦点格
                      void attachSession(rep).catch((er) => pushToast("err", errMsg(er)));
                    }
                  }}
                  onClick={() => {
                    if (tabLongPress.consumeClick()) return; // 长按已弹菜单，抬起不算点选
                    if (performance.now() < dragClickSupUntilRef.current) { dragClickSupUntilRef.current = 0; return; }
                    if (group && active) return; // 已激活组标签：保留当前焦点格
                    void attachSession(rep).catch((er) => pushToast("err", errMsg(er)));
                  }}
                  onMouseDown={(ev) => {
                    // 十四轮：中键关闭（浏览器/Windows Terminal 惯例），走与 ✕/右键
                    // 同一确认契约；组标签同 ✕ 语义——只关焦点成员并解散组，
                    // 另一会话保留为独立标签。preventDefault 压掉中键自动滚动
                    if (ev.button === 1) { ev.preventDefault(); ev.stopPropagation(); requestCloseSession(repSession); }
                  }}
                  onDoubleClick={(ev) => {
                    // 十四轮：双击重命名——只认标签本体/状态点/文字/角标，子按钮双击不误触。
                    // 组标签双击=改组名（与胶囊同一状态机，输入框渲染在标签条）。
                    const hit = ev.target as HTMLElement;
                    if (!(hit === ev.currentTarget || hit.classList.contains("tab-label") || hit.classList.contains("tab-dot") || hit.classList.contains("tab-count"))) return;
                    ev.stopPropagation();
                    // 收纳态的短胶囊先展开再改名——输入框需要完整长度，改名后也自然回到关注区
                    if (e.collapsed) applyTabCollapsed(e.tabId, false);
                    if (group) beginGroupRename(group.id, splitGroupLabelOf(group), "tab");
                    else setRenaming({ sid: rep, value: tabNames[rep] ?? repSession.host_name });
                  }}
                  onContextMenu={(ev) => {
                    // 十一轮 §6.3 修订：右键标签弹会话操作菜单（按状态显隐）；右键不切换焦点标签
                    ev.preventDefault();
                    ev.stopPropagation();
                    setTabMenu({ x: ev.clientX, y: ev.clientY, sid: rep });
                  }}
                >
                  {desktopLayout && !group && !e.collapsed && (agent ? <SessionSymbol name={agent} /> : !byHost &&
                    <HostSymbol id={repSession.host_id} local={repSession.kind === "local"} />
                  )}
                  {/* 状态点内套一层光环载体（terminal/activity.ts）：平时不可见，输出到达时
                      由节拍定时器用 WAAPI 在它身上放一圈；不接收指针，点它等于点状态点 */}
                  {desktopLayout && phase && !e.collapsed && st.cls === "ok"
                    ? <AgentActivity phase={phase} />
                    : <span className={"tab-dot " + st.cls} aria-hidden="true"><span className="tab-ping" /></span>}
                  {group && groupRenaming !== null && groupRenamingGid === group.id && groupRenameSource === "tab" ? (
                    // 组标签行内改名（与分割条胶囊同一状态机；source=tab 时胶囊不渲染输入框）
                    <input
                      className="tab-rename"
                      value={groupRenaming}
                      autoFocus
                      onFocus={(ev) => ev.currentTarget.select()}
                      aria-label={t("重命名分屏组")}
                      onChange={(ev) => setGroupRenaming(ev.target.value)}
                      onClick={(ev) => ev.stopPropagation()}
                      onMouseDown={(ev) => ev.stopPropagation()}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                      onKeyDown={(ev) => {
                        ev.stopPropagation();
                        if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
                        if (ev.key === "Enter") {
                          const tab = (ev.currentTarget as HTMLElement).closest<HTMLElement>(".tab");
                          queueMicrotask(() => tab?.focus());
                          commitGroupRename(groupRenaming);
                        } else if (ev.key === "Escape") cancelGroupRename();
                      }}
                      onBlur={() => commitGroupRename(groupRenaming)}
                    />
                  ) : !group && renaming?.sid === rep ? (
                    <input
                      className="tab-rename"
                      value={renaming?.value ?? ""}
                      autoFocus
                      onFocus={(ev) => ev.currentTarget.select()} // 预填全选（审查二轮 UX2-5）：此前直接键入变追加
                      aria-label={t("重命名标签")}
                      onChange={(ev) => setRenaming({ sid: rep, value: ev.target.value })}
                      onClick={(ev) => ev.stopPropagation()}
                      onMouseDown={(ev) => ev.stopPropagation()}
                      onDoubleClick={(ev) => ev.stopPropagation()}
                      onKeyDown={(ev) => {
                        // 编辑框内按键不冒泡（Enter/Space 会被标签 onKeyDown 抢成激活）
                        ev.stopPropagation();
                        // IME 组合期 Enter 是确认候选词，不提交重命名（§7.3 口径）
                        if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
                        if (ev.key === "Enter") {
                          // 提交后焦点回标签本体（找茬五轮 D-4）：改名框卸载即焦点
                          // 落 body——原地 Tab 重丢地址。微任务回焦在 React 卸载
                          // 输入框之前跑，会触发一次 blur 重提交（同值幂等无害）；
                          // Escape 分支不回焦——回焦引发的 blur 会把本应丢弃的编辑
                          // 提交掉（取消语义优先）
                          const tab = (ev.currentTarget as HTMLElement).closest<HTMLElement>(".tab");
                          queueMicrotask(() => tab?.focus());
                          commitTabRename(rep, renaming?.value ?? "");
                        } else if (ev.key === "Escape") setRenaming(null);
                      }}
                      onBlur={() => commitTabRename(rep, renaming?.value ?? "")}
                    />
                  ) : (
                    <span className="tab-label">{e.collapsed ? shortLabel : label}</span>
                  )}
                  {members.some(x => x.persistent_read_only) && (
                    <span className="tab-observe" data-testid="tab-observe">
                      <IconEye size={11} />
                      <span>{t("观察")}</span>
                    </span>
                  )}
                  {group && <span className="tab-count" aria-hidden="true">{members.length}</span>}
                  {/* R27（§7.4）：关闭改真按钮——键盘 Tab 可达、focus-visible 可见、
                      可访问名称不依赖 hover；命中区 ≥28 由 CSS ::after 透明扩展。
                      一组一标签：组标签的 ✕ 关闭当前焦点成员并解散组（另一会话以独立
                      标签继续）——title/aria 把「显示的是 A+B、关的只是焦点格」说全，
                      与可见文字不一致的旧「关闭会话」会让人以为整组都没了。
                      会话生命周期与确认契约沿用 requestCloseSession */}
                  <button
                    type="button"
                    className="tab-x"
                    title={group
                      ? t("关闭当前窗格会话「{0}」并退出分屏（另一会话保留为独立标签）", tabNames[rep] ?? repSession.host_name)
                      : t("关闭会话（{0}，活动会话先确认影响）", formatBinding(keymap["tab-close"], isMacPlatform()))}
                    aria-label={group
                      ? t("关闭当前窗格会话「{0}」并退出分屏（另一会话保留为独立标签）", tabNames[rep] ?? repSession.host_name)
                      : t("关闭会话 {0}", repSession.host_name)}
                    onClick={(ev) => { ev.stopPropagation(); requestCloseSession(repSession); }}
                  ><IconX size={11} /></button>
                </div>
                </Fragment>
              );
            })}
          </div>
          {tabScroll.overflow && (
            <button className="tab-scroll" aria-label={t("向右滚动标签")}
              disabled={!tabScroll.right}
              title={tabScroll.right
                ? t("右侧还有 {0} 个会话被收起——点击展开（{1} 可循环切换）", tabScroll.hiddenR, isMacPlatform() ? "⌘⇧]" : "Ctrl+Shift+]")
                : t("已到标签栏最右端")}
              onClick={() => scrollTabs(1)}>›</button>
          )}
          {splitPanes && <button className="ghost" onClick={() => exitSplit()}
            title={splitGroupLabel ? t("退出分屏：解散「{0}」（两个会话都保留）", splitGroupLabel) : undefined}>{t("退出分屏")}</button>}
          {/* 十九轮：命令面板入口（⌘K / Ctrl+K 的可发现锚点）。快捷键是 native 域
              能力（demo 域 actions.ts 有 native 门），浏览器里不广告不存在的键 */}
          {/* 专注模式小工具栏（用户反馈：连接现有配置主机与文件是最常用的两件事）。
              会话工具栏整条隐藏后，这两个入口在标签条补位；仍不进 .tabbar-admin，
              保持专注态的克制。连接菜单用 .tools-menu，随 zenPin 钉住标签条。 */}
          {focusMode && (
            <>
              <button className={"ghost icon-btn" + (rightPanel === "files" ? " ts-open" : "")}
                data-testid="focus-files"
                disabled={!sid}
                title={!sid ? t("先连接会话再打开文件面板") : rightPanel === "files" ? t("关闭文件面板") : t("打开文件面板")}
                aria-label={t("文件面板")} aria-pressed={rightPanel === "files"}
                onClick={() => setRightPanel(rightPanel === "files" ? null : "files")}><IconFolder size={14} /></button>
              <div className="st-tools" ref={focusHostMenuRef}>
                <button className="ghost icon-btn" data-testid="focus-connect"
                  aria-haspopup="menu" aria-expanded={focusHostMenu}
                  title={t("从已保存主机新建连接")}
                  aria-label={t("从已保存主机新建连接")}
                  onClick={() => setFocusHostMenu(!focusHostMenu)}>
                  <IconServer size={14} />
                </button>
                {focusHostMenu && (
                  <div className="tools-menu tm-right" role="menu" data-testid="focus-connect-menu">
                    {hosts.length === 0 && (
                      <div className="dim" style={{ padding: "6px 10px" }}>{t("暂无已保存主机——退出专注模式后在主机栏添加")}</div>
                    )}
                    {[...hosts].sort(byName).map((h) => {
                      const mine = sessions.filter((s) => s.host_id === h.id);
                      return (
                        <button role="menuitem" key={h.id} data-testid={"focus-host-" + h.id}
                          className="focus-host-item"
                          title={h.id === "local" ? t("本地终端") : `${h.username}@${h.address}:${h.port}`}
                          disabled={connectingIds.has(h.id)}
                          onClick={() => {
                            setFocusHostMenu(false);
                            void createSession(h).catch((e) => pushToast("err", errMsg(e)));
                          }}>
                          <span className="tab-label">{h.name}</span>
                          <span className="mono focus-host-addr">{h.id === "local" ? t("本地") : `${h.username}@${h.address}`}</span>
                          {mine.length > 0 && <span className="auth-tag" title={t("已有 {0} 个会话", mine.length)}>● {mine.length}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
          {/* 专注模式（F11）：常态是 ⤢ 图标；专注下滑出条里另有文字钮，双入口同 applyFocus。
              传输入口在此补位——专注下标题栏与状态条都藏了。 */}
          {/* 终端优先：专注态不渲染接管/停止/协作按钮，待审批时也不加警示图标。
              新审批仍有原生 toast 的「去审批」动作；退出专注后的协作入口不变，
              命令面板保留 takeover/takeoverStop，后端控制与审批语义不变。 */}
          {focusMode && runningTransfers > 0 && (
            <button className={"ghost" + (queueOpen ? " ts-open" : "") + (awaitingTransfers > 0 ? " attn" : "")}
              title={t("传输队列（底部抽屉）")}
              onClick={() => setQueueOpen(!queueOpen)}>{t("传输")} {runningTransfers}</button>
          )}
          {/* 专注模式保留 tmux 快接（用户反馈：管理入口不能因隐藏工具栏而消失）；
              退出专注已有右侧图标钮 + F11，不再重复放文字钮。 */}
          {focusMode && current && legacyEnabled(current) && (
            <TmuxQuick
              current={current} sid={sid}
              tmuxMenu={tmuxMenu} setTmuxMenu={setTmuxMenu} tmuxMenuRef={tmuxMenuRef}
              onRefreshTmux={() => refreshTmuxList(current)}
              onPickTmux={(name) => pickTmuxSession(current, name)}
              onPromotePaneToMain={(name) => void promotePaneToMain(current, name)}
              onAddTmuxPane={(name) => void openTmuxPane(current, name)}
              onOpenWall={() => { setTmuxMenu(false); setTmuxWallSid(current.id); }}
              tmuxCreateOpen={tmuxCreateOpen} tmuxCreateName={tmuxCreateName}
              tmuxCreateErr={tmuxCreateErr} tmuxCreateBusy={tmuxCreateBusy}
              tmuxCreateTarget={tmuxCreateTarget} onTmuxCreateTarget={setTmuxCreateTarget}
              onTmuxCreateOpen={() => { setTmuxCreateOpen(true); setTmuxCreateTarget("main"); setTmuxCreateErr(null); }}
              onTmuxCreateCancel={() => { setTmuxCreateOpen(false); setTmuxCreateName(""); setTmuxCreateErr(null); }}
              onTmuxCreateName={setTmuxCreateName}
              onTmuxCreateSubmit={() => void submitTmuxCreate(current)}
              paneNames={(current.panes ?? []).map((p) => p.tmux_session)}
              paneCapReached={(current.panes ?? []).length >= PANE_MAX}
              splitActive={!!splitPanes}
              isViewedElsewhere={(name) => tmuxViewedElsewhere(current, name)}
              compact
            />
          )}
          <div className="st-tools tabbar-admin" ref={tabsMenuRef}>
            <button className="ghost tab-all" title={byHost ? t("全部会话") : t("所有标签")} aria-haspopup={desktopLayout ? "dialog" : "menu"} aria-expanded={tabsMenuOpen}
              aria-label={byHost ? t("全部会话") : t("所有标签")} onClick={() => setTabsMenuOpen(!tabsMenuOpen)}><span>{t("标签列表")}</span><IconChevronDown size={12} /></button>
            {tabsMenuOpen && (desktopLayout ? (
              <SessionPicker detached={attentionOnly ? detachedWaiting : undefined} sessions={attentionOnly ? attentionSessions : sessions}
                attentionOnly={attentionOnly} showAll={() => setAttentionOnly(false)}
                rows={(rows, filtered) => sessionMenuRows(rows, attentionOnly || filtered)}
                identity={s => {
                  const notice = notices.get(s.id);
                  const info = activeAgents.get(s.id) ?? notice;
                  return [sessionLabels.get(s.id), s.host_name, sessionEndpoint(s), info?.name, info?.project, notice && noticeText(notice)].join(" ");
                }}
                onDismiss={() => {
                  setTabsMenuOpen(false);
                  tabsMenuRef.current?.querySelector<HTMLButtonElement>(".tab-all")?.focus({ preventScroll: true });
                }} />
            ) : (
              <div className="tools-menu tm-right" role="menu">
                {sessionMenuRows()}
              </div>
            ))}
          </div>
          {/* 键位随键位表渲染（审查轮二同类修复漏网：此前写死 Ctrl+T，mac 上也显示 Ctrl）；
              tab-new 是 native 门动作，浏览器 demo 不广告不存在的键（同命令面板钮） */}
          {workspaceHost ? (
            <button className="ghost icon-btn tabbar-admin" data-testid="host-new-session"
              title={t("在 {0} 新建会话", workspaceHost.name)} aria-label={t("在 {0} 新建会话", workspaceHost.name)}
              disabled={connectingIds.has(workspaceHost.id)} onClick={() => void createSession(workspaceHost)}><IconPlus size={14} /></button>
          ) : (
            <button className="ghost icon-btn tabbar-admin" title={inTauri ? t("新建连接（{0}）", formatBinding(keymap["tab-new"], isMacPlatform())) : t("新建连接")} aria-label={t("新建连接")} onClick={() => { setShowAddHost(!showAddHost); setShowImport(false); setShowQuickConnect(false); setPrefillEntry(null); }}><IconPlus size={14} /></button>
          )}
          {/* 十七轮：快速连接——不存主机一次性建连 */}
          {!dockActions && workspaceActions}
          {desktopLayout && sessionToolbar}
          {desktopLayout && taskRail}
        </div>
        {retention.offer && current?.id === retention.offer.sid && current.state === "Connected" &&
          !persistentModal && !preferredHosts.has(current.host_id) &&
          <SessionOfferBar key={current.id} offer={retention.offer}
            restore={startupConfigured ? startupMode === "restore" : null}
            remoteCount={remotePersistent.liveByHost.get(retention.offer.hostId)?.length ?? 0}
            onViewRemote={() => { retention.dismiss(current.host_id); openPersistentModal(current); }}
            enable={auto => void confirmPersistentSession(current.host_name, undefined, retention.offer, auto && !startupConfigured)}
            dismiss={never => retention.dismiss(current.host_id, never)} />}
        {connError && (
          <div className="conn-error">
            <div>
              <b>✕ {connError.title}</b>
              <div className="dim">{connError.detail}</div>
            </div>
            <button className="ghost" onClick={() => setConnError(null)}>{t("关闭")}</button>
          </div>
        )}
        {/* R23/P1 危险确认对话框群（拆分③出仓 components/confirm-dialogs.tsx） */}
        {clipImage.view}
        {desk && current && deskValid() && <AgentDesk source={desk} host={current.host_name} local={current.kind==="local"}
          valid={deskValid} close={()=>setDesk(undefined)} tasks={agentTasks} pins={deskPins.current.get(desk.identity)!}
          git={projects.gitRoute && desk.cwd ? {route:projects.gitRoute,path:desk.cwd}:undefined}
          download={(paths, active) => {
            const names = paths.map(path => pathBasename(path).normalize().toLowerCase());
            if (new Set(names).size !== paths.length) throw Error(t("所选文件重名，请分开下载"));
            return downloadBatch(desk.sid, paths, active);
          }}
          open={(raw,url,base)=>{if(deskValid()){setDesk(undefined);openLinkRef.current(desk.sid,raw,url,base??desk.cwd)}}}
          targets={sessions.filter(s=>s.id!==desk.sid&&s.state==="Connected"&&!s.persistent_read_only&&!s.panes?.length&&!groupOf(s.id)).map(s=>({
            id:s.id,identity:sessionIdentity(s),label:[s.host_name,sessionLabels.get(s.id),activeAgents.get(s.id)?.name,sessionEndpoint(s)].filter(Boolean).join(" · "),
            different:s.host_id!==current.host_id || !endpoints.get(s.id) || JSON.stringify(endpoints.get(s.id))!==JSON.stringify(endpoints.get(current.id))}))}
          transfer={async (id,identity,value)=>{
            if(!deskValid()||broadcastRef.current.length){pushToast("info",t("目标终端已变化，未加入草稿"));return}
            setDesk(undefined);
            await attachSession(id);
            setHandoff({sid:id,identity,value});
          }}/>}
        {preview && previewValid() && <AgentPreview
          target={preview} valid={previewValid} toast={pushToast}
          canUpload={()=>previewValid()&&!preview.local&&!broadcastRef.current.length&&
            !sessionsRef.current.find(s=>s.id===preview.sid)?.persistent_read_only} open={openExternal}
          close={() => setPreview(null)}
          follow={path => openLinkRef.current(preview.sid,path,false)}
          folder={path => {
            if (!previewValid()) return;
            setPreview(null); setRightPanel("files"); void navigateTo(path);
          }}
          append={!splitPanes && !current?.panes?.length ? value => {
            if (!previewValid()) return;
            const append = draftPad.appendPath ?? composerAppend.current;
            if (!append) return;
            setPreview(null);
            append(value);
          } : undefined}
          started={port => {
            void refreshForwards();
            pushToast("ok", t("本地转发已启动：{0}", "127.0.0.1:"+port));
          }}
          cleanupError={() => pushToast("err", t("请在端口转发面板检查未关闭的转发"))}
        />}
        {draftPad.view}
        {projects.view}
        {sessionMenu && (() => {
          const {row} = sessionMenu;
          const local = localForRemote(sessions,row);
          const {name} = sessionSummary(row, hosts.find(h=>h.id===row.host_id)?.name ?? "",sessionHistory,
            local ? sessionLabels.get(local.id) : undefined);
          return <SessionMenu target={sessionMenu} local={local} name={name} close={()=>setSessionMenu(null)}
            open={()=>void reattachPersistentRef(row)}
            forget={savedPersistentKeys.has(remoteKey(row)) ? ()=>dismissPersistentRef(row) : undefined}
            rename={value => local ? commitTabRename(local.id,value) : renameRemoteSession(row,value)}
            detach={()=>local && requestCloseSession(local,"detach")}
            end={async ()=>{
              if (local) return requestCloseSession(local,"end");
              const id = await reattachPersistentRef(row);
              if (!id) return;
              const attached = localForRemote(await invoke("list_sessions").catch(()=>[]),row);
              if (attached?.id === id && sidRef.current === id && !attached.persistent_read_only) {
                requestCloseSession(attached,"end");
              } else pushToast("info",t("请先接回可写会话"));
            }} />;
        })()}
        <ConfirmDialogs
          confirm={confirm} setConfirm={setConfirm}
          closeConfirmRef={closeConfirmRef} confirmImpact={confirmImpact} confirmAction={confirmAction}
          confirmBusy={confirmBusy} quitBusy={quitBusy}
          transferCount={runningTransfers}
          autoRestore={startupMode === "restore" && !isMobilePlatform()}
          quitSummary={quitSummary} sessionLabels={sessionLabels} setQuitSummary={setQuitSummary}
          quitConfirmRef={quitConfirmRef} confirmQuit={confirmQuit} cancelQuit={cancelQuit}
          delHostRef={delHostRef} delIdentRef={delIdentRef}
        />
        {/* P3/KI-103 配套：恢复现场进行中的全屏阻断层——恢复是串行建连+重放，中途
            点击（关标签/切会话/再点恢复）既没意义也可能搅乱格子重开，罩住吃掉点击；
            ⌘ 组合键由模态门收编（modal/dialogModal 含 !!restoring）。z 95：高于
            confirm-mask(90) 与全部菜单，toast 更高不受影响（恢复完才弹）；故意低于
            hk-mask(100/110)——恢复途中建连弹 TOFU 指纹/双因素门仍可交互，不会死锁。 */}
        <RestoreMask restoring={restoring} cancelRestore={cancelRestore} />
        {!desktopLayout && sessionToolbar}
        <HostKeyDialog hk={hostKeyQueue[0]} hkDlgRef={hkDlgRef} decideHostKey={decideHostKey} restoring={!!restoring} cancelRestore={cancelRestore} />
        <AuthPromptDialog ap={authPromptQueue[0]} authDlgRef={authDlgRef} authAnswer={authAnswer} setAuthAnswer={setAuthAnswer} answerAuthPrompt={answerAuthPrompt} restoring={!!restoring} cancelRestore={cancelRestore} />
        {/* 新建/编辑主机对话框（用户反馈二轮）：主机栏 220px 太挤——居中 560px 大窗，
            字段一行三列呼吸展开；浮层链 Esc 可关，表单逻辑零改动仅拨壳 */}
        {showAddHost && (
          <div className="hk-mask" role="dialog" aria-modal="true" aria-label={editingHost ? t("编辑主机") : t("新建连接")} data-testid="add-host-dialog">
            <div className="hk-dialog add-host-dlg" ref={addHostDlgRef}>
              <div className="dlg-head">
                {desktopLayout && <IconServer size={18} />}
                <b>{editingHost ? t("编辑主机") : t("新建连接")}</b>
                <button className="ghost icon-btn" aria-label={t("关闭")}
                  onClick={closeAddHost}><IconX size={14} /></button>
              </div>
              <AddHostForm
                editHost={editingHost}
                prefill={prefillEntry}
                hosts={hosts}
                onSavingChange={onAddHostSavingChange}
                onCancel={closeAddHost}
                onSaved={async (hid, wasEdit, connect = true) => {
                  // 七轮（交付前审查）：成功保存是「正常关闭」而非「丢弃草稿」——必须
                  // 一并复位守卫与脏旗标，否则下次打开表单会继承 true，第一次 Esc
                  // 直接静默关窗丢凭据（正是六轮 D6-4 要防的损失）
                  addHostGuardRef.current = false;
                  addHostCredDirty.value = false;
                  setShowAddHost(false);
                  setEditingHost(null);
                  setPrefillEntry(null);
                  await refreshLists();
                  if (wasEdit || !connect) return; // 编辑只改配置；仅保存不自动建连
                  const h = hosts.find((x) => x.id === hid);
                  // list_hosts 刚刷新过，直接用返回值兜底
                  const target = h ?? (await invoke("list_hosts")).find((x) => x.id === hid);
                  if (target) createSession(target);
                }}
              />
            </div>
          </div>
        )}
        {showQuickConnect && (
          <div className="hk-mask" role="dialog" aria-modal="true" aria-label={t("快速连接")} data-testid="quick-connect-dialog">
            <div className="hk-dialog add-host-dlg" ref={quickDlgRef}>
              <div className="dlg-head">
                {desktopLayout && <IconLink size={18} />}
                <b>{t("快速连接")}</b>
                <button className="ghost icon-btn" aria-label={t("关闭")} onClick={closeQuickConnect}><IconX size={14} /></button>
              </div>
              <QuickConnectForm
                destination={quickDestination.current}
                remoteError={connError ? `${connError.title}——${connError.detail}` : null}
                onBusyChange={noteQuickConnecting}
                onConnect={async (display, draft) => {
                  const ok = await createSession(display, false, draft);
                  if (ok) setShowQuickConnect(false);
                  return ok;
                }}
                onCancel={closeQuickConnect}
              />
            </div>
          </div>
        )}
        <div className="content">
        <div className="term-col">
        {current && current.state === "Connected" && current.persistent_read_only && (
          <ObserveBanner
            busy={observeTaking}
            pulse={observePulse}
            onTakeControl={() => void takePersistentControl(current.id)}
            onDetach={() => requestCloseSession(current, "detach")}
          />
        )}
        <div className="term-wrap"
          onPointerDownCapture={attachHint ? () => setAttachHint(false) : undefined}
          onKeyDownCapture={attachHint ? () => setAttachHint(false) : undefined}>
          {!sid && workspaceHost ? (
            <HostStart projects={projects.list} onProjects={projects.show} host={workspaceHost} rows={navResumeRows.filter(r => r.host_id === workspaceHost.id)}
              history={sessionHistory} attaching={attaching} connecting={connectingIds.has(workspaceHost.id)}
              preferred={preferredHosts.has(workspaceHost.id)}
              probing={remotePersistent.probingHostIds.has(workspaceHost.id)}
              liveKeys={new Set((remotePersistent.liveByHost.get(workspaceHost.id) ?? []).map(remoteKey))}
              onCheckRemote={workspaceHost.id !== "local" ? () => void checkRemotePersistentForHost(workspaceHost) : undefined}
              resume={r=>void reattachPersistentRef(r)}
              connect={()=>void createSession(workspaceHost)} />
          ) : !sid && (
            /* 欢迎页（拆分⑤出仓 components/welcome.tsx，零语义变更） */
            <Welcome
              desktopLayout={desktopLayout}
              onSelectSession={(id) => void attachSession(id)}
              sid={sid} sessions={sessions} hosts={hosts}
              lastSessionHosts={lastSessionHosts} recents={recents} recentsHidden={recentsHidden}
              // 空工作区由欢迎页过滤已删除主机并披露跳过数，有活动会话时还要去重。
              restoreEntries={sessions.length ? remainingScenes : restoreEntries} onRestoreScene={(e) => void restoreScenes(e)}
              onReconnectLast={() => void restoreLastWorkspace()}
              hasWorkspacePanes={lastWorkspaceCombos.length > 0}
              focusMode={focusMode} hostbarOpen={hostbarOpen}
              createSession={createSession} applyFocus={applyFocus} toggleHostbar={toggleHostbar}
              setShowAddHost={setShowAddHost} setShowImport={setShowImport}
              openQuickConnect={(target) => { quickDestination.current = target; setShowQuickConnect(true); }}
              setEditingHost={setEditingHost}
              setPrefillEntry={setPrefillEntry} setRecentMenu={setRecentMenu}
              persistentRefs={resumeRows} history={sessionHistory}
              onReattachPersistent={(ref) => void reattachPersistentRef(ref)}
              onDismissPersistent={dismissPersistentRef}
            />
          )}
          <div id="term" ref={termRef} inert={paletteOpen}
            onPointerDown={onTermPointerDown}
            onPointerMove={onTermPointerMove}
            onPointerUp={onTermPointerUp}
            onPointerCancel={onTermPointerUp}
            onContextMenu={(e) => {
            // 十一轮续：终端区右键——复制/粘贴/全选作用于右键命中的窗格（分屏时各格独立）；
            // 未命中具体窗格回退焦点窗格。无终端实例（欢迎页）交给系统默认行为
            if (termsRef.current.size === 0) return;
            e.preventDefault();
            // 触屏长按已转成语义选区（选词+浮条）：同一次长按在安卓上还会补发
            // contextmenu，别让右键菜单再叠一层
            if (touchPressRef.current?.fired) return;
            // tmux 面板格子：右键作用于命中的格子（复制/粘贴/全选/关闭窗格）
            const cellEl = (e.target as HTMLElement).closest?.(".tmux-cell") as HTMLElement | null;
            if (cellEl) {
              const pk = `${cellEl.dataset.sid}:${cellEl.dataset.paneId}`;
              const pe = paneTermsRef.current.get(pk);
              if (pe) setTermMenu({ x: e.clientX, y: e.clientY, sid: pe.sid, hasSel: pe.term.hasSelection(), paneKey: pk });
              return;
            }
            let target: string | null = null;
            for (const [s, en] of termsRef.current) {
              const r = en.el.getBoundingClientRect();
              if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) { target = s; break; }
            }
            if (!target) {
              const focused = [...termsRef.current.entries()].find(([, en]) => en.el.classList.contains("active") || en.el.classList.contains("pane-focused"));
              target = focused?.[0] ?? sidRef.current ?? null;
            }
            if (!target) return;
            const en = termsRef.current.get(target);
            setTermMenu({ x: e.clientX, y: e.clientY, sid: target, hasSel: !!en?.term.hasSelection() });
          }}>
            {/* 分屏⑥轮：可拖拽分割条（退化态随窗格一起消失）。唯一 React 子节点——
                .term-session 层由 makeTerm 以 appendChild 挂入，互不干扰 */}
            {visibleSplit && !splitDegraded && !visibleSplit.maximized && (
              <div
                ref={paneDivRef}
                className={"pane-div " + (visibleSplit.dir === "tb" ? "div-tb" : "div-lr")}
                data-testid="pane-div"
                role="separator"
                tabIndex={0}
                aria-orientation={visibleSplit.dir === "tb" ? "horizontal" : "vertical"}
                aria-valuemin={Math.round(SPLIT_FRAC_MIN * 100)}
                aria-valuemax={Math.round(SPLIT_FRAC_MAX * 100)}
                aria-valuenow={Math.round(visibleSplit.frac * 100)}
                aria-label={t("分屏分割条")}
                title={`${t("拖拽调整两格比例（20%~80%）；双击复位对半")} · ${t("方向键调整比例（Shift 加速；Home/End 到两端）")}`}
                onPointerDown={onDivDown}
                onPointerMove={onDivMove}
                onPointerUp={onDivUp}
                onPointerCancel={onDivCancel}
                onLostPointerCapture={onDivLostCapture}
                onDoubleClick={resetSplitFrac}
                onKeyDown={(e) => {
                  // 仅条身自身按键；胶囊/输入框的键盘事件各自处理
                  if (e.target !== e.currentTarget) return;
                  const step = e.shiftKey ? 0.1 : 0.02;
                  if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                    e.preventDefault(); e.stopPropagation(); nudgeSplitFrac(-step);
                  } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                    e.preventDefault(); e.stopPropagation(); nudgeSplitFrac(step);
                  } else if (e.key === "Home" || e.key === "End") {
                    e.preventDefault(); e.stopPropagation();
                    nudgeSplitFrac(0, e.key === "Home" ? SPLIT_FRAC_MIN : SPLIT_FRAC_MAX);
                  }
                }}
              >
                {/* 分屏组命名（本轮）：组名胶囊叠分割条中央——事件自持，抓胶囊=改名
                    （双击/Enter/F2），抓条身=拖比例/双击复位。自动名随成员，自定义
                    名钉住，散伙即弃。胶囊可 Tab 聚焦，方向键同样微调比例。
                    默认隐形（避免常显遮挡正文）：悬停分割条、键盘聚焦或拖拽时显形 */}
                <span className="div-group" data-testid="split-group-chip" tabIndex={0}
                  role="button"
                  title={t("分屏组：{0}（双击重命名）", splitGroupLabel ?? "")}
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => { e.stopPropagation(); beginGroupRename(visibleSplit.id, splitGroupLabel ?? ""); }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === "F2") {
                      e.preventDefault(); e.stopPropagation();
                      beginGroupRename(visibleSplit.id, splitGroupLabel ?? "");
                      return;
                    }
                    if (e.key === "Escape" && groupRenaming !== null) {
                      e.preventDefault(); e.stopPropagation();
                      cancelGroupRename();
                      return;
                    }
                    const step = e.shiftKey ? 0.1 : 0.02;
                    if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                      e.preventDefault(); e.stopPropagation(); nudgeSplitFrac(-step);
                    } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                      e.preventDefault(); e.stopPropagation(); nudgeSplitFrac(step);
                    } else if (e.key === "Home" || e.key === "End") {
                      e.preventDefault(); e.stopPropagation();
                      nudgeSplitFrac(0, e.key === "Home" ? SPLIT_FRAC_MIN : SPLIT_FRAC_MAX);
                    }
                  }}
                >
                  {groupRenaming !== null && groupRenameSource === "chip" ? (
                    <input
                      className="split-group-rename"
                      value={groupRenaming}
                      autoFocus
                      onFocus={(e) => e.currentTarget.select()}
                      aria-label={t("重命名分屏组")}
                      onChange={(e) => setGroupRenaming(e.target.value)}
                      onClick={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => {
                        // 编辑框内按键不冒泡（全局快捷键层会抢走 Enter/Escape）
                        e.stopPropagation();
                        // IME 组合期 Enter 是确认候选词，不提交重命名（§7.3 口径）
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          // 焦点回胶囊（找茬五轮 D-4，同标签改名）：只挂提交路径——
                          // 取消路径回焦引发 blur 会把本应丢弃的编辑提交掉（六轮 BR-5：
                          // 胶囊此前无 tabIndex 回焦是 no-op，补 tabIndex=-1 后 Escape
                          // 分支若也回焦正是潜伏雷，同标签路径口径只挂 Enter）
                          const chip = (e.currentTarget as HTMLElement).closest<HTMLElement>(".div-group");
                          queueMicrotask(() => chip?.focus());
                          commitGroupRename(groupRenaming);
                        } else if (e.key === "Escape") {
                          // 取消：清 gid 后再还原布局（blur 触发的提交成为 no-op），
                          // 窄窗重新按宽度退化
                          cancelGroupRename();
                        }
                      }}
                      onBlur={() => commitGroupRename(groupRenaming)}
                    />
                  ) : (
                    <span className="div-group-name"
                      onDoubleClick={(e) => { e.stopPropagation(); beginGroupRename(visibleSplit.id, splitGroupLabel ?? ""); }}
                    >{splitGroupLabel}</span>
                  )}
                </span>
              </div>
            )}
            {/* 拖标签组合分屏：落点提示。高亮块 inset 吃 #term 的 --split-frac——
                已分屏时高亮恰为真实窗格几何，未分屏（默认 .5）即为半区 */}
            {termDropHint && (() => {
              const sp = splitPanes;
              // 一组一标签：拖拽源恒为独立会话（组成员没有自己的标签），不存在「交换两格」
              const side = sp?.dir === "tb" || sp?.id === autoStackRef.current
                ? (termDropHint === "t" ? "上" : "下")
                : (termDropHint === "l" ? "左" : "右");
              const label = !sp
                ? t(`放到${side}侧分屏`)
                : sp.maximized
                  ? t("替换此格")
                  : t(`替换${side}格`);
              return (
                <div className="drag-split-hint" data-testid="drag-split-hint">
                  <div className={"dsh-zone zone-" + termDropHint + (sp?.maximized ? " single" : "")} />
                  <div className="dsh-label" data-testid="dsh-label">{label}</div>
                </div>
              );
            })()}
          </div>
          {!sid && (() => {
            const firstAttempt = Object.values(attempts).find(a => !workspaceHost || a.hostId === workspaceHost.id);
            if (!firstAttempt) return null;
            const hName = hosts.find((h) => h.id === firstAttempt.hostId)?.name ?? firstAttempt.hostId;
            return (
              <ConnectionTimeline
                hostName={hName}
                phase={firstAttempt.phase}
                key={firstAttempt.attemptId}
                startedAt={firstAttempt.startedAt}
                onCancel={() => {
                  void invoke("cancel_connection", { attemptId: firstAttempt.attemptId }).catch(() => {});
                }}
              />
            );
          })()}
          {current && !splitPanes && activeConsoleMode === "stream" && (
            <StreamConsole
              key={"stream:" + current.id}
              searchRef={streamSearchRef}
              inert={(modal && !clipImage.open) || panelCoversTerm}
              drafts={streamDrafts.current}
              session={current}
              recovery={inlineRecovery && recovery}
              contextBar={reading && (search => (
                <div className="sc-context" data-testid="stream-context">
                  <bdi>{current.host_name}</bdi>
                  {actual && current.kind === "ssh" &&
                    <bdi className="mono" title={endpointText(actual)}>{endpointText(actual).replace(/:22$/, "")}</bdi>}
                  {search}
                  <button type="button" className="ghost" data-testid="stream-metrics"
                    aria-pressed={!collapseStatus} disabled={statusRequired}
                    title={collapseStatus ? t("显示底部状态栏") : t("隐藏底部状态栏")} onClick={() => setStreamMetrics(v => !v)}>
                    <IconGauge size={14} />{current.persistent ? t("持久会话") : sbLeft} · {stateLabel(current.state).text}
                  </button>
                </div>
              ))}
              username={current.kind === "local" ? currentHost?.username : actual?.username}
              blocks={blocksList}
              cwd={currentCwd}
              isAltScreen={streamAltScreen}
              resumeReport={persistentResumeBySid[current.id] ?? null}
              onSubmitCommand={(cmd) => rerunCommand(current.id, cmd)}
              onRerunCommand={(cmd) => rerunCommand(current.id, cmd)}
              onSendRawKeys={(keys) => {
                void invoke("send_keys", { sid: current.id, keys }).catch(e => { if (!warnUnconfirmed(current.id, e)) pushToast("err", t("输入发送失败")); });
              }}
              onPasteLive={async (text, start) => {
                const term = termsRef.current.get(current.id)?.term;
                if (!term || !start) { pushToast("err", t("粘贴检查失败，未发送")); return; }
                if (text === null) {
                  const owner = document.activeElement;
                  try {
                    text = await clipImage.read();
                  } catch { pushToast("err", t("粘贴检查失败，未发送")); return; }
                  if (!owner?.isConnected || document.activeElement !== owner || sidRef.current !== current.id) {
                    pushToast("err", t("交互已切换，未发送"));
                    return;
                  }
                }
                if (text) pasteTextIntoRef.current(term, current.id, text, undefined, start);
              }}
              onCopyText={(text, label) => {
                void copyBlock(text, label);
              }}
              appendRef={composerAppend}
              onOpenUrl={openStreamUrl}
              onOpenPath={openStreamPath}
              onInterrupt={() => {
                if (current.persistent_read_only) {
                  noteObserveInputBlockedRef.current(current.id);
                  return;
                }
                void invoke("send_keys", { sid: current.id, keys: "\x03" }).catch(e => { warnUnconfirmed(current.id, e); });
              }}
              onSwitchClassic={switchClassic}
              onTakeControl={() => void takePersistentControl(current.id)}
              takingControl={observeTaking}
            />
          )}
          {persistentModal && (
            <PersistentInstallCard
              key={"persistent:" + persistentModal.sid} activeAgents={activeAgents} history={sessionHistory}
              target={sessions.find(s=>s.id===persistentModal.sid)}
              preferPersistent={preferredHosts.has(persistentModal.hostId)}
              setPreferred={enabled => retention.configure(persistentModal.hostId, enabled)}
              autoDetach={retention.detach} setAutoDetach={retention.rememberDetach}
              hostId={persistentModal.hostId}
              sessions={sessions}
              activeSid={sid}
              onDetach={local => { setPersistentModal(null); requestCloseSession(local, "detach"); }}
              onAttach={(ref) => { setPersistentModal(null); void reattachPersistentRef(ref); }}
              onTerminate={local => {
                setPersistentModal(null);
                requestCloseSession(local,"end");
              }}
              onRemoteDirectory={rows => remotePersistent.applyDirectory(persistentModal.hostId, rows)}
              hostName={persistentModal.hostName}
              targetArch={persistentModal.targetArch}
              version={persistentModal.targetVersion ?? appVersion ?? APP_VERSION}
              sizeLabel="~1.9 MiB"
              installed={persistentModal.installed}
              installedVersion={persistentModal.installedVersion}
              versionState={persistentModal.versionState}
              restartPending={persistentModal.restartPending}
              onUpdate={() => void updateHelper()}
              onRestart={(force) => restartHelper(force)}
              refreshNonce={persistentModal.refreshNonce}
              supported={persistentModal.supported}
              detail={persistentModal.detail}
              statusMessage={persistentModal.statusMessage}
              errorMessage={persistentModal.errorMessage}
              bundleDir={persistentModal.bundleDir}
              onBundleDirChange={(dir) =>
                setPersistentModal((cur) => cur ? { ...cur, bundleDir: dir } : cur)
              }
              onPickBundleDir={() => {
                void invoke("pick_save_dir", {})
                  .then((picked) => {
                    if (picked) {
                      setPersistentModal((cur) => cur ? { ...cur, bundleDir: picked } : cur);
                    }
                  })
                  .catch(() => {});
              }}
              busy={persistentModal.busy}
              promptState={prompts.get(persistentModal.sid)}
              onLaunch={launchInCurrent}
              onAuthorize={(name, tool) => void confirmPersistentSession(name, tool)}
              onDecline={() => setPersistentModal(null)}
            />
          )}
          {!inlineRecovery && !panelRecovery && recovery}
          <DragUploadOverlay
            dragOver={dragOver}
            sid={sid}
            dragZone={dragZone}
            sftpPath={sftpPath}
            currentCwd={currentCwd}
          />
          {attachHint && sid && !splitPanes && !reading && (!desktopLayout || current?.state === "Connected" || current?.state === "Reconfirming") && (
            <div className="attach-hint">
              {current && current.state !== "Connected" && current.state !== "Reconfirming"
                ? t("会话未连接——用横幅上的「重连恢复」接入")
                : current?.persistent_read_only
                  ? t("观察模式已接入——实时同步画面，输入已锁定")
                  : t("会话已接入——点击终端区直接打字")}
            </div>
          )}
          <TermSearchBar
            open={searchOpen}
            sid={sid}
            searchInputRef={searchInputRef}
            searchQuery={searchQuery}
            setSearchQuery={setSearchQuery}
            searchInvalid={searchInvalid}
            searchPrefs={searchPrefs}
            toggleSearchPref={toggleSearchPref}
            searchResults={searchResults}
            runSearch={runSearch}
            closeSearch={closeSearch}
          />
          {/* 五个右键/弹出菜单 + 分屏退化提示（拆分⑤出仓 components/ctx-menus.tsx，
              零语义变更）：分屏选择、标签右键、主机卡右键、终端区右键、最近连接行右键 */}
          <CtxMenus
            sessions={sessions} sid={sid} hosts={hosts} hostMeta={hostMeta}
            connectingIds={connectingIds} splitPanes={splitPanes} tabNames={tabNames}
            groupOf={groupOf} splitGroupLabelOf={splitGroupLabelOf}
            rotateSplitGroup={rotateSplitGroup} beginGroupRename={beginGroupRename}
            autoReconn={tabMenu && !manualRetries.has(tabMenu.sid) ? retries.get(tabMenu.sid) ?? null : null}
            localShells={localShells}
            onLocalShell={(path) => { const lh = hosts.find((h) => h.id === "local"); if (lh) void createSession(lh, false, undefined, path); }}
            splitMenu={splitMenu} setSplitMenu={setSplitMenu} enterSplitWith={enterSplitWith}
            splitDir={splitDir} setSplitDir={(d) => { splitDirRef.current = d; setSplitDir(d); }}
            tabMenu={tabMenu} setTabMenu={setTabMenu} exitSplit={exitSplit}
            stopRetry={stopRetry} reconnectSession={reconnectSession} setRenaming={setRenaming}
            sessionCollapsed={sessionCollapsed} setSessionCollapsed={setSessionCollapsed}
            toggleSessionLog={toggleSessionLog} openSessionLogFolder={openSessionLogFolder}
            openSessionDetail={openSessionDetail} requestCloseSession={requestCloseSession}
            hostMenu={hostMenu} setHostMenu={setHostMenu}
            openDirect={h=>void createSession(h,false,undefined,undefined,true,undefined,true)}
            onProbeRemotePersistent={h => void checkRemotePersistentForHost(h)}
            onOpenLocalSshSync={(h) => {
              setLocalSshPreselectHostId(h.id);
              setSettingsCat("credentials");
              setShowSettings(true);
            }}
            recentMenu={recentMenu} setRecentMenu={setRecentMenu}
            openHere={openHere} createSession={createSession} toggleFavorite={toggleFavorite}
            setEditingHost={setEditingHost} setPrefillEntry={setPrefillEntry}
            setShowImport={setShowImport} setShowAddHost={setShowAddHost}
            setRecentHidden={setRecentHidden} setConfirm={setConfirm}
            termMenu={termMenu} setTermMenu={setTermMenu}
            termsRef={termsRef} pasteTextIntoRef={pasteTextIntoRef}
            paneTermsRef={paneTermsRef} closeTmuxPane={(sid, paneId) => closeTmuxPaneRef.current(sid, paneId)}
            paneLayoutCustom={paneLayoutCustom} resetPaneLayout={resetPaneLayout}
            onOpenSearch={openSearch} sidRef={sidRef}
            searchHint={formatBinding(keymap.search, isMacPlatform())}
            searchKeyshortcuts={`${isMacPlatform() ? "Meta" : "Control"}${keymap.search.shift ? "+Shift" : ""}${keymap.search.alt ? "+Alt" : ""}+${keymap.search.key.toUpperCase()}`}
            attachSession={attachSession}
            splitDegraded={splitDegraded} splitHintOpen={splitHintOpen}
            splitHintDismissedRef={splitHintDismissedRef} setSplitHintOpen={setSplitHintOpen}
            onCollapseHostbar={hostbarOpen && !focusMode ? () => toggleHostbar(false) : undefined}
          />
          <PasteConfirmDialog
            pasteConfirm={pasteConfirm}
            pasteConfirmRef={pasteConfirmRef}
            onCancel={() => setPasteConfirm(null)}
            onConfirm={() => {
              if (!pasteConfirm) return;
              if (pasteConfirm.kind === "wall") {
                const accept = wallPasteAcceptRef.current;
                wallPasteAcceptRef.current = null;
                accept?.(pasteConfirm.text);
                setPasteConfirm(null);
                return;
              }
              if (pasteConfirm.liveStart) {
                const { sid: targetSid, text, liveStart } = pasteConfirm;
                setPasteConfirm(null);
                void pasteLiveTurn(targetSid, liveStart, text);
                return;
              }
              if (pasteConfirm.kind === "rerun") {
                activityRef.current.keyed(pasteConfirm.sid);
                void invoke("send_keys", { sid: pasteConfirm.sid, keys: pasteConfirm.text + "\r" })
                  .catch(e => { if (!warnUnconfirmed(pasteConfirm.sid, e)) pushToast("err", t("重跑发送失败")); });
              } else {
                bcastSuppressRef.current = true;
                try {
                  const target = pasteConfirm.paneKey
                    ? paneTermsRef.current.get(pasteConfirm.paneKey)?.term
                    : termsRef.current.get(pasteConfirm.sid)?.term;
                  if (target) target.paste(pasteConfirm.text);
                  else pushToast("err", t("粘贴目标已断开，未发送"));
                }
                finally { queueMicrotask(() => { bcastSuppressRef.current = false; }); }
              }
              setPasteConfirm(null);
              restoreTermFocus();
            }}
          />
          <Osc52Dialog
            osc52Ask={osc52Ask}
            queueLength={osc52Queue.length}
            osc52AskRef={osc52AskRef}
            sessions={sessions}
            onAllow={() => {
              if (!osc52Ask) return;
              osc52WriteRef.current(osc52Ask.sid, osc52Ask.text);
              shiftOsc52Ask();
              if (osc52Queue.length === 1) restoreTermFocus();
            }}
            onAllowForever={() => {
              if (!osc52Ask) return;
              osc52WriteRef.current(osc52Ask.sid, osc52Ask.text);
              changeOsc52Policy("allow");
              setOsc52Queue([]);
              restoreTermFocus();
            }}
            onDeny={() => { shiftOsc52Ask(); if (osc52Queue.length === 1) restoreTermFocus(); }}
          />
          <DropUploadDialog
            pendingDrop={pendingDrop}
            dropCardRef={dropCardRef}
            hostName={pendingDrop ? (sessionsRef.current.find((x) => x.id === pendingDrop.sid)?.host_name ?? t("该会话")) : t("该会话")}
            pendingDropDir={pendingDropDir}
            setPendingDropDir={setPendingDropDir}
            hasTrustedCwd={!!sessionCwdRef.current}
            pendingDropErr={pendingDropErr}
            busy={pendingDropBusy}
            onConfirm={confirmDropUpload}
            onCancel={() => setPendingDrop(null)}
          />
          {/* R41（§6.6/S09）连接详情：**独立可关闭对话框**（§193——不与审批共用长滚动页）。
              展示连接**当时**的身份快照（§6.1：主机配置此后被改/删都不影响），
              session ID 收在「技术详情」里可复制。 */}
          {/* 连接详情（拆分⑤出仓 components/conn-detail.tsx，零语义变更）：
              **独立可关闭对话框**（§193——不与审批共用长滚动页）。展示连接**当时**的
              身份快照（§6.1），session ID 收在「技术详情」里可复制。 */}
          <ConnDetail
            detail={detail} detailErr={detailErr} closeDetail={closeDetail}
            detailPanelRef={detailPanelRef} pushToast={pushToast}
          />
          {showSettings && (
            <SettingsPanel
              legacyTmux={legacyTmux}
              changeLegacyTmux={(enabled) => {
                setLegacyTmux(enabled);
                try { localStorage.setItem("ui.legacyTmux", enabled ? "1" : "0"); } catch { /* private mode */ }
              }}
              settingsCat={settingsCat}
              switchSettingsCat={switchSettingsCat}
              closeSettings={closeSettings}
              settingsPanelRef={settingsPanelRef}
              appVersion={appVersion}
              buildTime={buildTime}
              updateInfo={updateInfo}
              diagBusy={diagBusy}
              onExportDiagnostics={exportDiagnostics}
              updaterCap={updaterCap}
              updaterBusy={updaterBusy}
              updaterProgress={updaterProgress}
              onAutoUpdate={autoUpdate}
              checkBusy={checkBusy}
              onCheckUpdate={checkUpdateNow}
              onOpenUrl={openExternal}
              appearance={appearance}
              changeAppearance={changeAppearance}
              palette={palette}
              changePalette={changePalette}
              fontSize={fontSize}
              changeFontSize={changeFontSize}
              zoomLevel={zoomLevel}
              uiFontScale={uiFontScale}
              changeUiFontScale={changeUiFontScale}
              uiDensity={uiDensity}
              changeUiDensity={changeUiDensity}
              focusMetrics={focusMetrics}
              onChangeFocusMetrics={changeFocusMetrics}
              autoRotate={autoRotate}
              onChangeAutoRotate={changeAutoRotate}
              desktopAssist={desktopAssist}
              onChangeDesktopAssist={changeDesktopAssist}
              assistBallSize={assistBallSize}
              onChangeAssistBallSize={changeAssistBallSize}
              keymap={keymap}
              resetKeyBinding={resetKeyBinding}
              keyCapture={keyCapture}
              setKeyCapture={setKeyCapture}
              applyKeymap={applyKeymap}
              persistSetting={persistSetting}
              pasteGuard={pasteGuard}
              changePasteGuard={changePasteGuard}
              copyOnSelect={copyOnSelect}
              changeCopyOnSelect={changeCopyOnSelect}
              bellNotify={bellNotify}
              changeBellNotify={changeBellNotify}
              osc52Policy={osc52Policy}
              changeOsc52Policy={changeOsc52Policy}
              localShells={localShells}
              localShellId={localShellId}
              startupMode={startupMode}
              onChangeStartup={changeStartup}
              locale={locale} onChangeLocale={changeLocale}
              onChangeLocalShell={(id) => { setLocalShellId(id); persistSetting(SETTING_LOCAL_SHELL, id); }}
              termFont={termFont}
              onChangeTermFont={changeTermFont}
              termLigatures={termLiga}
              onChangeTermLigatures={changeTermLigatures}
              termCursorStyle={termCursorStyle}
              onChangeTermCursorStyle={changeTermCursorStyle}
              termCursorBlink={termCursorBlink}
              onChangeTermCursorBlink={changeTermCursorBlink}
              termScrollback={termScrollback}
              onChangeTermScrollback={changeTermScrollback}
              termLetterSpacing={termLetterSpacing}
              onChangeTermLetterSpacing={changeTermLetterSpacing}
              termLineHeight={termLineHeight}
              onChangeTermLineHeight={changeTermLineHeight}
              comfortActive={comfortActive}
              onApplyComfortPreset={applyComfortPreset}
              onUndoComfortPreset={undoComfortPreset}
              termWheelRate={termWheelRate}
              onChangeTermWheelRate={changeTermWheelRate}
              identities={identities}
              hosts={hosts}
              referencedIdentityIds={referencedIdentityIds}
              refreshArchive={() => { void refreshLists(); void refreshIdentities(); }}
              localSshPreselectHostId={localSshPreselectHostId}
              onClearLocalSshPreselect={() => setLocalSshPreselectHostId(null)}
              credNewOpen={credNewOpen}
              setCredNewOpen={setCredNewOpen}
              credNewErr={credNewErr}
              setCredNewErr={setCredNewErr}
              credNewOk={credNewOk}
              setCredNewOk={setCredNewOk}
              credLabel={credLabel}
              setCredLabel={setCredLabel}
              credPem={credPem}
              setCredPem={setCredPem}
              credPass={credPass}
              setCredPass={setCredPass}
              credBusy={credBusy}
              credErr={credErr}
              setCredErr={setCredErr}
              credDraftTo={credDraftTo}
              setCredDraftTo={setCredDraftTo}
              discardCredDraft={discardCredDraft}
              submitNewIdentity={submitNewIdentity}
              setConfirm={setConfirm}
              loadTriggers={loadTriggers} saveTriggers={saveTriggers}
            />
          )}
        </div>
        </div>{/* /term-col */}

        {/* 右侧任务面板（§4.3/§6.6）：一次只呈现文件 / 转发 / 命令块之一；窄窗改中央完整视图 */}
        {rightPanel && (
          <aside className={"task-panel" + (tpFull ? " tp-full" : "") + (dragOver && dragZone === "panel" ? " drop-target" : "")} aria-label={t("任务面板")} ref={taskPanelRef}
            style={tpFull ? undefined : { width: taskPanelW }}>
            {!tpFull && (
              <div className="tp-grip" role="separator" aria-orientation="vertical"
                aria-label={t("拖动调整面板宽度（320–560）")} title={t("拖动调整面板宽度")}
                onPointerDown={tpGripDown} onPointerMove={tpGripMove} onPointerUp={tpGripUp}
                onPointerCancel={() => { tpGripDrag.current = false; }} />
            )}
            <div className="tp-head">
              <b data-testid="tp-title">{rightPanel === "files" ? t("文件") : rightPanel === "forwards" ? t("端口转发") : t("命令块")}</b>
              {desktopLayout && current && (
                <span className="tp-host" title={current.host_name}>
                  <HostSymbol id={current.host_id} local={current.kind === "local"} />
                  <bdi>{current.host_name}</bdi>
                </span>
              )}
              {tpFull && sessionOnline && <span className="dim tp-full-note">{t("空间不足——完整视图，终端仍在运行")}</span>}
              <span style={{ flex: 1 }} />
              <button className="ghost icon-btn" title={t("关闭面板（再次点「文件」/「工具」项亦可）")} aria-label={t("关闭任务面板")}
                data-testid="tp-close"
                onClick={() => setRightPanel(null)}><IconX size={14} /></button>
            </div>
            {panelRecovery && recovery}
            <div className="tp-scroll">
          {rightPanel === "files" && (
            <FilesPanel
              sid={sid} cwd={currentCwd}
              connected={sessionOnline}
              recoveryShown={panelRecovery}
              sftpWrapRef={sftpWrapRef} sftpCrumbsRef={sftpCrumbsRef}
              sftpListRef={sftpListRef} sftpAnchorRef={sftpAnchorRef} sftpPathRef={sftpPathRef} pushToast={pushToast}
              sftpPath={sftpPath} sftpPathInput={sftpPathInput}
              sftpEntries={sftpEntries} sftpLoading={sftpLoading} sftpErr={sftpErr}
              sftpSel={sftpSel} sftpHist={sftpHist} sftpFwd={sftpFwd} sftpCursor={sftpCursor}
              setSftpCursorName={setSftpCursorName}
              sftpEditPath={sftpEditPath} sftpFilter={sftpFilter} sftpShowHidden={sftpShowHidden}
              sftpSaveAs={sftpSaveAs} sftpSort={sftpSort} sftpShown={sftpShown} sftpListW={sftpListW}
              byPathOpen={byPathOpen} downloadPath={downloadPath}
              setSftpSel={setSftpSel} setSftpEditPath={setSftpEditPath}
              setSftpPathInput={setSftpPathInput} setSftpFilter={setSftpFilter}
              setDownloadPath={setDownloadPath} setByPathOpen={setByPathOpen}
              setShowHidden={setShowHidden} setSftpSaveAs={setSftpSaveAs} setSftpSort={setSftpSort}
              sftpGoBack={sftpGoBack} sftpGoFwd={sftpGoFwd} navigateTo={navigateTo} loadDir={loadDir}
              pickAndUpload={pickAndUpload} startDownload={startDownload}
              sftpListKey={sftpListKey} sftpRowClick={sftpRowClick} sftpActivate={sftpActivate}
              sftpDownloadSelected={sftpDownloadSelected} downloadRemote={downloadRemote}
              sftpContextMenu={sftpContextMenu}
            />
          )}
          {rightPanel === "forwards" && (
            <ForwardsPanel presets={presets} openExternal={openExternal}
              sid={sid} forwards={forwards}
              fwdKind={fwdKind} setFwdKind={setFwdKind}
              fwdLAddr={fwdLAddr} setFwdLAddr={setFwdLAddr}
              fwdPort={fwdPort} setFwdPort={setFwdPort}
              fwdHost={fwdHost} setFwdHost={setFwdHost}
              fwdTPort={fwdTPort} setFwdTPort={setFwdTPort}
              fwdBusy={fwdBusy} fwdExposeAck={fwdExposeAck} setFwdExposeAck={setFwdExposeAck}
              fwdFieldErr={fwdFieldErr} setFwdFieldErr={setFwdFieldErr}
              fwdStopping={fwdStopping} fwdStopErr={fwdStopErr}
              fwdErrA11y={fwdErrA11y} addForward={addForward} stopForward={stopForward}
            />
          )}
          {rightPanel === "blocks" && (
            /* P1-b（FR-10 V2）：命令块时间线——BlockIndex 的人类侧呈现；
               重跑/复制/定位的动作实现都在宿主（粘贴安全链、剪贴板、search addon） */
            <BlocksPanel
              sid={sid} blocks={blocksList} busy={blocksBusy} err={blocksErr} failIdx={blocksFailIdx}
              load={() => void loadBlocks()}
              rerun={(cmd) => { if (sid) rerunCommand(sid, cmd); }}
              copy={copyBlock}
              locate={(cmd) => { if (sid) locateBlock(sid, cmd); }}
            />
          )}
            </div>
          </aside>
        )}
        {/* 右缘图标栏（活动栏轮）：任务面板三视图的常驻入口，与左活动栏同视觉语言。 */}
        {!desktopLayout && taskRail}
        </div>{/* /content */}

        {/* R35 S08 §194：传输队列=工作区底部抽屉，默认收起；后台事件只更新
            状态条计数不自动展开；抽屉关闭不影响任务（纯展示层）。展开不销毁
            终端实例（兄弟节点，无重挂）。 */}
        {queueOpen && (
          <TransferQueueDrawer
            transfers={transfers} queueOpen={queueOpen} setQueueOpen={setQueueOpen}
            sidRef={sidRef} hostLabel={hostLabel} canRetry={canRetry}
            decideCollision={decideCollision} verifyOutcome={verifyOutcome}
            locateTransfer={locateTransfer} retryTransfer={retryTransfer}
            openTransfer={openTransfer}
          />
        )}

        {/* 页脚状态条（用户反馈合并两栏）：原 28px 资源监控条 + 24px 状态条上下两行
            占掉终端高度，现合为一行——左侧 SSH/编码短标与远端资源采样（Fresh 独立
            通道直读 /proc，不进终端/审计），右侧广播/块/转发/传输入口。监控采样
            不可用（非 Linux 远端/连续失败）时 MetricsBar 整段自隐藏，状态条照常。
            key=sid：切签重置差分基线，避免跨主机算出假速率 */}
        <StatusBar
          collapsed={!!collapseStatus}
          desktopLayout={desktopLayout}
          sbLeft={sbLeft}
          sid={sid}
          current={current}
          username={current?.kind === "local" ? currentHost?.username : actual?.username}
          focusMode={focusMode}
          broadcastTargetsCount={broadcastTargets.length}
          broadcastOpen={broadcastOpen}
          setBroadcastOpen={setBroadcastOpen}
          rightPanel={rightPanel}
          setRightPanel={setRightPanel}
          blocksCount={blocksList.length}
          remoteOpen={remoteOpen}
          forwardsCount={forwards.length}
          queueOpen={queueOpen}
          setQueueOpen={setQueueOpen}
          awaitingTransfers={awaitingTransfers}
          runningTransfers={runningTransfers}
        />
        </main>
        {/* 助力球（GitHub #40/#45）：右缘悬浮，翻页/回到底部/常用键；专注态还能
            唤出标签与工具栏（标签条在移动端专注态默认收起）。移动平台常显；
            桌面端默认不渲染——手机远程桌面（ToDesk 等）触控本机时由设置
            「在桌面端显示助力球」开启（远控注入鼠标事件，无法可靠自动识别）。 */}
        {(isMobilePlatform() || desktopAssist) && sid && (
          <AssistBall
            open={assistOpen}
            onOpenChange={setAssistOpen}
            onPageUp={() => assistScroll("up")}
            onPageDown={() => assistScroll("down")}
            onBottom={() => assistScroll("bottom")}
            onKey={sendMobileKey}
            focusMode={focusMode}
            chromeToggle={isMobilePlatform()}
            chromeOpen={mobileChrome}
            onToggleChrome={() => setMobileChrome((v) => !v)}
            onExitFocus={() => applyFocus(false)}
            pos={assistBallPos}
            onMoveEnd={changeAssistBallPos}
            ballPx={ASSIST_BALL_SIZES[assistBallSize]}
            // 桌面 webview 有 set_webview_zoom，摇杆走整窗缩放；Android/iOS 的
            // Tauri 2 未注册该 command（Not supported），摇杆回退到终端字号步进，
            // 避免每次点按弹「缩放失败」——与本次改动前的可用行为一致。
            stepper={isMobilePlatform() ? "font" : "zoom"}
            fontSize={fontSize}
            zoomLevel={zoomLevel}
            onFontDelta={(d) => changeFontSize(fontRef.current + d)}
            onZoomDelta={(d) => (d > 0 ? zoomIn() : zoomOut())}
            onPaste={assistPaste}
          />
        )}
      </div>{/* /workspace */}

      {/* 移动端辅助键条：软键盘没有 Esc/Tab/方向键、也没有独立 Ctrl，
          tmux 前缀与 TUI 导航靠这条常驻键条；外接键盘在线时它让位（用户有真键）。
          放在 workspace 之后 = 紧贴软键盘（原生侧已把 IME inset 转成内容区底部
          内边距），键盘收起时落在底部导航栏下方，不遮挡任何入口。无会话时不渲染
          ——欢迎页/主机列表保持整屏。 */}
      {isMobilePlatform() && !hwkb && sid && <MobileKeyBar onKey={sendMobileKey} />}

      {/* 触屏浮条（KI-052）：长按选词 → 复制/粘贴/全选；点链接 → 打开/复制。
          与右键菜单同一套遮罩与栈顶链（Esc/Android 返回先关它并清选区）。 */}
      {touchBar && (
        <TouchBar
          x={touchBar.x} y={touchBar.y}
          items={touchBarItems()}
          onClose={() => closeTouchBar()}
        />
      )}

      <ToastStack toasts={toasts} dismiss={(id) => setToasts((cur) => cur.filter((x) => x.id !== id))} />
      {/* 十九轮：命令面板（⌘K）；Esc/遮罩关闭走浮层链与本组件内键盘 */}
      <CommandPalette open={paletteOpen} items={paletteItems} onClose={() => setPaletteOpen(false)} />

      {/* P2-a 广播输入目标浮层：状态栏 chip / 工具菜单 / ⌘K 打开；点外关闭 */}
      <BroadcastPopover
        open={broadcastOpen}
        popRef={broadcastPopRef}
        sessions={sessions}
        sid={sid}
        labels={sessionLabels}
        endpoint={sessionEndpoint}
        environment={s => environmentTag(hosts.find(h => h.id === s.host_id)?.tags)}
        broadcastTargets={broadcastTargets}
        toggleBroadcast={toggleBroadcast}
        clearBroadcast={clearBroadcast}
        onClose={() => setBroadcastOpen(false)}
      />
      {/* R31 §350 文件动作菜单：双击/Enter 文件弹出可用动作（不直接执行）；点外/Esc 关 */}
      {editor.view}
      {sftpMenu && (
        <SftpFileMenu
          {...sftpProjectActions()}
          preview={!isMobilePlatform() && current?.kind === "ssh" ? path => void editor.open({
            sid:current.id, path, host:sessionEndpoint(current) || current.host_name,
          }) : undefined}
          sftpMenu={sftpMenu} sftpMenuRef={sftpMenuRef} winW={winW}
          sftpPathRef={sftpPathRef} setSftpMenu={setSftpMenu} downloadRemote={downloadRemote}
          onOpen={(name) => {
            // 与双击/Enter 同源：目录进入、符号链接探明（文件不会显示这一项）
            const e = sftpEntries?.find((x) => x.name === name);
            if (e) sftpActivate(e);
          }}
          pushToast={pushToast} sid={sid} loadDir={loadDir}
        />
      )}
    </div>
  );
}
