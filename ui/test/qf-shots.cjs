// 主题⑧轮证据：静林 × 专注模式专项截图（GitHub #73）+ 护眼（sage）对照。
// 覆盖：深浅 × 常规/专注 × 单窗格/分屏（8 张），外加 125% 界面缩放两档与窄窗一张。
// 色板走 localStorage 首帧恢复（theme-boot），终端派生主题与真实启动同一条链路。
// 输出默认 .ux-shots/quiet-forest/<palette>-<chrome>-<view>.png
const { chromium } = require("playwright-core");
const { resolveBrowser } = require("./browser.cjs");
const fs = require("fs");

const BASE = process.env.TINYSSH_UI_BASE || "http://localhost:5183";
const OUT = process.env.SHOT_DIR || ".ux-shots/quiet-forest";
fs.mkdirSync(OUT, { recursive: true });

function payload() {
  const L = [];
  for (let i = 230; i <= 236; i++) L.push(`\x1b[90m${String(i).padStart(4)}\x1b[0m  history filler line`);
  L.push("\x1b[1;32m➜\x1b[0m  \x1b[1;36m~/deploy\x1b[0m  \x1b[31mmain\x1b[0m \x1b[33m✚2\x1b[0m");
  L.push("$ ls -la --color=auto");
  L.push("drwxr-xr-x  \x1b[34m.\x1b[0m          drwxr-xr-x  root  4.0K \x1b[90mOct 10 09:12\x1b[0m");
  L.push("-rwxr-xr-x  \x1b[1;32mdeploy.sh\x1b[0m   \x1b[33m8.4K\x1b[0m \x1b[90mOct  9 22:41\x1b[0m");
  L.push("drwxr-xr-x  \x1b[1;34m中文目录名\x1b[0m  root  4.0K  \x1b[90mOct  9 21:03\x1b[0m");
  L.push("$ git log --oneline --graph -3");
  L.push("\x1b[33m*\x1b[0m \x1b[36ma66a950\x1b[0m UX-R1 G5 证据归档");
  L.push("\x1b[33m*\x1b[0m \x1b[36m11ce738\x1b[0m 清理 .gitignore 残留");
  L.push("CPU \x1b[32m███████████\x1b[90m░░░░░░░\x1b[0m 58%   MEM \x1b[33m██████\x1b[90m░░░░░░░░░░\x1b[0m 34%");
  L.push("┌─ \x1b[1mdeploy plan\x1b[0m ─────────────────────────┐");
  L.push("│  host   prod-1   canary \x1b[32mok\x1b[0m    │");
  L.push("│  host   prod-2   canary \x1b[31mfail\x1b[0m  │");
  L.push("└────────────────────────────────┘");
  L.push("\x1b[1;32m➜\x1b[0m  \x1b[1;36m~/deploy\x1b[0m ");
  return L.join("\r\n");
}

const writeAll = (page) => page.evaluate((p) => {
  for (const t of window.__t_terms?.values() ?? []) t.write(p);
}, payload());

/** 副窗格单独铺一屏「另一台机器」的样子，避免两格内容一模一样。
 *  注意：分屏后终端只在真正发生滚动时重绘（headless 下的 xterm 画布惰性），
 *  所以内容要超过一屏（34 行）——顶部几行灰字历史会被滚走，底部正好留满。 */
const writeRightPane = (page) => page.evaluate(() => {
  const pane = document.querySelector(".term-session.pane-right");
  const t = pane?.dataset.sid ? window.__t_terms?.get(pane.dataset.sid) : null;
  if (!t) return;
  const lines = ["\x1b[2J\x1b[H"];
  for (let i = 0; i < 8; i++) lines.push(`\x1b[90m${String(211 + i).padStart(4)}  history filler line\x1b[0m`);
  lines.push(
    "ops@prod-1:~$ systemctl status nginx --no-pager",
    "\x1b[1m● nginx.service\x1b[0m - A high performance web server",
    "     Loaded: loaded (/lib/systemd/system/nginx.service; enabled)",
    "     Active: \x1b[32mactive (running)\x1b[0m since Tue 2026-12-09 21:14:03 UTC",
    "   Main PID: 812 (nginx)",
    "      Tasks: 3 (limit: 4653)",
    "     Memory: 12.4M",
    "ops@prod-1:~$ tail -n 4 /var/log/nginx/access.log",
    "10.0.0.24 - - [10/Dec/2026:08:51:02] \"GET /healthz HTTP/1.1\" 200 2",
    "10.0.0.31 - - [10/Dec/2026:08:51:07] \"GET /v1/builds HTTP/1.1\" 200 3184",
    "10.0.0.15 - - [10/Dec/2026:08:51:11] \"POST /deploy HTTP/1.1\" \x1b[33m202\x1b[0m 61",
    "ops@prod-1:~$ uptime",
    " 08:51:19 up 14 days,  3:07,  2 users,  load average: 0.42, 0.51, 0.48",
    "ops@prod-1:~$ ps -eo pid,pcpu,rss,comm --sort=-pcpu | head -12",
    "  PID %CPU   RSS COMMAND",
    "  812  1.2 12444 nginx",
    " 1503  0.8 18920 node",
    " 2044  0.3  9256 tmux: server",
    "  621  0.2  6880 systemd-journald",
    " 1990  0.1  5120 sshd",
    "  813  0.1 11008 nginx: worker",
    "  904  0.1 33120 dockerd",
    "  951  0.0 24880 containerd",
    " 2101  0.0  3800 cron",
    " 2210  0.0  4020 sshd: ops",
    "    1  0.0  4120 systemd",
    "ops@prod-1:~$ ",
  );
  t.write(lines.join("\r\n"));
});

const boot = async (page, palette, chrome, zenStrip = "pin") => {
  await page.goto(BASE, { waitUntil: "networkidle" });
  await page.evaluate(({ palette, chrome, zenStrip }) => {
    localStorage.setItem("ui.palette", palette);
    localStorage.setItem("ui.chrome", chrome);
    localStorage.setItem("ui.focus", "0");
    localStorage.setItem("ui.zenStrip", zenStrip);
    // 深浅事实源是 workspace blob 的 chrome 域（ui.chrome 只是首帧镜像）；
    // 不写这里，App 挂载后会按 system 决议，headless Chrome 恒判浅色。
    localStorage.setItem("ui.v2.workspace", JSON.stringify({
      schema_version: 1, chrome, hostbar: null, terminal: null, sessions: null,
    }));
  }, { palette, chrome, zenStrip });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".hostbar", { timeout: 30000 });
  await page.waitForTimeout(700);
  const got = await page.evaluate(() => document.documentElement.dataset.chrome);
  if (got !== chrome) throw new Error(`chrome 未生效：期望 ${chrome} 实得 ${got}`);
};

const openSession = async (page) => {
  // 窄窗下标签可能是浮层结构，page.click 会被遮挡——直接派发点击更稳
  await page.evaluate(() => {
    const tab = [...document.querySelectorAll(".tab")]
      .find((t) => t.querySelector(".tab-label")?.textContent === "prod-1");
    tab?.click();
  });
  await page.waitForSelector(".term-session.active", { timeout: 15000 });
  await page.waitForTimeout(700);
  await writeAll(page);
  await page.waitForTimeout(700);
};

const toggleFocus = async (page) => {
  await page.evaluate(() => document.querySelector('[data-testid="focus-toggle"]')?.click());
  await page.waitForTimeout(900);
};

const rightClickTabIdx = async (page, idx) => {
  await page.evaluate((i) => {
    const tab = document.querySelectorAll(".tab")[i];
    if (!tab) throw new Error("tab not found: " + i);
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 380, clientY: 130 }));
  }, idx);
  await page.waitForTimeout(350);
};

const clickItem = async (page, part) => {
  await page.evaluate((p) => {
    const b = [...document.querySelectorAll(".ctx-menu [role=menuitem]")].find((x) => x.textContent.includes(p));
    if (!b) throw new Error("menuitem not found: " + p);
    b.click();
  }, part);
  await page.waitForTimeout(500);
};

/** 抓第二个标签拖到主窗格右侧 → 左右分屏 */
const dragTab = async (page, idx, fx, fy) => {
  const pos = await page.evaluate(({ i, x, y }) => {
    const tab = document.querySelectorAll(".tab")[i];
    if (!tab) throw new Error("tab not found: " + i);
    const s = tab.querySelector(".tab-label").getBoundingClientRect();
    const r = document.getElementById("term").getBoundingClientRect();
    return { sx: s.left + s.width / 2, sy: s.top + s.height / 2, tx: r.left + r.width * x, ty: r.top + r.height * y };
  }, { i: idx, x: fx, y: fy });
  await page.mouse.move(pos.sx, pos.sy);
  await page.mouse.down();
  await page.mouse.move((pos.sx + pos.tx) / 2, (pos.sy + pos.ty) / 2, { steps: 4 });
  await page.mouse.move(pos.tx, pos.ty, { steps: 4 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.waitForTimeout(700);
};

/** 单色板单形态四连拍：单窗格常规/专注 + 分屏常规/专注 */
async function shootPair(page, palette, chrome, shot, errors) {
  await boot(page, palette, chrome);
  await openSession(page);
  await shot(`${palette}-${chrome}-single`);

  // 设置面板 → 终端分类：滚到「舒适阅读预设」卡片（一键 16px/1.30/关闪烁/零字距）
  await page.click(".hb-settings").catch(() => {});
  await page.waitForTimeout(700);
  await page.click('[data-testid="settings-cat-terminal"]').catch(() => {});
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const pane = document.querySelector(".settings-pane");
    const el = document.querySelector('[data-testid="comfort-preset-apply"]')?.closest(".set-card");
    if (pane && el) {
      const top = el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
      pane.scrollTop = Math.max(0, top - 120);
    }
  });
  await page.waitForTimeout(400);
  await shot(`${palette}-${chrome}-settings`);
  await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(500);

  await toggleFocus(page);
  await shot(`${palette}-${chrome}-focus-single`);

  await toggleFocus(page);
  // demo 预置的 staging-1 本身就是断线态（断线横幅 fixture），不适合当分屏证据；
  // 复制当前标签得到一个连接中的同主机会话，再拖进右侧 → 左右分屏（同一分屏组）。
  await rightClickTabIdx(page, 0);
  await clickItem(page, "复制标签页（同主机新会话）");
  await page.waitForTimeout(1200);
  await page.evaluate(() => document.querySelectorAll(".tab")[0]?.click());
  await page.waitForTimeout(600);
  const tabCount = await page.evaluate(() => document.querySelectorAll(".tab").length);
  await dragTab(page, tabCount - 1, 0.9, 0.5);
  const panes = await page.evaluate(() => document.querySelectorAll(".pane-left, .pane-right").length);
  if (panes !== 2) errors.push(`${palette}/${chrome}: 分屏未建立（pane=${panes}）`);
  // 分屏建立后两格的 xterm 要等 ResizeObserver 的 fit 落定。fit 前画布仍是整窗
  // 宽度，长行不会折行，只会在格右缘被裁掉——写证据内容前等到画布不宽于格子。
  await page.waitForFunction(() => {
    const panes = [...document.querySelectorAll(".term-session.pane-left, .term-session.pane-right")];
    return panes.length === 2 && panes.every((pane) => {
      const screen = pane.querySelector(".xterm-screen");
      return !screen || screen.getBoundingClientRect().width <= pane.getBoundingClientRect().width + 1;
    });
  }, undefined, { timeout: 6000 }).catch(() => errors.push(`${palette}/${chrome}: 分屏 fit 未在 6s 内落定`));
  await page.waitForTimeout(300);
  await writeAll(page);
  await page.waitForTimeout(300);
  await writeRightPane(page);
  await page.waitForTimeout(700);
  await shot(`${palette}-${chrome}-split`);

  await toggleFocus(page);
  await shot(`${palette}-${chrome}-focus-split`);
  await toggleFocus(page);
}

/** 自动隐藏形态的真实证据（GitHub #73 审核）：demo 预置待审批会把标签条钉住、
 *  浮标不渲染。经 demo 收口拒绝掉，等真实浮标出现，再拍「藏态浮标」与
 *  「hover 展开贴顶条」两张。 */
async function shootAutoHide(page, palette, chrome, shot, errors) {
  await boot(page, palette, chrome, "auto");
  await openSession(page);
  // demo 预置的 prod-1 会话归 Agent 所有（协作徽标「Agent 活动中」），zenPin 会按
  // agent-owned 钉住标签条——这不是自动隐藏形态。复制一个同主机新会话（人在
  // 值守）再进专注，才是真实浮标路径（GitHub #73 视觉审核发现的取景错误）。
  await rightClickTabIdx(page, 0);
  await clickItem(page, "复制标签页（同主机新会话）");
  await page.waitForTimeout(1200);
  await writeAll(page);
  await page.waitForTimeout(500);
  const cleared = await page.evaluate(async () => {
    const inv = window.__demoInvoke;
    if (!inv) return 0;
    const items = await inv("list_approvals", { pendingOnly: true });
    for (const a of items) await inv("decide_approval", { id: a.id, decision: "deny" });
    return items.length;
  });
  await page.waitForFunction(() =>
    !document.querySelector('[data-testid="collab-entry"]')?.textContent?.includes("待审批"),
    undefined, { timeout: 8000 }).catch(() => {});
  await toggleFocus(page);
  await page.mouse.move(720, 520);
  await page.waitForTimeout(600);
  const pillSeen = await page.evaluate(() => {
    const el = document.querySelector(".zen-pill");
    return !!el && getComputedStyle(el).display !== "none"
      && !document.querySelector(".tabbar-row")?.classList.contains("zen-pin");
  });
  if (!pillSeen) {
    const why = await page.evaluate(() => {
      const strip = document.querySelector(".tabbar-row");
      return {
        shell: document.querySelector(".app-shell")?.className,
        zenPin: strip?.classList.contains("zen-pin"),
        pill: !!document.querySelector(".zen-pill"),
        collab: document.querySelector('[data-testid="collab-entry"]')?.textContent,
      };
    });
    errors.push(`${palette}/${chrome}: 自动隐藏浮标未出现（拒绝 ${cleared} 条待审批）${JSON.stringify(why)}`);
  }
  await shot(`${palette}-${chrome}-focus-auto`);
  await page.hover(".zen-pill").catch(() => {});
  await page.waitForTimeout(600);
  await shot(`${palette}-${chrome}-focus-auto-strip`);
  await toggleFocus(page);
}

(async () => {
  const { path: executablePath, source } = resolveBrowser();
  console.log(`browser: ${source} ${executablePath}`);
  const browser = await chromium.launch({ executablePath, headless: true });
  const errors = [];

  const shotIn = (page, dir) => (name) => page.screenshot({ path: `${dir}/${name}.png` });

  // 主档：100% 界面，1440×900 @2x
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: "zh-CN" });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push("pageerror: " + String(e)));
  const shot = shotIn(page, OUT);

  for (const chrome of ["dark", "light"]) {
    await shootPair(page, "quiet-forest", chrome, shot, errors);
    await shootPair(page, "sage", chrome, shot, errors);
    await shootAutoHide(page, "quiet-forest", chrome, shot, errors);
    console.log(`✓ quiet-forest vs sage / ${chrome}（含自动隐藏形态）`);
  }
  await ctx.close();

  // 125% 界面缩放：同物理尺寸 1440×900，CSS 视口 1152×720（Windows 125% 的口径）
  const ctx125 = await browser.newContext({ viewport: { width: 1152, height: 720 }, deviceScaleFactor: 1.25, locale: "zh-CN" });
  const page125 = await ctx125.newPage();
  page125.on("pageerror", (e) => errors.push("pageerror(125%): " + String(e)));
  const shot125 = shotIn(page125, OUT);
  await boot(page125, "quiet-forest", "dark");
  await openSession(page125);
  await shot125("quiet-forest-dark-single-125");
  await toggleFocus(page125);
  await shot125("quiet-forest-dark-focus-single-125");
  await ctx125.close();

  // 窄窗：手机横屏/小窗口径（≤720px，触发静林专注留白 6×10 降级档）
  const ctxN = await browser.newContext({ viewport: { width: 700, height: 560 }, deviceScaleFactor: 2, locale: "zh-CN" });
  const pageN = await ctxN.newPage();
  pageN.on("pageerror", (e) => errors.push("pageerror(narrow): " + String(e)));
  const shotN = shotIn(pageN, OUT);
  await boot(pageN, "quiet-forest", "light");
  await openSession(pageN);
  await shotN("quiet-forest-light-single-narrow");
  await toggleFocus(pageN);
  // 等「已进入专注模式」toast 自行退场：窄窗下它正好压住居中的接入提示条
  await pageN.waitForTimeout(4200);
  await shotN("quiet-forest-light-focus-single-narrow");
  await ctxN.close();

  await browser.close();
  console.log("errors:", errors.length ? errors : "none");
  console.log(`done → ${OUT}`);
})().catch((e) => { console.error(e); process.exit(1); });
