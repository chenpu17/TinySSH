// 117 本机标签的 shell 选择跨恢复保留（tab-view-tmux-model D 项）：同一个人的两个
// 本机标签可能一个 PowerShell、一个 Git Bash——恢复都退回默认 shell 就换了现场。
//   A 右键「用 Git Bash 新开」建本机标签 → 会话经 list_sessions 带 local_shell，
//     工作空间存档的面板带上 shell（仅本机）。
//   B reload → 「重连上次会话」→ 新会话仍按存档里的 shell 原样新开。
//   C 存档面板没有 shell 字段（升级前的旧存档）+ 退出快照带 local_shell →
//     「恢复上次现场」时结构取存档、shell 退回快照带的。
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
    text: t.querySelector(".tab-label")?.textContent ?? "",
    gid: t.dataset.gid ?? null,
    sid: t.dataset.sid,
  })));
const sessions = (page) => page.evaluate(() => window.__demoInvoke("list_sessions", {}));
const locals = async (page) => (await sessions(page)).filter((s) => s.host_id === "local");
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
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66/113/116 同款）。 */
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
const reloadAndClear = async (page) => {
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1600);
  // demo 预置会话随 reload 回来；先关掉让欢迎页可见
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
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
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
/** 本机主机卡右键 → 指定的「用 X 新开」菜单项。 */
const localShellNew = async (page, shellName) => {
  await page.evaluate(() => {
    const card = [...document.querySelectorAll(".host-card")].find((c) => c.textContent.includes("本机"));
    if (!card) throw new Error("local host card not found");
    card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 180 }));
  });
  await page.waitForTimeout(350);
  await page.evaluate((name) => {
    const b = [...document.querySelectorAll(".ctx-menu [role=menuitem]")].find((x) => x.textContent.includes(`用 ${name} 新开`));
    if (!b) throw new Error("menu item not found: " + name);
    b.click();
  }, shellName);
};

module.exports = {
  title: "本机标签的 shell 选择跨恢复保留：右键新开、重连、恢复现场都原样新开",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    await closeTabIdx(page, 0);
    await closeTabIdx(page, 0);

    // ── A. 右键「用 Git Bash 新开」→ 会话带 shell、存档面板带 shell ──
    ck.check("A 准备：欢迎页（预置会话已关）",
      await page.evaluate(() => !!document.querySelector(".welcome")), "");
    await localShellNew(page, "Git Bash");
    ck.check("A：本机标签建起来",
      await poll(page, () => document.querySelectorAll(".tab").length === 1, null, 8000),
      JSON.stringify(await tabsInfo(page)));
    const lsA = await poll(page, async (want) => {
      const ss = (await window.__demoInvoke("list_sessions", {})).filter((s) => s.host_id === "local");
      return ss.length === 1 && ss[0].local_shell === want;
    }, GIT_BASH, 8000);
    ck.check("A：列表里本机会话带所选 shell", lsA, JSON.stringify(await locals(page)));
    ck.check("A：存档面板记下 shell（仅本机；用户主动建连已武装写入）",
      await poll(page, (want) => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs;
        return t?.tabs?.length === 1 && t.tabs[0].panels[0].host_id === "local"
          && t.tabs[0].panels[0].shell === want;
      }, GIT_BASH, 8000),
      JSON.stringify((await blob(page))?.tabs?.tabs));

    // 同一个人的两个本机标签各用各的 shell（问题的真实形态）：再开一个 PowerShell
    await localShellNew(page, "Windows PowerShell");
    ck.check("A：第二个本机标签建起来",
      await poll(page, () => document.querySelectorAll(".tab").length === 2, null, 8000),
      JSON.stringify(await tabsInfo(page)));
    ck.check("A：两个会话各带各的 shell（Git Bash / PowerShell）",
      await poll(page, async (wants) => {
        const got = (await window.__demoInvoke("list_sessions", {})).filter((s) => s.host_id === "local").map((s) => s.local_shell);
        return got.length === 2 && wants.every((w) => got.includes(w));
      }, [GIT_BASH, POWERSHELL], 8000), JSON.stringify(await locals(page)));
    ck.check("A：存档逐标签记各自的 shell",
      await poll(page, (wants) => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs;
        const got = (t?.tabs ?? []).map((x) => x.panels?.[0]?.shell);
        return got.length === 2 && wants.every((w) => got.includes(w));
      }, [GIT_BASH, POWERSHELL], 8000),
      JSON.stringify((await blob(page))?.tabs?.tabs));

    // ── B. reload → 「重连上次会话」仍按存档里的 shell 各自新开 ──
    await reloadAndClear(page);
    const baselineB = JSON.stringify((await blob(page)).tabs?.tabs);
    ck.check("B 准备：存档里仍是两张带各自 shell 的本机标签",
      JSON.parse(baselineB ?? "[]")?.length === 2
      && [GIT_BASH, POWERSHELL].every((w) => JSON.parse(baselineB).some((x) => x.panels?.[0]?.shell === w)),
      baselineB);
    ck.check("B：欢迎页有「重连上次会话」入口",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("B：两张本机标签都恢复回来",
      await poll(page, () => document.querySelectorAll(".tab").length === 2, null, 10000),
      JSON.stringify(await tabsInfo(page)));
    ck.check("B：恢复出的两个会话各用各的 shell（没都退回默认）",
      await poll(page, async (wants) => {
        const got = (await window.__demoInvoke("list_sessions", {})).filter((s) => s.host_id === "local").map((s) => s.local_shell);
        return got.length === 2 && wants.every((w) => got.includes(w));
      }, [GIT_BASH, POWERSHELL], 8000), JSON.stringify(await locals(page)));

    // ── C. 旧存档（面板无 shell 字段）+ 快照带 local_shell → 现场恢复退回快照的 ──
    const seedC = seedBlob({
      v: 1, saved_at: Date.now(), active: 0,
      tabs: [{ title: null, split: null, panels: [panel("local")] }],
    });
    await seedOnNextLoad(page, "ui.v2.workspace", seedC);
    await reloadAndClear(page);
    ck.check("C 准备：盘上是没有 shell 字段的旧存档",
      JSON.parse(JSON.stringify((await blob(page)).tabs?.tabs))?.[0]?.panels?.[0]?.shell === null,
      JSON.stringify((await blob(page))?.tabs?.tabs));
    await page.evaluate((seed) => {
      localStorage.setItem("ui.v2.restore", JSON.stringify(seed));
    }, [{
      host_id: "local",
      saved_at: new Date().toISOString(),
      tmux_session: null,
      tmux_panes: [],
      local_shell: "/opt/homebrew/bin/fish",
      checkpoint: ckOf("scene-local-117"),
    }]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    for (let i = 0; i < 2; i++) {
      const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
      if (n === 0) break;
      await closeTabIdx(page, 0);
    }
    ck.check("C：欢迎页有「恢复上次现场（1）」入口",
      await poll(page, () => (document.querySelector('[data-testid="restore-scene"]')?.textContent ?? "").includes("恢复上次现场（1）"), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="restore-scene"]')?.click());
    ck.check("C：本机标签恢复回来",
      await poll(page, () => document.querySelectorAll(".tab").length === 1, null, 10000),
      JSON.stringify(await tabsInfo(page)));
    ck.check("C：旧存档缺 shell 时退回快照带的（fish 原样新开）",
      await poll(page, async () => {
        const ss = (await window.__demoInvoke("list_sessions", {})).filter((s) => s.host_id === "local");
        return ss.length === 1 && ss[0].local_shell === "/opt/homebrew/bin/fish";
      }, null, 8000), JSON.stringify(await locals(page)));
    ck.check("C：恢复完整成功后存档回写成带 shell 的面板",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs;
        return t?.tabs?.length === 1 && t.tabs[0].panels[0].shell === "/opt/homebrew/bin/fish";
      }, null, 8000), JSON.stringify((await blob(page))?.tabs?.tabs));
  },
};
