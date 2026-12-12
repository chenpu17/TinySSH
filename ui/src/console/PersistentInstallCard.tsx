import { t } from "../i18n";

export interface PersistentInstallCardProps {
  hostName: string;
  targetArch: string;
  version: string;
  sizeLabel: string;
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
  busy = false,
  onAuthorize,
  onDecline,
}: PersistentInstallCardProps) {
  return (
    <div className="conn-timeline-overlay" data-testid="persistent-install-card">
      <div className="conn-timeline-card pi-card" role="dialog" aria-modal="true" aria-label={t("安装持久会话助手")}>
        <div className="conn-timeline-head">
          <span className="conn-timeline-host">{t("启用原生持久会话")}</span>
          <span className="dim mono">{hostName}</span>
        </div>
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
        <ul className="pi-guarantees">
          <li>{t("无需 root 权限、不新增任何网络监听端口")}</li>
          <li>{t("不修改远端 ~/.bashrc / ~/.zshrc，拒绝后保持普通 SSH 零影响")}</li>
          <li>{t("发布产物经签名清单与 SHA-256 校验后原子提交")}</li>
        </ul>
        <div className="pi-actions">
          <button type="button" className="ghost" disabled={busy} onClick={onDecline}>
            {t("暂不安装（继续普通 SSH）")}
          </button>
          <button type="button" className="sc-send-btn" disabled={busy} onClick={onAuthorize}>
            {busy ? t("正在校验并安装…") : t("授权安装并启用")}
          </button>
        </div>
      </div>
    </div>
  );
}
