module.exports = {
  title: "同名主机、同名标签、连接身份快照和跨主机广播",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    const id = name => page.getByTestId(name);
    const active = () => page.locator(".tab-active").getAttribute("data-sid");
    await page.setViewportSize({ width: 960, height: 600 });
    await page.locator('[data-sid="s-demo-0001"].tab').click();
    await id("tabs-by-host").click();
    const other = await page.evaluate(async () => {
      document.documentElement.style.setProperty("--ui-font-scale", "1.25");
      const hostId = await window.__demoInvoke("upsert_host", { host: {
        id: null, name: "prod-1", address: "10.0.0.11", username: "audit", port: 22
      } });
      return window.__demoInvoke("create_session", { hostId });
    });
    const cards = page.locator(".host-card[data-disambiguate]");
    await cards.filter({hasText:"audit"}).waitFor();
    ck.check("小窗口不悬停就能区分账号", await cards.locator(".host-addr").evaluateAll(nodes =>
      nodes.length === 2 && nodes.every(n => n.offsetWidth && n.clientWidth >= n.scrollWidth)));
    await cards.filter({hasText:"audit"}).locator(".host-card-main").click();
    ck.eq("点同名主机选中正确会话", await active(), other);
    await id("rail-hosts").click();
    ck.eq("收起侧栏仍能辨认账号", await id("host-context").locator("bdi").last().innerText(), "audit");
    await id("host-new-session").click();
    await page.locator(".tab").nth(1).waitFor();
    await id("sb-broadcast").click();
    ck.check("连接通知不遮挡完成按钮", await id("broadcast-close").evaluate(button => {
      const r = button.getBoundingClientRect();
      return !!document.querySelector(".toast.ok") && button.contains(document.elementFromPoint(r.right - 8, r.bottom - 8));
    }));
    await id("broadcast-close").click();
    for (const tab of await page.locator(".tab").all()) {
      await tab.dblclick();
      const rename = page.locator("input.tab-rename");
      await rename.fill("日志");
      await rename.press("Enter");
    }
    ck.eq("同名标签显示独立编号", (await page.locator(".tab .tab-label").allTextContents()).join("|"), "日志 · 1|日志 · 2");
    await id("sb-broadcast").click();
    const row = page.locator('[data-testid="broadcast-row"][data-sid="' + other + '"]');
    ck.check("勾选前能同时看到账号、主机和标签序号", (await row.innerText()).includes("audit@10.0.0.11:22") &&
      (await row.innerText()).includes("prod-1 · 日志 · 1"));
    await row.locator("input").check();
    await id("broadcast-close").click();
    await page.locator(".tab-all").click();
    await id("session-filter").fill("ops@10.0.0.11");
    await id("session-filter").press("Enter");
    ck.eq("按账号切回原会话", await active(), "s-demo-0001");
    await id("sb-broadcast").click();
    ck.eq("切换后勾选的仍是同一条连接", await page.locator(".bp-row:has(:checked)").getAttribute("data-sid"), other);
    await id("broadcast-clear").click();
    await id("broadcast-close").click();
    await page.evaluate(() => window.__demoInvoke("upsert_host", { host: {
      id: "h-prod1", name: "prod-1", address: "192.0.2.14", username: "new-user", port: 2022
    } }));
    await id("host-context").filter({ hasText: "ops@10.0.0.11:22" }).waitFor();
    await page.locator(".tab-all").click();
    await id("session-filter").fill("new-user");
    ck.eq("编辑主机不改变旧连接的可搜索身份", await page.locator(".tm-row").count(), 0);
    await id("session-filter").fill("ops@10.0.0.11");
    ck.eq("旧连接按真实端点检索", await page.locator(".tm-row").getAttribute("data-sid"), "s-demo-0001");
  }
};
