const path = require("node:path");
module.exports = {
  title: "持久会话用途、上次查看与分离后别名",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    const id = name => page.getByTestId(name);
    const rows = id("host-persistent-session");
    const active = page.locator(".tab-active");
    const original = page.locator('.tab[data-sid="s-demo-0001"]');
    const create = async name => {
      const old = await active.getAttribute("data-sid");
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      await page.waitForFunction(sid => {
        const tab = document.querySelector(".tab-active");
        return tab && tab.dataset.sid !== sid && document.querySelector(".hp-session[aria-current=true]");
      }, old);
    };
    await original.click();
    await create("");
    const auto = rows.first().locator("bdi");
    ck.check("未命名时显示可区分的短编号", /^终端 · [a-f0-9]{5}$/.test(await auto.innerText()));
    await page.evaluate(async () => {
      const sid = document.querySelector(".tab-active").dataset.sid;
      // 无 OSC 7 目录时仍显示工具和会话短号。
      await window.__demoInvoke("demo_brief_cwd",{cwd:null});
      const block = { command:"codex --example PRIVATE_ARGUMENT", output:"PRIVATE_OUTPUT",
        start:new Date().toISOString(), end:null, exit_code:null, source:"human", output_truncated:false };
      localStorage.setItem("ui.v2.blocksExtra:" + sid, JSON.stringify([block]));
      await new Promise(done => window.__t_terms.get(sid).write("\x1b]133;C\x07",done));
    });
    await rows.locator('[data-kind="codex"]').waitFor();
    ck.eq("标签与主机栏自动名称一致", await active.locator(".tab-label").innerText(), await auto.innerText());
    ck.check("只记录已知工具，不存参数或输出", (await auto.innerText()).startsWith("Codex · ") &&
      await page.evaluate(() => !localStorage.getItem("ui.persistentHistory.v1").includes("PRIVATE_")));
    await active.locator(".tab-label").dblclick();
    await page.locator(".tab-rename").fill("网关重构");
    await page.locator(".tab-rename").press("Enter");
    await rows.getByText("网关重构").waitFor();
    await active.locator(".tab-x").click();
    await page.getByRole("button", { name:"断开连接" }).click();
    await rows.getByText("已断开").waitFor();
    ck.eq("关闭后保留本机别名", await auto.innerText(), "网关重构");
    ck.eq("刚离开显示最近查看时间", await rows.locator("time").innerText(), "刚刚");
    await original.click();
    await rows.first().click();
    await active.filter({hasText:"网关重构"}).waitFor();
    ck.eq("接回后保留工具图标", await rows.locator(".session-symbol").getAttribute("data-kind"), "codex");
    await create("Nginx 日志");
    await create("数据库迁移");
    await create("GPU 监控");
    ck.eq("图标和名称对应", (await rows.locator(".session-symbol").evaluateAll(es =>
      es.map(e => e.dataset.kind))).join("/"), "monitor/database/logs/codex");
    await page.mouse.move(1,1);
    for (const [width, height, scale] of [[1360,850,1],[960,600,1.25]]) {
      await page.setViewportSize({width,height});
      await page.evaluate(scale => document.documentElement.style.setProperty("--ui-font-scale", scale), String(scale));
      await rows.last().scrollIntoViewIfNeeded();
      await page.waitForTimeout(200);
      ck.check(width+" 入口、状态和时间均在行内", await rows.evaluateAll(es => es.length === 4 && es.every(el =>
        el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll("bdi, .hp-meta, time")].every(e =>
          e.clientWidth >= e.scrollWidth - 1 && e.getBoundingClientRect().right <= el.getBoundingClientRect().right))));
      if (process.env.TINYSSH_UI_SHOTS) await page.locator(".hostbar").screenshot({
        path:path.join(process.env.TINYSSH_UI_SHOTS,"history-"+width+".png")});
    }
    await id("persistent-enable-btn").click();
    await id("persistent-filter").fill("网关");
    ck.eq("别名可在远端目录中检索", await id("persistent-directory").locator(".pi-row bdi").innerText(),"网关重构");
    await page.keyboard.press("Escape");
    const seed = await page.evaluate(async () => {
      const refs = await window.__demoInvoke("list_persistent_refs");
      const history = JSON.parse(localStorage.getItem("ui.persistentHistory.v1"));
      for (const [i, row] of refs.entries()) {
        const key = JSON.stringify([row.host_id,row.session_id,row.session_epoch]);
        history[key].viewed = Date.now() - [3, 25, 127, 311][i]*60000;
      }
      localStorage.setItem("ui.persistentHistory.v1",JSON.stringify(history));
      return refs;
    });
    await page.reload({waitUntil:"networkidle"});
    for (const item of seed.slice().reverse()) await page.evaluate(item =>
      window.__demoInvoke("save_persistent_ref",{item}),item);
    await original.click();
    await rows.getByText("25 分钟前").waitFor();
    ck.check("重新打开仍保留标签别名与查看时间", (await rows.last().innerText()).includes("网关重构") &&
      (await rows.last().innerText()).includes("5 小时前"));
    if (process.env.TINYSSH_UI_SHOTS) {
      await page.setViewportSize({width:1360,height:850});
      await page.locator(".host-persistent").screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"recent.png")});
    }
    await page.evaluate(row => window.__demoInvoke("save_persistent_ref",{item:{
      ...row, session_epoch:"a".repeat(32), name:"新会话"
    }}), seed.at(-1));
    await page.locator('.tab[data-sid="s-demo-0002"]').click();
    const replaced = rows.filter({hasText:"新会话"});
    await replaced.waitFor();
    ck.check("复用 ID 的不同代次不继承历史", !await replaced.locator("time").count() &&
      await replaced.locator(".session-symbol").getAttribute("data-kind") === "shell");
  },
};
