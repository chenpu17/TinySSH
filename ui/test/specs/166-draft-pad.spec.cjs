module.exports = {
  title: "草稿板隔离、粘贴确认与延迟退出",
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
        'window.written=[];\n'+
        'export async function invoke(cmd,args) {'+
        'if(cmd==="send_keys"){window.written.push(args); if(window.fail) throw Error("unknown"); return;}'+
        'if(cmd==="scan_paste_danger" && window.hold) await new Promise(r=>window.release=r);'+
        'return orig(cmd,args);}'});
    });
    await page.reload({waitUntil:"networkidle"});
    const id = name => page.getByTestId("draft-"+name);
    const sid = "s-demo-0001";
    const tab = page.locator('.tab[data-sid="'+sid+'"]');
    await tab.click();
    const output = bytes => page.evaluate(({sid,bytes}) => new Promise(done =>
      window.__t_terms.get(sid).write(bytes,done)),{sid,bytes});
    const mark = async () => {
      await page.evaluate(sid => localStorage.setItem("ui.v2.blocksExtra:"+sid,JSON.stringify([{
        command:"codex", start:new Date().toISOString(), end:null, exit_code:null, source:"human",
        output:"",output_truncated:false
      }])),sid);
      await output("\x1b]133;C\x07\x1b[?2004h");
      await tab.locator('[data-kind="codex"]').waitFor();
    };
    const open = async () => {
      if (!await id("open").isVisible()) await page.locator(".session-toolbar .st-more").click();
      await id("open").click();
      await id("text").waitFor();
    };
    const hide = async () => { await page.keyboard.press("Escape"); await id("pad").waitFor({state:"hidden"}); };
    const calls = () => page.evaluate(() => window.written);
    await open();
    await id("text").fill("先给出验证步骤");
    await id("templates").click();
    await id("name").fill("验收建议");
    await id("save").click();
    ck.eq("手动保存模板",await id("insert").count(),1);
    await hide();
    await open();
    await id("text").fill("普通终端");
    await id("templates").click();
    await id("insert").click();
    ck.eq("模板插入光标处且保留原文",await id("text").inputValue(),"普通终端先给出验证步骤");
    await id("templates").click();
    await id("delete").click();
    await id("delete").click();
    ck.eq("模板二次确认删除",await id("insert").count(),0);
    ck.check("未确认工具只允许复制",await id("review").isDisabled());
    await id("text").fill("");
    await hide();
    await mark();
    await open();
    const text="请检查最近的变动\n列出三个风险点，先不要修改。";
    await id("text").fill(text);
    await id("text").press("Control+Enter");
    await id("text").press("Meta+Enter");
    ck.eq("快捷键不提交", (await calls()).length,0);
    await id("text").fill(text);
    await hide();
    ck.eq("收起标记",await id("open").getAttribute("data-filled"),"true");
    ck.check("草稿没有进入本地存储",await page.evaluate(() => !JSON.stringify(localStorage).includes("请检查最近的变动")));
    await page.locator('.tab:not(.tab-active)').first().click();
    await open();
    ck.eq("第二个标签草稿隔离", await id("text").inputValue(),"");
    await hide();
    await tab.click();
    await open();
    ck.eq("切回找回原稿",await id("text").inputValue(),text);
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    const inside = await id("pad").evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll("button")].every(b => b.getBoundingClientRect().right <= innerWidth));
    ck.check("960×600 放大字号下无横向溢出",inside);
    if (process.env.DRAFT_SHOT) await page.screenshot({path:process.env.DRAFT_SHOT});
    await id("text").fill("内容\x1b[201~");
    ck.check("拒绝提前结束括号粘贴",await id("review").isDisabled());
    await id("text").fill(text);
    await id("review").click();
    ck.eq("核对前不发送", (await calls()).length,0);
    await id("paste").click();
    await id("pad").waitFor({state:"hidden"});
    ck.eq("原会话只收到一次完整粘贴且无提交键",JSON.stringify(await calls()),JSON.stringify([{sid,keys:"\x1b[200~"+text+"\x1b[201~"}]));
    await open();
    ck.eq("成功后清草稿",await id("text").inputValue(),"");
    await id("text").fill("检查日志");
    await hide();
    await page.getByTestId("rb-files").click();
    await page.locator('.sftp-row[data-name="error.log"]').click({button:"right"});
    await page.getByTestId("sftp-menu-draft").click();
    await id("text").waitFor();
    ck.check("同会话文件路径追加在草稿下方",/^检查日志\n\/.*error\.log$/.test(await id("text").inputValue()));
    ck.eq("添加路径不写入终端",(await calls()).length,1);
    await hide();
    await page.getByTestId("rb-files").click();
    await open();
    await id("text").fill("sudo rm -rf /");
    await id("review").click();
    await id("paste").click();
    await id("text").waitFor();
    ck.eq("高风险内容拦截",(await calls()).length,1);
    await id("text").fill("检查当前项目");
    await id("review").click();
    await output("\x1b[?2004l");
    await id("text").waitFor();
    ck.check("关闭括号粘贴立即退出核对",await id("review").isDisabled());
    ck.eq("中途关闭括号粘贴不发送",(await calls()).length,1);
    await hide();
    await output("\x1b[?2004h");
    await open();
    await hide();
    await page.getByTestId("sb-broadcast").click();
    await page.locator('[data-testid="broadcast-row"][data-sid="s-demo-0002"] input').check();
    await page.getByTestId("broadcast-close").click();
    await open();
    ck.check("广播启用时不可粘贴", await id("review").isDisabled());
    await hide();
    await page.getByTestId("sb-broadcast").click();
    await page.getByTestId("broadcast-clear").click();
    await page.getByTestId("broadcast-close").click();
    await open();
    await id("text").fill("核对中收起再打开");
    await page.evaluate(() => window.hold = true);
    await id("review").click();
    await id("paste").click();
    await page.waitForFunction(() => !!window.release);
    await hide();
    await open();
    await page.evaluate(() => { window.release(); window.release = null; window.hold = false; });
    await page.waitForTimeout(80);
    ck.eq("收起后旧检查不得复用新浮层",(await calls()).length,1);
    ck.eq("重开保留内容",await id("text").inputValue(),"核对中收起再打开");
    await page.evaluate(() => window.fail=true);
    await id("review").click();
    await id("paste").click();
    await id("text").waitFor();
    ck.check("结果未知时禁止重发",await id("review").isDisabled());
    await id("text").fill("");
    await hide();
    await open();
    await page.evaluate(() => { window.hold=true; window.fail=false; });
    await id("text").fill("等待检查");
    await id("review").click();
    await id("paste").click();
    await page.waitForFunction(()=>!!window.release);
    await output("\x1b]133;D;0\x07");
    await page.evaluate(()=>window.release());
    await id("text").waitFor();
    ck.eq("检查期间工具退出不投递到 shell",(await calls()).length,2);
    ck.eq("切换后保留原稿",await id("text").inputValue(),"等待检查");
  }
};
