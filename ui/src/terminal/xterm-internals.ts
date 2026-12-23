import type { Terminal } from "@xterm/xterm";

/**
 * xterm.js 6.1 私有 `_core` 字段的唯一适配边界。
 *
 * 上游暂未公开以下能力：单元格像素尺寸（fit / 触屏命中 / 亚行滚动）、WebGL 绘制模型
 * 清理（KI-014）、Linkifier 悬停格重置（KI-133）、Viewport 同步滚动（KI-183/184）、
 * 鼠标上报协议复位（KI-001）、Kitty 键盘协商复位、以及滚轮/IME 底层钩子。
 * 所有调用点均收敛于本模块，升级 xterm 时只需核对此处即可。
 */

export interface XtermScrollableElement {
  getScrollPosition(): { scrollTop: number };
  setScrollPosition(position: { scrollTop: number }): void;
}

export interface XtermViewportInternal {
  _needsSyncOnRender?: boolean;
  _latestYDisp?: number;
  _scrollableElement?: XtermScrollableElement;
}

export interface XtermKittyKeyboardState {
  flags: number;
  mainFlags: number;
  altFlags: number;
  mainStack: number[];
  altStack: number[];
}

export interface XtermMouseStateInternal {
  activeProtocol: string;
}

export interface XtermCoreInternals {
  _renderService?: {
    dimensions?: {
      css?: {
        cell?: { width?: number; height?: number };
      };
    };
    clear?: () => void;
  };
  _linkifier?: {
    value?: { _lastBufferCell?: unknown } | null;
  } | null;
  _viewport?: XtermViewportInternal;
  mouseStateService?: XtermMouseStateInternal;
  coreMouseService?: XtermMouseStateInternal;
  coreService?: {
    kittyKeyboard?: XtermKittyKeyboardState;
  };
}

/** 唯一允许解包 `_core` 的低级出口（供需要 monkey-patch 原型/方法的底层补丁使用）。 */
export function getXtermCore<T = XtermCoreInternals>(term: unknown): T | undefined {
  return (term as { _core?: T } | null | undefined)?._core;
}

/** 读取渲染器 CSS 单元格像素尺寸；渲染器首帧未就绪时返回 null。 */
export function getXtermCellSize(term: Terminal): { width: number; height: number } | null {
  const cell = getXtermCore(term)?._renderService?.dimensions?.css?.cell;
  const width = cell?.width;
  const height = cell?.height;
  return width && height ? { width, height } : null;
}

/** 清空单个终端的绘制模型（不触碰跨终端共享字形图集），缺失时静默跳过。 */
export function clearXtermRenderModel(term: Terminal): void {
  getXtermCore(term)?._renderService?.clear?.();
}

/** 清除 Linkifier 对上一悬停格的记忆，确保触屏重复点击同一链接仍重新识别。 */
export function clearXtermLinkHoverCell(term: Terminal): void {
  const linkifier = getXtermCore(term)?._linkifier?.value;
  if (linkifier) linkifier._lastBufferCell = undefined;
}

/** 获取 xterm Viewport 内部句柄（用于 DEC 2026 满缓冲同步与 macOS 亚行滚动）。 */
export function getXtermViewport(term: Terminal): XtermViewportInternal | undefined {
  return getXtermCore(term)?._viewport;
}

/** 获取鼠标上报协议状态服务（兼容 xterm 6.1 `mouseStateService` 与旧版 `coreMouseService`）。 */
export function getXtermMouseState(term: Terminal): XtermMouseStateInternal | undefined {
  const core = getXtermCore(term);
  return core?.mouseStateService ?? core?.coreMouseService;
}

/** 获取 Kitty 扩展键盘协议协商状态。 */
export function getXtermKittyKeyboard(term: Terminal): XtermKittyKeyboardState | undefined {
  const state = getXtermCore(term)?.coreService?.kittyKeyboard;
  if (
    state &&
    Array.isArray(state.mainStack) &&
    Array.isArray(state.altStack) &&
    [state.flags, state.mainFlags, state.altFlags].every(Number.isInteger)
  ) {
    return state;
  }
  return undefined;
}
