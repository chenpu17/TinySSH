import { useState } from "react";
import { t } from "../i18n";
import { IconPersistent } from "../icons";
import type { SessionOffer } from "../workspace/useSessionRetention";

export function SessionOfferBar({offer, enable, dismiss, restore, remoteCount = 0, onViewRemote}: {
  offer: SessionOffer;
  enable: (autoRestore: boolean) => void;
  dismiss: (never: boolean) => void;
  restore: boolean | null;
  remoteCount?: number;
  onViewRemote?: () => void;
}) {
  const [never, setNever] = useState(false);
  const [auto, setAuto] = useState(restore ?? true);
  const hasRemote = offer.probe.installed && remoteCount > 0;
  return <section className="session-offer" data-testid="session-offer" aria-label={t("让远程任务持续运行")}>
    <IconPersistent size={19}/>
    <div>
      <strong>{t("让远程任务持续运行")}</strong>
      <p>{hasRemote
          ? t("此主机已安装助手，远端有 {0} 个运行中的持久会话。", remoteCount)
          : offer.probe.installed ? t("此主机已安装助手。") : t("在远端 ~/.tinyssh 安装助手，无需 root，不新增监听端口。")}
        {hasRemote ? t("可在左侧栏直接接回，或新建独立持久会话。") : t("新会话断开后可继续，当前普通 SSH 的任务不会迁移。")}</p>
      <div className="offer-actions">
        {hasRemote && onViewRemote && <button type="button" className="ghost" data-testid="offer-view-remote" onClick={onViewRemote}>
          {t("查看远端会话")}</button>}
        <button type="button" className="primary" data-testid="offer-enable" onClick={() => enable(auto)}>
          {offer.probe.installed ? t("启用并新建会话") : t("安装并启用")}</button>
        <button type="button" className="ghost" data-testid="offer-decline" onClick={() => dismiss(never)}>{t("暂不启用")}</button>
        <label><input type="checkbox" data-testid="offer-mute" checked={never} onChange={e=>setNever(e.target.checked)}/>{t("此主机不再提醒")}</label>
        {restore === null && <label><input type="checkbox" data-testid="offer-restore" checked={auto} onChange={e=>setAuto(e.target.checked)}/>{t("下次启动自动恢复工作区")}</label>}
      </div>
    </div>
  </section>;
}
