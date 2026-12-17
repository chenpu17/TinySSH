module.exports = {
  title: "前台进程提示保留会话名称，过期代次和未知程序不能冒充 Agent",
  globalTabs: true,
  async run({page,ck}) {
    page.setDefaultTimeout(6500);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/,async route=>{
      const url=new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src=JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        window.tools={};
        export async function invoke(cmd,args){
          if(cmd!=="persistent_agents") return original(cmd,args);
          const sessions=await original("list_sessions",{});
          return sessions.filter(s=>s.persistent).map(s=>[
            s.persistent[0],window.obsolete?"other":s.persistent[1],window.tools[s.id]??"unknown"
          ]);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    const id=n=>page.getByTestId(n);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tabs-by-host").click();
    const row=name=>id("host-persistent-session").filter({hasText:name});
    for(const [name,kind] of [["Agentx-Bench","codex"],["前端开发","claude"],["接口测试","agy"]]){
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      await row(name).waitFor();
      await page.evaluate(tool=>{
        window.tools[document.querySelector(".tab-active").dataset.sid]=tool;
        window.dispatchEvent(new Event("focus"));
      },kind);
      await row(name).locator('[data-kind="'+kind+'"]').waitFor();
      ck.eq("原名仍为 "+name,await row(name).locator("bdi").innerText(),name);
      ck.check("前台图标同步到活动标签",!!await page.locator('.tab-active [data-kind="'+kind+'"]').count());
    }
    await page.mouse.move(800,400);
    if(process.env.TINYSSH_UI_SHOTS) await page.locator(".host-persistent").filter({hasText:"Agentx-Bench"}).screenshot({
      path:process.env.TINYSSH_UI_SHOTS+"/agents-foreground.png",animations:"disabled"});
    await page.evaluate(()=>{window.obsolete=true; window.dispatchEvent(new Event("focus"));});
    await row("Agentx-Bench").locator('[data-kind="shell"]').waitFor();
    ck.eq("其他代次不改变当前任务",await page.locator(".tab .session-symbol").count(),0);
    await page.evaluate(()=>{window.obsolete=false; window.tools={}; window.dispatchEvent(new Event("focus"));});
    ck.eq("未识别的程序保留终端图标",await row("接口测试").locator(".session-symbol").getAttribute("data-kind"),"shell");
  }
};
