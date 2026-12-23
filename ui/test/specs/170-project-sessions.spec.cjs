module.exports = {
  title: "收藏项目中的持久会话显式关联与准确接回",
  async run({page,ck}) {
    page.setDefaultTimeout(6000);
    await page.setViewportSize({width:960,height:600});
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/,async route=>{
      const u=new URL(route.request().url());
      if (u.searchParams.has("original")) return route.continue();
      u.searchParams.set("original","1");
      const src=JSON.stringify(u.href);
      await route.fulfill({contentType:"application/javascript",body:
        'export * from '+src+'; import {invoke as orig} from '+src+';'+
        'window.requests=[]; export async function invoke(cmd,args) {'+
        'if(["open_persistent_session","launch_workspace_project","send_keys","exec_human","terminate_attached_session"].includes(cmd)) window.requests.push([cmd,args]);'+
        'const result=await orig(cmd,args);'+
        'if (cmd==="list_persistent_refs" && window.replaceEpoch) return result.map(x=>({...x,session_epoch:"c".repeat(32)}));'+
        'if (cmd==="list_persistent_refs" && window.holdRef) await window.holdRef;'+
        'return result;}'});
    });
    await page.evaluate(()=>localStorage.setItem("ui.persistentHosts",JSON.stringify(["h-prod1"])));
    await page.reload({waitUntil:"networkidle"});
    const id=n=>page.getByTestId(n);
    const open=async()=>{
      await page.locator(".session-toolbar .st-more").click();
      await id("tools-projects").click();
      await id("project-panel").waitFor();
    };
    const close=async()=>{
      await page.keyboard.press("Escape");
      await id("project-panel").waitFor({state:"hidden"});
    };
    const saved=()=>page.evaluate(()=>JSON.parse(localStorage.getItem("ui.savedProjects.v1"))[0]);
    const requests=()=>page.evaluate(()=>window.requests);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tabs-by-host").click();
    await id("host-new-session").click();
    await id("host-persistent-session").waitFor();
    const task=await page.locator(".tab-active").getAttribute("data-sid");
    await page.evaluate(()=>{window.requests=[]; document.documentElement.style.setProperty("--ui-font-scale","1.25")});
    await open();
    await id("project-path").fill("/srv/agent");
    await id("project-tool").selectOption("codex");
    await id("project-save").click();
    await id("project-bind").waitFor();
    ck.eq("不会从目录自动关联",await id("project-task").count(),0);
    await id("project-bind").click();
    await id("project-task").waitFor();
    const link=(await saved()).links[0];
    ck.eq("只保存会话身份",Object.keys(link).sort().join(","),"remote_uid,session_epoch,session_id");
    ck.eq("不能重复关联",await id("project-bind").count(),0);
    await id("project-edit").click();
    await id("project-name").fill("同步任务");
    await id("project-save").click();
    await id("project-task").click();
    await id("project-panel").waitFor({state:"hidden"});
    ck.eq("只切到原标签",await page.locator(".tab-active").getAttribute("data-sid"),task);
    ck.eq("切回不启动工具也不发送输入",(await requests()).length,0);
    await page.locator(".tab-active .tab-x").click();
    await page.getByRole("button",{name:"断开连接",exact:true}).click();
    await id("host-persistent-session").filter({hasText:"已断开"}).waitFor();
    await open();
    ck.check("分离后可接回", (await id("project-task").innerText()).includes("接回"));
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/linked-task.png",animations:"disabled"});
    await page.evaluate(()=>window.replaceEpoch=true);
    await id("project-task").click();
    await page.waitForFunction(()=>window.__t_toasts?.some(t=>t.text.includes("主机或会话已变更")));
    ck.eq("同名和同 ID 重建后不接回",(await requests()).length,0);
    await page.evaluate(()=>{
      window.replaceEpoch=false;
      window.holdRef=new Promise(resolve=>{window.releaseRef=resolve;});
    });
    await id("project-task").click();
    await close();
    await page.evaluate(()=>window.releaseRef());
    await open();
    ck.eq("关闭面板撤销在途核对",(await requests()).length,0);
    await id("project-task").click();
    await id("project-panel").waitFor({state:"hidden"});
    await page.waitForFunction(()=>window.requests.length>0);
    const log=await requests();
    ck.eq("仅调用接回接口",log.map(c=>c[0]).join(","),"open_persistent_session");
    ck.eq("会话 ID 完整匹配",log[0][1].remoteSessionId,link.session_id);
    ck.eq("会话代次完整匹配",log[0][1].remoteSessionEpoch,link.session_epoch);
    await page.waitForFunction(()=>document.querySelector(".tab-active")?.dataset.sid!=="s-demo-0001");
    await open();
    await id("project-unlink").click();
    ck.eq("解除关联不终止任务",(await requests()).length,1);
    ck.eq("解除后清除本地引用",(await saved()).links.length,0);
    await id("project-bind").click();
    await id("project-edit").click();
    await id("project-path").fill("/srv/other");
    await id("project-save").click();
    ck.eq("更换目录后不继承会话",await id("project-task").count(),0);
  }
};
