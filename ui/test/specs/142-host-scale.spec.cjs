module.exports = {
  title: "30 台主机与 50 个会话下的检索、收纳和键盘定位",
  async run({ page, ck }) {
    page.setDefaultTimeout(7000);
    const id = name => page.getByTestId(name);
    await page.setViewportSize({ width:960, height:600 });
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tabs-by-host").click();
    const last = await page.evaluate(async () => {
      const call = window.__demoInvoke;
      document.documentElement.style.setProperty("--ui-font-scale", "1.25");
      const hosts = await call("list_hosts");
      const ids = [];
      for (let i = hosts.length; i < 30; i++) {
        ids.push(await call("upsert_host", {host: {
          id:null, name:"zz-region-" + i, address:"10.0.0.11", port:22, username:"operator" + i,
        }}));
      }
      let target;
      for (let i = 0; i < 48; i++) target = await call("create_session", {hostId:ids[i] ?? ids.at(-1)});
      return target;
    });
    await page.locator(".host-name").filter({hasText:"zz-region-29"}).waitFor();
    await page.locator(".tab-all").click();
    const filter = id("session-filter");
    const rows = page.locator(".session-results .tm-row");
    ck.eq("全局列出全部会话", await rows.count(), 50);
    await filter.press("ArrowUp");
    ck.check("上方向键定位最后一行且整行在可见区域", await page.evaluate(() => {
      const row = document.activeElement.closest(".tm-row");
      const box = document.querySelector(".session-results").getBoundingClientRect();
      return row && row === [...document.querySelectorAll(".tm-row")].at(-1) &&
        row.getBoundingClientRect().bottom <= box.bottom + 1;
    }));
    await page.keyboard.press("ArrowDown");
    ck.check("末行向下返回筛选框", await filter.evaluate(n => n === document.activeElement));
    await filter.fill("operator29 zz-region-29");
    ck.eq("缩小检索范围后从首行开始", await page.locator(".session-results").evaluate(n => n.scrollTop), 0);
    const count = await rows.count();
    ck.check("多词筛选只留下目标主机", count > 1 && await rows.evaluateAll(nodes =>
      nodes.every(n => n.innerText.includes("operator29@"))));
    const label = await rows.locator(".tab-label").last().innerText();
    const sid = await rows.last().getAttribute("data-sid");
    await filter.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.locator('.tab-active[data-sid="'+sid+'"]').waitFor();
    ck.eq("选中末行会话", sid, last);
    ck.eq("仅显示该主机标签", await page.locator(".tab").count(), count);
    ck.check("跨主机定位后左侧选中主机在滚动区内", await page.locator(".host-card[aria-current=true]").evaluate(n => {
      const r = n.getBoundingClientRect(), box = n.closest(".hb-scroll").getBoundingClientRect();
      return r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
    }));
    const tab = page.locator(".tab-active");
    await tab.click({button:"right"});
    await page.locator(".ctx-menu [role=menuitem]").filter({hasText:"收纳标签"}).click();
    await page.locator('.tab-active[data-collapsed=true]').waitFor();
    await page.locator(".tab-all").click();
    await filter.fill("ops@10.0.0.11");
    await filter.press("Enter");
    await page.locator('.tab-active[data-sid="s-demo-0001"]').waitFor();
    await page.locator(".tab-all").click();
    await filter.fill("operator29");
    await rows.filter({hasText:label}).locator(".tm-main").click();
    await page.locator('.tab-active[data-sid="'+sid+'"][data-collapsed=true]').waitFor();
    ck.eq("找回收纳标签不增加连接", await page.evaluate(async () =>
      (await window.__demoInvoke("list_sessions")).length), 50);
  }
};
