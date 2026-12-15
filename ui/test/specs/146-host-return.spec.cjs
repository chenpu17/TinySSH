module.exports = {
  title: "全部标签与按主机共用最近访问，切回原窗格不增开连接",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({ width: 960, height: 600 });
    const id = name => page.getByTestId(name);
    const card = name => page.locator(".host-card").filter({ hasText: name }).first();
    const prod = card("prod-1");
    const tab = sid => page.locator('.tab[data-sid="' + sid + '"]');
    const active = () => page.locator(".tab-active").getAttribute("data-sid");
    const sessions = () => page.evaluate(() => window.__demoInvoke("list_sessions", {}));
    const first = "s-demo-0001", staging = "s-demo-0002";
    await tab(first).click();
    await prod.hover();
    await prod.locator(".host-connect-btn").click();
    await page.locator(".tab").nth(2).waitFor();
    await page.waitForFunction(old => document.querySelector(".tab-active")?.dataset.sid !== old, first);
    const second = await active();
    ck.check("显式新建独立终端", !!second && second !== staging && second !== first);
    await tab(first).click();
    await tab(staging).click();
    await prod.locator(".host-card-main").click();
    ck.eq("全部标签点击主机回到最近使用的旧终端", await active(), first);
    await tab(first).click();
    await tab(staging).click();
    const search = page.locator(".hb-search input");
    await search.fill("prod-1");
    await search.press("Enter");
    ck.eq("搜索回车和主机卡选择一致", await active(), first);
    await id("host-search-clear").click();
    await tab(first).click();
    await tab(staging).click();
    await id("tabs-by-host").click();
    await prod.press("Enter");
    ck.eq("切换布局后仍记得全局访问顺序", await active(), first);
    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await id("split-dir-lr").click();
    await page.locator(".split-menu .sm-item").filter({ hasText: "staging-1" }).click();
    await page.locator(".pane-right").click();
    await id("tabs-global").click();
    await prod.locator(".host-card-main").click();
    ck.eq("全部标签从另一侧返回正确窗格", await page.locator(".pane-focused").getAttribute("data-sid"), first);
    ck.eq("切换过程中连接总数不变", (await sessions()).length, 3);
    const history = await page.evaluate(() => JSON.parse(localStorage.getItem("ui.hostTabVisits")));
    ck.check("访问记录不保存运行期会话 ID", history?.length && history.every(v =>
      Object.keys(v).sort().join() === "host,tab"));
    await card("noint-1").locator(".host-card-main").click();
    await page.locator(".hk-actions button").filter({ hasText: "信任并连接" }).click();
    await page.locator(".tab-active").filter({ hasText: "noint-1" }).waitFor();
    ck.eq("全局点击无标签主机仍能直接新建一次", (await sessions()).filter(s => s.host_id === "h-noint").length, 1);
  },
};
