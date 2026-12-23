/** 终端回滚缓冲与视口同步（主终端专用）：
 *  - `scrollBelow`：普通屏里视口下方还有多少行（= baseY - viewportY），供「回到底部」浮钮；
 *  - `isScrollbackFull`：normal buffer 的 baseY 已触到 options.scrollback——更早的输出被
 *    丢弃，是「回滚已满」提示的唯一判据。
 * tmux 格子的视口由远端接管（copy-mode 时本地 xterm 不滚），不参与这两个提示。 */
import type { Terminal } from "@xterm/xterm";
import { getXtermCellSize, getXtermViewport } from "./xterm-internals";

export function scrollBelow(term: Terminal): number {
  const b = term.buffer.active;
  if (b.type !== "normal") return 0;
  return Math.max(0, b.baseY - b.viewportY);
}

export function isScrollbackFull(term: Terminal): boolean {
  const b = term.buffer.active;
  const cap = term.options.scrollback ?? 0;
  return b.type === "normal" && cap > 0 && b.baseY >= cap;
}

/**
 * KI-183：xterm 6.1 在 DEC 2026 同步输出期间推迟更新滚动条。满缓冲裁头时
 * viewportY 已减小，下一帧前的滚轮却仍从旧 scrollTop 起算，会把文本往回推。
 * 每批解析完仅补偿裁掉的整行，保留触控板累计的亚行位移。跟随底部时交给 xterm。
 */
export function syncTrimmedScrollback(term: Terminal): void {
  const viewport = getXtermViewport(term);
  if (!viewport?._needsSyncOnRender || !isScrollbackFull(term)) return;
  const { viewportY, baseY } = term.buffer.active;
  if (viewportY >= baseY) return;
  const scroller = viewport._scrollableElement;
  const height = getXtermCellSize(term)?.height;
  if (!height || !scroller?.getScrollPosition || !scroller.setScrollPosition) return;
  const { scrollTop } = scroller.getScrollPosition();
  const trimmed = Math.round(scrollTop / height) - viewportY;
  if (trimmed <= 0) return;
  scroller.setScrollPosition({ scrollTop: scrollTop - trimmed * height });
  // 防止随后 Viewport._sync 再次对齐整行，吞掉剩余的像素。
  viewport._latestYDisp = viewportY;
}

/**
 * KI-184：WKWebView 精确滚动的 wheelDeltaY = -3 * deltaY。xterm 把这些
 * 输入换算成滚轮刻度再逐次向外取整，同样的手势拆成几次送达会产生不同位移。
 * 用 xterm 自己的像素滚动入口，1 个输入像素走 2 个 CSS 像素，保留最小步长。
 * 行内余量同步施加在整个 screen 上，链接、选区和文字共用坐标。松手不回弹。
 */
export function installMacPixelScroll(term: Terminal): void {
  const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
  const host = screen?.parentElement;
  const scroller = getXtermViewport(term)?._scrollableElement;
  if (!screen || !host?.classList.contains("xterm-scrollable-element") ||
      !scroller?.getScrollPosition || !scroller.setScrollPosition) return;
  const originalOverflow = host.style.overflowY;
  let offset = 0;
  let scrolling = false;
  const reset = () => {
    if (!offset) return;
    offset = 0;
    screen.style.translate = "";
    host.style.overflowY = originalOverflow;
  };
  const wheel = (e: WheelEvent) => {
    const b = term.buffer.active;
    const h = getXtermCellSize(term)?.height;
    const legacy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
    if (!h || e.defaultPrevented || !e.cancelable || !e.deltaY || e.deltaMode !== WheelEvent.DOM_DELTA_PIXEL ||
        e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || legacy !== -3 * e.deltaY ||
        term.modes.mouseTrackingMode !== "none" || b.type !== "normal" || !b.baseY) return;

    e.preventDefault();
    e.stopPropagation();
    // 从实际显示的位置出发。程序跳行及回到底部可能留下不足半行的滚动条余量。
    const start = b.viewportY * h - offset;
    const delta = e.deltaY * 2 * (term.options.scrollSensitivity ?? 1);
    scrolling = true;
    try {
      scroller.setScrollPosition({ scrollTop: start + delta });
    } finally {
      scrolling = false;
    }
    const { scrollTop } = scroller.getScrollPosition();
    if (Math.round(scrollTop / h) !== b.viewportY) return reset();
    const dy = b.viewportY * h - scrollTop;
    if (!dy || (b.viewportY === b.baseY && Math.abs(dy) <= 0.5)) return reset();
    offset = dy;
    host.style.overflowY = "clip";
    screen.style.translate = `0 ${Math.round(dy * devicePixelRatio) / devicePixelRatio}px`;
  };
  host.addEventListener("wheel", wheel, { capture: true, passive: false });
  const subscriptions = [
    term.onResize(reset), term.buffer.onBufferChange(reset), term.onKey(reset),
    term.onScroll(() => {
      if (scrolling || !offset) return;
      // 满缓冲裁头时行号先变、滚动条后变，屏幕内容仍在原位（KI-183）。
      const b = term.buffer.active;
      const h = getXtermCellSize(term)?.height;
      if (h && b.viewportY > 0 && isScrollbackFull(term) &&
          Math.round(scroller.getScrollPosition().scrollTop / h) > b.viewportY) return;
      reset();
    }),
    term.onWriteParsed(() => {
      if (offset && !scrollBelow(term)) reset();
    }),
  ];
  term.loadAddon({
    activate() {},
    dispose() {
      reset();
      host.removeEventListener("wheel", wheel, true);
      for (const sub of subscriptions) sub.dispose();
    },
  });
}
