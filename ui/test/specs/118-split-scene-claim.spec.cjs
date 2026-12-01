// 118 同主机分屏两半签名全等的现场恢复（tab-view-tmux-model §5.5 第 4 步的过渡规则）：
// 一台主机的两张纯 shell 标签分屏后，「未改名、无 tmux、无格子、默认 shell」四个字段
// 完全一样，存档里的两个面板按结构签名无从区分。原实现让一条快照连续认领两个面板，
// 另一半的条目被挤成额外标签——恢复出的标签数比存档多、两半滚回同一段画面。
// 这里用同一台主机的两条本机快照做真实回放：结构必须仍是一张分屏标签，两条滚回各
// 回填到一格（互不重复），存档回写后仍是两面板。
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
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66/113/116/117 同款）。 */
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
/** 每个本机会话终端里能读到的正文（按行拼起来）。 */
const sessionTexts = (page) => page.evaluate(async () => {
  const ss = (await window.__demoInvoke("list_sessions")).filter((s) => s.host_id === "local");
  const textOf = (sid) => {
    const term = window.__t_terms?.get(sid);
    if (!term) return "";
    const b = term.buffer.active;
    const lines = [];
    for (let y = 0; y < b.length; y++) lines.push(b.getLine(y)?.translateToString(true) ?? "");
    return lines.join("\n");
  };
  return ss.map((s) => ({ sid: s.id, text: textOf(s.id) }));
});

module.exports = {
  title: "同主机分屏的现场恢复：签名全等的两半各认各的快照，结构仍是一张分屏",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    // 同一个人的本机标签分屏成两格（DEMO 的欢迎页/标签条行为同真实域）
    await seedOnNextLoad(page, "ui.v2.workspace", seedBlob({
      v: 1, saved_at: Date.now(), active: 0,
      tabs: [{ title: null, split: { dir: "lr", frac: 0.5, maximized: null, focus: null },
        panels: [panel("local"), panel("local")] }],
    }));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    await page.evaluate((seed) => {
      localStorage.setItem("ui.v2.restore", JSON.stringify(seed));
    }, [
      { host_id: "local", saved_at: new Date().toISOString(), tmux_session: null, tmux_panes: [],
        checkpoint: ckOf("split-half-118-LEFT") },
      { host_id: "local", saved_at: new Date().toISOString(), tmux_session: null, tmux_panes: [],
        checkpoint: ckOf("split-half-118-RIGHT") },
    ]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    ck.check("准备：欢迎页有「恢复上次现场（2）」入口",
      await poll(page, () => (document.querySelector('[data-testid="restore-scene"]')?.textContent ?? "").includes("恢复上次现场（2）"), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.click());
    await page.waitForSelector('[data-testid="restore-mask"]', { state: "hidden", timeout: 15000 }).catch(() => {});
    ck.check("结构不增：恢复成一张分屏标签（不是两条/三条旁支）",
      await poll(page, () => document.querySelectorAll(".tab").length === 1, null, 10000),
      JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".tab")].map((t) => ({
        gid: t.dataset.gid ?? null, sid: t.dataset.sid ?? null,
      })))));
    ck.check("标签是分屏组",
      await page.evaluate(() => !!document.querySelector(".tab")?.dataset.gid), "");
    ck.check("两半都建起本机会话",
      await poll(page, async () => (await window.__demoInvoke("list_sessions")).filter((s) => s.host_id === "local").length === 2, null, 8000),
      JSON.stringify((await sessionTexts(page)).map((x) => x.sid)));
    const texts = await sessionTexts(page);
    const count = (marker) => texts.reduce((n, x) => n + (x.text.includes(marker) ? 1 : 0), 0);
    ck.check("两条快照各回填到一格：左段只出现一次、右段只出现一次",
      count("split-half-118-LEFT") === 1 && count("split-half-118-RIGHT") === 1,
      JSON.stringify(texts.map((x) => x.text.slice(-120))));
    ck.check("两段画面落在不同会话（不在同一格重复填）",
      texts.some((x) => x.text.includes("split-half-118-LEFT") && !x.text.includes("split-half-118-RIGHT"))
      && texts.some((x) => x.text.includes("split-half-118-RIGHT") && !x.text.includes("split-half-118-LEFT")),
      JSON.stringify(texts.map((x) => x.text.slice(-120))));
    ck.check("存档回写后仍是两面板的一张分屏标签",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs;
        return t?.tabs?.length === 1 && (t.tabs[0]?.panels ?? []).length === 2;
      }, null, 8000),
      JSON.stringify((await blob(page))?.tabs?.tabs));
  },
};
