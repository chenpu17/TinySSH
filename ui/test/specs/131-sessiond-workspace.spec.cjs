module.exports = {
  title: "持久工作区默认入口、发现、身份、分离和显式终止",
  async run({ page, ck }) {
    const id = name => page.getByTestId(name);
    const tab = name => page.locator(".tab").filter({ hasText: name }).first();
    await tab("prod-1").click();
    ck.check("默认没有 tmux 快接", !await id("tmux-quick").count());
    await page.setViewportSize({width: 1307, height: 780});
    const entry = id("persistent-enable-btn");
    ck.check("持久会话保留可访问名称和独立图标",await entry.getAttribute("aria-label")==="持久会话" &&
      await entry.locator("svg").isVisible() && !await entry.locator("span").isVisible());
    ck.check("持久会话位于模式选择与分屏之间", await entry.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el.parentElement.querySelector(".st-modes").getBoundingClientRect().right <= rect.left &&
        rect.right <= el.parentElement.querySelector('button[title^="分屏"]').getBoundingClientRect().left;
    }));
    await page.setViewportSize({width: 960, height: 600});
    ck.check("小窗入口仍可点击", await entry.isVisible() && await entry.getAttribute("aria-label") === "持久会话");
    await entry.click();
    await id("persistent-name").waitFor();
    await page.setViewportSize({width: 1307, height: 780});
    await id("persistent-name").fill("training");
    await page.locator(".pi-actions .sc-send-btn").click();
    const active = page.locator(".tab-active").filter({ hasText: "training" });
    await active.waitFor();
    const local = await active.getAttribute("data-sid");
    const refs = () => page.evaluate(() => window.__demoInvoke("list_persistent_refs"));
    const [saved] = await refs();
    ck.check("本地标签与远端身份独立", saved.name === "training" && saved.session_id !== local);
    await id("persistent-enable-btn").click();
    await id("persistent-default").check();
    await id("persistent-attach").click();
    ck.check("已有标签不重复接入", await active.getAttribute("data-sid") === local);
    ck.eq("普通 SSH 入口收进主机右键菜单", await id("host-direct").count(),0);
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("ui.v2.workspace") || "{}")
      .tabs?.tabs?.some(tab => tab.panels.some(p => p.persistent)));
    const identity = await page.evaluate(() => JSON.parse(localStorage.getItem("ui.v2.workspace"))
      .tabs.tabs.flatMap(t => t.panels).find(p => p.persistent).persistent);
    ck.eq("存档中只有会话 ID 和代次", identity.join("/"), saved.session_id + "/" + saved.session_epoch);
    await page.locator(".tab-active .tab-x").click();
    await page.getByRole("button", { name: "断开连接" }).click();
    await active.waitFor({ state: "hidden" });
    await tab("prod-1").click();
    await page.evaluate(ref => window.__demoInvoke("remove_persistent_ref", {
      hostId: ref.host_id, sessionId: ref.session_id
    }), saved);
    ck.eq("本机记录已清空", (await refs()).length, 0);
    await id("persistent-enable-btn").click();
    await id("persistent-attach").waitFor();
    ck.check("服务端仍有原任务", (await id("persistent-directory").innerText()).includes("training"));
    await id("persistent-attach").click();
    await active.waitFor();
    const [again] = await refs();
    ck.check("接回建立新本地标签，保留远端身份", await active.getAttribute("data-sid") !== local &&
      again.session_id === saved.session_id && again.session_epoch === saved.session_epoch);
    await id("persistent-enable-btn").click();
    await id("persistent-terminate").click();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    ck.check("取消终止保留原标签", await active.isVisible());
    await id("persistent-enable-btn").click();
    await id("persistent-terminate").click();
    await page.getByRole("button", { name: "终止远端任务" }).click();
    await active.waitFor({ state: "hidden" });
    await tab("prod-1").click();
    await id("persistent-enable-btn").click();
    await page.getByText("暂无运行中的持久会话").waitFor();
    ck.eq("终止后列表为空", await id("persistent-attach").count(), 0);
    await page.keyboard.press("Escape");
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click({button:"right"});
    await id("host-direct").click();
    await page.waitForFunction(() => document.querySelectorAll(".tab").length === 3);
    ck.eq("默认持久主机仍可新建普通连接", (await refs()).length, 0);
  },
};
