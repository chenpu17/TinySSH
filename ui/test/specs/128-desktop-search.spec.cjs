module.exports = {
  title: "桌面检索与键盘操作",
  async run({ page, ck }) {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.locator(".tab").filter({ hasText: "prod-1" }).first().click();
    const host = page.locator(".host-card[aria-current=true]");
    for (const scale of [1, 1.25]) {
      await page.evaluate(s => document.documentElement.style.setProperty("--ui-font-scale", s), scale);
      await host.hover();
      const geometry = await host.evaluate(el => {
        const addr = el.querySelector(".host-addr");
        const btn = el.querySelector(".host-card-side");
        return { width: addr.clientWidth, text: addr.scrollWidth,
          gap: addr.getBoundingClientRect().top - btn.getBoundingClientRect().bottom };
      });
      ck.check(`${scale} 倍字号地址行在操作区下方、完整可读`, geometry.width > 0 &&
        geometry.width >= geometry.text && geometry.gap >= 0, JSON.stringify(geometry));
    }
    await page.getByTestId("palette-open").click();
    const input = page.getByTestId("palette-input");
    await page.locator(".term-session.active .xterm-helper-textarea").evaluate(el => el.focus());
    ck.check("命令面板打开时终端无法抢焦点", await input.evaluate(el => document.activeElement === el));
    const address = (await host.locator(".host-addr").textContent()).trim();
    await input.fill(address);
    const selected = page.locator(".palette-item.palette-sel");
    ck.check("粘贴完整地址匹配对应主机并标记命中位置",
      await selected.locator(".palette-hint mark").textContent() === address);
    await input.fill("prod-1 ops");
    ck.check("主机名与用户名组合过滤", (await selected.textContent()).includes(address));
    ck.eq("标题和地址分别高亮命中的关键词", (await selected.locator("mark").allTextContents()).join(" "), "prod-1 ops");
    ck.eq("连接结果与左侧主机使用同一标记", await selected.locator(".host-symbol").getAttribute("data-tone"),
      await host.locator(".host-symbol").getAttribute("data-tone"));
    await input.fill("10.0.0.11 [");
    ck.check("正则特殊字符按原文检索", await page.locator(".palette-item").count() === 0);
    await page.locator(".palette-search button").click();
    ck.check("清空后仍能继续输入", await input.evaluate(el => document.activeElement === el && !el.value));
    await input.press("Tab");
    ck.check("Tab 聚焦项与选中项同步", await selected.evaluate(el => el === document.activeElement));
    await page.keyboard.press("ArrowDown");
    ck.check("方向键从按钮继续导航", await input.evaluate(el => document.activeElement === el) &&
      (await selected.textContent()).includes("staging-1"));
    await selected.hover();
    for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowDown");
    await page.waitForTimeout(200);
    ck.check("键盘滚动时静止指针不会改选", await page.locator(".palette-item").nth(13)
      .evaluate(el => el.dataset.sel === "1"));
    await input.press("Escape");
    ck.check("关闭命令面板后终端可重新聚焦", await page.locator(".term-session.active .xterm-helper-textarea")
      .evaluate(el => { el.focus(); return document.activeElement === el; }));
    await page.getByTestId("rb-files").click();
    const filter = page.locator(".sftp-filter");
    await page.locator(".sftp-row").first().waitFor();
    const total = await page.locator(".sftp-row").count();
    await filter.fill("access.log");
    ck.check("文件筛选只显示匹配项", await page.locator(".sftp-row").count() === 1);
    await page.locator(".sftp-search button").click();
    ck.check("清空文件筛选恢复列表和输入焦点", await page.locator(".sftp-row").count() === total &&
      await filter.evaluate(el => document.activeElement === el && !el.value));
  },
};
