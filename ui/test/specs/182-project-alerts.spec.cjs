module.exports = {
  title: "一键带提醒启动只对当前新标签的首条项目命令生效",
  globalTabs:true,
  async run({page,ck}) {
    page.setDefaultTimeout(5500);
    await page.setViewportSize({width:960,height:600});
    const id = key => page.getByTestId(key);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route=>{
      const url=new URL(route.request().url());
      if(url.searchParams.has("original"))return route.continue();
      url.searchParams.set("original","1");
      const src=JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src}; import {invoke as original} from ${src};
        window.launches=[];
        export async function invoke(cmd,args){
          if(cmd==="shell_capability")return {integration_present:true,prompt_ready:true,host_setting:true};
          if(cmd==="launch_workspace_project")window.launches.push(args);
          return original(cmd,args);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.waitForFunction(()=>document.querySelector(".st-path-label")?.textContent.includes("nginx"));
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await page.locator(".session-toolbar .st-tools > button").first().click();
    await id("tools-projects").click();
    await id("project-path").fill("/srv/api");
    await id("project-name").fill("API");
    await id("project-tool").selectOption("agy");
    await id("project-save").click();
    ck.eq("不会为不支持临时配置的 agy 提供无效按钮",await id("project-launch-status").count(),0);
    await id("project-edit").click();
    await id("project-tool").selectOption("claude");
    await id("project-save").click();
    await id("project-resume").check();
    const launch=id("project-launch-status");
    ck.check("大字窄窗可点击",await launch.evaluate(el=>{
      const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) && r.bottom<=innerHeight;
    }));
    await launch.click();
    await page.waitForFunction(()=>window.launches.length);
    const [{sid,project}]=await page.evaluate(()=>window.launches);
    ck.eq("原生选择器和提醒一起启动",project.action,"claude_resume_status");
    ck.eq("只投递给新终端",sid,await page.locator(".tab-active").getAttribute("data-sid"));
    const write = bytes=>page.evaluate(([s,b])=>new Promise(done=>window.__t_terms.get(s).write(b,done)),[sid,bytes]);
    const command=String.raw`builtin cd -- '/srv/api' && builtin printf '\033]7;file://localhost%s\007' "$PWD" && TINYSSH_HOOK_TTY="$(command tty)" command claude --settings '{}' --resume`;
    const start=async()=>{
      await page.evaluate(([s,c])=>localStorage.setItem("ui.v2.blocksExtra:"+s,JSON.stringify([{
        command:c,start:new Date().toISOString(),end:null,exit_code:null,source:"human",output:"",output_truncated:false
      }])),[sid,command]);
      await write("\x1b]133;C\x07");
      await page.waitForTimeout(350);
    };
    const waiting="\x1b]777;TinySSH;1;claude;waiting\x07";
    await start();
    await write(waiting);
    await page.locator('.tab-active [data-agent-phase="waiting"]').waitFor();
    ck.check("单击后自动接收当前工具提醒",true);
    await write("\x1b]133;D;0\x07\x1b]133;A\x07");
    await start();
    await write(waiting);
    ck.eq("重放相同命令不能再次授权",await page.locator('[data-agent-phase="waiting"]').count(),0);
    ck.eq("只启动一次",await page.evaluate(()=>window.launches.length),1);
  }
};
