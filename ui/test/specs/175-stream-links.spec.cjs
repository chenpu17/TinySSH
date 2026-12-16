module.exports = {
  title:"流式正文的路径、链接、选区与主题对比度",
  async run({page,ck}) {
    page.setDefaultTimeout(5000);
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.setViewportSize({width:1160,height:720});
    const shot=async name=>{
      if(!process.env.TINYSSH_UI_SHOTS)return;
      await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/"+name+".png",animations:"disabled"});
    };
    const id=name=>page.getByTestId(name);
    await shot("welcome");
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    await id("console-mode-toggle").waitFor();
    const longPath="/mnt/sfs/研发工程/"+ "终端测试目录/".repeat(11)+"环境配置.json";
    await page.evaluate(longPath=>{
      const output="  0% /run/lock\n  1% /run/user/0\n 71% /mnt/sfs\n 86% /mnt/sfs/terminal\n 86% /mnt/sfs/terminal/logs\n  0% /tmp/evalcache\nhttps://example.org/docs";
      const now=new Date().toISOString();
      localStorage.setItem("ui.v2.blocksExtra:s-demo-0001",JSON.stringify([{
        start:now,end:now,command:"df -h",exit_code:0,source:"human",output:longPath+":42:3\n"+output,output_truncated:false
      }]));
    },longPath);
    await id("console-mode-toggle").click();
    const path=page.locator('[data-path="/mnt/sfs/terminal"]');
    const url=page.getByRole("link",{name:"https://example.org/docs",exact:true});
    await path.waitFor();
    const long=page.locator('[data-path="'+longPath+'"]');
    ck.eq("中文路径保留行列号且定位目标不含行列号",await long.textContent(),longPath+":42:3");
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await long.scrollIntoViewIfNeeded();
    await shot("long-path");
    ck.check("125% 字号下中文长路径自然换行且没有横向溢出",await long.evaluate(el=>{
      const pre=el.closest(".sc-pre");
      return el.getClientRects().length>1 && pre.scrollWidth<=pre.clientWidth+1 && document.documentElement.scrollWidth<=innerWidth;
    }));
    await page.setViewportSize({width:1160,height:720});
    await page.evaluate(()=>document.documentElement.style.removeProperty("--ui-font-scale"));
    await url.scrollIntoViewIfNeeded();
    await page.mouse.move(3,3);
    await shot("carbon-light");
    await id("cycle-appearance").click();
    await page.waitForFunction(()=>document.documentElement.dataset.chrome==="dark");
    await page.waitForTimeout(350);
    await page.mouse.move(3,3);
    await shot("carbon-dark");
    await page.evaluate(()=>document.documentElement.dataset.theme="quiet-forest");
    // 用实际渲染的元素核对颜色。Canvas 解析 color-mix 以及半透明底色。
    const checkTheme = async (link,state) => {
      const ratios = await link.evaluate(async (el,state)=>{
        const {PALETTES}=await import("/src/app-data.ts");
        const root=document.documentElement;
        const initial={theme:root.dataset.theme,chrome:root.dataset.chrome};
        const ctx=document.createElement("canvas").getContext("2d",{willReadFrequently:true});
        const lum=(...colors)=>{
          ctx.clearRect(0,0,1,1);
          for(const color of colors){ctx.fillStyle=color;ctx.fillRect(0,0,1,1);}
          const [r,g,b]=[...ctx.getImageData(0,0,1,1).data].map(n=>n/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
          return .2126*r+.7152*g+.0722*b+.05;
        };
        const rows=[];
        for(const {id} of PALETTES)for(const chrome of ["light","dark"]){
          Object.assign(root.dataset,{theme:id,chrome});
          const s=getComputedStyle(el,state==="selection"?"::selection":null);
          const bg=getComputedStyle(el.closest(".sc-root")).backgroundColor;
          const ink=lum(bg,s.backgroundColor,s.color);
          const surface=lum(bg,s.backgroundColor);
          rows.push({id,chrome,ratio:Math.max(ink,surface)/Math.min(ink,surface)});
        }
        Object.assign(root.dataset,initial);
        return rows;
      },state);
      ck.check(state+" 38 种外观的实际文字对比度 ≥ 4.5",ratios.length===38 && ratios.every(r=>r.ratio>=4.5),
        JSON.stringify(ratios.sort((a,b)=>a.ratio-b.ratio)[0]));
    };
    await checkTheme(path,"path");
    await checkTheme(url,"url");
    await checkTheme(path,"selection");
    await path.hover();
    await checkTheme(path,"path-hover");
    await shot("forest-hover");
    const measure=el=> {
      const s=getComputedStyle(el);
      return [s.backgroundColor,s.color,s.boxShadow,s.userSelect];
    };
    ck.check("悬停路径没有按钮投影",(await path.evaluate(measure))[2]==="none",JSON.stringify(await path.evaluate(measure)));
    const b=await path.boundingBox();
    await page.mouse.move(b.x+2,b.y+b.height/2);
    await page.mouse.down();
    await page.mouse.move(b.x+b.width-2,b.y+b.height/2,{steps:10});
    await page.mouse.up();
    await shot("forest-selection");
    ck.eq("可从路径内部拖选完整路径",await page.evaluate(()=>String(getSelection())),"/mnt/sfs/terminal");
    ck.check("拖选不打开文件面板",!await id("sftp-crumbs").isVisible() && !await id("tp-title").isVisible());
    await page.evaluate(()=>getSelection().removeAllRanges());
    await url.hover();
    await shot("forest-url");
    await checkTheme(url,"url-hover");
    await page.evaluate(()=>{window.opened=[];window.open=target=>window.opened.push(target);});
    const u=await url.boundingBox();
    await page.mouse.move(u.x+2,u.y+u.height/2);
    await page.mouse.down();
    await page.mouse.move(u.x+u.width-2,u.y+u.height/2,{steps:10});
    await page.mouse.up();
    ck.eq("网址可拖选",await page.evaluate(()=>String(getSelection())),"https://example.org/docs");
    await page.evaluate(()=>getSelection().removeAllRanges());
    await page.mouse.move(2,2);
    ck.eq("拖选网址不跳转",await page.evaluate(()=>window.opened.length),0);
    await url.click();
    ck.eq("单击一次仅打开原网址一次",await page.evaluate(()=>window.opened.join()),"https://example.org/docs");
    await url.focus();
    await page.keyboard.press("Enter");
    ck.eq("键盘打开网址一次",await page.evaluate(()=>window.opened.length),2);
    await page.keyboard.press("Shift+Tab");
    ck.check("键盘可返回路径",await page.locator('[data-path="/tmp/evalcache"]').evaluate(el=>el===document.activeElement && el.matches(":focus-visible")));
    await shot("forest-focus");
    await page.keyboard.press("Enter");
    await id("sftp-crumbs").waitFor();
    ck.check("键盘可打开 SFTP",await id("sftp-crumbs").isVisible());
  }
};
