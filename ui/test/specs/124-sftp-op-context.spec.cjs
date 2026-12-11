// 124 文件操作目标冻结与异步导航竞态（GitHub #74）：
// A. 批量下载在等目录选择器期间切会话——所有 download_file 仍须投**意图时刻**的
//    会话与原目录（旧码逐笔重读 sidRef，切换后会把后续文件投到新会话——错误主机）。
// B. 慢 resolve 晚到不得反超新导航——latest-wins 按用户意图而非完成顺序
//    （旧码按完成顺序判代际，晚到的旧 resolve 会再 loadDir 覆盖新路径、污染历史栈）。
// demo 判别钩子：demo_pick_slow（选择器一次性延迟）、demo_sftp_resolve_slow
//（resolve 一次性延迟）、window.__dlCalls（download_file 调用留痕）。

const connect = async (page, name) => {
  const c = await page.$(`.host-card:has(.host-name:text-is("${name}"))`);
  if (!c) throw new Error(`host card not found: ${name}`);
  await c.hover();
  await page.waitForTimeout(250);
  await (await c.$('button[title^="连接"]')).click();
  await page.waitForTimeout(1500);
};
const openFiles = async (page) => {
  await page.click('[data-testid="rb-files"]');
  await page.waitForTimeout(900);
};
const names = (page) => page.$$eval(".sftp-row .sftp-name", (els) => els.map((e) => e.textContent.trim()));
const activeSid = (page) => page.$eval(".tab.tab-active", (e) => e.dataset.sid);
const clearSel = async (page) => {
  const has = await page.evaluate(() => !!document.querySelector('[data-testid=sftp-selbar] button[title="清除选择"]'));
  if (has) {
    await page.evaluate(() => document.querySelector('[data-testid=sftp-selbar] button[title="清除选择"]').click());
    await page.waitForTimeout(250);
  }
};
const crumbs = (page) => page.$eval("[data-testid=sftp-crumbs] .cur", (e) => e.textContent.trim()).catch(() => null);

module.exports = {
  title: "SFTP 操作目标冻结：批量下载跨会话不换目标 / 慢导航不反超",
  async run({ page, ck }) {
    // ── 准备：两个已连接会话（本机 + prod-1；prod-1 预置信任，不过指纹门）──
    await connect(page, "本机");
    const sidA = await activeSid(page);
    await openFiles(page);
    await page.waitForSelector('.sftp-row[data-name="access.log"]', { timeout: 8000 });

    await connect(page, "prod-1");
    const sidB = await activeSid(page);
    ck.check("两个会话是不同 sid", !!sidA && !!sidB && sidA !== sidB, `${sidA} / ${sidB}`);

    // ── A. 批量下载在目录选择器在途时切会话 ──
    await page.click(`.tab[data-sid="${sidA}"]`);
    await page.waitForTimeout(700);
    await page.waitForSelector('.sftp-row[data-name="access.log"]', { timeout: 8000 });

    await page.click('[data-testid="sftp-saveas-toggle"]'); // 批量走「一次目录选择器」
    await page.waitForTimeout(250);
    await page.evaluate(() => { window.__dlCalls = []; window.__pickLog = []; });
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", { path: "/Users/demo/BatchDir" }));
    // 选择器慢 1500ms：给切标签留足余量（旧码会在选择器返回后逐笔重读 sidRef）
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_slow", { ms: 1500 }));

    const toggleMod = (await page.evaluate(() => /mac/i.test(navigator.platform))) ? "Meta" : "Control";
    await clearSel(page);
    await page.click('.sftp-row[data-name="access.log"]');
    await page.click('.sftp-row[data-name="error.log"]', { modifiers: [toggleMod] });
    await page.waitForTimeout(250);
    ck.check("多选两文件（选中条在场）", await page.evaluate(() =>
      !!document.querySelector("[data-testid=sftp-selbar]")));

    await page.click("[data-testid=sftp-sel-download]");
    await page.waitForTimeout(200);
    // 选择器在途时切到另一会话
    await page.click(`.tab[data-sid="${sidB}"]`);
    // 轮询两笔 download_file 都发出（不靠固定等待猜选择器返回时刻）
    await page.waitForFunction(() => (window.__dlCalls ?? []).length === 2, null, { timeout: 8000 }).catch(() => {});

    const calls = await page.evaluate(() => window.__dlCalls ?? []);
    ck.check("批量下载真的按两文件各发一次", calls.length === 2, JSON.stringify(calls));
    ck.check("切会话后全部 download_file 仍投原会话（绝不换目标）",
      calls.length === 2 && calls.every((c) => c.sid === sidA),
      `期望 ${sidA}，实得 ${JSON.stringify(calls.map((c) => c.sid))}`);
    const remotes = calls.map((c) => c.remote).sort().join(" ");
    ck.check("远程路径沿用意图时刻的目录（/var/log/nginx 两文件）",
      remotes === "/var/log/nginx/access.log /var/log/nginx/error.log", remotes);
    const locals = calls.map((c) => c.local).sort().join(" ");
    ck.check("本地目标落所选目录（原名直落）",
      locals === "/Users/demo/BatchDir/access.log /Users/demo/BatchDir/error.log", locals);

    // 探针复位（不影响后续用例）
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", {}));

    // ── B. 慢 resolve 晚到不得反超新导航 ──
    // 回 A（文件面板快照恢复到 /var/log/nginx）
    await page.click(`.tab[data-sid="${sidA}"]`);
    await page.waitForTimeout(700);
    await page.waitForSelector('.sftp-row[data-name="archive"]', { timeout: 8000 });
    ck.check("A 会话文件面板恢复在 nginx 目录", (await names(page)).includes("archive"), (await names(page)).join(" / "));

    // 预置：解析 /root 慢 1800ms（一次性）；清掉上一轮的判别标记
    await page.evaluate(() => {
      window.__slowResolveDone = 0;
      window.__demoInvoke?.("demo_sftp_resolve_slow", { path: "/root", ms: 1800 });
    });
    // 意图 1：/root（慢）；意图 2：/root/logs（快，立即可列）
    await page.click('button[aria-label="切换路径输入"]');
    await page.waitForTimeout(150);
    await page.fill('[data-testid="sftp-path-input"]', "/root");
    await page.press('[data-testid="sftp-path-input"]', "Enter");
    await page.fill('[data-testid="sftp-path-input"]', "/root/logs");
    await page.press('[data-testid="sftp-path-input"]', "Enter");

    // 快导航落定
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".sftp-row .sftp-name")].some((e) => e.textContent.trim() === "app.log"),
      null, { timeout: 5000 });
    ck.check("新导航（/root/logs）先行落定", (await names(page)).includes("app.log"));

    // 等慢 resolve 的延迟真正走完（demo 置 __slowResolveDone），再给丢弃路径留出
    // 一次事件循环——不靠「快照后睡固定时长」猜时序
    await page.waitForFunction(() => (window.__slowResolveDone ?? 0) > 0, null, { timeout: 8000 });
    await page.waitForTimeout(200);
    const afterStale = await names(page);
    ck.check("晚到的旧 resolve 不覆盖新导航（仍是 /root/logs）",
      afterStale.includes("app.log") && !afterStale.includes("deploy"), afterStale.join(" / "));
    ck.check("面包屑仍是 /root/logs", (await crumbs(page)) === "logs", String(await crumbs(page)));

    // 历史栈不被旧意图污染：旧的 /root 导航被丢弃后，历史里只应有 /var/log/nginx
    // ——一次「返回」直接回 nginx。先等导航按钮可用（迟到响应若仍占着 loading，
    // 这里会等它落定，而不是因按钮 disabled 误报）
    await page.waitForFunction(() =>
      !document.querySelector('button[aria-label="返回"]').disabled, null, { timeout: 5000 });
    await page.click('button[aria-label="返回"]');
    await page.waitForTimeout(700);
    const afterBack = await names(page);
    ck.check("历史栈按意图记账：返回直接回 nginx", afterBack.includes("archive"), afterBack.join(" / "));
  },
};
