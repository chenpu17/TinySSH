// SFTP 面板（App.tsx 拆分③）：远端文件浏览卡、传输队列抽屉、文件动作菜单三块，
// 从 App.tsx 原样出仓——浏览状态（路径/历史/选择/排序/筛选）、传输任务与冲突
// 裁决、菜单开合全部留在宿主，本文件只收 props 呈现，零语义变更。
// （#29 新增的两块内联编辑态例外：文件菜单里的重命名、导航行下的新建文件夹输入行
// ——开合与半截输入是即时 UI 态，随所在组件卸载即丢，不进宿主。）
import { useEffect, useRef, useState } from "react";
import { invoke, inTauri } from "../adapter/bridge";
import * as clipboard from "@tauri-apps/plugin-clipboard-manager";
import type { CollisionDecision, DirEntryS } from "../adapter/wire";
import { fmtBytes, dateLocale, isImeComposing, friendlyError, type TransferCard } from "../app-data";
import { t } from "../i18n";
import { isMobilePlatform } from "../platform";
import { clampIntoView } from "./ctx-menus";
import { useLongPress } from "../touch";
import { joinPath, parentPath, pathBreadcrumbs, pathIsRoot, pathSeparator } from "../path-utils";
import {
  IconChevronLeft, IconChevronRight, IconFolderUp, IconCopy, IconDownload, IconFile, IconSearch, IconX,
  IconFolder, IconFolderPlus, IconSave, IconPencil, IconRefresh, IconLocateFixed, IconTrash, IconUpload,
} from "../icons";

// 传输抽屉最多渲染的行数（五轮架构）：超出只显示最近 N 条并如实声明省略数。
const XFER_ROWS_SHOWN = 120;

/** #44：在途传输的百分比——总量未知（null/0）时返回 null（如实不给假进度）。
 *  完成态不靠它（bytes 与 total 相等不代表提交完成，见 committing 文案）。 */
function xferPct(c: TransferCard): number | null {
  if (c.total == null || c.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round(((c.bytes ?? 0) / c.total) * 100)));
}

// 复制文本到剪贴板（#29 文件管理）：Tauri 走插件，浏览器走 navigator.clipboard；
// 非安全上下文无 clipboard API 时如实 reject（调用方提示「复制失败」，不谎报已复制）。
function copyText(text: string): Promise<void> {
  if (inTauri) return clipboard.writeText(text);
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  return Promise.reject(new Error("clipboard unavailable"));
}

interface FilesPanelProps {
  sid: string | null;
  cwd: string | null;
  /** 当前会话是否可操作；false=已断开——列表是断线前快照，要明说而不是让用户点空 */
  connected?: boolean;
  recoveryShown?: boolean;
  sftpWrapRef: { current: HTMLDivElement | null };
  sftpCrumbsRef: { current: HTMLDivElement | null };
  sftpListRef: { current: HTMLDivElement | null };
  sftpAnchorRef: { current: string | null };
  /** 当前目录的即时值（新建文件夹提交与重列时读，不用渲染时闭包里的旧路径） */
  sftpPathRef: { current: string };
  /** 新建文件夹成功/失败的提示（与文件动作菜单同一出口） */
  pushToast: (kind: "ok" | "err" | "info", text: string) => void;
  sftpPath: string;
  sftpPathInput: string;
  sftpEntries: DirEntryS[] | null;
  sftpLoading: boolean;
  sftpErr: string | null;
  sftpSel: Set<string>;
  sftpHist: string[];
  sftpFwd: string[];
  sftpCursor: number;
  setSftpCursorName: (name: string) => void;
  sftpEditPath: boolean;
  sftpFilter: string;
  sftpShowHidden: boolean;
  sftpSaveAs: boolean;
  sftpSort: { key: "name" | "size" | "mtime"; dir: 1 | -1 };
  sftpShown: DirEntryS[];
  sftpListW: number;
  byPathOpen: boolean;
  downloadPath: string;
  setSftpSel: (v: Set<string>) => void;
  setSftpEditPath: (v: boolean) => void;
  setSftpPathInput: (v: string) => void;
  setSftpFilter: (v: string) => void;
  setDownloadPath: (v: string) => void;
  setByPathOpen: (v: boolean) => void;
  // 这三个在 JSX 里传 updater 函数，须用全型 setter
  setShowHidden: React.Dispatch<React.SetStateAction<boolean>>;
  setSftpSaveAs: React.Dispatch<React.SetStateAction<boolean>>;
  setSftpSort: React.Dispatch<React.SetStateAction<{ key: "name" | "size" | "mtime"; dir: 1 | -1 }>>;
  sftpGoBack: () => Promise<void>;
  sftpGoFwd: () => Promise<void>;
  navigateTo: (p: string) => Promise<boolean>;
  loadDir: (p: string) => Promise<boolean>;
  pickAndUpload: () => Promise<void>;
  startDownload: () => Promise<void>;
  sftpListKey: (ev: React.KeyboardEvent) => void;
  sftpRowClick: (e: DirEntryS, idx: number, ev: React.MouseEvent) => void;
  sftpActivate: (e: DirEntryS, at?: { x: number; y: number }) => void;
  sftpDownloadSelected: () => Promise<void>;
  downloadRemote: (rp: string, opts?: { saveAs?: boolean }) => Promise<void>;
  /** #29：右键任意条目（含目录）开动作菜单——重命名/删除对目录同样可用 */
  sftpContextMenu: (e: DirEntryS, ev: React.MouseEvent | React.PointerEvent) => void;
}

export function FilesPanel({
  sid, cwd, connected = true, recoveryShown, sftpWrapRef, sftpCrumbsRef, sftpListRef, sftpAnchorRef, sftpPathRef, pushToast,
  sftpPath, sftpPathInput, sftpEntries, sftpLoading, sftpErr, sftpSel,
  sftpHist, sftpFwd, sftpCursor, setSftpCursorName, sftpEditPath, sftpFilter, sftpShowHidden,
  sftpSaveAs, sftpSort, sftpShown, sftpListW, byPathOpen, downloadPath,
  setSftpSel, setSftpEditPath, setSftpPathInput, setSftpFilter, setDownloadPath,
  setByPathOpen, setShowHidden, setSftpSaveAs, setSftpSort,
  sftpGoBack, sftpGoFwd, navigateTo, loadDir, pickAndUpload, startDownload,
  sftpListKey, sftpRowClick, sftpActivate, sftpDownloadSelected, downloadRemote,
  sftpContextMenu,
}: FilesPanelProps) {
  // 触屏长按文件行 → 文件动作菜单（桌面右键的移动端等价物；下载钮等子控件除外）
  const rowLongPress = useLongPress();
  const filterRef = useRef<HTMLInputElement>(null);
  const editPathRef = useRef<HTMLButtonElement>(null);
  const hiddenSelected = sftpSel.size && !sftpLoading
    ? sftpSel.size - sftpShown.reduce((count, row) => count + Number(sftpSel.has(row.name)), 0) : 0;
  // #29 新建文件夹输入行的开合态（面板卸载即复位）；换会话就收起——这一行始终作用
  // 于「当前会话的当前目录」，不跨会话保留半截输入
  const [mkdirOpen, setMkdirOpen] = useState(false);
  useEffect(() => { setMkdirOpen(false); }, [sid]);
  return (
          <div className="section sftp-browser" ref={sftpWrapRef}>
            <h4>{t("远程文件")}</h4>
            {sid && !connected && !recoveryShown && (
              <div className="notice-bar err" role="status" data-testid="sftp-disconnected">
                {t("会话已断开——下面是断开前加载的目录快照；重连后再刷新或操作。")}
              </div>
            )}
            {!sid ? (
              <div className="side-quiet">{t("连接会话后可浏览远端目录；文件拖进窗口即上传到正在浏览的目录。")}</div>
            ) : (
              <>
                <fieldset className="row sftp-nav" disabled={!connected}>
                  <button className="ghost" data-tool-hint={t("返回上一位置")} aria-label={t("返回")} disabled={!sftpHist.length || sftpLoading}
                    onClick={() => void sftpGoBack()}><IconChevronLeft size={13} /></button>
                  <button className="ghost" data-tool-hint="" aria-label={t("前进")} disabled={!sftpFwd.length || sftpLoading}
                    onClick={() => void sftpGoFwd()}><IconChevronRight size={13} /></button>
                  <button className="ghost" data-tool-hint={t("上一级目录")} aria-label={t("上一级")}
                    disabled={!sftpPath || pathIsRoot(sftpPath)}
                    onClick={() => {
                      const p = parentPath(sftpPath);
                      if (p) void navigateTo(p);
                    }}
                  ><IconFolderUp size={13} /></button>
                  <button className="ghost" data-tool-hint={t("刷新当前目录")} aria-label={t("刷新")}
                    disabled={!sftpPath || sftpLoading} onClick={() => void loadDir(sftpPath)}
                  ><IconRefresh size={13} /></button>
                  <button className="ghost" title={t("定位到终端目录（显式定位；不执行 cd，不自动跟随 shell）")} aria-label={t("定位到终端目录")}
                    disabled={!cwd || sftpPath === cwd}
                    onClick={() => cwd && void navigateTo(cwd)}
                  ><IconLocateFixed size={13} /></button>
                  <span className="sftp-divider" aria-hidden="true" />
                  <button className={"ghost" + (mkdirOpen ? " ts-open" : "")} title={t("新建文件夹（在当前目录；同名条目已存在会被拒绝，不覆盖）")} aria-label={t("新建文件夹")}
                    data-testid="sftp-mkdir-btn" aria-pressed={mkdirOpen}
                    disabled={!sftpPath || sftpLoading}
                    onClick={() => setMkdirOpen((v) => !v)}
                  ><IconFolderPlus size={13} /></button>
                  <button className="ghost"
                    title={isMobilePlatform()
                      ? t("移动端暂不支持从系统文件选择器上传")
                      : t("上传本地文件到当前目录（原生文件选择器，可多选）")}
                    aria-label={t("上传")}
                    data-testid="sftp-upload-btn"
                    disabled={isMobilePlatform() || !sftpPath || sftpLoading}
                    onClick={() => void pickAndUpload()}
                  ><IconUpload size={13} /></button>
                  <button className={"ghost" + (byPathOpen ? " ts-open" : "")} data-tool-hint="" aria-label={t("按路径下载")}
                    data-testid="sftp-by-path-btn" aria-pressed={byPathOpen}
                    onClick={() => setByPathOpen(!byPathOpen)}
                  ><IconDownload size={13} /></button>
                </fieldset>
                <div className="sftp-address" inert={!connected}>
                {sftpEditPath ? (
                  <div className="row sftp-path">
                    <input
                      className="mono" autoFocus data-testid="sftp-path-input" aria-label={t("编辑路径框")} spellCheck={false}
                      onFocus={(event) => event.currentTarget.select()}
                      placeholder={t("远端目录（绝对路径，回车进入）")}
                      value={sftpPathInput}
                      onChange={(e) => setSftpPathInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (isImeComposing(e)) return;
                        if (e.key === "Enter") void navigateTo(sftpPathInput).then((ok) => { if (ok) setSftpEditPath(false); });
                        else if (e.key === "Escape") {
                          e.stopPropagation();
                          setSftpEditPath(false);
                          setSftpPathInput(sftpPath);
                          editPathRef.current?.focus({ preventScroll: true });
                        }
                      }}
                    />
                  </div>
                ) : (
                  <div className="sftp-crumbs" data-testid="sftp-crumbs" ref={sftpCrumbsRef} title={sftpPath || undefined}>
                    {sftpPath ? (() => {
                      const segs = pathBreadcrumbs(sftpPath);
                      const sep = pathSeparator(sftpPath);
                      return segs.map((s, i) => (
                        <span key={s.path} className="sftp-crumb-seg">
                          {i > 0 && !(i === 1 && sep === "/") && <span className="dim">{sep}</span>}
                          {i < segs.length - 1 ? (
                            <button className="sftp-crumb" title={t("进入 {0}", s.path)} onClick={() => void navigateTo(s.path)}>{s.label}</button>
                          ) : (
                            <span className="sftp-crumb cur" aria-current="location">{s.label}</span>
                          )}
                        </span>
                      ));
                    })() : <span className="dim">{t("未浏览——点「定位到终端目录」或 ✎ 输入绝对路径")}</span>}
                  </div>
                )}
                  <button className={"ghost icon-btn" + (sftpEditPath ? " ts-open" : "")} data-tool-hint={sftpEditPath ? t("切换为面包屑") : t("编辑路径框")}
                    ref={editPathRef} aria-label={t("切换路径输入")} aria-pressed={sftpEditPath}
                    onClick={() => { if (sftpEditPath) setSftpEditPath(false); else { setSftpPathInput(sftpPath); setSftpEditPath(true); } }}
                  >{sftpEditPath ? <IconX size={15} /> : <IconPencil size={14} />}</button>
                </div>
                <div className="row sftp-tools">
                  <div className="sftp-search">
                    <IconSearch size={13} />
                    <input ref={filterRef} className="sftp-filter" placeholder={t("筛选名称")} aria-label={t("按名称筛选")}
                      onKeyDown={ev => {
                        if (isImeComposing(ev)) return;
                        if (ev.key === "Escape" && sftpFilter) {
                          ev.stopPropagation();
                          ev.preventDefault();
                          setSftpFilter("");
                        } else if (ev.key === "ArrowDown" && sftpShown.length && sftpListRef.current) {
                          ev.preventDefault();
                          const name = sftpShown[0].name;
                          setSftpCursorName(name);
                          sftpAnchorRef.current = name;
                          sftpListRef.current.focus({ preventScroll: true });
                        }
                      }}
                      spellCheck={false} value={sftpFilter} onChange={(e) => setSftpFilter(e.target.value)} />
                    {sftpFilter && <button className="ghost icon-btn" title={t("清空搜索")} aria-label={t("清空搜索")}
                      onClick={() => { setSftpFilter(""); filterRef.current?.focus(); }}><IconX size={13} /></button>}
                  </div>
                  <button className={"ghost" + (sftpShowHidden ? " ts-open" : "")} aria-pressed={sftpShowHidden}
                    title={t("显示隐藏项（Windows 隐藏属性或 . 开头）")} onClick={() => setShowHidden((v) => !v)}>{t("隐藏项")}</button>
                  <button className={"ghost" + (sftpSaveAs ? " ts-open" : "")} aria-pressed={sftpSaveAs}
                    data-testid="sftp-saveas-toggle"
                    title={t("另存为模式：下载时弹出对话框选位置（行内下载、路径下载、菜单「下载」逐文件弹；下载所选多选只弹一次目录选择器，全部落同一目录；右键「另存为…」不受影响）")}
                    onClick={() => setSftpSaveAs((v) => !v)}>{t("另存为")}</button>
                </div>
                <div className="sftp-tools sftp-columns" role="group" aria-label={t("排序")}>
                  {([["name", "名称"], ["size", "大小"], ["mtime", "时间"]] as const).map(([k, label]) => (
                    <button key={k} className={"ghost" + (sftpSort.key === k ? " ts-open" : "")} aria-pressed={sftpSort.key === k}
                      title={sftpSort.key === k
                        ? (sftpSort.dir === 1 ? t("按{0}排序（当前升序，点击改降序）", t(label)) : t("按{0}排序（当前降序，点击改升序）", t(label)))
                        : t("按{0}排序", t(label))}
                      onClick={() => setSftpSort((s) => (s.key === k ? { key: k, dir: s.dir === 1 ? -1 : 1 } : { key: k, dir: 1 }))}
                    >{t(label)}{sftpSort.key === k ? (sftpSort.dir === 1 ? "↑" : "↓") : ""}</button>
                  ))}
                </div>
                {byPathOpen && (
                  <div className="row xfer-input" inert={!connected}>
                    <input
                      placeholder={t("下载远端文件（绝对路径，回车或点「下载」）")}
                      value={downloadPath}
                      onChange={(e) => setDownloadPath(e.target.value)}
                      onKeyDown={(e) => { if (isImeComposing(e)) return; if (e.key === "Enter") void startDownload(); }}
                    />
                    <button disabled={!sid || !downloadPath.trim()} onClick={() => void startDownload()}>{t("下载")}</button>
                  </div>
                )}
                {mkdirOpen && sid && (
                  <SftpMkdirRow sid={sid} sftpPathRef={sftpPathRef} sftpListRef={sftpListRef}
                    connected={connected} loading={sftpLoading} onClose={() => setMkdirOpen(false)}
                    loadDir={loadDir} pushToast={pushToast} />
                )}
                {sftpErr && <div className="err" style={{ marginTop: 6 }}>✕ {sftpErr}</div>}
                {sftpLoading && (
                  <div className="sftp-list" aria-busy="true">
                    {[0, 1, 2].map((i) => <div className="skeleton sftp-sk" key={i} style={{ width: `${90 - i * 18}%`, height: 18 }} />)}
                  </div>
                )}
                {/* 列目录失败时 sftpEntries 可能是空数组——别把错误同时说成「空目录」 */}
                {!sftpLoading && !sftpErr && sftpEntries && sftpEntries.length === 0 && (
                  <div className="side-quiet">{t("空目录。")}</div>
                )}
                {!sftpLoading && sftpEntries && sftpEntries.length > 0 && sftpShown.length === 0 && (
                  <div className="side-quiet">{t("无匹配项（名称筛选或隐藏项过滤）。")}</div>
                )}
                {!sftpLoading && sftpEntries && sftpEntries.length >= 5000 && (
                  // 与后端 SFTP_LIST_CAP 同值：大目录截断如实提示（数据盘/CI 产物
                  // 几万条目曾全量渲染秒级冻结）
                  <div className="side-quiet">{t("目录过大，仅显示前 5000 项——用名称筛选或进入子目录。")}</div>
                )}
                {!sftpLoading && sftpShown.length > 0 && (
                  <div
                    className={"sftp-list" + (sftpListW <= 300 ? " cols-name-only" : sftpListW <= 340 ? " cols-no-time" : "")}
                    data-testid="sftp-list" ref={sftpListRef} tabIndex={0}
                    aria-label={t("文件列表（方向键移动，Enter 进入目录，Space 选中）")}
                    onKeyDown={sftpListKey}
                    onClick={(ev) => {
                      // 点空白清选中（审查二轮 UX2-10①）：行点击会冒泡上来，
                      // target 停在容器本体（行间空白/末行以下）才清
                      if (ev.target === ev.currentTarget) { setSftpSel(new Set()); sftpAnchorRef.current = null; }
                    }}
                  >
                    {sftpShown.map((e, i) => (
                      <div
                        key={e.name} data-idx={i} data-name={e.name}
                        className={"sftp-row" + (e.is_dir ? " dir" : "") + (sftpSel.has(e.name) ? " sel" : "") + (i === sftpCursor ? " cursor" : "")}
                        onClick={(ev) => { if (rowLongPress.consumeClick()) return; sftpRowClick(e, i, ev); }}
                        onDoubleClick={(ev) => sftpActivate(e, { x: ev.clientX, y: ev.clientY })}
                        onPointerDown={(ev) => {
                          if (ev.target instanceof Element && ev.target.closest("button, input")) return;
                          rowLongPress.down(ev, () => sftpContextMenu(e, ev));
                        }}
                        onPointerMove={(ev) => rowLongPress.move(ev)}
                        onPointerUp={(ev) => rowLongPress.up(ev)}
                        onPointerCancel={(ev) => rowLongPress.up(ev)}
                        onContextMenu={(ev) => sftpContextMenu(e, ev)}
                        title={e.is_dir ? t("双击进入") : e.kind === "symlink" ? t("双击按目标处理") : t("双击查看可用动作")}
                      >
                        <span className="sftp-ico" title={e.kind === "symlink" ? t("符号链接") : undefined}>
                          {e.kind === "symlink" ? "→" : e.is_dir ? <IconFolder size={13} /> : <IconFile size={13} />}
                        </span>
                        <span className="sftp-name mono" title={joinPath(sftpPath, e.name)}>{e.name}</span>
                        <span className="dim mono sftp-size" title={e.size == null ? t("大小未知") : t("{0} 字节", e.size)}>
                          {e.is_dir ? t("目录") : e.kind === "symlink" ? t("链接") : e.size == null ? "—" : fmtBytes(e.size)}
                        </span>
                        <span className="dim mono sftp-time" title={e.mtime == null ? t("修改时间未知") : new Date(e.mtime * 1000).toLocaleString(dateLocale())}>
                          {e.mtime == null ? "—" : new Date(e.mtime * 1000).toLocaleString(dateLocale(), { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}
                        </span>
                        {!e.is_dir && (
                          <button
                            className="ghost sftp-dl" disabled={!connected}
                            aria-label={t("下载") + " " + e.name}
                            title={t("下载（存上次下载目录，首次为「下载」文件夹；开「另存为」或菜单「另存为…」可选位置）")}
                            onClick={(ev) => { ev.stopPropagation(); void downloadRemote(joinPath(sftpPath, e.name)); }}
                          ><IconDownload size={14} /></button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {/* 选择条在列表下方（R31）：上方插入会使列表下移、双击第二击落空 */}
                {sftpSel.size > 0 && (
                  <div className="row sftp-selbar" data-testid="sftp-selbar">
                    <span className="sftp-selection-count" role="status">
                      {t("已选 {0} 项", sftpSel.size)}
                      {hiddenSelected > 0 && <span className="sftp-hidden-count">{t("其中 {0} 项未显示", hiddenSelected)}</span>}
                    </span>
                    <button className="ghost" data-testid="sftp-sel-download" disabled={!connected || sftpLoading}
                      onClick={() => void sftpDownloadSelected()}
                    ><IconDownload size={12} /> {t("下载所选")}</button>
                    <button className="ghost" title={t("清除选择")} aria-label={t("清除选择")}
                      onClick={() => { setSftpSel(new Set()); sftpAnchorRef.current = null; }}>✕</button>
                  </div>
                )}
                {!sftpLoading && !sftpErr && sftpEntries && (
                  <div className="side-quiet sftp-help">{t("显示 {0} 项", sftpShown.length)}</div>
                )}
              </>
            )}
          </div>
  );
}

// #29 新建文件夹输入行：导航行按钮开合；回车或「创建」提交，Esc 只收起这一行（输入框
// 聚焦期间应用键位整体让路，见 App.tsx 捕获层——Esc 不会连面板一起关）。目标目录以
// **提交时**所在的目录为准（与上传钮同口径）。成功即收起重列；失败不收起——如实报因
// （同名 / 权限不足 / 父目录不存在），名称留着让用户改。
interface SftpMkdirRowProps {
  sid: string;
  sftpPathRef: { current: string };
  sftpListRef: { current: HTMLDivElement | null };
  connected: boolean;
  loading: boolean;
  onClose: () => void;
  loadDir: (p: string) => Promise<boolean>;
  pushToast: (kind: "ok" | "err" | "info", text: string) => void;
}
function SftpMkdirRow({ sid, sftpPathRef, sftpListRef, connected, loading, onClose, loadDir, pushToast }: SftpMkdirRowProps) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // 请求在途时换会话：提示与重列都不落到另一个会话的浏览器上（与 loadDir 的迟到
  // 响应纪律同口径）
  const sidNow = useRef(sid);
  sidNow.current = sid;
  const norm = (p: string) => p.replace(/\/+$/, "") || "/";
  const create = async () => {
    const n = name.trim();
    if (!n || busy || loading || !connected) return;
    const s = sid;
    const dir = norm(sftpPathRef.current);
    if (!sftpPathRef.current) return;
    setBusy(true);
    try {
      await invoke("sftp_mkdir", { sid: s, dir, name: n });
      if (sidNow.current !== s) return;
      onClose();
      pushToast("ok", t("已创建文件夹 {0}", n));
      // 重列的是**此刻**所在的目录：请求在途时用户已导航到别处的话不把人拽回去
      const cur = sftpPathRef.current;
      const ok = !!cur && (await loadDir(cur));
      if (!ok || sidNow.current !== s) return;
      // 仍在原目录：把新行滚进视野（长列表里一眼看到建在哪）。被名称筛选/隐藏项挡住
      // 时找不到行，自然跳过——toast 已如实报了创建成功
      if (norm(cur) !== dir) return;
      const list = sftpListRef.current;
      const row = list && Array.from(list.querySelectorAll<HTMLElement>(".sftp-row"))
        .find((r) => r.getAttribute("data-name") === n);
      row?.scrollIntoView({ block: "nearest" });
    } catch (err) {
      if (sidNow.current !== s) return;
      setBusy(false);
      pushToast("err", friendlyError(err));
    }
  };
  return (
    <div className="row xfer-input sftp-mkdir" data-testid="sftp-mkdir-box">
      <input
        className="mono sftp-mkdir-input" autoFocus spellCheck={false} data-testid="sftp-mkdir-input"
        aria-label={t("新文件夹名称")} placeholder={t("新文件夹名称")}
        title={t("在当前目录新建文件夹（回车创建，Esc 取消）")}
        value={name} disabled={busy}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") { e.preventDefault(); void create(); }
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
        }}
      />
      <button data-testid="sftp-mkdir-ok" disabled={busy || loading || !connected || !name.trim()}
        onClick={() => void create()}>{t("创建")}</button>
    </div>
  );
}

// R35 S08 §194：传输队列=工作区底部抽屉，默认收起；后台事件只更新状态条计数不
// 自动展开；抽屉关闭不影响任务（纯展示层）。展开不销毁终端实例（兄弟节点，无重挂）。
interface TransferQueueDrawerProps {
  transfers: TransferCard[];
  queueOpen: boolean;
  setQueueOpen: (v: boolean) => void;
  sidRef: { current: string | null };
  hostLabel: (sid?: string) => string;
  canRetry: (t: TransferCard) => boolean;
  decideCollision: (t: TransferCard, decision: CollisionDecision) => Promise<void>;
  verifyOutcome: (id: string) => Promise<void>;
  locateTransfer: (t: TransferCard) => Promise<void>;
  retryTransfer: (id: string) => Promise<void>;
  openTransfer: (t: TransferCard) => Promise<void>;
}
export function TransferQueueDrawer({
  transfers, queueOpen, setQueueOpen, sidRef, hostLabel, canRetry,
  decideCollision, verifyOutcome, locateTransfer, retryTransfer, openTransfer,
}: TransferQueueDrawerProps) {
  // 取消是逐行一颗 1 字符宽的 ✕，误点即中断且不可撤销——首点武装、4s 内再点才
  // 真正取消（与审批/删除同一条「二次确认」语义，但不额外弹窗打断长传输）。
  const [cancelArm, setCancelArm] = useState<string | null>(null);
  useEffect(() => {
    if (!cancelArm) return;
    const timer = setTimeout(() => setCancelArm(null), 4000);
    return () => clearTimeout(timer);
  }, [cancelArm]);
  return (
          <div className="queue-drawer" data-testid="queue-drawer" role="region" aria-label={t("传输队列")}>
            <div className="queue-head">
              <span className="queue-title">{t("传输")}</span>
              <span className="queue-count">{t("{0} 个任务", transfers.length)}</span>
              <span style={{ flex: 1 }} />
              <button className="ghost" data-testid="queue-collapse" aria-label={t("收起传输队列")} onClick={() => setQueueOpen(false)}>{t("收起 ⌄")}</button>
            </div>
            <div className="queue-body">
              {transfers.length === 0 && (
                <div className="side-quiet">{t("暂无传输任务。把文件从系统文件管理器拖进窗口：拖到文件面板直接上传到正在浏览的目录，拖到终端先确认目标。")}</div>
              )}
              {/* 五轮架构（虚拟化等效）：历史行无上限会随使用无限增长，每个传输事件
                  （120ms 合帧）都全量 diff。封到最近 120 条——完整事实仍在（总数如实
                  展示，省略数如实声明），抽屉只是运行视图不是审计视图。 */}
              {transfers.length > XFER_ROWS_SHOWN && (
                <div className="side-quiet" data-testid="queue-omitted">
                  {t("已省略最早 {0} 条（共 {1} 条，只显示最近 {2} 条）", transfers.length - XFER_ROWS_SHOWN, transfers.length, XFER_ROWS_SHOWN)}
                </div>
              )}
              {transfers.slice(-XFER_ROWS_SHOWN).map((t2) => (
                <div className="card row xfer-row" key={t2.id} data-testid={"xfer-" + t2.status}>
                  <span className={"xfer-dir " + (t2.kind === "Upload" ? "up" : "down")}>
                    {t2.kind === "Upload" ? <IconUpload size={12} /> : <IconDownload size={12} />}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <div className="xfer-name mono" title={t2.name}>{t2.name}</div>
                      <span className="xfer-host mono" title={t("会话：{0}", hostLabel(t2.sid))}>{hostLabel(t2.sid)}</span>
                      <span className="mono xfer-sub">
                        {t2.status === "queued" && t("排队中…")}
                        {t2.status === "running" && (t2.total != null && t2.total > 0
                          ? t("传输中… {0} / {1}", fmtBytes(t2.bytes ?? 0), fmtBytes(t2.total))
                          : t("传输中… {0}{1}", fmtBytes(t2.bytes ?? 0), t2.total == null ? t("（总量未知）") : ""))}
                        {t2.status === "committing" && t("提交中…（字节传完不代表提交完成）")}
                        {t2.status === "cancelling" && t("取消中…")}
                        {t2.status === "done" && t("完成 · {0}", fmtBytes(t2.bytes ?? 0))}
                        {t2.status === "failed" && t("失败：{0}", t2.error ?? t("未知错误"))}
                        {t2.status === "cancelled" && t("已取消")}
                        {t2.status === "skipped" && t("已跳过：同名目标未改动")}
                        {t2.status === "interrupted" && t("已中断：{0}", t2.error ?? t("应用重启时传输中断"))}
                        {t2.status === "unknown" && t("结果未知：{0}", t2.error ?? t("发布应答丢失"))}
                      </span>
                    </div>
                    {/* S08：完整 源 → 目标（方向语义：上传 本地→远端，下载 远端→本地） */}
                    <div className="mono xfer-sub" title={t2.kind === "Upload" ? `${t2.local} → ${t2.remote}` : `${t2.remote} → ${t2.local}`}>
                      {t2.kind === "Upload" ? `${t2.local} → ${t2.remote}` : `${t2.remote} → ${t2.local}`}
                    </div>
                    {/* #44：在途进度条——此前只有字节文本，第一次下载/上传时用户
                        难以看出「在走」。总量未知不画（不给假比例）；排队 0%、
                        提交中按字节 100%（提交是否完成另有文案，不混为一谈）。 */}
                    {(t2.status === "queued" || t2.status === "running" || t2.status === "committing")
                      && (() => {
                        const pct = xferPct(t2);
                        return pct == null ? null : (
                          <div className="xfer-bar" data-testid="xfer-progress" role="progressbar"
                            aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
                            title={t("进度 {0}%", pct)}>
                            <span style={{ width: `${pct}%` }} />
                          </div>
                        );
                      })()}
                    {t2.status === "awaiting" && t2.prompt && (
                      <div className="xfer-conflict">
                        <div className="mono xfer-sub">
                          {t2.prompt.reason === "stat_changed_since_preflight" ? t("目标在提交前已变化，需重新裁决：") : t("目标已存在：")}
                          <span className="mono" title={t2.prompt.target_path}>{t2.prompt.target_path}</span>
                          {t2.prompt.size != null && ` · ${fmtBytes(t2.prompt.size)}`}
                          {t2.prompt.mtime != null && ` · ${new Date(t2.prompt.mtime * 1000).toLocaleString(dateLocale())}`}
                        </div>
                        <div className="row" style={{ gap: 6, marginTop: 4 }}>
                          <button className="ghost" data-testid="cf-skip" onClick={() => { void decideCollision(t2, "skip"); }}>{t("跳过")}</button>
                          {/* 覆盖语义按方向分流：下载=替换本地文件（复检 CAS 护栏）；
                              上传=远端无原子替换原语，直接禁用并明示原因，避免用户误点导致任务失败 */}
                          <button className="ghost" data-testid="cf-overwrite"
                            disabled={t2.kind === "Upload"}
                            title={t2.kind === "Download"
                              ? t("用远端这份文件替换本地同名文件——覆盖后本地的旧内容不可恢复；提交前会复核目标未变化，若已变化会重新询问")
                              : t("远端 SFTP 暂不支持原子版本校验覆盖，请选择「跳过」或「两个都要」（原文件零改动）")}
                            onClick={() => { if (t2.kind !== "Upload") void decideCollision(t2, "overwrite"); }}>{t("覆盖")}</button>
                          <button className="ghost" data-testid="cf-keepboth" onClick={() => { void decideCollision(t2, "keepboth"); }}>{t("两个都要")}</button>
                        </div>
                      </div>
                    )}
                    {t2.status === "unknown" && (
                      <div className="row" style={{ gap: 6, marginTop: 4 }}>
                        <button className="ghost" data-testid="uo-reverify" onClick={() => { void verifyOutcome(t2.id); }}>{t("重新核实")}</button>
                        <span className="mono xfer-note">{t("temp 与恢复资料保留；不自动重发")}</span>
                      </div>
                    )}
                  </div>
                  {/* S08 该状态允许的操作：进行中=取消；失败/取消/跳过/中断=重试（新任务
                      重新校验）；unknown 只有重新核实 + 查看目标（§374 界面须提供
                      「重新核实」「查看目标/记录」，通用重试绝不作为默认动作）；
                      完成=打开+定位（下载：系统默认程序开文件本身 / 系统文件管理器显示
                      本地目标；上传=文件面板开目标目录） */}
                  <div className="row" style={{ gap: 2, flex: "none" }}>
                    {t2.kind === "Download" && t2.status === "done" && !t2.local.startsWith("pending") && (
                      <>
                        <button className="ghost" data-testid="xfer-open" title={t("立即打开：用系统默认程序打开该文件")} onClick={() => void openTransfer(t2)}>{t("打开")}</button>
                        <button className="ghost" data-testid="xfer-locate" title={t("在系统文件管理器中显示本地目标（选中该文件）")} onClick={() => void locateTransfer(t2)}>{t("定位")}</button>
                      </>
                    )}
                    {t2.kind === "Upload" && t2.status === "done" && t2.sid && t2.sid === sidRef.current && (
                      <button className="ghost" data-testid="xfer-locate" title={t("在文件面板打开目标目录")} onClick={() => void locateTransfer(t2)}>{t("定位")}</button>
                    )}
                    {t2.status === "unknown" && (
                      <button className="ghost" data-testid="xfer-view-target" title={t("查看目标：核对目标当前状态（下载在系统文件管理器中显示本地目标 / 上传打开文件面板目标目录）——仅目标存在不能证明本任务成功，结果仍待核实")} onClick={() => void locateTransfer(t2)}>{t("查看目标")}</button>
                    )}
                    {(t2.status === "failed" || t2.status === "cancelled" || t2.status === "skipped" || t2.status === "interrupted") && (
                      canRetry(t2)
                        ? <button className="ghost" data-testid="xfer-retry" title={t("重试：创建新任务，重新校验连接、源文件与冲突")} onClick={() => { void retryTransfer(t2.id); }}>{t("重试")}</button>
                        : <span className="xfer-note" data-testid="xfer-retry-unavailable" title={t("重试须在原会话内重跑（重新校验连接/源/冲突）；原会话已不在——请重连该主机后在文件面板重新发起")}>{t("会话已不在")}</span>
                    )}
                    {t2.status === "running" || t2.status === "queued" || t2.status === "cancelling" || t2.status === "committing" || t2.status === "awaiting" ? (
                      <button className={"ghost" + (cancelArm === t2.id ? " warn" : "")}
                        data-testid="xfer-cancel"
                        title={cancelArm === t2.id ? t("再点一次确认取消（已传部分会保留，需从头重传）") : t("取消传输（点击后需再确认一次）")}
                        onClick={() => {
                          if (cancelArm !== t2.id) { setCancelArm(t2.id); return; }
                          setCancelArm(null);
                          invoke("cancel_transfer", { id: t2.id }).catch(() => {});
                        }}>{cancelArm === t2.id ? t("确认取消") : "✕"}</button>
                    ) : (
                      <span className={t2.status === "done" ? "ok" : t2.status === "cancelled" || t2.status === "skipped" ? "dim" : "err"} style={{ flex: "none", width: 18, textAlign: "center" }}>
                        {t2.status === "done" ? "✓" : t2.status === "cancelled" || t2.status === "skipped" ? "⊘" : "✕"}
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
  );
}

// R31 §350 文件动作菜单：双击/Enter 文件弹出可用动作（不直接执行）；点外/Esc 关。
// #29 文件管理：菜单内联重命名 + 删除二次确认——与传输取消同款「首点武装、4s 内
// 再点才执行」语义：破坏性动作不一点即发，也不额外弹窗打断。目录右键同菜单
// （下载/另存为对目录无意义，隐去）。
interface SftpFileMenuProps {
  onDraftPath?: () => void;
  onPreviewFile?: () => void;
  onProject?: () => void;
  reference?: { root: string; relative: string; valid: () => boolean };
  preview?: (path:string)=>void;
  sftpMenu: { name: string; x: number; y: number; isDir?: boolean; kind?: string | null } | null;
  sftpMenuRef: { current: HTMLDivElement | null };
  winW: number;
  sftpPathRef: { current: string };
  setSftpMenu: (v: null) => void;
  /** 进目录/探明链接（宿主 sftpActivate：与双击/Enter 同一语义）——触屏没有双击，
   *  菜单必须自带这一项，否则目录行在手机上只能选中、打不开 */
  onOpen: (name: string) => void;
  downloadRemote: (rp: string, opts?: { saveAs?: boolean }) => Promise<void>;
  pushToast: (kind: "ok" | "err" | "info", text: string) => void;
  sid: string | null;
  loadDir: (p: string) => Promise<boolean>;
}
export function SftpFileMenu({
  onPreviewFile, onDraftPath, onProject, reference, preview, sftpMenu, sftpMenuRef, winW, sftpPathRef, setSftpMenu, onOpen, downloadRemote, pushToast, sid, loadDir,
}: SftpFileMenuProps) {
  const [delArm, setDelArm] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [newName, setNewName] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!delArm) return;
    const timer = setTimeout(() => setDelArm(false), 4000);
    return () => clearTimeout(timer);
  }, [delArm]);
  // 菜单实例复用：换目标（或关闭）即复位武装态与输入——绝不把上一个文件的
  // 「已武装」带到下一个文件上（一点即删）。hooks 须在早退守卫之前声明。
  const menuName = sftpMenu?.name ?? "";
  useEffect(() => {
    setDelArm(false); setRenaming(false); setNewName(""); setBusy(false);
  }, [menuName]);

  // 开合条件留在宿主（{sftpMenu && …}）；此处守卫只为类型收窄进回调
  if (!sftpMenu) return null;
  const full = joinPath(sftpPathRef.current, sftpMenu.name);
  const doDelete = async () => {
    if (!sid || busy) return;
    setBusy(true);
    try {
      await invoke("sftp_delete", { sid, path: full });
      setSftpMenu(null);
      pushToast("ok", t("已删除 {0}", menuName));
      void loadDir(sftpPathRef.current);
    } catch (err) {
      // 失败不关菜单：如实报因（目录非空/权限不足等），武装态收回让用户重新决定
      setBusy(false); setDelArm(false);
      pushToast("err", friendlyError(err));
    }
  };
  const doRename = async () => {
    const n = newName.trim();
    if (!sid || busy || !n || n === menuName) { setRenaming(false); return; }
    setBusy(true);
    try {
      await invoke("sftp_rename", { sid, path: full, newName: n });
      setSftpMenu(null);
      pushToast("ok", t("已重命名为 {0}", n));
      void loadDir(sftpPathRef.current);
    } catch (err) {
      setBusy(false);
      pushToast("err", friendlyError(err));
    }
  };
  return (
        <div
          className="sftp-menu" role="menu" data-testid="sftp-menu"
          // 按钮美化轮：标题行随文件名最宽 ~240px，文件面板又贴窗口右缘——估算夹取（160）
          // 兜不住，挂载即测量回夹（与右键菜单同一函数）
          ref={(el) => { sftpMenuRef.current = el; clampIntoView(el); }}
          aria-label={t("{0} 可用动作", sftpMenu.name)}
          // #29 菜单项增至 6 条（+重命名输入行），初判预留高度同步放大；真实高度仍由
          // clampIntoView 挂载即测量回夹
          style={{ left: Math.max(6, Math.min(sftpMenu.x, winW - 160)), top: Math.min(sftpMenu.y, window.innerHeight - 267) }}
        >
          <div className="sftp-menu-title mono">{sftpMenu.name}</div>
          {renaming ? (
            <div className="sftp-rename" data-testid="sftp-rename-box">
              <input
                className="mono sftp-rename-input" autoFocus spellCheck={false} data-testid="sftp-rename-input"
                aria-label={t("新名称")} value={newName} disabled={busy}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter") { e.preventDefault(); void doRename(); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setRenaming(false); }
                }}
              />
              <div className="row" style={{ gap: 6 }}>
                <button className="ghost" data-testid="sftp-rename-ok" disabled={busy || !newName.trim()}
                  onClick={() => void doRename()}>{t("确定")}</button>
                <button className="ghost" data-testid="sftp-rename-cancel" disabled={busy}
                  onClick={() => setRenaming(false)}>{t("取消")}</button>
              </div>
            </div>
          ) : (
            <>
              {(sftpMenu.isDir || sftpMenu.kind === "symlink") && (
                // 触屏入口：手机没有双击，长按出菜单后必须有一项能「进去/探明」；
                // 桌面右键同样受益（与双击同源同义，删了双击语义也还在这）
                <button role="menuitem" data-testid="sftp-menu-open"
                  onClick={() => { const n = sftpMenu.name; setSftpMenu(null); onOpen(n); }}
                ><IconFolder size={12} /> {sftpMenu.isDir ? t("进入目录") : t("打开链接")}</button>
              )}
              {!sftpMenu.isDir && (
                <>
                  {onPreviewFile && <button role="menuitem" data-testid="sftp-read-preview" disabled={busy}
                    onClick={() => { setSftpMenu(null); onPreviewFile(); }}>{t("文件预览")}</button>}
                  {preview && sftpMenu.kind !== "symlink" && <button role="menuitem" data-testid="sftp-menu-preview"
                    onClick={() => { const path=joinPath(sftpPathRef.current,sftpMenu.name); setSftpMenu(null); preview(path); }}
                  >{t("预览与编辑文本…")}</button>}
                  <button role="menuitem" data-testid="sftp-menu-download"
                    onClick={() => { const n = sftpMenu.name; setSftpMenu(null); void downloadRemote(joinPath(sftpPathRef.current, n)); }}
                  ><IconDownload size={12} /> {t("下载")}</button>
                  <button role="menuitem" data-testid="sftp-menu-saveas"
                    onClick={() => { const n = sftpMenu.name; setSftpMenu(null); void downloadRemote(joinPath(sftpPathRef.current, n), { saveAs: true }); }}
                  ><IconSave size={12} /> {t("另存为…")}</button>
                </>
              )}
              <button role="menuitem" data-testid="sftp-menu-copyname"
                onClick={() => { const n = sftpMenu.name; setSftpMenu(null); copyText(n).then(() => pushToast("ok", t("已复制"))).catch(() => pushToast("err", t("复制失败"))); }}
              ><IconCopy size={12} /> {t("复制文件名")}</button>
              <button role="menuitem" data-testid="sftp-menu-copypath"
                onClick={() => { const n = sftpMenu.name; const p = joinPath(sftpPathRef.current, n); setSftpMenu(null); copyText(p).then(() => pushToast("ok", t("已复制"))).catch(() => pushToast("err", t("复制失败"))); }}
              ><IconCopy size={12} /> {t("复制路径")}</button>
              {reference && <button role="menuitem" data-testid="sftp-menu-relative" disabled={busy}
                title={reference.root + " → " + reference.relative}
                onClick={() => {
                  setSftpMenu(null);
                  if (!reference.valid()) return;
                  copyText(reference.relative).then(() => pushToast("ok", t("已复制"))).catch(() => pushToast("err", t("复制失败")));
                }}
              ><IconCopy size={12} /> {t("复制项目相对路径")}</button>}
              {onProject && <button role="menuitem" data-testid="sftp-menu-project" disabled={busy}
                onClick={() => { setSftpMenu(null); onProject(); }}
              ><IconFolderPlus size={12} /> {t("在项目收藏中打开…")}</button>}
              {onDraftPath && <button role="menuitem" data-testid="sftp-menu-draft" disabled={busy}
                onClick={() => { setSftpMenu(null); onDraftPath(); }}
              ><IconPencil size={12} /> {t("将路径加入草稿")}</button>}
              <button role="menuitem" data-testid="sftp-menu-rename" disabled={busy}
                title={t("重命名（同目录改名；目标已存在会被拒绝，不覆盖）")}
                onClick={() => { setNewName(sftpMenu.name); setRenaming(true); }}
              ><IconPencil size={12} /> {t("重命名…")}</button>
              <button role="menuitem" data-testid="sftp-menu-delete" disabled={busy}
                className={"tm-danger" + (delArm ? " tm-danger-armed" : "")}
                title={delArm ? t("再点一次确认删除（不可撤销）") : t("删除（点击后需再确认一次；目录非空不会被删除）")}
                onClick={() => { if (!delArm) { setDelArm(true); return; } void doDelete(); }}
              ><IconTrash size={12} /> {delArm ? t("确认删除") : t("删除")}</button>
            </>
          )}
        </div>
  );
}
