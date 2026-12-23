module.exports = {
  title:"百台主机与三十标签下的折叠搜索和焦点隔离",
  globalTabs:true,
  async run({page,ck}){
    page.setDefaultTimeout(8000);
    await page.setViewportSize({width:960,height:600});
    const id=n=>page.getByTestId(n);
    const query=page.locator(".hb-search input");
    const card=page.locator(".host-card").filter({hasText:"prod-1"}).first();
    const current=()=>page.locator(".tab-active").getAttribute("data-sid");
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    const created=await page.evaluate(async()=>{
      document.documentElement.style.setProperty("--ui-font-scale","1.25");
      const api=window.__demoInvoke;
      const existing=await api("list_hosts",{});
      let other;
      for(let i=existing.length;i<100;i++){
        const h=await api("upsert_host",{host:{id:null,name:i>=98?"region-shared":"region-"+i,
          address:"10.0.0.11",port:2200+i,username:"ops"}});
        if(i===99) other=h;
      }
      const groups=[["s-demo-0001"],[]];
      for(let i=0;i<28;i++) groups[i%2].push(await api("create_session",{hostId:i%2?other:"h-prod1"}));
      return groups;
    });
    const tabs=page.locator(".tab[data-sid]");
    await page.waitForFunction(()=>document.querySelectorAll(".tab[data-sid]").length===30);
    ck.eq("全部标签总数",await tabs.count(),30);
    ck.eq("主机总数",await page.evaluate(async()=>(await window.__demoInvoke("list_hosts",{})).length),100);
    await id("tabs-by-host").click();
    const visible=()=>tabs.evaluateAll(nodes=>nodes.map(n=>n.dataset.sid).sort().join(","));
    ck.eq("按主机显示全部同机标签",await visible(),created[0].sort().join(","));
    ck.eq("百台主机下直接列出已有的普通会话",await id("host-terminal").count(),30);
    const last = created[0].at(-1);
    await page.locator('.host-terminal[data-sid="'+last+'"]').click();
    await page.locator('.tab-active[data-sid="'+last+'"]').waitFor();
    ck.eq("侧栏点击末行不新建会话",(await page.evaluate(()=>window.__demoInvoke("list_sessions"))).length,30);
    await tabs.nth(1).click();
    ck.check("顶部切换同步定位组内高亮行", await page.locator(".host-terminal[aria-current=true]").evaluate(el=>{
      const r=el.getBoundingClientRect(),box=el.parentElement.getBoundingClientRect();
      return r.top>=box.top-1 && r.bottom<=box.bottom+1 && el.scrollWidth<=el.clientWidth+1;
    }));
    const active=await current();
    await id("host-fold-all").click();
    await query.fill("region-shared");
    await page.waitForFunction(()=>document.querySelectorAll(".host-fold").length===2);
    ck.eq("同名不同端口均能搜索",await page.locator(".host-addr").filter({hasText:/229[89]/}).count(),2);
    await page.locator(".host-card-main").filter({hasText:"2299"}).click();
    await page.waitForFunction(()=>document.querySelectorAll(".tab[data-sid]").length===14);
    ck.eq("同地址不同端口不串标签",await visible(),created[1].sort().join(","));
    await query.press("Escape");
    await card.waitFor();
    ck.eq("清空恢复折叠",await card.getByTestId("host-fold").getAttribute("aria-expanded"),"false");
    await card.locator(".host-card-main").click();
    ck.eq("返回原活动标签",await current(),active);
    await card.hover();
    ck.check("125% 字号无操作重叠",await card.evaluate(el=>{
      const boxes=[".host-name",".host-more-btn",".host-connect-btn",".host-fold"].map(s=>el.querySelector(s).getBoundingClientRect());
      return boxes.every((b,i)=>b.width>=20&&(!i||boxes[i-1].right<=b.left+1));
    }));
    await id("tabs-global").click();
    ck.eq("布局切换不丢标签",await tabs.count(),30);
  }
};
