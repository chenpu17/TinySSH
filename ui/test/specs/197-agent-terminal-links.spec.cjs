// agy 等工具在经典终端直接绘制文字。用真实 xterm 单元格与鼠标事件覆盖两条链接路径。
module.exports = {
  title: "经典终端单击 Markdown 与图片，OSC 8 保留实际文件目标",
  async run({page, ck}) {
    page.setDefaultTimeout(4500);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as orig} from ${src};
        window.reads=[]; window.keys=[]; window.opened=[];
        window.open=x=>window.opened.push(x);
        export async function invoke(cmd,args){
          if(cmd==="session_cwd" && "auditCwd" in window) return window.auditCwd;
          if(cmd==="preview_file") window.reads.push(args);
          if(cmd==="send_keys") window.keys.push(args);
          return orig(cmd,args);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    const id = x=>page.getByTestId(x);
    const close=async()=>{
      await id("preview-close").click();
      await id("agent-preview").waitFor({state:"hidden"});
    };
    const reads=()=>page.evaluate(()=>window.reads);
    const osc=(uri,label)=>"\x1b]8;;"+uri+"\x1b\\"+label+"\x1b]8;;\x1b\\";
    const render=async(line, label)=>{
      await page.mouse.move(1,1);
      const pt = await page.evaluate(async ([line,label])=>{
        const term=window.__t_terms.get(document.querySelector(".tab-active").dataset.sid);
        await new Promise(done=>term.write("\r\n"+line+"\r\n",done));
        const b=term.buffer.active;
        const y=b.cursorY-1;
        const row=b.getLine(b.baseY+y);
        let x=0;
        while(x<term.cols && !row.translateToString(true,x).startsWith(label)) x++;
        if(x===term.cols) throw Error("fixture not found");
        const r=term.element.querySelector(".xterm-screen").getBoundingClientRect();
        const cell=term._core._renderService.dimensions.css.cell;
        return {x:r.left+(x+1.5)*cell.width,y:r.top+(y+.5)*cell.height};
      },[line,label]);
      await page.mouse.move(pt.x,pt.y);
      await page.waitForTimeout(180);
      return pt;
    };
    const click=pt=>page.mouse.click(pt.x,pt.y);
    await id("console-mode-toggle").waitFor();
    const plain=await render("看 \x1b[4;36mAGENTS.md\x1b[0m 里的实测","AGENTS.md");
    ck.eq("悬停不读文件",(await reads()).length,0);
    await click(plain);
    await id("preview-markdown").waitFor();
    ck.eq("中文上下文的单击用当前会话目录",(await reads()).at(-1).path,"/var/log/nginx/AGENTS.md");
    await close();
    await page.evaluate(()=>{window.auditCwd="/srv/after-cd"});
    await click(await render("看 AGENTS.md","AGENTS.md"));
    await id("preview-markdown").waitFor();
    ck.eq("切目录后立即单击使用新目录",(await reads()).at(-1).path,"/srv/after-cd/AGENTS.md");
    await close();
    const beforeMissing=(await reads()).length;
    await page.evaluate(()=>{window.auditCwd=null});
    await click(await render("看 AGENTS.md","AGENTS.md"));
    await id("agent-preview").getByText(/无法确认目录/).first().waitFor();
    ck.eq("目录未知时不回退旧目录",(await reads()).length,beforeMissing);
    await close();
    await page.evaluate(()=>{delete window.auditCwd});
    const target="file:///srv/other%20project/AGENTS.md";
    const linked=await render("看 "+osc(target,"AGENTS.md")+" 里的实测","AGENTS.md");
    await click(linked);
    await id("preview-markdown").waitFor();
    ck.eq("真实链接优先于同名文本",(await reads()).at(-1).path,"/srv/other project/AGENTS.md");
    await close();
    await click(await render("结果 "+osc("file:///tmp/test.png","查看图片"),"查看图片"));
    await id("preview-image").waitFor();
    ck.eq("图片标签使用嵌入目标",(await reads()).at(-1).path,"/tmp/test.png");
    await close();
    await click(await render("输出 screenshots/result.png","screenshots"));
    await id("preview-image").waitFor();
    ck.eq("相对图片单击预览",(await reads()).at(-1).path,"/var/log/nginx/screenshots/result.png");
    await close();
    // 开发环境的 React StrictMode 会复跑挂载 effect，按点击前后增量核对。
    const count=(await reads()).length;
    for (const uri of ["file://other-host/tmp/file.md","custom://host/something","https://example.org/"]) {
      await click(await render(osc(uri,"AGENTS.md"),"AGENTS.md"));
    }
    ck.eq("未知协议、异地主机和伪装链接不读文件",(await reads()).length,count);
    ck.eq("未启动外部浏览器",await page.evaluate(()=>window.opened.length),0);
    const tui=await render("\x1b[?1049h\x1b[H\x1b[?1000h\x1b[?1006h看 "+osc("file:///app/docs/work.md","AGENTS.md")+" 的实测","AGENTS.md");
    await click(tui);
    await id("preview-markdown").waitFor();
    ck.eq("开启鼠标上报的备用屏仍能预览",(await reads()).at(-1).path,"/app/docs/work.md");
    await close();
    ck.eq("未发送终端输入",await page.evaluate(()=>window.keys.length),0);
  },
};
