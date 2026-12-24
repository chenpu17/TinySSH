// 200 标签改名跨重启/恢复回归测试：
//   A 久置运行（>2 分钟未改结构）后受控退出冲刷（flushExit）刷新 saved_at，
//     单标签自定名与分屏组名在「恢复上次现场」后全部完整回来
//   B 持久会话在线改名同步 Vault 索引、离线侧栏改名同步修补存档与 Vault，
//     重启恢复后保留最新名字且不被旧存档覆盖；清空名字后接回不复活旧名
const poll = async (page, fn, arg, tmo = 6000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};

const blob = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}"));

const tabsInfo = (page) => page.evaluate(() =>
  [...document.querySelectorAll(".tab")].map((t) => ({
    gid: t.dataset.gid ?? null,
    sid: t.dataset.sid,
    text: t.querySelector(".tab-label")?.textContent ?? "",
    pane: t.classList.contains("tab-pane"),
  })));

const closeDemoTabs = async (page) => {
  for (let i = 0; i < 4; i++) {
    const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
    if (n === 0) break;
    await page.evaluate(() => document.querySelector(".tab .tab-x")?.click());
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll(".confirm-mask button")].find((b) =>
        /关闭|断开|确认/.test(b.textContent ?? ""),
      );
      btn?.click();
    });
    await page.waitForTimeout(300);
  }
};

module.exports = {
  title: "标签改名与持久会话别名跨重启恢复",
  async run({ page, ck }) {
    page.setDefaultTimeout(6500);
    await page.setViewportSize({ width: 1280, height: 760 });
    await page.evaluate(() => { localStorage.setItem("ui.hostTabs", "0"); });
    await page.reload({ waitUntil: "networkidle" });

    // ── A：久置运行 >2 分钟后退出冲刷，单标签名 + 分屏组名经「恢复上次现场」原样回来 ──
    await page.locator(".tab").first().waitFor();
    // 补开第 3 张标签（本机终端），以便同时验证 1 张单标签 + 1 张两格分屏组
    await page.locator(".host-card-main").filter({ hasText: "本机" }).first().click();
    await page.waitForFunction(() => document.querySelectorAll(".tab").length >= 3);
    // 改第一张单标签名
    await page.locator(".tab").nth(0).locator(".tab-label").dblclick();
    await page.locator(".tab-rename").fill("发布机");
    await page.locator(".tab-rename").press("Enter");
    ck.check("单标签改名已写入存档", await poll(page, () => {
      const w = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      return w.tabs?.tabs?.[0]?.title === "发布机" && w.tabs?.tabs?.[0]?.panels?.[0]?.title === "发布机";
    }));

    // 第二张与第三张组成分屏并改组名（切到第 2 张 → 右键第 3 张 → 分屏）
    await page.locator(".tab").nth(1).click();
    await page.evaluate(() => {
      const tab = document.querySelectorAll(".tab")[2];
      tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 400, clientY: 130 }));
    });
    await page.locator(".ctx-menu [role=menuitem]").filter({ hasText: "分屏" }).first().click();
    await page.locator(".tab.tab-pane").waitFor();
    await page.locator(".tab.tab-pane .tab-label").dblclick();
    await page.locator(".tab-rename").fill("联合调试");
    await page.locator(".tab-rename").press("Enter");
    ck.check("分屏组改名已写入存档", await poll(page, () => {
      const w = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      return w.tabs?.tabs?.some((t) => t.split && t.title === "联合调试");
    }));

    // 模拟运行 10 分钟未动结构（盘上 saved_at 陈旧超过 SAME_RUN_SLACK_MS）
    const oldAt = Date.now() - 10 * 60_000;
    await page.evaluate((ts) => {
      const w = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      w.tabs.saved_at = ts;
      localStorage.setItem("ui.v2.workspace", JSON.stringify(w));
    }, oldAt);

    // 触发受控退出前冲刷（与 confirmQuit / autoUpdate 共用同一路径）
    await page.evaluate(() => window.__t_workspace.flushExit());
    const afterFlush = await blob(page);
    ck.check("受控退出冲刷强制刷新陈旧 saved_at", (afterFlush.tabs?.saved_at ?? 0) > oldAt + 5 * 60_000);
    ck.check("冲刷后单标签名与分屏组名均保留",
      afterFlush.tabs?.tabs?.some((t) => !t.split && t.title === "发布机")
      && afterFlush.tabs?.tabs?.some((t) => t.split && t.title === "联合调试"));

    // 用刚冲刷后的最新快照时刻构造退出快照，经「恢复上次现场」验证完整恢复
    const snapNow = new Date().toISOString();
    const restoreSeed = afterFlush.tabs.tabs.flatMap((tab) =>
      tab.panels.map((p) => ({
        host_id: p.host_id,
        saved_at: snapNow,
        tmux_session: p.tmux ?? null,
        tmux_panes: p.panes ?? [],
        tab_name: p.title ?? null,
        local_shell: p.shell ?? null,
        view_id: p.view_id ?? null,
        checkpoint: {
          cols: 80, rows: 24, active_buffer: 0,
          buffers: [
            { lines: ["ready"], alt: false },
            { lines: [], alt: true },
          ],
          cursor: { x: 0, y: 0, visible: true, style: "block" },
          modes: {}, title: null,
        },
      })),
    );
    await page.evaluate((entries) => {
      localStorage.setItem("ui.v2.restore", JSON.stringify(entries));
    }, restoreSeed);
    await page.reload({ waitUntil: "networkidle" });
    await closeDemoTabs(page);
    await page.locator('[data-testid="restore-scene"]').waitFor();
    await page.locator('[data-testid="restore-scene"]').click();
    // 演示域里 staging-1 恢复时会弹 TOFU 指纹确认，自动放行直到恢复遮罩消失
    const dl = Date.now() + 15000;
    while (Date.now() < dl) {
      const done = await page.evaluate(() => !document.querySelector('[data-testid="restore-mask"]'));
      if (done) break;
      await page.evaluate(() => {
        const b = [...document.querySelectorAll(".hk-dialog button")].find((x) =>
          (x.textContent ?? "").includes("信任并连接"),
        );
        b?.click();
      });
      await page.waitForTimeout(200);
    }
    await page.waitForSelector('[data-testid="restore-mask"]', { state: "hidden", timeout: 5000 });
    ck.check("恢复上次现场同时还原单标签名与分屏组名", await poll(page, () => {
      const ts = [...document.querySelectorAll(".tab")].map((t) => ({
        text: t.querySelector(".tab-label")?.textContent ?? "",
        pane: t.classList.contains("tab-pane"),
      }));
      return ts.some((t) => !t.pane && t.text === "发布机")
        && ts.some((t) => t.pane && t.text === "联合调试");
    }, undefined, 8000));
    const restoredNames = await page.evaluate(() => window.__demoInvoke("list_sessions", {}));
    ck.check("恢复后后端会话句柄仍同步单标签名", restoredNames.some((s) => s.tab_name === "发布机"));

    // ── B：持久会话在线改名 + 离线侧栏改名，重启恢复不回退旧名；清空改名不复活旧名 ──
    await page.evaluate(() => {
      localStorage.removeItem("ui.v2.restore");
      localStorage.removeItem("ui.v2.workspace");
      localStorage.removeItem("ui.persistentHistory.v1");
      sessionStorage.removeItem("demo.sessiond");
      localStorage.setItem("ui.hostTabs", "1");
    });
    await page.reload({ waitUntil: "networkidle" });

    const id = (name) => page.getByTestId(name);
    const rows = id("host-persistent-session");
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("persistent-enable-btn").click();
    await id("persistent-name").fill("初始持久");
    await page.locator(".pi-actions .sc-send-btn").click();
    await page.waitForFunction(() => document.querySelector(".hp-session[aria-current=true]"));

    // 在线改名为「主服务」
    await page.locator(".tab-active .tab-label").dblclick();
    await page.locator(".tab-rename").fill("主服务");
    await page.locator(".tab-rename").press("Enter");
    await rows.getByText("主服务").waitFor();
    const refsAfterOnline = await page.evaluate(() => window.__demoInvoke("list_persistent_refs", {}));
    ck.eq("持久会话在线改名同步更新 Vault 索引名称", refsAfterOnline[0]?.name, "主服务");

    // 记住此时的存档（包含持久会话「主服务」），模拟重启后未重连前在侧栏离线改名为「灰度服务」
    ck.check("持久会话在线改名写入工作空间存档", await poll(page, () => {
      const w = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      return w.tabs?.tabs?.some((t) => t.panels?.some((p) => p.persistent && p.title === "主服务"));
    }));
    const savedWsWithPersistent = await blob(page);
    await page.reload({ waitUntil: "networkidle" });
    await page.evaluate(async (refs) => {
      for (const item of refs.slice().reverse()) await window.__demoInvoke("save_persistent_ref", { item });
    }, refsAfterOnline);
    // 切换一次会话激活，触发真实重启后的 Vault 索引刷新，再清空在线会话并写入待恢复的工作空间存档
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.evaluate(async (w) => {
      const list = await window.__demoInvoke("list_sessions", {});
      for (const s of list) await window.__demoInvoke("close_session", { sid: s.id });
      localStorage.setItem("ui.v2.workspace", JSON.stringify(w));
    }, savedWsWithPersistent);
    await page.waitForFunction(() => document.querySelectorAll(".tab").length === 0);
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await rows.filter({ hasText: "主服务" }).first().waitFor();
    await rows.filter({ hasText: "主服务" }).first().click({ button: "right" });
    await id("session-menu").waitFor();
    await id("session-menu").getByText("重命名会话").click();
    await id("session-name").fill("灰度服务");
    await id("session-name").press("Enter");
    await rows.getByText("灰度服务").waitFor();
    ck.check("离线改名同步修补工作空间存档标题", await poll(page, () => {
      const w = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      return w.tabs?.tabs?.some((t) => t.panels?.some((p) => p.persistent && p.title === "灰度服务"));
    }));
    const refsAfterOffline = await page.evaluate(() => window.__demoInvoke("list_persistent_refs", {}));
    ck.eq("离线改名同步更新 Vault 索引名称", refsAfterOffline[0]?.name, "灰度服务");

    // 触发「重连上次会话」验证恢复后的标签与后端句柄保留最新改名「灰度服务」
    await page.evaluate(() => window.__t_workspace.reconnect());
    // 放行可能出现的 TOFU 指纹弹窗（如 demo 里的 staging-1），等待持久会话恢复上线
    const pDl = Date.now() + 12000;
    while (Date.now() < pDl) {
      const ready = await page.evaluate(async () => {
        const list = await window.__demoInvoke("list_sessions", {});
        return list.some((s) => s.persistent && s.tab_name === "灰度服务");
      });
      if (ready) break;
      await page.evaluate(() => {
        const b = [...document.querySelectorAll(".hk-dialog button")].find((x) =>
          (x.textContent ?? "").includes("信任并连接"),
        );
        b?.click();
      });
      await page.waitForTimeout(200);
    }
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    ck.check("重启恢复持久会话保留最新改名「灰度服务」", await poll(page, () =>
      [...document.querySelectorAll(".tab .tab-label")].some((el) => el.textContent === "灰度服务"), undefined, 8000));
    const persistentSessions = await page.evaluate(() => window.__demoInvoke("list_sessions", {}));
    ck.check("恢复持久会话后句柄 tab_name 同步为「灰度服务」",
      persistentSessions.some((s) => s.persistent && s.tab_name === "灰度服务"));

    // 清空持久会话改名 → 断开 → 再次接回，旧名「灰度服务」不得复活
    const pTab = page.locator(".tab").filter({ hasText: "灰度服务" }).first();
    await pTab.click();
    await pTab.locator(".tab-label").dblclick();
    await page.locator(".tab-rename").fill("");
    await page.locator(".tab-rename").press("Enter");
    await page.waitForFunction(() => ![...document.querySelectorAll(".tab .tab-label")].some((e) => e.textContent === "灰度服务"));
    await page.locator(".tab-active .tab-x").click();
    await page.getByRole("button", { name: "断开连接" }).click();
    await rows.getByText("已断开").waitFor();
    await rows.first().click();
    await page.waitForFunction(() => document.querySelector(".hp-session[aria-current=true]"));
    const finalTabs = await tabsInfo(page);
    ck.check("清空改名后重新接回不再复活旧名", !finalTabs.some((t) => t.text === "灰度服务"));
  },
};
