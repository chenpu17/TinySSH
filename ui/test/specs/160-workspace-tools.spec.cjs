module.exports={
  title:"同目录打开、文本预览、编辑冲突、迁移预览、转发预设",
  async run({page,ck}){
    page.setDefaultTimeout(5500);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/,async route=>{
      const url=new URL(route.request().url());
      if(url.searchParams.has("original"))return route.continue();
      url.searchParams.set("original","1");
      const src=JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        window.calls=[];
        export async function invoke(cmd,args){
          if(cmd==="get_setting" && args.key==="ui.forwardPresets.v1" && sessionStorage.legacy)
            return sessionStorage.legacy;
          if(cmd==="set_setting" && args.key==="ui.forwardPresets.v1"){
            delete sessionStorage.legacy;
            window.savedPresets=JSON.parse(args.value);
          }
          if(cmd==="session_cwd")return window.path??"/srv/项目 1";
          if(cmd==="shell_capability")return {prompt_ready:true,integration_present:true,host_setting:true};
          if(["enter_workspace_dir","start_forward","connection_archive","remote_editor"].includes(cmd))
            window.calls.push([cmd,args.sid,args.op??args.mode,args.path,args.token]);
          if(cmd==="remote_editor" && args.op==="preview" && window.noEdit)
            return {text:"read only",token:"snapshot",editable:false};
          if(cmd==="remote_editor" && args.op==="sync"){
            if(!window.pending){window.pending=true;return {pending:true};}
            throw {kind:"io", message:"conflict: timeout，请核对 /srv/project/.tinyssh-test.orig"};
          }
          if(cmd==="remote_editor" && args.op==="stop")return {kept:true};
          if(cmd==="reveal_path"){window.revealed=args.path;return;}
          return original(cmd,args);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    const id=n=>page.getByTestId(n);
    const calls=cmd=>page.evaluate(c=>window.calls.filter(r=>r[0]===c),cmd);
    const orig="s-demo-0001";
    const first=page.locator('.tab[data-sid="'+orig+'"]');
    await first.click();
    await id("rb-files").click();
    await page.evaluate(()=>window.noEdit=true);
    await page.locator('.sftp-row[data-name="error.log"]').click({button:"right"});
    await id("sftp-menu-preview").click();
    await id("remote-preview").getByText("read only").waitFor();
    ck.eq("无原子替换能力仅可预览",await id("edit-start").count(),0);
    await page.keyboard.press("Escape");
    await id("remote-preview").waitFor({state:"detached"});
    await page.evaluate(()=>window.noEdit=false);
    await page.locator('.sftp-row[data-name="error.log"]').click({button:"right"});
    await id("sftp-menu-preview").click();
    await id("remote-preview").waitFor();
    ck.eq("预览不启动编辑器",(await calls("remote_editor")).length,2);
    await id("edit-start").click();
    await id("edit-status").getByText(/等待回写/).waitFor();
    ck.check("待回写时不显示成功",!(await id("edit-status").innerText()).includes("已回写远端"));
    await id("edit-status").getByText(/回写已暂停/).waitFor();
    ck.check("超时也能核对原件路径",(await id("edit-status").innerText()).includes("/srv/project/.tinyssh-test.orig"));
    await page.waitForTimeout(1300);
    ck.eq("失败只尝试一次",(await calls("remote_editor")).length,5);
    ck.check("冲突后可定位本机副本",await id("edit-reveal").isVisible());
    await id("edit-retry").click();
    await id("edit-retry").waitFor({state:"hidden"});
    const retried=(await calls("remote_editor")).at(-1);
    ck.check("仅由用户重试并携带原令牌",retried[2]==="retry" && retried[4]==="edit");
    await id("edit-status").getByText(/回写已暂停/).waitFor();
    ck.check("重试仍有冲突时不覆盖",await id("edit-reveal").isVisible());
    await id("edit-stop").click();
    await id("edit-status").waitFor({state:"detached"});
    await page.locator(".toast").filter({hasText:"未同步的副本"}).getByTestId("toast-action").click();
    ck.eq("结束后仍可找回原副本",await page.evaluate(()=>window.revealed),"/demo/document.txt");
    await id("rb-forwards").first().click();
    const inputs=page.locator(".task-panel input");
    await inputs.nth(1).fill("8093");
    await inputs.nth(2).fill("example.internal");
    await inputs.nth(3).fill("80");
    await page.getByText("启动转发",{exact:true}).click();
    await id("preset-save").click();
    ck.check("默认不自启",!await id("preset-auto").isChecked());
    await id("preset-start").click();
    await page.waitForTimeout(250);
    ck.eq("重复启动不占用第二个端口",(await calls("start_forward")).length,1);
    await id("preset-auto").check();
    await page.getByText("停止",{exact:true}).click();
    await page.locator(".fwd-row").waitFor({state:"detached"});
    await id("rb-forwards").first().click();
    const here=async (btn="tab-here")=>{
      await first.click({button:"right"});
      await id(btn).click();
    };
    await page.evaluate(()=>window.path="/tmp/dir\nother");
    await here();
    await page.waitForTimeout(300);
    ck.eq("不可信目录不进入新终端",(await calls("enter_workspace_dir")).length,0);
    await page.evaluate(()=>delete window.path);
    await here();
    await page.waitForFunction(()=>window.calls.some(c=>c[0]==="enter_workspace_dir"));
    const [row]=await calls("enter_workspace_dir");
    ck.check("新标签继承原目录，目标会话独立",row[1]!==orig&&row[3]==="/srv/项目 1");
    await page.waitForFunction(()=>window.calls.filter(c=>c[0]==="start_forward").length===2);
    ck.eq("自动启动目标是新会话",(await calls("start_forward"))[1][1],row[1]);
    await first.click();
    await here("split-here");
    await page.waitForFunction(()=>window.calls.filter(c=>c[0]==="enter_workspace_dir").length===2);
    ck.check("分屏使用独立目标",(await calls("enter_workspace_dir"))[1][1]!==row[1]);
    await page.locator(".hb-settings").click();
    await id("settings-cat-credentials").click();
    await id("archive-open").click();
    await id("archive-pass").fill("demo-passphrase");
    await id("archive-repeat").fill("not-same");
    ck.check("备份口令不一致不可提交",await id("archive-run").isDisabled());
    await id("archive-mode").selectOption("import");
    ck.eq("切换任务清空口令",await id("archive-pass").inputValue(),"");
    await id("archive-pass").fill("demo-passphrase");
    await id("archive-run").click();
    await id("archive-preview").waitFor();
    ck.check("导入前同时显示新增和冲突",(await id("archive-preview").innerText()).includes("prod-1")&&
      (await calls("connection_archive"))[0][4]==null);
    const archiveText=await id("archive-preview").innerText();
    ck.check("跳过项能核对同名和跳板原因",archiveText.includes("主机名称重复") && archiveText.includes("跳板未导入"));
    ck.check("IPv6 端口与跳板和主机指纹分明",archiveText.includes("dev@[2001:db8::8]:2222 · ↗ edge · SHA256:target"));
    ck.check("确认导入前可核对密钥类型与指纹",(await id("archive-preview").innerText()).includes("ed25519 · SHA256:demo"));
    await id("archive-run").click();
    await id("archive-preview").waitFor({state:"detached"});
    ck.eq("确认绑定预览令牌",(await calls("connection_archive"))[1][4],"demo");
    const route=await page.evaluate(async()=>{
      const {forwardScope}=await import("/src/hooks/use-forward-presets.ts");
      const p=window.savedPresets[0];
      const legacy=JSON.parse(p.host).slice(0,7);
      sessionStorage.legacy=JSON.stringify([{...p,host:JSON.stringify(legacy),auto:true}]);
      const h={id:"target",username:"dev",port:22,address:"host",auth_type:"Key",
        identity_id:"key",fingerprint:"hostKey",jump_host_id:"jump"};
      const via={...h,id:"jump",jump_host_id:"inner"};
      const end={...h,id:"inner",jump_host_id:null,fingerprint:"endKey"};
      const e={...h,jump_chain:[via,end]};
      const scope=(a,b,last)=>forwardScope(a,b,[via,last]);
      return [!!scope(h,e,end), !scope(h,{...e,identity_id:"other"},end),
        !scope(h,{...e,jump_chain:[via]},end), !scope(h,e,{...end,address:"changed"}),
        !scope(h,e,{...end,fingerprint:"changed"})];
    });
    ck.check("逐跳校验地址、凭据、缺失跳板和指纹",route.every(Boolean));
    await page.reload({waitUntil:"networkidle"});
    await first.click();
    await id("rb-forwards").first().click();
    await id("preset-legacy").waitFor();
    ck.eq("旧预设不会沿用自启授权",(await calls("start_forward")).length,0);
    await id("preset-confirm").click();
    await id("preset-auto").waitFor();
    ck.check("确认后仍需主动勾选自启",!await id("preset-auto").isChecked());
    ck.eq("绑定不启动服务",(await calls("start_forward")).length,0);
  }
};
