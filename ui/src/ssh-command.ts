// 粘贴 SSH 命令的结构化解析（R06 / KI-027）。
//
// 只做「文本 → 表单字段」的解析，**绝不执行**任何内容：不调用 ssh、不展开变量、
// 不跟随引用。支持的形态：
//   ssh user@host
//   ssh -p 2222 user@host
//   ssh user@host -p 2222
//   ssh -l root user@host
//   ssh://user@host:2222
//   ssh user@[2001:db8::1]:22
//   ssh -i ~/.ssh/id_ed25519 user@host   （私钥路径只提示，不自动使用）
//   ssh -J jump@bastion user@host       （跳板只提示，快速连接不配置）
// 远程命令、shell 元字符、端口转发/ProxyCommand 等不支持的选项一律明确拒绝，
// 不静默忽略；notes 是「能解析但没生效」的部分，UI 如实展示。
//
// 消息用 { key, args } 返回，中文键在 UI 侧经 t() 翻译；纯模块不依赖 i18n。

export type SshMessage = { key: string; args?: (string | number)[] };

export type SshCommandSpec = {
  host: string;
  port: number | null;
  username: string | null;
  notes: SshMessage[];
};

export type SshCommandParse = { ok: true; spec: SshCommandSpec } | { ok: false; error: SshMessage };

const HOSTNAME = /^[A-Za-z0-9._-]{1,253}$/;
const IPV6 = /^[0-9A-Fa-f:.%_-]+$/;
const USER = /^[A-Za-z0-9._+-]{1,64}$/;
const SHELL_META = /[;&|`$><(){}]/;

const msg = (key: string, ...args: (string | number)[]): SshMessage => (args.length ? { key, args } : { key });
const fail = (key: string, ...args: (string | number)[]): SshCommandParse => ({ ok: false, error: msg(key, ...args) });

const BAD_ADDRESS = "地址格式不对——应为 IP 或域名（如 192.168.1.10、server.example.com 或 ::1）";
const BAD_PORT = "端口必须是 1–65535 的数字";

const parsePortValue = (raw: string): number | null => {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
};

const stripBrackets = (host: string) =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const hostOk = (host: string): boolean => {
  if (!host || /\s/.test(host) || host.includes("@") || host.includes("/")) return false;
  if (host.includes(":")) return IPV6.test(host) && !host.includes(":::");
  return HOSTNAME.test(host);
};

/** 轻量分词：支持单/双引号与反斜杠转义；引号不闭合返回 null。 */
function tokenize(raw: string): string[] | null {
  const out: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let started = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) { quote = null; continue; }
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) { cur += raw[++i]; started = true; continue; }
      cur += ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) { out.push(cur); cur = ""; started = false; }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === "\\") {
      if (i + 1 >= raw.length) return null;
      cur += raw[++i];
      started = true;
      continue;
    }
    cur += ch;
    started = true;
  }
  if (quote) return null;
  if (started) out.push(cur);
  return out;
}

/** `[user@]host[:port]` 与 `[user@][v6]`；错误返回消息。 */
function splitDestination(dest: string): { host: string; port: number | null; username: string | null } | SshMessage {
  let username: string | null = null;
  let body = dest;
  const at = body.lastIndexOf("@");
  if (at >= 0) {
    username = body.slice(0, at);
    body = body.slice(at + 1);
    if (!USER.test(username)) return msg("用户名格式不对");
  }
  let port: number | null = null;
  if (body.startsWith("[")) {
    const end = body.indexOf("]");
    if (end < 0) return msg("地址格式不对——IPv6 地址需要闭合的方括号");
    const host = body.slice(1, end);
    const rest = body.slice(end + 1);
    if (rest) {
      if (!rest.startsWith(":")) return msg("地址格式不对——方括号后只能是端口");
      port = parsePortValue(rest.slice(1));
      if (port === null) return msg(BAD_PORT);
    }
    if (!hostOk(host)) return msg(BAD_ADDRESS);
    return { host, port, username };
  }
  const colons = [...body].filter((c) => c === ":").length;
  if (colons === 1) {
    const [h, p] = body.split(":");
    if (!h) return msg(BAD_ADDRESS);
    port = parsePortValue(p);
    if (port === null) return msg(BAD_PORT);
    body = h;
  }
  const host = stripBrackets(body);
  if (!hostOk(host)) return msg(BAD_ADDRESS);
  return { host, port, username };
}

/** 解析 ssh://user@host:port/（拒绝路径、查询与片段）。 */
function parseUri(raw: string): SshCommandParse {
  const m = /^ssh:\/\/(?:([^@/\s]+)@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::(\d+))?\/?$/i.exec(raw);
  if (!m) return fail("地址格式不对——ssh:// 后应为 user@host[:port]，不支持路径、查询或片段");
  const username = m[1] ?? null;
  if (username !== null && !USER.test(username)) return fail("用户名格式不对");
  const host = stripBrackets(m[2]);
  if (!hostOk(host)) return fail(BAD_ADDRESS);
  const port = m[3] === undefined ? null : parsePortValue(m[3]);
  if (port === null && m[3] !== undefined) return fail(BAD_PORT);
  return { ok: true, spec: { host, port, username, notes: [] } };
}

export function parseSshCommand(input: string): SshCommandParse {
  const raw = input.trim();
  if (!raw) return fail("请粘贴 SSH 命令");
  if (/[\r\n]/.test(raw)) return fail("只支持单行 SSH 命令");
  const meta = SHELL_META.exec(raw);
  if (meta) return fail("命令里包含不支持的 shell 字符：{0}", meta[0]);

  if (/^ssh:\/\//i.test(raw)) return parseUri(raw);

  const tokens = tokenize(raw);
  if (tokens === null) return fail("命令里的引号或反斜杠没有闭合");
  if (tokens.length === 0) return fail("请粘贴 SSH 命令");

  let i = 0;
  if (/^ssh(\.exe)?$/i.test(tokens[0])) i++;
  if (i >= tokens.length) return fail("命令里没有可用的主机地址");

  let dest: string | null = null;
  let optPort: number | null = null;
  let optUser: string | null = null;
  let familyNote = false;
  const notes: SshMessage[] = [];

  const takeValue = (): string | null => {
    i++;
    return i < tokens.length ? tokens[i] : null;
  };

  for (; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--") {
      i++;
      if (i >= tokens.length) return fail("命令里没有可用的主机地址");
      if (dest !== null) return fail("命令里带远程命令或多余参数（{0}），只支持连接参数", tokens[i]);
      dest = tokens[i];
      continue;
    }
    if (!tok.startsWith("-") || tok === "-") {
      if (dest !== null) return fail("命令里带远程命令或多余参数（{0}），只支持连接参数", tok);
      dest = tok;
      continue;
    }

    switch (tok) {
      case "-4":
      case "-6":
        familyNote = true;
        continue;
      case "-a": case "-x": case "-C": case "-q": case "-v": case "-vv": case "-vvv":
      case "-t":
        // 与目标无关或本客户端本来就满足的开关：忽略。`-t`（强制分配终端）与
        // 快速连接的实际行为一致；`-a/-x` 是关闭转发，本客户端也不启用。
        continue;
      case "-A": case "-X": case "-Y": case "-K": case "-k": case "-T":
        // 转发/GSSAPI/关闭主机指纹校验/禁用 PTY：行为与快速连接不一致，
        // 静默忽略会把「没生效」伪装成「已生效」，明确拒绝。
        return fail("不支持的选项：{0}——快速连接只接受地址、端口和用户名", tok);
      case "-p": {
        const v = takeValue();
        if (v === null) return fail("选项 -p 缺少取值");
        const p = parsePortValue(v);
        if (p === null) return fail(BAD_PORT);
        optPort = p;
        continue;
      }
      case "-l": {
        const v = takeValue();
        if (v === null) return fail("选项 -l 缺少取值");
        if (!USER.test(v)) return fail("用户名格式不对");
        optUser = v;
        continue;
      }
      case "-i": {
        if (takeValue() === null) return fail("选项 -i 缺少取值");
        notes.push(msg("已忽略 -i 指定的私钥文件；如需密钥登录，请先在凭据库导入该密钥并选择「已有密钥」"));
        continue;
      }
      case "-J": {
        if (takeValue() === null) return fail("选项 -J 缺少取值");
        notes.push(msg("快速连接不支持跳板（-J）；请在添加主机时配置跳板主机"));
        continue;
      }
      case "-L": case "-R": case "-D": case "-W": case "-o": case "-F":
      case "-E": case "-m": case "-c": case "-b": case "-e": case "-I":
      case "-O": case "-S": case "-Q": case "-B":
        return fail("不支持的选项：{0}——快速连接只接受地址、端口和用户名", tok);
      default:
        if (/^-p\d+$/.test(tok)) {
          const p = parsePortValue(tok.slice(2));
          if (p === null) return fail(BAD_PORT);
          optPort = p;
          continue;
        }
        if (/^-l.+$/.test(tok)) {
          const v = tok.slice(2);
          if (!USER.test(v)) return fail("用户名格式不对");
          optUser = v;
          continue;
        }
        return fail("不支持的选项：{0}", tok);
    }
  }

  if (dest === null) return fail("命令里没有可用的主机地址");
  const split = splitDestination(dest);
  if ("key" in split) return { ok: false, error: split };

  let { port } = split;
  let { username } = split;
  if (optPort !== null) {
    if (port !== null && port !== optPort) notes.push(msg("端口以 -p 为准"));
    port = optPort;
  }
  if (optUser !== null) {
    if (username !== null && username !== optUser) notes.push(msg("用户名以 -l 为准"));
    username = optUser;
  }
  if (familyNote) notes.push(msg("已忽略 -4/-6 地址族限制，按本机网络解析"));

  return { ok: true, spec: { host: split.host, port, username, notes } };
}
