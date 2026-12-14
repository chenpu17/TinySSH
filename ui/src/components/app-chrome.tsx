// 应用壳层组件（从 App.tsx 拆出，零语义变更）：Titlebar / ActivityRail / StatusBar

import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { inTauri } from "../adapter/bridge";
import type { Host, SessionInfo, UpdateCheck } from "../adapter/wire";
import { isMacPlatform, isWindowsPlatform } from "../actions";
import { APP_VERSION, type SettingsCat } from "../app-data";
import { formatBinding, type Binding, type KeyActionId } from "../keymap";
import { IconBlocks, IconDownload, IconGauge, IconRoute, IconServer, IconSliders, IconTerminal, IconZap } from "../icons";
import { MetricsBar } from "../metrics";
import { WinControls } from "./window-controls";
import { t } from "../i18n";

const desktop = window.matchMedia("(min-width: 960px) and (pointer: fine)");
const subscribe = (update: () => void) => {
  desktop.addEventListener("change", update);
  return () => desktop.removeEventListener("change", update);
};
export function useDesktopLayout() {
  return useSyncExternalStore(subscribe, () => desktop.matches);
}

export function Titlebar({
  children,
  appVersion,
  updateInfo,
  openExternal,
  onOpenAbout,
}: {
  children?: ReactNode;
  appVersion: string | null;
  updateInfo: UpdateCheck | null;
  openExternal: (url: string) => void;
  onOpenAbout: () => void;
}) {
  const gapRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const gap = gapRef.current!;
    const shell = gap.closest<HTMLElement>(".app-shell")!;
    // 标签和标题栏分属两棵布局树。按中间可拖动区测量，兼容长版本号、更新提示和系统按钮。
    const measure = () => {
      const rect = gap.getBoundingClientRect();
      if (!rect.width) return;
      shell.style.setProperty("--title-start", Math.ceil(rect.left) + "px");
      shell.style.setProperty("--title-end", Math.ceil(shell.clientWidth - rect.right) + "px");
    };
    const observer = new ResizeObserver(measure);
    observer.observe(gap);
    observer.observe(shell);
    measure();
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!inTauri || (!isMacPlatform() && !isWindowsPlatform())) return;
    const root = document.documentElement;
    const update = () => root.toggleAttribute("data-window-inactive", !document.hasFocus());
    update();
    window.addEventListener("blur", update);
    window.addEventListener("focus", update);
    return () => {
      window.removeEventListener("blur", update);
      window.removeEventListener("focus", update);
      root.removeAttribute("data-window-inactive");
    };
  }, []);
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="tb-left" data-tauri-drag-region>
        <span className="app-symbol" aria-hidden="true"><IconTerminal size={16} /></span>
        <span className="app-title" data-tauri-drag-region>TinySSH</span>
        <span className="ver-tag" data-tauri-drag-region
          title={t("TinySSH v{0}——编译时间见 设置 → 关于", appVersion ?? APP_VERSION)}>
          v{appVersion ?? APP_VERSION}
        </span>
      </div>
      {children}
      <span ref={gapRef} className="tb-drag" data-tauri-drag-region />
      <div className="tb-right">
        {updateInfo?.hasUpdate && updateInfo.latest && (
          <button className="update-badge" data-testid="update-badge"
            title={t("新版本 v{0} 可用——点击打开发布页", updateInfo.latest)}
            onClick={() => {
              if (updateInfo.url) openExternal(updateInfo.url);
              else onOpenAbout();
            }}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="6.4" stroke="currentColor" strokeWidth="1.5" />
              <path d="M8 11.4V5.4M5.6 7.8 8 5.4l2.4 2.4" stroke="currentColor"
                strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>v{updateInfo.latest}</span>
          </button>
        )}
      </div>
      {inTauri && isWindowsPlatform() && <WinControls />}
    </header>
  );
}

export function ActivityRail({
  settingsDocked,
  hostbarOpen,
  toggleHostbar,
  keymap,
  monitorOpen,
  toggleMonitor,
  monGeneral,
  monNpu,
  showSettings,
  onOpenSettings,
}: {
  settingsDocked: boolean;
  hostbarOpen: boolean;
  toggleHostbar: (open: boolean) => void;
  keymap: Record<KeyActionId, Binding>;
  monitorOpen: boolean;
  toggleMonitor: (open: boolean) => void;
  monGeneral: boolean;
  monNpu: boolean;
  showSettings: boolean;
  onOpenSettings: () => void;
}) {
  return (
    <nav className="actrail" data-testid="actrail" aria-label={t("侧栏视图")}>
      <button className={"rail-btn" + (hostbarOpen ? " ts-open" : "")} data-testid="rail-hosts"
        title={hostbarOpen ? t("收起主机栏（{0}）", formatBinding(keymap.hostbar, isMacPlatform())) : t("展开主机栏（{0}）", formatBinding(keymap.hostbar, isMacPlatform()))}
        aria-label={hostbarOpen ? t("收起主机栏") : t("展开主机栏")} aria-pressed={hostbarOpen} onClick={() => toggleHostbar(!hostbarOpen)}>
        <IconServer size={17} />
      </button>
      <button className={"rail-btn" + (monitorOpen ? " ts-open" : "")} data-testid="rail-monitor"
        title={t("资源监控大屏：多服务器 CPU/内存/网络 与 Ascend NPU{0}", monGeneral || monNpu ? t("（后台采集中）") : "")} aria-label={t("资源监控大屏")} aria-pressed={monitorOpen}
        onClick={() => toggleMonitor(!monitorOpen)}>
        <IconGauge size={17} />
        {(monGeneral || monNpu) && <span className="rail-live" data-testid="rail-monitor-live" aria-hidden="true" />}
      </button>
      {!settingsDocked && <button className={"rail-btn rail-tail" + (showSettings ? " ts-open" : "")} data-testid="rail-settings"
        title={t("设置（外观 / 终端 / 凭据）")} aria-label={t("设置")}
        onClick={onOpenSettings}>
        <IconSliders size={17} />
      </button>}
    </nav>
  );
}

export function StatusBar({
  collapsed,
  desktopLayout,
  sbLeft,
  sid,
  current,
  hosts,
  focusMode,
  broadcastTargetsCount,
  broadcastOpen,
  setBroadcastOpen,
  rightPanel,
  setRightPanel,
  blocksCount,
  remoteOpen,
  forwardsCount,
  queueOpen,
  setQueueOpen,
  awaitingTransfers,
  runningTransfers,
}: {
  collapsed: boolean;
  desktopLayout: boolean;
  sbLeft: string;
  sid: string | null;
  current: SessionInfo | undefined;
  hosts: Host[];
  focusMode: boolean;
  broadcastTargetsCount: number;
  broadcastOpen: boolean;
  setBroadcastOpen: (v: boolean) => void;
  rightPanel: null | "files" | "forwards" | "blocks";
  setRightPanel: (v: null | "files" | "forwards" | "blocks") => void;
  blocksCount: number;
  remoteOpen: boolean;
  forwardsCount: number;
  queueOpen: boolean;
  setQueueOpen: (v: boolean) => void;
  awaitingTransfers: number;
  runningTransfers: number;
}) {
  return (
    <footer className="statusbar" hidden={collapsed}>
      <span className="mono sb-left">{sbLeft}</span>
      {sid && current && <span className="sb-div" aria-hidden="true" />}
      {sid && current && (
        <MetricsBar
          key={sid}
          sid={sid}
          kind={current.kind}
          user={hosts.find((h) => h.id === current.host_id)?.username}
          hostName={current.host_name}
          focusMode={focusMode}
        />
      )}
      <span className="sb-right">
        <button className={"sb-btn" + (broadcastTargetsCount > 0 ? " ts-open" : "")} data-testid="sb-broadcast" title={t("广播输入：同一键入同时发到勾选的会话（点开选择目标）")} aria-pressed={broadcastOpen}
          onClick={() => setBroadcastOpen(!broadcastOpen)}>
          {desktopLayout && <IconZap size={13} />}{t("广播")} <b>{broadcastTargetsCount > 0 ? broadcastTargetsCount : ""}</b></button>
        <button className={"sb-btn" + (rightPanel === "blocks" ? " ts-open" : "")} data-testid="sb-blocks" title={t("命令块：最近命令时间线（shell 集成 OSC 133）")} aria-pressed={rightPanel === "blocks"}
          onClick={() => setRightPanel(rightPanel === "blocks" ? null : "blocks")}>
          {desktopLayout && <IconBlocks size={13} />}
          <span data-testid={desktopLayout ? "rb-blocks" : undefined}>{desktopLayout ? t("命令块") : t("块")} <b>{blocksCount > 0 ? blocksCount : ""}</b></span>
        </button>
        {remoteOpen && <button className={"sb-btn" + (rightPanel === "forwards" ? " ts-open" : "")}
          data-testid={desktopLayout ? "rb-forwards" : undefined} aria-pressed={rightPanel === "forwards"}
          title={t("端口转发")} onClick={() => setRightPanel(rightPanel === "forwards" ? null : "forwards")}>
          {desktopLayout && <IconRoute size={13} />}{t("转发")} <b>{forwardsCount || (desktopLayout ? "" : 0)}</b></button>}
        <button className={"sb-btn" + (queueOpen ? " ts-open" : "") + (awaitingTransfers > 0 ? " attn" : "")} data-testid="sb-transfer" title={t("传输队列（底部抽屉；冲突待裁决时自动展开并高亮计数）")} aria-pressed={queueOpen}
          onClick={() => setQueueOpen(!queueOpen)}>
          {desktopLayout && <IconDownload size={13} />}{t("传输")} <b>{runningTransfers || (desktopLayout ? "" : 0)}</b>
          {!desktopLayout && (queueOpen ? "⌃" : "⌄")}</button>
      </span>
    </footer>
  );
}
export type { SettingsCat };
