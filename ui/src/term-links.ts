import type { ILink, ILinkProvider, Terminal } from "@xterm/xterm";

export interface PathHit {
  start: number;
  end: number;
  text: string;
  path: string;
  line: number | null;
  col: number | null;
  last: number | null;
}

export function parsePath(text: string): PathHit {
  const suffix = /(?::(\d{1,7})(?::(\d{1,7}))?|#L(\d{1,7})(?:-L?(\d{1,7}))?)$/i.exec(text);
  let path = text.slice(0, suffix?.index ?? text.length);
  if (/^file:\/\/(?:localhost)?\//i.test(path)) {
    try {
      path = decodeURIComponent(path.replace(/^file:\/\/(?:localhost)?/i, ""));
    } catch {
      path = "";
    }
    if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
  }
  return {
    text,
    path,
    start: 0,
    end: text.length,
    line: Number(suffix?.[1] ?? suffix?.[3]) || null,
    col: Number(suffix?.[2]) || null,
    last: Number(suffix?.[4]) || null,
  };
}

// 先占住完整 URI，避免把 URL 的后半段识别为本地路径。空格仅在明确边界内接受。
const TOKEN =
  /https?:\/\/\[::1\](?::\d+)?(?:\/[^\s<>"'\x60)\]]*)?|[a-zA-Z][\w+.-]*:\/\/[^\s<>"'\x60)\]]+|(?:[a-zA-Z]:[\\/]|~?\/|\.\.?[\\/])[\p{L}\p{M}\p{N}._+@/\\-]+|[\p{L}\p{M}\p{N}._+@-]+(?:\/[\p{L}\p{M}\p{N}._+@-]+)*|["'\x60(]/gu;
const FILE =
  /^(?:[\w\p{L}.-]+\.(?:png|jpe?g|gif|webp|tsx?|jsx?|py|rs|go|json|log|txt|mdx?|markdown|css|vue|ya?ml|toml|html|sh|java|cpp|h|c))$/iu;
export type Entity = PathHit & { url?: boolean };
export function entities(text: string): Entity[] {
  const re = new RegExp(TOKEN);
  const hits: Entity[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    let raw = m[0],
      start = m.index;
    let quoted = false;
    if (/^["'\x60(]$/.test(raw)) {
      const closing = raw === "(" ? ")" : raw;
      const end = text
        .slice(start + 1, start + 4098)
        .split("\n", 1)[0]
        .indexOf(closing);
      if (end < 1) continue;
      const inner = text.slice(start + 1, start + 1 + end);
      if (
        !/^[^<>"'()\x60\r\n]+$/.test(inner) ||
        !/^(?:[^\s]+|(?:[^\s]+\/|[a-zA-Z]:\\).+\.[\w]+(?::\d+){0,2}|.+\.[\w]+)$/.test(inner)
      )
        continue;
      if (/\s/.test(inner) && /(?:\s\/|:\s|[,，])/.test(inner)) continue;
      raw = inner;
      quoted = true;
      start++;
      re.lastIndex = start + end + 1;
    } else {
      const suffix = /^(?::\d{1,7}(?::\d{1,7})?|#L\d{1,7}(?:-L?\d{1,7})?)/i.exec(
        text.slice(re.lastIndex, re.lastIndex + 20),
      );
      if (suffix) {
        raw += suffix[0];
        re.lastIndex += suffix[0].length;
      }
      raw = raw.replace(/[.,。；，]+$/u, "");
    }
    if (raw.length < 2 || raw.length > 4096) continue;
    const url = /^https?:\/\//i.test(raw);
    if (!url) {
      if (raw.includes("://") && !/^file:\/\/(?:localhost)?\//i.test(raw)) continue;
      if (!quoted && /^[/\\]/.test(text[start - 1] ?? "")) continue;
      if (!quoted && /^\p{Script=Han}+[在见到][a-zA-Z_][\w.-]*\//u.test(raw)) {
        const prefix = raw.match(/^\p{Script=Han}+/u)![0];
        start += prefix.length;
        raw = raw.slice(prefix.length);
      }
      if (!/[\\/]/.test(raw) && !FILE.test(parsePath(raw).path)) continue;
    }
    const h = parsePath(raw);
    if (!h.path || h.path.startsWith("//") || /[\x00-\x1f\x7f]/.test(h.path)) continue;
    hits.push({ ...h, start, end: start + raw.length, url });
  }
  return hits;
}
export function matchPaths(line: string): PathHit[] {
  return entities(line).filter((h) => !h.url);
}

// 文档和图片在桌面直接只读预览。普通编译输出中的源文件仍可单击复制行列。
export function directPreview(hit: PathHit): boolean {
  return /\.(?:mdx?|markdown|png|jpe?g|gif|webp)$/i.test(hit.path);
}

// xterm 放行非 HTTP 的 OSC 8 后，目标可能是任意协议。只接受本会话中的文件，
// 不把未知协议、其他主机或有歧义的 URI 当成屏幕上显示的同名相对路径。
export function oscFile(uri: string): PathHit | undefined {
  if (!uri || uri.length > 4096 || /[\x00-\x1f\x7f]/.test(uri)) return;
  if (/^file:\/\/(?:localhost)?\//i.test(uri)) {
    const hit = parsePath(uri);
    if (hit.path && !hit.path.startsWith("//")) return hit;
    return;
  }
  if (/^[a-z][\w+.-]*:/i.test(uri) && !/^[a-z]:[\\/]/i.test(uri)) return;
  return matchPaths(uri).find(h => h.text === uri);
}

// xterm 的行列从 1 开始，宽字占两格，合字可能含多个 UTF-16 单元。
// 只拼接软换行，超出上限的逻辑行整体跳过，避免点击到截断的路径。
export function pathLinkProvider(
  term: Terminal,
  onActivate: (hit: PathHit, ev: MouseEvent) => void,
  onHover?: (h: PathHit) => () => void,
): ILinkProvider {
  return {
    provideLinks(y, callback) {
      const buffer = term.buffer.active;
      let first = y;
      while (first > 1 && y - first <= 32 && buffer.getLine(first - 1)?.isWrapped) first--;
      let text = "";
      const cells: { x: number; y: number; width: number }[] = [];
      for (let row = first; ; row++) {
        const line = buffer.getLine(row - 1);
        if (!line || row - first > 32 || text.length > 8192) return callback(undefined);
        const wrapped = buffer.getLine(row)?.isWrapped;
        for (let x = 0; x < line.length; x++) {
          const cell = line.getCell(x);
          const width = cell?.getWidth();
          if (!cell || !width) continue;
          if (
            wrapped &&
            x === line.length - 1 &&
            !cell.getChars() &&
            buffer.getLine(row)?.getCell(0)?.getWidth() === 2
          )
            continue;
          const chars = cell.getChars() || " ";
          for (let i = 0; i < chars.length; i++) cells.push({ x: x + 1, y: row, width });
          text += chars;
        }
        if (!wrapped) break;
      }
      const links: ILink[] = [];
      for (const h of matchPaths(text)) {
        const a = cells[h.start],
          b = cells[h.end - 1];
        if (a.y > y || b.y < y) continue;
        let clear: (() => void) | undefined;
        const leave = () => { clear?.(); clear = undefined; };
        links.push({
          text: h.text,
          range: { start: { x: a.x, y: a.y }, end: { x: b.x + b.width - 1, y: b.y } },
          hover: () => { clear = onHover?.(h); },
          leave,
          dispose: leave,
          activate: (ev) => onActivate(h, ev),
        });
      }
      callback(links.length ? links : undefined);
    },
  };
}
