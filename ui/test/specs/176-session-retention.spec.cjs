module.exports = {
  title:"新会话默认持久，关闭时选择，断开与终止分离",
  async run({page,ck}) {
    page.setDefaultTimeout(6000);
    await page.setViewportSize({width:960,height:600});
    const id = key=>page.getByTestId(key);
    const current = page.locator(".tab-active");
    const sid = () => current.getAttribute("data-sid");
    const info = () => page.evaluate(async () => {
      const sid = document.querySelector(".tab-active").dataset.sid;
      return (await window.__demoInvoke("list_sessions")).find(x=>x.id===sid);
    });
    const refs = () => page.evaluate(()=>window.__demoInvoke("list_persistent_refs"));
    const host = page.locator(".host-card-main").filter({hasText:"prod-1"}).first();
    const rows = id("host-persistent-session");
    const button = name=>page.getByRole("button",{name,exact:true}).last();
    const closed = key=>page.locator('.tab[data-sid="'+key+'"]').waitFor({state:"detached"});
    const close = ()=>current.locator(".tab-x").click();
    await host.click();
    await id("tabs-by-host").click();
    const original = await sid();
    await id("host-new-session").click();
    await id("session-offer").waitFor();
    const direct = await sid();
    ck.check("首连提示前未安装或新建持久会话",!(await info()).persistent && !(await refs()).length);
    ck.check("提示不夺取键盘焦点",!await id("session-offer").evaluate(e=>e.contains(document.activeElement)));
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    ck.check("小窗放大后操作可见",await id("offer-enable").evaluate(e=>{
      const r=e.getBoundingClientRect();return e.contains(document.elementFromPoint(r.x+10,r.y+10));
    }));
    await id("offer-enable").click();
    await rows.first().waitFor();
    await page.waitForFunction(old=>document.querySelector(".tab-active")?.dataset.sid!==old,direct);
    const first = await info();
    ck.check("创建新持久终端",first.id!==direct && first.persistent && !first.end_on_close);
    ck.check("当前普通 SSH 未被迁移或关闭",direct!==original && await page.locator('.tab[data-sid="'+direct+'"]').count()===1);
    ck.eq("不再显示旧保持开关",await id("tab-retention").count(),0);
    await id("host-new-session").click();
    await rows.nth(1).waitFor();
    await page.waitForFunction(old=>document.querySelector(".tab-active")?.dataset.sid!==old,first.id);
    const second=await info();
    ck.check("后续新建独立持久终端",second.persistent[0]!==first.persistent[0] && !second.end_on_close);
    ck.check("旧代次和过期关闭请求被拒绝",await page.evaluate(async s=>{
      const [remoteId,epoch]=s.persistent;
      for(const args of [{epoch:"stale"},{epoch,onlyTemporary:true}]) {
        try {await window.__demoInvoke("terminate_attached_session",{sid:s.id,remoteId,...args});return false;} catch {}
      }
      return true;
    },second));
    await close();
    await id("remember-detach").check();
    await button("取消").click();
    ck.eq("取消保持当前会话",await sid(),second.id);
    await close();
    ck.check("取消不保存偏好",!await id("remember-detach").isChecked());
    await id("remember-detach").check();
    await id("end-session").click();
    await closed(second.id);
    ck.check("只结束目标", (await refs()).length===1 && (await refs())[0].session_id===first.persistent[0]);
    await rows.click();
    await close();
    await id("remember-detach").check();
    await button("断开连接").click();
    await closed(first.id);
    await rows.getByText("已断开").waitFor();
    await rows.click({button:"right"});
    await id("session-menu").getByText("重命名会话").click();
    await id("session-name").fill("保留的 Codex");
    await id("session-name").press("Enter");
    await rows.getByText("保留的 Codex").click();
    await current.filter({hasText:"保留的 Codex"}).waitFor();
    const again=await info();
    ck.check("继续保留远端 ID 和代次",again.id!==first.id && again.persistent.join()===first.persistent.join());
    await close();
    await closed(again.id);
    ck.eq("记住的操作仅断开",(await refs()).length,1);
    await rows.click();
    await rows.getByText("已连接").waitFor();
    await id("persistent-enable-btn").click();
    ck.check("主机偏好和全局关闭偏好均可更改",await id("persistent-default").isChecked() && await id("auto-detach").isChecked());
    await id("auto-detach").uncheck();
    await page.keyboard.press("Escape");
    await rows.click({button:"right"});
    await id("session-menu").getByText("结束会话").click();
    await button("终止远端任务").click();
    await rows.waitFor({state:"detached"});
    ck.eq("侧栏终止后记录同步移除",(await refs()).length,0);
    await host.click({button:"right"});
    await id("host-direct").click();
    await page.waitForFunction(old=> !old.includes(document.querySelector(".tab-active")?.dataset.sid),[direct,original]);
    ck.check("显式新建普通 SSH 不改变默认策略",!(await info()).persistent &&
      await page.evaluate(()=>JSON.parse(localStorage.getItem("ui.persistentHosts")).includes("h-prod1")));
  }
};
