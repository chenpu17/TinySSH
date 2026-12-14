// 25 二十一轮：下载「另存为」模式 + 九族主题色板 + 设置面板大气化。
// 另存为模式：工具行开关（默认关）——开启后行内下载/下载所选/路径下载/菜单「下载」
// 全部弹保存对话框（demo 桩路径可断言），取消=不建卡；右键「另存为…」显式直通不受开关影响。
// 色板：族芯片在场（二十一轮 9 族，主题③轮起 11 族 +neon/ink），切换即时生效且 KV 持久。
// 设置面板：宽幅 + 图标导航（带描述）+ 卡片分区（外观 3 卡 / 终端 3 卡）。
const connect = async (page, name) => {
  const c = await page.$(`.host-card:has(.host-name:text-is("${name}"))`);
  await c.hover();
  await page.waitForTimeout(250);
  await (await c.$('button[title^="连接"]')).click();
  await page.waitForTimeout(1400);
};
const rightClickTab = async (page, namePart) => {
  await page.evaluate((t) => {
    const tab = [...document.querySelectorAll(".tab")].find((x) => x.textContent.includes(t));
    if (!tab) throw new Error("tab not found: " + t);
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 380, clientY: 130 }));
  }, namePart);
  await page.waitForTimeout(350);
};
const clickItem = async (page, part) => {
  await page.evaluate((p) => {
    const b = [...document.querySelectorAll(".ctx-menu [role=menuitem]")].find((x) => x.textContent.includes(p));
    if (!b) throw new Error("menuitem not found: " + p);
    b.click();
  }, part);
  await page.waitForTimeout(500);
};
const closeViaMenu = async (page, namePart) => {
  const has = await page.evaluate((t) => [...document.querySelectorAll(".tab")].some((x) => x.textContent.includes(t)), namePart);
  if (!has) return;
  await rightClickTab(page, namePart);
  await clickItem(page, "关闭会话");
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const b = [...document.querySelectorAll(".confirm-dialog button")].find((x) => x.textContent.trim() === "关闭会话");
    if (b) b.click();
  });
  await page.waitForTimeout(900);
};
// 确定性关闭：确认框渲染竞态会吞掉一次关闭——重试到标签消失为止
const closeTab = async (page, namePart) => {
  for (let i = 0; i < 3; i++) {
    const has = await page.evaluate((t) => [...document.querySelectorAll(".tab")].some((x) => x.textContent.includes(t)), namePart);
    if (!has) return;
    await closeViaMenu(page, namePart);
  }
};
const openFiles = async (page) => {
  await page.click('[data-testid="rb-files"]');
  await page.waitForTimeout(900);
};
const openQueue = async (page) => {
  await page.click("[data-testid=sb-transfer]");
  await page.waitForTimeout(500);
};
// upsertTransfer 前插新卡——DOM 第一行是最新传输卡
const lastDownLocal = (page) => page.evaluate(() => {
  const last = document.querySelector(".xfer-row");
  if (!last) return null;
  const subs = last.querySelectorAll(".xfer-sub");
  const t = subs[subs.length - 1]?.textContent ?? "";
  return t.includes("→") ? t.split("→").pop().trim() : t.trim();
});
const cardCount = (page) => page.evaluate(() => document.querySelectorAll(".xfer-row").length);

module.exports = {
  title: "二十一轮：另存为模式 / 九族色板 / 设置面板大气化",
  async run({ page, ck }) {
    await closeTab(page, "prod-1");
    await closeTab(page, "staging-1");
    await connect(page, "本机");
    await openFiles(page);

    // ── A. 另存为模式 ──
    const toggle = () => page.evaluate(() => {
      const b = document.querySelector('[data-testid="sftp-saveas-toggle"]');
      return b ? { present: true, on: b.getAttribute("aria-pressed") === "true" } : { present: false, on: false };
    });
    let tg = await toggle();
    ck.check("工具行有「另存为」开关且默认关", tg.present && !tg.on, JSON.stringify(tg));

    // 模式关：行内下载 → 核心默认目录（demo 桩 ~/Downloads/<名>）
    await page.click('.sftp-row[data-name="access.log"] .sftp-dl');
    await page.waitForTimeout(900);
    await openQueue(page);
    ck.check("模式关：下载落核心默认目录", (await lastDownLocal(page)) === "~/Downloads/access.log",
      await lastDownLocal(page));

    // 模式开：行内下载 → 保存对话框（demo 桩 /Users/demo/Downloads/<名>）
    await page.click('[data-testid="sftp-saveas-toggle"]');
    await page.waitForTimeout(300);
    tg = await toggle();
    ck.check("开关点后进入另存为模式", tg.on, JSON.stringify(tg));
    await page.click('.sftp-row[data-name="access.log"] .sftp-dl');
    await page.waitForTimeout(900);
    ck.check("模式开：行内下载弹对话框选位置", (await lastDownLocal(page)) === "/Users/demo/Downloads/access.log",
      await lastDownLocal(page));

    // 模式开 + 用户取消：不建卡不传输
    const before = await cardCount(page);
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", { path: "" }));
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll(".sftp-dl")].find((b) => b.closest(".sftp-row")?.dataset.name === "error.log");
      if (!btn) throw new Error("error.log row button not found");
      btn.click();
    });
    await page.waitForTimeout(800);
    ck.check("对话框取消：不建传输卡", (await cardCount(page)) === before, `${before} → ${await cardCount(page)}`);
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", {}));

    // 显式「另存为…」（双击动作菜单）直通：模式**关**时仍弹对话框、可自选文件名
    await page.click('[data-testid="sftp-saveas-toggle"]');
    await page.waitForTimeout(300);
    tg = await toggle();
    ck.check("开关再点退出另存为模式", !tg.on, JSON.stringify(tg));
    await page.dblclick('.sftp-row[data-name="access.log"]');
    await page.waitForTimeout(500);
    await page.click('[data-testid="sftp-menu-saveas"]');
    await page.waitForTimeout(900);
    ck.check("菜单「另存为…」显式直通", (await lastDownLocal(page)) === "/Users/demo/Downloads/access.log",
      await lastDownLocal(page));

    // ── A2. 0.10.0 轮：另存为模式下批量下载只弹一次目录选择器 ──
    // 选择状态机要确定：先清残留选择，再「单击首项 + Ctrl 单击次项」（§350 单击选中/Ctrl 切换）
    const clearSel = async () => {
      const has = await page.evaluate(() => !!document.querySelector('[data-testid=sftp-selbar] button[title="清除选择"]'));
      if (has) {
        await page.evaluate(() => document.querySelector('[data-testid=sftp-selbar] button[title="清除选择"]').click());
        await page.waitForTimeout(250);
      }
    };
    // 切换修饰键按平台取：macOS 上 Chromium 把 Ctrl+单击转成右键（DOM 收不到
    // click），多选改用 ⌘+单击（UI 侧 metaKey||ctrlKey 同语义）
    const toggleMod = (await page.evaluate(() => /mac/i.test(navigator.platform))) ? "Meta" : "Control";
    const select2 = async () => {
      await clearSel();
      await page.click('.sftp-row[data-name="access.log"]');
      await page.click('.sftp-row[data-name="error.log"]', { modifiers: [toggleMod] });
      await page.waitForTimeout(250);
    };
    await page.click('[data-testid="sftp-saveas-toggle"]');   // 重开另存为模式
    await page.waitForTimeout(300);
    // 预置对话框种类记录器；指定「所选目录」=/Users/demo/BatchDir（saveResult 探针）
    await page.evaluate(() => { window.__pickLog = []; });
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", { path: "/Users/demo/BatchDir" }));
    await select2();
    ck.check("多选两文件选中条出现", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-selbar]")));
    await page.click("[data-testid=sftp-sel-download]");
    await page.waitForTimeout(1000);
    const pickLog = await page.evaluate(() => window.__pickLog ?? []);
    ck.check("批量只弹一次目录选择器、零逐文件保存框", pickLog.length === 1 && pickLog[0] === "dir", JSON.stringify(pickLog));
    const batchLocals = await page.evaluate(() =>
      [...document.querySelectorAll(".xfer-row .xfer-sub")].map((e) => e.textContent).filter((t) => t.includes("BatchDir")));
    ck.check("两文件都落所选目录（原名直落）",
      batchLocals.length >= 2
      && batchLocals.some((t) => t.includes("/Users/demo/BatchDir/access.log"))
      && batchLocals.some((t) => t.includes("/Users/demo/BatchDir/error.log")),
      JSON.stringify(batchLocals));
    // 目录选择器取消=整批不发起
    const beforeBatchCancel = await cardCount(page);
    await page.evaluate(() => { window.__pickLog = []; });
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", { path: "" }));
    await select2();
    await page.click("[data-testid=sftp-sel-download]");
    await page.waitForTimeout(900);
    ck.check("目录选择器取消：整批不建卡", (await cardCount(page)) === beforeBatchCancel,
      `${beforeBatchCancel} → ${await cardCount(page)}`);
    ck.check("取消路径同样只进了目录选择器", (await page.evaluate(() => window.__pickLog)).join() === "dir");
    // 恢复：探针与开关还原（后续分区不受影响）
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", {}));
    await page.evaluate(() => { window.__pickLog = []; });
    await clearSel();
    await page.click('[data-testid="sftp-saveas-toggle"]');
    await page.waitForTimeout(300);

    // ── B/C. 设置面板：十一族色板 + 大气化结构 ──
    await page.click(".hb-settings");
    await page.waitForTimeout(700);
    // 主题③轮：9→11 族（+霓虹 neon / 水墨 ink）
    const pals = ["graphite", "ember", "ocean", "violet", "noir", "aurora", "celadon", "sakura", "obsidian", "neon", "ink"];
    const chipCount = await page.evaluate((ids) => ids.filter((id) => document.querySelector(`[data-testid="chrome-palette-${id}"]`)).length, pals);
    ck.check("十一族色板芯片在场", chipCount === 11, `${chipCount}/11`);
    const navDescs = await page.evaluate(() =>
      [...document.querySelectorAll(".settings-nav .set-nav-desc")].map((e) => e.textContent.trim()));
    // 6 类：外观 / 快捷键 / 终端 / 输出触发器 / 凭据 / 关于
    ck.check("导航六类各带一句定位", navDescs.length === 6 && navDescs.every((d) => d.length > 0), JSON.stringify(navDescs));
    // 二十二轮：外观两卡（应用外观/字号与缩放——终端配色卡随主题统一退役）
    // 用户反馈 #21：新增专注模式卡（底部主机资源开关）。
    // #40 延伸：新增助力球卡（「在桌面端显示助力球」，手机远程桌面触控场景），现为四卡。
    // 常挂隐藏的触发器/Agent/技能卡（切分类不丢草稿）也在 DOM 里，只数可见卡。
    const cardCounts = await page.evaluate(() =>
      [...document.querySelectorAll(".settings-pane .set-card")].filter((e) => e.getClientRects().length > 0).length);
    ck.check("外观分类四卡片分区（应用外观/字号与缩放/专注模式/助力球）", cardCounts === 4, `实得 ${cardCounts}`);
    const dlgBox = () => page.evaluate(() => {
      const d = document.querySelector(".term-settings.settings-wide");
      return d ? { h: d.clientHeight, w: d.clientWidth } : null;
    });
    const boxA = await dlgBox();
    ck.check("设置面板定高（固定尺寸）", !!boxA && boxA.h > 400, JSON.stringify(boxA));

    await page.evaluate(() => document.querySelector('[data-testid="chrome-palette-aurora"]').click());
    await page.waitForTimeout(400);
    ck.check("切换极光：data-theme 即时生效",
      await page.evaluate(() => document.documentElement.dataset.theme === "aurora"), "");
    // 二十二轮主题统一：色板切换后活动终端主题随之派生（底色=当前 --bg resolved 值）
    ck.check("极光下终端配色随之派生（统一主题）", await page.evaluate(() => {
      const scratch = document.createElement("span");
      scratch.style.color = "var(--bg)";
      document.body.appendChild(scratch);
      const want = getComputedStyle(scratch).color;
      scratch.remove();
      const terms = window.__t_terms;
      if (!terms) throw new Error("__t_terms probe missing (dev only)");
      // map 的 value 就是 xterm Terminal 本体（十四轮教训：含死会话残留，须过滤活实例）
      const live = [...terms.values()].filter((t) => t.element && t.element.isConnected && t.element.getBoundingClientRect().height > 0);
      return live.length > 0 && live.every((t) => t.options.theme.background === want);
    }), "");
    await page.evaluate(() => document.querySelector('[data-testid="chrome-palette-obsidian"]').click());
    await page.waitForTimeout(400);
    ck.check("切换曜石：即时生效", await page.evaluate(() => document.documentElement.dataset.theme === "obsidian"), "");
    ck.check("色板选择 KV 持久（ui.palette）",
      await page.evaluate(() => localStorage.getItem("ui.palette") === "obsidian"), "");

    // 终端分类：终端行为、终端外观、舒适阅读预设、滚轮与 TUI 四卡。
    // 面板盒子尺寸恒定（分类切换只换内容不换盒子——用户反馈跳变）
    await page.click('[data-testid="settings-cat-terminal"]');
    await page.waitForTimeout(400);
    ck.check("终端分类四卡（行为 6 行 + 外观 7 行 + 预设 1 行 + 兼容和滚轮 2 行）",
      (await page.evaluate(() => {
        const cards = [...document.querySelectorAll(".settings-pane .set-card")].filter((e) => e.getClientRects().length > 0);
        if (cards.length !== 4) return false;
        const rows = (c) => c.querySelectorAll(".set-item").length;
        // P2-c 轮：行为卡 3→4（OSC 52 策略）；本地终端一等公民轮 4→5（本地 Shell 下拉）；
        // 启动自动打开本地终端 5→6；主题⑧轮外观卡 6→7（新增行高）、新增舒适阅读预设卡；
        return rows(cards[0]) === 6 && rows(cards[1]) === 7 && rows(cards[2]) === 1 && rows(cards[3]) === 2 &&
          !!cards[3].querySelector('[data-testid="term-wheel-rate-select"]') &&
          !!cards[3].querySelector('[data-testid="legacy-tmux"]');
      })), await page.evaluate(() =>
        [...document.querySelectorAll(".settings-pane .set-card")].map((c) => c.querySelectorAll(".set-item").length).join(",")));
    const boxT = await dlgBox();
    ck.check("分类切换后面板尺寸恒定", !!boxT && boxT.h === boxA.h && boxT.w === boxA.w,
      `${JSON.stringify(boxA)} → ${JSON.stringify(boxT)}`);
    await page.evaluate(() => document.querySelector('[data-testid="settings-close"]')?.click());
    await page.waitForTimeout(300);

    // reload 后色板持久（启动 KV 回放）
    await page.reload();
    await page.waitForTimeout(1500);
    ck.check("reload 后色板仍为曜石", await page.evaluate(() => document.documentElement.dataset.theme === "obsidian"), "");

    // 收尾：本地会话 reload 后不回归，SSH 预置标签若残留则逐个关（重试式）
    for (let i = 0; i < 4; i++) {
      const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
      if (n === 0) break;
      const name = await page.evaluate(() => document.querySelector(".tab")?.textContent.trim() ?? "");
      if (name) await closeTab(page, name);
    }
    ck.check("收尾清空会话", (await page.evaluate(() => document.querySelectorAll(".tab").length)) === 0, "");
  },
};
