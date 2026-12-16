module.exports = {
  title: "仅接收本次工具的显式状态提示，退出不沿用",
  async run({page, ck}) {
    page.setDefaultTimeout(5000);
    const sid = "s-demo-0001";
    const tab = page.locator('.tab[data-sid="'+sid+'"]');
    const other = page.locator('.tab[data-sid="s-demo-0002"]');
    const tool = page.getByTestId("tools-hooks");
    const menu = () => page.locator(".session-toolbar .st-more").click();
    const event = bytes => page.evaluate(({sid,bytes})=>new Promise(done =>
      window.__t_terms.get(sid).write(bytes,done)),{sid,bytes});
    const notice = () => tab.getAttribute("data-notice");
    const start = async () => {
      await page.evaluate(sid=>localStorage.setItem("ui.v2.blocksExtra:"+sid,JSON.stringify([{
        command:"codex",start:new Date().toISOString(),end:null,exit_code:null,source:"human",
        output:"",output_truncated:false
      }])),sid);
      await event("\x1b]133;C\x07");
      await tab.locator('[data-kind="codex"]').waitFor();
    };
    const hook = (kind, name="codex") => "\x1b]777;TinySSH;1;"+name+";"+kind+"\x07";
    await tab.click();
    await start();
    await other.click();
    await event(hook("waiting"));
    ck.eq("默认关闭",await notice(),null);
    await tab.click();
    await menu();
    ck.eq("工具菜单默认关闭",await tool.getAttribute("aria-checked"),"false");
    await tool.click();
    await event(hook("waiting"));
    ck.eq("前台不留未读",await notice(),null);
    await other.click();
    await event(hook("waiting","claude")+hook("unknown")+hook("done;secret")+hook("done ")+hook("x".repeat(512)));
    ck.eq("错误工具、未知事件和附加内容均忽略",await notice(),null);
    // xterm 在 OSC 解码前忽略 C0 换行，应用能看见的是规范化后的 waiting。
    await event(hook("waiting\n"));
    await page.waitForFunction(()=>!!document.querySelector('.tab[data-notice="waiting"]'));
    ck.check("提示明确来源",(await tab.getAttribute("aria-label")).includes("工具请求关注"));
    await event(hook("waiting").repeat(32)+hook("done"));
    await page.waitForFunction(()=>!!document.querySelector('.tab[data-notice="done"]'));
    ck.check("本轮完成不等于退出",!!(await tab.getAttribute("aria-label")).includes("本轮完成") && await tab.locator('[data-kind="codex"]').count()===1);
    await event(hook("waiting")+hook("done")+hook("waiting"));
    ck.eq("超过限额的交替通知不刷新状态",await notice(),"done");
    ck.eq("提示不会抢标签",await page.locator(".tab-active").getAttribute("data-sid"),"s-demo-0002");
    await tab.click();
    await page.waitForFunction(()=>!document.querySelector(".tab[data-notice]"));
    await other.click();
    await event("\x1b]133;D;0\x07"+hook("waiting"));
    await page.waitForFunction(()=>!!document.querySelector('.tab[data-notice="exit"]'));
    ck.eq("迟到提示不能覆盖退出状态",await notice(),"exit");
    await start();
    await event(hook("waiting"));
    ck.eq("相同工具再次启动需要重新启用",await notice(),null);
    await tab.click();
    await menu();
    ck.eq("开关不跨命令保留",await tool.getAttribute("aria-checked"),"false");
  }
};
