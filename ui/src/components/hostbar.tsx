import { AgentActivity } from "./agent-activity";
// 主机栏（App.tsx 拆分⑤）：搜索（非受控+150ms 防抖）、标签筛选、收藏分组主机卡、
// 导入面板挂载点、设置钮与宽度抓手。从 App.tsx 原样出仓，本文件只收 props 呈现，
// 零语义变更。过滤/排序/相位文案用 app-data 共享口径（hostMatches/byName/phaseText）。
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import type { AppAction } from "../actions";
import type {
  AttemptPhase, ErrorPayload, Host, HostDraft, LocalShell, SessionInfo, SshConfigPreview,
} from "../adapter/wire";
import { hostMatches, needsHostPassword, phaseText } from "../app-data";
import { isMobilePlatform } from "../platform";
import { t } from "../i18n";
import { SshConfigImportPanel } from "./ssh-import";
import { SelfMeterSummary } from "../self-meter";
import {
  IconChevronDown, IconChevronRight, IconChevronsUp, IconChevronsDown, IconChevronUp, IconLoader, IconMore, IconPlus, IconRotateCcw, IconSearch, IconSliders, IconImport, IconX,
} from "../icons";
import { environmentTag } from "../workspace/environment";
import { endpointText } from "../workspace/identity";
import { HostSymbol } from "./host-symbol";

const FOLD_KEY = "ui.v2.hostDisclosure";
function readDisclosure(): Map<string, boolean> {
  try {
    const entries = JSON.parse(localStorage.getItem(FOLD_KEY) ?? "[]");
    return new Map(entries.filter((e: unknown) => Array.isArray(e) &&
      typeof e[0] === "string" && typeof e[1] === "boolean"));
  } catch { return new Map(); }
}

export interface HostbarProps {
  waitingHosts: ReadonlyMap<string,number>;
  attentionCount: number;
  onAttention: () => void;
  onLayout?: (byHost: boolean) => void;
  byHost: boolean;
  onOpenHost: (host: Host) => void;
  alerts?: ReadonlySet<string>;
  hints: ReadonlyMap<string, string>;
  actions?: ReactNode;
  quickSessions?: ReactNode;
  hostSessions: (host: Host, expanded?: boolean) => ReactNode;
  settingsOpen: boolean;
  hostbarWidth: number;
  hosts: Host[];
  sessions: SessionInfo[];
  activeHostId?: string;
  hostsLoaded: boolean;
  /** list_hosts 本次失败（列表可能是空/旧数据）：显式错误态 + 重试，不伪装成空主机栏 */
  hostsError: boolean;
  matchingHosts: (query: string) => Host[];
  favHosts: Host[];
  otherHosts: Host[];
  // 本地终端一等公民轮：本机置顶节（不过滤链）+ 探测 shell 清单与「用 … 新开」回调
  localHost: Host | null;
  localShells: LocalShell[];
  onLocalShell: (path: string) => void;
  allTags: string[];
  activeTag: string | null;
  connectingIds: Set<string>;
  lastFailed: string | null;
  showImport: boolean;
  showAddHost: boolean;
  /** 建连在途 attempt 表（宿主 settleAttempt 维护的本地呈现态；hostAttempt 据此显相位与取消钮） */
  attempts: Record<string, { attemptId: string; hostId: string; phase: AttemptPhase; error: ErrorPayload | null }>;
  // 非受控搜索 + 防抖计时器（归属宿主：卸载清理在彼处）
  restoreAction?: { count: number; run: () => void };
  hostSearchRef: { current: HTMLInputElement | null };
  hostDebounceRef: { current: number };
  hostQuery: string;
  setHostQuery: (v: string) => void;
  gripDrag: { current: boolean };
  gripDown: (e: PointerEvent<HTMLDivElement>) => void;
  gripMove: (e: PointerEvent<HTMLDivElement>) => void;
  gripUp: (e: PointerEvent<HTMLDivElement>) => void;
  dispatchRef: { current: (a: AppAction) => boolean };
  setTagFilter: (t: string | null) => void;
  setShowImport: (v: boolean) => void;
  setShowAddHost: (v: boolean) => void;
  setEditingHost: (h: Host | null) => void;
  setPrefillEntry: (v: SshConfigPreview | null) => void;
  setHostMenu: (m: { x: number; y: number; hostId: string } | null) => void;
  createSession: (h: Host, intoSplit?: boolean, draft?: HostDraft) => void;
  cancelConnect: (hostId: string) => Promise<void>;
  refreshLists: () => void;
}

export function Hostbar({
  attentionCount, onAttention, onLayout, byHost, onOpenHost, alerts, waitingHosts, hints,
  actions, quickSessions, hostSessions, settingsOpen, hostbarWidth, hosts, sessions, activeHostId, hostsLoaded, hostsError,
  matchingHosts, favHosts, otherHosts, allTags, activeTag,
  localHost, localShells, onLocalShell,
  connectingIds, lastFailed, showImport, showAddHost, attempts,
  restoreAction, hostSearchRef, hostDebounceRef, hostQuery, setHostQuery,
  gripDrag, gripDown, gripMove, gripUp, dispatchRef,
  setTagFilter, setShowImport, setShowAddHost, setEditingHost, setPrefillEntry,
  setHostMenu, createSession,
  cancelConnect, refreshLists,
}: HostbarProps) {
  // 全局查找、快捷键和跨主机分屏都能从侧栏之外选中主机。
  // 只在目标切换或解除过滤时滚动，后台轮询不打断用户浏览。
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!byHost || !activeHostId) return;
    const host = list.current?.querySelector<HTMLElement>('.host-card[aria-current="true"]');
    host?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [byHost, activeHostId, activeTag, hostQuery, hostsLoaded]);
  // 输入框是非受控组件，过滤值则由宿主持有。栏收起再展开时以 hostQuery 回显，
  // 避免“输入框为空、列表却仍按旧词过滤”；本地值只决定清除钮是否出现。
  const [searchValue, setSearchValue] = useState(hostQuery);
  useEffect(() => {
    // 快速收起/重开时，上一代的防抖可能在新输入框挂载后才提交；
    // 此时 defaultValue 不会重跑，需同时回显 DOM 与清除钮的本地状态。
    if (hostSearchRef.current && hostSearchRef.current.value !== hostQuery) {
      hostSearchRef.current.value = hostQuery;
    }
    setSearchValue((current) => current === hostQuery ? current : hostQuery);
  }, [hostQuery, hostSearchRef]);
  const clearSearch = () => {
    if (hostDebounceRef.current) {
      window.clearTimeout(hostDebounceRef.current);
      hostDebounceRef.current = 0;
    }
    if (hostSearchRef.current) hostSearchRef.current.value = "";
    setSearchValue("");
    setHostQuery("");
    hostSearchRef.current?.focus();
  };
  // 只保存手动选择。主机较多时，未指定的行默认只展开当前工作区。
  const [disclosure, setDisclosure] = useState(readDisclosure);
  const visible = [...favHosts, ...otherHosts];
  const denseList = hosts.length - Number(!!localHost) >= 8;
  // 大列表仍收起空闲主机。打开普通终端的主机可直接切换，手动折叠始终优先。
  const withTerminals = new Set(sessions.filter(s => !s.persistent && s.state !== "Closed").map(s => s.host_id));
  const expanded = (host: Host) => disclosure.get(host.id) ??
    (!denseList || activeHostId === host.id || withTerminals.has(host.id));
  const setExpanded = (rows: Host[], open: boolean) => {
    const next = new Map(disclosure);
    const ids = new Set(hosts.map(h => h.id));
    for (const id of next.keys()) if (!ids.has(id)) next.delete(id);
    for (const h of rows) next.set(h.id, open);
    setDisclosure(next);
    try { localStorage.setItem(FOLD_KEY, JSON.stringify([...next])); } catch { /* 本次窗口内仍有效 */ }
  };
  const collapse = visible.some(expanded);
  const groupLabel = collapse ? t("收起当前列表中的主机") : t("展开当前列表中的主机");
  const hostAttempt = (hostId: string) => Object.values(attempts).find((a) => a.hostId === hostId) ?? null;
  return (
    <>
      <aside className={"hostbar" + (byHost ? " by-host" : "")} style={{ width: hostbarWidth }} aria-label={t("主机栏")}>
        {restoreAction && <button type="button" className="ghost hb-restore" data-testid="host-restore-workspace"
          onClick={restoreAction.run}>{t("恢复上次工作区（{0}）", restoreAction.count)}</button>}
        <div className="hb-top">
          <div className="hb-search">
            <IconSearch size={13} />
            <input placeholder={t("搜索主机")} aria-label={t("搜索主机（名称 / 地址 / 用户 / 标签）")} spellCheck={false}
              ref={hostSearchRef} defaultValue={hostQuery}
              onInput={(e) => {
                // 非受控 + 150ms 防抖（五轮架构）：键入路径不再逐键 setState
                // 触发全树 reconcile；hostQuery 只服务列表过滤，允许滞后。
                // 清除钮的可见性只更新 Hostbar，本地状态不回抬到 App。
                const v = (e.target as HTMLInputElement).value;
                setSearchValue(v);
                if (hostDebounceRef.current) window.clearTimeout(hostDebounceRef.current);
                hostDebounceRef.current = window.setTimeout(() => {
                  hostDebounceRef.current = 0;
                  setHostQuery(v);
                }, 150);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape" && hostSearchRef.current?.value) {
                  // 有搜索词时 Esc 只清空本字段，不继续冒泡去关面板/主机栏。
                  e.preventDefault();
                  e.stopPropagation();
                  clearSearch();
                  return;
                }
                // 回车直达第一个命中主机（巡检补）——此前搜到后还必须挪鼠标点卡片。
                // 与主机卡 activate() 同动线：有活跃会话切最近一个，否则新建；
                // 连接中的主机忽略（§280 仅本主机连接中不扰）。
                // IME 组合期不触发（§7.3 同 resolveAction 口径）：敲 Enter 确认
                // 候选词不是「连接」
                if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
                // 防抖未落地的键入以输入框实时值重算——渲染闭包里的
                // filteredHosts 可能还停留在 150ms 前的查询词
                const qN = (hostSearchRef.current?.value ?? "").trim().toLowerCase();
                if (!qN) return;
                // 建连可能同步打开指纹确认并聚焦取消按钮。禁止同一回车继续激活新焦点。
                e.preventDefault();
                const first = matchingHosts(qN)[0];
                if (first) onOpenHost(first);
                else if (!activeTag && localHost && hostMatches(localHost, qN)) onOpenHost(localHost);
              }} />
            {searchValue && (
              <button type="button" className="hb-search-clear" data-testid="host-search-clear"
                aria-label={t("清空搜索")} title={t("清空搜索")} onClick={clearSearch}>
                <IconX size={11} />
              </button>
            )}
          </div>
          {!isMobilePlatform() && <button className="ghost icon-btn" title={showImport ? t("收起导入") : t("导入 ~/.ssh/config")} aria-label={showImport ? t("收起导入") : t("导入 ~/.ssh/config")}
            onClick={() => { setShowImport(!showImport); setShowAddHost(false); }}>
            {showImport ? <IconChevronUp size={14} /> : <IconImport size={14} />}
          </button>}
          <button className="ghost icon-btn" title={showAddHost ? t("收起表单") : t("添加主机")} aria-label={showAddHost ? t("收起表单") : t("添加主机")}
            onClick={() => { setShowAddHost(!showAddHost); setShowImport(false); setEditingHost(null); setPrefillEntry(null); }}>
            {showAddHost ? <IconChevronUp size={14} /> : <IconPlus size={14} />}
          </button>
        </div>
        {onLayout && (
          <div className="host-layout" role="group" aria-label={t("标签显示范围")}>
            <button className="ghost" data-testid="tabs-global" aria-pressed={!byHost}
              onClick={() => onLayout(false)}>{t("全部标签")}</button>
            <button className="ghost" data-testid="tabs-by-host" aria-pressed={byHost}
              onClick={() => onLayout(true)}>{t("按主机")}</button>
          </div>
        )}
        {attentionCount > 0 && (
          <button className="ghost hb-attention" data-testid="attention-open" aria-haspopup="dialog" onClick={onAttention}>
            {t("等待关注")} <strong>{attentionCount}</strong>
          </button>
        )}
        {allTags.length > 0 && (
          <div className="hb-tags" role="group" aria-label={t("按标签筛选")}>
            {allTags.map((tag) => (
              <button key={tag} className={"hb-tag" + (activeTag === tag ? " on" : "")} aria-pressed={activeTag === tag}
                title={activeTag === tag ? t("取消筛选「{0}」", tag) : t("只看带「{0}」标签的主机", tag)}
                onClick={() => setTagFilter(activeTag === tag ? null : tag)}>{tag}</button>
            ))}
          </div>
        )}
        <div className="hb-scroll" ref={list}>
          {showImport && (
            <SshConfigImportPanel
              onDone={refreshLists}
              onClose={() => setShowImport(false)}
              onManual={(e) => { setPrefillEntry(e); setEditingHost(null); setShowImport(false); setShowAddHost(true); }}
            />
          )}
          {/* 首载/轮询失败：明确错误态 + 重试入口（此前 host 为空只剩「还没有主机」，
              把 IPC 故障伪装成用户没建过主机）。列表若已有缓存数据则保留展示。 */}
          {hostsError && (
            <div className="side-quiet host-load-err" role="alert" data-testid="hostbar-load-error">
              <div>{t("主机列表读取失败——当前列表可能为空或不是最新。")}</div>
              <button className="ghost" style={{ marginTop: 6 }} onClick={() => refreshLists()}>
                <IconRotateCcw size={12} /> {t("重试")}
              </button>
            </div>
          )}
          {/* 新建/编辑主机与快速连接已改居中对话框（用户反馈二轮：220px 侧栏塞不下
              表单）——挂载点移到 App 顶层浮层区，见下方 form-mask 两块 */}
          {!activeTag && !hostQuery && quickSessions}
          {(!hostsError || hosts.length > 0) && (() => {
            // R20（§4.2）：卡片渲染收敛为局部函数——收藏分组（收藏/其他主机/全部主机）
            // 复用同一卡片形态；组内名称序已在 filteredHosts 派生时排序
            // 本地终端一等公民轮：isLocal 分支——「本机」是内置条目，徽标显「本地」、
            // 无收藏/编辑/删除（后端 LocalHostImmutable 同门兜底），连接语义不变
            const renderHostCard = (h: Host, isLocal = false) => {
              // 该主机的现有会话（五人走查·林姐：误点已连主机静默开重复会话）。
              // 在线徽章 + 点击切到最近会话；显式另开走右侧「连接」钮
              const hint = byHost && hints.get(h.id);
              const openLabel = t("打开主机工作区 {0}", hint ? h.name + " · " + endpointText(h) : h.name);
              const mine = sessions.filter((s) => s.host_id === h.id);
              const live = mine.filter((s) => s.state !== "Disconnected" && s.state !== "Closed");
              const anyOnline = mine.some((s) => s.state === "Connected");
              const foldable = !!onLayout && !isLocal;
              const open = !foldable || expanded(h);
              const foldLabel = open ? t("收起主机 {0}", h.name) : t("展开主机 {0}", h.name);
              const activate = () => onOpenHost(h);
              return (
                <Fragment key={h.id}>
                <div className="host-card" data-host-id={h.id} data-expanded={foldable ? open : undefined}
                  data-environment={environmentTag(h.tags)} data-disambiguate={hint ? true : undefined}
                  aria-current={activeHostId === h.id || undefined}
                  tabIndex={0}
                  onContextMenu={(e) => {
                    // 十一轮续：主机卡右键——连接/收藏/编辑/删除，与 hover 操作组同源同义
                    e.preventDefault();
                    e.stopPropagation();
                    setHostMenu({ x: e.clientX, y: e.clientY, hostId: h.id });
                  }}
                  role="group"
                  aria-label={byHost ? openLabel : live.length > 0
                    ? t("主机 {0}（{1}）——Enter 切换到最近会话", h.name, `${h.username}@${h.address}:${h.port}`)
                    : t("主机 {0}（{1}）——Enter 连接", h.name, `${h.username}@${h.address}:${h.port}`)}
                  onKeyDown={(e) => {
                    // rev-r20 H1：冒泡自内层按钮（星标/编辑/删除）的 Enter/Space 不劫持——
                    // 否则 preventDefault 吞掉按钮自身激活再误触 activate()
                    if (e.target !== e.currentTarget) return;
                    if (foldable && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
                      e.preventDefault();
                      e.stopPropagation();
                      setExpanded([h], e.key === "ArrowRight");
                      return;
                    }
                    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(); }
                  }}
                  title={isLocal
                    ? t("本机 PTY——内置条目：不可编辑、不可删除\n默认 shell 在 设置 → 终端 选择；右键可用指定 shell 新开")
                    : `${h.username}@${h.address}:${h.port}\n${t("指纹：")}${h.fingerprint ?? t("首次连接时确认")}\n${t("编码：")}${h.charset === "gbk" ? t("GBK（中文 Windows / 老旧设备）") : "UTF-8"}`}>
                  {/* R8：高频动作（连接）拿主区大点击目标；编辑/删除在右侧 hover 操作组 */}
                  <div className="host-card-main" style={{ cursor: !byHost && connectingIds.has(h.id) ? "default" : "pointer" }}
                    title={!open ? h.name + " · " + endpointText(h) : byHost ? openLabel : live.length > 0
                      ? (isLocal
                        ? t("已有 {0} 个本地终端——点击切换到最近会话，右侧「连接」可另开", mine.length)
                        : `${t("该主机已有会话——点击切换到最近会话，右侧「连接」可另开新会话")}\n${h.username}@${h.address}:${h.port}\n${t("指纹：")}${h.fingerprint ?? t("首次连接时确认")}\n${t("编码：")}${h.charset === "gbk" ? t("GBK（中文 Windows / 老设备）") : "UTF-8"}`)
                      : undefined}
                    onClick={activate}>
                    {/* T33：名称为主行（截断禁则）；在线数留在名称行，认证/编码/跳板
                        徽章下移到地址行——hover 操作组只在右侧，名称据此始终可辨
                        （用户走查 P1：224px 侧栏 hover 时名称曾被徽章+按钮挤成 0px） */}
                    <div className="host-line">
                      <HostSymbol id={h.id} local={isLocal} />
                      <span className="host-name" title={h.name}>{h.name}</span>
                      {needsHostPassword(h) && <span className="auth-tag host-needs-password"
                        data-testid="host-needs-password">{t("待补密码")}</span>}
                      {waitingHosts.has(h.id) ?
                        <span className="host-waiting" data-testid="host-waiting" title={t("等待输入")} aria-label={t("等待输入")}>
                          <AgentActivity phase="waiting"/>{waitingHosts.get(h.id)}
                        </span> : byHost && mine.some(s => alerts?.has(s.id)) &&
                        <span className="host-alert" title={t("等待关注")}>◆</span>}
                      {mine.length > 0 && (
                        <span className={"auth-tag live-tag" + (anyOnline ? " on" : "")}
                          title={t("已有 {0} 个会话（存活 {1}）——点击主行切换到最近会话", mine.length, live.length)}>● <span className={mine.length === 1 ? "single-count" : undefined}>{mine.length}</span></span>
                      )}
                    </div>
                    {(open || hint || hostQuery || lastFailed === h.id || connectingIds.has(h.id)) && <div className="host-sub">
                      <span className="host-addr mono">{hint || (isLocal ? `${t("本地 shell ·")} ${h.username}` : `${h.username}@${h.address}:${h.port}`)}</span>
                      {h.charset === "gbk" && <span className="auth-tag" title={t("远端编码：GBK")}>GBK</span>}
                      {isLocal
                        ? <span className="auth-tag" title={t("本机 PTY——内置条目，不可编辑或删除")}>{t("本地")}</span>
                        : <span className="auth-tag">{h.auth_type === "Key" ? t("密钥") : h.auth_type === "Agent" ? "Agent" : t("密码")}</span>}
                      {h.jump_host_id && (
                        <span className="auth-tag"
                          title={t("经跳板转发连接（跳板：{0}）", hosts.find((x) => x.id === h.jump_host_id)?.name ?? h.jump_host_id)}>{t("跳板")}</span>
                      )}
                    </div>}
                    {open && (h.tags ?? []).length > 0 && (
                      <div className="host-tags">
                        {(h.tags ?? []).slice(0, 2).map((tag) => <span key={tag} className="host-tag" data-environment={environmentTag([tag])}>{tag}</span>)}
                        {(h.tags ?? []).length > 2 && <span className="host-tag more">+{(h.tags ?? []).length - 2}</span>}
                      </div>
                    )}
                    {lastFailed === h.id && !connectingIds.has(h.id) && (
                      <div className="err host-fail">
                        <span>✕ {t("上次连接失败——检查地址与凭据后重试")}</span>
                        {/* 就地重试：复用本卡 activate（有活跃会话则切回，否则新建），
                            在途由 connectingIds 拦；stopPropagation 防冒泡到主区再触发一次 */}
                        <button type="button" className="ghost host-retry-btn"
                          aria-label={t("重试连接主机 {0}", h.name)}
                          title={t("重试连接 {0}", h.name)}
                          disabled={connectingIds.has(h.id)}
                          onClick={(e) => { e.stopPropagation(); activate(); }}>
                          <IconRotateCcw size={11} /> {t("重试连接")}
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="host-card-side">
                    {/* 走查 P1：hover 只留「连接」+「更多」两个入口——收藏/编辑/删除
                        收进更多菜单（与右键同一份菜单），操作组宽度约 80px，不再把
                        名称挤没。连接在途隐藏更多钮：相位文本会把操作组撑宽 */}
                    {!connectingIds.has(h.id) && (
                      <button className="ghost host-more-btn"
                        aria-haspopup="menu"
                        aria-label={t("更多操作：{0}", h.name)}
                        title={t("更多操作：收藏、编辑、删除")}
                        onClick={(e) => {
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setHostMenu({ x: r.right - 4, y: r.bottom + 2, hostId: h.id });
                        }}><IconMore size={13} /></button>
                    )}
                    {/* R23（§302 等待中可取消）：attempt 在途显示核心相位 + 取消入口；
                        取消终态由核心串行裁决后呈示（cancelConnect 不自行改状态） */}
                    <div className="row" style={{ flexWrap: "nowrap", gap: 4 }}>
                      <button className="host-connect-btn"
                        aria-label={foldable && !connectingIds.has(h.id) && !needsHostPassword(h) ? t("新建会话 · {0}", h.name) : undefined}
                        disabled={connectingIds.has(h.id)}
                        title={isLocal ? t("连接（新开本地终端）——shell 在 设置 → 终端 选择，右键可指定 shell 新开") : t("连接（新建会话）——其他主机的连接不受影响")}
                        onClick={() => createSession(h)}>
                        {(() => {
                          const a = hostAttempt(h.id);
                          return a
                            ? <><IconLoader size={11} className="spin" /> {phaseText(a.phase)}</>
                            : needsHostPassword(h) ? t("补录") : foldable ? <IconPlus size={15} /> : t("连接");
                        })()}
                      </button>
                      {hostAttempt(h.id) && (
                        <button className="ghost" style={{ width: "auto", flexShrink: 0 }}
                          title={t("取消本次连接（终态由核心裁决：已取消/已完成可见）")}
                          onClick={(e) => { e.stopPropagation(); void cancelConnect(h.id); }}>{t("取消")}</button>
                      )}
                    </div>
                  </div>
                  {foldable && <button type="button" className="ghost host-fold" data-testid="host-fold"
                    aria-expanded={open} aria-label={foldLabel} title={foldLabel}
                    onClick={() => setExpanded([h], !open)}>
                    {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                  </button>}
                </div>
                {open && hostSessions(h, foldable ? disclosure.get(h.id) : undefined)}
                </Fragment>
              );
            };
            const skeletons = !hostsLoaded ? (<><div className="skeleton" /><div className="skeleton" /></>) : null;
            // 空态判据只数「已保存主机」：「本机」是内置条目、恒在 hosts 里，
            // 若按 hosts.length 判空，空主机栏会只剩一个「全部主机」节头而无引导
            const savedHostCount = hosts.filter((h) => h.id !== "local").length;
            const emptyAll = hostsLoaded && !hostsError && savedHostCount === 0 && (
              <div className="side-quiet" data-testid="hostbar-empty">
                <div>{t("还没有主机——点上方「＋」添加一台，或用右上角的「快速连接」临时连一次。")}</div>
                <button className="ghost" style={{ marginTop: 6 }}
                  onClick={() => { setShowImport(false); setEditingHost(null); setPrefillEntry(null); setShowAddHost(true); }}>
                  <IconPlus size={12} /> {t("添加主机")}
                </button>
              </div>
            );
            const noMatch = hostsLoaded && !hostsError && savedHostCount > 0 && !favHosts.length && !otherHosts.length && (
              <>
                <div className="side-quiet">{t("没有匹配的主机——可清除搜索或标签筛选，或添加新主机：")}</div>
                <div className="row" style={{ marginTop: 6 }}>
                  <button className="ghost" data-testid="host-clear-filters"
                    onClick={() => { clearSearch(); setTagFilter(null); }}>
                    <IconX size={12} /> {t("清除筛选")}
                  </button>
                  <button className="ghost"
                    onClick={() => { setShowImport(false); setEditingHost(null); setPrefillEntry(null); setShowAddHost(true); }}>
                    <IconPlus size={12} /> {t("添加主机")}
                  </button>
                </div>
              </>
            );
            const firstSection = (title: string, cards: Host[]) => (
              <div className="section">
                <h4>{t(title)}
                  {onLayout && visible.length > 1 && <button type="button" className="ghost host-fold-all"
                    title={groupLabel} aria-label={groupLabel} data-testid="host-fold-all"
                    onClick={() => setExpanded(visible, !collapse)}>
                    {collapse ? <IconChevronsUp size={14} /> : <IconChevronsDown size={14} />}
                  </button>}
                </h4>
                {skeletons}
                {cards.map((c) => renderHostCard(c))}
                {emptyAll}
                {noMatch}
              </div>
            );
            // 本地终端一等公民轮：「本机」置顶节——不过滤链（搜索/标签筛选不影响）、
            // 内置条目（卡片无编辑/删除；右键菜单同轮裁剪）。先于收藏组渲染。
            const localLast = !!actions && !hostQuery && !activeTag;
            const localSection = localHost && (
              <div className="section" data-testid="local-host-section">
                <h4>{t("本机")}</h4>
                {renderHostCard(localHost, true)}
              </div>
            );
            // 契约 §4.2：有收藏 → 「收藏」+「其他主机」两组；无收藏 → 「全部主机」单组。
            // 骨架/空态只随首组渲染一次；rev-r20 L2：全部可见主机均收藏时不渲染空「其他主机」节头
            if (favHosts.length > 0) {
              return (
                <>
                  {!localLast && localSection}
                  {firstSection("收藏", favHosts)}
                  {otherHosts.length > 0 && (
                    <div className="section">
                      <h4>{t("其他主机")}</h4>
                      {otherHosts.map((c) => renderHostCard(c))}
                    </div>
                  )}
                  {localLast && localSection}
                </>
              );
            }
            return (
              <>
                {!localLast && localSection}
                {firstSection("全部主机", otherHosts)}
                {localLast && localSection}
              </>
            );
          })()}
        </div>
        <div className="hb-bottom">
          <SelfMeterSummary />
          <div className={actions ? "workspace-actions" : undefined}>
            {actions}
            <button className={"hb-settings" + (actions ? " rail-btn" + (settingsOpen ? " ts-open" : "") : "")}
              data-testid={actions ? "rail-settings" : undefined}
              title={t("设置（外观 / 终端 / 凭据）")} aria-label={t("设置")}
              onClick={() => dispatchRef.current({ id: "settings" })}>
              <IconSliders size={14} />{!actions && t("设置")}
            </button>
          </div>
        </div>
      </aside>
      <div className="hb-grip" role="separator" aria-orientation="vertical"
        aria-label={t("拖动调整主机栏宽度（200–300 px）")} title={t("拖动调整宽度（200–300 px）")}
        onPointerDown={gripDown} onPointerMove={gripMove} onPointerUp={gripUp}
        onPointerCancel={() => { gripDrag.current = false; }} />
    </>
  );
}
