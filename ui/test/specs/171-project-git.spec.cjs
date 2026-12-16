module.exports = {
  title:"Git 变更只按需读取，工作树需要确认且不自动重试",
  async run({page,ck}) {
    page.setDefaultTimeout(7000);
    await page.setViewportSize({width:960,height:600});
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route=>{
      const url=new URL(route.request().url());
      if(url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src=JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:
        'export * from '+src+'; import {invoke as orig} from '+src+';'+
        'window.calls=[]; export async function invoke(cmd,args){'+
        ' if(cmd==="project_git"){const action=args.request.action;window.calls.push([args.sid,action]);'+
        ' if(action.kind==="diff" && action.staged && window.slow) await window.slow;'+
        ' if(action.kind==="create" && window.fail) throw new Error("demo-unknown");}'+
        ' return orig(cmd,args);}'});
    });
    await page.reload({waitUntil:"networkidle"});
    const id=s=>page.getByTestId(s);
    const calls=()=>page.evaluate(()=>window.calls);
    const shots=async name=>{
      if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/"+name+".png",animations:"disabled"});
    };
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await page.locator(".session-toolbar .st-more").click();
    await id("tools-projects").click();
    await id("project-path").fill("/srv/Console");
    await id("project-save").click();
    ck.eq("保存不运行 Git",(await calls()).length,0);
    await id("project-git-open").click();
    await id("git-file-new").waitFor();
    ck.eq("打开只读取一次文件清单",(await calls()).length,1);
    ck.check("未跟踪只列名称",await id("git-file-new").isDisabled());
    await id("git-file-index").click();
    await id("git-patch").waitFor();
    ck.check("已暂存内容单独显示",(await id("git-patch").innerText()).includes("1000"));
    await page.evaluate(()=>{window.slow=new Promise(done=>{window.release=done;});});
    await id("git-file-index").click();
    await page.waitForFunction(()=>window.calls.length===3);
    await id("git-file-working").first().click();
    await id("git-patch").waitFor();
    await page.evaluate(()=>window.release());
    ck.check("迟到的暂存差异不覆盖当前内容",(await id("git-patch").innerText()).includes("3000"));
    ck.check("差异可以选取",await id("git-patch").evaluate(e=>getComputedStyle(e).userSelect==="text"));
    ck.check("最小窗口大字号下操作可见",await id("project-panel").evaluate(e=>{
      const rect=e.getBoundingClientRect();
      return rect.bottom<=innerHeight && e.scrollWidth<=e.clientWidth+1 && e.scrollHeight<=e.clientHeight+1;
    }));
    await shots("git-changes");
    await id("git-file-working").last().click();
    await page.getByText("二进制文件，仅显示状态。").waitFor();
    ck.eq("二进制文件不显示正文",await id("git-patch").count(),0);
    await id("git-trees").click();
    await id("git-new").click();
    await id("git-branch").fill("feature/preview");
    for (const bad of ["../outside","/root","Console","a/b","a'","a;ls","a\u202e"]) {
      await id("git-folder").fill(bad);
      ck.check("目录拒绝 "+JSON.stringify(bad), await id("git-review").isDisabled());
    }
    await id("git-folder").fill("Console 2");
    for(const bad of ["--force","a/../b","a.lock","x/","-x","a;ls"]) {
      await id("git-branch").fill(bad);
      ck.check("分支拒绝 "+bad,await id("git-review").isDisabled());
    }
    await id("git-branch").fill("feature/preview");
    await id("git-review").click();
    ck.eq("核对前不写入",(await calls()).filter(c=>c[1].kind==="create").length,0);
    await shots("git-create");
    await id("git-create").click();
    await page.getByText("已创建工作树",{exact:false}).waitFor();
    const create=(await calls()).filter(c=>c[1].kind==="create");
    ck.eq("创建仅发一次",create.length,1);
    ck.check("绑定当前终端与基线",create[0][0]==="s-demo-0001" && create[0][1].base.length===40);
    ck.eq("完整目标目录",create[0][1].target,"/srv/Console 2");
    ck.eq("创建后重新读取工作树",await id("git-save-folder").count(),2);
    await id("git-new").click();
    await id("git-branch").fill("feature/another");
    await id("git-folder").fill("Console 3");
    await id("git-review").click();
    await page.evaluate(()=>window.fail=true);
    await id("git-create").click();
    await id("project-git").getByRole("alert").waitFor();
    ck.eq("结果未知不保留重复创建入口",await id("git-create").count(),0);
    await id("git-refresh").click();
    await id("git-save-folder").last().click();
    ck.eq("工作树可带入项目收藏",await id("project-path").inputValue(),"/srv/Console 2");
    ck.eq("刷新与跳转不会重发创建",(await calls()).filter(c=>c[1].kind==="create").length,2);
  }
};
