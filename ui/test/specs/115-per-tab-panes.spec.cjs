// 115 同主机多标签各带各的 tmux 现场：一个标签接 work 并把 logs 并进面板、拖过布局，
// 另一个同主机的标签是纯 shell。存档按标签记（tabs 域），恢复逐标签照做——纯 shell 的
// 标签不会被同主机另一张标签的 tmux 现场传染。旧形状按主机记组合（sessions.panes），
// 同主机两张标签只能共用一份，正是这个传染源（KI-161 / 设计文档 §2.1、§4.2）。
// 恢复走「重连上次会话」（不带滚回内容），只验结构与 tmux 绑定，不验画面内容。
const poll = async (page, fn, arg, tmo = 6000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};
const blob = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}"));
const sessions = (page) => page.evaluate(() => window.__demoInvoke("list_sessions", {}));
const tabCount = (page) => page.evaluate(() => document.querySelectorAll(".tab").length);
const rightClickTabIdx = async (page, idx) => {
  await page.evaluate((i) => {
    const tab = document.querySelectorAll(".tab")[i];
    if (!tab) throw new Error("tab not found: " + i);
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 380, clientY: 130 }));
  }, idx);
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
const closeTabIdx = async (page, idx) => {
  await rightClickTabIdx(page, idx);
  await clickItem(page, "关闭会话");
  await page.evaluate(() => {
    const b = [...document.querySelectorAll(".confirm-dialog button")].find((x) => x.textContent.trim() === "关闭会话");
    if (b) b.click();
  });
  await page.waitForTimeout(900);
};
const connect = async (page, name) => {
  const c = await page.$(`.host-card:has(.host-name:text-is("${name}"))`);
  await c.hover();
  await page.waitForTimeout(250);
  await (await c.$('button[title^="连接"]')).click();
  await page.waitForTimeout(1400);
};
const activate = async (page, idx) => {
  await page.evaluate((i) => document.querySelectorAll(".tab")[i]?.click(), idx);
  await page.waitForTimeout(700);
};
const openQuickMenu = async (page) => {
  await page.evaluate(() => {
    const open = !!document.querySelector('[data-testid="tmux-quick-menu"]');
    const btn = document.querySelector('[data-testid="tmux-quick"] button');
    if (btn && !open) btn.click();
  });
  return poll(page, () => !!document.querySelector('[data-testid="tmux-quick-menu"]'), null, 3000);
};
const waitToast = (page, sub, tmo = 8000) =>
  poll(page, (s) => [...document.querySelectorAll(".toast")].some((e) => (e.textContent ?? "").includes(s)), sub, tmo);
/** 找分隔条身上一点（spec 66 同款）。 */
const divAt = (page, dir, at, across) =>
  page.evaluate(({ dir, at, across }) => {
    const box = document.getElementById("term").getBoundingClientRect();
    let best = null;
    for (const d of document.querySelectorAll(`.tmux-div.div-${dir}`)) {
      const r = d.getBoundingClientRect();
      const mid = dir === "v" ? (r.left + r.width / 2 - box.left) / box.width : (r.top + r.height / 2 - box.top) / box.height;
      const lo = dir === "v" ? (r.top - box.top) / box.height : (r.left - box.left) / box.width;
      const hi = dir === "v" ? (r.bottom - box.top) / box.height : (r.right - box.left) / box.width;
      if (across < lo || across > hi) continue;
      const dist = Math.abs(mid - at);
      if (!best || dist < best.dist) best = { dist, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    }
    if (!best) return null;
    return dir === "v" ? { x: best.cx, y: box.top + across * box.height } : { x: box.left + across * box.width, y: best.cy };
  }, { dir, at, across });
const termPt = (page, fx, fy) =>
  page.evaluate(({ fx, fy }) => {
    const r = document.getElementById("term").getBoundingClientRect();
    return { x: r.left + r.width * fx, y: r.top + r.height * fy };
  }, { fx, fy });
const mouseDrag = async (page, from, to) => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 4, from.y + 4, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(400);
};
/** 当前标签里可见的 tmux 格（按会话名）。 */
const visibleCells = (page) => page.evaluate(() =>
  [...document.querySelectorAll(".tmux-cell")].filter((c) => c.style.display === "flex").map((c) => c.dataset.tmux));
/** 主视图 + 格子的几何（按 tmux 会话名，主视图记 :main）。 */
const geo = (page) =>
  page.evaluate(() => {
    const box = document.getElementById("term").getBoundingClientRect();
    const out = {};
    const put = (k, el) => {
      const r = el.getBoundingClientRect();
      out[k] = { l: (r.left - box.left) / box.width, t: (r.top - box.top) / box.height, w: r.width / box.width, h: r.height / box.height };
    };
    const main = [...document.querySelectorAll(".term-session")].find((el) => el.style.display !== "none" && el.getBoundingClientRect().width > 0);
    if (main) put(":main", main);
    for (const c of document.querySelectorAll(".tmux-cell")) if (c.style.display === "flex") put(c.dataset.tmux, c);
    return out;
  });
const near = (a, b, eps) => typeof a === "number" && Math.abs(a - b) < eps;
const reloadAndClear = async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1600);
  for (let i = 0; i < 2; i++) {
    if ((await tabCount(page)) === 0) break;
    await closeTabIdx(page, 0);
  }
  await page.waitForTimeout(300);
};

module.exports = {
  legacyTmux: true,
  title: "同主机多标签各带各的 tmux 现场：一个标签接会话+并格+拖布局、另一个纯 shell；存档按标签记，恢复逐标签照做不互相传染",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    await closeTabIdx(page, 0);
    await closeTabIdx(page, 0);

    // ── A. 造现场：prod-1 的标签接 work + 并入 logs 格 + 拖分隔条 ──
    await connect(page, "prod-1");
    let tabs = await tabCount(page);
    ck.check("准备：一张 prod-1 标签", tabs === 1, String(tabs));
    let ss = await sessions(page);
    const busySid = ss[0]?.id ?? null;
    ck.check("准备：会话就位", !!busySid, JSON.stringify(ss.map((s) => s.id)));
    await page.evaluate((s) => window.__demoInvoke("demo_tmux_fixture", { sid: s, sessions: ["work", "logs"] }), busySid);
    ck.check("快接菜单展开", await openQuickMenu(page), "");
    await page.click('[data-testid="tmux-quick-item-work"]');
    ck.check("attach work（恢复现场 toast）", await waitToast(page, "已恢复现场（tmux work"), "");
    await openQuickMenu(page);
    await page.click('[data-testid="tmux-pane-add-logs"]');
    ck.check("并入 logs 格", await waitToast(page, "已并入面板：logs"), "");
    ck.check("logs 格可见", await poll(page, () => document.querySelector('.tmux-cell[data-tmux="logs"]')?.style.display === "flex", null, 6000), "");
    // 拖分隔条：主视图与 logs 格并排（一行两格 → 竖分隔条），布局从自动平铺变成用户树
    const from = await divAt(page, "v", 0.5, 0.5);
    ck.check("分隔条在场", !!from, JSON.stringify(from));
    await mouseDrag(page, from, await termPt(page, 0.62, 0.5));
    await page.waitForTimeout(600);
    const g0 = await geo(page);
    ck.check("拖过之后主视图占左 ≈0.62、logs 格在右", near(g0[":main"]?.w, 0.62, 0.05) && near(g0.logs?.l, 0.62, 0.05), JSON.stringify(g0));

    // ── B. 同主机第二张标签（复制标签页）：纯 shell，不接任何 tmux ──
    await rightClickTabIdx(page, 0);
    await clickItem(page, "复制标签页（同主机新会话）");
    await page.waitForTimeout(1400);
    tabs = await tabCount(page);
    ck.check("复制出第二张同主机标签", tabs === 2, String(tabs));
    ss = await sessions(page);
    const plainSid = ss.find((s) => s.id !== busySid)?.id ?? null;
    const busyView = ss.find((s) => s.id === busySid) ?? null;
    const plainView = ss.find((s) => s.id === plainSid) ?? null;
    ck.check("新标签是纯 shell（没接 tmux、没有面板格）",
      !!plainSid && (plainView?.tmux_attached ?? null) === null && (plainView?.panes ?? []).length === 0,
      JSON.stringify({ plain: plainView?.tmux_attached, panes: plainView?.panes }));
    ck.check("原标签的现场还在（work + logs 格）",
      (busyView?.tmux_attached ?? null) === "work" && (busyView?.panes ?? []).length === 1,
      JSON.stringify({ attached: busyView?.tmux_attached, panes: busyView?.panes }));

    // ── C. 存档按标签记：有现场的那张带 tmux/格子/布局，纯 shell 那张全空 ──
    const written = await poll(page, () => {
      const b = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      const t = b?.tabs?.tabs ?? [];
      return t.length === 2 && !!t[0]?.panels?.[0]?.tmux && t[0].panels[0].panes?.length === 1;
    }, null, 8000);
    ck.check("tabs 域落盘：两张同主机标签", written, JSON.stringify((await blob(page))?.tabs));
    const ws = await blob(page);
    const [t0, t1] = ws.tabs.tabs;
    ck.check("第一张：主视图 work、格子 [logs]、布局树非空",
      t0?.panels?.[0]?.tmux === "work" && JSON.stringify(t0.panels[0].panes) === JSON.stringify(["logs"]) && !!t0.panels[0].layout,
      JSON.stringify(t0?.panels?.[0]));
    ck.check("第二张：同主机、全空（不继承第一张的现场）",
      t1?.panels?.length === 1 && t1.panels[0].host_id === t0.panels[0].host_id
      && t1.panels[0].tmux === null && t1.panels[0].panes.length === 0 && t1.panels[0].layout === null,
      JSON.stringify(t1?.panels?.[0]));
    ck.check("旧形状只能表达一台主机的一份组合：panes 只有第一张那份",
      (ws.sessions?.panes ?? []).length === 1 && (ws.sessions?.panes?.[0]?.attached ?? null) === "work",
      JSON.stringify(ws.sessions));

    // ── D. reload → 重连上次会话：逐标签照做，纯 shell 那张仍是纯 shell ──
    await reloadAndClear(page);
    ck.check("欢迎页有「重连上次会话」",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    const pre = await blob(page);
    ck.check("恢复前存档里仍有布局树", !!pre.tabs?.tabs?.[0]?.panels?.[0]?.layout, JSON.stringify(pre.tabs?.tabs?.[0]?.panels?.[0]));
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("恢复出两张标签",
      await poll(page, () => document.querySelectorAll(".tab").length === 2, null, 12000), "");
    await page.waitForTimeout(1800);
    ss = await sessions(page);
    const attached = ss.map((s) => ({ sid: s.id, host: s.host_id, attached: s.tmux_attached ?? null, panes: (s.panes ?? []).length }));
    const withTmux = attached.filter((x) => x.attached === "work");
    const without = attached.filter((x) => x.attached === null);
    ck.check("两条会话都是同一台主机", ss.length === 2 && ss.every((s) => s.host_id === "h-prod1"), JSON.stringify(attached));
    ck.check("只有一张标签接回 work，另一张仍是纯 shell",
      withTmux.length === 1 && without.length === 1 && without[0].panes === 0, JSON.stringify(attached));
    ck.check("接回 work 的那张把 logs 格也开回来了", withTmux[0]?.panes === 1, JSON.stringify(withTmux));

    // 逐标签看画面：有现场的标签有 logs 格，纯 shell 的没有
    const panedIdx = attached.findIndex((x) => x.attached === "work");
    await activate(page, panedIdx);
    let cells = await visibleCells(page);
    ck.check("有现场的标签：logs 格可见", cells.includes("logs"), JSON.stringify(cells));
    const g1 = await geo(page);
    ck.check("布局按存档播种：主视图仍占左 ≈0.62、logs 格在右",
      near(g1[":main"]?.w, 0.62, 0.06) && near(g1.logs?.l, 0.62, 0.06), JSON.stringify(g1));
    await activate(page, panedIdx === 0 ? 1 : 0);
    cells = await visibleCells(page);
    ck.check("纯 shell 的标签：一格都没有（没被同主机另一张传染）", cells.length === 0, JSON.stringify(cells));

    // ── E. 恢复后存档仍按标签记（不退回按主机一份）──
    const rewritten = await poll(page, () => {
      const b = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      const t = b?.tabs?.tabs ?? [];
      const withT = t.filter((x) => !!x?.panels?.[0]?.tmux);
      const plain = t.filter((x) => x?.panels?.[0]?.tmux === null);
      return t.length === 2 && withT.length === 1 && plain.length === 1;
    }, null, 8000);
    ck.check("恢复后回写的 tabs 域：一张有 tmux、一张没有", rewritten, JSON.stringify((await blob(page))?.tabs));
  },
};
