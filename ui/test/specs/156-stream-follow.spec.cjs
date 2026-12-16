module.exports = {
  title:"流式交互的回车、滚动和高度重排",
  async run({page,ck}) {
    page.setDefaultTimeout(4500);
    await page.setViewportSize({width:960,height:600});
    const id = name => page.getByTestId(name);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.evaluate(() => {
      const sid = "s-demo-0001";
      const rows = Array.from({length:195},(_,i)=>({command:"step "+i,exit_code:0,source:"human",
        start:new Date(i*1000).toISOString(),end:new Date(i*1000+500).toISOString(),output:"line\n".repeat(4),output_truncated:false}));
      Object.assign(rows.at(-1),{command:"cat",end:null,exit_code:null});
      window.updateTail = (patch,bytes) => {
        Object.assign(rows.at(-1),patch);
        localStorage.setItem("ui.v2.blocksExtra:"+sid,JSON.stringify(rows));
        return new Promise(done=>window.__t_terms.get(sid).write(bytes,done));
      };
      return window.updateTail({},"\x1b]133;C\x07");
    });
    await id("console-mode-toggle").click();
    const feed = page.locator(".sc-feed"), live = id("stream-live-input");
    await live.waitFor({state:"attached"});
    const gap = () => feed.evaluate(el => el.scrollHeight-el.scrollTop-el.clientHeight);
    const up = async () => {
      await feed.evaluate(el=>{el.scrollTop=0;});
      await page.locator(".sc-scroll-bottom").waitFor();
    };
    await up();
    await page.evaluate(()=>window.updateTail({output:"new output"},"more"));
    await page.waitForTimeout(260);
    ck.check("阅读历史时交互输出不拉回",await gap()>400);
    await live.press("Enter");
    await page.evaluate(()=>window.updateTail({output:"after enter\n".repeat(20)},"response"));
    await page.waitForTimeout(400);
    ck.check("直通模式按回车后追随新输出",await gap()<=1,String(await gap()));
    await page.evaluate(()=>window.updateTail({end:new Date().toISOString(),exit_code:0},"\x1b]133;D;0\x07"));
    await id("stream-composer-input").waitFor();
    await up();
    const input = id("stream-composer-input");
    await input.fill("echo hello");
    await input.press("Enter");
    await page.waitForTimeout(200);
    // 同一帧内先收起旧内容，再补入新内容，浏览器会先把 scrollTop 钳制到较小的上限。
    await feed.evaluate(el=>{
      const inner=el.firstElementChild;
      const prev=inner.style.height;
      inner.style.height="100px";
      inner.style.overflow="hidden";
      void el.scrollHeight;
      inner.style.height=prev;
      inner.style.overflow="";
      inner.style.paddingBottom="92px";
    });
    await page.waitForTimeout(250);
    ck.check("提交后同帧收起再展开仍追随最新内容",await gap()<=1,String(await gap()));
  },
};
