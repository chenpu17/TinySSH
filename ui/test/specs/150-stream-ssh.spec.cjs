module.exports = {
  title: "SSH 流式视图缺少命令标记时可按主机启用 Shell 集成",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({ width: 960, height: 600 });
    const id = name => page.getByTestId(name);
    const host = page.locator(".host-card").filter({hasText: "noint-1"}).first();
    await host.locator(".host-card-main").click();
    await page.locator(".hk-actions button").filter({hasText:"信任并连接"}).click();
    await page.locator(".tab-active").filter({hasText:"noint-1"}).waitFor();
    await id("console-mode-toggle").click();
    const notice = page.locator(".toast").filter({hasText:"此主机未启用 Shell 集成"});
    await notice.waitFor();
    ck.eq("关闭集成时保留经典画布", await id("stream-console").count(), 0);
    await notice.locator(".toast-act").click();
    const toggle = id("host-shell-integration");
    ck.check("按主机明确选择，默认保留关闭", !await toggle.isChecked());
    await toggle.check();
    await page.getByRole("button", { name: "保存修改", exact: true }).click();
    await toggle.waitFor({state:"detached"});
    const hosts = await page.evaluate(() => window.__demoInvoke("list_hosts", {}));
    ck.check("设置保存到原主机", hosts.find(h => h.id === "h-noint").shell_integration === true);
    ck.check("保存不关闭已有连接", (await page.locator(".tab-active").textContent()).includes("noint-1"));
    await page.evaluate(async () => {
      const sid = document.querySelector(".tab-active").dataset.sid;
      await new Promise(resolve => window.__t_terms.get(sid).write("\x1b]133;A\x07", resolve));
    });
    await id("console-mode-toggle").click();
    await id("stream-composer-input").waitFor();
    ck.check("出现真实标记后可切换", await id("stream-composer-input").isVisible());
  },
};
