module.exports = {
  title:"新装按主机管理标签、宽列和主屏 top 交接",
  async run({page,ck}) {
    page.setDefaultTimeout(5000);
    const id=name=>page.getByTestId(name);
    const sid="s-demo-0001";
    const tab=page.locator(".tabbar .tab");
    await page.setViewportSize({width:960,height:600});
    await id("tabs-by-host").waitFor();
    ck.eq("未设置偏好时默认按主机",await id("tabs-by-host").getAttribute("aria-pressed"),"true");
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    await page.waitForFunction(s=>document.querySelector(".tab-active")?.dataset.sid===s,sid);
    ck.eq("只看到该主机标签",await tab.count(),1);
    ck.eq("默认字号",await page.evaluate(s=>window.__t_terms.get(s).options.fontSize,sid),13);
    for(let i=1;i<=5;i++){
      await id("host-new-session").click();
      await tab.nth(i).waitFor();
    }
    await tab.nth(2).click();
    const chosen=await tab.nth(2).getAttribute("data-sid");
    await page.locator(".host-card-main").filter({hasText:"staging-1"}).first().click();
    await id("host-context").filter({hasText:"staging-1"}).waitFor();
    ck.eq("切换主机收起原主机标签",await tab.count(),1);
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    await page.waitForFunction(s=>document.querySelector(".tab-active")?.dataset.sid===s,chosen);
    ck.eq("恢复该主机上次选中的标签",await tab.count(),6);
    const visible=()=>tab.evaluateAll(tabs=>{
      const bar=tabs[0].parentElement.getBoundingClientRect();
      return tabs.filter(t=>{
        const r=t.getBoundingClientRect();
        return r.left>=bar.left-1 && r.right<=bar.right+1;
      }).length;
    });
    const shot=async name=>{
      if(!process.env.TINYSSH_UI_SHOTS)return;
      await page.locator(".toast.ok").filter({hasText:"已连接 prod-1"}).first().waitFor({state:"hidden"});
      await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/"+name+".png",animations:"disabled"});
    };
    await tab.first().click();
    await page.mouse.move(380,240);
    await page.waitForTimeout(350);
    ck.check("最小窗口至少完整容纳四个同机标签",await visible()>=4);
    ck.check("同主机成功提示不堆叠",await page.locator(".toast.ok").filter({hasText:"已连接 prod-1"}).count()<=1);
    await shot("tabs");
    await page.locator(".session-toolbar .st-more").click();
    await id("tools-search").click();
    await page.locator(".term-search input").waitFor();
    await page.keyboard.press("Escape");
    await page.setViewportSize({width:1280,height:750});
    await id("cycle-appearance").click();
    await page.waitForFunction(()=>document.documentElement.dataset.chrome==="dark");
    await page.evaluate(()=>{
      document.documentElement.style.setProperty("--ui-font-scale","1.25");
    });
    await page.waitForTimeout(350);
    ck.eq("125% 大字下 1280 宽度完整容纳六个标签",await visible(),6);
    await shot("tabs-dark");
    await page.locator(".tab-all").click();
    await id("session-filter").fill("staging-1");
    await id("session-filter").press("Enter");
    await id("host-context").filter({hasText:"staging-1"}).waitFor();
    ck.eq("跨主机搜索同时切换标签范围",await tab.count(),1);
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    await page.setViewportSize({width:960,height:600});
    await id("cycle-appearance").click();
    await page.waitForFunction(()=>document.documentElement.dataset.chrome==="light");
    await page.evaluate(()=>{
      document.documentElement.style.removeProperty("--ui-font-scale");
    });
    await tab.first().click();
    await page.waitForFunction(s=>document.querySelector(".tab-active")?.dataset.sid===s,sid);
    await page.evaluate(s=>{
      const key="ui.v2.blocksExtra:"+s;
      const start=new Date().toISOString();
      window.block=(running,finished=false)=>{
        const row={command:running?"top":"ls",source:"human",start,end:finished||!running?start:null,
          exit_code:finished||!running?0:null,output_truncated:false,interactive_screen:running,
          output:running?"":"audit214    go       partial.log    snapshots   "+"folder ".repeat(18)+"\naudit215    kind-3a  partial.sh     workspace"};
        if(!running)row.output_ansi=row.output.replace("audit214","\x1b[34maudit214\x1b[0m");
        localStorage.setItem(key,JSON.stringify([row]));
        return new Promise(done=>window.__t_terms.get(s).write(running&&!finished?"\x1b]133;C\x07":"\x1b]133;D;0\x07",done));
      };
      return window.block(false);
    },sid);
    await id("console-mode-toggle").click();
    const pre=page.locator(".sc-pre").last();
    await pre.filter({hasText:"audit214"}).waitFor();
    ck.check("列不折行，横滚只在输出内",await pre.evaluate(el=>el.scrollWidth>el.clientWidth &&
      el.offsetHeight<=Math.ceil(parseFloat(getComputedStyle(el).lineHeight)*2)+1 && document.documentElement.scrollWidth<=innerWidth));
    ck.eq("目录沿用终端蓝色",await pre.locator(".sc-fg-blue").textContent(),"audit214");
    await shot("stream");
    await page.evaluate(()=>window.block(true));
    await id("stream-console").waitFor({state:"hidden"});
    ck.check("主屏 top 获得键盘焦点",await page.evaluate(()=>document.activeElement===document.querySelector(".term-session.active .xterm-helper-textarea")));
    await page.evaluate(()=>window.block(true,true));
    await id("stream-composer-input").waitFor();
    ck.check("退出后恢复流式历史",await id("stream-turn-card").last().getByText("全屏交互已结束").isVisible());
    await page.evaluate(()=>localStorage.setItem("ui.v2.terminal.font_size","16"));
    await id("tabs-global").click();
    await page.reload({waitUntil:"networkidle"});
    await tab.first().click();
    await page.waitForFunction(s=>window.__t_terms?.get(s),sid);
    ck.eq("保留自选字号",await page.evaluate(s=>window.__t_terms.get(s).options.fontSize,sid),16);
    ck.eq("保留主动选择的全局布局",await id("tabs-global").getAttribute("aria-pressed"),"true");
  }
};
