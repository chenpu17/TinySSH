module.exports = {
  title: "经典终端扩展键、协商隔离与同步刷新恢复",
  async run({page, ck}) {
    page.setDefaultTimeout(4500);
    await page.setViewportSize({width:960,height:600});
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript", body:
        'export * from '+src+'; import {invoke as orig} from '+src+';\n'+
        'window.inputLog=[]; export async function invoke(cmd,args){'+
        'if(cmd==="send_keys"){window.inputLog.push(args);return;} return orig(cmd,args);}'});
    });
    await page.reload({waitUntil:"networkidle"});
    const sid = "s-demo-0001";
    const tab = s => page.locator('.tab[data-sid="'+s+'"]');
    await tab(sid).click();
    const term = page.locator(".term-session.active .xterm-helper-textarea");
    const output = bytes => page.evaluate(({sid,bytes})=>new Promise(done =>
      window.__t_terms.get(sid).write(bytes,done)), {sid,bytes});
    const sent = () => page.evaluate(()=>window.inputLog.splice(0).map(x=>x.keys).join(""));
    const key = async name => {
      await term.focus();
      await page.keyboard.press(name);
      return sent();
    };
    const toggle = async before => {
      await page.locator(".session-toolbar .st-more").click();
      const option = page.getByTestId("tools-extended-keys");
      ck.eq("开关显示当前状态", await option.getAttribute("aria-checked"), String(before));
      await option.click();
    };
    await term.waitFor({state:"attached"});
    await sent();
    await output("\x1b[?u\x1b[>1u");
    ck.eq("默认不协商",await sent(),"");
    ck.eq("默认 Shift+Enter 保持原样",await key("Shift+Enter"),"\r");
    await toggle(false);
    await output("\x1b[?u");
    ck.eq("可用但尚未协商",await sent(),"\x1b[?0u");
    await output("\x1b[>");
    await output("1u\x1b[?u");
    ck.eq("分片协商只应答一次",await sent(),"\x1b[?1u");
    ck.eq("Shift+Enter 没有额外回车",await key("Shift+Enter"),"\x1b[13;2u");
    ck.eq("Ctrl+Enter 单独编码",await key("Control+Enter"),"\x1b[13;5u");
    ck.eq("Enter 正常提交",await key("Enter"),"\r");
    ck.eq("Ctrl+C 保留终端中断语义",await key("Control+c"),"\x03");
    await term.evaluate(el=>el.dispatchEvent(new KeyboardEvent("keydown",{
      key:"Enter", code:"Enter", isComposing:true, keyCode:229, shiftKey:true, bubbles:true, cancelable:true,
    })));
    ck.eq("输入法确认不提前给终端发回车",await sent(),"");
    await page.keyboard.insertText("中文，测试");
    ck.eq("中文整段只提交一次",await sent(),"中文，测试");
    await output("\x1b[?1049h\x1b[?u\x1b[>1u");
    ck.eq("备用屏协议独立",await sent(),"\x1b[?0u");
    await output("\x1b[<u\x1b[?u\x1b[?1049l\x1b[?u");
    ck.eq("备用屏退出后恢复主屏协商",await sent(),"\x1b[?0u\x1b[?1u");
    await output("\x1b[>1u\x1b]133;D;1\x07\x1b[<u\x1b[?u");
    ck.eq("异常退出后不恢复旧栈",await sent(),"\x1b[?0u");
    ck.eq("普通提示符恢复传统按键",await key("Shift+Enter"),"\r");
    await output("\x1b[>1u");
    await toggle(true);
    ck.eq("手动关闭即时生效",await key("Shift+Enter"),"\r");
    await toggle(false);
    await output("\x1b[?u");
    ck.eq("重开不会继承协商",await sent(),"\x1b[?0u");
    const sync = () => page.evaluate(s=>window.__t_terms.get(s).modes.synchronizedOutputMode,sid);
    await output("\x1b[?2026hfirst");
    ck.check("工具启用同步刷新",await sync());
    await output("\x1b[?2026l");
    ck.check("同步刷新结束",!await sync());
    await output("\x1b[?2026hpartial");
    await page.waitForFunction(s=>!window.__t_terms.get(s).modes.synchronizedOutputMode,sid);
    ck.check("丢失结束标记时自动恢复刷新",!await sync());
    await output("\x1b[>1u");
    const host = page.locator('.host-card:has(.host-name:text-is("本机"))');
    await host.hover();
    await host.locator(".host-connect-btn").click();
    await page.waitForFunction(s=>{
      const id = document.querySelector(".tab-active")?.dataset.sid;
      return id && id!==s && document.querySelector(".term-session.active")?.dataset.sid===id;
    },sid);
    const local = await page.locator(".tab-active").getAttribute("data-sid");
    await sent();
    ck.eq("新标签不继承扩展键",await key("Shift+Enter"),"\r");
    for(let i=0;i<8;i++) {
      for(const target of [sid,local]) {
        await tab(target).click();
        await page.waitForFunction(s=>document.querySelector(".term-session.active")?.dataset.sid===s,target);
        await term.focus();
        await page.keyboard.press("Shift+Enter");
      }
    }
    const log = await page.evaluate(()=>window.inputLog.splice(0));
    ck.check("连续切换 16 次按键逐条匹配正确的终端",log.length===16 && log.every(
      (row,i)=>i%2 ? row.sid===local && row.keys==="\r" : row.sid===sid && row.keys==="\x1b[13;2u"));
    await tab(sid).click();
    await page.waitForFunction(s=>document.querySelector(".term-session.active")?.dataset.sid===s,sid);
    await page.getByTestId("sb-broadcast").click();
    await page.locator('[data-testid="broadcast-row"][data-sid="'+local+'"] input').check();
    await page.getByTestId("broadcast-close").click();
    await sent();
    await output("\x1b[?u");
    ck.eq("协商应答不会进入广播目标",await sent(),"\x1b[?1u");
    ck.eq("扩展按键不向其他协议的终端广播",await key("Shift+Enter"),"\x1b[13;2u");
    ck.eq("普通输入仍按广播设置投递",await key("x"),"xx");
    await page.getByTestId("sb-broadcast").click();
    await page.getByTestId("broadcast-clear").click();
    await page.getByTestId("broadcast-close").click();
    const cycle="\x1b[?1049h\x1b[>1u\x1b[?2026h中文\x1b[?2026l\x1b[<u\x1b[?1049l\x1b]133;A\x07";
    for(let i=0;i<10;i++) await output(cycle.repeat(100));
    await output("\x1b[?u");
    ck.eq("千次工具进出后无残留协商",await sent(),"\x1b[?0u");
    ck.check("千次进出后同步输出已结束",!await sync());
    ck.eq("千次进出后按键无重复",await key("Enter"),"\r");
    if (process.env.TINYSSH_UI_KEY_SOAK === "1") {
      const until = Date.now() + 60000;
      let n = 0;
      while(Date.now() < until) {
        await output("\x1b[>1u" + "\x1b[?2026h进度更新\r\x1b[?2026l".repeat(50));
        const data = await key("Shift+Enter");
        await output("\x1b[<u");
        if (data !== "\x1b[13;2u" || await sync()) throw Error("持续刷新时按键或终端状态异常");
        n++;
        await page.waitForTimeout(100);
      }
      ck.check("持续刷新 60 秒完整采样",n>0,String(n));
    }
    await output("\x1b[>1u");
    await page.evaluate(s=>window.__demoInvoke("demo_drop_session",{sid:s,recoverOnAttempt:1}),sid);
    await page.waitForFunction(s=>!window.__t_terms.get(s).options.vtExtensions?.kittyKeyboard,sid);
    await output("\x1b[?u");
    ck.eq("断线后关闭扩展键，不应答旧协议",await sent(),"");
  }
};
