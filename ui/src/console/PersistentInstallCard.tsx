import { useEffect, useRef, useState } from "react";
import type { AlertTool, PromptState } from "../workspace/foreground-agents";
import { useDialogFocus, friendlyError } from "../app-data";
import { invoke } from "../adapter/bridge";
import type { DaemonRestartReport, DaemonUsage, RemoteDaemonProbe, RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { IconDetach, IconPersistent, IconRefresh, IconSearch, IconStop } from "../icons";
import { localForRemote, remoteKey } from "../workspace/persistent";
import { t } from "../i18n";

import { SessionSymbol } from "../components/session-symbol";
import { agentLabel, resumeOrder, sessionSummary, type ActiveAgents, type HistoryMap } from "../workspace/session-history";

export interface PersistentInstallCardProps {
  history: HistoryMap;
  activeAgents: ActiveAgents;
  hostName: string;
  targetArch: string;
  version: string;
  sizeLabel: string;
  installed?: boolean;
  installedVersion?: string;
  versionState?: RemoteDaemonProbe["version_state"];
  restartPending?: boolean;
  onUpdate: () => void;
  onRestart?: (force: boolean) => Promise<DaemonRestartReport | null>;
  refreshNonce?: number;
  supported?: boolean;
  detail?: string | null;
  statusMessage?: string | null;
  errorMessage?: string | null;
  bundleDir?: string;
  onBundleDirChange?: (dir: string) => void;
  onPickBundleDir?: () => void;
  busy?: boolean;
  target?: SessionInfo;
  autoDetach: boolean;
  setAutoDetach: (on: boolean) => void;
  promptState?: PromptState;
  onLaunch: (target: SessionInfo, tool: AlertTool) => void;
  onAuthorize: (name: string, tool?: AlertTool) => void;
  hostId: string;
  preferPersistent: boolean;
  setPreferred: (checked: boolean) => void;
  sessions: SessionInfo[];
  activeSid: string | null;
  onDetach: (local: SessionInfo) => void;
  onAttach: (ref: RemoteSessionRef, local?: SessionInfo) => void;
  onTerminate: (local: SessionInfo, name: string) => void;
  onRemoteDirectory?: (rows: RemoteSessionRef[]) => void;
  onDecline: () => void;
}

/**
 * Explicit user-consent inline card for installing `tinyssh-sessiond` (TDD §6, v2.0 UX §3.1).
 * Never uploads remote binaries silently; declining leaves Direct/tmux SSH 100% intact.
 */
export function PersistentInstallCard({
  hostName, history, activeAgents,
  targetArch,
  version,
  sizeLabel,
  installed = false, installedVersion, versionState, restartPending = false, onUpdate, onRestart, refreshNonce = 0,
  supported = true,
  detail = null,
  statusMessage = null,
  errorMessage = null,
  bundleDir = "",
  onBundleDirChange,
  onPickBundleDir,
  busy = false,
  target, promptState, onLaunch, autoDetach, setAutoDetach, onAuthorize, hostId, preferPersistent, setPreferred, sessions, onAttach, onTerminate, onRemoteDirectory,
  onDecline, activeSid, onDetach,
}: PersistentInstallCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(true, ref);
  const [tool, setTool] = useState<AlertTool | "">("");
  const [supportsAlerts, setSupportsAlerts] = useState<boolean>();
  const legacy = promptState === "legacy" || supportsAlerts === false;
  const canLaunch = target?.state === "Connected" && activeSid === target.id && !target.persistent_read_only && promptState === "ready";
  const alertHint = t("仅本次启动启用状态提醒，不改配置文件。请在工具内核对信任提示。");
  const [name, setName] = useState("");
  const [revision, setRevision] = useState(0);
  const [usage, setUsage] = useState<DaemonUsage | null | undefined>();
  const targetSid = target?.id;
  const [running, setRunning] = useState<string | null>();
  const [remote, setRemote] = useState<RemoteSessionRef[] | null>(null);
  const [failure, setFailure] = useState("");
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState<number | null>(null);
  const restartBtnRef = useRef<HTMLButtonElement>(null);
  const restartCancelRef = useRef<HTMLButtonElement>(null);
  const restoreRestartFocusRef = useRef(false);
  const needle = filter.trim().toLowerCase();
  const visible = remote && resumeOrder(remote, history).map(row => {
    const local = localForRemote(sessions, row);
    const project = local && activeAgents.get(local.id)?.project;
    return { row, local, project, ...sessionSummary(row, hostName, history, undefined, project) };
  }).filter(item => [item.name, item.row.name, item.row.session_id, agentLabel(item.row.foreground_agent), item.tool, item.project].join(" ").toLowerCase().includes(needle))
    .sort((a, b) => Number(b.local?.id === activeSid) - Number(a.local?.id === activeSid));
  useEffect(() => {
    if (!installed) return;
    let active = true;
    setLoading(true);
    setFailure("");
    setUsage(undefined);
    setRunning(undefined);
    invoke("list_remote_sessions", { hostId }).then(([version, rows, alerts]) => {
      if (!active) return;
      setSupportsAlerts(alerts);
      setRunning(version);
      setRemote(rows);
      onRemoteDirectory?.(rows);
      // Listing can start an idle daemon. Sample only after it returns, once per refresh.
      if (!targetSid) { setUsage(null); return; }
      void invoke("persistent_daemon_usage", { sid: targetSid })
        .then(value => { if (active) setUsage(value); })
        .catch(() => { if (active) setUsage(null); });
    }).catch(e => { if (active) setFailure(friendlyError(e)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [installed, hostId, targetSid, revision, refreshNonce]);
  const [showOffline, setShowOffline] = useState(false);
  const offlineRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (showOffline) offlineRow.current?.scrollIntoView({block: "nearest"});
  }, [showOffline, tool]);
  const canUpdate = installed && versionState === "older" && supported;
  const pendingVersion = Boolean(running && installedVersion && running !== installedVersion);
  const legacyNeedsRestart = Boolean(
    !running && !loading && !failure && remote !== null &&
    versionState === "current" && (supportsAlerts === false || promptState === "legacy")
  );
  const showPendingHint = Boolean(pendingVersion || legacyNeedsRestart || restartPending);
  const canRestart = Boolean(
    onRestart && !loading && !failure && remote !== null &&
    versionState !== "incompatible" && showPendingHint
  );
  useEffect(() => {
    if (!loading && !canRestart) setConfirmRestart(null);
  }, [loading, canRestart]);
  useEffect(() => {
    if (confirmRestart !== null) {
      restartCancelRef.current?.focus();
    } else if (restoreRestartFocusRef.current) {
      restoreRestartFocusRef.current = false;
      restartBtnRef.current?.focus();
    }
  }, [confirmRestart]);
  const triggerRestart = async () => {
    if (!onRestart || busy || loading) return;
    const count = remote?.length ?? 0;
    if (count > 0) {
      setConfirmRestart(count);
      return;
    }
    const report = await onRestart(false);
    if (report && !report.restarted && report.active_sessions > 0) {
      setConfirmRestart(report.active_sessions);
    }
  };
  const canProceed = supported || installed || bundleDir.trim().length > 0;

  return (
    <div className="conn-timeline-overlay pi-overlay" data-testid="persistent-install-card">
      <div ref={ref} className="conn-timeline-card pi-card" role="dialog" aria-modal="true" aria-label={installed ? t("持久会话") : t("安装持久会话助手")}>
        <div className="conn-timeline-head">
          <span className="pi-symbol"><IconPersistent size={19} /></span>
          <span className="conn-timeline-host">{installed ? t("持久会话") : t("启用原生持久会话")}</span>
          <bdi className="dim mono" title={hostName}>{hostName}</bdi>
        </div>
        <div className="pi-body">
          {!target?.persistent && <p className="pi-note" data-testid="direct-retention-info">
            {t("当前是普通 SSH。新建会话不会接管这里正在运行的程序，请保留原标签。")}
          </p>}
          {target?.persistent && <div className="pi-agent" data-testid="persistent-launch">
            {legacy ? <small>{t("带提醒启动需要新版助手，请在任务结束后更新并重启助手")}</small> :
              <>
                <div className="pi-agent-row">
                  <strong>{t("在当前标签带提醒启动")}</strong>
                  {(["codex","claude"] as const).map(id => <button type="button" key={id} className="ghost"
                    data-testid={"launch-" + id} disabled={busy || !canLaunch} onClick={() => onLaunch(target,id)}>
                    <SessionSymbol name={agentLabel(id)!} />{agentLabel(id)}
                  </button>)}
                </div>
                <small>{target.persistent_read_only ? t("请先接回可写会话") : canLaunch ? alertHint : t("请先回到空闲的 Bash 或 Zsh 提示符")}</small>
              </>}
          </div>}
          {legacy && !target?.persistent && <p className="pi-note">{t("带提醒启动需要新版助手，请在任务结束后更新并重启助手")}</p>}
          {installed && !hostId.startsWith("quick-") && <label className="pi-default">
            <input type="checkbox" data-testid="persistent-default" disabled={busy} checked={preferPersistent}
              onChange={e => setPreferred(e.target.checked)} />
            {t("此主机的新会话默认保持运行")}
          </label>}
          {installed && <label className="pi-default">
            <input type="checkbox" data-testid="auto-detach" disabled={busy} checked={autoDetach}
              onChange={e => setAutoDetach(e.target.checked)} />
            {t("所有主机关闭持久标签时直接断开")}
          </label>}
          {installed && <div className="pi-version" data-testid="helper-version">
            <div title={targetArch}>{t("已安装助手")} <bdi className="mono">{installedVersion ? "v" + installedVersion : t("版本未知")}</bdi></div>
            {!loading && <div className="pi-runtime" data-testid="helper-runtime">
              {running ? <>{t("正在运行")} <bdi className="mono">v{running}</bdi></> : t("运行版本未知")}
            </div>}
            {showPendingHint && (
              <small className="pi-pending" data-testid="helper-pending">
                {t("磁盘版本将在助手下次启动时生效，当前会话不受影响。")}
              </small>
            )}
            {((canRestart && confirmRestart === null) || canUpdate) && (
              <div className="pi-version-actions">
                {canRestart && confirmRestart === null && (
                  <button ref={restartBtnRef} type="button" className="ghost sc-pill-btn" data-testid="helper-restart" disabled={busy || loading}
                    onClick={() => void triggerRestart()}>
                    {t("重启助手以生效")}
                  </button>
                )}
                {canUpdate && (
                  <button type="button" className="ghost sc-pill-btn" data-testid="helper-update" disabled={busy || loading}
                    onClick={onUpdate}>{t("授权更新至 v{0}", version)}</button>
                )}
              </div>
            )}
            {confirmRestart !== null && (
              <div className="pi-restart-confirm" data-testid="helper-restart-confirm">
                <p role="status">{t("当前有 {0} 个运行中的持久会话。立即重启助手会先结束这些远端任务并切换到新版；如不想中断，请等任务结束后再重启。", String(confirmRestart))}</p>
                <div className="pi-restart-actions">
                  <button ref={restartCancelRef} type="button" className="ghost" data-testid="helper-restart-cancel" disabled={busy}
                    onClick={() => { restoreRestartFocusRef.current = true; setConfirmRestart(null); }}>
                    {t("取消")}
                  </button>
                  <button type="button" className="ghost-danger" data-testid="helper-restart-force" disabled={busy}
                    onClick={() => { setConfirmRestart(null); void onRestart?.(true); }}>
                    {t("结束会话并重启助手")}
                  </button>
                </div>
              </div>
            )}
            {canUpdate ? (
              <small className="pi-update-hint">{t("验签后更新磁盘文件；无运行中会话时自动重启生效，有任务时保持运行不中断。")}</small>
            ) : <small className="pi-update-hint">{versionState === "current" ? t("已是目标版本") :
              versionState === "newer" ? t("远端版本较新，保留现有版本") :
              versionState === "incompatible" ? t("协议版本不同，请先检查兼容性") : t("无法确认兼容性，保留现有版本")}</small>}
          </div>}
          {installed ? <>
            <div className="pi-directory-head">
              <span>{t("运行中")}{remote && !failure && ` · ${remote.length}`}</span>
              <small className="pi-usage" data-testid="helper-usage"
                title={[targetArch, t("仅统计常驻助手进程，排除桥接和会话内程序。CPU 以单核为 100%，内存为常驻集。打开或刷新时采样。")].join(" · ")}>
                {failure || usage === null ? t("助手占用暂不可用") : !usage ? t("正在采样助手占用…") : <>
                  <span>{t("助手")} CPU <b>{usage.cpu_percent.toFixed(1)}%</b></span>
                  <span>{t("内存")} <b>{(usage.rss_kib / 1024).toFixed(1)} MiB</b></span>
                </>}
              </small>
              <button className="ghost icon-btn" disabled={busy || loading || (!failure && usage === undefined)} title={t("刷新")} aria-label={t("刷新")}
                onClick={() => setRevision(n => n + 1)}><IconRefresh size={14} /></button>
            </div>
            {remote && (remote.length > 3 || filter) && (
              <label className="pi-filter">
                <IconSearch size={14} />
                <input type="search" value={filter} placeholder={t("搜索会话名、工具或 ID")} aria-label={t("搜索会话名、工具或 ID")}
                  data-testid="persistent-filter" onChange={e => setFilter(e.target.value)} />
              </label>
            )}
            <div className="pi-directory" data-testid="persistent-directory" aria-busy={loading}>
              {failure ? <div role="alert">{failure}</div> : !remote ? t("正在查询远端会话…") :
                !remote.length ? t("暂无运行中的持久会话") : !visible?.length ? t("未找到匹配的持久会话") : visible.map(({ row, local, name: displayName, tool }) => {
                  const current = local?.id === activeSid;
                  const agent = (local && activeAgents.get(local.id)?.name) || agentLabel(row.foreground_agent);
                  return <div className="pi-row" key={remoteKey(row)} aria-current={current || undefined}>
                    <SessionSymbol name={agent || displayName} tool={tool} />
                    <span className="pi-identity"><bdi title={[displayName, agent ? t("{0} 运行中", agent) : tool && t("最近使用过 {0}", tool)].filter(Boolean).join(" · ")}>{displayName}</bdi>
                      <small className="mono dim">{row.cols} × {row.rows} · {row.session_id.slice(0, 8)}</small>
                    </span>
                    <div className="pi-row-actions">
                      {local?.persistent_read_only && <small className="pi-observe">{t("观察中")}</small>}
                      <button type="button" className="ghost pi-attach" disabled={busy || loading} data-testid="persistent-attach"
                        onClick={() => onAttach(row, local)}>{current ? t("当前会话") : local ? t("切换到标签") : t("继续")}</button>
                      {local && <button type="button" className="ghost icon-btn" title={t("断开连接")}
                        aria-label={t("断开连接")} disabled={busy || loading} data-testid="persistent-detach"
                        onClick={() => onDetach(local)}><IconDetach size={16} /></button>}
                      {local && !local.persistent_read_only && <button className="ghost icon-btn pi-stop" title={t("终止远端任务")}
                        aria-label={t("终止远端任务")} disabled={busy || loading} data-testid="persistent-terminate"
                        onClick={() => onTerminate(local, displayName)}><IconStop size={14} /></button>}
                    </div>
                  </div>;
                })}
            </div>
            {remote?.length && !failure ? <p className="pi-note">{t("断开后任务继续运行，结束会话将停止远端任务。")}</p> : null}
          </> : <>
          <p className="pi-desc">
            {t("将在远端用户私有目录部署轻量助手 tinyssh-sessiond，断网或合盖后远端任务与 Claude Code / Codex 会话持续存活。")}
          </p>
          <dl className="pi-meta mono">
            <dt>{t("目标平台")}</dt>
            <dd>{targetArch}</dd>
            <dt>{t("版本与体积")}</dt>
            <dd>v{version} · {sizeLabel}</dd>
            <dt>{t("安装路径")}</dt>
            <dd>~/.tinyssh/sessiond/versions/{version}/</dd>
          </dl>
          {detail && !supported && (
            <div className="sc-trunc-note" data-testid="persistent-unsupported-note">
              {detail}
            </div>
          )}
          <ul className="pi-guarantees">
            <li>{t("无需 root 权限、不新增任何网络监听端口")}</li>
            <li>{t("不修改远端 ~/.bashrc / ~/.zshrc，拒绝后保持普通 SSH 零影响")}</li>
            <li>{t("发布产物经 Ed25519 签名清单与 SHA-256 校验后原子提交")}</li>
          </ul>
          </>}
          {(!installed || canUpdate) && onBundleDirChange && (
            <div className="pi-offline">
              <button
                type="button"
                className="ghost pi-offline-toggle"
                aria-expanded={showOffline}
                disabled={busy}
                onClick={() => setShowOffline((v) => !v)}
              >
                {showOffline ? t("收起离线包选项") : t("内网主机？指定本地离线助手目录（可选）")}
              </button>
              {showOffline && (
                <div className="pi-offline-row" ref={offlineRow}>
                  <input
                    type="text"
                    className="sc-filter-input mono"
                    data-testid="persistent-bundle-dir-input"
                    placeholder={t("含二进制、.manifest.json 与 .sig 的本地目录路径")}
                    value={bundleDir}
                    disabled={busy}
                    onChange={(e) => onBundleDirChange(e.target.value)}
                  />
                  {onPickBundleDir && (
                    <button
                      type="button"
                      className="ghost sc-pill-btn"
                      disabled={busy}
                      onClick={onPickBundleDir}
                    >
                      {t("选择目录")}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {!installed && !hostId.startsWith("quick-") && <p className="pi-note">{t("启用后，此主机的新会话默认保持运行。")}</p>}
          {statusMessage && (
            <div className="pi-status mono" data-testid="persistent-install-status">
              {statusMessage}
            </div>
          )}
          {errorMessage && (
            <div className="sc-trunc-note" role="alert" data-testid="persistent-install-error">
              {errorMessage}
            </div>
          )}
        </div>
        <div className="pi-new">
          <label className="pi-create">
            {t("新建会话")}
            <input value={name} disabled={busy} placeholder={hostName} maxLength={64} data-testid="persistent-name"
              onChange={e => setName(e.currentTarget.value)} />
          </label>
          {!legacy && <label className="pi-create">{t("启动方式")}
            <select data-testid="persistent-tool" value={tool} disabled={busy}
              onChange={e => setTool(e.target.value as AlertTool | "")}>
              <option value="">{t("仅打开终端")}</option>
              <option value="codex">Codex · {t("带提醒启动")}</option>
              <option value="claude">Claude Code · {t("带提醒启动")}</option>
            </select>
          </label>}
        </div>
        {!legacy && tool && <small className="pi-agent-hint">{alertHint}</small>}
        <div className="pi-actions">
          <button type="button" className="ghost" disabled={busy} onClick={onDecline}>
            {installed ? t("关闭") : t("暂不安装（继续普通 SSH）")}
          </button>
          <button
            type="button"
            className="sc-send-btn"
            disabled={busy || !canProceed}
            onClick={() => onAuthorize(name.trim() || hostName, legacy ? undefined : tool || undefined)}
          >
            {busy
              ? (statusMessage || t("正在校验并启用…"))
              : installed
                ? t("新建会话")
                : t("安装并启用")}
          </button>
        </div>
      </div>
    </div>
  );
}
