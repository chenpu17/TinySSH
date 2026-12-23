module.exports = {
  title: "输入确认丢失时提示原会话，不重发、不泄露、不抢焦",
  async run({ page, ck }) {
    page.setDefaultTimeout(7000);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const source = JSON.stringify(url.href);
      await route.fulfill({ contentType: "application/javascript", body: `
        export * from ${source};
        import { invoke as original } from ${source};
        export async function invoke(cmd, args) {
          if (cmd !== "send_keys" || !window.pendingInput) return original(cmd, args);
          window.sentTo.push(args.sid);
          await new Promise(resolve => window.pendingInput.push(resolve));
          throw {kind: "input_unconfirmed", message: "sensitive-fixture"};
        }
      ` });
    });
    await page.reload({ waitUntil: "networkidle" });
    const first = page.locator('.tab[data-sid="s-demo-0001"]');
    await first.click();
    await page.evaluate(() => {
      window.pendingInput = [];
      window.sentTo = [];
      window.__t_terms.get("s-demo-0001").input("private-fixture", true);
      window.__t_terms.get("s-demo-0001").input("\r", true);
    });
    await page.waitForFunction(() => window.pendingInput.length > 0);
    ck.eq("正文尚未确认时回车排队", await page.evaluate(() => window.pendingInput.length), 1);
    const other = page.locator('.tab[data-sid]:not([data-sid="s-demo-0001"])').first();
    const otherId = await other.getAttribute("data-sid");
    await other.click();
    const before = await page.evaluate(() => {
      window.pendingInput.splice(0).forEach(resolve => resolve());
      return document.querySelector(".term-session.active")?.dataset.sid;
    });
    await page.waitForFunction(() => window.__t_toasts?.some(x => x.text.includes("输入未确认")));
    const s = await page.evaluate(() => ({
      notices: window.__t_toasts.filter(x => x.text.includes("输入未确认")),
      target: document.querySelector(".term-session.active")?.dataset.sid,
      sent: window.sentTo,
    }));
    ck.check("同一终端连续失败只提醒一次", s.notices.length === 1 && s.notices[0].kind === "err");
    const text = s.notices[0].text;
    ck.check("提醒标明原主机和执行风险", text.includes("prod-1") && text.includes("远端可能已执行"));
    ck.check("提示不显示按键和原始错误", !text.includes("fixture"));
    ck.check("迟到结果不切换当前会话", before === otherId && s.target === otherId);
    ck.check("正文失败后不发送排队的回车、不重发也不改投其他会话", s.sent.length === 1 && s.sent.every(id => id === "s-demo-0001"));
  },
};
