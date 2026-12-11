// 粘贴 SSH 命令解析的纯模块单测（R06 / KI-027）。
// 模块没有运行时依赖，直接转译运行；断言的是安全契约：
// 只解析、不执行；不支持/危险的输入必须明确拒绝，不能静默忽略。
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const load = (rel) => {
  const file = path.join(__dirname, "..", "src", rel);
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function("module", "exports", "require", js)(mod, mod.exports, () => {
    throw new Error("纯模块不允许运行时依赖");
  });
  return mod.exports;
};

const { parseSshCommand } = load("ssh-command.ts");

let passed = 0;
let failed = 0;
const ok = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  ${detail}`}`);
  if (cond) passed++;
  else failed++;
};

const parse = (s) => parseSshCommand(s);
const specOf = (s) => {
  const r = parse(s);
  if (!r.ok) throw new Error(`expected ok for ${JSON.stringify(s)}, got ${JSON.stringify(r.error)}`);
  return r.spec;
};
const errOf = (s) => {
  const r = parse(s);
  if (r.ok) throw new Error(`expected error for ${JSON.stringify(s)}, got ${JSON.stringify(r.spec)}`);
  return r.error;
};
const noteKeys = (s) => specOf(s).notes.map((n) => n.key);

// ── 基本目标 ────────────────────────────────────────────────────────────
{
  const s = specOf("ssh ops@example.com");
  ok("ssh user@host", s.host === "example.com" && s.username === "ops" && s.port === null, JSON.stringify(s));
}
{
  const s = specOf("ssh -p 2222 ops@example.com");
  ok("ssh -p 2222 user@host", s.host === "example.com" && s.username === "ops" && s.port === 2222, JSON.stringify(s));
}
{
  const s = specOf("ssh ops@example.com -p 2222");
  ok("选项写在目标之后（ssh host -p 2222）", s.port === 2222 && s.host === "example.com", JSON.stringify(s));
}
{
  const s = specOf("ssh -p2222 ops@example.com");
  ok("-p2222 紧凑写法", s.port === 2222, JSON.stringify(s));
}
{
  const s = specOf("ssh -l root ops@example.com");
  ok("ssh -l root user@host", s.username === "root", JSON.stringify(s));
}
{
  const s = specOf("ssh -lroot ops@example.com");
  ok("-lroot 紧凑写法", s.username === "root", JSON.stringify(s));
}
{
  const s = specOf("ssh ops@example.com:2200");
  ok("user@host:port", s.port === 2200 && s.host === "example.com", JSON.stringify(s));
}
{
  const s = specOf("ssh://ops@example.com:2222");
  ok("ssh://user@host:port", s.host === "example.com" && s.username === "ops" && s.port === 2222, JSON.stringify(s));
}
{
  const s = specOf("ssh://ops@example.com:2222/");
  ok("ssh:// 尾部单斜杠", s.port === 2222, JSON.stringify(s));
}
{
  const s = specOf("ssh ops@[2001:db8::1]:22");
  ok("方括号 IPv6 + 端口", s.host === "2001:db8::1" && s.port === 22, JSON.stringify(s));
}
{
  const s = specOf("ssh ops@2001:db8::1");
  ok("裸 IPv6（无端口）", s.host === "2001:db8::1" && s.port === null, JSON.stringify(s));
}
{
  const s = specOf('ssh "ops@example.com"');
  ok("带引号的目标", s.host === "example.com" && s.username === "ops", JSON.stringify(s));
}
{
  const s = specOf("ssh -p 2200 ops@example.com:2222");
  ok("-p 与目标端口冲突时以 -p 为准并提示", s.port === 2200 && noteKeys("ssh -p 2200 ops@example.com:2222").includes("端口以 -p 为准"), JSON.stringify(s));
}

// ── 能解析但不生效的选项：必须留 note，不能装作已应用 ─────────────────
ok("ssh -i 提示密钥不自动使用",
  noteKeys("ssh -i ~/.ssh/id_ed25519 ops@example.com").some((k) => k.includes("-i")));
ok("ssh -J 提示跳板不配置",
  noteKeys("ssh -J jump@bastion ops@example.com").some((k) => k.includes("跳板")));
ok("ssh -4/-6 提示地址族限制被忽略",
  noteKeys("ssh -4 ops@example.com").some((k) => k.includes("-4/-6")));
ok("ssh -v 等无害开关静默忽略",
  specOf("ssh -v ops@example.com").notes.length === 0);

// ── 拒绝：远程命令、shell 元字符、不支持的选项 ─────────────────────────
{
  const e = errOf("ssh ops@example.com uptime");
  ok("远程命令被拒", e.key.includes("远程命令") && e.args[0] === "uptime", JSON.stringify(e));
}
{
  const e = errOf("ssh ops@example.com; rm -rf /");
  ok("分号/元字符被拒", e.key.includes("shell 字符"), JSON.stringify(e));
}
{
  const e = errOf("ssh ops@example.com && whoami");
  ok("双 ampersand 被拒", e.key.includes("shell 字符"), JSON.stringify(e));
}
{
  const e = errOf("ssh -L 8080:localhost:80 ops@example.com");
  ok("-L 端口转发被明确拒绝", e.key.includes("不支持的选项") && e.args[0] === "-L", JSON.stringify(e));
}
{
  const e = errOf("ssh -R 8080:localhost:80 ops@example.com");
  ok("-R 端口转发被明确拒绝", e.args[0] === "-R", JSON.stringify(e));
}
{
  const e = errOf("ssh -D 1080 ops@example.com");
  ok("-D 动态转发被明确拒绝", e.args[0] === "-D", JSON.stringify(e));
}
{
  const e = errOf("ssh -o ProxyCommand=evil ops@example.com");
  ok("-o/ProxyCommand 被明确拒绝", e.args[0] === "-o", JSON.stringify(e));
}
{
  const e = errOf("ssh -F /tmp/config ops@example.com");
  ok("-F 配置注入被明确拒绝", e.args[0] === "-F", JSON.stringify(e));
}
{
  const e = errOf("ssh -A ops@example.com");
  ok("-A 代理转发被明确拒绝", e.args[0] === "-A", JSON.stringify(e));
}
{
  const e = errOf("ssh -k ops@example.com");
  ok("-k 关闭指纹校验被明确拒绝", e.args[0] === "-k", JSON.stringify(e));
}
{
  const e = errOf("ssh -T ops@example.com");
  ok("-T 禁用终端被明确拒绝", e.args[0] === "-T", JSON.stringify(e));
}
ok("ssh -t（强制终端）与快速连接行为一致，可接受",
  specOf("ssh -t ops@example.com").host === "example.com");

// ── 拒绝：格式与边界 ───────────────────────────────────────────────────
ok("空输入被拒", errOf("").key === "请粘贴 SSH 命令");
ok("多行输入被拒", errOf("ssh a\nssh b").key === "只支持单行 SSH 命令");
ok("孤立 ssh 被拒", errOf("ssh").key === "命令里没有可用的主机地址");
ok("-p 缺值被拒", errOf("ssh -p").key === "选项 -p 缺少取值");
ok("-i 缺值被拒", errOf("ssh -i").key === "选项 -i 缺少取值");
ok("-J 缺值被拒", errOf("ssh -J").key === "选项 -J 缺少取值");
ok("端口 0 被拒", errOf("ssh -p 0 ops@example.com").key === "端口必须是 1–65535 的数字");
ok("端口 65536 被拒", errOf("ssh -p 65536 ops@example.com").key === "端口必须是 1–65535 的数字");
ok("非数字端口被拒", errOf("ssh ops@example.com:abc").key === "端口必须是 1–65535 的数字");
ok("空主机被拒", errOf("ssh ops@").key.startsWith("地址格式不对"));
ok("空用户名被拒", errOf("ssh @example.com").key === "用户名格式不对");
ok("IPv6 方括号不闭合被拒", errOf("ssh ops@[2001:db8::1").key.includes("方括号"));
ok("ssh:// 带路径被拒", errOf("ssh://ops@example.com:22/path").key.includes("ssh://"));
ok("未知选项被拒", errOf("ssh -Z ops@example.com").key === "不支持的选项：{0}");

// ── 结果不带任何可执行内容 ─────────────────────────────────────────────
{
  const s = specOf("ssh ops@example.com");
  ok("返回值只含 host/port/username/notes",
    Object.keys(s).sort().join(",") === "host,notes,port,username", JSON.stringify(Object.keys(s)));
}

console.log(`\nssh-command: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
