import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { t } from "../i18n";

// Windows 无边框窗口，按钮操作后立即校准，系统贴靠和连续拖拽走防抖。
export function WinControls() {
  const [maxed, setMaxed] = useState(false);
  const revision = useRef(0);
  const probe = useCallback(async () => {
    const id = ++revision.current;
    try {
      const value = await getCurrentWindow().isMaximized();
      if (id === revision.current) setMaxed(value);
    } catch { /* 窗口已关闭 */ }
  }, []);
  useEffect(() => {
    const win = getCurrentWindow();
    let alive = true;
    let timer: number | undefined;
    void probe();
    const subscription = win.onResized(() => {
      if (!alive) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(probe, 200);
    }).catch(() => undefined);
    return () => {
      alive = false;
      revision.current++;
      window.clearTimeout(timer);
      void subscription.then((off) => off?.()).catch(() => {});
    };
  }, [probe]);
  return (
    <div className="win-controls" role="group" aria-label={t("窗口控制")} data-testid="win-controls">
      <button className="wc-btn" title={t("最小化")} aria-label={t("最小化窗口")}
        onClick={() => void getCurrentWindow().minimize()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" strokeWidth="1" /></svg>
      </button>
      <button className="wc-btn" title={maxed ? t("还原") : t("最大化")} aria-label={maxed ? t("还原窗口") : t("最大化窗口")}
        onClick={() => void getCurrentWindow().toggleMaximize().then(probe).catch(() => {})}>
        {maxed ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M3 0.5h6.5V7" fill="none" stroke="currentColor" strokeWidth="1" />
            <rect x="0.5" y="3" width="6.5" height="6.5" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" />
          </svg>
        )}
      </button>
      <button className="wc-btn wc-close" title={t("关闭")} aria-label={t("关闭窗口")}
        onClick={() => void getCurrentWindow().close()}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" /></svg>
      </button>
    </div>
  );
}
