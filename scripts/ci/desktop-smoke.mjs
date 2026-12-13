// Run after the UI build, with an interactive desktop. No production test hooks.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
    return res.end(`(${probe})("${token}","${platform}")`);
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
  const exe = platform === "win32" ? "tinyssh-app.exe" : "tinyssh-app";
  child = spawn(join(env.CARGO_TARGET_DIR || join(root, "target"), "debug", exe), [], {
    cwd: root, env, stdio: "inherit",
  });
  stopped = once(child, "exit");
  deadline = setTimeout(() => result.reject(Error("Desktop smoke timed out")), 30000);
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
async function probe(token, platform) {
  const report = { platform, ok: false, checks: [] };
  const find = sel => document.querySelector(sel);
  const test = id => find('[data-testid="' + id + '"]');
  async function check(label, predicate) {
    const end = performance.now() + 6000;
    while (!predicate()) {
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
    report.ok = true;
  } catch (error) {
    report.error = String(error);
    report.layout = [".tab", ".term-session", ".xterm", ".toast"].map(sel =>
      Array.from(document.querySelectorAll(sel), el => el.className));
  }
  await fetch("/result/" + token, { method: "POST", body: JSON.stringify(report) });
}
