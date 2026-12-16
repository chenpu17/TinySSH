module.exports = {
  title: "流式视图的会话隔离、状态可见性和交互粘贴",
  async run({ page, ck }) {
    const input = page.getByTestId("stream-composer-input");
    const tab = (name) => page.locator(".tab").filter({ hasText: name }).first().click();
    const toggle = () => page.getByTestId("console-mode-toggle").click();
    const local = page.locator('.host-card:has(.host-name:text-is("本机"))');
    await local.hover();
    await local.locator('button[title^="连接"]').click();
    await page.locator(".tab").filter({ hasText: "本机" }).first().waitFor();
    // 本地 demo 默认仅上报 cwd。先验证无 133 的回退，再注入真实的提示符标记。
    await toggle();
    await page.locator(".toast").filter({ hasText: "未检测到命令标记" }).first().waitFor({timeout: 3000});
    ck.check("仅知道目录时保留经典终端", await input.count() === 0);
    await page.evaluate(() => new Promise(resolve => {
      const id = document.querySelector(".term-session.active").dataset.sid;
      window.__t_terms.get(id).write("\x1b]133;A\x07", resolve);
    }));
    await toggle();
    await input.fill("echo local");
    await tab("prod-1");
    await toggle();
    ck.check("新会话没有带入本机草稿", (await input.inputValue()) === "");
    await input.fill("echo remote");
    await tab("本机");
    ck.check("返回本机时保留原来的草稿", (await input.inputValue()) === "echo local");
    await tab("prod-1");
    ck.check("远端草稿独立", (await input.inputValue()) === "echo remote");
    const card = page.getByTestId("stream-turn-card").last();
    const idleStatus = await card.locator(".sc-turn-meta").boundingBox();
    await card.hover();
    await page.waitForFunction(() => {
      const actions = document.querySelector(".sc-turn:hover .sc-turn-actions");
      return actions && getComputedStyle(actions).opacity === "1";
    }, null, { timeout: 2000 });
    ck.check("操作按钮与耗时同时可见，耗时保持右对齐", await card.evaluate((el, idle) => {
      const status = el.querySelector(".sc-turn-meta");
      const s = status.getBoundingClientRect();
      const a = el.querySelector(".sc-turn-actions").getBoundingClientRect();
      const head = el.querySelector(".sc-turn-head").getBoundingClientRect();
      return getComputedStyle(status).opacity === "1" && a.width > 0 && s.width > 0 &&
        a.left >= head.left && a.right <= s.left && s.right === head.right && s.x === idle.x;
    }, idleStatus));
    await page.evaluate(() => {
      localStorage.setItem("ui.v2.blocksExtra:s-demo-0001", JSON.stringify([{
        command: "cat", start: new Date().toISOString(), end: null, exit_code: null,
        source: "human", exec_id: null, output: "", output_truncated: false,
      }]));
      window.__t_terms.get("s-demo-0001").write("\x1b]133;C\x07");
    });
    const bar = page.getByTestId("stream-running-bar");
    await bar.click();
    const paste = () => bar.evaluate((el) => {
      const data = new DataTransfer();
      data.setData("text/plain", "echo STREAM_MARKER\necho SECOND\n");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    const seen = () => {
      const buf = window.__t_terms.get("s-demo-0001").buffer.active;
      return Array.from({ length: buf.length }, (_, i) => buf.getLine(i).translateToString(true))
        .join("").includes("STREAM_MARKER");
    };
    await paste();
    await page.getByTestId("paste-dialog-title").waitFor();
    ck.check("确认粘贴期间流式输入不可交互", await page.getByTestId("stream-console").evaluate(el => el.inert));
    ck.check("运行态粘贴先确认且敏感正文不预览", !(await page.evaluate(seen)) &&
      !(await page.locator(".paste-dialog").innerText()).includes("STREAM_MARKER"));
    await page.keyboard.press("Escape");
    await page.getByTestId("paste-dialog-title").waitFor({ state: "hidden" });
    ck.check("取消没有副作用", !(await page.evaluate(seen)));
    await paste();
    await page.getByTestId("paste-send").click();
    await page.waitForFunction(seen, undefined, { timeout: 3000 });
    ck.check("确认后文本进入同一会话", await page.evaluate(seen));
  },
};
