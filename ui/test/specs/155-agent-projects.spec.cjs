const path = require("node:path");
module.exports = {
  title:"工作目录、后台工具提醒和历史接回顺序",
  async run({page,ck}) {
    page.setDefaultTimeout(5000);
    const id = name => page.getByTestId(name);
    const active = page.locator(".tab-active");
    const tab = sid => page.locator('.tab[data-sid="'+sid+'"]');
    const original = "s-demo-0001";
    const send = (sid, bytes) => page.evaluate(([sid,bytes]) => new Promise(done =>
      window.__t_terms.get(sid).write(bytes,done)), [sid,bytes]);
    const start = async (sid,cwd,cmd="codex") => {
      await page.evaluate(async ([sid,cwd,cmd]) => {
        await window.__demoInvoke("demo_brief_cwd",{cwd});
        const block = {command:cmd+" --resume PRIVATE",start:new Date().toISOString(),end:null,exit_code:null,
          output:"",source:"human",output_truncated:false};
        localStorage.setItem("ui.v2.blocksExtra:"+sid,JSON.stringify([block]));
      },[sid,cwd,cmd]);
      await send(sid,"\x1b]133;C\x07");
      await tab(sid).locator('[data-kind="'+cmd+'"]').waitFor();
    };
    const end = (sid,code) => send(sid,"\x1b]133;D;"+code+"\x07\x1b]133;A\x07");
    const create = async name => {
      const old = await active.getAttribute("data-sid");
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      await page.waitForFunction(old => {
        const sid = document.querySelector(".tab-active")?.dataset.sid;
        return sid && sid !== old && window.__t_terms.has(sid);
      },old);
      return active.getAttribute("data-sid");
    };
    await tab(original).click();
    await id("tabs-by-host").click();
    await start(original,"/Users/private");
    ck.eq("家目录不作为项目名",await active.locator(".tab-label").innerText(),"终端 1");
    await end(original,0);
    await start(original,"/srv/build/edge-api");
    await tab(original).getByText("edge-api").waitFor();
    const one = await create("");
    await start(one,"C:\\work\\cloud-ui\\");
    await tab(one).getByText("cloud-ui").waitFor();
    ck.eq("持久会话左栏同步目录名",await id("host-persistent-session").locator("bdi").innerText(),"cloud-ui");
    const two = await create("接口联调");
    await start(two,"/home/test/site-manager","claude");
    ck.eq("人工命名优先",await active.locator(".tab-label").innerText(),"接口联调");
    await send(two,"\x07");
    ck.eq("前台不留未读标记",await active.getAttribute("data-notice"),null);
    await send(one,"\x1b]9;4;1;50\x07");
    ck.eq("进度报告不标成需要关注",await tab(one).getAttribute("data-notice"),null);
    await send(one,"\x07".repeat(50));
    await id("host-persistent-session").getByText("等待关注").waitFor();
    ck.eq("响铃风暴只留一个提醒",await page.locator(".tab[data-notice]").count(),1);
    await end(original,0);
    await page.locator('.tab[data-notice="exit"]').waitFor();
    ck.check("退出提醒跨提示符保留项目和退出状态", (await tab(original).getAttribute("aria-label")).includes("已退出") &&
      (await tab(original).innerText()).includes("edge-api"));
    ck.check("项目和命令参数不写入本机用途历史",await page.evaluate(() =>
      !/site-manager|cloud-ui|edge-api|PRIVATE/.test(localStorage.getItem("ui.persistentHistory.v1"))));
    if (process.env.TINYSSH_UI_SHOTS) {
      await page.setViewportSize({width:1360,height:800});
      await page.mouse.move(0,0);
      await page.waitForTimeout(300);
      await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"projects-wide.png")});
    }
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await page.waitForTimeout(200);
    if (process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"projects.png")});
    await id("palette-open").click();
    await id("palette-input").fill("cloud-ui codex");
    await id("palette-input").press("Enter");
    await tab(one).locator(".tab-label").waitFor();
    await page.waitForFunction(sid => document.querySelector(".tab-active")?.dataset.sid === sid,one);
    ck.check("只清除当前会话提醒",!await tab(one).getAttribute("data-notice") && await tab(original).getAttribute("data-notice")==="exit");
    await send(original,"\x1b]777;notify;ignored;done\x07");
    ck.eq("已退出工具不接受迟到提醒",await tab(original).getAttribute("data-notice"),"exit");
    await send(two,"\x1b]9;ready\x07");
    ck.eq("后台主动通知",await tab(two).getAttribute("data-notice"),"attention");
    await end(two,1);
    ck.check("非零退出替换关注提示且不显示参数",await tab(two).getAttribute("data-notice")==="failed" &&
      !(await page.locator("body").innerText()).includes("PRIVATE"));
    await page.locator(".tab-all").click();
    await id("session-filter").fill("site-manager claude");
    await id("session-filter").press("Enter");
    await page.waitForFunction(sid => document.querySelector(".tab-active")?.dataset.sid === sid,two);
    ck.eq("查看退出的会话后还原名称",await active.locator(".tab-label").innerText(),"接口联调");
    await send(one,"\x1b]777;notify;Test;ready\x07");
    ck.eq("支持终端通知协议 OSC 777",await tab(one).getAttribute("data-notice"),"attention");
    await create("维护日志");
    await id("persistent-enable-btn").click();
    const directory = id("persistent-directory");
    await directory.locator(".pi-row").first().waitFor();
    ck.eq("目录保留当前项，后续优先列出最近的 Agent", (await directory.locator(".pi-row bdi").allTextContents()).join("/"),"维护日志/接口联调/cloud-ui");
    await page.keyboard.press("Escape");
    const refs = await page.evaluate(() => window.__demoInvoke("list_persistent_refs"));
    await page.reload({waitUntil:"networkidle"});
    for (const item of refs.slice().reverse()) await page.evaluate(item => window.__demoInvoke("save_persistent_ref",{item}),item);
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    await id("host-persistent-session").first().waitFor();
    await tab(original).locator(".tab-x").click();
    await page.getByRole("button",{name:"关闭会话",exact:true}).click();
    await id("host-empty").waitFor();
    const choices = page.locator(".host-resume");
    ck.check("主机页优先显示最近的 Agent，仍由用户决定接回", (await choices.first().innerText()).includes("接口联调") &&
      await choices.count()===3 && !await page.locator(".tab-active").count());
    ck.eq("主机栏与接回列表顺序一致",(await id("host-persistent-session").locator("bdi").allTextContents()).join("/"),
      (await choices.locator("span:nth-child(2)").allTextContents()).join("/"));
    if (process.env.TINYSSH_UI_SHOTS) {
      await page.mouse.move(0,0);
      await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"resume.png")});
    }
    await choices.first().click();
    await active.getByText("接口联调").waitFor();
    ck.check("接回不会虚构运行和提醒状态",!await active.locator(".session-symbol").count() && !await active.getAttribute("data-notice"));
  },
};
