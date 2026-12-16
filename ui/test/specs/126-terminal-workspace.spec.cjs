// 检查真实命中区与窗格身份，避免仅凭菜单文案判断换向成功。
module.exports = {
  title: "分屏工具、窄窗恢复、菜单目标与关闭确认",
  async run({ page, ck }) {
    await page.setViewportSize({ width: 1320, height: 790 });
    const tab = page.locator(".tab").filter({ hasText: "prod-1" }).first();
    await tab.click();
    const active = await tab.getAttribute("data-sid");
    await page.getByTestId("console-mode-toggle").click();
    await page.getByTestId("stream-composer-input").waitFor();
    await page.waitForTimeout(250);
    ck.check("空闲流式视图不轮询历史", await page.evaluate(async () => {
      const read = Storage.prototype.getItem;
      let polls = 0;
      Storage.prototype.getItem = function(key) {
        if (key.startsWith("ui.v2.blocksExtra:")) polls++;
        return read.call(this, key);
      };
      try {
        await new Promise(resolve => setTimeout(resolve, 1750));
        return polls === 0;
      } finally { Storage.prototype.getItem = read; }
    }));
    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await page.getByTestId("split-dir-lr").click();
    await page.locator(".split-menu .sm-item").filter({ hasText: "staging-1" }).click();
    const split = async () => page.evaluate(() =>
      [...document.querySelectorAll(".pane-left, .pane-right, .pane-top, .pane-bottom")]
        .map(el => el.dataset.sid).sort().join("|"));
    await page.locator(".pane-div.div-lr").waitFor();
    await page.locator(".pane-left").first().click();
    ck.check("分屏暂停流式回合读取", await page.evaluate(async () => {
      const read = Storage.prototype.getItem;
      let polls = 0;
      Storage.prototype.getItem = function(key) {
        if (key.startsWith("ui.v2.blocksExtra:")) polls++;
        return read.call(this, key);
      };
      try {
        await new Promise(resolve => setTimeout(resolve, 1750));
        return !document.querySelector(".sc-root") && polls === 0;
      } finally { Storage.prototype.getItem = read; }
    }));
    const original = await split();
    const rotate = page.getByTestId("split-rotate");
    await rotate.click();
    await page.locator(".pane-div.div-tb").waitFor();
    ck.check("切为上下布局后仍为原会话和焦点", original === await split() &&
      await page.locator(".pane-focused").getAttribute("data-sid") === active, original);
    await rotate.click();
    await page.locator(".pane-div.div-lr").waitFor();
    await page.locator(".pane-focused .pane-max-btn").click();
    await page.locator(".pane-max").waitFor();
    ck.check("放大时不显示换向按钮", !await rotate.isVisible());
    await page.locator(".pane-max .pane-max-btn").click();
    await rotate.waitFor();
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    await page.setViewportSize({ width: 960, height: 600 });
    // 去掉桌面外框后默认侧栏下仍能排两格，拉宽侧栏才跨过 720px 阈值。
    ck.check("最小宽窗默认侧栏仍可左右分屏",
      await page.locator(".pane-div.div-lr").isVisible() && (await page.locator("#term").boundingBox()).width >= 720);
    const grip = await page.locator(".hb-grip").boundingBox();
    await page.mouse.move(grip.x + grip.width / 2, grip.y + 40);
    await page.mouse.down();
    await page.mouse.move(grip.x + 45, grip.y + 40, { steps: 5 });
    await page.mouse.up();
    await page.getByTestId("split-hint-rotate").waitFor();
    const moved = await page.locator(".hb-grip").boundingBox();
    ck.check("主机栏把手跟随鼠标实际位移", Math.abs(moved.x + moved.width / 2 - grip.x - 45) < 1);
    const hint = await page.locator(".split-hint").evaluate(el => ({
      fits: el.scrollWidth <= el.clientWidth + 1,
      bottom: el.getBoundingClientRect().bottom,
      terminal: document.querySelector("#term").getBoundingClientRect().top,
    }));
    ck.check("125% 下窄窗提示完整且不盖住终端首行", hint.fits && hint.bottom <= hint.terminal, JSON.stringify(hint));
    await page.getByTestId("split-hint-rotate").click();
    await page.locator(".pane-div.div-tb").waitFor();
    ck.check("窄窗换向恢复同一对窗格", !await page.locator(".split-hint").count() && await split() === original);
    const r = await page.locator(".pane-focused").boundingBox();
    await page.mouse.click(r.x + r.width - 26, r.y + r.height - 25, { button: "right" });
    await page.getByTestId("terminal-menu-target").waitFor();
    ck.eq("菜单标明操作目标", await page.getByTestId("terminal-menu-target").innerText(), "prod-1");
    const inside = await page.locator(".ctx-menu").evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.right <= innerWidth && r.left >= 0 && r.top >= 0 && r.bottom <= innerHeight;
    });
    ck.check("边缘菜单未越界", inside);
    await page.keyboard.press("Escape");
    await page.locator(".pane-focused .pane-exit-btn").click();
    await tab.locator(".tab-x").click();
    const dialog = page.locator('.confirm-dialog[aria-labelledby="dlg-close-title"]');
    await dialog.waitFor();
    ck.check("关闭确认的取消按钮默认聚焦", await dialog.locator("[data-autofocus]").evaluate(el => el === document.activeElement));
    await page.keyboard.press("Escape");
    ck.check("取消后会话保留", await tab.isVisible());
  },
};
