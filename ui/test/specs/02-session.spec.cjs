// 02 会话与终端：连接、标签、会话工具栏、终端渲染、控制权徽标、状态条。

module.exports = {
  title: "会话建立与终端",
  async run({ page, ck }) {
    const card = await page.$('.host-card:has(.host-name:text-is("本机"))');
    ck.check("主机卡存在（本机）", !!card);
    await card.hover();
    await page.waitForTimeout(200);
    await (await card.$('button[title^="连接"]')).click();
    await page.waitForTimeout(1500);

    // 会话工具栏
    ck.check("出现会话工具栏 .session-toolbar", await page.evaluate(() => !!document.querySelector(".session-toolbar")));
    const tools = await page.$$eval(".session-toolbar button", (bs) =>
      bs.map((b) => (b.getAttribute("aria-label") || b.getAttribute("title") || b.textContent || "").trim()),
    );
    // 文件钮下线（2026-11-03 净化轮）：右缘 rb-rail 与 ⌘K 是常驻入口
    ck.check("工具栏已下线文件钮（净化轮）", tools.every((t) => !t.includes("文件")));
    const rail = await page.evaluate(() => ({
      files: !!document.querySelector('[data-testid="rb-files"]'),
    }));
    ck.check("右缘 rail 含文件入口", rail.files, JSON.stringify(rail));
    await page.locator(".session-toolbar .st-more").click();
    ck.check("工具菜单含搜索",await page.getByTestId("tools-search").isVisible());
    await page.keyboard.press("Escape");
    ck.check("工具栏含分屏", tools.some((t) => t.includes("分屏")));
    ck.check("工具栏含工具菜单", tools.some((t) => t === "工具"));

    // 标签栏：新会话出现标签
    const tabs = await page.$$eval(".tabbar-row button", (bs) =>
      bs.map((b) => (b.getAttribute("title") || b.textContent || "").trim()),
    );
    ck.check("标签栏有「关闭会话」标签（新会话已建）", tabs.some((t) => t.includes("关闭会话")));
    ck.check("标签栏有「所有标签」菜单", tabs.some((t) => t.includes("所有标签")));

    // 终端：必须**可见**（非 0×0 幽灵）。vis-r45 实测多会话时 DOM 里第一个 .xterm
    // 属于非活动 .term-session，尺寸 0×0——只断言存在会被它满足，故按尺寸筛。
    const term = await page.evaluate(() => {
      const els = [...document.querySelectorAll(".xterm")];
      const boxes = els.map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; });
      const vis = boxes.filter(([w, h]) => w > 0 && h > 0);
      return { total: els.length, vis, biggest: vis.sort((a, b) => b[0] * b[1] - a[0] * a[1])[0] || null };
    });
    ck.check("终端已渲染且可见（非 0×0 幽灵）",
      term.total >= 1 && term.vis.length >= 1 && term.biggest[0] > 400 && term.biggest[1] > 200,
      `.xterm 共 ${term.total} 个，非零尺寸 ${term.vis.length} 个，最大 ${JSON.stringify(term.biggest)}`);

    // 状态条
    const sb = await page.evaluate(() => document.querySelector(".statusbar").innerText.replace(/\s+/g, " ").trim());
    // UX 五轮：默认编码 UTF-8 不再上状态条（GBK 例外保留——乱码排查信号）
    ck.check("状态条显示本地会话且默认编码不上屏", sb.includes("本地") && !sb.includes("UTF-8"), `实得「${sb}」`);
    ck.check("状态条有转发/传输计数入口", sb.includes("转发") && sb.includes("传输"), `实得「${sb}」`);

    // 工具菜单项
    await page.click('.session-toolbar button:has-text("工具")');
    await page.waitForTimeout(350);
    const menu = await page.evaluate(() =>
      [...document.querySelectorAll('.session-tools-menu [role="menuitem"]')].map((b) => b.textContent.trim()),
    );
    for (const action of ["连接详情…", "端口转发", "命令块", "关闭会话…"]) {
      ck.eq(`工具菜单恰有一个「${action}」`, menu.filter(text => text === action).length, 1);
    }
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
  },
};
