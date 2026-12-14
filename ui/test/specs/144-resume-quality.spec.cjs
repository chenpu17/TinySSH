module.exports = {
  title: "持久会话恢复报告的通知和流式提示一致",
  async run({page,ck}) {
    page.setDefaultTimeout(6500);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const source = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${source};
        import { invoke as original } from ${source};
        export async function invoke(cmd,args) {
          const result = await original(cmd,args);
          if (cmd === "open_persistent_session") result.report.quality = window.nextQuality;
          return result;
        }
      `});
    });
    await page.reload({waitUntil:"networkidle"});
    const id = name => page.getByTestId(name);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    for (const [quality, message, ok] of [
      ["unknown","无法确认恢复结果",false], ["lost","会话已丢失",false],
      ["degraded_gap","回放不完整",false], ["remote_authoritative_snapshot","远端快照恢复",true],
      ["exact_warm","已接入",true],
    ]) {
      await page.evaluate(q => { window.nextQuality=q; }, quality);
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(quality);
      await page.locator(".pi-actions .sc-send-btn").click();
      await page.locator(".tab-active").filter({hasText:quality}).waitFor();
      const notification = await page.evaluate(q => window.__t_toasts.find(t => t.text.startsWith(q+" · ")),quality);
      ck.check(quality+" 通知正确", notification?.text.includes(message) && notification.kind === (ok?"ok":"err"), JSON.stringify(notification));
      // 演示后端没有真实 shell，给当前终端发送首个 OSC 133 提示符。
      await page.evaluate(() => new Promise(resolve => {
        const sid = document.querySelector(".term-session.active").dataset.sid;
        window.__t_terms.get(sid).write("\x1b]133;A\x07", resolve);
      }));
      await id("console-mode-toggle").click();
      const banner = id("persistent-resume-banner");
      await banner.waitFor();
      ck.check(quality+" 流式视图显示同级结果", (await banner.innerText()).includes(message) &&
        (await banner.getAttribute("class")).includes(ok?"sc-resume-ok":"sc-resume-warn"));
      await id("console-mode-toggle").click();
    }
  }
};
