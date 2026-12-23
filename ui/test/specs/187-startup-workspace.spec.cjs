module.exports = {
  title: "启动偏好兼容旧值，按主机视图仅有本机终端时可直接恢复上次现场",
  async run({ page, ck }) {
    page.setDefaultTimeout(8000);
    const id = key => page.getByTestId(key);
    const key = "ui.v2.terminal.auto_local";
    for (const [raw, mode] of [["0", "welcome"], ["1", "local"], ["restore", "restore"]]) {
      await page.evaluate(([key, raw]) => localStorage.setItem(key, raw), [key, raw]);
      await page.reload({ waitUntil: "networkidle" });
      await page.locator(".hb-settings").click();
      await id("settings-cat-terminal").click();
      ck.eq("重载启动方式 " + raw, await id("startup-mode").inputValue(), mode);
      await id("settings-close").click();
    }

    await page.evaluate(() => {
      localStorage.setItem("ui.hostTabs", "1");
      localStorage.setItem("ui.v2.restore", JSON.stringify([{
        host_id: "h-prod1", saved_at: new Date().toISOString(), tab_name: "运维现场",
        checkpoint: { cols:80, rows:24, buffers:[{ lines:[] }, { lines:[] }], active_buffer:0,
          cursor:{x:0,y:0,visible:true,style:"block"}, modes:{autowrap:true}, title:null },
      }]));
    });
    await page.reload({ waitUntil: "networkidle" });
    const entry = id("host-restore-workspace");
    ck.eq("有远端连接时不重复提示", await entry.count(), 0);
    await page.evaluate(async () => {
      const api = window.__demoInvoke;
      for (const s of await api("list_sessions")) await api("close_session", {sid:s.id});
    });
    const card = page.locator('.host-card:has(.host-name:text-is("本机"))');
    await card.hover();
    await card.locator('button[title^="连接"]').first().click();
    await entry.waitFor();
    ck.check("仅本机时入口带条数", (await entry.innerText()).includes("1"));
    await entry.click();
    await page.locator(".tab-active").filter({hasText:"运维现场"}).waitFor();
    ck.eq("聚焦恢复的主机", await id("host-context").innerText(), "prod-1");
    ck.eq("已消费入口消失", await entry.count(), 0);
    const hosts = await page.evaluate(async () => (await window.__demoInvoke("list_sessions")).map(s => s.host_id).sort());
    ck.eq("保留本机，远端只建一次", hosts.join(","), "h-prod1,local");
  },
};
