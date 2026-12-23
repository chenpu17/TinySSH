import { entities } from "../term-links";
import type { ReactNode, MouseEvent } from "react";
import { t } from "../i18n";

// Chromium 中，若按下时内联元素获得焦点，从首字符左半边开始的拖选会被吞掉。
// 只在这次鼠标按下的默认动作期间让正文接收选区，保留 Tab / Enter 的键盘操作。
function startLinkSelection(event: MouseEvent<HTMLSpanElement>) {
  if (event.button !== 0) return;
  const path = event.currentTarget;
  path.removeAttribute("tabindex");
  window.setTimeout(() => { path.tabIndex = 0; }, 0);
}

// 拖选链接正文时浏览器仍可能派发 click。键盘与辅助技术产生的 click 不受影响。
function selectingLink(event: MouseEvent<HTMLElement>) {
  const selection = event.currentTarget.ownerDocument.getSelection();
  return event.detail > 0 && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true);
}

// WebKit 会优先拖动原生超链接，即使设置 draggable=false 仍可能吞选区。
// 网址与路径共用可选中的文本节点，跳转统一经过应用现有的打开逻辑。
function OutputLink({ text, path, open }: { text: string; path?: string; open: () => void }) {
  return (
    <span role="link" tabIndex={0}
      className={path ? "sc-path-link" : "sc-link"}
      data-testid={path ? "sc-path-link" : "sc-url-link"}
      data-path={path}
      title={path ? t("预览或定位 {0}", text) : text}
      onMouseDown={startLinkSelection}
      onMouseUp={event => { event.currentTarget.tabIndex = 0; }}
      onKeyDown={event => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) open();
      }}
      onClick={event => {
        event.preventDefault();
        event.stopPropagation();
        if (!selectingLink(event)) open();
      }}
    >{text}</span>
  );
}

interface SgrStyle {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  fg: string | null;
}

const DEFAULT_STYLE: SgrStyle = {
  bold: false,
  dim: false,
  italic: false,
  underline: false,
  fg: null,
};

/** Map standard ANSI SGR foreground codes strictly to semantic CSS classes (theme & WCAG safe). */
function sgrFgClass(code: number): string | null {
  switch (code) {
    case 31:
    case 91:
      return "sc-fg-err";
    case 32:
    case 92:
      return "sc-fg-ok";
    case 33:
    case 93:
      return "sc-fg-warn";
    case 34:
      return "sc-fg-blue";
    case 94:
      return "sc-fg-bright-blue";
    case 36:
    case 96:
      return "sc-fg-accent";
    case 35:
    case 95:
      return "sc-fg-accent";
    case 90:
      return "sc-fg-dim";
    default:
      return null;
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_SGR_RE = /\x1b\[([0-9;]*)m/g;
// 先合并同一逻辑行的 SGR 片段再识别链接。普通文本按原有样式拆回去。
type Run = { end: number; style: string };
function linkRuns(text: string, runs: Run[], onUrl?: (url: string) => void, onPath?: (path: string) => void) {
  const out: ReactNode[] = [];
  let at = 0, run = 0;
  function plain(end: number) {
    while (at < end) {
      while (runs[run] && runs[run].end <= at) run++;
      const next = Math.min(runs[run]?.end ?? end, end);
      const part = text.slice(at, next);
      out.push(runs[run]?.style ? <span key={at} className={runs[run].style}>{part}</span> : part);
      at = next;
    }
  }
  for (const hit of entities(text)) {
    const open = hit.url ? onUrl : onPath;
    if (!open || (!hit.url && hit.path.startsWith("/dev/"))) continue;
    plain(hit.start);
    out.push(<OutputLink key={hit.start} text={hit.text} path={hit.url ? undefined : hit.path}
      open={() => open(hit.text)} />);
    at = hit.end;
  }
  plain(text.length);
  return out;
}

/**
 * Render terminal command output with lightweight ANSI SGR styling + clickable URLs & SFTP file paths,
 * using 100% semantic theme CSS classes so all 18 themes & E-Ink stay WCAG 4.5:1 compliant.
 */
export function renderAnsiOutput(
  raw: string,
  onOpenUrl?: (url: string) => void,
  onOpenPath?: (path: string) => void,
): ReactNode {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\n$/, "");
  // Fast path: no ESC sequences at all -> linkify URLs & file paths directly.
  if (!normalized.includes("\x1b[")) {
    return linkRuns(normalized, [], onOpenUrl, onOpenPath);
  }

  const runs: Run[] = [];
  let text = "";
  let style: SgrStyle = { ...DEFAULT_STYLE };
  let last = 0;

  ANSI_SGR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushSegment = (chunk: string) => {
    if (!chunk) return;
    const classes: string[] = [];
    if (style.bold) classes.push("sc-ansi-bold");
    if (style.dim) classes.push("sc-ansi-dim");
    if (style.italic) classes.push("sc-ansi-italic");
    if (style.underline) classes.push("sc-ansi-ul");
    if (style.fg) classes.push(style.fg);
    text += chunk;
    runs.push({ end: text.length, style: classes.join(" ") });
  };

  while ((match = ANSI_SGR_RE.exec(normalized)) !== null) {
    if (match.index > last) {
      pushSegment(normalized.slice(last, match.index));
    }
    const params = match[1] === "" ? [0] : match[1].split(";").map((n) => Number(n) || 0);
    for (let i = 0; i < params.length; i++) {
      const code = params[i];
      if (code === 0) {
        style = { ...DEFAULT_STYLE };
      } else if (code === 1) {
        style = { ...style, bold: true };
      } else if (code === 2) {
        style = { ...style, dim: true };
      } else if (code === 3) {
        style = { ...style, italic: true };
      } else if (code === 4) {
        style = { ...style, underline: true };
      } else if (code === 22) {
        style = { ...style, bold: false, dim: false };
      } else if (code === 23) {
        style = { ...style, italic: false };
      } else if (code === 24) {
        style = { ...style, underline: false };
      } else if (code === 39) {
        style = { ...style, fg: null };
      } else if ((code === 38 || code === 48 || code === 58) && (params[i + 1] === 5 || params[i + 1] === 2)) {
        // Skip extended 256/24-bit sequences cleanly without breaking remaining SGR params.
        i += params[i + 1] === 5 ? 2 : 4;
      } else {
        const cls = sgrFgClass(code);
        if (cls) style = { ...style, fg: cls };
      }
    }
    last = match.index + match[0].length;
  }

  if (last < normalized.length) {
    pushSegment(normalized.slice(last));
  }
  return linkRuns(text, runs, onOpenUrl, onOpenPath);
}
