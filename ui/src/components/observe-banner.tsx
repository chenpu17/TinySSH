import { IconDetach, IconEye } from "../icons";
import { t } from "../i18n";

export function ObserveBanner({
  busy,
  pulse,
  onTakeControl,
  onDetach,
}: {
  busy: boolean;
  pulse: boolean;
  onTakeControl: () => void;
  onDetach: () => void;
}) {
  return (
    <div
      className={"observe-bar" + (pulse ? " pulse" : "")}
      data-testid="observe-banner"
      data-pulse={pulse ? "1" : undefined}
      role="status"
      aria-live="polite"
    >
      <span className="observe-pill">
        <IconEye size={13} />
        <span>{t("观察模式")}</span>
      </span>
      <span className="observe-desc">
        {t("另一设备正在控制此会话，当前实时同步画面，输入已锁定")}
      </span>
      <span className="observe-actions">
        <button
          type="button"
          className="ghost observe-take"
          data-testid="observe-take-control"
          disabled={busy}
          title={t("另一设备断开连接后，点击可接管此会话的输入控制权")}
          onClick={onTakeControl}
        >
          {busy ? t("接管中…") : t("接管控制")}
        </button>
        <button
          type="button"
          className="ghost observe-detach"
          data-testid="observe-detach"
          disabled={busy}
          title={t("仅断开本机观察，不影响另一设备或远端任务")}
          onClick={onDetach}
        >
          <IconDetach size={13} />
          <span>{t("断开观察")}</span>
        </button>
      </span>
    </div>
  );
}
