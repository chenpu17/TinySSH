module.exports = {
  title: "流式交互只刷新当前回合，连续输出合并，备用屏与切换会话隔离",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const source = JSON.stringify(url.href);
      await route.fulfill({ contentType: "application/javascript", body: `
        export * from ${source};
        import { invoke as original } from ${source};
        export async function invoke(cmd, args) {
          if (cmd !== "read_blocks" || !window.traceBlocks) return original(cmd, args);
          const rows = await original(cmd, args);
          if (args.limit !== 1) { window.fullReads++; return window.initialRows; }
          window.traceBlocks.push(args.sid);
          if (window.holdTail) await new Promise(resolve => { window.releaseTail = resolve; });
          return rows.slice(-1);
        }
      ` });
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.evaluate(async () => {
      const sid = "s-demo-0001";
      const key = "ui.v2.blocksExtra:" + sid;
      const turn = { command:"cat", start:new Date().toISOString(), end:null, exit_code:null,
        output:"ready", source:"human", output_truncated:false, exec_id:null };
      window.output = (text, bytes = "x") => new Promise(resolve => {
        localStorage.setItem(key, JSON.stringify([{...turn,output:text}]));
        window.__t_terms.get(sid).write(bytes, resolve);
      });
      localStorage.setItem(key, JSON.stringify([turn]));
      window.initialRows = await window.__demoInvoke("read_blocks", {sid,limit:200});
      window.traceBlocks = [];
      window.fullReads = 0;
    });
    await page.getByTestId("console-mode-toggle").click();
    const cards = page.getByTestId("stream-turn-card");
    await page.getByTestId("stream-running-bar").waitFor();
    // 把进入运行态时的补读与下面的并发测试分开计数。
    await page.waitForFunction(() => window.traceBlocks.length > 0);
    await page.evaluate(() => {
      window.traceBlocks.length = 0;
      window.holdTail = true;
      return window.output("OLD_RESPONSE");
    });
    await page.waitForFunction(() => !!window.releaseTail, null, { timeout: 3000 });
    await page.evaluate(async () => {
      for (let i = 0; i < 12; i++) await window.output("PROGRESS_" + i);
      await window.output("LATEST_RESPONSE");
    });
    ck.eq("读取未返回时不堆积并发请求", await page.evaluate(() => window.traceBlocks.length), 1);
    await page.evaluate(() => { window.holdTail = false; window.releaseTail(); });
    await cards.last().filter({hasText:"LATEST_RESPONSE"}).waitFor();
    ck.eq("保留已完成的历史", await cards.count(), 6);
    ck.eq("突发输出只追加一次追赶读取", await page.evaluate(() => window.traceBlocks.length), 2);
    const alt = enable => page.evaluate(on => window.output("ALT", on ? "\x1b[?1049h" : "\x1b[?1049l"), enable);
    await alt(true);
    await page.getByTestId("stream-running-bar").waitFor({state:"hidden"});
    const reads = await page.evaluate(() => window.fullReads);
    await page.evaluate(() => window.output("ALT_FRAME"));
    await page.waitForTimeout(1750);
    ck.eq("全屏 TUI 暂停历史读取", await page.evaluate(() => window.fullReads), reads);
    ck.eq("备用屏不触发增量读取", await page.evaluate(() => window.traceBlocks.length), 2);
    await alt(false);
    await page.waitForFunction(prev => window.fullReads > prev, reads, {timeout:1000});
    await page.getByTestId("stream-running-bar").waitFor();
    await page.evaluate(() => {
      window.holdTail = true;
      delete window.releaseTail;
      return window.output("STALE_RESPONSE");
    });
    await page.waitForFunction(() => !!window.releaseTail, null, { timeout: 3000 });
    await page.locator('.tab[data-sid="s-demo-0002"]').click();
    // 旧请求已捕获 STALE_RESPONSE。切回后的补读必须得到另一份新数据，
    // 否则断言只是在和 64 ms 补读定时器赛跑，无法区分新旧请求。
    await page.evaluate(async () => {
      window.holdTail = false;
      await window.output("FRESH_RESPONSE");
    });
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.getByTestId("stream-running-bar").waitFor();
    await cards.last().filter({hasText:"FRESH_RESPONSE"}).waitFor();
    await page.evaluate(async () => {
      window.releaseTail();
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const final = await cards.last().textContent();
    ck.check("切走后迟到的输出不覆盖新页面", final.includes("FRESH_RESPONSE") && !final.includes("STALE_RESPONSE"));
  },
};
