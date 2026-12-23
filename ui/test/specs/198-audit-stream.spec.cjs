module.exports = {
  title: "流式搜索快捷键、历史、选区、广播与背景色",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    await page.setViewportSize({width:960,height:600});
    const id = name => page.getByTestId(name);
    await page.locator(".host-card-main").filter({hasText:"prod-1"}).first().click();
    await page.evaluate(() => {
      const now = new Date().toISOString();
      const blocks = ["first-audit", "second-audit"].map(command => ({
        command, start:now, end:now, source:"human", exit_code:0, output_truncated:true,
        output:"\x1b[48;2;31;32;33mbackground\x1b[48;5;31mindexed\x1b[0m",
      }));
      localStorage.setItem("ui.v2.blocksExtra:s-demo-0001", JSON.stringify(blocks));
    });
    await id("sb-broadcast").click();
    await page.locator('[data-testid=broadcast-row][data-sid="s-demo-0002"] input').check();
    await id("broadcast-close").click();
    await id("console-mode-toggle").click();
    await page.getByText(/流式视图仅向当前会话发送输入/).first().waitFor();
    const field = id("stream-composer-input");
    await field.fill("draft");
    await field.press("Home");
    await field.press("ArrowUp");
    ck.eq("第一次历史", await field.inputValue(), "second-audit");
    await field.press("ArrowUp");
    ck.eq("连续历史", await field.inputValue(), "first-audit");
    await field.press("ArrowDown");
    await field.press("ArrowDown");
    ck.eq("向下还原草稿", await field.inputValue(), "draft");
    await field.selectText();
    await field.press("Control+c");
    ck.eq("复制选区不清空草稿", await field.inputValue(), "draft");
    const mac = await page.evaluate(async () => (await import("/src/actions.ts")).isMacPlatform());
    const shortcut = mac ? "Meta+f" : "Meta+Shift+f";
    await field.press(shortcut);
    await id("turn-search").fill("first-audit");
    ck.eq("快捷键检索当前画布", await page.locator(".sc-turn-cmd").count(), 1);
    await page.keyboard.press(shortcut);
    ck.check("再次查找选中查询", await id("turn-search").evaluate(el => el.selectionEnd-el.selectionStart === el.value.length));
    ck.eq("背景色参数不串到前景", await page.locator('.sc-pre [class*="sc-ansi-"]').count(), 0);
    await page.getByText("在经典终端查看回滚记录").first().click();
    await id("stream-console").waitFor({state:"hidden"});
    ck.check("经典终端未重新开启广播", !(await id("sb-broadcast").innerText()).includes("1"));
    const result = await page.evaluate(async () => {
      const {resolveAction} = await import("/src/actions.ts");
      Object.defineProperty(navigator, "userAgentData", {configurable:true, value:{platform:"macOS"}});
      try {
        return [true,false].map(ctrlKey=>resolveAction(new KeyboardEvent("keydown", {
          key:"-",code:"Minus",ctrlKey,metaKey:!ctrlKey
        }),{native:true,hasSessions:true})?.id ?? "shell");
      } finally { delete navigator.userAgentData; }
    });
    ck.eq("macOS 只用 Cmd 缩放",result.join("/"),"shell/zoom-out");
  },
};
