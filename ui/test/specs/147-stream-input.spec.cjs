module.exports = {
  title: "流式输入法选词、运行态输入与剪贴板隔离",
  async run({ page, ck }) {
    page.setDefaultTimeout(5500);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "userAgentData", { value: { platform: "Windows" } });
      Object.defineProperty(navigator, "clipboard", { value: {
        readText: async () => window.clipText ?? "fixture-one\nfixture-two",
      } });
      window.sent = [];
    });
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const source = JSON.stringify(url.href);
      await route.fulfill({ contentType: "application/javascript", body: `
        export * from ${source};
        import { invoke as original } from ${source};
        export async function invoke(cmd, args) {
          if (cmd !== "send_keys") return original(cmd, args);
          window.sent.push([args.sid, args.keys]);
        }
      ` });
    });
    await page.reload({ waitUntil: "networkidle" });
    const id = name => page.getByTestId(name);
    const sid = "s-demo-0001";
    await page.locator('.tab[data-sid="' + sid + '"]').click();
    await id("console-mode-toggle").click();
    const input = id("stream-composer-input");
    await input.press("Control+r");
    const history = id("stream-history-input");
    await history.fill("ngnx");
    const imeKey = (el, key, keyCode) => el.evaluate((el, [key, keyCode]) =>
      el.dispatchEvent(new KeyboardEvent("keydown", { key, keyCode, isComposing: keyCode !== 229,
        bubbles: true, cancelable: true })), [key, keyCode]);
    for (const [key, code] of [["ArrowDown",40],["Enter",13],["Escape",229]]) {
      if (!await history.isVisible()) await input.press("Control+r");
      ck.check("选词时保留 " + key, await imeKey(history, key, code));
    }
    if (await history.isVisible()) await history.press("Escape");
    ck.eq("选词期间不替换命令草稿", await input.inputValue(), "");
    const run = start => page.evaluate(start => {
      localStorage.setItem("ui.v2.blocksExtra:s-demo-0001", JSON.stringify([{
        command: "cat", start, end: null, exit_code: null, source: "human",
        exec_id: null, output: "", output_truncated: false,
      }]));
      window.__t_terms.get("s-demo-0001").write("\x1b]133;C\x07");
    }, start);
    const bar = id("stream-running-bar");
    await run(new Date().toISOString());
    await bar.click();
    const take = () => page.evaluate(() => window.sent.splice(0));
    await page.keyboard.type("ab");
    await page.keyboard.press("Control+c");
    ck.eq("普通字符和中断各送达一次", JSON.stringify(await take()), JSON.stringify([[sid,"a"],[sid,"b"],[sid,"\x03"]]));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", { text:"zhong", selectionStart:5, selectionEnd:5 });
    ck.eq("拼音组字不进入远端", (await take()).length, 0);
    await cdp.send("Input.insertText", {text:"中文"});
    ck.eq("中文候选词只提交一次", JSON.stringify(await take()), JSON.stringify([[sid,"中文"]]));
    await cdp.send("Input.imeSetComposition", { text:"qu", selectionStart:2, selectionEnd:2 });
    await cdp.send("Input.imeSetComposition", { text:"", selectionStart:0, selectionEnd:0 });
    ck.eq("取消组字不发送", (await take()).length, 0);
    await cdp.detach();
    // 模拟失焦后才收到旧输入法提交回调，不能让内容进入当前提示符。
    const live = bar.locator("textarea");
    await live.evaluate(el => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles:true }));
      el.value = "uncommitted";
      el.blur();
      el.focus();
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles:true, data:"失效候选" }));
    });
    ck.eq("重新聚焦后丢弃旧候选词", (await take()).length, 0);
    ck.eq("失焦不保留组字明文", await live.inputValue(), "");
    await page.keyboard.insertText("🌍");
    ck.eq("非键盘文本输入不丢失", JSON.stringify(await take()), JSON.stringify([[sid,"🌍"]]));
    ck.check("运行条不保留输入内容", await bar.evaluate(el => !el.querySelector("textarea")?.value &&
      !el.textContent.includes("中文")));
    await page.keyboard.press("Control+Shift+c");
    ck.eq("显式复制不触发中断", (await take()).length, 0);
    await page.evaluate(() => { window.clipText = "single"; });
    await page.keyboard.press("Shift+Insert");
    await page.waitForFunction(() => window.sent.length > 0, null, {timeout:2500});
    ck.eq("Shift+Insert 只发送一次单行正文", JSON.stringify(await take()), JSON.stringify([[sid,"single"]]));
    await page.evaluate(() => { window.clipText = null; });
    await page.keyboard.press("Control+v");
    ck.eq("Ctrl+V 不把控制字符发往远端", (await take()).length, 0);
    await id("paste-dialog-title").waitFor();
    ck.check("粘贴确认隐藏正文", !(await page.locator(".paste-dialog").innerText()).includes("fixture"));
    await run(new Date(Date.now()+1000).toISOString());
    await id("paste-send").click();
    await page.waitForFunction(() => window.__t_toasts?.some(x => x.text.includes("交互已切换")));
    ck.eq("确认期间命令更换后不发送", (await take()).length, 0);
  },
};
