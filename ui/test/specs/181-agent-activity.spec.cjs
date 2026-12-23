const path = require("node:path");
module.exports = {
  globalTabs: true,
  title: "Agent 输出转环和显式等待举手，查看与应答分离",
  async run({ page, ck }) {
    page.setDefaultTimeout(5200);
    await page.setViewportSize({width:960,height:600});
    const id = name => page.getByTestId(name);
    const original = page.locator('.tab[data-sid="s-demo-0001"]');
    await original.click();
    await id("tabs-by-host").click();
    const create = async (name, command) => {
      await id("persistent-enable-btn").click();
      await id("persistent-name").fill(name);
      await page.locator(".pi-actions .sc-send-btn").click();
      const row = id("host-persistent-session").filter({hasText:name});
      await row.waitFor();
      const sid = await page.locator(".tab-active").getAttribute("data-sid");
      const tab = page.locator('.tab[data-sid="'+sid+'"]');
      const write = bytes => page.evaluate(([s,b])=>new Promise(done=>window.__t_terms.get(s).write(b,done)), [sid,bytes]);
      await page.evaluate(({sid,command})=>localStorage.setItem("ui.v2.blocksExtra:"+sid,JSON.stringify([{
        command, start:new Date().toISOString(), end:null, exit_code:null, source:"human",output:"",output_truncated:false
      }])),{sid,command});
      await write("\x1b]133;C\x07");
      await tab.locator('[data-kind="'+command+'"]').waitFor();
      const hook = phase => write("\x1b]777;TinySSH;1;"+command+";"+phase+"\x07");
      const phase = async name => {
        const sel = '[data-agent-phase="'+name+'"]';
        await tab.locator(sel).waitFor();
        await row.locator(sel).waitFor();
      };
      const enable = async () => {
        await page.locator(".session-toolbar .st-more").click();
        await id("tools-hooks").click();
      };
      return {sid,tab,row,write,hook,phase,enable};
    };
    const one = await create("接口重构","codex");
    await page.evaluate(sid => window.__demoInvoke("send_keys",{sid,keys:"hello"}),one.sid);
    await one.phase("output");
    ck.check("真实输出自动点亮，无需开启 Hook",(await one.tab.getAttribute("aria-label")).includes("正在输出"));
    await one.tab.locator(".agent-activity").waitFor({state:"detached"});
    ck.eq("安静后不误判等待",await one.row.locator(".agent-activity").count(),0);
    await one.enable();
    await one.hook("working");
    await one.phase("working");
    ck.check("转环有动画",await one.row.locator(".agent-activity svg").evaluate(el=>getComputedStyle(el).animationName==="agent-spin"));
    // 连续两次确认后的 working 是 10 秒内第五个变化，通知限流不能吞掉它。
    for (let n=0;n<2;n++) {
      await one.hook("waiting");
      await one.phase("waiting");
      await one.hook("working");
      await one.phase("working");
    }
    ck.check("快速回答后转环继续播放",await one.tab.locator(".agent-activity svg").evaluate(el=>
      getComputedStyle(el).animationName==="agent-spin" && el.getAnimations().some(a=>a.playState==="running")));
    const two = await create("发布检查","claude");
    await one.write("\x1b]9;attention\x07");
    await page.locator('.tab[data-notice="attention"]').waitFor();
    ck.eq("后台普通通知不遮住处理中转环",await one.tab.locator('[data-agent-phase="working"]').count(),1);
    await two.enable();
    await two.hook("waiting");
    await two.phase("waiting");
    ck.eq("查看中不产生未读",await two.tab.getAttribute("data-notice"),null);
    await page.emulateMedia({reducedMotion:"reduce"});
    ck.eq("减少动态效果保留静态环",await one.row.locator(".agent-activity svg").evaluate(el=>getComputedStyle(el).animationName),"none");
    await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await page.mouse.move(680,400);
    await page.waitForTimeout(200);
    for(const {row,tab} of [one,two]){
      ck.check("窄窗大字下图标与名称分离",await row.evaluate(el=>{
        const a=el.querySelector("bdi").getBoundingClientRect();
        const b=el.querySelector(".agent-activity").getBoundingClientRect();
        return a.width>35 && a.right<=b.left && b.right<=el.getBoundingClientRect().right &&
          el.querySelector(".hp-meta").getBoundingClientRect().top>=b.bottom;
      }));
      ck.check("标签仍可读",await tab.locator(".tab-label").evaluate(el=>el.clientWidth>20));
    }
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"agent-activity.png")});
    await page.setViewportSize({width:1280,height:780});
    await page.evaluate(()=>{
      document.documentElement.dataset.chrome="dark";
      document.documentElement.style.setProperty("--ui-font-scale","1");
    });
    await page.waitForTimeout(240);
    if(process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"agent-dark.png")});
    if(process.env.TINYSSH_UI_SHOTS) {
      const list=one.row.locator("..");
      await list.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"agent-states.png")});
    }
    await page.emulateMedia({reducedMotion:"no-preference"});
    await page.evaluate(()=>document.documentElement.dataset.theme="eink");
    ck.eq("墨水屏不旋转",await one.row.locator(".agent-activity svg").evaluate(el=>getComputedStyle(el).animationName),"none");
    await one.tab.click();
    await two.hook("waiting");
    await page.locator('.tab[data-notice="waiting"]').waitFor();
    await two.row.click();
    await two.phase("waiting");
    ck.eq("切回清未读，保留举手",await two.tab.getAttribute("data-notice"),null);
    await two.hook("working");
    await two.phase("working");
    await two.hook("done");
    await two.row.locator(".agent-activity").waitFor({state:"detached"});
    ck.eq("本轮完成停止转动",await two.tab.locator(".agent-activity").count(),0);
    await one.write("\x1b]777;TinySSH;1;codex;waiting\x07".repeat(2)+"\x1b]133;D;0\x07");
    await page.waitForTimeout(300);
    await one.tab.locator(".agent-activity").waitFor({state:"detached"});
    ck.eq("退出后清除活动图标",await one.row.locator(".agent-activity").count(),0);
  }
};
