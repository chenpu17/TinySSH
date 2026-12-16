module.exports = {
  title: "新建流式连接、生产广播确认与欢迎页首屏",
  async run({ page, ck }) {
    page.setDefaultTimeout(5500);
    const id = name => page.getByTestId(name);
    await page.setViewportSize({width:960,height:600});
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/,async route=>{
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        export async function invoke(cmd,args) {
          const value=await original(cmd,args);
          if(cmd==="list_hosts")return value.map(h=>h.id==="h-prod1"?{...h,tags:["prod"]}:h);
          if(cmd==="shell_capability" && value.host_setting) return {...value,integration_present:true};
          if(location.search.includes("resumeTest")){
            if(cmd==="list_sessions")return [];
            if(cmd==="list_persistent_refs")return [1,2,3,4].map(x=>({
              host_id:"h-prod1",session_id:"sid"+x,name:"Task "+x,session_epoch:"1",cols:80,rows:24
            }));
            if(cmd==="read_restore")return [{host_id:"h-prod1",saved_at:new Date().toISOString()}];
            if(cmd==="list_recent_hosts")return [{host_id:"h-prod1",host_name:"prod-1"}];
          }
          return value;
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("sb-broadcast").click();
    const check = page.locator('[data-testid=broadcast-row][data-sid="s-demo-0001"] input');
    await check.click();
    ck.check("生产主机默认未加入",!await check.isChecked());
    await id("broadcast-confirm-prod").click();
    ck.check("明确确认才加入",await check.isChecked());
    await check.click();
    ck.check("取消无需确认",!await check.isChecked());
    await id("broadcast-close").click();
    await page.locator(".host-card").filter({hasText:"noint-1"}).first().locator(".host-card-main").click();
    await page.locator(".hk-actions button").filter({hasText:"信任并连接"}).click();
    await page.locator(".tab-active").filter({hasText:"noint-1"}).waitFor();
    const before = await page.locator(".tab-active").getAttribute("data-sid");
    await id("console-mode-toggle").click();
    await id("shell-enable-connect").click();
    await id("stream-composer-input").waitFor();
    ck.check("另开流式连接且保留原终端",await page.locator(".tab-active").getAttribute("data-sid")!==before &&
      await page.locator('.tab[data-sid="'+before+'"]').count()===1);
    await page.evaluate(()=>localStorage.setItem("ui.ui_font_scale","1.25"));
    await page.addInitScript(()=>{
      localStorage.setItem("ui.v2.workspace",JSON.stringify({
        schema_version:1, chrome:"dark",hostbar:null,terminal:null,transfers:null,
        tabs:{v:1,saved_at:Date.now(),active:0,tabs:[{tab_id:"saved-1",title:null,split:null,
          panels:[{host_id:"h-prod1",title:"saved",tmux:null,panes:[],layout:null,zoom:null,focus:null,shell:null}]}]}
      }));
    });
    await page.goto(new URL("/?resumeTest",page.url()).href,{waitUntil:"networkidle"});
    await id("welcome-more").waitFor();
    ck.eq("欢迎页只展开两个持久会话",await id("welcome-persistent-row").count(),2);
    ck.check("两个恢复动作在同一组",await id("reconnect-last").isVisible() && await id("restore-scene").isVisible());
    const recent=page.locator('.welcome-recents[aria-label="最近连接"] button').first();
    await recent.waitFor();
    const bottom=await recent.evaluate(el=>el.getBoundingClientRect().bottom);
    ck.check("125% 首屏显示最近连接",bottom<=600,"bottom="+bottom);
    await id("welcome-more").click();
    ck.eq("展开访问全部记录",await id("welcome-persistent-row").count(),4);
  },
};
