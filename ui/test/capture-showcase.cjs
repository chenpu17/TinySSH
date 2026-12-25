// TinySSH v2.1 品牌主页与 README 实机界面截图脚本（纯浏览器 demo 域，全合成数据，不含任何真实主机/凭据）。
// 产出 7 张 1440×900 PNG 到 website/img/（GitHub Pages 与 README 共用，避免重复大图）：
//   1. ui-workbench.png   主工作台（深色 Tokyo Night + 持久会话树 + 经典终端）
//   2. ui-stream.png      流式视图（OSC 133 命令块 + 耗时/退出码 + 可点击文件路径）
//   3. ui-persistent.png  持久会话管理（tinyssh-sessiond 状态、运行中任务与一键接回/新建）
//   4. ui-splits.png      同窗分屏（左右双主机并行查看日志与构建）
//   5. ui-files.png       SFTP 远端文件浏览器与批量操作
//   6. ui-monitor.png     多机监控大屏（通用资源 + NPU 曲线与环形仪表）
//   7. ui-theme-light.png 浅色护眼外观（展示 19 套配色族与 4.5:1 对比度守护）
//
// 视口 1440×900、deviceScaleFactor=1（避免终端 WebGL 画布空白）。
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright-core");
const { resolveBrowser } = require("./browser.cjs");

const BASE = process.env.TINYSSH_UI_BASE || "http://127.0.0.1:5183";
const OUT = path.resolve(__dirname, "..", "..", "website", "img");
const MIN_BYTES = 20 * 1024;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function settle(page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

async function dismissToasts(page) {
  await page.evaluate(() => {
    document.querySelectorAll(".toast button, .toast-x, .toast .close").forEach((b) => b.click());
  });
  await page.waitForFunction(() => !document.querySelector(".attach-hint"), null, { timeout: 9000 }).catch(() => {});
  await sleep(300);
}

async function shot(page, file, label) {
  const dest = path.join(OUT, file);
  await page.evaluate(() => document.activeElement?.blur?.());
  await page.mouse.move(10, 10);
  await settle(page);
  await page.screenshot({ path: dest, animations: "disabled" });
  let bytes = fs.statSync(dest).size;
  if (bytes < MIN_BYTES) {
    console.log(`  ${label}: ${bytes}B 疑似空白，重试一次`);
    await sleep(800);
    await page.screenshot({ path: dest, animations: "disabled" });
    bytes = fs.statSync(dest).size;
  }
  if (bytes < MIN_BYTES) throw new Error(`${file} 仍小于 ${MIN_BYTES}B（${bytes}B）`);
  console.log(`ok ${file}  ${(bytes / 1024).toFixed(1)} KB  (${label})`);
}

async function activeSid(page) {
  return page.evaluate(() => document.querySelector(".tab-active")?.dataset.sid ?? null);
}

async function writeTerm(page, sid, text) {
  await page.evaluate(({ s, txt }) => {
    const t = window.__t_terms?.get(s);
    if (!t) throw new Error("term not found: " + s);
    t.write(txt);
  }, { s: sid, txt: text });
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { path: executablePath } = resolveBrowser();
  const browser = await chromium.launch({ executablePath, headless: true });

  const newCtx = () => browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    locale: "zh-CN",
    colorScheme: "dark",
    reducedMotion: "reduce",
  });

  const errors = [];

  // ── 场景 1~5 & 7：主工作台 / 流式视图 / 持久会话 / 分屏 / SFTP / 护眼主题 ──
  const ctx = await newCtx();
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(String(e)));
  page.setDefaultTimeout(10000);
  const id = (name) => page.getByTestId(name);

  await page.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page.waitForSelector(".hostbar", { timeout: 15000 });
  await sleep(800);

  // 确保深色 Tokyo Night 外观
  await page.evaluate(() => {
    if (document.documentElement.dataset.chrome !== "dark") {
      document.querySelector('[data-testid="cycle-appearance"]')?.click();
    }
  });
  await sleep(400);

  // 选中 prod-1 并创建两个真实感持久会话（codex-api 与 gateway-deploy），让侧栏展示完整 v2.1 持久会话树
  await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
  await page.waitForSelector(".tab-active", { timeout: 6000 });
  await sleep(500);

  for (const name of ["codex-api", "gateway-deploy"]) {
    await id("persistent-enable-btn").click();
    await id("persistent-name").fill(name);
    await page.locator(".pi-actions .sc-send-btn").click();
    await page.locator(".tab-active").filter({ hasText: name }).waitFor({ timeout: 6000 });
    await sleep(400);
  }

  // 将 codex-api 断开为“已断开（远端继续运行）”状态，便于在侧栏一眼看到运行中 + 已断开双态
  await id("persistent-enable-btn").click();
  await id("persistent-directory").waitFor({ timeout: 6000 });
  const codexRow = id("persistent-directory").locator(".pi-row").filter({ hasText: "codex-api" });
  await codexRow.getByTestId("persistent-detach").click();
  await page.getByRole("button", { name: "断开连接", exact: true }).click();
  await sleep(500);
  // 关闭持久会话弹窗
  await page.keyboard.press("Escape");
  await sleep(400);

  // 1) 主工作台（经典终端 + 侧栏持久会话树）
  const deploySid = await activeSid(page);
  await dismissToasts(page);
  await writeTerm(page, deploySid,
    "\x1b[2J\x1b[H" +
    "\x1b[32mops@prod-1\x1b[0m:\x1b[34m/srv/gateway\x1b[0m$ git status -sb\r\n" +
    "## main...origin/main\r\n" +
    "\r\n" +
    "\x1b[32mops@prod-1\x1b[0m:\x1b[34m/srv/gateway\x1b[0m$ cargo build --release --bin gateway-api\r\n" +
    "   \x1b[32mCompiling\x1b[0m gateway-core v2.1.3 (/srv/gateway/crates/core)\r\n" +
    "   \x1b[32mCompiling\x1b[0m gateway-api v2.1.3 (/srv/gateway/crates/api)\r\n" +
    "    \x1b[32mFinished\x1b[0m `release` profile [optimized] target(s) in 18.42s\r\n" +
    "\r\n" +
    "\x1b[32mops@prod-1\x1b[0m:\x1b[34m/srv/gateway\x1b[0m$ systemctl status gateway-api --no-pager\r\n" +
    "\x1b[32m●\x1b[0m gateway-api.service - Edge Gateway API Service\r\n" +
    "     Loaded: loaded (/etc/systemd/system/gateway-api.service; enabled)\r\n" +
    "     Active: \x1b[32mactive (running)\x1b[0m since Thu 2026-12-24 14:12:08 CST; 6h ago\r\n" +
    "   Main PID: 2841 (gateway-api)\r\n" +
    "      Tasks: 12 (limit: 9421)\r\n" +
    "     Memory: 46.8M   CPU: 14.302s\r\n" +
    "     CGroup: /system.slice/gateway-api.service\r\n" +
    "             └─2841 /usr/local/bin/gateway-api --workers 4 --listen 0.0.0.0:8080\r\n" +
    "\r\n" +
    "\x1b[32mops@prod-1\x1b[0m:\x1b[34m/srv/gateway\x1b[0m$ "
  );
  await sleep(500);
  await shot(page, "ui-workbench.png", "主工作台·Tokyo Night 深色");

  // 2) 持久会话管理弹窗
  await id("persistent-enable-btn").click();
  await id("persistent-directory").waitFor({ timeout: 6000 });
  await sleep(500);
  await shot(page, "ui-persistent.png", "持久会话管理器");
  await page.keyboard.press("Escape");
  await sleep(400);

  // 3) 流式视图（OSC 133 命令块 + 耗时/退出码 + 可点击路径）
  await page.evaluate((s) => {
    const now = Date.now();
    const rows = [
      {
        command: "git log -n 3 --oneline",
        exit_code: 0,
        source: "human",
        output_truncated: false,
        start: new Date(now - 95000).toISOString(),
        end: new Date(now - 94940).toISOString(),
        output: "80f38a2 feat(ui): add GitHub issue bug report entry & release v2.1.3\nb795962 feat(ssh): selective local passwordless SSH sync\n4c19d0e fix(pty): enforce UTF-8 locale on macOS local shell",
        output_ansi: "\x1b[33m80f38a2\x1b[0m feat(ui): add GitHub issue bug report entry & release v2.1.3\n\x1b[33mb795962\x1b[0m feat(ssh): selective local passwordless SSH sync\n\x1b[33m4c19d0e\x1b[0m fix(pty): enforce UTF-8 locale on macOS local shell",
      },
      {
        command: "cargo test -p gateway-core --quiet",
        exit_code: 0,
        source: "human",
        output_truncated: false,
        start: new Date(now - 52000).toISOString(),
        end: new Date(now - 48620).toISOString(),
        output: "running 24 tests\n........................\ntest result: ok. 24 passed; 0 failed; 0 ignored; finished in 3.38s",
        output_ansi: "running 24 tests\n........................\ntest result: \x1b[32mok\x1b[0m. 24 passed; 0 failed; 0 ignored; finished in 3.38s",
      },
      {
        command: "ls -lh /var/log/nginx",
        exit_code: 0,
        source: "human",
        output_truncated: false,
        start: new Date(now - 14000).toISOString(),
        end: new Date(now - 13970).toISOString(),
        output: "total 72M\n-rw-r----- 1 www-data adm  70M Dec 24 22:40 /var/log/nginx/access.log\n-rw-r----- 1 www-data adm 2.0M Dec 24 22:38 /var/log/nginx/error.log\ndrwxr-xr-x 2 www-data adm 4.0K Dec 24 00:00 /var/log/nginx/archive",
        output_ansi: "total 72M\n-rw-r----- 1 www-data adm  70M Dec 24 22:40 \x1b[36m/var/log/nginx/access.log\x1b[0m\n-rw-r----- 1 www-data adm 2.0M Dec 24 22:38 \x1b[36m/var/log/nginx/error.log\x1b[0m\ndrwxr-xr-x 2 www-data adm 4.0K Dec 24 00:00 \x1b[34m/var/log/nginx/archive\x1b[0m",
      },
    ];
    localStorage.setItem("ui.v2.blocksExtra:" + s, JSON.stringify(rows));
    window.__t_terms?.get(s)?.write("\x1b]133;D;0\x07");
  }, deploySid);
  await sleep(300);
  await id("console-mode-toggle").click();
  await id("stream-composer-input").waitFor({ timeout: 6000 });
  await sleep(600);
  await dismissToasts(page);
  await shot(page, "ui-stream.png", "流式视图·命令块");

  // 切回经典终端，准备 SFTP 文件面板与分屏
  await id("console-mode-toggle").click();
  await sleep(400);

  // 4) SFTP 远端文件浏览器
  await id("rb-files").click();
  await page.waitForFunction(() => document.querySelectorAll(".sftp-row").length >= 4, null, { timeout: 9000 });
  await page.click('.sftp-row[data-name="access.log"]');
  await sleep(500);
  await dismissToasts(page);
  await shot(page, "ui-files.png", "SFTP 远端文件管理");
  await id("rb-files").click();
  await sleep(400);

  // 5) 同窗左右分屏（左 prod-1 gateway-deploy，右 staging-1 实时日志；先确保 staging-1 在线）
  await page.locator('.session-toolbar button[title^="分屏"]').click();
  await id("split-dir-lr").click();
  await page.locator(".split-menu .sm-item").filter({ hasText: "staging-1" }).click();
  await page.locator(".pane-div.div-lr").waitFor({ timeout: 6000 });
  await sleep(400);
  // 若右侧 staging-1 为预置未连接态，点「重连」并信任指纹让双窗均为实时在线
  const reconBtn = page.locator(".pane-right button").filter({ hasText: "重连" }).first();
  if (await reconBtn.isVisible().catch(() => false)) {
    await reconBtn.click();
    await sleep(600);
    await page.evaluate(() => {
      const b = [...document.querySelectorAll(".hk-actions button")].find((x) => x.textContent.includes("信任并连接"));
      if (b) b.click();
    });
    await sleep(1000);
  }
  const rightSid = await page.evaluate(() => {
    const el = document.querySelector(".pane-right .term-session");
    return el?.dataset.sid ?? "s-demo-0002";
  });
  await writeTerm(page, rightSid,
    "\x1b[2J\x1b[H" +
    "\x1b[36mops@staging-1\x1b[0m:\x1b[34m/var/log/app\x1b[0m$ tail -f api.log\r\n" +
    "22:41:02 \x1b[32mINFO \x1b[0m req=9a1c POST /v1/sessions      202   38ms\r\n" +
    "22:41:05 \x1b[32mINFO \x1b[0m req=9a1d GET  /v1/metrics       200   11ms\r\n" +
    "22:41:09 \x1b[33mWARN \x1b[0m req=9a1e upstream retry #1      504  302ms\r\n" +
    "22:41:10 \x1b[32mINFO \x1b[0m req=9a1e upstream recovered     200   24ms\r\n" +
    "22:41:14 \x1b[32mINFO \x1b[0m req=9a1f GET  /health           200    2ms\r\n" +
    "22:41:18 \x1b[32mINFO \x1b[0m req=9a20 POST /v1/sync/attach   200   19ms\r\n"
  );
  await sleep(500);
  await dismissToasts(page);
  await shot(page, "ui-splits.png", "同窗左右分屏");
  await page.locator('.session-toolbar button[title^="退出分屏"]').click();
  await sleep(400);

  // 7) 浅色护眼主题（light + sage）
  await id("rail-settings").click();
  await page.waitForSelector('[data-testid="settings-pane-appearance"]', { timeout: 6000 });
  await page.locator('[data-testid="settings-pane-appearance"] button').filter({ hasText: "浅色" }).first().click();
  await page.waitForFunction(() => document.documentElement.dataset.chrome === "light", null, { timeout: 5000 }).catch(() => {});
  await page.locator('[data-testid="settings-pane-appearance"] button').filter({ hasText: "护眼" }).first().click();
  await page.waitForFunction(() => document.documentElement.dataset.theme === "sage", null, { timeout: 5000 }).catch(() => {});
  await sleep(300);
  await id("settings-close").click();
  await sleep(500);
  await dismissToasts(page);
  await shot(page, "ui-theme-light.png", "浅色护眼主题");
  await ctx.close();

  // ── 场景 6：多机监控大屏 + NPU（独立上下文，恢复深色东京夜）──
  const ctx2 = await newCtx();
  const page2 = await ctx2.newPage();
  page2.on("pageerror", (e) => errors.push(String(e)));
  page2.setDefaultTimeout(10000);

  await page2.goto(`${BASE}/`, { waitUntil: "networkidle" });
  await page2.waitForSelector(".hostbar", { timeout: 15000 });
  await sleep(700);
  await page2.evaluate(() => {
    if (document.documentElement.dataset.chrome !== "dark") {
      document.querySelector('[data-testid="cycle-appearance"]')?.click();
    }
  });
  await sleep(300);

  // 连接 staging-1 让监控大屏呈现多台主机卡片
  try {
    const card = await page2.$('.host-card:has(.host-name:text-is("staging-1"))');
    if (card) {
      await card.hover();
      await sleep(250);
      await (await card.$('button[title^="连接"]'))?.click();
      await sleep(700);
      await page2.evaluate(() => {
        const b = [...document.querySelectorAll(".hk-actions button")].find((x) => x.textContent.includes("信任并连接"));
        if (b) b.click();
      });
      await sleep(1000);
    }
  } catch (e) {
    console.log("staging-1 connect skipped:", e.message);
  }

  // 等演示 CPU 正弦波进入正半相（cos(t/17) > 0.25）再采集，确保环形仪表与走势线饱满非零
  await page2.waitForFunction(() => {
    const x = Date.now() / 1000 / 17;
    return Math.cos(x) > 0.25;
  }, null, { timeout: 120000 });

  await page2.click('[data-testid="rail-monitor"]');
  await page2.waitForSelector('[data-testid="monitor-view"]', { timeout: 6000 });
  await sleep(300);
  if (await page2.$('[data-testid="mon-empty"]')) {
    await page2.click('[data-testid="mon-sw-general-big"]');
    await sleep(300);
  }
  await page2.waitForSelector('[data-testid="mon-card"]', { timeout: 10000 });
  await page2.waitForFunction(
    () => /(B\/s|KB\/s|MB\/s)/.test(document.querySelector(".mon-card-body")?.textContent ?? ""),
    null, { timeout: 15000 },
  ).catch(() => {});
  await page2.click('[data-testid="mon-sw-npu"]');
  await page2.waitForSelector('[data-testid="mon-npu"]', { timeout: 12000 }).catch(() => {});
  await page2.waitForFunction(
    () => (document.querySelector(".mon-spark.cpu polyline")?.points.length ?? 0) >= 8,
    null, { timeout: 35000 },
  ).catch(() => {});
  await page2.waitForFunction(
    () => [...document.querySelectorAll(".mon-ring-num")].some((el) => {
      const t = (el.textContent || "").trim();
      return /^\d+%$/.test(t) && t !== "0%";
    }),
    null, { timeout: 45000 },
  ).catch(() => {});
  await sleep(500);
  await dismissToasts(page2);
  await shot(page2, "ui-monitor.png", "多机监控大屏+NPU");
  await ctx2.close();

  await browser.close();
  if (errors.length) console.log("页面 JS 异常:", errors.slice(0, 3).join(" | "));
  console.log("done ->", OUT);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
