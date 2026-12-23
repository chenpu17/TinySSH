// 在浏览器中验证布局和主题行为。模拟平台只覆盖标题栏的几何，不调用 Tauri。
const { BASE } = require("../harness.cjs");

module.exports = {
  title: "桌面标题栏、界面字号、主题过渡",
  async run({ page, ck }) {
    await page.setViewportSize({ width: 960, height: 600 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.locator(".tab").filter({ hasText: "prod-1" }).first().click();
    await page.waitForSelector(".metrics-bar .mhost");
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--ui-font-scale", "1.25");
      document.documentElement.dataset.density = "compact";
    });
    await page.waitForFunction(() => document.querySelector(".metrics-bar .mval")?.textContent.includes("%"));
    const fits = (el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
    for (const sel of [".mhost", ".host-card[aria-current=true] .host-addr", ".tab-active .tab-label"]) {
      ck.check(`125% 紧凑模式完整显示 ${sel}`, await page.locator(sel).first().evaluate(fits));
    }
    // 暂停按钮用伪元素向外扩展命中区，scrollWidth 含扩展量。量可见内容的边界。
    ck.check("主机名、CPU、内存、暂停按钮均在资源栏内", await page.locator(".metrics-bar").evaluate(el => {
      const box = el.getBoundingClientRect();
      const items = [...el.children].map(item => item.getBoundingClientRect()).filter(r => r.width);
      return items.length >= 4 && items.every(r => r.left >= box.left && r.right <= box.right + 0.5 &&
        r.top >= box.top - 0.5 && r.bottom <= box.bottom + 0.5);
    }));
    await page.evaluate(() => localStorage.setItem("ui.v2.locale", "en"));
    await page.goto(BASE + "/?autoupdater", { waitUntil: "networkidle" });
    await page.getByTestId("update-badge").waitFor();
    await page.getByTestId("rail-hosts").click();
    await page.evaluate(() => {
      const root = document.documentElement;
      root.style.setProperty("--ui-font-scale", "1.25");
      root.dataset.density = "compact";
      root.classList.add("native-chrome", "native-mac");
    });
    for (const platform of ["mac", "win"]) {
      if (platform === "win") {
        await page.evaluate(() => {
          document.documentElement.classList.replace("native-mac", "native-win");
          const controls = document.createElement("div");
          controls.className = "win-controls";
          for (let i = 0; i < 3; i++) controls.appendChild(document.createElement("button")).className = "wc-btn";
          document.querySelector(".titlebar").appendChild(controls);
        });
      }
      const geometry = await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const box = sel => document.querySelector(sel).getBoundingClientRect();
        const row = box(".tabbar-row"), brand = box(".tb-left"), tabs = box(".tabbar");
        const drag = document.elementFromPoint(tabs.right + 12, tabs.top + tabs.height / 2);
        return {
          left: brand.left, gap: row.left - brand.right, right: box(".update-badge").left - row.right,
          tabs: tabs.width, draggable: drag.hasAttribute("data-tauri-drag-region"),
          edge: document.querySelector(".win-controls")?.getBoundingClientRect().right,
        };
      });
      ck.check(`${platform} 品牌、更新按钮与标签互不遮挡，溢出时保留拖动区`,
        geometry.gap >= 0 && geometry.right >= 0 && geometry.tabs >= 120 && geometry.draggable &&
          (platform === "mac" ? geometry.left >= 84 : geometry.edge === 960), JSON.stringify(geometry));
    }
    for (const [width, height, density] of [[1440, 900, "comfortable"], [960, 600, "compact"]]) {
      await page.evaluate(d => { document.documentElement.dataset.density = d; }, density);
      await page.setViewportSize({ width, height });
      ck.check(`Windows ${width}：窗口按钮一直可点到屏幕顶边`, await page.evaluate(() =>
        document.elementFromPoint(innerWidth - 1, 0)?.closest(".wc-btn") === document.querySelector(".wc-btn:last-child")));
    }

    await page.getByTestId("rail-settings").click();
    const tiles = page.locator(".ts-themes .ts-opt");
    await tiles.first().waitFor();
    ck.check("英文大字号下深浅预览与主题名称完整", await tiles.evaluateAll(items =>
      items.every(el => el.querySelectorAll(".ts-swatch svg").length === 2 && el.scrollWidth <= el.clientWidth + 1)));
    await tiles.first().focus();
    await page.keyboard.press("ArrowDown");
    ck.check("方向键随网格换行，不提前应用配色", await tiles.evaluateAll(items => {
      const next = items.find(item => item.offsetTop > items[0].offsetTop);
      return document.activeElement === next && items[0].getAttribute("aria-pressed") === "true";
    }));
    await page.keyboard.press("Home");
    ck.check("Home 回到首个主题", await tiles.first().evaluate(el => document.activeElement === el));
    const choose = id => page.getByTestId("chrome-palette-" + id).click();
    const switching = () => page.evaluate(() => document.documentElement.classList.contains("theme-switching"));
    // 在页面内用原生定时完成两次点击与 155ms 检查，避免 Playwright 慢渲染下 click() 往返耗时吃掉 320ms 过渡窗口。
    const rapidPulse = await page.evaluate(async () => {
      const btn = (id) => document.querySelector(`[data-testid="chrome-palette-${id}"]`);
      const hasClass = () => document.documentElement.classList.contains("theme-switching");
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      btn("sage").click();
      const afterFirst = hasClass();
      await wait(200);
      btn("tokyo").click();
      const afterSecond = hasClass();
      await wait(155);
      // 距首次点击已超过 355ms（>320ms），距第二次点击约 155ms（<320ms）：仍带类即证明定时器被重置。
      const keptAfterReset = hasClass();
      return { afterFirst, afterSecond, keptAfterReset };
    });
    ck.check(
      "连续切换色板保留最后一次过渡",
      rapidPulse.afterFirst && rapidPulse.afterSecond && rapidPulse.keptAfterReset,
      JSON.stringify(rapidPulse),
    );
    await choose("eink");
    ck.check("墨水屏立即清除过渡", !(await switching()));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await choose("tokyo");
    ck.check("减少动态效果下换色无过渡", !(await switching()) &&
      await page.locator(".settings-pane").evaluate(el => getComputedStyle(el).animationName === "none"));
  },
};
