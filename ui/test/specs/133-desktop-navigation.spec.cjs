module.exports = {
  title: "桌面主机信息、会话焦点与紧凑菜单",
  async run({ page, ck }) {
    await page.setViewportSize({ width: 1280, height: 800 });
    const prod = page.locator(".tab").filter({ hasText: "prod-1" }).first();
    await prod.click();
    const card = page.locator(".host-card[aria-current=true]").first();
    await card.waitFor();
    const lines = () => card.evaluate(el => {
      const name = el.querySelector(".host-name");
      const sub = el.querySelector(".host-sub");
      const a = name.getBoundingClientRect(), b = sub.getBoundingClientRect();
      return { top: a.top, left: a.left, height: el.offsetHeight, sub: b.height, fits: a.width >= name.scrollWidth - 1,
        visible: b.width > 0 && b.top >= a.bottom - 1 && b.bottom <= el.getBoundingClientRect().bottom + 1 };
    });
    for (const scale of [1, 1.25]) {
      await page.mouse.move(2, 2);
      await page.evaluate(s => document.documentElement.style.setProperty("--ui-font-scale", String(s)), scale);
      await page.waitForTimeout(220);
      const before = await lines();
      await card.hover();
      await page.waitForTimeout(220);
      const after = await lines();
      ck.check(`${scale} 主机两行可读，悬停不挪动`, before.visible && after.visible && before.fits && after.fits &&
        before.top === after.top && before.left === after.left && before.height === after.height, JSON.stringify({ before, after }));
    }
    await page.mouse.move(2, 2);
    await prod.focus();
    for (const [key, expected] of [["ArrowRight", "staging-1"], ["Home", "prod-1"], ["ArrowLeft", "staging-1"], ["ArrowRight", "prod-1"], ["End", "staging-1"]]) {
      await page.keyboard.press(key);
      const actual = await page.evaluate(() => ({
        focused: document.activeElement.querySelector(".tab-label")?.textContent,
        selected: document.querySelector('.tab[aria-selected="true"] .tab-label')?.textContent,
        ring: getComputedStyle(document.activeElement).outlineStyle,
      }));
      ck.check(`${key} 只移动焦点并显示焦点环`, actual.focused === expected && actual.selected === "prod-1" && actual.ring !== "none", JSON.stringify(actual));
    }
    await page.keyboard.press("Enter");
    await page.locator(".tab-active").filter({ hasText: "staging-1" }).waitFor();
    ck.eq("Enter 激活目标标签", await prod.getAttribute("aria-selected"), "false");
    await page.evaluate(() => { document.documentElement.dataset.density = "compact"; });
    ck.eq("紧凑密度保留单行布局", (await lines()).sub, 0);
    await page.locator(".tab-active").click({ button: "right" });
    const item = page.locator('[role="menuitem"]:visible').first();
    await item.waitFor({ timeout: 3000 });
    ck.check("125% 菜单行完整容纳文字", await item.evaluate(el =>
      el.clientHeight >= el.scrollHeight && el.offsetHeight >= 28 && getComputedStyle(el).minHeight === "28px"));
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale", "1"));
    ck.eq("默认字号紧凑密度菜单行高", (await item.boundingBox()).height, 28);
    await page.keyboard.press("Escape");
    await prod.click();
    await page.setViewportSize({ width: 960, height: 600 });
    const hint = page.getByTestId("tool-hint");
    const menu=page.locator(".session-toolbar .st-more");
    await menu.click();
    const searchItem=page.getByTestId("tools-search");
    ck.check("搜索菜单明示当前快捷键", (await searchItem.innerText()).includes("搜索终端内容") &&
      (await searchItem.locator("kbd").innerText()).length>1);
    await searchItem.click();
    await page.locator(".term-search input").waitFor({timeout:2000});
    await page.keyboard.press("Escape");
    const toolButton = page.getByTestId("persistent-enable-btn");
    await toolButton.hover();
    await hint.waitFor({ timeout: 2000 });
    ck.check("持久会话图标悬停有明确提示",(await hint.innerText()).includes("持久会话"));
    await page.keyboard.press("Escape");
    await hint.waitFor({ state: "hidden", timeout: 1500 });
    await page.mouse.move(2, 2);
    await toolButton.focus();
    await hint.waitFor({ timeout: 2000 });
    ck.check("键盘提示不抢焦点", await toolButton.evaluate(el => document.activeElement === el));
    await page.keyboard.press("Escape");
    await page.getByTestId("rb-files").hover();
    await hint.waitFor({ timeout: 2000 });
    ck.check("文件提示在右缘向内收，不截获点击", await hint.evaluate(el =>
      el.textContent === "文件面板" && el.getBoundingClientRect().right <= innerWidth - 8 &&
      getComputedStyle(el).pointerEvents === "none"));
    await page.mouse.move(2, 2);
    await hint.waitFor({ state: "hidden" });
    const style = await page.addStyleTag({ content: ".tool-hint { width: 78.375px }" });
    await page.getByTestId("rb-files").hover();
    await hint.waitFor({ timeout: 2000 });
    const inset = await hint.evaluate(el => innerWidth - el.getBoundingClientRect().right);
    ck.check("小数像素宽度也保留至少 8px 边距", inset >= 8, String(inset));
    await style.evaluate(el => el.remove());
    await page.getByTestId("rb-files").click();
    await page.getByTestId("tp-title").waitFor();
    ck.eq("文件面板打开即清除提示", await hint.count(), 0);
    await page.getByTestId("tp-close").click();
    await page.evaluate(() => { document.documentElement.style.setProperty("--ui-font-scale", "1.25"); });
    ck.check("最小窗口长读数不挤高侧栏或截断数值", await page.getByTestId("self-chip").evaluate(chip => {
      const clone = chip.cloneNode(true);
      chip.after(clone);
      const before = clone.offsetHeight;
      const [cpu, ram] = clone.querySelectorAll(".tb-self-val");
      cpu.textContent = "CPU 100.0%";
      ram.textContent = "12345 MB";
      const fits = before === clone.offsetHeight && clone.scrollWidth <= clone.clientWidth &&
        [cpu, ram].every(el => el.scrollWidth <= el.clientWidth + 1);
      clone.remove();
      return fits;
    }));
    await page.locator(".tab-all").click();
    const row = page.locator(".tm-right .tm-row").filter({ hasText: "staging-1" });
    ck.check("断开行保留独立的名称与活动状态", await row.evaluate(el => {
      const name = el.querySelector(".tab-label"), state = el.querySelector(".tm-state");
      return name.getBoundingClientRect().bottom <= state.getBoundingClientRect().top &&
        name.clientWidth >= name.scrollWidth && state.clientWidth >= state.scrollWidth &&
        !!el.querySelector(".tab-dot") && !!el.querySelector(".host-symbol");
    }));
  },
};
