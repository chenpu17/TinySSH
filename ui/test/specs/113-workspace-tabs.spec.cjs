// 113 标签结构存档（十七轮）：标签结构作为「结构」持久化与恢复——此前只按主机记
// 「上次打开过哪些主机」（sessions 域），分屏、同主机多标签、标签序一重启就丢（KI-158：
// 两个标签组合出来的分屏，恢复后变成单个）。本轮 blob 新增 tabs 域（标签有序；分屏
// 标签带方向/占比/组名/最大化/落焦），两个恢复入口（重连上次会话 / 恢复上次现场）共用
// 同一个恢复事务照它重建。覆盖：
//   A 用户组分屏 → tabs 域落盘形状（含由它派生的旧形状）→ reload → 重连后仍是分屏
//   B 分屏 + 退出快照：另一半没有快照也照建，最大化/方向/占比/组名原样，各面板各重放
//   C 同主机两张标签：UI 写入各记各的 → 重连后标签序与自定名不变；快照逆序也各归各位
//   D reload + 清预置不冲存档（装载/预置不武装）
//   E 恢复中途取消：盘上结构一字不动，未处理的快照全部保留
//   G 已有活动标签时的后台恢复：既有标签不动、排在前，收尾才落到计划的活动标签；
//     用户中途导航过则不抢视图（§6.3）；旧 sessions 域的库恢复后即迁出 tabs 域
// 纯函数（存档形状、恢复计划）的单测在 test/workspace-model.cjs。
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
    key: t.dataset.key,
    gid: t.dataset.gid ?? null,
    sid: t.dataset.sid,
    text: t.querySelector(".tab-label")?.textContent ?? "",
    pane: t.classList.contains("tab-pane"),
    active: t.classList.contains("tab-active"),
  })));
const activeSid = (page) => page.evaluate(() => document.querySelector(".tab-active")?.dataset.sid ?? null);
const panes = (page) => page.evaluate(() => {
  const isPane = (e) => ["pane-left", "pane-right", "pane-top", "pane-bottom"].some((c) => e.classList.contains(c));
  return [...document.querySelectorAll(".term-session")]
    .filter((e) => e.dataset.sid && isPane(e))
    .map((e) => ({
      sid: e.dataset.sid,
      slot: e.classList.contains("pane-left") || e.classList.contains("pane-top") ? "main" : "second",
      max: e.classList.contains("pane-max"),
      hidden: e.classList.contains("pane-hidden"),
    }));
});
const view = (page) => page.evaluate(() => {
  const term = document.getElementById("term");
  const div = document.querySelector(".pane-div");
  return {
    dir: div ? (div.classList.contains("div-tb") ? "tb" : "lr") : null,
    frac: parseFloat(term?.style.getPropertyValue("--split-frac") ?? "NaN"),
    chip: document.querySelector('[data-testid="split-group-chip"] .div-group-name')?.textContent ?? null,
    max: document.querySelectorAll(".pane-max").length,
    hidden: document.querySelectorAll(".pane-hidden").length,
  };
});
/** 可见两格相对 #term 的几何（主格左沿恒 0；左右分屏看副格左沿 = 主格占比）。 */
const geo = (page) => page.evaluate(() => {
  const box = document.getElementById("term").getBoundingClientRect();
  const r = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { l: (b.left - box.left) / box.width, w: b.width / box.width, t: (b.top - box.top) / box.height, h: b.height / box.height };
  };
  return {
    main: r(".pane-left:not(.pane-hidden), .pane-top:not(.pane-hidden)"),
    second: r(".pane-right:not(.pane-hidden), .pane-bottom:not(.pane-hidden)"),
  };
});
const sessions = (page) => page.evaluate(() => window.__demoInvoke("list_sessions", {}));
const termText = (page, sid) => page.evaluate((s) => {
  const t = window.__t_terms?.get(s);
  if (!t) return null;
  const b = t.buffer.active;
  const out = [];
  for (let y = 0; y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? "");
  return out.join("\n");
}, sid);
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
const confirmClose = async (page) => {
  await page.evaluate(() => {
    const b = [...document.querySelectorAll(".confirm-dialog button")].find((x) => x.textContent.trim() === "关闭会话");
    if (b) b.click();
  });
  await page.waitForTimeout(900);
};
const closeTabIdx = async (page, idx) => {
  await rightClickTabIdx(page, idx);
  await clickItem(page, "关闭会话");
  await confirmClose(page);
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
  await page.waitForTimeout(600);
};
/** spec 76 同款：把第 idx 个标签拖到终端区 (fx, fy) 落点（右半 = 左右分屏）。 */
const dragTab = async (page, idx, fx, fy) => {
  const pos = await page.evaluate(({ i, x, y }) => {
    const tab = document.querySelectorAll(".tab")[i];
    if (!tab) throw new Error("tab not found: " + i);
    const s = tab.querySelector(".tab-label").getBoundingClientRect();
    const r = document.getElementById("term").getBoundingClientRect();
    return { sx: s.left + s.width / 2, sy: s.top + s.height / 2, tx: r.left + r.width * x, ty: r.top + r.height * y };
  }, { i: idx, x: fx, y: fy });
  await page.mouse.move(pos.sx, pos.sy);
  await page.mouse.down();
  await page.mouse.move((pos.sx + pos.tx) / 2, (pos.sy + pos.ty) / 2, { steps: 4 });
  await page.mouse.move(pos.tx, pos.ty, { steps: 4 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.waitForTimeout(600);
};
/** spec 76 同款：抓分割条身拖到目标占比。 */
const dragDiv = async (page, targetFrac) => {
  const d = await page.evaluate(() => {
    const el = document.querySelector(".pane-div");
    if (!el) throw new Error("divider not found");
    const r = el.getBoundingClientRect();
    const term = document.getElementById("term").getBoundingClientRect();
    const frac = parseFloat(document.getElementById("term").style.getPropertyValue("--split-frac") ?? "0.5");
    const lr = r.width < r.height;
    return {
      x: lr ? r.x + r.width / 2 : r.x + r.width * 0.8,
      y: lr ? r.y + r.height * 0.8 : r.y + r.height / 2,
      frac, total: lr ? term.width : term.height, lr,
    };
  });
  await page.mouse.move(d.x, d.y);
  await page.mouse.down();
  const delta = (targetFrac - d.frac) * d.total;
  await page.mouse.move(d.lr ? d.x + delta : d.x, d.lr ? d.y : d.y + delta, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(450);
};
const renameChip = async (page, name) => {
  const box = await page.evaluate(() => {
    const c = document.querySelector('[data-testid="split-group-chip"]');
    if (!c) throw new Error("chip not found");
    const r = c.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  await page.mouse.dblclick(box.x, box.y);
  await page.waitForTimeout(250);
  await page.keyboard.type(name);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
};
/** 双击活动标签行内改名。 */
const renameActiveTab = async (page, name) => {
  await page.evaluate(() => {
    const tab = document.querySelector(".tab-active");
    if (!tab) throw new Error("no active tab");
    tab.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(350);
  await page.keyboard.type(name);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
};
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66 同款）：
 *  旧页面在途的防抖补写无法再覆盖 reload 后的事实源。 */
let seedSeq = 0;
const seedOnNextLoad = async (page, key, value) => {
  // 标志按调用计，不按键：同一页面第二次种同一个键时，先前登记的 init 脚本仍在，
  // 共用标志会让旧脚本先消费掉标志、抢写旧值
  const onceKey = `__tinyssh_seed_once_${++seedSeq}_${key}`;
  await page.addInitScript(({ key, raw, onceKey }) => {
    if (localStorage.getItem(onceKey) !== "1") return;
    localStorage.setItem(key, raw);
    localStorage.removeItem(onceKey);
  }, { key, raw: JSON.stringify(value), onceKey });
  await page.evaluate((onceKey) => localStorage.setItem(onceKey, "1"), onceKey);
};
const reloadAndClear = async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1600);
  // demo 预置会话随 reload 回来；先关掉让欢迎页可见。本次装载没有用户动作 = 不武装
  for (let i = 0; i < 2; i++) {
    const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
    if (n === 0) break;
    await closeTabIdx(page, 0);
  }
  await page.waitForTimeout(300);
};
const trustGate = async (page) => {
  await page.evaluate(() => {
    const b = [...document.querySelectorAll(".hk-dialog button")].find((y) => y.textContent.includes("信任并连接"));
    b.click();
  });
};
const ckOf = (text) => ({
  cols: 80, rows: 24,
  buffers: [{ lines: [[{ text, fg: null, bg: null, flags: 0 }]] }, { lines: [] }],
  active_buffer: 0,
  cursor: { x: 0, y: 1, visible: true, style: "block" },
  modes: { autowrap: true, application_cursor: false, bracketed_paste: false, origin_mode: false },
  title: null,
});
const panel = (hostId) => ({ host_id: hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null });
const seedBlob = (tabs) => ({ schema_version: 1, chrome: "dark", hostbar: null, terminal: null, transfers: null, tabs });
const near = (a, b, eps) => typeof a === "number" && Math.abs(a - b) < eps;

module.exports = {
  title: "标签结构存档：分屏跨恢复不丢（重连/现场）、同主机多标签各归各位、预置不冲存档、取消不写盘、已有标签时后台恢复",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    // ── 清 demo 预置 ──
    await closeTabIdx(page, 0);
    await closeTabIdx(page, 0);

    // ── A. 用户组分屏 → tabs 域落盘 → reload → 重连后仍是分屏 ──
    await connect(page, "prod-1");
    await connect(page, "本机");
    let tabs = await tabsInfo(page);
    ck.check("准备：prod-1 与本机两个标签", tabs.length === 2 && tabs[0].text === "prod-1" && tabs[1].text === "本机", JSON.stringify(tabs));
    await activate(page, 0);
    await dragTab(page, 1, 0.9, 0.5);
    await dragDiv(page, 0.62);
    await renameChip(page, "作战室");
    const written = await poll(page, () => {
      const ws = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      return ws?.tabs?.v === 1 && ws.tabs.tabs?.[0]?.title === "作战室" && !!ws.tabs.tabs[0].split;
    }, null, 8000);
    ck.check("分屏组落盘到 tabs 域（防抖补写）", written, "");
    let ws = await blob(page);
    const tab0 = ws.tabs?.tabs?.[0] ?? null;
    ck.check("tabs 域：一张分屏标签，组名/方向/占比记全",
      ws.tabs?.tabs?.length === 1 && tab0?.title === "作战室" && tab0?.split?.dir === "lr" && near(tab0?.split?.frac, 0.62, 0.03),
      JSON.stringify(tab0));
    ck.check("面板按主/副序各记一台主机（prod-1 | 本机）；没用 tmux 时各域为空",
      Array.isArray(tab0?.panels) && tab0.panels.map((p) => p.host_id).join(",") === "h-prod1,local"
      && tab0.panels.every((p) => p.tmux === null && Array.isArray(p.panes) && p.panes.length === 0
        && p.layout === null && p.zoom === null && p.focus === null),
      JSON.stringify(tab0?.panels));
    ck.check("旧形状 sessions 由 tabs 派生：主机清单按标签序、没有面板组合",
      JSON.stringify(ws.sessions) === JSON.stringify({ last: ["h-prod1", "local"], panes: [] }), JSON.stringify(ws.sessions));
    ck.check("活动标签下标落在界内", ws.tabs?.active === 0, String(ws.tabs?.active));

    // reload + 清预置：本次装载没有用户动作，盘上的结构必须一字不动
    await reloadAndClear(page);
    ws = await blob(page);
    ck.check("D：reload + 清预置后 tabs 域原样（装载/预置不武装、不写）",
      JSON.stringify(ws.tabs?.tabs) === JSON.stringify([tab0]), JSON.stringify(ws.tabs?.tabs));
    ck.check("欢迎页有「重连上次会话」",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("重连后分屏标签回来（一个组标签，不是两个单标签）",
      await poll(page, () => !!document.querySelector(".tab[data-gid]"), null, 8000), JSON.stringify(await tabsInfo(page)));
    await page.waitForTimeout(900);
    tabs = await tabsInfo(page);
    ck.check("组名恢复：作战室", tabs.length === 1 && tabs[0].text === "作战室" && tabs[0].pane, JSON.stringify(tabs));
    let v = await view(page);
    ck.check("方向与占比恢复（左右 · 0.62）", v.dir === "lr" && near(v.frac, 0.62, 0.02) && v.chip === "作战室", JSON.stringify(v));
    const g = await geo(page);
    ck.check("屏幕上确实是两格：副格左沿 ≈ 主格占比", !!g.main && !!g.second && near(g.main.w + g.second.w, 1, 0.03)
      && near(g.second.l, 0.62, 0.03) && g.main.h > 0.9 && g.second.h > 0.9, JSON.stringify(g));
    let p = await panes(page);
    let ss = await sessions(page);
    const hostOf = (sid) => ss.find((s) => s.id === sid)?.host_id ?? null;
    ck.check("主格 prod-1、副格本机各归各位；只建了两条会话",
      p.length === 2 && hostOf(p.find((x) => x.slot === "main")?.sid) === "h-prod1"
      && hostOf(p.find((x) => x.slot === "second")?.sid) === "local" && ss.length === 2,
      JSON.stringify({ p, hosts: ss.map((s) => s.host_id) }));
    ck.check("恢复事务完整成功即武装：存档按恢复后的结构回写（分屏仍在）",
      await poll(page, () => {
        const b = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
        return b?.tabs?.tabs?.[0]?.title === "作战室" && b.tabs.tabs[0].split?.dir === "lr" && b.tabs.saved_at > 0;
      }, null, 6000), "");
    ck.check("恢复期间与之后都没有遮罩（重连上次会话不拦手）",
      await page.evaluate(() => !document.querySelector('[data-testid="restore-mask"]')), "");

    // ── B. 分屏 + 退出快照：另一半没有快照也照建；最大化/方向/占比原样；各面板各重放 ──
    const nowIso = new Date().toISOString();
    await seedOnNextLoad(page, "ui.v2.workspace", seedBlob({
      v: 1, saved_at: Date.now(), active: 0,
      tabs: [{
        title: "作战室",
        split: { dir: "tb", frac: 0.3, maximized: "second", focus: "second" },
        panels: [panel("h-prod1"), panel("local")],
      }],
    }));
    // 快照逆序给（本机在前）：成员以快照为准，次序与结构由存档定
    await page.evaluate((seed) => localStorage.setItem("ui.v2.restore", JSON.stringify(seed)), [
      { host_id: "local", saved_at: nowIso, checkpoint: ckOf("local split scene") },
      { host_id: "h-prod1", saved_at: nowIso, checkpoint: ckOf("prod split scene") },
    ]);
    await reloadAndClear(page);
    ck.check("欢迎页有「恢复上次现场（2）」",
      await poll(page, () => (document.querySelector('[data-testid="restore-scene"]')?.textContent ?? "").includes("恢复上次现场（2）"), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.click());
    await page.waitForSelector('[data-testid="restore-mask"]', { state: "hidden", timeout: 15000 });
    ck.check("现场恢复后仍是分屏（一个组标签）",
      await poll(page, () => !!document.querySelector(".tab[data-gid]"), null, 6000), JSON.stringify(await tabsInfo(page)));
    await page.waitForTimeout(1500);
    tabs = await tabsInfo(page);
    v = await view(page);
    ck.check("组名与最大化态恢复（作战室 · 副格最大化）",
      tabs.length === 1 && tabs[0].text === "作战室" && v.max === 1 && v.hidden === 1, JSON.stringify({ tabs, v }));
    p = await panes(page);
    ss = await sessions(page);
    const prodSid = ss.find((s) => s.host_id === "h-prod1")?.id ?? null;
    const localSid = ss.find((s) => s.host_id === "local")?.id ?? null;
    ck.check("最大化的是上次那格（本机 = 副格）",
      p.length === 2 && p.find((x) => x.slot === "second")?.max === true && p.find((x) => x.slot === "main")?.hidden === true
      && p.find((x) => x.slot === "second")?.sid === localSid && p.find((x) => x.slot === "main")?.sid === prodSid,
      JSON.stringify({ p, prodSid, localSid }));
    const prodText = await termText(page, prodSid);
    const localText = await termText(page, localSid);
    ck.check("两条快照各重放进各自的面板（不串格、不挤成一张）",
      (prodText ?? "").includes("prod split scene") && !(prodText ?? "").includes("local split scene")
      && (localText ?? "").includes("local split scene") && !(localText ?? "").includes("prod split scene"),
      `${JSON.stringify((prodText ?? "").slice(-60))} / ${JSON.stringify((localText ?? "").slice(-60))}`);
    ck.check("toast：已恢复 2 个会话现场",
      await poll(page, () => [...document.querySelectorAll(".toast")].some((e) => (e.textContent ?? "").includes("已恢复 2 个会话现场")), null, 4000), "");
    // 还原最大化：上下 · 0.3 的几何还在
    await page.evaluate(() => document.querySelector(".pane-max [data-testid='pane-max']")?.click());
    await page.waitForTimeout(600);
    v = await view(page);
    const g2 = await geo(page);
    ck.check("还原后两格回归：上下分屏 · 主格占比 0.3",
      v.max === 0 && v.hidden === 0 && v.dir === "tb" && near(v.frac, 0.3, 0.02)
      && near(g2.main.h, 0.3, 0.03) && near(g2.second.t, 0.3, 0.03), JSON.stringify({ v, g2 }));

    // ── C. 同主机两张标签（写：UI 改名 + 复制标签页；读：重连 / 现场）──
    // 清场：退出分屏后逐个关闭（关光 = 存档记空集，与旧形状同一语义）
    await rightClickTabIdx(page, 0);
    await clickItem(page, "退出分屏");
    await page.waitForTimeout(400);
    for (let i = 0; i < 2; i++) {
      const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
      if (n === 0) break;
      await closeTabIdx(page, 0);
    }
    ws = await blob(page);
    ck.check("关光所有标签 = 存档记空集（上次全部关闭）", Array.isArray(ws.tabs?.tabs) && ws.tabs.tabs.length === 0, JSON.stringify(ws.tabs));
    await connect(page, "prod-1");
    await renameActiveTab(page, "构建");
    await rightClickTabIdx(page, 0);
    await clickItem(page, "复制标签页（同主机新会话）");
    await page.waitForTimeout(1200);
    await renameActiveTab(page, "日志");
    const twinsWritten = await poll(page, () => {
      const b = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
      const t = b?.tabs?.tabs ?? [];
      return t.length === 2 && t[0].title === "构建" && t[1].title === "日志";
    }, null, 8000);
    ck.check("同主机两张标签在 tabs 域各记各的（构建 / 日志）", twinsWritten, JSON.stringify((await blob(page))?.tabs));
    ws = await blob(page);
    ck.check("两张都是单面板标签、同一台主机；自定名同时是标签名与面板名（未改名时两者皆空）",
      ws.tabs.tabs.every((t) => t.split === null && t.panels.length === 1 && t.panels[0].host_id === "h-prod1"
        && t.panels[0].title === t.title && t.title !== null),
      JSON.stringify(ws.tabs.tabs));
    ck.check("旧形状只能表达一台：主机清单去重成一项", JSON.stringify(ws.sessions?.last) === JSON.stringify(["h-prod1"]), JSON.stringify(ws.sessions));

    // C1. reload → 重连：两张标签、次序与自定名不变
    await reloadAndClear(page);
    ws = await blob(page);
    ck.check("D：reload + 清预置后两张标签的结构原样",
      JSON.stringify(ws.tabs?.tabs?.map((t) => t.title)) === JSON.stringify(["构建", "日志"]), JSON.stringify(ws.tabs?.tabs));
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("重连后是两张标签（不是旧形状的一张）",
      await poll(page, () => document.querySelectorAll(".tab").length === 2, null, 8000), "");
    await page.waitForTimeout(900);
    tabs = await tabsInfo(page);
    ss = await sessions(page);
    ck.check("标签次序与自定名不变：构建、日志；两条会话都是 prod-1",
      tabs.map((t) => t.text).join("|") === "构建|日志" && ss.length === 2 && ss.every((s) => s.host_id === "h-prod1"),
      JSON.stringify({ tabs, hosts: ss.map((s) => s.host_id) }));
    ck.check("活动标签 = 存档记的那张（日志）",
      tabs.find((t) => t.active)?.text === "日志", JSON.stringify(tabs.map((t) => [t.text, t.active])));

    // C2. 同主机两条快照逆序给：按结构签名各认各的标签，内容不串
    const now2 = new Date().toISOString();
    await page.evaluate((seed) => localStorage.setItem("ui.v2.restore", JSON.stringify(seed)), [
      { host_id: "h-prod1", saved_at: now2, tab_name: "日志", checkpoint: ckOf("logs scene") },
      { host_id: "h-prod1", saved_at: now2, tab_name: "构建", checkpoint: ckOf("build scene") },
    ]);
    await reloadAndClear(page);
    await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.click());
    await page.waitForSelector('[data-testid="restore-mask"]', { state: "hidden", timeout: 15000 });
    ck.check("现场恢复后两张标签都在", await poll(page, () => document.querySelectorAll(".tab").length === 2, null, 6000), "");
    await page.waitForTimeout(1800);
    tabs = await tabsInfo(page);
    const buildSid = tabs.find((t) => t.text === "构建")?.sid ?? null;
    const logsSid = tabs.find((t) => t.text === "日志")?.sid ?? null;
    const buildText = await termText(page, buildSid);
    const logsText = await termText(page, logsSid);
    ck.check("两条同主机快照各归各位：构建标签里是 build scene、日志标签里是 logs scene",
      tabs.map((t) => t.text).join("|") === "构建|日志" && buildSid && logsSid && buildSid !== logsSid
      && (buildText ?? "").includes("build scene") && !(buildText ?? "").includes("logs scene")
      && (logsText ?? "").includes("logs scene") && !(logsText ?? "").includes("build scene"),
      `${JSON.stringify({ build: (buildText ?? "").slice(-50), logs: (logsText ?? "").slice(-50) })}`);

    // ── E. 恢复中途取消：盘上结构一字不动，未处理的快照全部保留 ──
    const beforeCancel = JSON.stringify((await blob(page)).tabs);
    await page.evaluate((seed) => localStorage.setItem("ui.v2.restore", JSON.stringify(seed)), [
      { host_id: "h-noint", saved_at: new Date().toISOString(), checkpoint: ckOf("cancel me") },
      { host_id: "h-prod1", saved_at: new Date().toISOString(), tab_name: "构建", checkpoint: ckOf("must remain") },
    ]);
    await reloadAndClear(page);
    ck.check("有「恢复上次现场（2）」入口",
      await poll(page, () => (document.querySelector('[data-testid="restore-scene"]')?.textContent ?? "").includes("恢复上次现场（2）"), null, 6000), "");
    const tabsBeforeCancel = JSON.stringify((await blob(page)).tabs);
    await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.click());
    await page.waitForSelector(".hk-dialog", { timeout: 8000 });
    // 本机以外的 h-prod1 已预置信任：它在门挂着期间就连上了——取消必须把它一并收掉
    await page.waitForTimeout(700);
    await page.click('[data-testid="restore-gate-cancel"]');
    await page.waitForSelector('[data-testid="restore-mask"]', { state: "hidden", timeout: 8000 });
    await page.waitForTimeout(800);
    ss = await sessions(page);
    ck.check("取消后没有残留会话（已连上的那台也收掉）", ss.length === 0, JSON.stringify(ss.map((s) => s.host_id)));
    ck.check("取消不写盘：tabs 域与恢复前逐字相同",
      JSON.stringify((await blob(page)).tabs) === tabsBeforeCancel && tabsBeforeCancel === beforeCancel,
      `${beforeCancel} → ${tabsBeforeCancel} → ${JSON.stringify((await blob(page)).tabs)}`);
    ck.check("未处理的两条快照全部保留",
      (await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.textContent ?? "")).includes("恢复上次现场（2）"), "");

    // ── G. 已有活动标签时的后台恢复（真实域 = 启动自动本机标签占着首屏）──
    // 种纯旧形状（升级前的库：只有 sessions 域）；reload 后预置两台标签开着且活动
    await page.evaluate(() => localStorage.removeItem("ui.v2.restore"));
    await seedOnNextLoad(page, "ui.v2.workspace", {
      schema_version: 1, chrome: "dark", hostbar: null, terminal: null, transfers: null,
      sessions: { last: ["h-staging1", "h-prod1"], panes: [] },
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1800);
    const existing = await tabsInfo(page);
    const existingActive = await activeSid(page);
    ck.check("准备：预置两台标签开着（不被收养、不被重排）", existing.length === 2, JSON.stringify(existing));
    await page.evaluate(() => window.__t_workspace.reconnect());
    ck.check("staging-1 新会话首连过指纹门", await poll(page, () => !!document.querySelector(".hk-dialog"), null, 8000), "");
    await trustGate(page);
    ck.check("后台恢复完成：多了两张标签",
      await poll(page, () => document.querySelectorAll(".tab").length === 4, null, 10000), "");
    await page.waitForTimeout(1200);
    tabs = await tabsInfo(page);
    ss = await sessions(page);
    ck.check("既有两张标签原样排在前（同 sid、同序），恢复的两张接在后面",
      tabs.slice(0, 2).map((t) => t.sid).join() === existing.map((t) => t.sid).join()
      && tabs[2]?.text === "staging-1" && tabs[3]?.text === "prod-1",
      JSON.stringify({ existing, tabs }));
    ck.check("收尾落到存档的活动标签（旧形状不记 → 计划序最后一张 = prod-1）",
      (await activeSid(page)) === tabs[3]?.sid && tabs[3].active, JSON.stringify(tabs.map((t) => [t.text, t.active])));
    ck.check("没有遮罩（后台进行不拦手）", await page.evaluate(() => !document.querySelector('[data-testid="restore-mask"]')), "");
    ck.check("旧形状的库：恢复后即迁出 tabs 域（既有在前、恢复在后；旧形状仍由它派生）",
      await poll(page, () => {
        const b = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
        return b?.tabs?.v === 1 && b.tabs.tabs?.length === 4
          && b.tabs.tabs.map((t) => t.panels[0]?.host_id).join() === "h-prod1,h-staging1,h-staging1,h-prod1";
      }, null, 6000), JSON.stringify((await blob(page))?.tabs));

    // G2. 用户中途导航过：收尾不抢视图
    const activeBefore = await activeSid(page);
    const countBefore = (await tabsInfo(page)).length;
    const chosen = existing.find((t) => t.sid !== activeBefore)?.sid ?? existing[0].sid;
    await page.evaluate((sid) => {
      window.__t_workspace.reconnect();
      // 同一拍里用户切走（模拟恢复期间导航）：推进焦点代际
      [...document.querySelectorAll(".tab")].find((t) => t.dataset.sid === sid)?.click();
    }, chosen);
    await page.waitForTimeout(400);
    ck.check("G2 准备：用户已切到自己选的标签", (await activeSid(page)) === chosen, `${chosen} / ${await activeSid(page)}`);
    ck.check("G2：后台恢复完成（再多了四张标签）",
      await poll(page, (n) => document.querySelectorAll(".tab").length === n, countBefore + 4, 12000), "");
    await page.waitForTimeout(1200);
    ck.check("用户中途导航过：视图停在用户选的标签，恢复完不抢回来",
      (await activeSid(page)) === chosen && chosen !== activeBefore, `${activeBefore} → ${chosen} → ${await activeSid(page)}`);
  },
};
