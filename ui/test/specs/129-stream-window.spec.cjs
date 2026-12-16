module.exports = {
  title: "流式终端长历史与备用屏",
  async run({ page, ck }) {
    await page.locator(".tab").filter({ hasText: "prod-1" }).first().click();
    await page.evaluate(() => {
      const extra = Array.from({ length: 195 }, (_, i) => ({
        command: "demo-" + i, exit_code: 0, source: "human", start: new Date(i * 1000).toISOString(),
        end: new Date(i * 1000 + 500).toISOString(), output: i === 194 ? "row\n".repeat(50000) : "done",
        output_truncated: false,
      }));
      localStorage.setItem("ui.v2.blocksExtra:s-demo-0001", JSON.stringify(extra));
    });
    await page.getByTestId("console-mode-toggle").click();
    const feed = page.locator(".sc-feed");
    const cards = page.getByTestId("stream-turn-card");
    await page.getByTestId("stream-turn-expand").first().waitFor({ timeout: 5000 });
    await page.waitForFunction(() => document.querySelector(".sc-turn-cmd")?.textContent?.includes("demo-"));
    ck.check("200 回合仅挂载视口附近卡片", await cards.count() < 60, String(await cards.count()));
    ck.check("5 万行输出默认折叠", (await cards.last().textContent()).length < 3000);
    // 换行重排与用户上翻同帧发生，ResizeObserver 不应把人拉回底部。
    await feed.evaluate(el => { el.scrollTop = 0; el.style.paddingTop = "22px"; });
    await page.waitForFunction(() => document.querySelector(".sc-turn-cmd")?.textContent.includes("shutdown"), null, {timeout: 4000});
    ck.check("重排后保留手动上翻位置", await feed.evaluate(el => el.scrollTop < 20));
    ck.check("滚到最早记录只渲染局部", await cards.count() < 60);
    await page.locator(".sc-scroll-bottom").click();
    await page.waitForFunction(() => document.querySelector(".sc-feed").scrollTop > 1000);
    await page.waitForFunction(() => {
      const el = document.querySelector(".sc-feed");
      return el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
    }, null, { timeout: 3000 });
    ck.check("占位行展开后仍贴底", await feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
    await feed.evaluate(el => { el.scrollTop = 0; });
    await page.locator(".sc-scroll-bottom").waitFor({timeout: 3000});
    const composer = page.getByTestId("stream-composer-input");
    await composer.fill("echo FOLLOW_ME");
    await composer.press("Enter");
    await page.evaluate(() => {
      const key = "ui.v2.blocksExtra:s-demo-0001";
      const turns = JSON.parse(localStorage.getItem(key));
      turns.push({ ...turns[0], command: "echo FOLLOW_ME", output: "FOLLOW_ME", start: new Date().toISOString() });
      localStorage.setItem(key, JSON.stringify(turns));
      window.__t_terms.get("s-demo-0001").write("\x1b]133;D;0\x07");
    });
    await cards.last().filter({ hasText: "FOLLOW_ME" }).waitFor({timeout: 4000});
    ck.check("提交命令后恢复贴底", await feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
    await feed.evaluate(el => { el.scrollTop = 0; });
    await page.locator(".sc-scroll-bottom").waitFor({timeout: 3000});
    const rerun = cards.filter({ hasText: "df -h" }).first();
    await rerun.hover({ timeout: 3000 });
    await rerun.getByRole("button", { name: "重新执行该命令" }).click({ timeout: 3000 });
    ck.check("重新执行也恢复贴底", await feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight <= 1));
    const alternate = enable => page.evaluate(on => new Promise(resolve => {
      window.__t_terms.get("s-demo-0001").write(on ? "\x1b[?1049h" : "\x1b[?1049l", resolve);
    }), enable);
    await page.getByTestId("stream-composer-input").focus();
    await alternate(true);
    await feed.waitFor({ state: "hidden", timeout: 1500 });
    ck.check("备用屏接管键盘焦点", await page.evaluate(() =>
      document.activeElement.matches(".term-session.active .xterm-helper-textarea")));
    ck.check("备用屏隐藏流式输入", await page.getByTestId("stream-composer-input").count() === 0);
    await alternate(false);
    await feed.waitFor({ timeout: 1500 });
    ck.check("离开备用屏后恢复流式输入", await page.getByTestId("stream-composer-input").isVisible());
    ck.check("离开备用屏恢复输入焦点", await page.getByTestId("stream-composer-input")
      .evaluate(el => document.activeElement === el));
    const search = page.locator(".hb-search input");
    await search.focus();
    await alternate(true);
    await feed.waitFor({ state: "hidden", timeout: 1500 });
    await alternate(false);
    await feed.waitFor({timeout: 1500});
    ck.check("后台进出备用屏不打断主机搜索", await search.evaluate(el => document.activeElement === el));
  },
};
