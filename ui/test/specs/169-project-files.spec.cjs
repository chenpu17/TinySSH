module.exports = {
  title: "从文件面板收藏目录与复制项目相对路径",
  async run({page,ck}) {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(()=>{
      document.documentElement.style.setProperty("--ui-font-scale","1.25");
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text=>{window.copied=text;}}});
    });
    const id = s => page.getByTestId(s);
    const menu = name => page.locator('.sftp-row[data-name="'+name+'"]').click({button:"right"});
    const close = () => page.keyboard.press("Escape");
    const current = page.locator('.tab[data-sid="s-demo-0001"]');
    await current.click();
    await id("rb-files").click();
    await menu("error.log");
    ck.eq("未收藏项目时不推断基准目录",await id("sftp-menu-relative").count(),0);
    await close();
    await menu("latest");
    ck.eq("不自动解析符号链接",await id("sftp-menu-project").count(),0);
    await close();
    await menu("archive");
    await id("sftp-menu-project").click();
    ck.eq("路径来自所选目录",await id("project-path").inputValue(),"/var/log/nginx/archive");
    ck.eq("没有自动保存",await page.evaluate(()=>localStorage.getItem("ui.savedProjects.v1")),null);
    await id("project-path").fill("/var/log/nginx");
    await id("project-save").click();
    await id("project-launch").waitFor();
    await close();
    await menu("error.log");
    const relative = id("sftp-menu-relative");
    ck.eq("复制前展示路径基准",await relative.getAttribute("title"),"/var/log/nginx/ → error.log");
    ck.check("大字号下动作菜单完整可见",await relative.evaluate(el=>{
      const box=el.parentElement.getBoundingClientRect();
      return box.top>=0 && box.left>=0 && box.right<=innerWidth && box.bottom<=innerHeight;
    }));
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:process.env.TINYSSH_UI_SHOTS+"/files.png",animations:"disabled"});
    await relative.click();
    ck.eq("相对路径不包含主机和远程根目录",await page.evaluate(()=>window.copied),"error.log");
    await menu("archive");
    await id("sftp-menu-project").click();
    ck.eq("已有其他项目仍预填新目录",await id("project-path").inputValue(),"/var/log/nginx/archive");
    await id("project-save").click();
    await id("project-launch").waitFor();
    await close();
    await menu("archive");
    await id("sftp-menu-project").click();
    await id("project-launch").waitFor();
    ck.eq("同一目录打开已有收藏",await id("project-row").count(),2);
    await close();
    await page.locator('.sftp-row[data-name="archive"]').dblclick();
    await menu("access-202609.log.gz");
    await relative.click();
    ck.eq("嵌套项目采用最近一级收藏",await page.evaluate(()=>window.copied),"access-202609.log.gz");
    ck.eq("文件动作不另开终端",await current.getAttribute("aria-selected") || await current.evaluate(e=>e.classList.contains("tab-active") ? "true" : "false"),"true");
    const cases=await page.evaluate(async()=>{
      const {projectReference}=await import("/src/workspace/projects.ts");
      const projects=[{scope:"alice",path:"/srv/proj"}];
      return [projectReference(projects,"bob","/srv/proj/x"), projectReference(projects,"alice","/srv/project/x"),
        projectReference(projects,"alice","/srv/proj/../x")].every(v=>v===undefined);
    });
    ck.check("不同身份、相似前缀与上级目录拒绝引用",cases);
  }
};
