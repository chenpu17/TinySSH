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
const result = Promise.withResolvers();
const workspace = process.argv.includes("--workspace");
const projects = process.argv.includes("--projects");
const procps = process.argv.includes("--procps");
const editor = process.argv.includes("--editor");
if (editor && (!workspace || platform !== "darwin")) throw Error("Use desktop-workspace.sh --editor on macOS");
const localStream = process.argv.includes("--local-stream");
const offlineAgents = process.argv.includes("--offline-agents");
if (offlineAgents && !localStream) throw Error("Use --local-stream --offline-agents on macOS");
if (localStream && (platform !== "darwin" || workspace)) throw Error("Use --local-stream alone on macOS");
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
    return res.end(`(${probe})("${token}","${platform}",${JSON.stringify(fixture)},${probeWorkspace},${localStream},${offlineAgents})`);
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
  if (localStream) {
    if (offlineAgents) {
      const wrappers = spawnSync("python3", ["scripts/ci/agent-startup.py", "--prepare", join(dir,"agents"), "codex", "agy", "claude"],
        {cwd:root, stdio:"inherit",timeout:5000});
      if (wrappers.status !== 0) throw Error("Unable to prepare isolated CLIs");
    }
    env.HOME = dir;
    env.SHELL = "/bin/zsh";
    mkdirSync(join(dir, "demo-project"));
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
  const exe = platform === "win32" ? "tinyssh-app.exe" : "tinyssh-app";
  launchedAt = Date.now();
  child = spawn(join(env.CARGO_TARGET_DIR || join(root, "target"), "debug", exe), [], {
    cwd: root, env, stdio: "inherit",
  });
  stopped = once(child, "exit");
  deadline = setTimeout(() => result.reject(Error("Desktop smoke timed out during " + lastCheck)), workspace ? 90000 : localStream ? 60000 : 30000);
  const raw = await Promise.race([result.promise, stopped.then(() => { throw Error("Desktop exited early"); })]);
  const report = JSON.parse(raw);
  if (localStream && report.ok) {
    const received = readFileSync(join(dir,"draft.bin"),"utf8");
    if (received !== "\x1b[200~检查草稿\n第二行\x1b[201~") throw Error("draft bytes mismatch");
    if (!readFileSync(join(dir,"target-dir"),"utf8").trim().endsWith("/demo-project")) throw Error("project cwd mismatch");
  }
  if (editor && report.ok) {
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

// Runs inside the actual WKWebView / WebView2 / WebKitGTK.
async function probe(token, platform, fixture, probeWorkspace, localStream, offlineAgents) {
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
      submit("cd ~/demo-project");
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
      // 后台窗口不抢焦点，同目录新会话仍可能保留在后台。明确切到测试标签。
      const second = (await invoke("list_sessions")).find(s=>s.id!==sid).id;
      const restoreTestWindow = async () => {
        for (const action of ["unminimize", "show", "set_focus"]) {
          await window.__TAURI_INTERNALS__.invoke("plugin:window|" + action, {label:"main"});
        }
      };
      await restoreTestWindow();
      await check("local tab rendered", () => find('.tab[data-sid="' + second + '"]'));
      find('.tab[data-sid="' + second + '"]').click();
      await check("test window foreground", () => {
        report.foreground = { visible: !document.hidden, focused: document.hasFocus(),
          selected: find(".tab-active")?.dataset.sid===second };
        if (!report.foregroundReported) {
          report.foregroundReported = true;
          void fetch("/step/" + token + "/" + encodeURIComponent(JSON.stringify(report.foreground)), {cache:"no-store"});
        }
        return Object.values(report.foreground).every(Boolean);
      });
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
          if ((await text()) !== "vim-other" || (await edit("stop", fourth.token)).kept) throw Error("Fresh save failed");
          if (!projects) return;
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
  const detach = () => all(".confirm-dialog button").find(el => el.textContent.trim() === "分离会话");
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
}
