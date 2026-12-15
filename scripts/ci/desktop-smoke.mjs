// Run after the UI build, with an interactive desktop. No production test hooks.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const dist = join(root, "ui/dist");
const index = readFileSync(join(dist, "index.html"), "utf8");
const platform = process.platform;
const suffix = { darwin: ".macos", win32: ".windows" }[platform] ?? "";
const config = JSON.parse(readFileSync(join(root, "src-tauri/tauri" + suffix + ".conf.json")));
const token = randomBytes(16).toString("hex");
const result = Promise.withResolvers();
const workspace = process.argv.includes("--workspace");
const accounts = ["alpha", "bravo", "charlie"];
const importStable = workspace && platform !== "win32" &&
  JSON.parse(readFileSync(join(root, "ui/package.json"))).version.includes("-beta.");
const fixture = workspace ? { accounts, importStable, fingerprint: process.env.TINYSSH_LIVE_FINGERPRINT } : null;
const server = createServer((req, res) => {
  const path = req.url;
  if (path === "/tick") {
    res.setHeader("Cache-Control", "no-store");
    return setTimeout(() => res.end("tick"), 40);
  }
  if (req.method === "POST" && path === "/result/" + token) {
    let data = "";
    req.on("data", chunk => { if (data.length < 4096) data += chunk; });
    req.on("end", () => {
      res.end("ok");
      result.resolve(data);
    });
    return;
  }
  if (path === "/") {
    console.log("WebView requested index");
    res.setHeader("Content-Type", "text/html");
    return res.end(index.replace("</body>", '<script src="/smoke.js"></script></body>'));
  }
  if (path === "/smoke.js") {
    console.log("WebView requested probe");
    res.setHeader("Content-Type", "text/javascript");
    return res.end(`(${probe})("${token}","${platform}",${JSON.stringify(fixture)},${probeWorkspace})`);
  }
  const ext = /^\/(?:assets\/)?[\w.-]+\.(js|css|woff2|wasm)$/.exec(path)?.[1];
  if (ext) {
    try {
      res.setHeader("Content-Type", {
        js: "text/javascript", css: "text/css", woff2: "font/woff2", wasm: "application/wasm",
      }[ext]);
      return res.end(readFileSync(join(dist, path)));
    } catch { /* missing build asset */ }
  }
  res.writeHead(404).end();
});

const dir = mkdtempSync(join(tmpdir(), "tinyssh-desktop-"));
let child, stopped, deadline;
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const devUrl = "http://127.0.0.1:" + server.address().port;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TINYSSH_")));
  env.TAURI_CONFIG = JSON.stringify({
    identifier: "com.tinyssh.smoke", build: { devUrl },
    app: { windows: [{ ...config.app.windows[0], width: 960, height: 600,
      incognito: platform !== "linux", alwaysOnTop: platform !== "linux", focus: true }] },
  });
  const build = spawn("cargo", ["build", "--locked", "-j", "4", "-p", "tinyssh-app"], {
    cwd: root, env, stdio: "inherit", timeout: 600000,
  });
  const [code] = await once(build, "exit");
  if (code !== 0) throw Error("Desktop build failed");
  env.TINYSSH_DB = join(dir, "smoke.db");
  if (platform === "linux") {
    env.XDG_DATA_HOME = join(dir, "data");
    env.XDG_CACHE_HOME = join(dir, "cache");
    env.XDG_CONFIG_HOME = join(dir, "config");
  }
  env.TINYSSH_MASTER_KEY = randomBytes(32).toString("hex");
  if (workspace) {
    const { TINYSSH_LIVE_PASSWORD: password, TINYSSH_LIVE_PORT: port } = process.env;
    if (!/^\d+$/.test(port ?? "") || !password || !fixture.fingerprint) throw Error("Run desktop-workspace.sh");
    const cli = join(env.CARGO_TARGET_DIR || join(root, "target"), "debug", "tinyssh");
    if (importStable) {
      // 只在临时 HOME 创建模拟正式库。Beta 必须用重新加密的密码登录。
      env.HOME = dir;
      mkdirSync(join(dir, ".tinyssh"));
      env.TINYSSH_DB = join(dir, ".tinyssh", "tinyssh.db");
    }
    for (const name of accounts) {
      const seed = spawnSync(cli, ["host", "add", name, "127.0.0.1", "--port", port,
        "--username", name, "--password-stdin"], { cwd: root, env, input: password, timeout: 10000 });
      if (seed.status !== 0) throw Error("Failed to seed isolated workspace");
    }
  }
  if (importStable) delete env.TINYSSH_DB;
  const exe = platform === "win32" ? "tinyssh-app.exe" : "tinyssh-app";
  child = spawn(join(env.CARGO_TARGET_DIR || join(root, "target"), "debug", exe), [], {
    cwd: root, env, stdio: "inherit",
  });
  stopped = once(child, "exit");
  deadline = setTimeout(() => result.reject(Error("Desktop smoke timed out")), workspace ? 90000 : 30000);
  const raw = await Promise.race([result.promise, stopped.then(() => { throw Error("Desktop exited early"); })]);
  const report = JSON.parse(raw);
  console.log(JSON.stringify(report));
  if (!report.ok) throw Error(report.error);
} finally {
  clearTimeout(deadline);
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 3000);
    await stopped;
    clearTimeout(force);
  }
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

// Runs inside the actual WKWebView / WebView2 / WebKitGTK.
async function probe(token, platform, fixture, probeWorkspace) {
  const report = { platform, ok: false, checks: [] };
  const find = sel => document.querySelector(sel);
  const test = id => find('[data-testid="' + id + '"]');
  async function check(label, predicate) {
    const end = performance.now() + 6000;
    while (!(await predicate())) {
      if (performance.now() >= end) throw Error(label);
      // Occluded WebKit windows can throttle JS timers for seconds.
      await fetch("/tick", { cache: "no-store" });
    }
    report.checks.push(label);
  }
  try {
    await check("native local tab", () => window.__TAURI_INTERNALS__ && find(".tab"));
    if (!find(".tab-active")) find(".tab").click();
    await check("native local terminal", () => window.__TAURI_INTERNALS__ &&
      find(".term-session.active .xterm-helper-textarea") && find(".tab-active"));
    await document.fonts.ready;
    const box = sel => find(sel).getBoundingClientRect();
    report.viewport = [innerWidth, innerHeight];
    await check("titlebar clearances", () => {
      const brand = box(".tb-left"), tabs = box(".tabbar-row");
      return tabs.width > 120 && brand.right <= tabs.left && tabs.right <= innerWidth &&
        (platform !== "darwin" || brand.left >= 84) &&
        (platform !== "win32" || tabs.right <= box(".win-controls").left);
    });
    test("palette-open").click();
    await check("palette focus", () => document.activeElement === test("palette-input"));
    test("palette-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await check("palette escape", () => !test("palette-input"));
    test("rail-monitor").click();
    await check("monitor covers tabs", () => find(".mon-dash") && find(".tabbar-row").inert &&
      getComputedStyle(find(".tabbar-row")).visibility === "hidden");
    test("rail-monitor").click();
    await check("monitor releases tabs", () => !find(".mon-dash") && !find(".tabbar-row").inert);
    test("rail-settings").click();
    await check("settings fits", () => test("chrome-palette-eink") &&
      box(".settings-pane").right <= innerWidth && box(".settings-pane").bottom <= innerHeight);
    test("chrome-palette-eink").click();
    await check("eink", () => document.documentElement.dataset.theme === "eink" &&
      !document.documentElement.classList.contains("theme-switching"));
    test("settings-close").click();
    await check("terminal retained", () => !test("settings-close") && find(".term-session.active .xterm"));
    if (fixture) await probeWorkspace({ check, find, test, report, ...fixture });
    report.ok = true;
  } catch (error) {
    report.error = String(error);
    report.focus = { window: document.hasFocus(), element: document.activeElement?.className };
    report.layout = [".tab", ".term-session", ".xterm", ".toast"].map(sel =>
      Array.from(document.querySelectorAll(sel), el => el.className));
  }
  await fetch("/result/" + token, { method: "POST", body: JSON.stringify(report) });
}

// 仅 desktop-workspace.sh 启用。在真实 WebView 内点击，通过后端核对会话。
async function probeWorkspace({ check, find, test, report, accounts, fingerprint, importStable }) {
  const all = sel => [...document.querySelectorAll(sel)];
  const card = name => all(".host-card").find(c => c.querySelector(".host-name").textContent === name);
  const active = () => find(".tab-active")?.dataset.sid;
  const focused = sid => active() === sid && find(".term-session.active")?.dataset.sid === sid &&
    document.activeElement === find(".term-session.active .xterm-helper-textarea");
  const sessions = () => window.__TAURI_INTERNALS__.invoke("list_sessions");
  if (!find(".hostbar")) test("rail-hosts").click();
  await check("SSH host cards", () => accounts.every(card));
  if (importStable) {
    const sync = await window.__TAURI_INTERNALS__.invoke("beta_sync_status");
    await check("import stable vault", () => sync?.added === accounts.length && !sync.conflicts);
  }
  const targets = new Map();
  for (const [index, name] of accounts.entries()) {
    const scoped = index === 1;
    test(scoped ? "tabs-by-host" : "tabs-global").click();
    await check("layout " + name, () => find(".hostbar").classList.contains("by-host") === scoped);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const old = active();
      if (i === 0) {
        card(name).querySelector(".host-card-main").click();
        if (scoped) {
          await check("empty host", () => test("host-empty-connect") && !active());
          test("host-empty-connect").click();
        }
        await check("first use " + name, () => find(".hk-dialog .hk-fp"));
        const dialog = find(".hk-dialog");
        if (dialog.classList.contains("hk-danger") || dialog.querySelector("b")?.textContent !== name ||
            dialog.querySelector(".hk-fp").textContent !== fingerprint) throw Error("Unexpected SSH host key");
        dialog.querySelector(".hk-actions button").click();
      } else {
        card(name).querySelector(".host-connect-btn").click();
      }
      // 系统在建连期间切走时，后台连接按设计不夺焦。只在测试窗口失焦时
      // 手动选择后端确认的新标签，前台仍须自动进入。
      let selected = false;
      await check(name + " terminal " + (i + 1), async () => {
        if (!document.hasFocus() && !selected && (!active() || active() === old)) {
          const added = (await sessions()).find(s => s.host_name === name && s.state === "Connected" && !ids.includes(s.id));
          const tab = added && all(".tab").find(t => t.dataset.sid === added.id);
          if (tab) {
            tab.click();
            selected = true;
            report.backgroundSelections = (report.backgroundSelections ?? 0) + 1;
          }
        }
        return active() && active() !== old && focused(active()) &&
          !card(name).querySelector(".host-connect-btn").disabled;
      });
      ids.push(active());
    }
    const actual = (await sessions()).filter(s => s.host_name === name && s.state === "Connected");
    if (new Set(ids).size !== 3 || !ids.every(id => actual.some(s => s.id === id))) throw Error("Missing SSH sessions");
    targets.set(name, ids[0]);
    all(".tab").find(tab => tab.dataset.sid === ids[0]).click();
    await check("remember oldest " + name, () => focused(ids[0]));
  }
  const screen = async sid => (await window.__TAURI_INTERNALS__.invoke("read_screen", { sid })).text;
  const markers = new Map();
  report.returns = {};
  for (const layout of ["tabs-global", "tabs-by-host"]) {
    test(layout).click();
    await check(layout, () => test(layout).getAttribute("aria-pressed") === "true");
    let clicks = 0;
    for (const name of accounts) {
      const target = targets.get(name);
      card(name).querySelector(".host-card-main").click();
      clicks++;
      await check(layout + " return " + name, () => focused(target));
      // 仅粘贴单行注释，不发回车。通过真实 SSH 回显核对输入目标。
      const marker = "#" + layout + "-" + name;
      markers.set(marker, target);
      const data = new DataTransfer();
      data.setData("text/plain", marker);
      document.activeElement.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData: data, bubbles: true, cancelable: true,
      }));
      await check(layout + " paste " + name, async () => (await screen(target)).includes(marker));
    }
    const rows = await sessions();
    if (rows.length !== 10 || rows.some(s => s.state !== "Connected")) throw Error("Connection count or state changed");
    for (const row of rows) {
      const text = await screen(row.id);
      for (const [marker, target] of markers) {
        if (text.includes(marker) !== (row.id === target)) throw Error("SSH input isolation failed");
      }
    }
    report.returns[layout] = { clicks, sessions: rows.length };
  }

  // 新选一个没有历史粘贴的 SSH 终端，交互正文只经 WebView 的输入控件。
  const other = all(".tab").find(tab => tab.dataset.sid !== active());
  other.click();
  const sid = other.dataset.sid;
  await check("interactive target", () => focused(sid));
  await window.__TAURI_INTERNALS__.invoke("send_keys", { sid, keys: "sh /tmp/check-input.sh\r" });
  await check("SSH echo disabled", async () => (await screen(sid)).includes("NOECHO_READY"));
  test("console-mode-toggle").click();
  const live = () => test("stream-live-input");
  await check("live focus", () => live() && document.activeElement === live());
  const key = (key, ctrlKey = false) => live().dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }));
  const type = text => {
    live().value = text;
    live().dispatchEvent(new InputEvent("input", { inputType: "insertText", data: text, bubbles: true }));
  };
  live().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  live().value = "zhongwen";
  live().dispatchEvent(new CompositionEvent("compositionend", { data: "中文", bubbles: true }));
  type("-42");
  key("Enter");
  await check("SSH exact input", async () => (await screen(sid)).includes("INPUT_OK"));
  await check("no visible echo", async () => !live().value && !(await screen(sid)).includes("中文-42") &&
    !test("stream-console").textContent.includes("中文-42"));
  // 从按回车到核心快照、流式 DOM 首次可读，包含约 40ms 的采样间隔。
  // 避开刚进入流式视图时的首次全量读取和 OSC 133 标记刷新。
  for (let i = 0; i < 6; i++) await fetch("/tick", { cache: "no-store" });
  report.replyMs = [];
  for (let n = 1; n <= 5; n++) {
    type("next");
    const start = performance.now();
    key("Enter");
    const marker = "REPLY_OK_" + n;
    await check("SSH reply " + n, async () => (await screen(sid)).includes(marker));
    const core = Math.round(performance.now() - start);
    await check("stream reply " + n, () => test("stream-console").textContent.includes(marker));
    report.replyMs.push({ core, stream: Math.round(performance.now() - start) });
  }
  key("c", true);
  await check("SSH interrupt", async () => (await screen(sid)).includes("INTERRUPTED"));
  await check("composer focus restored", () => test("stream-composer-input") &&
    document.activeElement === test("stream-composer-input") && !test("stream-composer-input").value);
  test("console-mode-toggle").click();
  await check("classic focus restored", () => focused(sid));
}
