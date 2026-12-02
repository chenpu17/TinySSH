// 120 标签身份（tab-view-tmux-model §5.1/§5.4）：标签的键会随分屏结构变化
// （`s:<sid>` ↔ `g:<gid>`），身份 `tab_id` 要跟着「这张标签」走：
//   - 存档 → 恢复：同一张标签沿用存档里的 id（结构重建不换 identity）；
//   - 分屏并入：组标签继承「被并入的那张主格标签」的 id；
//   - 重启 → 重连：分屏标签的身份仍在；
//   - 退出分屏：主格继承、副格成为新标签（拿新 id，不复用旧的）。
// 纯模块（身份迁移规则、存档读写）在 test/workspace-model.cjs。
const poll = async (page, fn, arg, tmo = 8000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};
const blob = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}"));
const tabIds = (page) =>
  page.evaluate(() => (JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? []).map((t) => t.tab_id ?? null));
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
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66/113/116/117/118/119 同款）。 */
let seedSeq = 0;
const seedOnNextLoad = async (page, key, value) => {
  const onceKey = `__tinyssh_seed_once_${++seedSeq}_${key}`;
  await page.addInitScript(({ key, raw, onceKey }) => {
    if (localStorage.getItem(onceKey) !== "1") return;
    localStorage.setItem(key, raw);
    localStorage.removeItem(onceKey);
  }, { key, raw: JSON.stringify(value), onceKey });
  await page.evaluate((onceKey) => localStorage.setItem(onceKey, "1"), onceKey);
};
const closeDemoTabs = async (page) => {
  for (let i = 0; i < 2; i++) {
    const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
    if (n === 0) break;
    await closeTabIdx(page, 0);
  }
  await page.waitForTimeout(300);
};
const reloadAndClear = async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1600);
  await closeDemoTabs(page);
};
const activate = async (page, idx) => {
  await page.evaluate((i) => document.querySelectorAll(".tab")[i]?.click(), idx);
  await page.waitForTimeout(600);
};
/** spec 76/113 同款：把第 idx 个标签拖到终端区 (fx, fy) 落点（右半 = 左右分屏）。 */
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
const panel = (hostId) => ({
  host_id: hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null,
});

module.exports = {
  title: "标签身份：恢复沿用 tab_id，分屏并入/退出与重启都跟着这张标签走",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    await closeDemoTabs(page);
    // 上一轮运行写入的存档：两张本机标签，各带稳定 tab_id
    await seedOnNextLoad(page, "ui.v2.workspace", {
      schema_version: 1, chrome: "dark", hostbar: null, terminal: null, transfers: null,
      tabs: { v: 1, saved_at: Date.now(), active: 0, tabs: [
        { tab_id: "t-a-120", title: null, split: null, panels: [panel("local")] },
        { tab_id: "t-b-120", title: null, split: null, panels: [panel("local")] },
      ] },
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    ck.check("准备：欢迎页有「重连上次会话」",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("恢复出两张标签",
      await poll(page, () => document.querySelectorAll(".tab").length === 2, null, 12000), "");
    ck.check("恢复沿用存档里的标签 id（结构重建不换 identity）",
      await poll(page, () => {
        const ids = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs?.map((t) => t.tab_id) ?? [];
        return ids.length === 2 && ids[0] === "t-a-120" && ids[1] === "t-b-120";
      }, null, 10000),
      JSON.stringify(await tabIds(page)));

    // ── 并入：第二张拖进第一张（第一张是活动标签 = 组的主格）──
    await activate(page, 0);
    await dragTab(page, 1, 0.9, 0.5);
    ck.check("分屏并入：组标签继承主格那张标签的 id（副格自己的旧 id 作废）",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? [];
        return t.length === 1 && !!t[0].split && t[0].tab_id === "t-a-120";
      }, null, 8000),
      JSON.stringify((await blob(page))?.tabs?.tabs));

    // ── 重启 → 重连：分屏标签的身份仍在 ──
    await reloadAndClear(page);
    ck.check("准备：重连入口在",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("重启后仍是同一张分屏标签（结构与身份都回来）",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? [];
        return t.length === 1 && !!t[0].split && t[0].tab_id === "t-a-120";
      }, null, 12000),
      JSON.stringify((await blob(page))?.tabs?.tabs));

    // ── 退出分屏：主格继承，副格成为新标签（不复用旧 id）──
    await rightClickTabIdx(page, 0);
    await clickItem(page, "退出分屏");
    ck.check("退出分屏：主格继承组身份，副格拿新 id（两张标签、不复用旧 id）",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? [];
        if (t.length !== 2 || t.some((x) => x.split)) return false;
        const ids = t.map((x) => x.tab_id);
        return ids.filter((x) => x === "t-a-120").length === 1
          && ids.every((x) => x && x !== "t-b-120")
          && new Set(ids).size === 2;
      }, null, 8000),
      JSON.stringify(await tabIds(page)));
  },
};
