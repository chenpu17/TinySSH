module.exports = {
  title: "正式版只读预览 Beta 变更与逐项确认",
  async run({ page, ck }) {
    page.setDefaultTimeout(6500);
    const id = key => page.getByTestId(key);
    const open = async () => {
      await page.locator(".hb-settings").click();
      await id("settings-cat-credentials").click();
    };
    await open();
    ck.eq("预发布版没有回迁入口", await id("beta-migration").count(), 0);
    await page.setViewportSize({ width: 960, height: 600 });
    await page.goto(new URL("/?betaSync=available", page.url()).href, { waitUntil: "networkidle" });
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1.25"));
    ck.check("启动提醒说明退出 Beta 和设置路径", (await page.locator("body").innerText()).includes("退出 Beta 后，可在设置"));
    await open();
    const run = id("beta-run");
    await run.click();
    const card = id("beta-migration");
    await id("beta-host:h").waitFor();
    ck.check("默认不选任何项目", await run.isDisabled() && !await card.locator(":checked").count());
    ck.check("窄窗大字无水平溢出", await card.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    ck.check("两侧差异与冲突可核对",
      await card.evaluate(e => ["冲突","staging","test","SHA256:trusted"].every(x => e.textContent.includes(x))));
    ck.check("指纹冲突禁选", await id("beta-host:p").isDisabled());
    await id("beta-host:h").check();
    ck.check("缺凭据时不可确认", await run.isDisabled());
    await id("beta-key:k").check();
    ck.check("依赖勾选后可提交", await run.isEnabled());
    await id("beta-host:d").check();
    ck.check("明确提示删除数量", (await card.innerText()).includes("删除 1 项"));
    await card.getByRole("button", {name:"取消"}).click();
    await run.click();
    await id("beta-host:c").waitFor();
    ck.eq("取消再预览清空所有选择", await card.locator(":checked").count(), 0);
    await id("beta-key:pw").check();
    ck.check("密码不能脱离主机单独导入",await run.isDisabled() && (await card.innerText()).includes("密码需随关联主机导入"));
    ck.check("两侧同名同地址也能识别换凭据",(await id("beta-host:worker").locator("..").innerText()).includes("登录凭据有变更"));
    await id("beta-host:worker").check();
    ck.check("主机和新密码一起勾选后允许导入",await run.isEnabled());
    await id("beta-key:pw").uncheck();
    ck.check("取消新密码后不允许仅更新主机",await run.isDisabled());
    await id("beta-host:worker").uncheck();
    await id("beta-host:app").check();
    ck.check("目标需核对上游跳板端口",await run.isDisabled() && (await id("beta-host:app").locator("..").innerText()).includes("edge:2223"));
    await id("beta-host:edge").check();
    ck.check("确认整条跳板路径后可导入",await run.isEnabled());
    await id("beta-host:app").uncheck();
    await id("beta-host:edge").uncheck();
    await id("beta-host:c").check();
    await run.click();
    await card.getByRole("status").waitFor();
    ck.check("确认后关闭预览并显示结果", !await card.locator(".bm-list").count() &&
      (await card.innerText()).includes("未写入文件"));
  },
};
