// 123 主题⑧轮：静林（Quiet Forest）色板 × 专注模式专项（GitHub #73）。
// 断言面：
//   ① 浅色面 token 与终端派生主题；专注态失焦暗幕撤除、单窗格留白 10×14，
//      退出后暗幕恢复；
//   ② 自动隐藏形态走真实路径：清掉 demo 待审批让 zenPin 释放，等真浮标出现，
//      验证贴顶条/浮标实色 --bg、无毛玻璃，hover 浮标能展开（不是合成节点）；
//   ③ 深色面同样接线：token、终端底色、专注暗幕与留白；
//   ④ 窄窗（≤720px）留白降级 6×10；
//   ⑤ 活跃状态点静音（无辉光、无输出光环）。
// 主题本身的可读性由静态门兜底（wcag-themes 36 态 × 86 档 / semantic-hues /
// ansi-gen 双门），这里只验运行时接线与专注态差异。

/** 读取作用域元素上的 token 与关键计算样式。sel 为空 = 根元素。 */
const probe = (page, sel) =>
  page.evaluate((s) => {
    const el = s ? document.querySelector(s) : document.documentElement;
    if (!el) return null;
    const cs = getComputedStyle(el);
    return {
      bg: cs.getPropertyValue("--bg").trim(),
      text: cs.getPropertyValue("--text").trim(),
      accent: cs.getPropertyValue("--accent").trim(),
      paneDim: cs.getPropertyValue("--pane-dim").trim(),
      backgroundColor: cs.backgroundColor,
      backdrop: cs.backdropFilter || cs.webkitBackdropFilter || "",
      padding: cs.padding,
      position: cs.position,
      transform: cs.transform,
      boxShadow: cs.boxShadow,
      display: cs.display,
    };
  }, sel);

const setBoot = (page, obj) =>
  page.evaluate((o) => {
    for (const [k, v] of Object.entries(o)) localStorage.setItem(k, v);
    // 深浅事实源是 workspace blob 的 chrome 域（ui.chrome 只是首帧镜像）；
    // 只写镜像，App 挂载后按 blob 决议——没有 blob 就停在系统态，headless
    // Chrome 恒判浅色，深色面根本验不到（审核发现）。
    if (o["ui.chrome"]) {
      let ws = {};
      try { ws = JSON.parse(localStorage.getItem("ui.v2.workspace") || "{}"); } catch { ws = {}; }
      ws.schema_version = 1;
      ws.chrome = o["ui.chrome"];
      localStorage.setItem("ui.v2.workspace", JSON.stringify(ws));
    }
  }, obj);

const reloadAndWait = async (page, { expectTerm = true } = {}) => {
  await page.reload({ waitUntil: "networkidle" });
  // 专注态启动时 hostbar 被 CSS 隐藏，不能等它 visible；壳与终端才是稳定锚点
  await page.waitForSelector(".app-shell", { timeout: 30000 });
  if (expectTerm) await page.waitForSelector(".term-session.active", { timeout: 30000 });
  await page.waitForTimeout(600);
};

/** 连接一台主机（demo 预置会话不自动武装，终端要靠主动建连产生） */
const connectHost = async (page, name) => {
  const card = await page.$(`.host-card:has(.host-name:text-is("${name}"))`);
  if (!card) throw new Error(`主机卡不在场：${name}`);
  await card.hover();
  await page.waitForTimeout(250);
  await (await card.$('button[title^="连接"]')).click();
  await page.waitForTimeout(1600);
};

module.exports = {
  title: "静林主题：深浅 token / 专注态浮层与失焦暗幕 / 活跃点静音",
  async run({ page, ck }) {
    // 浅色面起步（确定性口径；token 深浅两面都在静态门里校验，这里验运行时接线）
    await setBoot(page, { "ui.palette": "quiet-forest", "ui.chrome": "light", "ui.focus": "0", "ui.zenStrip": "pin" });
    await reloadAndWait(page, { expectTerm: false });
    await connectHost(page, "本机");

    ck.check("静林已挂到根元素（data-theme=quiet-forest / light）", await page.evaluate(() =>
      document.documentElement.dataset.theme === "quiet-forest" && document.documentElement.dataset.chrome === "light"));
    const root = await probe(page, null);
    // 自定义属性的计算值保留声明写法（十六进制），不转 rgb
    ck.check("浅色 token 生效（bg #E5E5D9 / text #3B4237 / accent #426048）",
      root.bg.toLowerCase() === "#e5e5d9" && root.text.toLowerCase() === "#3b4237"
        && root.accent.toLowerCase() === "#426048",
      JSON.stringify(root));

    const termBg = await page.evaluate(() => {
      const entry = window.__t_terms ? [...window.__t_terms.values()][0] : null;
      return entry ? entry.options.theme.background : null;
    });
    ck.check("终端派生主题底色跟随静林浅色面", termBg === "rgb(229, 229, 217)", String(termBg));

    // 非专注态：暗幕仍是常规 30% 混色（静林不额外取消普通模式的既有取舍）
    const before = await probe(page, "#term");
    ck.check("非专注态保留 --pane-dim 暗幕定义",
      before.paneDim !== "" && before.paneDim !== "transparent", before.paneDim);

    // 进入专注（demo 路径只切 chrome）：暗幕撤除、单窗格留白 10×14
    await page.evaluate(() => document.querySelector('[data-testid="focus-toggle"]')?.click());
    await page.waitForTimeout(800);
    ck.check("进入专注模式", await page.evaluate(() => document.querySelector(".app-shell")?.classList.contains("focus-mode")));
    const focusTerm = await probe(page, "#term");
    ck.check("静林专注态不压失焦暗幕（--pane-dim=transparent）", focusTerm.paneDim === "transparent", focusTerm.paneDim);
    const pad = await page.evaluate(() => {
      const el = document.querySelector("#term .term-session.active");
      return el ? getComputedStyle(el).padding : null;
    });
    ck.check("专注单窗格留白 10×14", pad === "10px 14px", String(pad));

    // 退出专注：暗幕恢复
    await page.evaluate(() => document.querySelector('[data-testid="focus-toggle"]')?.click());
    await page.waitForTimeout(800);
    const after = await probe(page, "#term");
    ck.check("退出专注后暗幕恢复", after.paneDim !== "transparent" && after.paneDim.includes("color-mix"), after.paneDim);

    // 自动隐藏形态走真实路径：demo 预置了两条待审批，zenPin 会钉住标签条、浮标本就
    // 不渲染。先经 demo 收口拒绝掉，等协作徽标清空，再进专注——此时才是真正的
    // 绝对定位藏条 + 迷你浮标（GitHub #73 审核：不再用合成节点自证）。
    await setBoot(page, { "ui.focus": "0", "ui.zenStrip": "auto" });
    await reloadAndWait(page, { expectTerm: false });
    await connectHost(page, "本机");
    const cleared = await page.evaluate(async () => {
      const items = await window.__demoInvoke("list_approvals", { pendingOnly: true });
      for (const item of items) await window.__demoInvoke("decide_approval", { id: item.id, decision: "deny" });
      return items.length;
    });
    const unPinned = await page.waitForFunction(() =>
      !document.querySelector('[data-testid="collab-entry"]')?.textContent?.includes("待审批"),
      undefined, { timeout: 6000 }).then(() => true).catch(() => false);
    await page.evaluate(() => document.querySelector('[data-testid="focus-toggle"]')?.click());
    await page.waitForTimeout(900);
    ck.check("自动隐藏形态就位且未被 zenPin 钉住（真实浮标路径）",
      unPinned && cleared > 0 && await page.evaluate(() =>
        document.querySelector(".app-shell")?.classList.contains("focus-mode")
          && document.querySelector(".app-shell")?.classList.contains("zen-auto")
          && !document.querySelector(".tabbar-row")?.classList.contains("zen-pin")
          && getComputedStyle(document.querySelector(".zen-pill")).display !== "none"),
      `拒绝 ${cleared} 条待审批`);
    const strip = await probe(page, ".zen-auto .tabbar-row");
    ck.check("藏态贴顶条绝对定位、实色 --bg、无毛玻璃",
      strip && strip.position === "absolute" && strip.transform !== "none"
        && strip.backgroundColor === "rgb(229, 229, 217)" && (strip.backdrop === "none" || strip.backdrop === ""),
      JSON.stringify(strip && { position: strip.position, transform: strip.transform, bg: strip.backgroundColor, backdrop: strip.backdrop }));
    const pill = await probe(page, ".zen-pill");
    ck.check("迷你浮标实色 --bg、无毛玻璃",
      pill && (pill.display === "inline-flex" || pill.display === "flex")
        && pill.backgroundColor === "rgb(229, 229, 217)" && (pill.backdrop === "none" || pill.backdrop === ""),
      JSON.stringify(pill && { display: pill.display, bg: pill.backgroundColor, backdrop: pill.backdrop }));
    await page.hover(".zen-pill");
    await page.waitForTimeout(500);
    const opened = await probe(page, ".zen-auto .tabbar-row");
    ck.check("hover 浮标后贴顶条真正展开（实色不变）",
      opened && opened.transform === "none" && opened.backgroundColor === "rgb(229, 229, 217)",
      JSON.stringify(opened && { transform: opened.transform, bg: opened.backgroundColor }));

    // 活跃点静音：无辉光、无输出光环节点
    const dot = await probe(page, ".tab-dot.ok");
    ck.check("活跃状态点无辉光（静态实心点）", dot && dot.boxShadow === "none", dot ? dot.boxShadow : "(无标签点)");
    ck.check("输出光环在静林不渲染（.tab-ping display:none）", await page.evaluate(() => {
      const ping = document.querySelector(".tab-ping");
      return !ping || getComputedStyle(ping).display === "none";
    }));

    // 深色面：同样验运行时接线（审核发现此前只测了浅色）
    await setBoot(page, { "ui.palette": "quiet-forest", "ui.chrome": "dark", "ui.focus": "0", "ui.zenStrip": "pin" });
    await reloadAndWait(page, { expectTerm: false });
    await connectHost(page, "本机");
    const darkRoot = await probe(page, null);
    ck.check("静林深色 token 生效（bg #252923 / text #CED2C3）",
      darkRoot.bg.toLowerCase() === "#252923" && darkRoot.text.toLowerCase() === "#ced2c3",
      JSON.stringify(darkRoot));
    const darkTermBg = await page.evaluate(() => {
      const entry = window.__t_terms ? [...window.__t_terms.values()][0] : null;
      return entry ? entry.options.theme.background : null;
    });
    ck.check("终端派生主题底色跟随静林深色面", darkTermBg === "rgb(37, 41, 35)", String(darkTermBg));
    await page.evaluate(() => document.querySelector('[data-testid="focus-toggle"]')?.click());
    await page.waitForTimeout(800);
    const darkFocus = await probe(page, "#term");
    ck.check("深色专注态同样撤除失焦暗幕", darkFocus.paneDim === "transparent", darkFocus.paneDim);
    // 窄窗降级（≤720px）：留白回到 6×10；规则是纯 CSS，改视口即生效
    await page.setViewportSize({ width: 700, height: 560 });
    await page.waitForTimeout(500);
    const narrowPad = await page.evaluate(() => {
      const el = document.querySelector("#term .term-session.active");
      return el ? getComputedStyle(el).padding : null;
    });
    ck.check("窄窗专注留白降级 6×10", narrowPad === "6px 10px", String(narrowPad));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('[data-testid="focus-toggle"]')?.click());
    await page.waitForTimeout(400);

    // 收尾：恢复默认色板与专注态，别把状态泄给同浏览器的后续检查
    await setBoot(page, { "ui.palette": "tokyo", "ui.focus": "0", "ui.zenStrip": "pin" });
  },
};
