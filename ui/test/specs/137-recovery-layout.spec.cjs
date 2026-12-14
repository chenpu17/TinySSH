module.exports = {
  title: "流式草稿、分屏焦点与小窗重连入口",
  async run({ page, ck }) {
    const id = name => page.getByTestId(name);
    const recovery = id("session-recovery");
    const draft = id("stream-composer-input");
    const feed = page.locator(".sc-feed");
    const drop = sid => page.evaluate(sid => window.__demoInvoke("demo_drop_session", {
      sid, recoverOnAttempt: 0,
    }), sid);
    const gap = () => feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight);
    const size = height => page.setViewportSize({ width: 960, height });
    await size(600);
    const prod = page.locator(".tab").filter({ hasText: "prod-1" }).first();
    const sid = await prod.getAttribute("data-sid");
    await prod.click();
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    await id("console-mode-toggle").click();
    await draft.fill("echo unsent");
    await page.locator(".sc-turn-cmd").first().waitFor();
    await drop(sid);
    await recovery.locator(".recovery-step").waitFor({ timeout: 3000 });
    const [card, list, input] = await Promise.all([recovery, feed, draft].map(el => el.boundingBox()));
    ck.check("125% 下恢复提示、输出、草稿互不遮挡", card.y + card.height <= list.y + 1 &&
      list.height > 100 && list.y + list.height <= input.y + 1 && input.y + input.height < 600);
    ck.check("断线仍能看到最后一行", Math.abs(await gap()) <= 1);
    ck.check("保留草稿且禁用发送", await draft.isDisabled() && await draft.inputValue() === "echo unsent");
    await recovery.getByText("停止重试").click();
    await recovery.getByText("重连恢复").click();
    await recovery.waitFor({ state: "hidden", timeout: 4000 });
    await page.waitForFunction(() => document.activeElement.matches(".sc-composer-input"));
    ck.eq("重连回到原草稿", await draft.inputValue(), "echo unsent");
    ck.check("恢复后继续贴底", Math.abs(await gap()) <= 1);
    await feed.evaluate(el => { el.scrollTop = 100; });
    await page.locator(".sc-scroll-bottom").waitFor();
    await drop(sid);
    await recovery.locator(".recovery-step").waitFor({ timeout: 3000 });
    ck.check("主动上翻时保持阅读位置", Math.abs(await feed.evaluate(el => el.scrollTop) - 100) <= 1);
    await id("rb-files").click();
    const files = page.locator(".task-panel.tp-full");
    await files.getByText(/断线前的目录快照/).waitFor();
    ck.eq("文件完整视图承接唯一的恢复操作", await recovery.count(), 1);
    ck.check("断线时禁用远程操作", await id("sftp-upload-btn").isDisabled() &&
      await id("sftp-mkdir-btn").isDisabled() && await files.getByLabel("刷新", { exact: true }).isDisabled());
    ck.check("流式终端被覆盖时不接收键盘输入", await id("stream-console").evaluate(el => el.inert));
    await recovery.getByText("停止重试").click();
    await recovery.getByText("重连恢复").click();
    const filter = files.locator(".sftp-filter");
    await filter.fill("log");
    await recovery.waitFor({ state: "hidden", timeout: 4000 });
    ck.check("文件筛选不中断，恢复远程操作", await filter.evaluate(el =>
      el.value === "log" && document.activeElement === el) && await id("sftp-upload-btn").isEnabled());
    await id("tp-close").click();
    await page.waitForFunction(() => document.activeElement.matches(".sc-composer-input"));
    ck.eq("关闭面板仍可继续编辑草稿", await draft.inputValue(), "echo unsent");
    await id("console-mode-toggle").click();

    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await id("split-dir-tb").click();
    await page.locator(".split-menu .sm-item").filter({ hasText: "staging-1" }).click();
    const top = page.locator(".term-session.pane-top");
    const other = page.locator(".term-session.pane-bottom");
    const otherSid = await other.getAttribute("data-sid");
    const originalFocus = () => top.evaluate(el => el.querySelector(".xterm-helper-textarea") === document.activeElement);
    const retry = other.getByTestId("pane-scrim-reconnect");
    const stop = other.getByTestId("pane-scrim-stop");
    await top.click();
    await retry.click();
    await other.getByText("正在手动重连").waitFor();
    ck.check("手动重连不允许重复提交或停止", await retry.isDisabled() && !await stop.isVisible());
    await retry.waitFor({ state: "hidden", timeout: 4000 });
    ck.check("操作另一格的恢复按钮不转移键盘输入", await originalFocus());
    await drop(otherSid);
    await other.locator(".pane-scrim-state").filter({ hasText: /自动重连.*\d \/ 3/ }).waitFor({ timeout: 3000 });
    ck.check("自动重试时仅提供停止操作", await stop.isVisible() && !await retry.isVisible());
    await drop(sid);
    await stop.click();
    await retry.waitFor();
    ck.check("停止一格重试不影响另一格", await top.getByTestId("pane-scrim-stop").isVisible());
    ck.eq("双格时不再额外遮挡终端", await recovery.count(), 0);
    await size(410);
    await recovery.getByText("停止重试").click({ timeout: 1800 });
    await recovery.getByText("重连恢复").waitFor();
    ck.eq("退化成单格后保留当前会话恢复操作", await recovery.locator("bdi").innerText(), "prod-1");
    await size(600);
    await top.getByTestId("pane-scrim-reconnect").waitFor();
    ck.eq("放大后恢复各自的重连操作", await page.locator(".pane-dead [data-testid=pane-scrim-reconnect]:visible").count(), 2);
    ck.eq("全局提示同时撤下", await recovery.count(), 0);
  },
};
