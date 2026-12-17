module.exports = {
  title: "同一标签重连只恢复获授权的转发，保留已运行的监听",
  globalTabs: true,
  async run({page,ck}) {
    page.setDefaultTimeout(6000);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/,async route=>{
      const url=new URL(route.request().url());
      if(url.searchParams.has("original"))return route.continue();
      url.searchParams.set("original","1");
      const src=JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        window.starts=[];
        export async function invoke(cmd,args){
          if(cmd==="start_forward")window.starts.push([args.sid,args.spec.Local.target_host]);
          return original(cmd,args);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    const sid="s-demo-0001";
    const id=n=>page.getByTestId(n);
    const starts=()=>page.evaluate(()=>window.starts);
    const preset=target=>id("forward-preset").filter({hasText:target});
    await page.locator('.tab[data-sid="'+sid+'"]').click();
    await id("rb-forwards").first().click();
    for(const target of ["a.internal","b.internal"]){
      const inputs=page.locator(".task-panel .fwd-form input");
      await inputs.nth(1).fill("8093");
      await inputs.nth(2).fill(target);
      await inputs.nth(3).fill("80");
      await page.getByText("启动转发",{exact:true}).click();
      await id("preset-save").click();
      const auto=preset(target).getByTestId("preset-auto");
      ck.check(target+" 初始不自启",!await auto.isChecked());
      if(target==="a.internal")await auto.check();
      await page.getByText("停止",{exact:true}).click();
      await page.locator(".fwd-row").waitFor({state:"detached"});
    }
    const reconnect=async()=>{
      await page.evaluate(sid=>window.__demoInvoke("demo_drop_session",{sid,recoverOnAttempt:1}),sid);
      await page.locator(".session-toolbar .st-state").filter({hasText:"待核实"}).waitFor();
      const before=(await starts()).length;
      await page.locator(".term-session.active .xterm-helper-textarea").focus();
      await page.keyboard.type("pwd");
      await page.keyboard.press("Enter");
      await page.locator('.tab[data-sid="'+sid+'"] .tab-dot.ok').waitFor();
      return before;
    };
    ck.eq("手动停止和等待重确认均不触发自启",await reconnect(),2);
    await page.waitForFunction(()=>window.starts.length>2);
    await page.locator(".fwd-row").filter({hasText:"a.internal"}).waitFor();
    ck.eq("重连后只启动同一标签授权项",JSON.stringify((await starts()).slice(2)),JSON.stringify([[sid,"a.internal"]]));
    await page.evaluate(()=>window.__demoInvoke("demo_forward_conflict",{ports:[8093]}));
    await preset("b.internal").getByTestId("preset-start").click();
    await page.locator(".toast").filter({hasText:/8093.*b\.internal.*端口占用/}).first().waitFor();
    const rows=()=>page.evaluate(sid=>window.__demoInvoke("list_forwards",{sid}),sid);
    const [a]=await rows();
    ck.eq("端口冲突不影响已启动目标",a.spec.Local.target_host,"a.internal");
    ck.eq("第二次重连前只发起过两次手动保存、一次自启和一次手动冲突",await reconnect(),4);
    await preset("a.internal").waitFor();
    await page.waitForTimeout(400);
    ck.eq("已有监听不重复启动",(await starts()).length,4);
    ck.eq("监听 ID 和状态保持不变",JSON.stringify(await rows()),JSON.stringify([a]));
  }
};
