module.exports = {
  title: "持久会话慢建连、失败重试和接回期间导航不夺焦",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const source = JSON.stringify(url.href);
      await route.fulfill({ contentType: "application/javascript", body: `
        export * from ${source};
        import { invoke as original } from ${source};
        window.opens = 0;
        export async function invoke(cmd, args) {
          if (cmd === "open_persistent_session") {
            window.opens++;
            await new Promise((resolve,reject) => {
              window.finishOpen = fail => {
                delete window.finishOpen;
                if (fail) reject(new Error("demo-timeout")); else resolve();
              };
            });
          }
          return original(cmd, args);
        }
      ` });
    });
    await page.evaluate(() => localStorage.setItem("ui.persistentHosts", JSON.stringify(["h-prod1"])));
    await page.reload({waitUntil:"networkidle"});
    const id = name => page.getByTestId(name);
    const select = name => page.locator(".host-card-main").filter({hasText:name}).first().click();
    const pending = () => page.waitForFunction(() => !!window.finishOpen);
    const complete = (fail=false) => page.evaluate(f => window.finishOpen(f), fail);
    const count = () => page.evaluate(async () => (await window.__demoInvoke("list_sessions")).length);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tabs-by-host").click();
    await id("host-new-session").click();
    await pending();
    await select("noint-1");
    await id("host-empty").waitFor();
    await complete();
    await page.waitForFunction(async () => (await window.__demoInvoke("list_sessions")).length === 3);
    await id("host-persistent-toggle").waitFor();
    ck.eq("默认持久连接完成后仍在空主机", await id("host-context").innerText(), "noint-1（无集成）");
    ck.eq("不激活隐藏终端", await page.locator(".term-session.active").count(), 0);
    await select("prod-1");
    await id("host-persistent-session").click();
    await page.locator(".tab-active .tab-x").click();
    await page.getByRole("button", {name:"断开连接",exact:true}).click();
    const detached = id("host-persistent-session").filter({hasText:"已断开"});
    await detached.click();
    await pending();
    await complete(true);
    await detached.getByText("已断开",{exact:true}).waitFor();
    ck.eq("接回失败后未增加会话", await count(), 2);
    await detached.click();
    await pending();
    await select("staging-1");
    await complete();
    await page.locator(".toast").filter({hasText:"恢复"}).first().waitFor();
    ck.eq("接回重试成功不抢后台焦点", await page.locator(".tab-active").getAttribute("data-sid"), "s-demo-0002");
    await select("prod-1");
    ck.eq("回访保留主动访问的普通终端", await page.locator(".tab-active").getAttribute("data-sid"), "s-demo-0001");
    await id("host-persistent-session").click();
    ck.eq("切换已有持久任务不再次发起连接", await page.evaluate(() => window.opens), 3);
    ck.eq("重试后只有一个新标签", await count(), 3);
  }
};
