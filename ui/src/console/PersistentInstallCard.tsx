import { useEffect, useRef, useState } from "react";
import { useDialogFocus, friendlyError } from "../app-data";
import { invoke } from "../adapter/bridge";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { IconDetach, IconPersistent, IconRefresh, IconSearch, IconStop, IconTerminal } from "../icons";
import { localForRemote, remoteKey } from "../workspace/persistent";
import { t } from "../i18n";

export interface PersistentInstallCardProps {
  hostName: string;
  targetArch: string;
  version: string;
  sizeLabel: string;
  installed?: boolean;
  supported?: boolean;
  detail?: string | null;
  statusMessage?: string | null;
  bundleDir?: string;
  onBundleDirChange?: (dir: string) => void;
  onPickBundleDir?: () => void;
  busy?: boolean;
  onAuthorize: (name: string) => void;
  hostId: string;
  preferPersistent: boolean;
  setPreferred: (checked: boolean) => void;
  sessions: SessionInfo[];
  activeSid: string | null;
  onDetach: (local: SessionInfo) => void;
  onAttach: (ref: RemoteSessionRef, local?: SessionInfo) => void;
  onTerminate: (local: SessionInfo, name: string) => void;
  onDecline: () => void;
}

/**
 * Explicit user-consent inline card for installing `tinyssh-sessiond` (TDD §6, v2.0 UX §3.1).
 * Never uploads remote binaries silently; declining leaves Direct/tmux SSH 100% intact.
 */
export function PersistentInstallCard({
  hostName,
  targetArch,
  version,
  sizeLabel,
  installed = false,
  supported = true,
  detail = null,
  statusMessage = null,
  bundleDir = "",
  onBundleDirChange,
  onPickBundleDir,
  busy = false,
  onAuthorize, hostId, preferPersistent, setPreferred, sessions, onAttach, onTerminate,
  onDecline, activeSid, onDetach,
}: PersistentInstallCardProps) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(true, ref);
  const [name, setName] = useState("");
  const [revision, setRevision] = useState(0);
  const [remote, setRemote] = useState<RemoteSessionRef[] | null>(null);
  const [failure, setFailure] = useState("");
  const [filter, setFilter] = useState("");
  const [loading, setLoading] = useState(false);
  const needle = filter.trim().toLowerCase();
  const visible = remote?.filter(row => !needle ||
    (row.name + " " + row.session_id).toLowerCase().includes(needle))
    .map(row => ({ row, local: localForRemote(sessions, row) }))
    .sort((a, b) => Number(b.local?.id === activeSid) - Number(a.local?.id === activeSid));
  useEffect(() => {
    if (!installed) return;
    let active = true;
    setLoading(true);
    setFailure("");
    invoke("list_remote_sessions", { hostId }).then(rows => {
      if (active) setRemote(rows);
    }).catch(e => { if (active) setFailure(friendlyError(e)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [installed, hostId, revision]);
  const [showOffline, setShowOffline] = useState(false);
  const canProceed = supported || installed || bundleDir.trim().length > 0;

  return (
    <div className="conn-timeline-overlay pi-overlay" data-testid="persistent-install-card">
      <div ref={ref} className="conn-timeline-card pi-card" role="dialog" aria-modal="true" aria-label={installed ? t("持久会话") : t("安装持久会话助手")}>
        <div className="conn-timeline-head">
          <span className="pi-symbol"><IconPersistent size={19} /></span>
          <span className="conn-timeline-host">{installed ? t("持久会话") : t("启用原生持久会话")}</span>
          <bdi className="dim mono" title={hostName}>{hostName}</bdi>
        </div>
        {installed ? <>
          <div className="pi-directory-head">
            <span>{t("运行中")}{remote && !failure && ` · ${remote.length}`}</span>
            <small className="dim">{targetArch} · {t("已安装")}</small>
            <button className="ghost icon-btn" disabled={busy || loading} title={t("刷新")} aria-label={t("刷新")}
              onClick={() => setRevision(n => n + 1)}><IconRefresh size={14} /></button>
          </div>
          {remote && (remote.length > 3 || filter) && (
            <label className="pi-filter">
              <IconSearch size={14} />
              <input type="search" value={filter} placeholder={t("搜索会话名称或 ID")} aria-label={t("搜索会话名称或 ID")}
                data-testid="persistent-filter" onChange={e => setFilter(e.target.value)} />
            </label>
          )}
          <div className="pi-directory" data-testid="persistent-directory" aria-busy={loading}>
            {failure ? <div role="alert">{failure}</div> : !remote ? t("正在查询远端会话…") :
              !remote.length ? t("暂无运行中的持久会话") : !visible?.length ? t("未找到匹配的持久会话") : visible.map(({ row, local }) => {
                const current = local?.id === activeSid;
                return <div className="pi-row" key={remoteKey(row)} aria-current={current || undefined}>
                  {local ? <IconTerminal size={16} /> : <IconPersistent size={16} />}
                  <span className="pi-identity"><bdi title={row.name}>{row.name}</bdi>
                    <small className="mono dim">{row.cols} × {row.rows} · {row.session_id.slice(0, 8)}</small>
                  </span>
                  <div className="pi-row-actions">
                    {local?.persistent_read_only && <small>{t("只读")}</small>}
                    <button type="button" className="ghost pi-attach" disabled={busy || loading} data-testid="persistent-attach"
                      onClick={() => onAttach(row, local)}>{current ? t("当前会话") : local ? t("切换到标签") : t("接回")}</button>
                    {local && <button type="button" className="ghost icon-btn" title={t("分离会话")}
                      aria-label={t("分离会话")} disabled={busy || loading} data-testid="persistent-detach"
                      onClick={() => onDetach(local)}><IconDetach size={16} /></button>}
                    {local && !local.persistent_read_only && <button className="ghost icon-btn pi-stop" title={t("终止远端任务")}
                      aria-label={t("终止远端任务")} disabled={busy || loading} data-testid="persistent-terminate"
                      onClick={() => onTerminate(local, row.name)}><IconStop size={14} /></button>}
                  </div>
                </div>;
              })}
          </div>
          {remote?.length && !failure ? <p className="pi-note">{t("分离后任务继续运行，终止将结束远端任务。")}</p> : null}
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
        {!installed && onBundleDirChange && (
          <div className="pi-offline">
            <button
              type="button"
              className="ghost pi-offline-toggle"
              disabled={busy}
              onClick={() => setShowOffline((v) => !v)}
            >
              {showOffline ? t("收起离线包选项") : t("内网主机？指定本地离线助手目录（可选）")}
            </button>
            {showOffline && (
              <div className="pi-offline-row">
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
        </>}
        <label className="pi-create">
          {t("新建持久会话")}
          <input value={name} disabled={busy} placeholder={hostName} maxLength={64} data-testid="persistent-name"
            onChange={e => setName(e.currentTarget.value)} />
        </label>
        {installed && <label className="pi-default">
          <input type="checkbox" data-testid="persistent-default" disabled={busy} checked={preferPersistent}
            onChange={e => setPreferred(e.target.checked)} />
          {t("此主机默认使用持久会话")}
        </label>}
        {statusMessage && (
          <div className="pi-status mono" data-testid="persistent-install-status">
            {statusMessage}
          </div>
        )}
        <div className="pi-actions">
          <button type="button" className="ghost" disabled={busy} onClick={onDecline}>
            {installed ? t("关闭") : t("暂不安装（继续普通 SSH）")}
          </button>
          <button
            type="button"
            className="sc-send-btn"
            disabled={busy || !canProceed}
            onClick={() => onAuthorize(name.trim() || hostName)}
          >
            {busy
              ? (statusMessage || t("正在校验并启用…"))
              : installed
                ? t("立即启用持久会话")
                : t("授权安装并启用")}
          </button>
        </div>
      </div>
    </div>
  );
}
