module.exports = {
  title:"主机起始页与持久引导",
  async run({page,ck}) {
    page.setDefaultTimeout(5500);
    const id=n=>page.getByTestId(n);
    await page.setViewportSize({width:960,height:600});
    await id("tabs-by-host").click();
    await page.locator(".host-card-main").filter({hasText:"noint-1"}).first().click();
    await id("host-empty").waitFor();
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    for(const mode of ["direct","persistent"]){
      const option=page.locator('.hs-option[data-mode="'+mode+'"]');
      ck.check(mode+" 可见且文案完整",await option.evaluate(e=>{
        const r=e.getBoundingClientRect();
        return r.bottom<=innerHeight && e.scrollWidth<=e.clientWidth+1 && e.contains(document.elementFromPoint(r.left+20,r.top+20));
      }));
    }
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/host-start.png",animations:"disabled"});
    const count=()=>page.evaluate(async()=>(await window.__demoInvoke("list_sessions",{})).length);
    const before=await count();
    await id("host-projects").click();
    await id("project-path").fill("/srv/demo");
    ck.check("未验证主机指纹时无法保存",await id("project-save").isDisabled());
    await page.keyboard.press("Escape");
    await id("project-panel").waitFor({state:"hidden"});
    ck.eq("浏览项目不建连",await count(),before);
    await id("host-empty-alternative").click();
    await page.locator(".hk-actions button").filter({hasText:"信任并连接"}).click();
    await id("persistent-install-card").waitFor();
    ck.eq("检查助手仅建立普通连接",await count(),before+1);
    await page.locator(".pi-actions button.ghost").click();
    ck.eq("取消后保留原终端",await count(),before+1);
  }
};
