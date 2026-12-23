module.exports = {
  title: "流式 Tab 只补全草稿，保护输入和迟到结果",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    const id = (x) => page.getByTestId(x);
    await page.setViewportSize({ width: 960, height: 600 });
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const src = JSON.stringify(url.href);
      await route.fulfill({
        contentType: "application/javascript",
        body:
          "export * from " +
          src +
          ";import {invoke as orig} from " +
          src +
          ";window.writes=[];window.dirs=[];" +
          'export async function invoke(cmd,args){if(cmd==="send_keys")window.writes.push(args.keys);' +
          'if(cmd==="sftp_list"&&window.probe){window.dirs.push(args.path);if(window.slow)await new Promise(r=>window.resume=r);' +
          'return ["workspace/","worktree/","work.txt","草 稿/","index.ts","data;echo.txt",".env","bad\\nname"].map(s=>({name:s.replace(/\\/$/,""),is_dir:s.endsWith("/")}))}return orig(cmd,args);}',
      });
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await id("console-mode-toggle").waitFor();
    await page.evaluate(() => {
      const now = new Date().toISOString();
      localStorage.setItem(
        "ui.v2.blocksExtra:s-demo-0001",
        JSON.stringify([
          {
            start: now,
            end: now,
            command: "mytool --flag",
            exit_code: 0,
            source: "human",
            output: "0",
            output_truncated: false,
          },
          {
            start: now,
            end: now,
            command: "cd workspace",
            exit_code: 0,
            source: "human",
            output: "",
            output_truncated: false,
          },
        ]),
      );
      document.documentElement.style.setProperty("--ui-font-scale", "1.25");
    });
    await id("console-mode-toggle").click();
    const el = id("stream-composer-input"),
      pop = id("stream-completion");
    await el.waitFor();
    const last = id("stream-turn-card").filter({ hasText: "cd workspace" });
    await last.waitFor();
    ck.eq("无输出的成功命令只显示命令行", await last.locator(".sc-turn-body,.sc-turn-empty").count(), 0);
    ck.eq(
      "真正的数字零正常显示",
      await id("stream-turn-card").filter({ hasText: "mytool" }).locator(".sc-pre").innerText(),
      "0",
    );
    await page.evaluate(() => {
      window.probe = true;
      window.writes = [];
    });
    const key = (k) => el.press(k);
    const tab = async (s) => {
      await el.fill(s);
      await key("Tab");
    };
    const wait = (s) => page.waitForFunction((s) => document.querySelector(".sc-composer-input")?.value === s, s);
    await tab("cd works");
    await wait("cd workspace/");
    ck.eq("使用当前会话目录", await page.evaluate(() => window.dirs.at(-1)), "/var/log/nginx");
    await tab("cd wor");
    await pop.getByRole("option").first().waitFor();
    ck.eq("cd 只展示目录", await pop.getByRole("option").count(), 2);
    await key("Tab");
    await key("Enter");
    await wait("cd worktree/");
    ck.eq("选择后 Enter 填入而不提交", await el.inputValue(), "cd worktree/");
    await tab("cat work");
    await pop.waitFor();
    await key("Escape");
    ck.eq("Esc 关闭候选保留草稿", await el.inputValue(), "cat work");
    await tab("cat work");
    await pop.getByRole("option", { name: "work.txt" }).click();
    ck.eq("点击候选只填入草稿", await el.inputValue(), "cat work.txt ");
    await tab("cd 草");
    await wait("cd 草\\ 稿/");
    await tab('cd "草');
    await wait('cd "草 稿/"');
    await tab("cat ./da");
    await wait("cat ./data\\;echo.txt ");
    ck.eq("补全转义命令分隔符", await el.inputValue(), "cat ./data\\;echo.txt ");
    await tab("cat ~/in");
    await wait("cat ~/index.ts ");
    await tab("cat .e");
    await wait("cat .env ");
    await tab("cat /tmp/in");
    await wait("cat /tmp/index.ts ");
    ck.eq("绝对目录正确", await page.evaluate(() => window.dirs.at(-1)), "/tmp");
    await tab("myto");
    await wait("mytool ");
    ck.eq("仅补全历史命令名", await el.inputValue(), "mytool ");
    await tab("code");
    await wait("codex ");
    await el.fill("cat ind -n");
    await el.evaluate((e) => e.setSelectionRange(7, 7));
    await key("Tab");
    await wait("cat index.ts -n");
    ck.eq("保留光标后文本和位置", await el.evaluate((e) => e.selectionStart), 12);
    await tab("cd missing");
    await pop.getByText("没有匹配项").waitFor();
    await key("Escape");
    await tab("cd ");
    await pop.getByRole("option").first().waitFor();
    ck.check(
      "小窗大字号候选可见",
      await pop.evaluate((e) => e.getBoundingClientRect().top >= 0 && e.scrollWidth <= e.clientWidth + 1),
    );
    await key("Escape");
    await el.fill("cd works");
    await el.evaluate((e) =>
      e.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, isComposing: true })),
    );
    ck.eq("输入法组字时不抢 Tab", await el.inputValue(), "cd works");
    await page.evaluate(() => (window.slow = true));
    await tab("cd works");
    await page.waitForFunction(() => !!window.resume);
    await key("Enter");
    await el.fill("echo newer");
    await page.evaluate(() => window.resume());
    await pop.waitFor({ state: "hidden" });
    ck.eq("迟到响应不覆盖新草稿", await el.inputValue(), "echo newer");
    ck.eq("补全过程不写入终端", await page.evaluate(() => window.writes.length), 0);
  },
};
