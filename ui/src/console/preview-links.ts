import { invoke } from "../adapter/bridge";
import { parseWireError } from "../adapter/errors";
import { t } from "../i18n";

export function loopback(text: string) {
  try {
    const url = new URL(text);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port === "0") return;
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return;
    const target = url.hostname === "[::1]" ? "::1" : "127.0.0.1";
    return { target, port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), url };
  } catch {
    return;
  }
}

export function absolute(path: string) {
  return /^(?:\/|[a-z]:[\\/])/i.test(path);
}

export function resolveFile(path: string, base: string, local: boolean) {
  const dir = path.startsWith("~/") ? path.slice(2) : path;
  const win = local && /^[a-z]:[\\/]/i.test(absolute(dir) ? dir : base);
  const full = absolute(dir) ? dir : base.replace(/[\\/]$/, "") + "/" + dir;
  if (
    (!absolute(dir) && !absolute(base)) ||
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(full) ||
    /^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(full) ||
    (!win && full.includes("\\")) ||
    (!local && !full.startsWith("/")) ||
    /^(?:\/dev|\/proc|\/sys)(?:\/|$)/.test(full)
  )
    throw Error(t("请核对连接和文件绝对路径"));
  const parts: string[] = [];
  for (const segment of full.split(/[\\/]/)) {
    if (segment === "." || !segment) continue;
    if (segment === "..") throw Error(t("请用绝对路径打开上级目录的文件"));
    parts.push(segment);
  }
  return win ? parts.join("\\") : "/" + parts.join("/");
}

// 只有在已打开的文档中点选链接时，才允许按已知绝对目录解析上级路径。
// 先分离 URL 后缀再解码文件名，保留源码预览的行号片段。
export function markdownFile(link: string, directory: string, local: boolean) {
  const invalid = () => Error(t("无法解析链接"));
  const ref = decodeURIComponent(link.split(/[?#]/, 1)[0]);
  const location = link.match(/#L\d{1,7}(?:-L?\d{1,7})?$/i)?.[0] ?? "";
  const windows = local && /^[a-z]:[\\/]/i.test(directory);
  if (
    !ref || !absolute(directory) || /^[\\/]{2}/.test(ref) ||
    /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(ref) ||
    (!windows && ref.includes("\\")) ||
    (/^[a-z][\w+.-]*:/i.test(ref) && !/^[\w.-]+\.\w+:\d+(?::\d+)?$/.test(ref))
  ) throw invalid();
  const root = windows ? directory.slice(0, 2) + "\\" : "/";
  const parts = ref.startsWith("/") ? [] : directory.slice(root.length).split(/[\\/]/).filter(Boolean);
  for (const segment of ref.split(/[\\/]/)) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) throw invalid();
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return resolveFile(root + parts.join(windows ? "\\" : "/"), "", local) + location;
}

// 端口由实际 bind 决定。只在明确的监听失败后重试，切换现场后仅撤销本请求新建的转发。
export async function openTunnel(
  sid: string,
  remote: NonNullable<ReturnType<typeof loopback>>,
  active: () => boolean,
  open: (url: string) => void,
  cleanupError: () => void,
) {
  const { target, port, url } = remote;
  const matches = (await invoke("list_forwards", { sid })).find(
    (f) =>
      f.state === "Listening" &&
      "Local" in f.spec &&
      f.spec.Local.listen_addr === "127.0.0.1" &&
      f.spec.Local.target_host === target &&
      f.spec.Local.target_port === port,
  );
  let local = matches && "Local" in matches.spec ? matches.spec.Local.listen_port : 0;
  let created: string | undefined;
  try {
    if (!local) {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!active()) return;
        local = 49152 + (crypto.getRandomValues(new Uint16Array(1))[0] % 16384);
        try {
          created = await invoke("start_forward", {
            sid,
            spec: {
              Local: {
                listen_addr: "127.0.0.1",
                listen_port: local,
                target_host: target,
                target_port: port,
              },
            },
          });
          break;
        } catch (e) {
          if (attempt === 4 || parseWireError(e).kind !== "forward_listen_failed") throw e;
        }
      }
      if (!active()) return;
      const ready = await invoke("list_forwards", { sid });
      if (
        !ready.some(
          (f) =>
            f.id === created &&
            f.state === "Listening" &&
            "Local" in f.spec &&
            f.spec.Local.listen_addr === "127.0.0.1" &&
            f.spec.Local.listen_port === local &&
            f.spec.Local.target_host === target &&
            f.spec.Local.target_port === port,
        )
      )
        throw Error(t("未能确认转发已启动"));
    }
    if (!active()) return;
    const destination = new URL(url.href);
    destination.hostname = "127.0.0.1";
    destination.port = String(local);
    open(destination.href);
    created = undefined;
    return local;
  } finally {
    if (created) await invoke("stop_forward", { sid, id: created }).catch(cleanupError);
  }
}
