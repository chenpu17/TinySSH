// 会话工具栏 40（App.tsx 拆分⑤）：§4.1——活动会话才出现（欢迎页不放失效的终端
// 工具）。识别区（主机名/OSC 标题/状态）、接管双钮、搜索/分屏/tmux 快接（一级
// 特性 accent 显眼 + 新建会话作曲行）/工具菜单。协作/文件/委托入口已下线（右缘
// rb-rail 与 ⌘K 是常驻入口，用户反馈入口重复）。
import { useSyncExternalStore } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { AppAction } from "../actions";
import type { KeyActionId } from "../keymap";
import type { SessionInfo } from "../adapter/wire";
import { stateLabel, reconfirmNote } from "../app-data";
import { t } from "../i18n";
import type { SplitGroup } from "../app-data";
import { IconPencil, IconMore, IconChevronDown, IconSearch, IconSplit, IconTerminal, IconBlocks, IconPersistent, IconInfo, IconFolder, IconRoute, IconReturnKey, IconKeyboard, IconFile, IconX, IconEye } from "../icons";
import { TmuxQuick } from "./tmux-quick";
import { clampIntoView } from "./ctx-menus";

export interface SessionToolbarProps {
  current: SessionInfo;
  cwd: string | null;
  sid: string | null;
  /** 可重绑动作的当前键位展示（按钮 title 跟随键位表，不写死 ⌘F/Ctrl+D） */
  keyHint: (id: KeyActionId) => string;
  /** OSC 171 标题（会话内程序上报的窗口标题投影） */
  oscTitles: Record<string, string>;
  searchOpen: boolean;
  splitMenu: boolean;
  splitPanes: SplitGroup | null;
  toolsOpen: boolean;
  toolsRef: { current: HTMLDivElement | null };
  dispatchRef: { current: (a: AppAction) => boolean };
  setSplitMenu: Dispatch<SetStateAction<boolean>>;
  setToolsOpen: (v: boolean) => void;
  /** 工具菜单内部切面板视图（端口转发/命令块/远程文件） */
  setRightPanel: (v: null | "files" | "forwards" | "blocks") => void;
  exitSplit: () => void;
  rotateSplit: () => void;
  openSessionDetail: (s: SessionInfo | null | undefined) => Promise<void>;
  toggleSessionLog: (s: SessionInfo) => Promise<void>;
  requestCloseSession: (s: SessionInfo) => void;
  /** P2-a 广播输入：当前勾选数（>0 时菜单项带计数）与浮层打开动作 */
  broadcastArmed: number;
  openBroadcast: () => void;
  /** 本机监控轮：存在非本地会话才提供端口转发入口（纯本机时收起，能力无意义） */
  canForward: boolean;
  /** tmux 快接（恢复现场轮加映）：菜单开合与锚点；onRefreshTmux 开菜单时重探清单 */
  tmuxMenu: boolean;
  setTmuxMenu: Dispatch<SetStateAction<boolean>>;
  tmuxMenuRef: { current: HTMLDivElement | null };
  onPickTmux: (name: string) => void;
  /** 面板中的会话一键切主视图（找茬四轮 D6）：收齐同名窗格再走接入链——
   * 此前 disabled+title「先关窗格」，切回主视图要两跳。 */
  onPromotePaneToMain: (name: string) => void;
  onRefreshTmux: () => void;
  /** tmux 面板（一标签多 tmux 会话）：「＋面板」把该会话并入本标签的格子网格 */
  onAddTmuxPane: (name: string) => void;
  /** tmux 会话大屏（监控墙）：只读快照网格入口（快接菜单顶部，仅 SSH+有 tmux 时渲染） */
  onOpenWall: () => void;
  /** 新建 tmux 会话：菜单内作曲行（开/输名/提交/取消），busy 期间提交钮禁用 */
  tmuxCreateOpen: boolean;
  tmuxCreateName: string;
  tmuxCreateErr: string | null;
  tmuxCreateBusy: boolean;
  /** 建好落在哪：主视图 attach（默认，旧行为）或直接开进面板窗格。面板目标是
   * 补断路——建好即接入主视图后，「＋面板」对主视图中的会话是禁用的（同一会话
   * 不做两路视图），此前无法把新会话直接放进面板 */
  tmuxCreateTarget: "main" | "panel";
  onTmuxCreateTarget: (v: "main" | "panel") => void;
  onTmuxCreateOpen: () => void;
  onTmuxCreateCancel: () => void;
  onTmuxCreateName: (v: string) => void;
  onTmuxCreateSubmit: () => void;

  /** 已在面板格子里的会话名（菜单标「面板中」，主视图切换与再并入均禁用） */
  paneNames: string[];
  /** 格数到顶（PANE_MAX）：「＋面板」禁用 */
  paneCapReached: boolean;
  /** 分屏中：「＋面板」禁用（面板与分屏互斥，先退出分屏） */
  splitActive: boolean;
  autoStacked: boolean;
  /** 同一主机的另一个标签正在看这个会话（快接菜单标「另一标签」；核心才是权威） */
  isViewedElsewhere?: (name: string) => boolean;
  /** 专注模式里工具栏整条隐藏，快接钮移到标签条渲染——此时这里不再重复挂载 */
  renderTmuxQuick?: boolean;
  /** 2.0 双态流式终端视图模式（经典 ⇄ 流式命令回合） */
  consoleMode?: "classic" | "stream";
  onToggleConsoleMode?: () => void;
  /** 2.0 显式启用/接入远端原生持久会话（仅 SSH 会话显示，绝不静默上传） */
  onOpenPersistent?: () => void;
  hookAgent?: { name: string; start?: string; hooks?: boolean };
  onHooks?: (start: string) => void;
  compact?: boolean;
  extendedKeys?: boolean;
  onExtendedKeys?: () => void;
  onProjects?: () => void;
  onDraft?: () => void;
  hasDraft?: boolean;
}

const filesBreakpoint = window.matchMedia("(max-width: 760px)");
function watchFilesBreakpoint(update: () => void) {
  filesBreakpoint.addEventListener("change", update);
  return () => filesBreakpoint.removeEventListener("change", update);
}

export function SessionToolbar({
  current, cwd, sid, keyHint, oscTitles,
  searchOpen, splitMenu, splitPanes, toolsOpen, toolsRef,
  dispatchRef, setSplitMenu, setToolsOpen, setRightPanel,
  exitSplit, rotateSplit, autoStacked,
  openSessionDetail, toggleSessionLog, requestCloseSession,
  broadcastArmed, openBroadcast, canForward,
  tmuxMenu, setTmuxMenu, tmuxMenuRef, onPickTmux, onRefreshTmux,
  onAddTmuxPane, onOpenWall, onPromotePaneToMain,
  tmuxCreateOpen, tmuxCreateName, tmuxCreateErr, tmuxCreateBusy,
  tmuxCreateTarget, onTmuxCreateTarget,
  onTmuxCreateOpen, onTmuxCreateCancel, onTmuxCreateName, onTmuxCreateSubmit,
  paneNames, paneCapReached, splitActive, isViewedElsewhere, renderTmuxQuick = true,
  compact = false, consoleMode = "classic", onToggleConsoleMode, onOpenPersistent, hookAgent, onHooks, extendedKeys, onExtendedKeys, onProjects, onDraft, hasDraft,
}: SessionToolbarProps) {
  // 工具菜单开合的收口（原内联 setToolsOpen(false) 同款）
  const closeTools = () => setToolsOpen(false);
  const draftInMenu = compact && !hasDraft && !hookAgent;
  // 「远程文件」是窄屏补位：<760px 右缘竖栏（rb-rail）整条隐藏，文件面板必须另有
  // 入口；宽屏（桌面、平板与手机横屏）rb-files 常驻，菜单里再放一项就回到用户反馈
  // 过的「入口重复」。只按宽度判、与 rail 的媒体查询同断点——此前还叠了
  // isMobilePlatform()，移动端宽屏/平板因此同时出现两个入口。
  const showFilesEntry = useSyncExternalStore(watchFilesBreakpoint, () => filesBreakpoint.matches);
  return (
    <div className="session-toolbar">
      <div className="st-ident" title={[current.host_name, oscTitles[sid!], cwd].filter(Boolean).join(" · ")}>
        <span className="st-title mono" title={`${current.host_name} · ${sid!.slice(0, 12)}`}>
          {current.host_name}
          {oscTitles[sid!] ? ` · 「${oscTitles[sid!]}」` : ""}
        </span>
        {current.state === "Connected" && current.persistent_read_only ? (
          <span className="mono st-state warn st-observe" data-testid="toolbar-observe-badge"
            title={t("另一设备正在控制此会话，当前实时同步画面，输入已锁定")}>
            <IconEye size={12} />{t("观察中")}
          </span>
        ) : (
          <span className={"mono st-state " + stateLabel(current.state).cls}
            title={current.state === "Reconfirming" ? reconfirmNote() : undefined}>{stateLabel(current.state).text}</span>
        )}
      </div>
      <div className="st-path">
        {cwd && !splitPanes && consoleMode === "classic" && current.state === "Connected" && (
          <span className="st-path-label" title={cwd}><IconFolder size={13} /><bdi className="mono">{cwd}</bdi></span>
        )}
      </div>
      {onDraft && !draftInMenu && (
        <button type="button" className="ghost st-mode-toggle draft-trigger"
          data-testid="draft-open" data-filled={hasDraft || undefined} data-tool-hint=""
          aria-label={hasDraft ? t("继续编辑草稿") : t("草稿板")} onClick={onDraft}>
          <IconPencil size={15} /><span>{t("草稿")}</span>
        </button>
      )}
      {sid && current.kind === "ssh" && onOpenPersistent && !splitPanes && (
        <button
          type="button"
          className={"ghost st-mode-toggle" + (current.persistent ? " ts-open" : "")}
          data-testid="persistent-enable-btn"
          data-tool-hint="" aria-label={t("持久会话")}
          onClick={onOpenPersistent}
        ><IconPersistent size={16} /><span>{t("持久会话")}</span></button>
      )}
      {sid && onToggleConsoleMode && !splitPanes && (
        <div className="st-modes" role="group" aria-label={t("终端视图")}>
          {(["classic", "stream"] as const).map((mode) => {
            const active = mode === consoleMode;
            if (compact && active) return null;
            const label = mode === "stream" ? t("流式视图") : t("经典终端");
            return (
              <button key={mode} type="button" className="ghost"
                data-testid={active ? "console-mode-active" : "console-mode-toggle"}
                aria-pressed={compact ? undefined : active} aria-label={label} data-tool-hint=""
                onClick={active ? undefined : onToggleConsoleMode}>
                {mode === "stream" ? <IconBlocks size={14} /> : <IconTerminal size={14} />}
                <span>{label}</span>
              </button>
            );
          })}
        </div>
      )}
      {sid && !compact && (
        <button
          className={"ghost icon-btn" + (searchOpen ? " ts-open" : "")}
          data-tool-hint="" data-shortcut={keyHint("search")}
          aria-label={t("搜索终端内容")}
          onClick={() => dispatchRef.current({ id: "search" })}
        ><IconSearch size={15} /></button>
      )}
      <button
        className={"ghost icon-btn" + (splitMenu ? " ts-open" : "")}
        title={splitPanes ? t("退出分屏（{0}；会话保留不断开）", keyHint("split-toggle")) : t("分屏（{0}）：在右侧/下侧显示已有会话（方向可在菜单选择）", keyHint("split-toggle"))}
        aria-haspopup={splitPanes ? undefined : "menu"}
        aria-expanded={splitPanes ? undefined : splitMenu}
        aria-pressed={!!splitPanes}
        onClick={() => {
          if (splitPanes) { void exitSplit(); return; }
          setSplitMenu((v) => !v);
        }}
      ><IconSplit size={15} /></button>
      {splitPanes && !autoStacked && !splitPanes.maximized && (
        <button type="button" className="ghost icon-btn" data-testid="split-rotate"
          title={t("改为{0}分屏", splitPanes.dir === "lr" ? t("上下") : t("左右"))}
          aria-label={t("改为{0}分屏", splitPanes.dir === "lr" ? t("上下") : t("左右"))}
          onClick={rotateSplit}>
          <span className={splitPanes.dir === "lr" ? "split-icon-tb" : "split-icon-lr"}><IconSplit size={15} /></span>
        </button>
      )}
      {/* tmux 快接钮（恢复现场轮加映）：主动接入的唯一常驻入口——断线横幅只在
          最疼时刻出现，⌘K 要会背；这里给鼠标流一枚看得见的钮。仅 SSH 且探测到
          tmux 才渲染（无 tmux 的主机一个像素都不多）；点开重探清单防陈旧。
          专注模式下会话工具栏整条隐藏，快接钮移到标签条由 App 直接挂载，
          这里用 renderTmuxQuick=false 避免同一状态渲染两份菜单。 */}
      {renderTmuxQuick && (
        <TmuxQuick
          current={current} sid={sid}
          tmuxMenu={tmuxMenu} setTmuxMenu={setTmuxMenu} tmuxMenuRef={tmuxMenuRef}
          onRefreshTmux={onRefreshTmux} onPickTmux={onPickTmux}
          onPromotePaneToMain={onPromotePaneToMain} onAddTmuxPane={onAddTmuxPane}
          onOpenWall={onOpenWall}
          tmuxCreateOpen={tmuxCreateOpen} tmuxCreateName={tmuxCreateName}
          tmuxCreateErr={tmuxCreateErr} tmuxCreateBusy={tmuxCreateBusy}
          tmuxCreateTarget={tmuxCreateTarget} onTmuxCreateTarget={onTmuxCreateTarget}
          onTmuxCreateOpen={onTmuxCreateOpen} onTmuxCreateCancel={onTmuxCreateCancel}
          onTmuxCreateName={onTmuxCreateName} onTmuxCreateSubmit={onTmuxCreateSubmit}
          paneNames={paneNames} paneCapReached={paneCapReached} splitActive={splitActive}
          isViewedElsewhere={isViewedElsewhere}
        />
      )}
      {/* 协作/文件按钮下线（用户反馈：入口重复——右缘 rb-rail 的 rb-collab/rb-files
          是常驻入口、⌘K 也有委托项；工具栏只留 tmux/搜索/分屏/工具）。 */}
      <div className="st-tools" ref={toolsRef}>
        <button className="ghost st-more" data-tool-hint="" aria-label={t("工具")} aria-haspopup="menu" aria-expanded={toolsOpen}
          onClick={() => setToolsOpen(!toolsOpen)}><span>{t("工具")}<IconChevronDown size={12} /></span><IconMore size={17} /></button>
        {toolsOpen && (
          <div className="tools-menu session-tools-menu" role="menu" ref={clampIntoView}>
            {/* 「连接工具」菜单只放连接详情、远程文件、端口转发、广播、日志开关、
                命令块、活动记录、关闭会话；协作走右缘 rb-rail（桌面）——文件只在
                窄屏出现（<760px 右缘竖栏整条隐藏，否则手机上没有入口；宽屏桌面
                rb-files 常驻，再放一项就是用户反馈过的重复入口） */}
            {compact && sid && <button role="menuitem" data-testid="tools-search" aria-label={t("搜索终端内容")}
              onClick={() => { closeTools(); dispatchRef.current({ id: "search" }); }}><IconSearch size={15}/>{t("搜索终端内容")}<kbd>{keyHint("search")}</kbd></button>}
            {draftInMenu && onDraft && <button role="menuitem" data-testid="draft-open"
              onClick={() => { closeTools(); onDraft(); }}><IconPencil size={15}/>{t("草稿板")}</button>}
            {hookAgent?.start && onHooks && <button role="menuitemcheckbox" aria-checked={!!hookAgent.hooks}
              data-testid="tools-hooks" title={t("仅本次运行，需自行配置工具通过 OSC 报告状态。不会自动审批。")}
              onClick={() => { closeTools(); onHooks(hookAgent.start!); }}><IconInfo size={15} />
              {hookAgent.hooks ? t("停用 {0} 状态提醒", hookAgent.name) : t("接收 {0} 状态提醒", hookAgent.name)}
            </button>}
            {onExtendedKeys && <button role="menuitemcheckbox" aria-checked={extendedKeys}
              data-testid="tools-extended-keys" title={t("在启动工具前开启。仅支持协商的工具能区分 Shift+Enter 与回车。")}
              onClick={() => { closeTools(); onExtendedKeys(); }}><IconReturnKey size={15} />
              {extendedKeys ? t("关闭扩展键盘") : t("扩展键盘（实验）")}
            </button>}
            {onProjects && <button role="menuitem" data-testid="tools-projects"
              onClick={() => { closeTools(); onProjects(); }}><IconFolder size={15} />{t("项目收藏")}</button>}
            <button role="menuitem" data-testid="tools-conn-detail" onClick={() => { closeTools(); void openSessionDetail(current); }}><IconInfo size={15} />{t("连接详情…")}</button>
            {showFilesEntry && (
              <button role="menuitem" data-testid="tools-files" onClick={() => { setRightPanel("files"); closeTools(); }}><IconFolder size={15} />{t("远程文件")}</button>
            )}
            {canForward && <button role="menuitem" onClick={() => { setRightPanel("forwards"); closeTools(); }}><IconRoute size={15} />{t("端口转发")}</button>}
            {/* P2-a 广播输入：浮层锚在状态栏右下（勾选目标、显示各会话状态） */}
            <button role="menuitem" data-testid="tools-broadcast" onClick={() => { closeTools(); openBroadcast(); }}><IconKeyboard size={15} />{t("广播输入…")}{broadcastArmed > 0 ? `（${broadcastArmed}）` : ""}</button>
            {/* 十八轮：会话日志开关（工具菜单与标签右键同源同义） */}
            <button role="menuitem" data-testid="tools-session-log" onClick={() => { closeTools(); void toggleSessionLog(current); }}><IconFile size={15} />{current.logging ? t("停止记录会话日志") : t("记录会话日志")}</button>
            <button role="menuitem" data-testid="tools-blocks" onClick={() => { setRightPanel("blocks"); closeTools(); }}><IconBlocks size={15} />{t("命令块")}</button>
            {/* 按钮美化轮：破坏性动作与上面的查看/开关类动作隔开（右键菜单同款分隔线） */}
            <div className="ctx-menu-sep" role="separator" />
            <button role="menuitem" className="tm-danger" onClick={() => { closeTools(); requestCloseSession(current); }}><IconX size={15} />{t("关闭会话…")}</button>
          </div>
        )}
      </div>
    </div>
  );
}
