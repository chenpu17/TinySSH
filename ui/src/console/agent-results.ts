import type { Terminal } from "@xterm/xterm";
import type { BlockInfo } from "../adapter/wire";
import { entities } from "../term-links";
import { absolute, loopback } from "./preview-links";

export type ResultItem = {
  key: string;
  base: string;
  kind: "image" | "document" | "file" | "service";
  raw: string;
  title: string;
  source: string;
  row?: number;
  block?: string;
};

// 按需读取终端已经呈现的内容。TUI 备用屏只代表当前画面。
export function screenLines(term?: Terminal) {
  const lines: { text: string; row: number }[] = [];
  if (!term) return lines;
  const buf = term.buffer.active;
  for (let row = Math.max(0, buf.length - 600); row < buf.length; row++) {
    const line = buf.getLine(row);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1].text += text;
    else lines.push({ text, row });
  }
  return lines;
}
function plainText(text: string) {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function safeText(text: string) {
  return plainText(text)
    .replace(/https?:\/\/[^\s<>"']+/gi, (link) => {
      // 与打开服务共用 URL 解析，覆盖 127.1 等等价写法。
      const clean = link.replace(/^(https?:\/\/)[^/@\s]+@/i, "$1");
      return loopback(clean) ? clean.replace(/[?#].*$/, "…") : clean;
    })
    .replace(
      /((?:token|api[_-]?key|password|secret|authorization)["']?[^\S\n]*[:=][^\S\n]*|--(?:token|api[_-]?key|password|secret)[ \t]+)(?:Bearer +|Basic +)?(?:"[^"\n]*"|'[^'\n]*'|\S+)/gi,
      "$1•••",
    )
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, "•••");
}
export function recentResults(blocks: BlockInfo[], screen: ReturnType<typeof screenLines>, cwd: string) {
  const seen = new Map<string, ResultItem>();
  const add = (text: string, row?: number, block?: string) => {
    if (!text || text.length > 16384) return;
    // 文件只从已遮盖的正文提取。服务保留原链接供用户点击，界面只展示来源与路径。
    const plain = plainText(text);
    const source = safeText(plain);
    const hits = entities(source);
    if (source !== plain) {
      const services = entities(plain).filter((hit) => hit.url);
      hits.splice(0, hits.length, ...hits.filter((hit) => !hit.url), ...services);
    }
    for (const hit of hits) {
      if (seen.size >= 180) return;
      const path = hit.path;
      const remote = hit.url && loopback(hit.text);
      if (hit.url && !remote) continue;
      if (!hit.url && !hit.line && !/\.[\p{L}\d]{1,12}$/u.test(path)) continue;
      const kind = remote
        ? "service"
        : /\.(png|jpe?g|gif|webp)$/i.test(path)
          ? "image"
          : /\.(md|mdx|markdown|txt|pdf|html?)$/i.test(path)
            ? "document"
            : "file";
      const title = remote ? remote.url.origin + remote.url.pathname : hit.text;
      const base = remote || absolute(path) || path.startsWith("~/") ? "" : cwd;
      const key = JSON.stringify([base, title]);
      if (!seen.has(key))
        seen.set(key, { key, base, kind, raw: hit.text, title, source: source.slice(0, 480), row, block });
    }
  };
  for (const l of [...screen].reverse()) add(l.text, l.row);
  for (const b of blocks.slice(-80).reverse()) {
    for (const line of b.output.split("\n").reverse()) {
      if (seen.size >= 180) break;
      add(line, undefined, b.start ?? undefined);
    }
    if (seen.size >= 180) break;
  }
  return [...seen.values()];
}
