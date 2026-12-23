module.exports = {
  title: "流式视图打开持久弹窗后，画面、活动标签与键盘目标一致",
  globalTabs: true,
  async run({page, ck}) {
    page.setDefaultTimeout(6000);
    const id = key => page.getByTestId(key);
    const streams = page.locator(".term-wrap .sc-root");
    const tab = sid => page.locator('.tab[data-sid="'+sid+'"]');
    await tab("s-demo-0001").click();
    await id("console-mode-toggle").click();
    await id("stream-console").waitFor();
    for (let i=0; i<3; i++) {
      await id("persistent-enable-btn").click();
      await id("persistent-name").waitFor();
      ck.eq("弹窗打开时只保留当前流式实例", await streams.count(), 1);
      await page.keyboard.press("Escape");
      await id("persistent-install-card").waitFor({state:"detached"});
      ck.eq("关窗后无重复渲染", await streams.count(), 1);
    }
    await id("console-mode-toggle").click();
    await streams.waitFor({state:"detached"});
    const local = page.locator('.host-card:has(.host-name:text-is("本机"))');
    await local.hover();
    await local.locator(".host-connect-btn").click();
    await page.locator(".tab-active").filter({hasText:"本机"}).waitFor();
    await page.waitForFunction(()=>document.activeElement.closest(".term-session.active")?.dataset.sid === document.querySelector(".tab-active")?.dataset.sid);
    ck.eq("本机输入目标上没有远端画面", await streams.count(), 0);
    await tab("s-demo-0001").click();
    await page.locator('.session-toolbar button[title^="分屏"]').click();
    await id("split-dir-lr").click();
    await page.locator(".split-menu .sm-item").filter({hasText:"staging-1"}).click();
    await page.locator(".div-lr").waitFor();
    ck.eq("分屏没有残留遮罩", await streams.count(), 0);
    await id("tabs-by-host").click();
    await page.locator(".host-card-main").filter({hasText:"noint-1"}).first().click();
    await id("host-empty").waitFor();
    ck.eq("主机起始页没有残留遮罩", await streams.count(), 0);
  }
};
