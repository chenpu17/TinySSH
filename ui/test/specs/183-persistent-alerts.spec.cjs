module.exports = {
  title: "新建及当前持久会话带提醒启动，折叠与跨标签等待",
  globalTabs: true,
  async run({page,ck}) {
    page.setDefaultTimeout(6000);
    await page.setViewportSize({width:960,height:600});
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/,async route=>{
      const url=new URL(route.request().url());
      if(url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src=JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        window.launches=[];
        export async function invoke(cmd,args) {
          if(cmd==="launch_persistent_agent") window.launches.push(args);
          const value=await original(cmd,args);
          if(cmd!=="persistent_agents" || !value) return value;
          return value.map(([id,epoch,tool,status])=>[id,window.stale?"stale":epoch,tool,
            window.legacy?null:tool?window.phase||status:window.busy?"busy":status]);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    const id=n=>page.getByTestId(n);
    const shot=async name=>{
      if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/"+name+".png",animations:"disabled"});
    };
    const refresh=state=>page.evaluate(s=>{Object.assign(window,s);window.dispatchEvent(new Event("focus"));},state);
    const launchCount=()=>page.evaluate(()=>window.launches.length);
    const create=async (name,tool)=>{
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      if(tool) await id("persistent-tool").selectOption(tool);
      await page.locator(".pi-actions .sc-send-btn").click();
      await id("host-persistent-session").filter({hasText:name}).waitFor();
    };
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tabs-by-host").click();
    await create("接口开发","codex");
    await page.locator('.tab-active [data-agent-phase="working"]').waitFor();
    ck.eq("新建只发一次",await launchCount(),1);
    await refresh({phase:"waiting"});
    await id("host-waiting").waitFor();
    await page.locator(".host-card").filter({has:id("host-waiting")}).getByTestId("host-fold").click();
    ck.eq("折叠主机仍显示等待数",await id("host-waiting").innerText(),"1");
    await shot("agent-folded");
    await id("attention-open").click();
    const waiting=page.locator(".session-picker .tm-main").filter({hasText:"等待输入"});
    ck.check("跨主机入口可定位原会话",(await waiting.innerText()).includes("接口开发"));
    await waiting.click();
    await page.locator(".host-card").filter({has:id("host-waiting")}).getByTestId("host-fold").click();
    await refresh({stale:true});
    await id("host-waiting").waitFor({state:"detached"});
    ck.eq("其他代次不举手",await id("attention-open").count(),0);
    await refresh({stale:false,phase:"done"});
    await id("host-persistent-session").filter({hasText:"本轮已完成"}).waitFor();
    await create("文档");
    ck.eq("默认只打开终端",await launchCount(),1);
    await id("persistent-enable-btn").click();
    await page.locator('[data-testid=launch-claude]:enabled').waitFor();
    await shot("agent-current");
    ck.check("小窗中启动方式与提交按钮均完整可见", await id("persistent-tool").evaluate(el=>{
      const box=el.getBoundingClientRect(), footer=document.querySelector(".pi-actions").getBoundingClientRect();
      return box.bottom <= footer.top && footer.bottom <= innerHeight && el.contains(document.elementFromPoint(box.x+12,box.y+10));
    }));
    ck.check("小窗不横向溢出",await page.locator(".pi-body").evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await refresh({busy:true});
    await page.locator('[data-testid=launch-claude]:disabled').waitFor();
    ck.eq("忙碌时不再发送",await launchCount(),1);
    await refresh({busy:false,legacy:true});
    await id("launch-claude").waitFor({state:"detached"});
    ck.eq("旧助手保留普通终端",await id("persistent-tool").count(),0);
    await refresh({legacy:false});
    await page.locator('[data-testid=launch-claude]:enabled').click();
    await page.locator('.tab-active [data-kind=claude]').waitFor();
    ck.eq("现有终端只启动一次",await launchCount(),2);
    ck.eq("仅发送固定工具名和会话标识",await page.evaluate(()=>Object.keys(window.launches[1]).sort().join(",")),"epoch,remoteId,sid,tool");
    await id("persistent-enable-btn").click();
    await page.locator(".pi-row").filter({hasText:"接口开发"}).getByTestId("persistent-detach").click();
    await page.getByRole("button",{name:"分离会话",exact:true}).click();
    await refresh({phase:"waiting"});
    await id("attention-open").click();
    await id("waiting-reattach").waitFor();
    ck.check("分离会话仍在等待关注中",(await id("waiting-reattach").innerText()).includes("接口开发"));
    await id("waiting-reattach").click();
    await page.locator(".tab-active").filter({hasText:"接口开发"}).locator('[data-agent-phase=waiting]').waitFor();
    ck.eq("接回只恢复状态，不重复启动",await launchCount(),2);
  }
};
