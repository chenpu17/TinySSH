const { pathToFileURL } = require("node:url");

module.exports = {
  title: "当前终端的选中标记独立于悬停、分屏和窗口焦点",
  async run({ page, ck }) {
    const { loadThemeCss, readBundledStyles, contrast } = await import("../theme-vars.mjs");
    const { css } = readBundledStyles(pathToFileURL(require.resolve("../../src/styles.css")));
    const themes = loadThemeCss(css).states.map(({ theme, chrome }) => ({ theme, chrome }));
    await page.setViewportSize({ width: 960, height: 600 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    const tabs = page.locator(".tabbar .tab");
    for (let i = 1; i < 4; i++) {
      await page.getByTestId("host-new-session").click();
      await tabs.nth(i).waitFor({timeout:5000});
    }
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    const checkActive = async (tab, label) => {
      await tab.locator("xpath=self::*[@aria-selected='true']").waitFor({timeout:4000});
      ck.check(label, await tabs.evaluateAll(els => els.every(el => {
        const mark = getComputedStyle(el, "::after");
        return el.getAttribute("aria-selected") === "true"
          ? mark.content !== "none" && parseFloat(mark.height) >= 2 && mark.pointerEvents === "none"
          : mark.content === "none";
      })));
    };
    await tabs.nth(1).click();
    await tabs.nth(2).hover();
    await checkActive(tabs.nth(1), "悬停邻签仍只标出当前终端");
    const results = await page.evaluate(themes => {
      const root = document.documentElement;
      const ctx = document.createElement("canvas").getContext("2d");
      const rgb = color => {
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0,0,1,1).data, v => v/255);
      };
      const tab = document.querySelector(".tabbar .tab-active");
      root.setAttribute("data-window-inactive", "");
      return themes.map(theme => {
        Object.assign(root.dataset, theme);
        const style = getComputedStyle(tab);
        return { ...theme, line:rgb(getComputedStyle(tab, "::after").backgroundColor),
          bg:rgb(style.backgroundColor), text:rgb(style.color) };
      });
    }, themes);
    const min = key => Math.min(...results.map(r => contrast(r[key], r.bg)));
    ck.check("窗口失焦后选中线对比度 ≥ 3:1，标题 ≥ 4.5:1", min("line") >= 3 && min("text") >= 4.5,
      [results.length, min("line"), min("text")].join(" / "));
    await page.evaluate(() => document.documentElement.removeAttribute("data-window-inactive"));
    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await page.getByTestId("split-dir-lr").click();
    await page.locator(".split-menu .sm-item").filter({hasText:"staging-1"}).click();
    await checkActive(page.locator(".tab-pane"), "分屏组可正常选中");
    const other = page.locator(".tabbar .tab:not(.tab-pane)").first();
    await other.click();
    await checkActive(other, "离开分屏后选中线只出现在新标签");
    ck.check("原分屏保留窗格数", await page.locator(".tab-pane .tab-count").isVisible());
  },
};
