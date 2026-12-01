// 119 视图身份认领（tab-view-tmux-model §5.5 第 4 步）：同主机分屏的两半结构签名
// 全等时，存档面板与退出快照靠 `view_id` 对齐。快照由核心按创建时刻采集，条目序与
// 存档面板序不必一致——这里故意逆序（先右半后左半）。若按结构首适认领，左格会拿走
// 右半的滚回（画面串台）；按 id 认领则各回各位。恢复后存档回写仍带着各自的 id，
// 下一次恢复继续按身份对齐。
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
const rightClickTabIdx = async (page, idx) => {
  await page.evaluate((i) => {
    const tab = document.querySelectorAll(".tab")[i];
    if (!tab) throw new Error("tab not found: " + i);
    tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 380, clientY: 130 }));
  }, idx);
  await page.waitForTimeout(350);
};
const closeTabIdx = async (page, idx) => {
  await rightClickTabIdx(page, idx);
  await page.evaluate(() => {
    const b = [...document.querySelectorAll(".ctx-menu [role=menuitem]")].find((x) => x.textContent.includes("关闭会话"));
    if (!b) throw new Error("menuitem not found");
    b.click();
  });
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    const b = [...document.querySelectorAll(".confirm-dialog button")].find((x) => x.textContent.trim() === "关闭会话");
    if (b) b.click();
  });
  await page.waitForTimeout(900);
};
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66/113/116/117/118 同款）。 */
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
const panel = (hostId, extra = {}) => ({
  host_id: hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, ...extra,
});
const seedBlob = (tabs) => ({ schema_version: 1, chrome: "dark", hostbar: null, terminal: null, transfers: null, tabs });
const ckOf = (lineText) => ({
  cols: 80, rows: 24,
  buffers: [
    { lines: [[{ text: lineText, fg: null, bg: null, flags: 0 }]] },
    { lines: [] },
  ],
  active_buffer: 0,
  cursor: { x: 0, y: 1, visible: true, style: "block" },
  modes: { autowrap: true, application_cursor: false, bracketed_paste: false, origin_mode: false },
  title: null,
});
/** 分屏两半的终端正文 + 横向位置（左=主格）。 */
const panesOf = (page) => page.evaluate(() => [...document.querySelectorAll(".term-session")].map((el) => {
  const sid = el.dataset.sid ?? "";
  const term = window.__t_terms?.get(sid);
  const b = term?.buffer.active;
  const lines = [];
  if (b) for (let y = 0; y < b.length; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
  return { sid, x: el.getBoundingClientRect().left, text: lines.join("\n") };
}));

module.exports = {
  title: "视图身份：同签名分屏两半按 view_id 认领快照（逆序条目也不串台）",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    // 同一台主机的分屏两格，各带稳定视图 id（上一轮运行写入的存档）
    await seedOnNextLoad(page, "ui.v2.workspace", seedBlob({
      v: 1, saved_at: Date.now(), active: 0,
      tabs: [{ title: null, split: { dir: "lr", frac: 0.5, maximized: null, focus: null },
        panels: [panel("local", { view_id: "v-left-119" }), panel("local", { view_id: "v-right-119" })] }],
    }));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    // 快照条目逆序：右半先、左半后（核心按创建时刻采集，序不保证与面板序一致）
    await page.evaluate((seed) => {
      localStorage.setItem("ui.v2.restore", JSON.stringify(seed));
    }, [
      { host_id: "local", saved_at: new Date().toISOString(), tmux_session: null, tmux_panes: [],
        view_id: "v-right-119", checkpoint: ckOf("view-id-119-RIGHT") },
      { host_id: "local", saved_at: new Date().toISOString(), tmux_session: null, tmux_panes: [],
        view_id: "v-left-119", checkpoint: ckOf("view-id-119-LEFT") },
    ]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    ck.check("准备：欢迎页有「恢复上次现场（2）」入口",
      await poll(page, () => (document.querySelector('[data-testid="restore-scene"]')?.textContent ?? "").includes("恢复上次现场（2）"), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.click());
    await page.waitForSelector('[data-testid="restore-mask"]', { state: "hidden", timeout: 15000 }).catch(() => {});
    ck.check("结构仍是一张分屏标签",
      await poll(page, () => document.querySelectorAll(".tab").length === 1, null, 10000),
      JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".tab")].map((t) => ({
        gid: t.dataset.gid ?? null, sid: t.dataset.sid ?? null,
      })))));
    ck.check("两半都建起本机会话",
      await poll(page, () => document.querySelectorAll(".term-session").length === 2, null, 8000), "");
    const panes = await panesOf(page);
    const left = panes.sort((a, b) => a.x - b.x)[0];
    const right = panes[1];
    ck.check("左（主格）拿到左半的滚回、右拿到右半：逆序条目也不串台",
      left.text.includes("view-id-119-LEFT") && !left.text.includes("view-id-119-RIGHT")
      && right.text.includes("view-id-119-RIGHT") && !right.text.includes("view-id-119-LEFT"),
      JSON.stringify(panes.map((p) => ({ x: Math.round(p.x), tail: p.text.slice(-80) }))));
    ck.check("存档回写：两面板各带自己的视图 id（下一次恢复继续按身份对齐）",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs;
        const ids = (t?.[0]?.panels ?? []).map((p) => p.view_id);
        return t?.length === 1 && ids.length === 2 && ids[0] === "v-left-119" && ids[1] === "v-right-119";
      }, null, 8000),
      JSON.stringify((await blob(page))?.tabs?.tabs));
  },
};
