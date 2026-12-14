// 宽窗合并工具栏后，验证真实命中区域与面板开合引起的临时布局变化。
module.exports = {
  title: "桌面工作区、炭灰深浅外观与分屏自适应",
  async run({ page, ck }) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.locator(".tab").filter({ hasText: "prod-1" }).first().click();
    const id = name => page.getByTestId(name);
    await id("console-mode-toggle").waitFor();
    const headerFits = () => page.evaluate(() => {
      const title = document.querySelector(".titlebar").getBoundingClientRect();
      return [".session-toolbar", ".tabbar", ".rb-rail", ".actrail"].every(sel => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return r.width > 0 && r.y >= title.y && r.bottom <= title.bottom && r.right <= title.right;
      });
    });
    ck.check("工具栏和两侧操作都在标题行内", await headerFits());
    await page.locator(".tab-all").click();
    ck.eq("标签菜单沿用当前主机图标", await page.locator(".tm-right .tm-active .host-symbol").getAttribute("data-tone"),
      await page.locator(".tab-active .host-symbol").getAttribute("data-tone"));
    await page.keyboard.press("Escape");
    await page.locator(".term-session.active .xterm-screen").waitFor();
    const canvasFits = () => page.evaluate(() => {
      const bounds = sel => document.querySelector(sel).getBoundingClientRect();
      const frame = document.querySelector("#term");
      const surface = bounds(".content");
      const screen = bounds(".term-session.active .xterm-screen");
      const footer = bounds(".statusbar");
      return getComputedStyle(frame).boxShadow === "none" && surface.right === innerWidth &&
        surface.bottom === footer.top && Math.abs(screen.left - bounds(".sb-left").left) < 1 &&
        screen.width > 0 && screen.height > 0 && screen.top > surface.top &&
        screen.bottom <= footer.top && screen.right <= surface.right;
    });
    ck.check("单终端无总框、正文与状态栏左对齐、画布完整", await canvasFits());
    ck.eq("新工作区默认使用炭灰", await page.locator("html").getAttribute("data-theme"), "carbon");
    const host = page.locator('.host-card[aria-current="true"]');
    const row = await host.boundingBox();
    await host.hover();
    const hovered = await host.boundingBox();
    const address = await host.locator(".host-addr").boundingBox();
    ck.check("悬停显示地址时主机行原位展开", row.y === hovered.y && row.height === hovered.height &&
      address && address.width > 0 && address.y + address.height <= row.y + row.height);
    await id("rail-hosts").click();
    ck.check("收起主机栏后设置与快捷操作仍可用", await id("rail-settings").isVisible() &&
      await id("quick-connect-open").isVisible() && await id("palette-open").isVisible());
    await id("rail-settings").click();
    await id("chrome-palette-carbon").click();
    await page.locator(".ts-appearance button").filter({ hasText: "深色" }).first().click();
    await id("settings-close").click();
    await id("rail-hosts").click();
    const theme = () => page.evaluate(() => {
      const root = document.documentElement;
      return [root.dataset.theme, root.dataset.chrome, getComputedStyle(root).getPropertyValue("--bg").trim()].join("/");
    });
    ck.eq("炭灰夜间配色", await theme(), "carbon/dark/#161719");
    await id("cycle-appearance").click();
    ck.eq("主机栏切换深浅，保留色板", await theme(), "carbon/light/#ffffff");
    await id("console-mode-toggle").click();
    await id("stream-context").waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    ck.check("减少动态效果时流式选中标记直接落位", await page.locator(".st-modes").evaluate(el => {
      const marker = getComputedStyle(el, "::before");
      const active = el.querySelector('[aria-pressed="true"]').getBoundingClientRect();
      const left = el.getBoundingClientRect().left + parseFloat(marker.left) + new DOMMatrix(marker.transform).m41;
      return marker.transitionDuration === "0s" && Math.abs(left - active.left) < 1 &&
        Math.abs(parseFloat(marker.width) - active.width) < 1;
    }));
    await page.emulateMedia({ reducedMotion: "no-preference" });
    ck.eq("流式页头显示当前主机与登录地址",
      (await id("stream-context").locator("bdi").allTextContents()).join(" "), "prod-1 ops@10.0.0.11");
    const metrics = id("stream-metrics");
    const footer = page.locator(".statusbar");
    ck.check("阅读时默认收起资源栏", await footer.isHidden() && await metrics.getAttribute("aria-pressed") === "false");
    await metrics.click();
    ck.check("连接状态按钮展开资源栏", await footer.isVisible() && await metrics.getAttribute("aria-pressed") === "true");
    await metrics.press("Enter");
    ck.check("键盘可再次收起资源栏", await footer.isHidden() && await metrics.getAttribute("aria-pressed") === "false");
    const turn = id("stream-turn-card").first();
    const command = turn.locator(".sc-turn-cmd");
    const before = await command.boundingBox();
    await turn.hover();
    const after = await command.boundingBox();
    ck.check("悬停显示回合操作时命令不重新排版", before.width === after.width && before.height === after.height &&
      await turn.locator(".sc-turn-actions").evaluate(el => getComputedStyle(el).pointerEvents !== "none"));
    await id("stream-composer-input").fill("a\nb\nc\nd\ne");
    await id("stream-history-btn").click();
    const history = await id("stream-history-popover").boundingBox();
    const composer = await id("stream-composer").boundingBox();
    ck.check("历史浮层在多行输入框上方", history.y > 0 && history.y + history.height <= composer.y);
    await page.keyboard.press("Escape");
    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await id("split-dir-lr").click();
    await page.locator(".split-menu .sm-item").filter({ hasText: "staging-1" }).click();
    const divider = id("pane-div");
    const waitDir = async dir => page.locator(".pane-div.div-" + dir).waitFor({ timeout: 4000 });
    const sid = side => page.locator(".term-session.pane-" + side).getAttribute("data-sid");
    await waitDir("lr");
    ck.check("进入分屏恢复常驻资源栏", await footer.isVisible() && await metrics.count() === 0);
    ck.check("分屏仅显示中线与焦点标题标记", await page.evaluate(() => {
      const pane = document.querySelector(".term-session.pane-focused");
      const marker = getComputedStyle(pane.querySelector(".pane-tag"), "::before");
      const line = getComputedStyle(document.querySelector(".pane-div"), "::after");
      return getComputedStyle(pane).borderWidth === "0px" && getComputedStyle(pane, "::after").content === "none" &&
        marker.width === "3px" && marker.backgroundColor === marker.color && line.width === "1px" &&
        line.backgroundColor !== "rgba(0, 0, 0, 0)";
    }));
    const first = await sid("left"), second = await sid("right");
    await id("rb-files").click();
    await waitDir("tb");
    ck.check("文件面板挤窄终端后自动上下排列且会话顺序不变",
      first && second && first === await sid("top") && second === await sid("bottom") &&
      await divider.getAttribute("aria-orientation") === "horizontal");
    await divider.press("ArrowDown");
    ck.eq("上下布局可用键盘调比例", await divider.getAttribute("aria-valuenow"), "52");
    await id("rb-files").click();
    await waitDir("lr");
    ck.check("面板收起后还原左右布局，保留分屏组、比例与旋转操作",
      first === await sid("left") && second === await sid("right") &&
      await divider.getAttribute("aria-valuenow") === "52" && await id("split-rotate").isVisible());
    await page.setViewportSize({ width: 960, height: 600 });
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    ck.check("最小宽窗放大字号后操作栏仍在标题行内", await headerFits());
    await page.locator(".st-more").click();
    const menu = await page.locator(".session-tools-menu").boundingBox();
    ck.check("工具菜单在窗口内", menu.x >= 0 && menu.x + menu.width <= 960 && menu.y + menu.height <= 600);
  },
};
