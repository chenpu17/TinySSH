module.exports = {
  title: "持久会话管理、名称检索和主机栏接回",
  async run({ page, ck }) {
    const id = name => page.getByTestId(name);
    await page.setViewportSize({ width: 960, height: 600 });
    await page.locator(".tab").filter({hasText:"prod-1"}).first().click();
    await id("tabs-by-host").click();
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    const names = ["training-prod-cn-2026", "nginx-log", "k8s-monitor", "gateway-deploy"];
    for (const name of names) {
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      await page.locator(".tab-active").filter({hasText:name}).waitFor({timeout:4000});
    }
    const hostRow = id("host-persistent-session");
    const toggle = id("host-persistent-toggle");
    ck.eq("侧栏列出该主机的四个会话", await hostRow.count(), 4);
    ck.check("满标签时仍可识别主机", await id("host-context").locator("bdi").evaluate(e => e.clientWidth >= e.scrollWidth));
    await toggle.click();
    ck.eq("收起分组保留主机导航", await hostRow.count(), 0);
    await toggle.click();
    ck.check("长名称保留完整提示和显示宽度", await hostRow.filter({hasText:names[0]}).evaluate(e =>
      e.title.includes(e.querySelector("bdi").textContent) && e.querySelector("bdi").clientWidth > 100));
    await id("persistent-enable-btn").click();
    const filter = id("persistent-filter");
    await filter.waitFor({ timeout: 4000 });
    const directory = id("persistent-directory"), rows = directory.locator(".pi-row");
    ck.eq("远端目录将当前会话置顶", await rows.first().locator("bdi").innerText(), names[3]);
    ck.check("放大字号后主操作没有被通知遮挡", await page.locator(".pi-actions .sc-send-btn").evaluate(e => {
      const r = e.getBoundingClientRect();
      return r.bottom <= innerHeight && e.contains(document.elementFromPoint(r.right - 12, r.top + r.height / 2));
    }));
    await filter.fill("Not-Found");
    ck.check("无匹配时不显示误操作入口", !await rows.count() && (await directory.innerText()).includes("未找到"));
    await filter.fill("NGINX");
    ck.eq("名称检索忽略大小写", await rows.locator("bdi").innerText(), "nginx-log");
    const key = (await rows.locator("small.mono").innerText()).split(" · ").pop();
    await filter.fill(key);
    ck.eq("短 ID 可定位同一会话", await rows.locator("bdi").innerText(), "nginx-log");
    await id("persistent-detach").click();
    await page.getByRole("button", {name:"断开连接",exact:true}).click();
    const detached = hostRow.filter({hasText:"nginx-log"});
    await detached.getByText("已断开").waitFor({timeout:4000});
    ck.eq("分离其他会话保持当前标签", await page.locator(".tab-active .tab-label").innerText(), names[3]);
    await detached.evaluate(b => { b.click(); b.click(); });
    await page.locator(".tab-active").filter({hasText:"nginx-log"}).waitFor({timeout:4000});
    const live = await page.evaluate(() => window.__demoInvoke("list_sessions", {}));
    ck.eq("重复接回只产生一个本地标签", live.filter(s => s.persistent?.[0].startsWith(key)).length, 1);
    ck.eq("接回后侧栏同步当前选中", await detached.getAttribute("aria-current"), "true");
  },
};
