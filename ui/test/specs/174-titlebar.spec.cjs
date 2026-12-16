const {version} = require("../../package.json");
module.exports = {
  title:"桌面两种标签布局的空间、可达性、原生窗口安全区",
  globalTabs:true,
  async run({page,ck}) {
    page.setDefaultTimeout(4000);
    const id=name=>page.getByTestId(name);
    const shot=async name=>{
      if(process.env.TINYSSH_UI_SHOTS)await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/"+name+".png",animations:"disabled"});
    };
    await page.locator(".tab").first().click();
    await page.locator(".tab-active").dblclick();
    await page.locator(".tab-rename").fill("广州 · 项目集成测试环境 / 终端 01");
    await page.locator(".tab-rename").press("Enter");
    await page.evaluate(()=>document.documentElement.classList.add("native-chrome","native-mac"));
    for(const scope of ["global","by-host"]) {
      await id("tabs-"+scope).click();
      await id("cycle-appearance").click();
      await page.waitForFunction(scope=>document.documentElement.dataset.chrome===(scope==="global"?"dark":"light"),scope);
      for(const [width,scale,full] of [[960,1.25,false],[1280,1,true],[1440,1,false]]) {
        await page.setViewportSize({width,height:650});
        await page.evaluate(([scale,full])=>{
          document.documentElement.style.setProperty("--ui-font-scale",scale);
          document.querySelector(".app-shell").classList.toggle("native-fullscreen",full);
        },[scale,full]);
        await page.mouse.move(580,300);
        await page.waitForTimeout(300);
        const stats=await page.evaluate(()=>{
          const get=s=>document.querySelector(s);
          const rect=s=>get(s).getBoundingClientRect();
          const icons=[...document.querySelectorAll(".session-toolbar button,.rb-rail button")].filter(b=>b.offsetWidth);
          const hit=icons.every(el=>{
            const r=el.getBoundingClientRect();
            return r.width>=24 && r.height>=24 && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
          });
          return {dims:icons.map(el=>[el.className,el.offsetWidth,el.offsetHeight]),x:rect(".app-title").left,version:get(".ver-tag").innerText,hit,
            safe:rect(".tb-left").right<=rect(".tabbar-row").left && rect(".tabbar-row").right<=innerWidth,
            tabWidth:rect(".tabbar").width,tools:rect(".session-toolbar").width,
            modes:get(".st-modes").querySelectorAll("button").length};
        });
        ck.check(scope+" "+width+" 左对齐、控件可点击、版本完整、标签有空间",
          stats.x===(full?10:84) && stats.version==="v"+version && stats.safe && stats.hit &&
          stats.tabWidth>=120 && stats.tools<=145 && stats.modes===1,JSON.stringify(stats));
        await shot(scope+"-"+width);
      }
      const more=page.locator(".session-toolbar .st-more");
      await more.focus();
      await page.keyboard.press("Enter");
      await id("tools-search").waitFor();
      ck.check(scope+" 搜索与草稿可达",await id("draft-open").isVisible() && await id("tools-search").locator("kbd").isVisible());
      await shot(scope+"-menu");
      await page.keyboard.press("Escape");
      await id("tools-search").waitFor({state:"hidden"});
      await id("console-mode-toggle").click();
      await id("stream-console").waitFor();
      await id("console-mode-toggle").click();
      await id("stream-console").waitFor({state:"hidden"});
    }
  }
};
