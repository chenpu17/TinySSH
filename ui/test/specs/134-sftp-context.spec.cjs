module.exports = {
  title: "文件面板的光标、会话隔离与异步目标",
  async run({ page, ck }) {
    // 仅在演示页拦截指定操作。其余读写仍由同一个 demo 后端完成。
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const source = JSON.stringify(url.href);
      await route.fulfill({ contentType: "application/javascript", body: `
        export * from ${source};
        import { invoke as original } from ${source};
        window.downloadRequests = [];
        export async function invoke(cmd, args) {
          if (cmd === "download_file") window.downloadRequests.push(args);
          if ((cmd === "sftp_resolve_path" && args.path === "/root") || cmd === "pick_save_dir") {
            await new Promise(resolve => { window.finishRequest = resolve; });
            delete window.finishRequest;
          }
          return original(cmd, args);
        }
      ` });
    });
    await page.reload({ waitUntil: "networkidle" });
    const id = name => page.getByTestId(name);
    const tab = label => page.locator(".tab").filter({ hasText: label }).first();
    const prod = tab("prod-1"), other = tab("staging-1");
    await prod.click();
    const origin = await prod.getAttribute("data-sid");
    await id("rb-files").click();
    await id("sftp-list").waitFor();
    const filter = page.locator(".sftp-filter");
    const cursor = () => page.locator(".sftp-row.cursor").getAttribute("data-name");
    await page.locator('[data-name="access.log"]').click();
    await page.locator(".sftp-columns button").first().click();
    ck.eq("排序后光标仍在同一个文件", await cursor(), "access.log");
    await filter.fill("error");
    ck.eq("光标行被过滤后不自动改投别的文件", await page.locator(".sftp-row.cursor").count(), 0);
    await filter.fill("log");
    await filter.press("ArrowDown");
    ck.eq("向下进入第一条匹配结果", await cursor(), "error.log");
    await page.keyboard.press("Shift+ArrowDown");
    ck.eq("Shift 延伸选区", await page.locator(".sftp-row.sel").count(), 2);
    await filter.fill("access");
    ck.eq("保留已选项并明确未显示的数量", await page.locator(".sftp-hidden-count").innerText(), "其中 1 项未显示");
    await id("sftp-by-path-btn").click();
    const path = page.locator(".xfer-input input").first();
    await path.fill("/var/log/nginx/access.log");
    await other.click();
    ck.eq("切走不携带路径草稿", await id("sftp-by-path-btn").getAttribute("aria-pressed"), "false");
    ck.eq("新会话无上一个会话的筛选词", await filter.inputValue(), "");
    await prod.click();
    ck.eq("切回恢复筛选", await filter.inputValue(), "access");
    ck.eq("切回恢复路径草稿", await path.inputValue(), "/var/log/nginx/access.log");
    await filter.press("Escape");
    ck.check("Esc 只清筛选，保留列表与选区", await filter.inputValue() === "" && await page.locator(".sftp-row.sel").count() === 2);
    await id("sftp-saveas-toggle").click();
    await id("sftp-sel-download").click();
    const blocked = () => page.waitForFunction(() => !!window.finishRequest, null, { timeout: 3000 });
    await blocked();
    await other.click();
    await page.evaluate(() => window.finishRequest());
    await page.waitForFunction(() => window.downloadRequests.length === 2, null, { timeout: 3000 });
    const requests = await page.evaluate(() => window.downloadRequests);
    ck.check("选择保存目录期间切换会话，整批下载仍使用初始会话",
      requests.every(r => r.sid === origin) && new Set(requests.map(r => r.remote)).size === 2);
    await prod.click();
    await page.locator(".sftp-address > button").click();
    const input = id("sftp-path-input");
    await input.fill("/root");
    await input.press("Enter");
    await blocked();
    await input.fill("/var/log");
    await input.press("Enter");
    await id("sftp-crumbs").waitFor({ timeout: 3000 });
    await page.evaluate(() => window.finishRequest());
    await page.waitForTimeout(240);
    ck.eq("旧目录晚到，仍显示最后一次输入的目录", await id("sftp-crumbs").getAttribute("title"), "/var/log");
    await page.locator('.sftp-nav [aria-label="返回"]').click();
    await id("sftp-list").waitFor();
    ck.eq("过期请求不进入浏览历史", await id("sftp-crumbs").getAttribute("title"), "/var/log/nginx");
    await page.locator('.sftp-nav [aria-label="前进"]').click();
    await page.locator('[data-name="nginx"]').waitFor({ timeout: 3000 });
    ck.eq("前进恢复最后一次导航", await id("sftp-crumbs").getAttribute("title"), "/var/log");
  },
};
