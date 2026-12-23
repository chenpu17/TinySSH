const path = require("node:path");
module.exports = {
  title: "终端工具标识、跨标签快速查找与退出竞态",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const src = JSON.stringify(url.href);
      await route.fulfill({ contentType:"application/javascript", body:`
        export * from ${src};
        import {invoke as original} from ${src};
        export async function invoke(cmd,args) {
          const rows = await original(cmd,args);
          if (cmd === "read_blocks" && args.limit === 1 && window.holdRecognition) {
            window.holdRecognition = false;
            await new Promise(done => { window.releaseRecognition = done; });
          }
          return rows;
        }` });
    });
    await page.reload({waitUntil:"networkidle"});
    const id = name => page.getByTestId(name);
    const original = "s-demo-0001";
    const tab = sid => page.locator('.tab[data-sid="' + sid + '"]');
    const active = page.locator(".tab-active");
    const mark = (sid, command, extra = {}, bytes = "\x1b]133;C\x07") =>
      page.evaluate(({sid,command,extra,bytes}) => {
        const block = {command,start:new Date().toISOString(),end:null,exit_code:null,source:"human",
          output:"claude codex agy",output_truncated:false,...extra};
        localStorage.setItem("ui.v2.blocksExtra:"+sid,JSON.stringify([block]));
        return new Promise(done => window.__t_terms.get(sid).write(bytes,done));
      },{sid,command,extra,bytes});
    const finish = sid => mark(sid,"",{},"\x1b]133;D;0\x07");
    await tab(original).click();
    for (const [command,extra] of [["echo codex"],["codex --version"],["codex | cat"],["claude",{source:"replay"}],
      ["agy",{exit_code:127,end:new Date().toISOString()}],["sleep 1"]]) {
      await mark(original,command,extra);
      await page.waitForTimeout(260);
      ck.eq("忽略 "+command+" 及输出中的工具名",await active.locator(".session-symbol").count(),0);
    }
    await page.evaluate(() => {window.holdRecognition = true;});
    await mark(original,"claude");
    await page.waitForFunction(() => !!window.releaseRecognition);
    await finish(original);
    await mark(original,"'~/bin/gemini' --resume");
    await active.locator('[data-kind="gemini"]').waitFor();
    ck.eq("侧栏普通会话同步前台工具",await page.locator('.host-terminal[data-sid="s-demo-0001"] .session-symbol').getAttribute("data-kind"),"gemini");
    await page.evaluate(() => window.releaseRecognition());
    await page.waitForTimeout(80);
    ck.eq("迟到的旧请求不能覆盖当前命令",await active.locator(".session-symbol").getAttribute("data-kind"),"gemini");
    await mark(original,"",{},"\x1b]133;A\x07\x1b]2;claude\x07");
    ck.check("提示符清标识且 OSC 标题不能冒充",await active.locator(".host-symbol").count() === 1 &&
      !await active.locator(".session-symbol").count());
    await mark(original,"opencode");
    await active.locator('[data-kind="opencode"]').waitFor();
    await finish(original);
    ck.eq("D 标记即时恢复主机图标",await active.locator(".host-symbol").count(),1);
    await id("tabs-by-host").click();
    const entries = [];
    for (const [name,tool,cmd] of [["网关重构","codex","/usr/local/bin/codex resume"],
      ["回归测试","claude",'"C:\\Program Files\\Claude.cmd" -r'],["文档整理","agy","agy"]]) {
      const old = await active.getAttribute("data-sid");
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      await page.waitForFunction(old => document.querySelector(".tab-active")?.dataset.sid !== old,old);
      const sid = await active.getAttribute("data-sid");
      entries.push(sid);
      await mark(sid,cmd);
      await tab(sid).locator('[data-kind="'+tool+'"]').waitFor();
      ck.check(name+" 保留原任务名且读屏可知工具",await active.locator(".tab-label").innerText() === name &&
        (await active.getAttribute("aria-label")).includes("运行中"));
    }
    ck.eq("多个标签运行状态相互独立",await page.locator(".tab .session-symbol").count(),3);
    await id("palette-open").click();
    await id("palette-input").fill("codex prod");
    ck.eq("命令面板可定位后台工具", await page.locator(".palette-sel .session-symbol").getAttribute("data-kind"), "codex");
    await id("palette-input").press("Enter");
    await page.waitForFunction(sid => document.querySelector(".tab-active")?.dataset.sid === sid,entries[0]);
    ck.eq("命令面板只切换已有会话", await page.locator(".tab").count(),4);
    await page.mouse.move(0,0);
    if (process.env.TINYSSH_UI_SHOTS) {
      await page.setViewportSize({width:1360,height:850});
      await page.waitForTimeout(250);
      await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"agents.png")});
    }
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await page.waitForTimeout(200);
    for (const scope of ["global", "by-host"]) {
      await id("tabs-" + scope).click();
      const widths = await page.locator(".tab .session-symbol").evaluateAll(es => es.map(el => ({
        tool: el.dataset.kind, icon: el.clientWidth, label: el.parentElement.querySelector(".tab-label").clientWidth,
        tab: el.parentElement.clientWidth, retention: el.parentElement.querySelector(".tab-retention")?.clientWidth,
      })));
      ck.check(scope + " 小窗放大后图标和标签仍可见", widths.length === 3 &&
        widths.every(t => t.icon >= 14 && t.label >= 30 && !t.retention), JSON.stringify(widths));
    }
    await page.locator(".tab-all").click();
    await id("session-filter").fill("PROD claude");
    ck.eq("通过主机与工具联合搜索",await page.locator(".session-results .tm-row").count(),1);
    await id("session-filter").press("Enter");
    await page.waitForFunction(sid => document.querySelector(".tab-active")?.dataset.sid === sid,entries[1]);
    ck.eq("回车切换到指定工具",await active.getAttribute("data-sid"),entries[1]);
    await finish(entries[1]);
    ck.check("退出后仅历史保留用途",!await active.locator(".session-symbol").count() &&
      (await id("host-persistent-session").filter({hasText:"回归测试"}).getAttribute("title")).includes("最近使用过 Claude Code"));
    await page.evaluate(sid => window.__demoInvoke("demo_drop_session",{sid,recoverOnAttempt:1}),entries[0]);
    await tab(entries[0]).locator(".session-symbol").waitFor({state:"detached"});
    ck.eq("断线清理不影响另一会话",await page.locator(".tab .session-symbol").count(),1);
  },
};
