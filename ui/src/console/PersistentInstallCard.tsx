import { useState } from "react";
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
  onAuthorize: () => void;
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
  onAuthorize,
  onDecline,
}: PersistentInstallCardProps) {
  const [showOffline, setShowOffline] = useState(false);
  const canProceed = supported || installed || bundleDir.trim().length > 0;

  return (
    <div className="conn-timeline-overlay" data-testid="persistent-install-card">
      <div className="conn-timeline-card pi-card" role="dialog" aria-modal="true" aria-label={t("安装持久会话助手")}>
        <div className="conn-timeline-head">
          <span className="conn-timeline-host">{t("启用原生持久会话")}</span>
          <span className="dim mono">{hostName}</span>
        </div>
        <p className="pi-desc">
          {installed
            ? t("检测到远端已部署 tinyssh-sessiond，可直接通过单条多路复用通道接入持久会话，断网或合盖后任务持续存活。")
            : t("将在远端用户私有目录部署轻量助手 tinyssh-sessiond，断网或合盖后远端任务与 Claude Code / Codex 会话持续存活。")}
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
        {statusMessage && (
          <div className="pi-status mono" data-testid="persistent-install-status">
            {statusMessage}
          </div>
        )}
        <div className="pi-actions">
          <button type="button" className="ghost" disabled={busy} onClick={onDecline}>
            {t("暂不安装（继续普通 SSH）")}
          </button>
          <button
            type="button"
            className="sc-send-btn"
            disabled={busy || !canProceed}
            onClick={onAuthorize}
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
