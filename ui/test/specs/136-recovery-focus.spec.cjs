module.exports = {
  title: "重连保留输入目标，各会话独立显示恢复状态",
  async run({ page, ck }) {
    const tab = name => page.locator(".tab").filter({ hasText: name }).first();
    const active = () => page.locator(".tab-active").getAttribute("data-sid");
    const drop = sid => page.evaluate(id => window.__demoInvoke("demo_drop_session", {
      sid: id, recoverOnAttempt: 0,
    }), sid);
    const recovery = page.getByTestId("session-recovery");
    const retry = recovery.getByText("停止重试");
    const foreground = tab("prod-1"), background = tab("staging-1");
    await page.setViewportSize({ width: 960, height: 600 });
    await foreground.click();
    await page.waitForTimeout(400);
    const prod = await active(), staging = await background.getAttribute("data-sid");
    await page.locator(".tab-all").click();
    await page.getByTitle("重连该会话").click();
    await page.waitForTimeout(1300);
    ck.eq("从会话列表重连不切换标签", await active(), prod);
    ck.check("原终端仍可输入", await page.evaluate(() => document.activeElement.classList.contains("xterm-helper-textarea")));
    ck.check("后台主机重连完成", (await background.getAttribute("title")).includes("待核实"));
    await drop(staging);
    await drop(prod);
    await recovery.locator(".recovery-step").waitFor({ timeout: 3500 });
    await background.click();
    await recovery.locator(".recovery-step").waitFor({ timeout: 1500 });
    ck.eq("另一主机有独立的进度和身份", await recovery.locator("bdi").innerText(), "staging-1");
    await retry.click();
    await recovery.getByText("重连恢复").waitFor({ timeout: 2000 });
    ck.eq("桌面断线只有一个重连入口", await page.getByText("重连恢复", { exact: true }).count(), 1);
    ck.eq("断开不重复显示底部接入提示", await page.locator(".attach-hint").count(), 0);
    await foreground.click();
    ck.check("停止 staging 的重试不打断 prod", await retry.isVisible() && await recovery.locator(".recovery-step").isVisible());
    await retry.click();
    await recovery.getByText("重连恢复").click();
    await recovery.getByText("正在手动重连").waitFor({ timeout: 2000 });
    ck.eq("手动重连不显示停止自动重试按钮", await retry.count(), 0);
    await page.getByTestId("rb-files").click();
    const filter = page.locator(".sftp-filter");
    await filter.fill("log");
    await page.waitForTimeout(1200);
    ck.check("前台重连完成后不打断文件筛选", await filter.evaluate(el => el.value === "log" && el === document.activeElement));
    await page.getByTestId("tp-close").click();
    await background.click();
    await recovery.getByText("重连恢复").click();
    await foreground.click();
    await page.waitForTimeout(1200);
    ck.eq("手动重连中主动切走，完成时保持新标签", await active(), prod);
  },
};
