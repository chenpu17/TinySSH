// 116 设计文档 §7 的两条「存档不被冲掉」缺测（tab-view-tmux-model §7）：
//   1a 启动自动开的本地终端不武装存档写入——自动本机只在 Tauri 里跑，demo 以
//      `__t_workspace.autolocal()` 走与首装 effect 相同的调用（createSession …
//      localNew=false）；此后盘上的标签结构必须一字不动，且仍能照它恢复。
//   1b 恢复事务部分失败（一台连不上）不落盘——未完整成功不武装，失败主机留在
//      存档里，下一次恢复仍能把它建回来（demo 经 demo_fail_connect 造失败）。
// 取消路径（存档不动、条目保留）已在 spec 113 E 段覆盖，这里不重复。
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
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66/113 同款）。 */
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
  // demo 预置会话随 reload 回来；先关掉让欢迎页可见。本次装载没有用户动作 = 不武装
  for (let i = 0; i < 2; i++) {
    const n = await page.evaluate(() => document.querySelectorAll(".tab").length);
    if (n === 0) break;
    await closeTabIdx(page, 0);
  }
  await page.waitForTimeout(300);
};
const panel = (hostId) => ({ host_id: hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null });
const seedBlob = (tabs) => ({ schema_version: 1, chrome: "dark", hostbar: null, terminal: null, transfers: null, tabs });

module.exports = {
  title: "工作空间存档不被冲掉：启动自动本机不武装写入、恢复部分失败不落盘且可重试（§7 1a/1b）",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    await closeTabIdx(page, 0);
    await closeTabIdx(page, 0);

    // ── 1a. 启动自动本机（等价路径）不武装存档写入 ──
    // 种一张分屏标签（作战室：prod-1 | 本机，上下 0.3），reload 后它只是「上次的结构」
    const seedA = seedBlob({
      v: 1, saved_at: Date.now(), active: 0,
      tabs: [{
        title: "作战室",
        split: { dir: "tb", frac: 0.3, maximized: null, focus: null },
        panels: [panel("h-prod1"), panel("local")],
      }],
    });
    await seedOnNextLoad(page, "ui.v2.workspace", seedA);
    await reloadAndClear(page);
    const baselineA = JSON.stringify((await blob(page)).tabs);
    ck.check("1a 准备：盘上是上次的作战室分屏结构",
      JSON.parse(baselineA)?.tabs?.[0]?.title === "作战室" && JSON.parse(baselineA).tabs[0].split?.dir === "tb",
      baselineA);
    // 启动自动本机的同款调用（localNew=false）：本机会话建起来、占一个标签
    await page.evaluate(() => window.__t_workspace.autolocal());
    ck.check("1a：自动本机标签建起来",
      await poll(page, () => document.querySelectorAll(".tab").length === 1, null, 8000), JSON.stringify(await tabsInfo(page)));
    const ss = await sessions(page);
    ck.check("1a：会话是本机、没有远端", ss.length === 1 && ss[0].host_id === "local", JSON.stringify(ss.map((s) => s.host_id)));
    await page.waitForTimeout(1200);
    ck.check("1a：自动本机不武装存档写入（tabs 域与启动前逐字相同，没被单个本机标签覆盖）",
      JSON.stringify((await blob(page)).tabs) === baselineA,
      `${baselineA} → ${JSON.stringify((await blob(page)).tabs)}`);
    // 结构仍在且可用：照存档后台恢复，作战室分屏回到标签里
    await page.evaluate(() => window.__t_workspace.reconnect());
    ck.check("1a：随后照存档能恢复出分屏标签（存档没被冲掉）",
      await poll(page, () => !!document.querySelector(".tab[data-gid]"), null, 10000), JSON.stringify(await tabsInfo(page)));
    await page.waitForTimeout(900);
    const tabsA = await tabsInfo(page);
    ck.check("1a：恢复出的是作战室（自动本机标签原样排在前）",
      tabsA.length === 2 && tabsA[0].text === "本机" && tabsA[1].text === "作战室", JSON.stringify(tabsA));

    // ── 1b. 恢复事务部分失败：不落盘、失败主机留在存档里可重试 ──
    const seedB = seedBlob({
      v: 1, saved_at: Date.now(), active: 0,
      tabs: [
        { title: null, split: null, panels: [panel("h-prod1")] },
        { title: null, split: null, panels: [panel("local")] },
      ],
    });
    await seedOnNextLoad(page, "ui.v2.workspace", seedB);
    await reloadAndClear(page);
    const baselineB = JSON.stringify((await blob(page)).tabs);
    ck.check("1b 准备：盘上是 prod-1 / 本机两张单标签",
      JSON.parse(baselineB)?.tabs?.length === 2
      && JSON.parse(baselineB).tabs.map((t) => t.panels[0].host_id).join() === "h-prod1,local",
      baselineB);
    // 让 prod-1 的这次建连失败（一台连不上）；本机照常建起
    await page.evaluate(() => window.__demoInvoke("demo_fail_connect", { hostId: "h-prod1", times: 1 }));
    await page.evaluate(() => window.__t_workspace.reconnect());
    const partialToast = await poll(page, () => [...document.querySelectorAll(".toast")]
      .some((e) => (e.textContent ?? "").includes("个主机未恢复") && (e.textContent ?? "").includes("prod-1")), null, 10000);
    ck.check("1b：部分失败的提示点出 prod-1", partialToast,
      JSON.stringify(await page.evaluate(() => [...document.querySelectorAll(".toast")].map((e) => e.textContent))));
    await page.waitForTimeout(1200);
    ck.check("1b：只建起本机一台（没有 prod-1 的半截标签）",
      JSON.stringify((await sessions(page)).map((s) => s.host_id)) === JSON.stringify(["local"]), JSON.stringify(await sessions(page)));
    ck.check("1b：部分失败不落盘（tabs 域与恢复前逐字相同，失败主机没被写出存档）",
      JSON.stringify((await blob(page)).tabs) === baselineB,
      `${baselineB} → ${JSON.stringify((await blob(page)).tabs)}`);
    // 失败主机留在存档：下一次恢复把它建回来
    await page.evaluate(() => window.__t_workspace.reconnect());
    ck.check("1b：重试后 prod-1 建回来（标签数 1 既有本机 + 2 恢复）",
      await poll(page, () => document.querySelectorAll(".tab").length === 3, null, 10000),
      JSON.stringify(await tabsInfo(page)));
    await page.waitForTimeout(900);
    const tabsB = await tabsInfo(page);
    ck.check("1b：重试后标签是 本机 / prod-1 / 本机（既有在前，恢复按存档序）",
      tabsB.map((t) => t.text).join("|") === "本机|prod-1|本机", JSON.stringify(tabsB));
    ck.check("1b：完整成功后存档才回写（按恢复后的结构三张）",
      await poll(page, () => {
        const b = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}");
        return b?.tabs?.tabs?.length === 3 && b.tabs.saved_at > 0;
      }, null, 6000), JSON.stringify((await blob(page))?.tabs));
  },
};
