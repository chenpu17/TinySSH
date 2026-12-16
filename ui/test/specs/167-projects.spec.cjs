module.exports = {
  title: "项目收藏、身份校验与原工具历史入口",
  async run({page,ck}) {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({width:960,height:600});
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:
        'export * from '+src+'; import {invoke as orig} from '+src+';\n'+
        'window.projectCalls=[]; export async function invoke(cmd,args) {'+
        'if(["launch_workspace_project","begin_connection","send_keys","exec_human","sftp_list","sftp_resolve_path"].includes(cmd)) window.projectCalls.push([cmd,args]);'+
        'if(cmd==="shell_capability" && window.holdProject && window.projectCalls.some(c=>c[0]==="begin_connection")) {'+
        'window.checkedTarget=args.sid; await window.holdProject;}'+
        'if(cmd==="shell_capability") return {integration_present:true,prompt_ready:true,host_setting:true};'+
        'const result=await orig(cmd,args);'+
        'if(cmd==="list_hosts" && window.hideOnCheck){window.hideOnCheck=false;'+
        'Object.defineProperty(document,"hidden",{configurable:true,value:true});}'+
        'if(cmd==="list_hosts" && window.changed) return result.map(h=>h.id==="h-prod1"?{...h,username:"changed"}:h);'+
        'return result;}'});
    });
    await page.reload({waitUntil:"networkidle"});
    const id = s => page.getByTestId(s);
    const calls = () => page.evaluate(()=>window.projectCalls);
    const open = async () => {
      await page.locator(".session-toolbar .st-tools > button").first().click();
      await id("tools-projects").click();
      await id("project-panel").waitFor();
    };
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.waitForFunction(()=>document.querySelector(".st-path-label")?.textContent.includes("nginx"));
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await open();
    ck.eq("仅将已知目录用作建议",await id("project-path").inputValue(),"/var/log/nginx");
    for (const path of ["../tmp","/tmp/../etc","/x'","/tmp;pwd","/tmp/$(date)","/tmp/\u202e"]) {
      await id("project-path").fill(path);
      ck.check("拒绝不支持的路径 "+JSON.stringify(path),await id("project-save").isDisabled());
    }
    await id("project-path").fill("/var/log/nginx");
    await id("project-name").fill("abc\u202edef");
    ck.check("拒绝显示方向覆盖字符",await id("project-save").isDisabled());
    await id("project-name").fill("网关日志");
    await id("project-tool").selectOption("codex");
    await id("project-save").click();
    await id("project-switch").waitFor();
    ck.eq("收藏不启动工具或读取远端文件",(await calls()).length,0);
    await id("project-switch").click();
    await id("project-panel").waitFor({state:"hidden"});
    ck.eq("切回不创建连接",(await calls()).length,0);
    await id("palette-open").click();
    await id("palette-input").fill("网关日志");
    await id("palette-item-project-0").click();
    await id("project-panel").waitFor();
    ck.eq("命令面板查找项目只打开核对页",(await calls()).length,0);
    await id("project-new").click();
    ck.check("重复目录不会创建第二个项目",await id("project-save").isDisabled());
    await id("project-path").fill("/srv/项目 (v2)");
    await id("project-name").fill("网关日志");
    await id("project-tool").selectOption("claude");
    await id("project-save").click();
    ck.eq("同名不同路径分别保留",await id("project-row").count(),2);
    await id("project-resume").check();
    ck.eq("使用原生历史选择器",await id("project-panel").locator("code").textContent(),"claude --resume");
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/projects.png",animations:"disabled"});
    ck.check("960×600 与 125% 字号下全部操作可见", await id("project-panel").evaluate(e=>
      e.scrollWidth<=e.clientWidth+1 && [...e.querySelectorAll("button")].every(b=>b.getBoundingClientRect().bottom<=innerHeight)));
    await id("project-remove").click();
    await id("project-confirm-remove").click();
    ck.eq("移除只修改收藏", (await calls()).length,0);
    await id("project-resume").check();
    await page.evaluate(()=>window.changed=true);
    await id("project-launch").click();
    await id("project-panel").waitFor({state:"hidden"});
    ck.eq("启动前账号变化不连接",(await calls()).length,0);
    await page.evaluate(()=>{window.changed=false;});
    await open();
    await page.evaluate(()=>{window.hideOnCheck=true;});
    await id("project-launch").click();
    await page.waitForFunction(()=>document.hidden && document.hasFocus() && !document.querySelector('[data-testid="project-panel"]'));
    await page.evaluate(()=>{delete document.hidden;});
    ck.eq("建连前窗口仍有焦点但已不可见，不新建终端", (await calls()).length, 0);
    await open();
    await id("project-resume").check();
    await id("project-launch").click();
    await page.waitForFunction(()=>window.projectCalls.some(([cmd])=>cmd==="launch_workspace_project"));
    const log=await calls();
    ck.eq("只开一次普通连接并启动一次",log.map(x=>x[0]).join(","),"begin_connection,launch_workspace_project");
    ck.check("显式新建会话",log[0][1].opts?.new_session===true);
    ck.eq("项目命令只投递给新标签",log[1][1].sid,await page.locator(".tab-active").getAttribute("data-sid"));
    ck.eq("选择器不接受任意对话 ID",log[1][1].project.action,"codex_resume");
    ck.eq("目录原样传给核心",log[1][1].project.path,"/var/log/nginx");

    // 让就绪答复晚于用户切走又切回，验证不能只按当前 sid 判断。
    await open();
    await page.evaluate(()=>{
      window.projectCalls=[];
      window.holdProject=new Promise(resolve=>{window.releaseProject=resolve;});
    });
    await id("project-launch").click();
    await page.waitForFunction(()=>window.checkedTarget === document.querySelector(".tab-active")?.dataset.sid);
    const pending = await page.locator(".tab-active").getAttribute("data-sid");
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.locator('.tab[data-sid="'+pending+'"]').click();
    await page.evaluate(()=>window.releaseProject());
    await page.waitForFunction(()=>window.__t_toasts?.some(t=>t.text.includes("项目未启动")));
    ck.eq("等待时切走再切回仍不投递", (await calls()).filter(c=>c[0]==="launch_workspace_project").length,0);

    await open();
    await page.evaluate(()=>{
      window.projectCalls=[];
      window.__t_toasts.length=0;
      window.checkedTarget=null;
      window.holdProject=new Promise(resolve=>{window.releaseProject=resolve;});
    });
    await id("project-launch").click();
    await page.waitForFunction(()=>window.checkedTarget === document.querySelector(".tab-active")?.dataset.sid);
    await page.evaluate(()=>{
      Object.defineProperty(document,"hidden",{configurable:true,value:true});
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
      window.releaseProject();
    });
    await page.waitForFunction(()=>window.__t_toasts?.some(t=>t.text.includes("项目未启动")));
    ck.eq("等待时隐藏再恢复也不投递", (await calls()).map(x=>x[0]).join(","),"begin_connection");
  }
};
