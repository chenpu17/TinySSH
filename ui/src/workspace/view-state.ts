// 面板（Panel）的界面状态：一棵窗格布局树、最大化中的叶子、上次落焦的视图，以及
// 分屏组的落焦半边。设计文档 §5.1 的 Panel 字段（tree / zoom / focus）在运行态的样子。
//
// 这是 Stage 2 的第一刀：这些账原先散在 App.tsx 的四个 ref 里（paneLayoutRef /
// paneZoomRef / paneLastFocusRef / groupFocusRef），各写各的、清理点各在四处。收成
// 一个对象后只有一个存放处——但语义与原先逐字段相同：同一批 Map 实例、同一批写点，
// 只是换了存放处，App 用 useRef 持有它，生命周期与组件一致。
//
// 只放结构与界面状态。tmux 绑定与客户端身份归核心（Stage B，`tmux_view.rs`），
// 前端不在这里记第二本账。
import type { PaneNode } from "../terminal/pane-grid.mjs";

export interface ViewState {
  /** 会话 sid → 用户拖出来的窗格布局树；无条目 = 沿用自动平铺 */
  layout: Map<string, PaneNode>;
  /** 最大化中的叶子：{ sid, name }；name = MAIN_KEY 表示主视图。一次只放大一格 */
  zoom: { sid: string; name: string } | null;
  /** 会话 sid → 该标签上次落焦的视图键（"main" 或 `${sid}:${paneId}`） */
  focus: Map<string, string>;
  /** 分屏组 id → 落焦那一半的 sid */
  groupFocus: Map<string, string>;
}

export function createViewState(): ViewState {
  return { layout: new Map(), zoom: null, focus: new Map(), groupFocus: new Map() };
}
