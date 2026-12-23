import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import App from "./App";
import { t } from "./i18n";
import { APP_READY_EVENT, inTauri } from "./adapter/bridge";
// MiSans VF 先于 styles.css 注册 @font-face（uni-range 分片，浏览器按需取用）：
// 中文 UI 的字形主力——Windows 下中文回退微软雅黑是「土」观感的主因（UX 五轮），
// Latin 仍归 Inter，MiSans 只接 CJK 与 Inter 未覆盖的字形
import "./assets/fonts/misans/MiSansVF.min.css";
import "./styles.css";
import { applyUiFontScale, loadUiFontScale } from "./ui-scale";
import { applyUiDensity, loadUiDensity } from "./ui-density";
import { installTermTouchTapCompat } from "./touch";
import { ASSIST_BALL_SIZES } from "./components/assist-ball";

// 界面字号（KI-024）：必须在首帧前落到根变量——设置里改过档位时，晚一拍恢复
// 会先按 100% 画一帧再跳大，闪得明显。
applyUiFontScale(loadUiFontScale());
// 界面密度（#24）：同样首帧前恢复，避免舒适档画一帧再压矮。
applyUiDensity(loadUiDensity());
// 助力球径三档：同理首帧前恢复（审核轮 review-contract：useEffect 落变量会让
// 存了 s/l 档的用户先按 40px fallback 画一帧再跳档，违反 ui-scale 同款约定）。
try {
  const v = localStorage.getItem("ui.assistBallSize");
  const px = v === "s" ? ASSIST_BALL_SIZES.s : v === "l" ? ASSIST_BALL_SIZES.l : ASSIST_BALL_SIZES.m;
  document.documentElement.style.setProperty("--assist-ball-size", `${px}px`);
} catch { /* 隐私模式忽略：App 内 effect 会再落 */ }

// 平台标记（移动端移植）：Android/iOS webview 上给 <html> 挂 data-platform。
// 样式与功能裁剪都读这个标记——v1 移动范围只保 SSH + tmux，Agent/跨主机编排/
// 资源监控/协作入口在移动端不出现；桌面（含浏览器 demo）完全不受影响。
const ua = navigator.userAgent;
const platform = /Android/i.test(ua) ? "android" : /iPhone|iPad|iPod/i.test(ua) ? "ios" : "";
if (platform) document.documentElement.dataset.platform = platform;

// 终端屏内的触摸点按放行兼容鼠标事件（KI-132）：全局一次，覆盖之后创建的所有终端
// （主终端、分屏、tmux 格子）。桌面无触摸设备时监听器永不触发。
installTermTouchTapCompat();

function armDesktopWindowReveal() {
  // Windows WebView2 的 CSS/React 首帧晚于原生 HWND 创建，持久化外观还会异步
  // 从后端回填。窗口在配置里先隐藏，等 App 报主题就绪后再双 rAF 显示；Rust
  // setup 另有超时兜底，页面脚本异常时不会留下无窗口进程。
  if (!inTauri || platform || !/Windows/i.test(ua)) return;
  window.addEventListener(APP_READY_EVENT, () => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      try {
        const win = getCurrentWindow();
        void win.show().then(() => win.setFocus()).catch(() => {});
      } catch {
        /* Rust 侧 watchdog 会兜底显示 */
      }
    }));
  }, { once: true });
}

// 注意：createRoot 只能调用一次——此前这段代码被复制了两份，两个 React 根
// 同时挂载两个 <App/>，窗口级 keydown 监听随之翻倍（⌘W 一次关两个会话、
// ⌘= 一次步进两号）——T19 走查经审计 55ms 双 session_closed 实锤后修复。
class AppBoundary extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main role="alert" style={{ padding: 24 }}>
      <p>{t("界面遇到错误。重新加载前，请注意未保存的内容可能会丢失。")}</p>
      <button onClick={() => location.reload()}>{t("重新加载界面")}</button>
    </main>;
  }
}

armDesktopWindowReveal();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppBoundary><App /></AppBoundary>
  </React.StrictMode>
);
