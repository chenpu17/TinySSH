// 面板（Panel）的界面状态：一棵窗格布局树、最大化中的视图、上次落焦的视图，以及
// 分屏组的落焦半边。设计文档 §5.1 的 Panel 字段（tree / zoom / focus）在运行态的样子。
//
// 这是 Stage 2 的第一刀：这些账原先散在 App.tsx 的四个 ref 里（paneLayoutRef /
// paneZoomRef / paneLastFocusRef / groupFocusRef），各写各的、清理点各在四处。收成
// 一个对象后只有一个存放处——但语义与原先逐字段相同：同一批 Map 实例、同一批写点，
// 只是换了存放处，App 用 useRef 持有它，生命周期与组件一致。
//
// 窗格布局树、最大化与落焦一律按**视图 id**（viewId）记，不按 tmux 会话名：名字会随
// 远端改名变化，改了名视图还是同一个视图（KI-163）——名字只在存档/恢复边界上翻译
// （见 mapLayoutKeys 与 App 的 collectWorkspace/dress）。主视图的 viewId 在会话建立
// 时确定（`TabState.viewIds`），窗格视图的 viewId 见 `paneViewIds`。
//
// 只放结构与界面状态。tmux 绑定与客户端身份归核心（Stage B，`tmux_view.rs`），
// 前端不在这里记第二本账。
import type { PaneNode } from "../terminal/pane-grid.mjs";

export interface ViewState {
  /** 会话 sid → 用户拖出来的窗格布局树；叶子键 = 视图 id（主视图与各窗格视图）。
   *  无条目 = 沿用自动平铺 */
  layout: Map<string, PaneNode>;
  /** 最大化中的视图：{ sid, viewId }；viewId 等于该会话主视图的 id 表示主视图。
   *  一次只放大一格 */
  zoom: { sid: string; viewId: string } | null;
  /** 会话 sid → 该标签上次落焦的视图 id（主视图或窗格视图） */
  focus: Map<string, string>;
  /** 分屏组 id → 落焦那一半的 sid */
  groupFocus: Map<string, string>;
  /** `${sid}:${tmux 会话名}` → 窗格视图 id。核心给的会话名是重连/重建后的再挂载
   *  锚点（一个面板里核心保证名不重复）；改名时随名搬运，关格/会话关闭即忘。
   *  视图一旦进了布局树/最大化/落焦，名字怎么变都不影响它们。 */
  paneViewIds: Map<string, string>;
}

export function createViewState(): ViewState {
  return { layout: new Map(), zoom: null, focus: new Map(), groupFocus: new Map(), paneViewIds: new Map() };
}

/** 布局树叶子键的翻译器：运行时用 viewId，存档用 tmux 会话名，恢复时再翻回来。
 *  f 返回 null 的叶子表示「这个视图已不在」——摘掉；摘到只剩一格时按 normalize
 *  的口径上提（容器的权重让给幸存的那格），摘空返回 null。 */
export function mapLayoutKeys(
  node: PaneNode | null | undefined,
  f: (key: string) => string | null,
): PaneNode | null {
  if (!node) return null;
  if (node.kids) {
    const kids = node.kids
      .map((k) => mapLayoutKeys(k, f))
      .filter((k): k is PaneNode => !!k);
    if (kids.length === 0) return null;
    if (kids.length === 1) return { ...kids[0], w: node.w };
    return { ...node, kids };
  }
  const key = f(node.key);
  return key === null ? null : { ...node, key };
}
