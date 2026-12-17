module.exports = {
  title: "远端截图确认与投递、跨主机提醒和公钥复制",
  async run({ page, ck }) {
    page.setDefaultTimeout(4500);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        window.calls = [];
        export async function invoke(cmd,args) {
          if (["upload_clipboard_png","remove_clipboard_png","send_keys"].includes(cmd)) {
            window.calls.push({cmd,...args});
            if (cmd==="send_keys") return;
            if (window.lostUpload && cmd==="upload_clipboard_png")
              throw {kind:"io", message:"timeout，临时目录清理未确认，请检查 /tmp/tinyssh-test"};
            if (window.badPath && cmd==="upload_clipboard_png") return window.badPath;
            if (window.hold && cmd==="upload_clipboard_png") await new Promise(r => window.releaseUpload = r);
          }
          return original(cmd,args);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    const id = name => page.getByTestId(name);
    const sid = "s-demo-0001";
    const tab = s => page.locator('.tab[data-sid="'+s+'"]');
    await tab(sid).click();
    const paste = () => page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      const file = await new Promise(r => canvas.toBlob(r));
      const data = new DataTransfer();
      data.items.add(new File([file],"private.png",{type:"image/png"}));
      document.activeElement.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
    });
    const dialog = id("clip-image");
    const confirm = id("clip-upload");
    const calls = cmd => page.evaluate(cmd => window.calls.filter(x => x.cmd === cmd),cmd);
    await page.evaluate(() => window.__t_terms.get("s-demo-0001").focus());
    await paste();
    await dialog.waitFor();
    ck.check("显示目标和尺寸，最小窗口可见", (await dialog.innerText()).includes("prod-1") &&
      (await dialog.innerText()).includes("300 × 150") && await confirm.evaluate(el => el.getBoundingClientRect().bottom < innerHeight));
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"detached"});
    ck.eq("取消时未上传",(await calls("upload_clipboard_png")).length,0);
    await page.evaluate(() => window.__t_terms.get("s-demo-0001").focus());
    await paste();
    await confirm.click();
    await dialog.waitFor({state:"detached"});
    const sent = await calls("send_keys");
    ck.check("经典终端只插入安全路径，不带回车",sent.length===1 && sent[0].sid===sid && /^\/tmp\/tinyssh-[a-f0-9]{32}\/[a-f0-9]{32}\.png$/.test(sent[0].keys));
    const rejectRemoval = (sid,path) => page.evaluate(async args=>{
      try { await window.__demoInvoke("remove_clipboard_png",args); return false; }
      catch { return true; }
    }, {sid,path});
    ck.check("其他会话无权撤回",await rejectRemoval("s-demo-0002", sent[0].keys));
    await tab("s-demo-0002").click();
    const beforeUndo=(await calls("remove_clipboard_png")).length;
    await page.getByText("删除远端图片",{exact:true}).click();
    ck.eq("切换主机后撤回仍绑定原会话",(await calls("remove_clipboard_png"))[beforeUndo].sid,sid);
    await tab(sid).click();
    ck.eq("可删除刚上传的同一文件",(await calls("remove_clipboard_png"))[beforeUndo].path,sent[0].keys);
    await page.locator(".toast.ok").filter({hasText:"远端图片已删除"}).waitFor();
    ck.check("已撤回的路径不可重用",await rejectRemoval(sid,sent[0].keys));
    await page.evaluate(path => window.badPath=path+"\n",sent[0].keys);
    await page.evaluate(() => window.__t_terms.get("s-demo-0001").focus());
    await paste();
    await confirm.click();
    await dialog.waitFor({state:"detached"});
    ck.eq("路径带换行时阻止插入",(await calls("send_keys")).length,1);
    await page.evaluate(()=>{
      delete window.badPath;
      window.lostUpload=true;
      window.__t_terms.get("s-demo-0001").focus();
    });
    await paste();
    await confirm.click();
    await dialog.waitFor({state:"detached"});
    const notice=page.locator(".toast").filter({hasText:"/tmp/tinyssh-test"});
    await notice.waitFor();
    ck.check("上传超时保留原主机和待检查目录",(await notice.innerText()).includes("prod-1"));
    ck.eq("上传中断不投递路径",(await calls("send_keys")).length,1);
    await notice.locator(".toast-x").click();
    await page.evaluate(()=>delete window.lostUpload);
    await id("console-mode-toggle").click();
    const input = id("stream-composer-input");
    await input.fill("inspect OLD --test");
    await input.evaluate(el => el.setSelectionRange(8,11));
    await paste();
    await confirm.click();
    await dialog.waitFor({state:"detached"});
    ck.check("仅替换草稿选区",/^inspect \/tmp\/tinyssh-[a-f0-9]{32}\/[a-f0-9]{32}\.png --test$/.test(await input.inputValue()));
    ck.eq("未提交草稿",(await calls("send_keys")).length,1);
    await input.focus();
    await paste();
    const beforeBlur=(await calls("remove_clipboard_png")).length;
    await page.evaluate(()=>window.hold=true);
    await confirm.click();
    await page.waitForFunction(()=>window.releaseUpload);
    await page.evaluate(()=>{window.dispatchEvent(new Event("blur"));window.releaseUpload();});
    await dialog.waitFor({state:"detached"});
    ck.eq("上传时切走则清除未用文件",(await calls("remove_clipboard_png")).length,beforeBlur+1);
    ck.eq("无额外按键",(await calls("send_keys")).length,1);
    await page.evaluate(()=>{
      window.hold=false;
      localStorage.setItem("ui.v2.blocksExtra:s-demo-0001",JSON.stringify([{
        command:"cat", start:new Date().toISOString(),end:null,exit_code:null,source:"human",output:"",output_truncated:false
      }]));
      window.__t_terms.get("s-demo-0001").write("\x1b]133;C\x07");
    });
    const live=id("stream-live-input");
    await live.focus();
    await paste();
    await confirm.click();
    await dialog.waitFor({state:"detached"});
    const liveSent=await calls("send_keys");
    ck.check("运行中交互只向原进程粘贴路径",liveSent.length===2 && /^\/tmp\/tinyssh-[a-f0-9]{32}\/[a-f0-9]{32}\.png$/.test(liveSent[1].keys));
    await live.focus();
    await paste();
    await dialog.waitFor();
    const count=(await calls("upload_clipboard_png")).length;
    await page.evaluate(()=>new Promise(resolve=>{
      localStorage.removeItem("ui.v2.blocksExtra:s-demo-0001");
      window.__t_terms.get("s-demo-0001").write("\x1b]133;D;0\x07",resolve);
    }));
    await confirm.click();
    await dialog.waitFor({state:"detached"});
    ck.eq("确认前命令结束则阻止上传",(await calls("upload_clipboard_png")).length,count);
    ck.eq("不向下一条提示符输入",(await calls("send_keys")).length,2);
    await id("console-mode-toggle").click();
    await tab("s-demo-0002").click();
    await id("tabs-by-host").click();
    const send = text => page.evaluate(text => new Promise(r=>window.__t_terms.get("s-demo-0001").write(text,r)),text);
    await send("\x1b]133;C\x07\x1b]133;D;0\x07");
    ck.eq("短任务不打扰",await id("attention-open").count(),0);
    await send("\x1b]133;C\x07");
    await page.evaluate(()=>{const now = performance.now.bind(performance); performance.now=()=>now()+31000;});
    await send("\x1b]133;D;0\x07\x1b]133;A\x07");
    await id("attention-open").click();
    const rows = page.locator(".session-picker .tm-row");
    ck.eq("跨主机仅展示待关注项",await rows.count(),1);
    ck.check("标记长命令完成", (await rows.innerText()).includes("长命令已完成"));
    await rows.locator(".tm-main").click();
    await tab(sid).waitFor();
    await id("attention-open").waitFor({state:"detached"});
    ck.eq("点开后切换至原主机",await page.locator(".tab-active").getAttribute("data-sid"),sid);
    await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{value:{writeText:async key=>window.key=key}}));
    await page.locator(".hb-settings").click();
    await id("settings-cat-credentials").click();
    await id("cred-new").click();
    await id("cred-new-label").fill("test-key");
    await id("cred-new-gen-ed").click();
    await id("cred-new-ok").getByTestId("copy-public-key").click();
    await page.waitForFunction(()=>window.key);
    ck.eq("仅复制 OpenSSH 公钥",await page.evaluate(()=>window.key),"ssh-ed25519 DEMO_PUBLIC_KEY");
  },
};
