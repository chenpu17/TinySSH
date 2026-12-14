module.exports = {
  title: "同主机持久会话重启后按远端身份恢复分屏",
  async run({ page, ck }) {
    const id = key => page.getByTestId(key);
    await page.locator(".tab").filter({ hasText: "prod-1" }).first().click();
    for (const name of ["training", "logs"]) {
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      await page.locator(".tab-active").filter({ hasText: name }).waitFor();
    }
    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await id("split-dir-lr").click();
    await page.locator(".split-menu .sm-item").filter({ hasText: "training" }).click();
    await page.locator(".div-lr").waitFor();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("ui.v2.workspace") || "{}")
      .tabs?.tabs?.some(t => t.split && t.panels.every(p => p.persistent)));
    const ws = await page.evaluate(() => JSON.parse(localStorage.getItem("ui.v2.workspace")));
    ws.tabs.tabs = ws.tabs.tabs.filter(t => t.split);
    ws.tabs.active = 0;
    // 新页面读档前注入固定快照，避免离开旧页面时的延迟写入覆盖测试存档。
    await page.addInitScript(ws => localStorage.setItem("ui.v2.workspace", JSON.stringify(ws)), ws);
    const restart = async () => {
      await page.reload({ waitUntil: "networkidle" });
      for (let i = 0; i < 2; i++) {
        const tab = page.locator(".tab").first();
        await tab.hover();
        await tab.locator(".tab-x").click();
        await page.waitForFunction(n => document.querySelector(".confirm-dialog") ||
          document.querySelectorAll(".tab").length < n, 2 - i);
        if (await page.locator(".confirm-dialog button.danger").isVisible())
          await page.locator(".confirm-dialog button.danger").click();
      }
      await id("reconnect-last").click();
    };
    await restart();
    await page.locator(".div-lr").waitFor();
    const ids = await page.evaluate(async () => {
      const active = await window.__demoInvoke("list_sessions");
      return ["left", "right"].map(side => active.find(s =>
        s.id === document.querySelector(".term-session.pane-" + side).dataset.sid)?.persistent);
    });
    const expected = ws.tabs.tabs[0].panels.map(p => p.persistent);
    ck.eq("左右窗格接回各自的会话和代次", JSON.stringify(ids), JSON.stringify(expected));
    await page.evaluate(() => {
      const tasks = JSON.parse(sessionStorage.getItem("demo.sessiond"));
      sessionStorage.setItem("demo.sessiond", JSON.stringify(tasks.filter(t => t.name !== "logs")));
    });
    await restart();
    await page.locator(".tab").filter({ hasText: "training" }).waitFor({ timeout: 5000 });
    const remaining = await page.evaluate(async () => (await window.__demoInvoke("list_sessions")).map(s => s.persistent));
    ck.eq("一个任务丢失后只恢复存活的一格，未补建裸 SSH", JSON.stringify(remaining), JSON.stringify(expected.slice(1)));
  },
};
