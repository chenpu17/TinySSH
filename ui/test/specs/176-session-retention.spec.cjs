module.exports = {
  title: "同一托管标签切换保持运行，保留原进程与普通 SSH",
  async run({page, ck}) {
    page.setDefaultTimeout(6000);
    const id = key => page.getByTestId(key);
    const current = page.locator(".tab-active");
    const sid = () => current.getAttribute("data-sid");
    const info = () => page.evaluate(async () => {
      const sid = document.querySelector(".tab-active").dataset.sid;
      return (await window.__demoInvoke("list_sessions")).find(x => x.id === sid);
    });
    const wait = keep => page.waitForFunction(expected =>
      document.querySelector('.tab-active [data-testid=tab-retention]')?.getAttribute("aria-pressed") === String(expected),keep);
    const toggle = current.getByTestId("tab-retention");
    const close = () => current.locator(".tab-x").click();
    const refs = () => page.evaluate(() => window.__demoInvoke("list_persistent_refs"));
    const host = page.locator(".host-card-main").filter({hasText:"prod-1"}).first();
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await host.click();
    const original = await sid();
    await id("persistent-enable-btn").click();
    await id("direct-retention-info").waitFor();
    ck.check("直连明确说明保留原标签", (await id("direct-retention-info").innerText()).includes("原标签"));
    ck.eq("直连无原地开关",await id("keep-running").count(),0);
    ck.check("授权前可选择托管新标签",await id("managed-default").isChecked());
    await id("persistent-name").fill("keep-one");
    await page.locator(".pi-actions .sc-send-btn").click();
    await wait(true);
    const first = await sid();
    ck.check("显式创建默认保持运行",first!==original && !(await info()).end_on_close);
    ck.eq("原始直连标签仍在",await page.locator('.tab[data-sid="'+original+'"]').count(),1);
    await id("host-new-session").click();
    await wait(false);
    const managed = await info();
    ck.check("新标签已托管，默认关闭时结束",!!managed.persistent && managed.end_on_close);
    const count = await page.locator(".tabbar .tab").count();
    await page.evaluate(sid => {
      window.keepTerm = window.__t_terms.get(sid);
      return new Promise(resolve=>window.keepTerm.write("RUNNING-ORIGINAL-PROCESS",resolve));
    },managed.id);
    await toggle.click();
    await wait(true);
    ck.eq("切换不换标签",await sid(),managed.id);
    ck.eq("接入身份和代次不变",(await info()).persistent.join("/"),managed.persistent.join("/"));
    ck.eq("不增建终端",await page.locator(".tabbar .tab").count(),count);
    ck.check("同一个 xterm 与原内容",await page.evaluate(sid => {
      const t=window.__t_terms.get(sid);
      return t===window.keepTerm && Array.from({length:t.buffer.active.length},(_,i)=>
        t.buffer.active.getLine(i).translateToString()).join("").includes("RUNNING-ORIGINAL-PROCESS");
    }, managed.id));
    ck.check("旧代次或过期关闭请求不结束任务",await page.evaluate(async s=>{
      const [remoteId,epoch]=s.persistent;
      for(const [name,args] of [["set_session_retention",{epoch:"stale",keepRunning:false}],
        ["terminate_attached_session",{epoch,onlyTemporary:true}]]) {
        try { await window.__demoInvoke(name,{sid:s.id,remoteId,...args}); return false; } catch {}
      }
      return true;
    },managed));
    await id("persistent-enable-btn").click();
    const button=id("keep-running");
    await button.waitFor();
    ck.eq("弹窗同步当前标签",await button.getAttribute("aria-checked"),"true");
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/keep.png"});
    await id("direct-default").check();
    ck.check("更改新标签偏好不会修改当前标签",await button.getAttribute("aria-checked")==="true");
    await id("managed-default").check();
    ck.check("主机托管偏好可恢复",await page.evaluate(()=>JSON.parse(localStorage.getItem("ui.managedHosts.v1")).includes("h-prod1")));
    await button.click();
    await wait(false);
    await page.keyboard.press("Escape");
    await close();
    await page.getByText("取消",{exact:true}).last().click();
    ck.eq("取消不影响任务",await sid(),managed.id);
    await close();
    await page.getByRole("button",{name:"终止远端任务",exact:true}).click();
    await page.locator('.tab[data-sid="'+managed.id+'"]').waitFor({state:"detached"});
    ck.check("显式结束只清掉本条记录",!(await refs()).some(x=>x.session_id===managed.persistent[0]) && (await refs()).length===1);
    await page.locator('.tab[data-sid="'+first+'"]').click();
    await close();
    await page.getByRole("button",{name:"分离会话",exact:true}).click();
    await page.locator('.tab[data-sid="'+first+'"]').waitFor({state:"detached"});
    await id("host-persistent-session").filter({hasText:"keep-one"}).click();
    await wait(true);
    ck.check("保持运行的标签关闭后能接回",await sid()!==first && (await refs()).length===1);
    await id("host-direct").click();
    await page.waitForFunction(()=>!document.querySelector('.tab-active [data-testid=tab-retention]'));
    ck.check("显式普通 SSH 永远绕过托管",!(await info()).persistent);
  },
};
