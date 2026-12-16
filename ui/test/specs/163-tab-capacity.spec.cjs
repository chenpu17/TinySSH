module.exports={
  title:"30 个标签切换与焦点采样",
  async run({page,ck}, startProfile, byHost=false){
    await page.setViewportSize({width:1100,height:700});
    const tabs=page.locator(".tabbar .tab");
    const local=page.locator(".host-card").filter({hasText:"本机"}).first();
    if (byHost) {
      await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
      await page.locator('.tab-active[data-sid="s-demo-0001"]').waitFor({timeout:5000});
      ck.eq("只展示 prod-1 的初始会话",await tabs.count(),1);
    }
    const n=await tabs.count();
    for(let i=n;i<30;i++){
      if (byHost) await page.getByTestId("host-new-session").click({timeout:4000});
      else {
        await local.hover();
        await local.locator(".host-connect-btn").click({timeout:4000});
      }
      await tabs.nth(i).waitFor({timeout:5000});
    }
    const sessions=()=>page.evaluate(async()=>
      (await window.__demoInvoke("list_sessions",{})).map(s=>s.id).sort());
    const before=await sessions();
    // 按主机模式的另一台主机上还应保留一条未展示的连接。
    ck.eq("初始会话总数",before.length,byHost?31:30);
    const finishProfile = await startProfile?.(page);
    const stats=await page.evaluate(async profiling=>{
      const steps=[];
      const frame=()=>new Promise(r=>requestAnimationFrame(r));
      const ids=[...document.querySelectorAll(".tabbar .tab")].map(el=>el.dataset.sid);
      for(let i=0;i<60;i++){
        if(profiling && i===30) performance.mark("tabs.sample.start");
        const sid=ids[i*7%30];
        const target=document.querySelector('.tab[data-sid="'+sid+'"]');
        const start=performance.now();
        target.click();
        do {
          await frame();
          if(performance.now()-start>2000) throw Error("切换超时 "+i);
        } while(document.querySelector(".tab-active")?.dataset.sid!==sid ||
          document.querySelector(".term-session.active")?.dataset.sid!==sid ||
          document.activeElement!==document.querySelector(".term-session.active .xterm-helper-textarea"));
        steps.push(performance.now()-start);
      }
      if(profiling) performance.mark("tabs.sample.end");
      const sorted=steps.slice(30).sort((a,b)=>a-b);
      return {ids:new Set(ids).size,p95:sorted[28],max:sorted[29],n:steps.length,steps};
    }, Boolean(finishProfile)).finally(() => finishProfile?.());
    const {steps, ...summary} = stats;
    ck.eq("30 个独立标签",stats.ids,30);
    ck.check("60 次切换均聚焦目标",stats.n===60,JSON.stringify(summary));
    ck.eq("切换期间不增删或替换连接",JSON.stringify(await sessions()),JSON.stringify(before));
    return { ...summary, steps };
  }
};
