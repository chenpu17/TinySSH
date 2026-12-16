// 运行时可指定 TINYSSH_UI_SHOTS 保存演示数据截图，用于人工复核画面。
const path = require("node:path");

module.exports = {
  title: "SSH 工作流实景检查：错误卡片、文件、分屏与首次持久授权",
  async run({ page, ck }) {
    page.setDefaultTimeout(6000);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const id = name => page.getByTestId(name);
    const settle = () => page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    const shot = async name => {
      await settle();
      const dir = process.env.TINYSSH_UI_SHOTS;
      if (dir) await page.screenshot({ path: path.join(dir, name + ".png"), animations: "disabled" });
    };
    // 仅 isVisible() 无法发现被裁掉、覆盖或移到视口外的控件。
    const accessible = el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth &&
        r.top >= 0 && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth + 1 &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    };
    const prod = page.locator(".tab").filter({ hasText: "prod-1" }).first();
    await prod.click();
    const sid = await prod.getAttribute("data-sid");
    const entry = id("persistent-enable-btn");
    await page.locator(".term-session.active .xterm-screen").waitFor();
    await page.evaluate(sid => {
      const rows = [
        ["whoani", 127, "zsh: command not found: whoani"],
        ["?", 1, "zsh: no matches found: ?"],
        ["printf '100%%'", 0, "100%"],
      ].map(([command, exit_code, output], i) => ({
        command, exit_code, output, source:"human", output_truncated:false,
        start:new Date(i*1000).toISOString(), end:new Date(i*1000+30).toISOString(),
      }));
      localStorage.setItem("ui.v2.blocksExtra:" + sid, JSON.stringify(rows));
    }, sid);
    for (const [width, height, scale, tone] of [[1307,780,"1","浅色"],[960,600,"1.25","深色"]]) {
      await page.setViewportSize({width, height});
      await id("rail-settings").click();
      await id("ui-font-scale-select").selectOption(scale);
      await page.locator(".ts-appearance button").filter({hasText:tone}).first().click();
      await id("settings-close").click();
      await shot(width + "-classic");
      ck.check(width + " 持久入口未被标签遮住", await entry.locator("svg").isVisible() && await entry.getAttribute("aria-label") === "持久会话" && await entry.evaluate(accessible));
      await entry.click();
      await page.locator(".pi-offline-toggle").click();
      await id("persistent-bundle-dir-input").fill("/tmp/demo/sessiond");
      await shot(width + "-install");
      ck.check(width + " 离线安装可见且可点击", await page.locator(".pi-actions .sc-send-btn").evaluate(accessible));
      await page.getByRole("button", {name:/暂不安装/}).click();
      ck.eq(width + " 取消后原连接保留", await page.locator(".tab-active").getAttribute("data-sid"), sid);
      await id("console-mode-toggle").click();
      const composer = id("stream-composer-input");
      await composer.waitFor();
      const last = id("stream-turn-card").last();
      await last.getByText("100%", {exact:true}).waitFor();
      await shot(width + "-stream");
      const error = id("stream-turn-card").filter({hasText:"whoani"});
      ck.eq(width + " 错误正文完整", await error.locator(".sc-pre").innerText(), "zsh: command not found: whoani");
      ck.check(width + " 末条输出及输入框可达", await last.locator(".sc-pre").evaluate(accessible) &&
        await composer.evaluate(accessible));
      await id("rb-files").click();
      await id("sftp-list").waitFor();
      await page.locator(".sftp-filter").fill("error");
      await page.locator('[data-name="error.log"]').waitFor();
      await shot(width + "-files");
      ck.check(width + " 文件过滤不占用命令输入", await page.locator(".sftp-filter").evaluate(accessible) &&
        await composer.inputValue() === "");
      await page.locator(".sftp-filter").fill("");
      await id("rb-files").click();
      await page.locator('.session-toolbar button[title^="分屏"]').click();
      await id("split-dir-lr").click();
      await page.locator(".split-menu .sm-item").filter({hasText:"staging-1"}).click();
      await page.locator(".pane-div.div-lr").waitFor();
      await page.locator(".pane-left").click();
      await shot(width + "-split");
      ck.check(width + " 分屏只显示两块经典画布", !await composer.count() && !await entry.count() &&
        await page.locator("#term .xterm-screen:visible").count() === 2);
      await page.locator('.session-toolbar button[title^="退出分屏"]').click();
      await composer.waitFor();
      ck.eq(width + " 返回流式原会话", await page.locator(".tab-active").getAttribute("data-sid"), sid);
      await id("console-mode-toggle").click();
    }
  },
};
