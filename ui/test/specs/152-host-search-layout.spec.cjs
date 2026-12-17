module.exports = {
  title: "主机搜索回车与收藏顺序一致，英文大字号弹窗完整",
  async run({page, ck}) {
    page.setDefaultTimeout(4500);
    await page.setViewportSize({width:960,height:600});
    const id = name => page.getByTestId(name);
    const query = page.locator(".hb-search input");
    const hosts = page.locator(".section:not([data-testid=local-host-section]) .host-name");
    await page.locator(".host-card").filter({hasText:"staging-1"}).click({button:"right"});
    await page.getByRole("menuitem", {name:/^收藏/}).click();
    await query.fill("10.0.0.1");
    await page.waitForFunction(() => document.querySelectorAll(".host-name").length === 4);
    ck.eq("收藏项在匹配列表之首", await hosts.first().innerText(), "staging-1");
    ck.check("搜索框只显示外层焦点环", await query.evaluate(el =>
      getComputedStyle(el).boxShadow === "none" && getComputedStyle(el.parentElement).boxShadow !== "none"));
    await query.press("Enter");
    const active = page.locator(".tab-active .tab-label");
    // staging-1 已断开。首次建连必须先确认指纹，不能直接复用 prod-1。
    const trust = page.locator(".hk-dialog .hk-fp");
    ck.check("回车不跳过置顶收藏", (await trust.innerText()).includes("staging-1"));
    await page.getByRole("button",{name:"信任并连接"}).click();
    await active.filter({hasText:"staging-1"}).waitFor();
    await query.fill("prod-1");
    await query.press("Enter");
    await active.filter({hasText:"prod-1"}).waitFor();
    await query.fill("10.0.0.1");
    await query.dispatchEvent("keydown", {key:"Enter",isComposing:true});
    ck.eq("组词回车保持原目标", await active.innerText(), "prod-1");
    await query.press("Enter");
    await active.filter({hasText:"staging-1"}).waitFor();
    ck.eq("防抖期间使用最新输入并遵循分组", await active.innerText(), "staging-1");
    await page.evaluate(() => {
      localStorage.setItem("ui.v2.locale","en");
      localStorage.setItem("ui.ui_font_scale","1.25");
    });
    await page.reload({waitUntil:"networkidle"});
    await id("rail-settings").click();
    await id("settings-cat-keys").click();
    ck.check("英文设置标题不横向裁切", await page.locator(".set-nav-txt").evaluateAll(rows =>
      rows.length >= 6 && rows.every(el => el.scrollWidth <= el.clientWidth + 1)));
    await id("settings-close").click();
    await page.locator(".tab").filter({hasText:"prod-1"}).first().click();
    await id("persistent-enable-btn").click();
    await page.locator(".pi-offline-toggle").click();
    await id("persistent-bundle-dir-input").waitFor();
    const dialog = page.locator(".pi-card");
    ck.check("离线安装说明、目录提示和按钮均已翻译",
      !/[\u4e00-\u9fff]/.test(await dialog.innerText() + await id("persistent-bundle-dir-input").getAttribute("placeholder")));
    const visibleField = el => {
      const r = el.getBoundingClientRect();
      const card = el.closest(".pi-card");
      const bounds = card.getBoundingClientRect();
      const footer = card.querySelector(".pi-actions").getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left >= bounds.left && r.right <= bounds.right &&
        r.top >= bounds.top && r.bottom <= footer.top &&
        [r.top + 3, r.bottom - 3].every(y => el.contains(document.elementFromPoint(r.left + r.width/2, y)));
    };
    const directory = id("persistent-bundle-dir-input");
    ck.check("展开离线选项后目录可直接输入", await directory.evaluate(visibleField));
    const tool = id("persistent-tool");
    await tool.selectOption("claude");
    await dialog.locator(".pi-agent-hint").waitFor();
    ck.check("出现提醒说明后目录仍可见", await directory.evaluate(visibleField));
    const name = id("persistent-name");
    ck.check("会话名与启动方式均完整可点击", await name.evaluate(visibleField) && await tool.evaluate(visibleField));
    ck.check("会话名保留输入空间", await name.evaluate(el => el.clientWidth >= 150));
    ck.check("完整显示 Claude Code 启动方式", await tool.evaluate(el => {
      const ctx = document.createElement("canvas").getContext("2d");
      const style = getComputedStyle(el);
      ctx.font = style.font;
      const textWidth = ctx.measureText(el.selectedOptions[0].text).width;
      return textWidth + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 24 <= el.clientWidth;
    }));
    await dialog.locator(".pi-body").evaluate(el => { el.scrollTop = 0; });
    ck.check("正文滚回顶部后仍能直接操作两个固定控件", await name.evaluate(visibleField) && await tool.evaluate(visibleField));
    ck.check("无需滚动即可点击两个完整按钮", await dialog.locator(".pi-actions button").evaluateAll(els =>
      els.length === 2 && els.every(el => {
        const r = el.getBoundingClientRect(), box = el.closest(".pi-card").getBoundingClientRect();
        return r.bottom <= box.bottom && r.top >= box.top &&
          el.contains(document.elementFromPoint(r.left + r.width / 2,r.bottom - 4));
      })));
  },
};
