import type { PersistentResumeQuality } from "../adapter/wire";
import { t } from "../i18n";

// 同一份恢复报告在通知和流式历史中使用相同的结论。未知状态不能显示为恢复成功。
export function resumeStatus(quality: PersistentResumeQuality) {
  switch (quality) {
    case "exact_warm": return { ok: true, text: t("原生持久会话 · 已接入") };
    case "remote_authoritative_snapshot": return { ok: true, text: t("原生持久会话 · 已从远端快照恢复") };
    case "degraded_gap": return { ok: false, text: t("回放不完整，请核对远端任务状态") };
    case "lost": return { ok: false, text: t("持久会话已丢失，请检查远端任务") };
    default: return { ok: false, text: t("无法确认恢复结果，请检查远端任务") };
  }
}
