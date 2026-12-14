module.exports = {
  title: "会话选择器的过滤、焦点与切换目标",
  async run({ page, ck }) {
    const tab = text => page.locator(".tab").filter({ hasText: text }).first();
    const toggle = page.locator(".tab-all");
    const search = page.getByTestId("session-filter");
    const rows = page.locator(".session-results .tm-row");
    await tab("prod-1").click();
    const active = await tab("prod-1").getAttribute("data-sid");
    const current = () => page.locator(".tab-active").getAttribute("data-sid");
    await toggle.click();
    ck.check("打开后可直接输入", await search.evaluate(e => e === document.activeElement));
    await search.fill("ops");
    await search.press("Enter");
    ck.check("多匹配不盲切", await rows.count() === 2 && await current() === active);
    await search.fill("10.0.0.13 STAG");
    ck.eq("地址与标签名混合搜索", await rows.count(), 1);
    ck.eq("过滤时隐藏全局批量操作", await page.locator(".tm-batch").count(), 0);
    await search.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    ck.check("组词回车不切换", await search.isVisible() && await current() === active);
    await search.press("ArrowDown");
    ck.check("浏览候选时不改变输入目标", await rows.locator(".tm-main").evaluate(el => el === document.activeElement)
      && await current() === active);
    await page.keyboard.press("Escape");
    ck.check("第一次 Esc 清筛选并恢复搜索焦点", await rows.count() === 2 &&
      await search.evaluate(el => el === document.activeElement && !el.value));
    await search.fill("missing-host");
    ck.eq("无匹配结果留在当前窗口", await page.locator(".session-no-match").innerText(), "没有匹配的会话");
    await search.press("Escape");
    await search.press("Escape");
    ck.check("第二次 Esc 返回入口", !await search.count() && await toggle.evaluate(el => el === document.activeElement));
    await page.setViewportSize({ width: 960, height: 600 });
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    await page.getByTestId("rail-hosts").click();
    await toggle.click();
    const bounds = await page.locator(".session-picker").boundingBox();
    ck.check("侧栏收起时选择器仍在视口内", bounds.x >= 0 && bounds.x + bounds.width <= 960, JSON.stringify(bounds));
    await search.fill("10.0.0.13");
    await search.press("Enter");
    await page.locator(".tab-active").filter({ hasText: "staging-1" }).waitFor({ timeout: 3000 });
    ck.check("唯一匹配项回车切到对应会话并关闭", !await search.count() && await current() !== active);
  },
};
