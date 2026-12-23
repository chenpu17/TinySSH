// Run after the UI build, with an interactive desktop. No production test hooks.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
let result = Promise.withResolvers();
let restorePhase = process.argv.includes("--restore") ? 1 : 0;
const workspace = process.argv.includes("--workspace");
const projects = process.argv.includes("--projects");
const procps = process.argv.includes("--procps");
const editor = process.argv.includes("--editor");
if (editor && (!workspace || platform !== "darwin")) throw Error("Use desktop-workspace.sh --editor on macOS");
const byHostFirst = process.argv.includes("--performance-by-host");
const perf = byHostFirst || process.argv.includes("--performance");
if (perf && (platform !== "darwin" || process.argv.length !== 3)) throw Error("Use --performance alone on macOS");
const previewOnly = process.argv.includes("--agent-preview");
const localStream = previewOnly || process.argv.includes("--local-stream");
const offlineAgents = process.argv.includes("--offline-agents");
if (offlineAgents && !localStream) throw Error("Use --local-stream --offline-agents on macOS");
if (localStream && (platform !== "darwin" || workspace)) throw Error("Use --local-stream alone on macOS");
if (restorePhase && (platform !== "darwin" || workspace || localStream)) throw Error("Use --restore alone on macOS");
const accounts = ["alpha", "bravo", "charlie"];
const importStable = workspace && platform !== "win32" &&
  JSON.parse(readFileSync(join(root, "ui/package.json"))).version.includes("-");
const fixture = workspace ? { editor, projects, procps, accounts, importStable, fingerprint: process.env.TINYSSH_LIVE_FINGERPRINT } : null;
if (workspace && process.env.TINYSSH_LIVE_BUNDLE_DIR) {
  fixture.bundleDir = process.env.TINYSSH_LIVE_BUNDLE_DIR;
  if (!process.env.TINYSSH_SESSIOND_TRUSTED_KEYS) throw Error("Missing test bundle public key");
}
let lastCheck = "initialization";
let launchedAt;
const server = createServer((req, res) => {
  const path = req.url;
  if (path.startsWith("/step/" + token + "/")) {
    lastCheck = decodeURIComponent(path.split("/").at(-1)).slice(0,80);
    if (process.env.TINYSSH_SMOKE_TRACE) console.log(Date.now()-launchedAt,lastCheck);
    return res.end("ok");
  }
  if (path === "/tick") {
    res.setHeader("Cache-Control", "no-store");
    return setTimeout(() => res.end("tick"), 40);
  }
  if (req.method === "POST" && path === "/result/" + token) {
    let data = "";
    req.on("data", chunk => { if (data.length < 16384) data += chunk; });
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
    if (perf) {
      res.setHeader("Cache-Control", "no-store");
      return res.end(`(${probePerformance})("${token}",${byHostFirst})`);
    }
    if (restorePhase) {
      res.setHeader("Cache-Control", "no-store");
      return res.end(`(${probeRestore})("${token}",${restorePhase})`);
    }
    return res.end(`(${probe})("${token}","${platform}",${JSON.stringify(fixture)},${probeWorkspace},${localStream},${offlineAgents},${previewOnly})`);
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
  if (perf) {
    env.HOME = env.TMPDIR = dir;
    env.SHELL = "/bin/zsh";
    env.PATH = "/usr/bin:/bin";
  }
  if (localStream) {
    if (offlineAgents) {
      const wrappers = spawnSync("python3", ["scripts/ci/agent-startup.py", "--prepare", join(dir,"agents"), "codex", "agy", "claude"],
        {cwd:root, stdio:"inherit",timeout:5000});
      if (wrappers.status !== 0) throw Error("Unable to prepare isolated CLIs");
    }
    env.HOME = dir;
    env.SHELL = "/bin/zsh";
    writeFileSync(join(dir, "preview.md"), "# Preview test\n\n[code](preview.rs:2:4)\n");
    writeFileSync(join(dir, "preview.rs"), "fn main() {\n    return;\n}\n");
    writeFileSync(join(dir, "preview.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    mkdirSync(join(dir, "demo-project"));
    if (previewOnly) {
      writeFileSync(join(dir, "AGENTS.md"), "# Current workspace\n");
      writeFileSync(join(dir, "demo-project", "AGENTS.md"), "# Embedded file\n");
    }
    for (const name of ["claude", "codex", "agy", "gemini", "opencode"]) {
      writeFileSync(join(dir, name), "#!/bin/sh\n/bin/sleep 1\n", { mode: 0o700 });
    }
    // 只使用临时目录中的同名工具，不触及真实用户的账号或 CLI。
    env.PATH = dir + ":/usr/bin:/bin";
    // 让 TUI 在真实 PTY 里查询光标并读取所有回包。只统计数量，不保存终端输入。
    writeFileSync(join(dir,"cursor-query"), [
      "#!/bin/sh",
      "stty raw -echo min 0 time 8",
      "trap 'stty sane' EXIT",
      "printf '\\033[6n'",
      "count=$(/bin/dd bs=1 count=80 2>/dev/null | /usr/bin/tr -cd R | /usr/bin/wc -c)",
      '[ "$count" -eq 1 ] || exit 42',
    ].join("\n") + "\n", {mode:0o700});
    const expected = "\x1b[200~检查草稿\n第二行\x1b[201~";
    writeFileSync(join(dir,"codex"), [
      "#!/bin/sh",
      'if [ "$1" != resume ]; then exec /bin/sleep 1; fi',
      'cd "$PWD" || exit 1',
      'pwd > "$HOME/target-dir"',
      '/bin/stty raw -echo',
      "printf '\\033[?2004h'",
      '/bin/dd bs=1 count=' + Buffer.byteLength(expected) + ' of="$HOME/draft.bin" 2>/dev/null',
      'printf "\\033[?2004l"',
      '/bin/stty sane',
      'printf "DRAFT_CAPTURED\\n"',
    ].join("\n") + "\n", {mode:0o700});
  }
  if (platform === "linux") {
    env.XDG_DATA_HOME = join(dir, "data");
    env.XDG_CACHE_HOME = join(dir, "cache");
    env.XDG_CONFIG_HOME = join(dir, "config");
  }
  env.TINYSSH_MASTER_KEY = randomBytes(32).toString("hex");
  if (workspace) {
    if (fixture.bundleDir) env.TINYSSH_SESSIOND_TRUSTED_KEYS = process.env.TINYSSH_SESSIOND_TRUSTED_KEYS;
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
  if (editor) {
    // 只替换隔离子进程的打开方式，不改系统关联。Vim 无插件、无历史，替换 inode 后保存。
    env.HOME = env.TMPDIR = dir;
    env.PATH = dir + ":" + env.PATH;
    writeFileSync(join(dir, "open"), `#!/bin/sh
set -eu
[ "$1" = "--" ]
case "$2" in "$TMPDIR"/tinyssh-edit-*/document.txt) ;; *) exit 2 ;; esac
/usr/bin/vim -Nu NONE -n -i NONE -es -c 'set backupcopy=no' -c '1s/^/vim-/' -c 'wq' -- "$2"
`, {mode:0o700});
  }
  if (restorePhase) {
    env.HOME = env.TMPDIR = dir;
    env.SHELL = "/bin/zsh";
    mkdirSync(join(dir, "restore ' folder"));
  }
  const exe = platform === "win32" ? "tinyssh-app.exe" : "tinyssh-app";
  async function launch() {
    launchedAt = Date.now();
    child = spawn(join(env.CARGO_TARGET_DIR || join(root, "target"), "debug", exe), [], {
      cwd: root, env, stdio: "inherit",
    });
    stopped = once(child, "exit");
    deadline = setTimeout(() => result.reject(Error("Desktop smoke timed out during " + lastCheck)), perf ? 150000 : workspace ? 90000 : localStream ? 60000 : 30000);
    const raw = await Promise.race([result.promise, stopped.then(() => { throw Error("Desktop exited early"); })]);
    clearTimeout(deadline);
    return JSON.parse(raw);
  }
  let report = await launch();
  while (restorePhase && restorePhase < 3 && report.ok) {
    console.log(JSON.stringify(report));
    const exited = await Promise.race([stopped, new Promise(resolve => {
      deadline = setTimeout(() => resolve(null), 15000);
    })]);
    clearTimeout(deadline);
    if (exited?.[0] !== 0) throw Error("Controlled quit failed");
    restorePhase++;
    result = Promise.withResolvers();
    report = await launch();
  }
  if (localStream && !previewOnly && report.ok) {
    const received = readFileSync(join(dir,"draft.bin"),"utf8");
    if (received !== "\x1b[200~检查草稿\n第二行\x1b[201~") throw Error("draft bytes mismatch");
    if (!readFileSync(join(dir,"target-dir"),"utf8").trim().endsWith("/demo-project")) throw Error("project cwd mismatch");
  }
  if (editor && report.ok) {
    if (!projects) {
      const exited = await Promise.race([stopped, new Promise(resolve => {
        deadline = setTimeout(() => resolve(null), 15000);
      })]);
      clearTimeout(deadline);
      if (exited?.[0] !== 0) throw Error("Editor controlled quit failed");
      report.checks.push("clean editor copy removed on controlled quit");
    }
    const retained = readdirSync(dir).filter(name => name.startsWith("tinyssh-edit-"))
      .map(name => readFileSync(join(dir,name,"document.txt"),"utf8").trim()).sort();
    if (retained.join(",") !== "vim-other,vim-vim-first") throw Error("Unexpected retained editor copies");
    report.checks.push("verified retained copies on disk");
  }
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

async function probeRestore(token, phase) {
  const report = { phase, ok:false, checks:[] };
  const find = sel => document.querySelector(sel);
  const test = id => find('[data-testid="' + id + '"]');
  const invoke = (name, args) => window.__TAURI_INTERNALS__.invoke(name, args);
  const check = async (label, fn) => {
    void fetch("/step/" + token + "/" + encodeURIComponent("restore " + phase + " " + label), {cache:"no-store"}).catch(() => {});
    const until = performance.now() + 8000;
    while (!await fn()) {
      if (performance.now() > until) throw Error(label);
      await fetch("/tick", {cache:"no-store"});
    }
    report.checks.push(label);
  };
  try {
    if (phase === 2) {
      await check("default prompt", () => test("restore-prompt"));
      if ((await invoke("list_sessions")).length) throw Error("connected before consent");
      find(".restore-prompt input").click();
      test("restore-continue").click();
      await check("explicit opt in", async () => (await invoke("get_setting",{key:"ui.v2.terminal.auto_local"})) === "restore");
    }
    if (phase >= 2) await check("workspace ready", () =>
      !test("restore-mask") && document.querySelectorAll(".tab").length === 2 && find(".tab-active"));
    if (phase === 1) {
      // 在后台启动 WebKit 时，已完成的连接按产品约定只添加标签。显式选择
      // 该标签模拟用户进入，后续重启和重载必须自行恢复，不再人工选签。
      await check("local tab created", () => find(".tab")?.dataset.sid);
      if (!find(".tab-active") && (!document.hasFocus() || document.hidden)) {
        report.backgroundSelection = true;
        find(".tab").click();
      }
    }
    await check("active local shell", () => find(".tab-active")?.dataset.sid);
    const sid = find(".tab-active").dataset.sid;
    await check("integration", async () => (await invoke("shell_capability", {sid})).integration_present);
    const cwd = async () => (await invoke("session_cwd", {sid}))?.endsWith("/restore ' folder");
    if (phase === 1) {
      find(".hb-settings").click();
      await check("settings", () => test("settings-cat-terminal"));
      test("settings-cat-terminal").click();
      await check("startup mode", () => test("startup-mode")?.value === "ask");
      test("settings-close").click();
      await invoke("send_keys",{sid,keys:"cd \"$HOME/restore ' folder\"\r"});
      await check("original cwd", cwd);
      test("console-mode-toggle").click();
      await check("stream", () => test("stream-composer-input"));
      find(".host-connect-btn").click();
      await check("second local tab created", () => document.querySelectorAll(".tab").length === 2);
      if ((!document.hasFocus() || document.hidden) && find(".tab-active")?.dataset.sid === sid) {
        report.backgroundSelection = true;
        document.querySelectorAll(".tab")[1].click();
      }
      await check("second local tab", () => find(".tab-active")?.dataset.sid && find(".tab-active").dataset.sid !== sid);
      find(".tab").click();
      await check("first tab active", () => find(".tab-active")?.dataset.sid === sid && test("stream-composer-input"));
      await invoke("plugin:event|emit",{event:"app-close-requested", payload:null});
      await check("quit dialog", () => find(".confirm-dialog .danger"));
    } else {
      await check("two tabs, original order", () => document.querySelectorAll(".tab").length === 2 && find(".tab")?.dataset.sid === sid);
      await check("cwd restored", cwd);
      if (phase === 2) {
        await check("prompt restored stream", () => test("stream-composer-input"));
        await invoke("plugin:event|emit",{event:"app-close-requested", payload:null});
        await check("quit restored workspace", () => find(".confirm-dialog .danger"));
      } else if (!sessionStorage.getItem("reloaded")) {
        await check("stream restored", () => test("stream-composer-input"));
        sessionStorage.setItem("reloaded", sid);
        location.reload();
        return;
      }
      if (phase === 3 && sid !== sessionStorage.getItem("reloaded")) throw Error("session replaced on reload");
      if ((await invoke("list_sessions")).length !== 2) throw Error("extra terminal");
      if (phase === 3) report.checks.push("stream before reload", "reuse live session after reload");
    }
    report.ok = true;
  } catch (error) {
    report.error = String(error);
    report.focused = document.hasFocus();
    report.tabState = [...document.querySelectorAll(".tab")].map(t => t.classList.contains("tab-active"));
    const archive = (await invoke("get_workspace")).tabs;
    report.activeIndex = archive?.active;
    report.snapshotCount = (await invoke("read_restore")).length;
    report.sessionCount = (await invoke("list_sessions")).length;
  }
  await fetch("/result/" + token, {method:"POST", body:JSON.stringify(report)});
  if (report.ok && phase < 3) find(".confirm-dialog .danger").click();
}

// Runs inside the actual WKWebView / WebView2 / WebKitGTK.
async function probe(token, platform, fixture, probeWorkspace, localStream, offlineAgents, previewOnly) {
  const report = { platform, ok: false, checks: [] };
  if (localStream || fixture?.projects) {
    report.focusEvents = [];
    document.addEventListener("visibilitychange", () => report.focusEvents.push([document.visibilityState, report.checks.at(-1)]));
    for (const event of ["focus", "blur"]) window.addEventListener(event, () => {
      report.focusEvents.push([event, report.checks.at(-1)]);
    });
  }
  const find = sel => document.querySelector(sel);
  const test = id => find('[data-testid="' + id + '"]');
  async function check(label, predicate) {
    if (localStream || fixture?.projects || fixture?.procps) {
      void fetch("/step/" + token + "/" + encodeURIComponent(label), {cache:"no-store"}).catch(() => {});
    }
    const end = performance.now() + 6000;
    while (!(await predicate())) {
      if (performance.now() >= end) {
        // 只在失败时记录合成启动命令是否已经到达后台，不把任何正文写到测试报告。
        if (label === "project new tab" || label === "SSH project new tab") {
          const invoke = window.__TAURI_INTERNALS__.invoke;
          const active = find(".tab-active")?.dataset.sid;
          const rows = await invoke("list_sessions");
          report.launchStates = rows.map(s=>s.state);
          report.backgroundLaunch = false;
          for (const {id} of rows.filter(s => s.id !== active)) {
            const blocks = await invoke("read_blocks", {sid:id, limit:1});
            if (blocks.some(b => b.command?.endsWith("command codex resume"))) report.backgroundLaunch = true;
          }
        }
        throw Error(label);
      }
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
    await check("visible app version", () => box(".ver-tag").width > 0 &&
      /^v\d+\.\d+\.\d+/.test(find(".ver-tag").textContent));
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
    if (localStream) {
      const sid = find(".tab-active").dataset.sid;
      const invoke = (cmd, args = {}) => window.__TAURI_INTERNALS__.invoke(cmd, {sid, ...args});
      await check("local OSC 133", async () => (await invoke("shell_capability")).integration_present);
      if (previewOnly) {
        // 固定前两行分别画同名的彩色路径和 OSC 8。用实际 PTY、WebKit 与本地文件预览。
        const keys = String.raw`cd "$HOME" && printf '\033[2J\033[H看 \033[4;36mAGENTS.md\033[0m 里的实测\n看 \033]8;;file://%s/demo-project/AGENTS.md\033\\AGENTS.md\033]8;;\033\\ 里的实测\n' "$HOME"` + "\r";
        await invoke("send_keys", {keys});
        await check("classic Markdown fixture", async () =>
          (await invoke("read_screen")).text.includes("看 AGENTS.md 里的实测") && await invoke("session_cwd"));
        const screen = find(".term-session.active .xterm-screen");
        const grid = await invoke("read_screen");
        for (const [row, heading] of ["Current workspace", "Embedded file"].entries()) {
          const rect = screen.getBoundingClientRect();
          const mouse = (type, col) => screen.dispatchEvent(new MouseEvent(type, {
            bubbles:true, cancelable:true, button:0, buttons:type === "mousedown" ? 1 : 0,
            clientX:rect.x+(col+.5)*rect.width/grid.cols, clientY:rect.y+(row+.5)*rect.height/grid.rows,
          }));
          mouse("mousemove",0);
          await check("classic hover " + heading, () => {
            mouse("mousemove",5);
            return screen.closest(".xterm").title.includes("AGENTS.md");
          });
          report.previewEvidence = {
            hoverResolved: screen.closest(".xterm").title.includes("/AGENTS.md"),
            hasLiveDirectory: !!(await invoke("session_cwd")),
            selected: !!window.getSelection()?.toString(),
          };
          mouse("mousedown",5);
          mouse("mouseup",5);
          await check("classic preview " + heading, () => {
            report.previewEvidence.open = !!test("agent-preview");
            report.previewEvidence.rendered = !!test("preview-markdown");
            report.previewEvidence.unresolved = !!test("agent-preview")?.textContent.includes("无法确认目录");
            return test("preview-markdown")?.querySelector("h1")?.textContent === heading;
          });
          test("preview-close").click();
          await check("close classic " + heading, () => !test("agent-preview"));
        }
      }
      test("console-mode-toggle").click();
      const input = () => test("stream-composer-input");
      await check("local stream", input);
      const submit = cmd => {
        const el = input();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(el, cmd);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: cmd }));
        el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      };
      const feed = () => find(".sc-feed");
      submit('echo "$HOME/preview.md $HOME/preview.png"');
      const fileLink = ext => find('.sc-path-link[data-path$="/preview.'+ext+'"]');
      await check("native preview links", () => input() && fileLink("md") && fileLink("png"));
      fileLink("md").click();
      await check("native Markdown", () => test("preview-markdown")?.querySelector("h1")?.textContent === "Preview test");
      test("preview-markdown").querySelector("button").click();
      await check("native line and column", () => test("preview-code")?.querySelector('[data-line="2"] mark')?.textContent === " ");
      test("preview-reference").click();
      await check("native path draft", () => input()?.value.endsWith("/preview.rs:2:4") && !test("agent-preview"));
      fileLink("png").click();
      await check("native image", () => test("preview-image")?.naturalWidth === 1);
      test("image-review").click();
      await check("native annotation canvas", () => test("mark-canvas")?.width === 1);
      test("compare-load").click();
      await check("native compare fresh image", () => test("compare-overlay")?.naturalWidth === 1);
      test("compare-end").click();
      test("preview-close").click();
      await check("native preview dismissed", () => !test("agent-preview") && input());
      test("agent-desk-open").click();
      await check("native results from terminal", () => [...document.querySelectorAll('[data-testid="result-open"]')].some(e=>e.textContent.endsWith("/preview.md")));
      test("desk-close").click();
      await check("native results closed", () => !test("agent-desk"));
      if (previewOnly) {
        report.ok = true;
        return fetch("/result/" + token, { method: "POST", body: JSON.stringify(report) });
      }
      submit("seq 1 35");
      await check("long output", () => input() && feed().scrollHeight > feed().clientHeight + 40);
      feed().scrollTop = 0;
      await check("history unpinned", () => find(".sc-scroll-bottom"));
      submit("echo STREAM_FOLLOW");
      await check("submit follows output", () => input() && feed().textContent.includes("STREAM_FOLLOW") &&
        feed().scrollHeight - feed().scrollTop - feed().clientHeight <= 1);
      submit("/usr/bin/top -s 1 -n 5");
      await check("top enters alternate", () => !feed() && find(".term-session.active .xterm"));
      await new Promise(resolve => setTimeout(resolve, 1400));
      await invoke("send_keys", {keys: "q"});
      await check("top exits cleanly", async () => {
        const b = (await invoke("read_blocks", {limit:1})).at(-1);
        return input() && b?.command.includes("/usr/bin/top") && b.end && !b.output.includes("Processes:") &&
          !b.output_ansi?.includes("CPU usage") && !feed().textContent.includes("Processes:");
      });
      submit("echo AFTER_TOP");
      await check("next output intact", () => input() && feed().textContent.includes("AFTER_TOP"));
      submit("tinyssh_missing_command_71");
      await check("shell error and exit code preserved", async () => {
        const b = (await invoke("read_blocks", {limit:1})).at(-1);
        const body = feed()?.querySelector(".sc-slot:last-child .sc-turn-body");
        return b?.exit_code === 127 && b.output.includes("tinyssh_missing_command_71") &&
          body?.textContent.includes("tinyssh_missing_command_71") && !body.textContent.trim().endsWith("%");
      });
      submit("printf '100%%'");
      await check("literal percent retained", () =>
        feed()?.querySelector(".sc-slot:last-child .sc-turn-body")?.textContent.trim() === "100%");
      // 同时核对最近的已完成块与渲染结果。不能把输入行回显当成命令执行成功。
      for (const [label, cmd, code, expected] of [
        ["pipeline", "printf 'beta\\nalpha\\n' | LC_ALL=C sort", 0, "alpha\nbeta"],
        ["empty success", "true", 0, ""],
        ["stderr", "printf '检查失败\\n' >&2; false", 1, "检查失败"],
        ["unicode", "printf '中文 café 🚀\\n'", 0, "中文 café 🚀"],
        ["color", "printf '\\033[32mREADY\\033[0m\\n'", 0, "READY"],
        ["progress", "printf '10%%\\r50%%\\r100%%\\n'", 0, "100%"],
      ]) {
        submit(cmd);
        await check("stream " + label, async () => {
          const b = (await invoke("read_blocks", {limit:1})).at(-1);
          const card = feed()?.querySelector(".sc-slot:last-child .sc-turn");
          if (!input() || !b?.end || b.command !== cmd || card?.querySelector(".sc-turn-cmd")?.textContent !== cmd) return false;
          const rendered = card.querySelector(".sc-pre")?.textContent ?? "";
          if (b.exit_code !== code || b.output !== expected || rendered !== expected ||
              !card.classList.contains(code ? "sc-turn-err" : "sc-turn-ok") ||
              (label === "color" && !card.querySelector(".sc-fg-ok"))) {
            report.mismatch = { label, code: b.exit_code, output: b.output.slice(-120), rendered: rendered.slice(-120) };
            return false;
          }
          delete report.mismatch;
          return true;
        });
      }
      // 补全只改草稿，随后显式提交，验证真实 zsh 返回的空块没有多余的正文。
      const cdInput = input();
      cdInput.focus();
      const cdPrefix = "cd ~/demo-pro";
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(cdInput, cdPrefix);
      cdInput.dispatchEvent(new InputEvent("input", { bubbles:true, inputType:"insertText", data:cdPrefix }));
      cdInput.dispatchEvent(new KeyboardEvent("keydown", {key:"Tab",bubbles:true,cancelable:true}));
      await check("native directory completion", () => input()?.value === "cd ~/demo-project/");
      cdInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await check("cd without synthetic output", async () => {
        const b = (await invoke("read_blocks", {limit:1})).at(-1);
        const card = feed()?.querySelector(".sc-slot:last-child .sc-turn");
        return b?.command === "cd ~/demo-project/" && b.exit_code === 0 && !b.output &&
          card?.querySelector(".sc-turn-cmd")?.textContent === b.command && !card.querySelector(".sc-turn-empty,.sc-turn-body");
      });
      await check("project cwd", async () => (await invoke("session_cwd"))?.endsWith("/demo-project") && input());
      // 临时 HOME 中的同名替身，覆盖 zsh → 核心命令块 → 原生标签，不调用真实模型。
      for (const tool of ["claude", "codex", "agy", "gemini", "opencode"]) {
        const cmd = "~/" + tool;
        submit(cmd);
        await check(tool + " icon", () => find('.tab-active .session-symbol[data-kind="' + tool + '"]'));
        await check(tool + " project", () => find(".tab-active").title.includes("demo-project"));
        await check(tool + " exit", async () => {
          const b = (await invoke("read_blocks", {limit:1})).at(-1);
          return input() && b?.command === cmd && b.exit_code === 0 && !find(".tab-active .session-symbol");
        });
      }
      submit("~/cursor-query");
      await check("single cursor position reply", async () => {
        const block = (await invoke("read_blocks",{limit:1})).at(-1);
        return input() && block?.command === "~/cursor-query" && block.exit_code === 0;
      });
      if (offlineAgents) {
        // 真实 CLI 在空 HOME 内运行。只观察，绝不在授权菜单中粘贴或确认。
        report.offlineAgents = {};
        for (const tool of ["codex","agy","claude"]) {
          const cmd = "~/agents/" + tool;
          submit(cmd);
          const latest = async () => (await invoke("read_blocks",{limit:1})).at(-1);
          await check(tool + " offline started", async () => (await latest())?.command === cmd);
          const state = report.offlineAgents[tool] = { icon:false, interrupted:false };
          for (let i=0;i<36;i++) {
            state.icon ||= !!find('.tab-active .session-symbol[data-kind="' + tool + '"]');
            if ((await latest())?.end) break;
            await fetch("/tick", { cache:"no-store" });
          }
          // 仅中断仍位于原始标签、同一命令块的启动页。
          for (let i=0;i<2;i++) {
            const block = await latest();
            if (block?.command !== cmd || block.end || find(".tab-active")?.dataset.sid !== sid) break;
            state.interrupted = true;
            await invoke("send_keys",{keys:"\x03"});
            for (let n=0;n<12;n++) await fetch("/tick", {cache:"no-store"});
          }
          await check(tool + " offline back to prompt", async () => {
            const block = await latest();
            state.exit = block?.exit_code;
            if (block?.end && state.exit) {
              state.blocked = /EPERM|operation not permitted/i.test(block.output);
              state.missing = /not found|no such file/i.test(block.output);
            }
            return block?.command === cmd && block.end && input() && !find(".tab-active .session-symbol");
          });
          // Claude Code 在阻断外网时可能直接退出，短命令不保证触发图标。
          if (state.exit === 127 || state.exit === 126 || state.missing) throw Error(tool + " launcher missing");
          if (state.exit && !(tool === "claude" && state.blocked)) throw Error(tool + " unexpected offline exit");
          if (tool!=="claude" && (!state.icon || !state.interrupted)) throw Error(tool + " offline interaction missing");
        }
      }
      const pwd=await invoke("session_cwd");
      const archive={path:pwd+"/test.tssh", pass:"temporary test only",token:null};
      await invoke("connection_archive",{...archive,mode:"backup"});
      const preview=await invoke("connection_archive",{...archive,mode:"import"});
      await check("native encrypted archive preview",()=>preview.token?.length===64 && preview.hosts.length===0);
      // 同目录启动根据操作时的前台状态决定是否切换。先确认原生窗口和
      // WebView 同时就绪，再发起操作，避免事后点击新标签掩盖自动切换失败。
      const inFront = () => !document.hidden && document.hasFocus();
      if (!inFront()) {
        for (const action of ["unminimize", "show", "set_focus"]) {
          await invoke("plugin:window|" + action, {label:"main"});
        }
      }
      await check("source window foreground", async () => {
        const focused = await invoke("plugin:window|is_focused", {label:"main"});
        report.foreground = {native:focused, visible:!document.hidden, focused:document.hasFocus()};
        return focused && inFront() && find(".tab-active")?.dataset.sid === sid;
      });
      find(".tab-active").dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,clientX:380,clientY:60}));
      await check("native open here",()=>test("tab-here"));
      test("tab-here").click();
      await check("native cwd inherited",async()=>{
        const target=(await invoke("list_sessions")).find(s=>s.id!==sid);
        const actual=target && await invoke("session_cwd",{sid:target.id});
        report.openHere={created:!!target, cwd:!!actual,active:find(".tab-active")?.dataset.sid===target?.id,
          notices:window.__t_toasts?.slice(-2).map(t=>t.text)};
        return !!target && actual===pwd;
      });
      const second = (await invoke("list_sessions")).find(s=>s.id!==sid).id;
      await check("new tab automatically selected", () =>
        !document.hidden && document.hasFocus() &&
        find(".tab-active")?.dataset.sid === second &&
        find(".term-session.active")?.dataset.sid === second);
      await check("new tab cwd", () => find(".st-path-label")?.textContent.includes("demo-project"));
      find(".session-toolbar .st-more").click();
      await check("project entry", () => test("tools-projects"));
      test("tools-projects").click();
      await check("project path", () => test("project-path")?.value.endsWith("/demo-project"));
      const select = test("project-tool");
      select.value = "codex";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      test("project-save").click();
      await check("project saved", () => test("project-resume"));
      test("project-resume").click();
      await check("picker command", () => test("project-panel").querySelector("code")?.textContent==="codex resume");
      await window.__TAURI_INTERNALS__.invoke("plugin:window|set_focus", {label:"main"});
      await check("project window ready", () => !document.hidden && document.hasFocus() && !test("project-launch").disabled);
      test("project-launch").click();
      await check("project new tab", () => {
        return !!find(".tab-active") && find(".tab-active").dataset.sid!==second && !test("project-panel");
      });
      await check("project codex", async () => {
        const target = find(".tab-active").dataset.sid;
        const block = (await invoke("read_blocks",{sid:target,limit:1})).at(-1);
        report.project = {cwd: (await invoke("session_cwd",{sid:target}))?.endsWith("/demo-project"),
          prompt: (await invoke("shell_capability",{sid:target}))?.prompt_ready,
          exit:block?.exit_code,icon:!!find('.tab-active .session-symbol'), command: block?.command?.endsWith("command codex resume"), notices:window.__t_toasts?.slice(-2).map(t=>t.text)};
        return report.project.cwd && find('.tab-active .session-symbol[data-kind="codex"]');
      });
      test("draft-open").click();
      await check("draft focused", () => test("draft-text") && document.activeElement===test("draft-text"));
      const pad = test("draft-text");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(pad, "检查草稿\n第二行");
      pad.dispatchEvent(new InputEvent("input", {bubbles:true,inputType:"insertText"}));
      await check("draft editable", () => !test("draft-review")?.disabled);
      test("draft-review").click();
      await check("draft review", () => test("draft-paste"));
      test("draft-paste").click();
      await check("draft delivered", () => !test("draft-pad") && !find(".tab-active .session-symbol"));
      await check("draft returns focus", () => document.activeElement === find(".term-session.active .xterm-helper-textarea"));
    }
    if (fixture) await probeWorkspace({ check, find, test, report, ...fixture });
    report.ok = true;
  } catch (error) {
    report.error = String(error);
    report.focus = { window: document.hasFocus(), hidden:document.hidden, element: document.activeElement?.className };
    report.layout = [".tab", ".term-session", ".xterm", ".toast"].map(sel =>
      Array.from(document.querySelectorAll(sel), el => el.className));
  }
  await fetch("/result/" + token, { method: "POST", body: JSON.stringify(report) });
  if (report.ok && fixture?.editor && !fixture.projects) {
    await window.__TAURI_INTERNALS__.invoke("quit_app");
  }
}

// 仅 desktop-workspace.sh 启用。在真实 WebView 内点击，通过后端核对会话。
async function probeWorkspace({ check, find, test, report, accounts, fingerprint, importStable, bundleDir, editor, projects, procps }) {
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
      // 只选本次新增且已连接的同账号会话，等连接流程结束再处理后台标签。
      // 前台必须自动切入。隐藏的 WKWebView 可能仍有焦点。
      let selected = false;
      await check(name + " terminal " + (i + 1), async () => {
        const rows = (await sessions()).filter(s => s.host_name === name);
        const added = rows.filter(s => !ids.includes(s.id) && s.state === "Connected");
        if (added.length > 1) throw Error("Unexpected extra SSH session");
        const sid = added[0]?.id;
        const tab = sid && all(".tab").find(t => t.dataset.sid === sid);
        const ready = card(name)?.querySelector(".host-connect-btn")?.disabled === false;
        const background = document.hidden || !document.hasFocus();
        report.connection = { name, number:i + 1, selected, background, ready,
          states:rows.map(s => s.state), tab:!!tab, active:!!sid && active() === sid,
          mounted:!!sid && all(".term-session").some(t => t.dataset.sid === sid) };
        if (!tab || !ready) return false;
        if (background && !selected && active() !== sid && (!active() || active() === old)) {
          tab.click();
          selected = true;
          report.backgroundSelections = (report.backgroundSelections ?? 0) + 1;
        }
        return focused(sid);
      });
      ids.push(active());
      if (name === "alpha" && i === 0) {
        if (bundleDir && !selected && !report.connection.background) {
          const original = active();
          await check("first connection offers helper without taking focus", () =>
            test("offer-enable")?.textContent === "安装并启用" && focused(original));
          test("offer-decline").click();
          await check("decline keeps ordinary SSH", async () =>
            !test("session-offer") && (await sessions()).some(s =>
              s.id === original && s.state === "Connected" && !s.persistent));
        }
        if (editor) {
          const sid = active();
          const path = "/home/alpha/note.txt";
          const ipc = async (cmd, args) => {
            try {
              return await window.__TAURI_INTERNALS__.invoke(cmd, { sid, ...args });
            } catch (error) {
              // 报告只含固定操作和错误类别，不包含路径、令牌及命令内容。
              const kind = /^[a-z_]+$/.test(error?.kind ?? "") ? error.kind : "unknown";
              throw Error([cmd, args.op, kind].filter(Boolean).join(" "));
            }
          };
          const edit = (op, token = "", file = path) => ipc("remote_editor", { op, path: file, token });
          const send = keys => ipc("send_keys", { keys: keys + "\r" });
          const text = async () => (await edit("preview")).text.trim();
          const denied = async action => {
            try { await action(); } catch { return true; }
            return false;
          };
          await check("editor initial file", async () => (await text().catch(() => "")) === "first");
          const initial = await edit("preview");
          const twin = "/home/alpha/twin.txt";
          await check("identical twin", async () => (await edit("preview", "", twin)).text === initial.text);
          if (!await denied(() => edit("start", initial.token, twin))) throw Error("Preview applied to another file");
          report.checks.push("other path rejected");
          // 从真实文件面板进入，保存由隔离环境中的系统 Vim 完成。
          test("rb-files").click();
          const row = () => find('.sftp-row[data-name="note.txt"]');
          await check("editor SFTP file", () => {
            report.filePanel = { path: test("sftp-crumbs")?.title, rows: all(".sftp-row").length,
              open: test("rb-files")?.className, error: find(".task-panel .err")?.textContent };
            return row();
          });
          row().dispatchEvent(new MouseEvent("contextmenu", {bubbles:true,clientX:730,clientY:220}));
          await check("editor context menu", () => test("sftp-menu-preview"));
          test("sftp-menu-preview").click();
          await check("editor preview ready", () => test("edit-start"));
          test("edit-start").click();
          await check("editor saved from Vim", async () => test("edit-status") && (await text()) === "vim-first");
          test("edit-stop").click();
          await check("editor finished", () => !test("edit-status"));
          test("rb-files").click();
          const before = await edit("preview");
          const second = await edit("start", before.token);
          await send("printf 'other\\n' > note.txt");
          await check("external change seen", async () => (await text()) === "other");
          await check("editor conflict", () => denied(() => edit("sync", second.token)));
          if ((await text()) !== "other" || !(await edit("stop", second.token)).kept) throw Error("Conflict lost data");
          report.checks.push("conflict preserves both files");
          const old = await edit("preview");
          const third = await edit("start", old.token);
          await send("exit");
          await check("SSH session renewed", async () =>
            (await sessions()).find(s=>s.id===sid)?.state === "Reconfirming");
          await send("pwd");
          await check("SSH restored", async () => (await text().catch(() => "")) === "other");
          if (!await denied(() => edit("sync", third.token))) throw Error("Old editor can sync after reconnect");
          if (!(await edit("stop", third.token)).kept) throw Error("Lost offline copy");
          if (!await denied(() => edit("start", old.token))) throw Error("Stale preview accepted after reconnect");
          report.checks.push("old preview rejected after reconnect");
          const fresh = await edit("preview");
          const fourth = await edit("start", fresh.token);
          await check("fresh preview can save", async () => (await edit("sync", fourth.token)).saved);
          if ((await text()) !== "vim-other") throw Error("Fresh save failed");
          // 最后一份已同步副本留给 quit_app，退出后由外层检查磁盘。
          if (!projects) return;
          if ((await edit("stop", fourth.token)).kept) throw Error("Clean copy retained");
        }
        test("console-mode-toggle").click();
        await check("SSH integration guidance", () => test("toast-action"));
        test("toast-action").click();
        await check("SSH integration opt-in", () => test("host-shell-integration") && !test("host-shell-integration").checked);
        test("host-shell-integration").click();
        test("add-host-actions").querySelector("button").click();
        await check("SSH integration saved", async () => !test("host-shell-integration") &&
          (await window.__TAURI_INTERNALS__.invoke("list_hosts")).find(h => h.name === name)?.shell_integration);
        await check("original SSH kept", () => active() === ids[0]);
      } else if (name === "alpha" && i === 1) {
        const sid = active();
        await check("remote Bash OSC 133", async () =>
          (await window.__TAURI_INTERNALS__.invoke("shell_capability", {sid})).integration_present);
        test("console-mode-toggle").click();
        await check("SSH stream ready", () => test("stream-composer-input"));
        await window.__TAURI_INTERNALS__.invoke("send_keys", { sid, keys: "echo STREAM_SSH_OK\r" });
        await check("SSH stream output", async () =>
          (await window.__TAURI_INTERNALS__.invoke("read_blocks", {sid,limit:1})).at(-1)?.output.includes("STREAM_SSH_OK"));
        if (procps) {
          const invoke = (cmd, args = {}) => window.__TAURI_INTERNALS__.invoke(cmd, { sid, ...args });
          const latest = async () => (await invoke("read_blocks", {limit:1})).at(-1);
          const submit = cmd => {
            const input = test("stream-composer-input");
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, cmd);
            input.dispatchEvent(new InputEvent("input", { bubbles:true, inputType:"insertText", data:cmd }));
            input.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", bubbles:true }));
          };
          await check("SSH composer ready", () => test("stream-composer-input") && find(".sc-feed").textContent.includes("STREAM_SSH_OK"));
          submit("top -d 1");
          await check("SSH procps live grid", async () => active() === sid && focused(sid) &&
            !test("stream-console") && (await latest())?.interactive_screen &&
            (await invoke("read_screen")).text.includes("Tasks:"));
          await invoke("send_keys", {keys:"q"});
          await check("SSH procps clean exit", async () => {
            const b = await latest();
            return b?.command === "top -d 1" && b.end && b.interactive_screen && !b.output.includes("Tasks:") &&
              !b.output_ansi?.includes("Tasks:") && test("stream-composer-input") && !find(".sc-feed").textContent.includes("Tasks:");
          });
          submit("top -b -n 1");
          await check("SSH batch top captured", async () => {
            const b = await latest();
            return b?.end && !b.interactive_screen && b.output.includes("Tasks:") && find(".sc-feed")?.textContent.includes("Tasks:");
          });
          submit("ls");
          await check("SSH next command", async () => {
            const b = await latest();
            return b?.end && b.command === "ls" && b.exit_code === 0 && test("stream-composer-input");
          });
        }
        test("console-mode-toggle").click();
        await check("return to SSH terminal", () => !test("stream-console"));
        await window.__TAURI_INTERNALS__.invoke("send_keys", { sid, keys: "/tmp/codex\r" });
        await check("SSH foreground tool", () => find('.tab-active [data-kind="codex"]'));
        await check("SSH foreground exit", () => !find('.tab-active [data-kind="codex"]'));
      }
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
  const fill = (el, text) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, text);
    el.dispatchEvent(new InputEvent("input", { bubbles:true, inputType:"insertText", data:text }));
  };
  if (projects) {
    card("alpha").querySelector(".host-card-main").click();
    // 窗口获焦与 WebView 可见是两个独立条件。仅恢复本次测试的窗口。
    const windowAction = action => window.__TAURI_INTERNALS__.invoke("plugin:window|" + action, { label: "main" });
    await windowAction("unminimize");
    await windowAction("show");
    await check("SSH project window visible", () => !document.hidden);
    await windowAction("set_focus");
    await check("SSH project source", () => !document.hidden && document.hasFocus() && focused(targets.get("alpha")));
    const original = new Set((await sessions()).map(s => s.id));
    find(".session-toolbar .st-more").click();
    await check("SSH project menu", () => test("tools-projects"));
    test("tools-projects").click();
    await check("SSH project editor", () => test("project-path"));
    const path = "/home/alpha/Project Demo";
    fill(test("project-path"), path);
    const select = test("project-tool");
    select.value = "codex";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await check("SSH project identity", () => !test("project-save").disabled);
    test("project-save").click();
    await check("SSH project saved", () => test("project-resume"));
    test("project-resume").click();
    await check("SSH picker enabled", () => !test("project-launch").disabled &&
      test("project-panel").querySelector("code")?.textContent === "codex resume");
    await check("SSH launch window ready", () => !document.hidden && document.hasFocus() && !test("project-launch").disabled);
    test("project-launch").click();
    await check("SSH project new tab", () => active() && !original.has(active()) && focused(active()));
    const target = active();
    await check("SSH project picker", async () => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const block = (await invoke("read_blocks", { sid: target, limit: 1 })).at(-1);
      report.sshProject = {
        cwd: (await invoke("session_cwd", { sid: target })) === path,
        picker: !!block?.output.includes("PROJECT_PICKER_OK"),
        icon: !!find('.tab-active [data-kind="codex"]'),
        connected: (await sessions()).some(s => s.id === target && s.host_name === "alpha" && s.state === "Connected"),
      };
      return Object.values(report.sshProject).every(Boolean);
    });
    find(".session-toolbar .st-more").click();
    await check("SSH hooks opt in", () => test("tools-hooks")?.getAttribute("aria-checked") === "false");
    test("tools-hooks").click();
    await check("SSH tool menu closed", () => !test("tools-hooks"));
    test("draft-open").click();
    await check("SSH draft open", () => test("draft-text"));
    const pad = test("draft-text");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(pad, "检查草稿\n第二行");
    pad.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
    await check("SSH draft review", () => test("draft-review") && !test("draft-review").disabled);
    test("draft-review").click();
    await check("SSH draft confirm", () => test("draft-paste") && !test("draft-paste").disabled);
    test("draft-paste").click();
    await check("SSH draft exact bytes", async () => (await screen(target)).includes("SSH_DRAFT_OK"));
    const tabFor = id => all(".tab").find(tab => tab.dataset.sid === id);
    tabFor(targets.get("alpha")).click();
    await check("SSH project in background", () => focused(targets.get("alpha")));
    await check("SSH hook received", () => tabFor(target)?.dataset.notice === "waiting");
    await check("SSH picker exit", () => tabFor(target)?.dataset.notice === "exit" &&
      !tabFor(target).querySelector('[data-kind="codex"]') && active() === targets.get("alpha"));
    await check("SSH picker preserves focus", () => focused(targets.get("alpha")));
    tabFor(target).click();
    await check("SSH Git session", () => focused(target));
    find(".session-toolbar .st-more").click();
    await check("SSH Git projects", () => test("tools-projects"));
    test("tools-projects").click();
    await check("SSH Git review available", () => test("project-git-open"));
    test("project-git-open").click();
    await check("SSH Git status", () => test("git-file-index") && test("git-file-working") &&
      test("git-file-new")?.disabled);
    test("git-file-index").click();
    await check("SSH staged diff", () => test("git-patch")?.textContent.includes("-original\n+staged"));
    test("git-file-working").click();
    await check("SSH working diff", () => test("git-patch")?.textContent.includes("-staged\n+working"));
    test("git-trees").click();
    await check("SSH worktree base", () => test("git-new") && !test("git-new").disabled);
    test("git-new").click();
    await check("SSH worktree form", () => test("git-branch"));
    fill(test("git-branch"),"topic/preview");
    fill(test("git-folder"),"Preview Workspace");
    await check("SSH worktree valid", () => !test("git-review").disabled);
    test("git-review").click();
    await check("SSH worktree confirmation", () => test("git-create"));
    test("git-create").click();
    await check("SSH new worktree", () => all('[data-testid="git-save-folder"]').length === 2);
    test("git-back").click();
    await check("SSH project review again", () => test("project-launch"));
    find(".project-panel header button").click();
    await check("SSH Git leaves original terminal", async () =>
      active() === target && (await window.__TAURI_INTERNALS__.invoke("session_cwd",{sid:target})) === path);

    // 在同一连接运行真实 PTY 字节接收器，输入从 WebView 键盘事件进入 xterm。
    const toggleKeyboard = async enabled => {
      find(".session-toolbar .st-more").click();
      await check("SSH keyboard " + (enabled ? "on" : "off"), () =>
        test("tools-extended-keys")?.getAttribute("aria-checked") === String(enabled));
      test("tools-extended-keys").click();
      await check("SSH keyboard target", () => focused(target) && !test("tools-extended-keys"));
    };
    await toggleKeyboard(false);
    await window.__TAURI_INTERNALS__.invoke("send_keys", {sid:target,keys:"sh /tmp/check-keys.sh\r"});
    await check("SSH keyboard negotiated", async () => (await screen(target)).includes("KEYS_NEGOTIATED"));
    for (const mods of [{shiftKey:true},{ctrlKey:true},{}]) {
      if (!focused(target)) throw Error("SSH keyboard target changed");
      for (const type of ["keydown","keyup"]) document.activeElement.dispatchEvent(new KeyboardEvent(type, {
        key:"Enter",code:"Enter",keyCode:13,which:13,bubbles:true,cancelable:true,...mods,
      }));
    }
    await check("SSH keyboard exact bytes", async () => (await screen(target)).includes("KEYS_EXACT"));
    await toggleKeyboard(true);

  }
  if (!bundleDir) return;
  // 可选：仅在临时 SSH 容器内通过实际授权界面安装已签名助手。
  test("persistent-enable-btn").click();
  await check("offline install available", () => find(".pi-offline-toggle") &&
    find(".pi-meta dd").textContent.includes("linux/") && !find(".pi-actions .sc-send-btn").disabled);
  find(".pi-offline-toggle").click();
  await check("offline directory", () => test("persistent-bundle-dir-input"));
  fill(test("persistent-bundle-dir-input"), bundleDir);
  fill(test("persistent-name"), "resume-test");
  await check("install target", () => test("persistent-bundle-dir-input").value === bundleDir &&
    test("persistent-name").value === "resume-test");
  find(".pi-actions .sc-send-btn").click();
  const currentPersistent = async () => (await sessions()).find(s => s.persistent);
  await check("signed install and attach", async () => !test("persistent-install-card") && await currentPersistent());
  const first = await currentPersistent();
  const select = async id => {
    await check("persistent tab", () => all(".tab").some(el => el.dataset.sid === id));
    all(".tab").find(el => el.dataset.sid === id).click();
    await check("persistent focused", () => focused(id));
  };
  await select(first.id);
  const send = (sid, keys) => window.__TAURI_INTERNALS__.invoke("send_keys", {sid, keys:keys + "\r"});
  await send(first.id, "export SESSION_TEST=42; echo ready-$SESSION_TEST");
  await check("state set", async () => (await screen(first.id)).includes("ready-42"));
  await send(first.id, "/tmp/codex");
  await check("persistent foreground tool", () => find('.tab-active [data-kind="codex"]'));
  await check("persistent foreground exit", () => !find('.tab-active [data-kind="codex"]'));
  await send(first.id, "sh /tmp/fixture-old-helper.sh");
  await check("old helper fixture", async () => (await screen(first.id)).includes("FIXTURE_READY"));
  find(".tab-active .tab-x").click();
  const detach = () => all(".confirm-dialog button").find(el => el.textContent.trim() === "断开连接");
  await check("detach confirmation", detach);
  detach().click();
  await check("detached", async () => !(await currentPersistent()));
  all(".tab").find(el => el.dataset.sid === sid).click();
  await check("original terminal", () => focused(sid));
  test("persistent-enable-btn").click();
  await check("remote tool history", () => find('.pi-row [data-kind="codex"]'));
  await check("old helper version", () => test("helper-version")?.textContent.includes("1.99.0") && test("helper-update"));
  find(".pi-offline-toggle").click();
  await check("update source", () => test("persistent-bundle-dir-input"));
  fill(test("persistent-bundle-dir-input"), bundleDir);
  await check("offline update ready", () => test("persistent-bundle-dir-input").value === bundleDir);
  test("helper-update").click();
  await check("signed helper updated", () => !test("helper-update") && test("helper-version")?.textContent.includes(find(".ver-tag").textContent));
  await check("remote task retained", () => test("persistent-attach") && !test("persistent-attach").disabled);
  test("persistent-attach").click();
  await check("reattached", async () => !test("persistent-install-card") && await currentPersistent());
  const second = await currentPersistent();
  await check("same remote identity", () => first.id !== second.id &&
    first.persistent.join("/") === second.persistent.join("/"));
  await select(second.id);
  await send(second.id, "echo resumed-$SESSION_TEST");
  await check("shell state survived", async () => (await screen(second.id)).includes("resumed-42"));
  test("host-new-session").click();
  const freshPersistent = async () => (await sessions()).find(s=>
    s.id !== second.id && s.persistent && !s.end_on_close);
  await check("default creates fresh persistent session", freshPersistent);
  const fresh = (await freshPersistent()).id;
  await select(fresh);
  find(".tab-active .tab-x").click();
  await check("close offers detach and end", () => test("end-session") && detach());
  test("end-session").click();
  await check("only new task ended", async () => !(await sessions()).some(s=>s.id===fresh) &&
    (await window.__TAURI_INTERNALS__.invoke("list_persistent_refs")).length === 1);
  await select(second.id);
  find(".tab-active .tab-x").click();
  await check("detach without terminating",detach);
  detach().click();
  await check("sidebar disconnected",()=>test("host-persistent-session")?.textContent.includes("已断开"));
  test("host-persistent-session").click();
  await check("sidebar continues remote session", async () => {
    const resumed = await currentPersistent();
    return resumed && resumed.persistent.join("/") === first.persistent.join("/");
  });
  await select((await currentPersistent()).id);
  await send(active(), "echo sidebar-$SESSION_TEST");
  await check("sidebar shell memory", async () => (await screen(active())).includes("sidebar-42"));
  await window.__TAURI_INTERNALS__.invoke("plugin:event|emit",{event:"app-close-requested",payload:null});
  await check("mixed quit explains remote and local impact", () => {
    const text = find(".confirm-dialog")?.textContent;
    return text?.includes("持久会话仅断开") && text.includes("普通 SSH 和本地终端") && text.includes("端口转发和文件传输");
  });
  find(".confirm-dialog .ghost").click();
  await check("cancel leaves task running", async () => !find(".confirm-dialog") && await currentPersistent());
}

// macOS 真实 WKWebView 和本机 PTY，不依赖开发构建的 __t 探针。测到下一次
// rAF 观察到的状态变化，不把它解释成屏幕扫描输出或物理触控板输入时延。
async function probePerformance(token, byHostFirst) {
  const find = selector => document.querySelector(selector);
  const test = name => find('[data-testid="' + name + '"]');
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const tick = () => fetch("/tick", {cache:"no-store"});
  const now = () => performance.now();
  const report = {ok:false, viewport:[innerWidth,innerHeight], checks:[]};
  const stats = values => {
    const sorted = [...values].sort((a,b)=>a-b);
    const percentile = p => +sorted[Math.ceil(p*sorted.length)-1].toFixed(2);
    return {n:values.length, p50:percentile(.5), p95:percentile(.95), max:percentile(1)};
  };
  const wait = async (label, ready) => {
    void fetch("/step/" + token + "/" + encodeURIComponent(label));
    const start = now();
    while (!await ready()) {
      if (now()-start > 10000) throw Error(label);
      await tick();
    }
    report.checks.push(label);
  };
  try {
    const term = () => find(".term-session.active");
    const active = () => find(".tab-active")?.dataset.sid;
    const area = () => term()?.querySelector(".xterm-helper-textarea");
    await wait("local tab", () => window.__TAURI_INTERNALS__ && find(".tab"));
    if (!active()) find(".tab").click();
    await wait("attached", () => area() && active());
    await document.fonts.ready;
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const sid = active();
    const send = keys => invoke("send_keys",{sid,keys});
    const text = async () => (await invoke("read_screen",{sid})).text;
    // 等待实际输出标记，而非命令回显。常规缓冲区上限默认 4000 行。
    await send("/usr/bin/awk 'BEGIN{for(i=1;i<=12000;i++) printf \"%05d  测试 abcdefghijklmnopqrstuvwxyz\\n\",i}'\r");
    await wait("long history", async () => (await text()).includes("12000  测试 abcdef"));
    for (let i=0;i<12;i++) await tick();
    const screen = term().querySelector(".xterm-screen");
    const back = term().querySelector(".term-scroll-bottom");
    const intervals = [];
    let fractional = 0;
    for (let i=0;i<120;i++) {
      const deltaY = i<80 ? -41 : 41;
      const wheel = new WheelEvent("wheel",{deltaY,bubbles:true,cancelable:true,deltaMode:0});
      Object.defineProperty(wheel,"wheelDeltaY",{value:-3*deltaY});
      const start=now();
      screen.dispatchEvent(wheel);
      await frame();
      if (screen.style.translate) fractional++;
      intervals.push(now()-start);
    }
    report.scroll = {...stats(intervals), fractional};
    if (back.hidden || !fractional) throw Error("pixel scroll inactive");
    back.click();
    await wait("returned to bottom", () => back.hidden);
    const echo=[];
    area().focus();
    for (let i=0;i<24;i++) {
      const el=area();
      const left=el.style.left, start=now();
      el.dispatchEvent(new InputEvent("input",{bubbles:true,data:"x",inputType:"insertText"}));
      do {
        await frame();
        if (now()-start > 2500) throw Error("cursor after key " + i);
      } while (el.style.left===left);
      await frame();
      echo.push(now()-start);
    }
    if (!(await text()).includes("x".repeat(echo.length))) throw Error("echo mismatch");
    report.inputToFrame=stats(echo);
    await send("\x03");
    const tabs=()=>Array.from(document.querySelectorAll(".tabbar .tab"));
    const local=()=>find('.host-card[data-host-id="local"] .host-connect-btn');
    if (!local()) test("rail-hosts")?.click();
    for(let i=tabs().length;i<30;i++){
      const create=()=>test("host-new-session") || local();
      await wait("create "+i,()=>create() && !create().disabled);
      const previous=new Set(tabs().map(el=>el.dataset.sid));
      create().click();
      await wait("tab "+(i+1),()=>tabs().length===i+1 && !create()?.disabled);
      // 标签先于 attach 完成出现。同主机建连锁在 attach 收尾才释放。
      const added=tabs().find(el=>!previous.has(el.dataset.sid));
      if (!added) throw Error("missing new tab");
      if ((document.hidden || !document.hasFocus()) && active()!==added.dataset.sid) added.click();
      try {
        await wait("ready "+(i+1),()=>term()?.dataset.sid===added.dataset.sid && active()===added.dataset.sid && area());
      } catch (error) {
        // 只记录状态，区分后台未激活、会话已退出、终端未挂载和输入框未就绪。
        report.readiness = {
          count: tabs().length, hidden: document.hidden, focused: document.hasFocus(),
          present: added.isConnected, selected: active() === added.dataset.sid,
          mounted: term()?.dataset.sid === added.dataset.sid, textarea: !!area(),
          state: (await invoke("list_sessions").catch(() => [])).find(s => s.id === added.dataset.sid)?.state,
        };
        throw error;
      }
      await tick();
    }
    const sessions = async () => (await invoke("list_sessions")).map(s=>s.id).sort().join(",");
    const before = await sessions();
    report.layouts={};
    const layouts=["tabs-global","tabs-by-host"];
    for (const layout of byHostFirst ? layouts.reverse() : layouts) {
      test(layout).click();
      await wait(layout,()=>find(".hostbar")?.classList.contains("by-host")===(layout==="tabs-by-host") && tabs().length===30);
      const ids=tabs().map(el=>el.dataset.sid);
      if (new Set(ids).size!==30) throw Error("expected 30 sessions");
      const durations=[];
      for(let i=0;i<60;i++){
        const id=ids[(i*7)%30];
        const target=tabs().find(el=>el.dataset.sid===id);
        const start=now();
        target.click();
        do {
          await frame();
          if (now()-start>2500) throw Error("switch "+i+" active="+(active()===id)+" focus="+document.hasFocus());
        } while(active()!==id || term()?.dataset.sid!==id || !area() || document.activeElement!==area());
        durations.push(now()-start);
      }
      if (await sessions()!==before) throw Error("sessions changed");
      report.layouts[layout]={first:stats(durations.slice(0,30)),repeat:stats(durations.slice(30))};
    }
    report.ok=true;
  } catch(e) { report.error=String(e); }
  await fetch("/result/"+token,{method:"POST",body:JSON.stringify(report)});
}
