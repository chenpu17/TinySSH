// 60 界面语言（i18n 轮）：字典反转 t()——默认 zh（全部既有 spec 的中文断言零扰动）；
// localStorage 预置 en 启动即英文（chrome 断言：设置面板/主机栏/欢迎页/状态栏）；
// 面板内切换 zh↔en 即时生效（App locale state 触发全树重渲染，无 reload）；
// 持久化落 localStorage（demo 域 persistSetting 落点=LS_KEY 同键）。

module.exports = {
  legacyTmux: true,
  title: "界面语言（zh 默认 / en 切换即时生效 / 持久化）",
  async run({ page, browser, ck, BASE }) {
    // ── A. 默认 zh：既有形态零扰动（harness 已开好 demo 页）──
    await page.waitForTimeout(1200);
    await page.click(".hb-settings");
    await page.waitForTimeout(600);
    ck.check("默认 zh：设置标题为中文",
      (await page.evaluate(() => document.querySelector(".settings-title")?.textContent)) === "设置");
    ck.check("默认 zh：外观分类卡有「应用外观」标题",
      (await page.evaluate(() => !!document.querySelector(".settings-pane")?.textContent.includes("应用外观"))));
    ck.check("默认 zh：界面语言下拉值为 zh",
      (await page.evaluate(() => document.querySelector('[data-testid="locale-select"]')?.value)) === "zh");
    await page.click('[data-testid="settings-close"]');
    await page.waitForTimeout(400);

    // ── B. localStorage 预置 en → 启动即英文（新页 addInitScript 先于应用脚本）──
    const page2 = await browser.newPage();
    await page2.addInitScript(() => localStorage.setItem("ui.v2.locale", "en"));
    await page2.addInitScript(() => {
      localStorage.setItem("ui.legacyTmux", "1");
      localStorage.setItem("ui.hostTabs", "0");
    });
    await page2.goto(BASE, { waitUntil: "domcontentloaded" });
    await page2.waitForTimeout(1200);
    const hostTxt2 = await page2.evaluate(() => document.body.innerText);
    ck.check("en 启动：主机栏「本机」节头变 This machine",
      (await page2.evaluate(() => document.querySelector('[data-testid="local-host-section"] h4')?.textContent)) === "This machine",
      await page2.evaluate(() => document.querySelector('[data-testid="local-host-section"]')?.innerText ?? "NO SECTION"));
    ck.check("en 启动：欢迎页主行动钮变 Add host",
      hostTxt2.includes("Add host"), "");
    ck.check("en 启动：状态栏传输 chip 变 Transfers",
      hostTxt2.includes("Transfers"), "");
    ck.eq("英文文档语言", await page2.locator("html").getAttribute("lang"), "en");
    ck.eq("内置本机名已翻译", await page2.locator(".host-name").filter({ hasText: "This machine" }).count(), 1);
    await page2.click(".hb-settings");
    await page2.waitForTimeout(600);
    ck.check("en 启动：设置标题变 Settings",
      (await page2.evaluate(() => document.querySelector(".settings-title")?.textContent)) === "Settings",
      await page2.evaluate(() => document.querySelector(".settings-title")?.textContent));
    ck.check("en 启动：分类导航变 Appearance",
      (await page2.evaluate(() => document.querySelector('[data-testid="settings-cat-appearance"]')?.textContent ?? "")).includes("Appearance"));
    ck.check("en 启动：语言下拉值为 en（默认开在外观卡）",
      (await page2.evaluate(() => document.querySelector('[data-testid="locale-select"]')?.value)) === "en");
    const assistHintEn = await page2.locator('[data-testid="desktop-assist-ball-hint"]').innerText();
    ck.check("en 助力球设置说明会话前提与右缘位置",
      assistHintEn.includes("open a local terminal or SSH session") && assistHintEn.includes("right edge of the terminal"), assistHintEn);
    await page2.click('[data-testid="settings-cat-terminal"]');
    await page2.waitForTimeout(500);
    ck.check("en 启动：终端行为卡开关变 Copy on select（表内值已译）",
      (await page2.evaluate(() => document.querySelector(".settings-pane")?.textContent ?? "")).includes("Copy on select"));
    await page2.click('[data-testid="settings-close"]');
    await page2.waitForTimeout(400);

    // ── B2. en 下面板内文（铺开轮）：文件面板 / 命令块面板（无会话空态即可断言）──
    await page2.click('[data-testid="rb-files"]');
    await page2.waitForTimeout(400);
    ck.check("en 面板内文：文件面板节头变 Remote files",
      (await page2.evaluate(() => document.querySelector(".task-panel h4")?.textContent)) === "Remote files",
      await page2.evaluate(() => document.querySelector(".task-panel h4")?.textContent));
    ck.check("en 面板内文：文件面板空态变 Connect to a session…",
      (await page2.evaluate(() => document.querySelector(".task-panel")?.innerText ?? "")).includes("Connect to a session to browse"),
      "");
    await page2.click('[data-testid="tp-close"]');
    await page2.waitForTimeout(300);
    await page2.click('[data-testid="rb-blocks"]');
    await page2.waitForTimeout(400);
    ck.check("en 面板内文：命令块面板空态变 No session.",
      (await page2.evaluate(() => document.querySelector('[data-testid="blocks-empty-nosession"]')?.textContent ?? "")).includes("No session"),
      await page2.evaluate(() => document.querySelector('[data-testid="blocks-empty-nosession"]')?.textContent));
    await page2.click('[data-testid="tp-close"]');
    await page2.waitForTimeout(300);

    // ── B3. en 下 tmux 空态：标题与自动恢复说明必须同语言 ──
    await page2.evaluate(() => [...document.querySelectorAll('.tab')]
      .find((el) => el.textContent?.includes('prod-1'))?.click());
    await page2.waitForTimeout(450);
    await page2.evaluate(() => window.__demoInvoke('demo_tmux_fixture', { sid: 's-demo-0001', sessions: ['work'] }));
    await page2.waitForSelector('[data-testid="tmux-quick"]', { timeout: 8000 });
    await page2.evaluate(() => document.querySelector('[data-testid="tmux-quick"] button')?.click());
    await page2.waitForSelector('[data-testid="tmux-wall-open"]', { timeout: 8000 });
    await page2.click('[data-testid="tmux-wall-open"]');
    await page2.waitForSelector('.tw-cell', { timeout: 8000 });
    await page2.evaluate(() => window.__demoInvoke('demo_tmux_fixture', { sid: 's-demo-0001', sessions: [] }));
    await page2.waitForSelector('[data-testid="tmux-wall-empty"]', { timeout: 9000 });
    const tmuxEmptyEn = await page2.evaluate(() => ({
      title: document.querySelector('.tw-empty-title')?.textContent ?? '',
      sub: document.querySelector('.tw-empty-sub')?.textContent ?? '',
    }));
    ck.check('en tmux 空态标题英文化', tmuxEmptyEn.title === 'No tmux sessions on the remote', JSON.stringify(tmuxEmptyEn));
    ck.check('en tmux 空态说明不残留中文',
      tmuxEmptyEn.sub === 'Create or attach to a tmux session in the current terminal; snapshots will appear here automatically, with no manual refresh needed.',
      JSON.stringify(tmuxEmptyEn));
    await page2.click('[data-testid="tmux-wall-close"]');
    await page2.waitForTimeout(300);
    // 新建名称的兼容预览也必须完整英文化（实际名称保持用户 ASCII 输入）。
    await page2.click('[data-testid="tmux-quick"] .tmux-quick-btn');
    await page2.click('[data-testid="tmux-create-open"]');
    await page2.fill('[data-testid="tmux-create-input"]', 'NMG-Qwen3.5-2B');
    const normalizedEn = await page2.evaluate(() =>
      document.querySelector('[data-testid="tmux-create-normalized"]')?.textContent ?? '');
    ck.check('en tmux 名称兼容预览不残留中文',
      normalizedEn === 'Actual session name: NMG-Qwen3_5-2B (. and : become _ for tmux compatibility)',
      normalizedEn);
    await page2.keyboard.press('Escape');
    await page2.click('[data-testid="tmux-quick"] .tmux-quick-btn');
    await page2.waitForTimeout(200);

    // ── C. 面板内切回 zh：即时生效（无 reload——location 未变）──
    await page2.click(".hb-settings");
    await page2.waitForTimeout(600);
    await page2.click('[data-testid="settings-cat-appearance"]');
    await page2.waitForTimeout(500);
    await page2.evaluate(() => {
      const sel = document.querySelector('[data-testid="locale-select"]');
      const proto = window.HTMLSelectElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value").set.call(sel, "zh");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page2.waitForTimeout(500);
    ck.check("面板内切回 zh：设置标题即时复原",
      (await page2.evaluate(() => document.querySelector(".settings-title")?.textContent)) === "设置");
    ck.check("切回 zh：localStorage 已更新（demo 域持久化落点）",
      (await page2.evaluate(() => localStorage.getItem("ui.v2.locale"))) === "zh");
    await page2.close();

    // ── D. OS 语言默认解算真值表（OS 默认轮）：纯函数独立成 locale-resolver.mjs，
    //      node spec 直连导入；检测只挂真实域 KV 无值的首次启动（App.tsx localeP），
    //      demo 域固定 zh 缺省不跟 OS（确定性基座：harness 固定 locale zh-CN，
    //      固定 zh 是 demo/真实两域行为隔离的既有约定）。──
    const { resolveInitialLocale: rt } = await import("../../src/locale-resolver.mjs");
    ck.check("解算：显式 en 最优先（OS=zh 也不翻）", rt("en", ["zh-CN"]) === "en");
    ck.check("解算：显式 zh 最优先（OS=en 也不翻）", rt("zh", ["en-US"]) === "zh");
    ck.check("解算：坏存储值当未设，跟随 OS → en", rt("fr", ["en-US"]) === "en");
    ck.check("解算：zh* → zh", rt(null, ["zh-CN", "en-US"]) === "zh");
    ck.check("解算：en* → en", rt(null, ["en-US"]) === "en");
    ck.check("解算：偏好序生效（en 在前 → en）", rt(null, ["en-US", "zh-CN"]) === "en");
    ck.check("解算：OS 语言均不支持（fr/de）→ en（次优通用语）", rt(null, ["fr-FR", "de-DE"]) === "en");
    ck.check("解算：完全探测不到 → zh（历史缺省兜底）", rt(null, []) === "zh");
    ck.check("解算：osLangs 未定义（异常环境）→ zh", rt(null, undefined) === "zh");
  },
};
