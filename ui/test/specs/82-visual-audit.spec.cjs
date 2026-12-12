// 82 整体视觉精修：交互层次与设置当前分类选中态。
// 不做像素截图基线（字体/系统渲染易抖动），只锁定真实计算样式与信息结构。
module.exports = {
  title: "视觉层次与设置分类选中态",
  async run({ page, ck }) {
    const card = page.locator('.host-card:has(.host-name:text-is("prod-1"))');
    const shadow = () => card.evaluate((el) => getComputedStyle(el).boxShadow);
    ck.check("主机卡静止时保持无边框的信息列表", await shadow() === "none", await shadow());
    await card.hover();
    await page.waitForTimeout(180);
    ck.check("主机悬停出现克制的内描边", await shadow() !== "none", await shadow());
    await page.mouse.move(700, 20);
    await page.waitForTimeout(180);
    ck.check("移出主机卡后恢复静止层次", await shadow() === "none", await shadow());

    await page.click('[data-testid="rail-settings"]');
    const activeStyle = () => page.locator(".settings-nav button.on").evaluate((el) => ({
      border: getComputedStyle(el).borderTopColor,
      shadow: getComputedStyle(el).boxShadow,
    }));
    const appearance = await activeStyle();
    ck.check("设置当前分类有 accent 描边与内侧标识",
      appearance.border !== "rgba(0, 0, 0, 0)" && appearance.shadow !== "none", JSON.stringify(appearance));
    await page.click('[data-testid="settings-cat-terminal"]');
    await page.waitForTimeout(180);
    ck.check("切换分类后视觉选中态跟随",
      await page.locator(".settings-nav button.on").getAttribute("data-testid") === "settings-cat-terminal" &&
      (await activeStyle()).shadow !== "none");
  },
};
