// KI-107. Observe xterm's actual onData, before the backend can discard a dead pane's input.
module.exports = {
  title: "助力球多行粘贴确认始终绑定原窗格",
  legacyTmux: true,
  globalTabs: true,
  async run({page,ck}) {
    page.setDefaultTimeout(6000);
    await page.context().grantPermissions(["clipboard-read","clipboard-write"]);
    await page.evaluate(()=>localStorage.setItem("ui.assistBall","1"));
    await page.reload({waitUntil:"networkidle"});
    const id=n=>page.getByTestId(n);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tmux-quick").locator(".tmux-quick-btn").click();
    await id("tmux-pane-add-work").click();
    await page.waitForFunction(()=>window.__t_pane_terms?.size);
    const key=await page.evaluate(async()=>{
      const [key,t]=[...window.__t_pane_terms][0];
      const main=window.__t_terms.get("s-demo-0001");
      window.pasteProbe={main:[],pane:[]};
      main.onData(data=>window.pasteProbe.main.push(data));
      t.onData(data=>window.pasteProbe.pane.push(data));
      await new Promise(resolve=>t.write("\x1b[?2004l",resolve));
      return key;
    });
    const paste=async()=>{
      await page.evaluate(async k=>{
        await navigator.clipboard.writeText("first\nsecond");
        window.__t_pane_terms.get(k).focus();
      },key);
      await id("assist-ball").click();
      await id("assist-menu").getByRole("menuitem",{name:"粘贴"}).click();
      await id("paste-send").waitFor();
      ck.check("确认框标出目标窗格",(await id("paste-dialog-title").innerText()).includes("tmux:work"));
    };
    const read=()=>page.evaluate(()=>JSON.stringify(window.pasteProbe));
    const none=JSON.stringify({main:[],pane:[]});
    await paste();
    await page.keyboard.press("Escape");
    ck.eq("取消不写任何终端",await read(),none);
    await paste();
    await id("paste-send").click();
    ck.eq("确认只向原格写入一次",await read(),JSON.stringify({main:[],pane:["first\rsecond"]}));
    await page.evaluate(()=>{window.pasteProbe={main:[],pane:[]};});
    await paste();
    await page.evaluate(k=>window.__demoInvoke("demo_pane_exit",{sid:"s-demo-0001",paneId:Number(k.split(":").at(-1))}),key);
    await page.waitForFunction(k=>!window.__t_pane_terms.has(k),key);
    await id("paste-send").click();
    ck.eq("目标窗格失效不投递，不回退主终端",await read(),none);
  }
};
