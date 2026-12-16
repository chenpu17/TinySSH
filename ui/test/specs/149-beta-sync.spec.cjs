const { BASE } = require("../harness.cjs");

module.exports = {
  title: "Beta 启动同步告知与缺失密码补录",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    await page.setViewportSize({ width: 960, height: 600 });
    const load = scenario => page.goto(BASE + "/?betaSync=" + scenario, { waitUntil: "networkidle" });
    const toast = text => page.locator(".toast").filter({ hasText: text });
    await load("partial");
    const report = toast("已从正式版单向同步");
    ck.eq("只提示一次", await report.count(), 1);
    ck.check("明示数量和补录方式", (await report.innerText()).includes("1 台主机的密码无法解密"));
    const badge = page.getByTestId("host-needs-password");
    ck.check("缺少密码的主机有标记", await badge.isVisible());
    await badge.click();
    const field = page.locator("#ah-password-new");
    await field.waitFor();
    ck.eq("未回填不可解密的密码", await field.inputValue(), "");
    const save = page.getByRole("button", { name: "保存修改", exact: true });
    await save.click();
    ck.check("空密码不可保存", await field.isVisible());
    await field.fill(require("node:crypto").randomBytes(12).toString("hex"));
    await save.click();
    await badge.waitFor({ state: "detached" });
    ck.eq("补录后移除提示标记", await badge.count(), 0);
    await load("current");
    ck.eq("无变化时也提示", await toast("无新增或更新").count(), 1);
    await load("missing");
    ck.eq("无正式库时提示", await toast("未找到正式版主机库").count(), 1);
    await load("failed");
    ck.eq("出错可以看到恢复建议", await toast("请检查主密钥和数据库版本").count(), 1);
    await toast("同步失败").locator(".toast-x").click();
    ck.eq("可手动关闭", await toast("同步失败").count(), 0);
  },
};
