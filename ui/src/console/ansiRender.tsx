import type { ReactNode } from "react";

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
    case 94:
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
// Single-pass matcher: URLs first (highest priority), then Unix/home file paths (e.g. /var/log/nginx/error.log:42 or ~/app/main.rs).
const ENTITY_RE =
  /(\bhttps?:\/\/[^\s<>"'`)\]]+)|((?:^|[\s"'(\[:=])((?:~\/|\/(?:[a-zA-Z0-9._-]+\/)+)[a-zA-Z0-9._+-]+(?::\d+(?::\d+)?)?))/g;

function stripLineColSuffix(rawPath: string): string {
  return rawPath.replace(/:\d+(?::\d+)?$/, "");
}

function renderTextWithEntities(
  text: string,
  keyPrefix: string,
  onOpenUrl?: (url: string) => void,
  onOpenPath?: (path: string) => void,
): ReactNode {
  const maybeUrl = text.includes("http://") || text.includes("https://");
  const maybePath = Boolean(onOpenPath) && (text.includes("/") || text.includes("~/"));
  if (!maybeUrl && !maybePath) {
    return text;
  }
  const parts: ReactNode[] = [];
  let last = 0;
  ENTITY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = ENTITY_RE.exec(text)) !== null) {
    if (m[1]) {
      // URL match
      if (m.index > last) {
        parts.push(text.slice(last, m.index));
      }
      const url = m[1];
      parts.push(
        <a
          key={`${keyPrefix}-u-${idx++}`}
          href={url}
          className="sc-link"
          rel="noreferrer"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onOpenUrl?.(url);
          }}
        >
          {url}
        </a>,
      );
      last = m.index + url.length;
    } else if (m[3] && onOpenPath) {
      const fullMatch = m[2];
      const rawPath = m[3];
      const cleanPath = stripLineColSuffix(rawPath);
      // Skip device nodes (/dev/...) and trivial two-char matches
      if (cleanPath.startsWith("/dev/") || cleanPath.length < 4) {
        continue;
      }
      const prefixLen = fullMatch.length - rawPath.length;
      const pathStart = m.index + prefixLen;
      if (pathStart > last) {
        parts.push(text.slice(last, pathStart));
      }
      parts.push(
        <button
          key={`${keyPrefix}-p-${idx++}`}
          type="button"
          className="sc-path-link"
          data-testid="sc-path-link"
          data-path={cleanPath}
          title={`在 SFTP 面板定位 ${cleanPath}`}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onOpenPath(cleanPath);
          }}
        >
          {rawPath}
        </button>,
      );
      last = pathStart + rawPath.length;
    }
  }
  if (parts.length === 0) {
    return text;
  }
  if (last < text.length) {
    parts.push(text.slice(last));
  }
  return parts;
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
    return renderTextWithEntities(normalized, "plain", onOpenUrl, onOpenPath);
  }

  const out: ReactNode[] = [];
  let style: SgrStyle = { ...DEFAULT_STYLE };
  let last = 0;
  let segIdx = 0;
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
    const content = renderTextWithEntities(chunk, `s${segIdx}`, onOpenUrl, onOpenPath);
    if (classes.length === 0) {
      out.push(<span key={segIdx++}>{content}</span>);
    } else {
      out.push(
        <span key={segIdx++} className={classes.join(" ")}>
          {content}
        </span>,
      );
    }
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
      } else if (code === 38 && (params[i + 1] === 5 || params[i + 1] === 2)) {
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
  return out;
}
