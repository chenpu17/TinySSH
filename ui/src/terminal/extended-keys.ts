import type { Terminal } from "@xterm/xterm";
import { getXtermKittyKeyboard } from "./xterm-internals";

// 编码、协商、主/备用屏切换全部交给 xterm。仅在退出、断线或用户关闭时
// 清空协商状态。不能向解析队列追加复位串，可能插到分片的 CSI/UTF-8 中间。
export function resetExtendedKeys(term: Terminal) {
  const state = getXtermKittyKeyboard(term);
  if (!state) return false;
  state.flags = state.mainFlags = state.altFlags = 0;
  state.mainStack.length = state.altStack.length = 0;
  return true;
}

export function setExtendedKeys(term: Terminal, enabled: boolean) {
  const supported = resetExtendedKeys(term);
  term.options.vtExtensions = { ...term.options.vtExtensions, kittyKeyboard: enabled && supported };
  return !enabled || supported;
}

// 其他终端未必协商了相同的键盘协议。查询应答和 CSI u 按键只发往源会话。
export function isSessionKeySequence(data: string) {
  return /^\x1b\[(?:\??\d[\d;:]*u|\?1007;[12]\$y)$/.test(data);
}
