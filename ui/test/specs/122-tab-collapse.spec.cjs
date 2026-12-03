// 122 标签收纳（暂不关注）：胶囊缩成「状态点 + 前两个字」，稳定排到标签条右侧；
// 会话照常在线，点击只打开视图、保持短胶囊；悬停提示给完整名称；分隔钮 │N 是收纳区
// 标记与「全部展开」入口；收纳状态随工作空间存档跨重启保留。
// 纯模型（稳定分区、短名取字、存档读写、恢复计划）在 test/workspace-model.cjs。
const poll = async (page, fn, arg, tmo = 8000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};
const blobTabs = (page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? []);
const tabLabels = (page) =>
  page.evaluate(() => [...document.querySelectorAll(".tab")].map((x) => x.querySelector(".tab-label")?.textContent ?? ""));
const tabCount = (page) => page.evaluate(() => document.querySelectorAll(".tab").length);
const collapsedCount = (page) => page.evaluate(() => document.querySelectorAll('.tab[data-collapsed="true"]').length);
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
/** 在下一次文档初始化、应用脚本运行前一次性写入 localStorage（spec 66/113/116/117/118/119/120 同款）。 */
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
    const n = await tabCount(page);
    if (n === 0) break;
    await closeTabIdx(page, 0);
  }
  await page.waitForTimeout(300);
};
const panel = (hostId) => ({
  host_id: hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null,
});

module.exports = {
  title: "标签收纳：短胶囊排右侧、点击不展开、悬停给全名、分隔钮全部展开、跨重启保留",
  async run({ page, ck }) {
    await page.waitForTimeout(800);
    await closeDemoTabs(page);
    // 三张带自定名的本机标签（不依赖演示域预置 SSH 会话），先跑一遍恢复做出稳定现场
    await seedOnNextLoad(page, "ui.v2.workspace", {
      schema_version: 1, chrome: "dark", hostbar: null, terminal: null, transfers: null,
      tabs: { v: 1, saved_at: Date.now(), active: 0, tabs: [
        { tab_id: "t-p-122-1", title: "prod-1", split: null, panels: [panel("local")] },
        { tab_id: "t-p-122-2", title: "prod-2", split: null, panels: [panel("local")] },
        { tab_id: "t-p-122-3", title: "prod-3", split: null, panels: [panel("local")] },
      ] },
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    ck.check("准备：欢迎页有「重连上次会话」",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("恢复出三张标签（prod-1 / prod-2 / prod-3）",
      await poll(page, () => {
        const l = [...document.querySelectorAll(".tab .tab-label")].map((x) => x.textContent);
        return l.length === 3 && l.join(",") === "prod-1,prod-2,prod-3";
      }, null, 12000), JSON.stringify(await tabLabels(page)));

    // ── 收纳第二张：胶囊缩短并排到最右，逻辑序与存档序都不动 ──
    const widths = await page.evaluate(() => [...document.querySelectorAll(".tab")].map((t) => t.getBoundingClientRect().width));
    await rightClickTabIdx(page, 1);
    await clickItem(page, "收纳标签（缩短并移到右侧）");
    ck.check("收纳后只剩一张短胶囊，且排到标签条最右",
      await poll(page, () => {
        const tabs = [...document.querySelectorAll(".tab")];
        return tabs.length === 3 && tabs.filter((t) => t.dataset.collapsed === "true").length === 1
          && tabs[2]?.dataset.collapsed === "true";
      }, null, 5000), JSON.stringify(await tabLabels(page)));
    const geo = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll(".tab")];
      const c = tabs.find((t) => t.dataset.collapsed === "true");
      return { collapsed: c?.getBoundingClientRect().width ?? 0, expanded: tabs.find((t) => t.dataset.collapsed !== "true")?.getBoundingClientRect().width ?? 0 };
    });
    ck.check("短胶囊只有状态点 + 两个字（宽度明显小于完整胶囊）",
      geo.collapsed > 30 && geo.collapsed < 80 && geo.expanded >= 100
      && JSON.stringify(await tabLabels(page)) === JSON.stringify(["prod-1", "prod-3", "pr"]),
      JSON.stringify({ geo, widths, labels: await tabLabels(page) }));
    ck.check("悬停提示带完整名称与「已收纳」",
      await page.evaluate(() => {
        const c = document.querySelector('.tab[data-collapsed="true"]');
        const tip = c?.getAttribute("title") ?? "";
        return tip.includes("prod-2") && tip.includes("已收纳");
      }), "");
    ck.check("存档序不变、只落 collapsed=true（实体序仍是唯一顺序真源）",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? [];
        return t.length === 3 && t.map((x) => x.tab_id).join(",") === "t-p-122-1,t-p-122-2,t-p-122-3"
          && t[1].collapsed === true && !t[0].collapsed && !t[2].collapsed;
      }, null, 8000), JSON.stringify(await blobTabs(page)));

    // ── 点击短胶囊：只打开视图，保持短胶囊 ──
    await page.evaluate(() => document.querySelector('.tab[data-collapsed="true"]')?.click());
    ck.check("点击短胶囊切到该视图，且它仍是短胶囊（不自动展开）",
      await poll(page, () => {
        const c = document.querySelector('.tab[data-collapsed="true"]');
        return !!c && c.classList.contains("tab-active") && c.dataset.collapsed === "true";
      }, null, 5000), "");
    ck.check("点击后仍只有一张短胶囊",
      (await collapsedCount(page)) === 1, String(await collapsedCount(page)));

    // ── 分隔钮：收纳区标记 + 全部展开 ──
    ck.check("收纳区前有分隔钮并报数量（│1）",
      await poll(page, () => {
        const g = document.querySelector('[data-testid="tab-collapse-gate"]');
        return !!g && (g.textContent ?? "").includes("1") && g.nextElementSibling?.dataset.collapsed === "true";
      }, null, 4000), "");
    await page.evaluate(() => document.querySelector('[data-testid="tab-collapse-gate"]')?.click());
    ck.check("点分隔钮全部展开，标签回到原序（prod-1 / prod-2 / prod-3）",
      await poll(page, () => {
        const l = [...document.querySelectorAll(".tab .tab-label")].map((x) => x.textContent);
        return document.querySelectorAll('.tab[data-collapsed="true"]').length === 0
          && l.join(",") === "prod-1,prod-2,prod-3";
      }, null, 5000), JSON.stringify(await tabLabels(page)));

    // ── 跨重启：收纳状态随存档回来 ──
    await rightClickTabIdx(page, 0);
    await clickItem(page, "收纳标签（缩短并移到右侧）");
    ck.check("准备：prod-1 已收纳（存档记下）",
      await poll(page, () => {
        const t = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? [];
        return t[0]?.tab_id === "t-p-122-1" && t[0]?.collapsed === true;
      }, null, 8000), "");
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1600);
    await closeDemoTabs(page);
    ck.check("准备：重启后重连入口在",
      await poll(page, () => !!document.querySelector('[data-testid="reconnect-last"]'), null, 6000), "");
    await page.evaluate(() => document.querySelector('[data-testid="reconnect-last"]')?.click());
    ck.check("重启恢复后 prod-1 仍是短胶囊并排在最右",
      await poll(page, () => {
        const tabs = [...document.querySelectorAll(".tab")];
        return tabs.length === 3 && tabs[2]?.dataset.collapsed === "true"
          && (tabs[2]?.getAttribute("title") ?? "").includes("prod-1");
      }, null, 12000), JSON.stringify(await tabLabels(page)));

    // ── 批量：收纳其余 / 全部展开（标签列表菜单） ──
    await page.evaluate(() => document.querySelector(".tab-all")?.click());
    ck.check("标签列表菜单里有「收纳其余」与「展开全部收纳」",
      await poll(page, () => !!document.querySelector('[data-testid="tm-collapse-others"]')
        && !!document.querySelector('[data-testid="tm-expand-collapsed"]'), null, 3000), "");
    await page.evaluate(() => document.querySelector('[data-testid="tm-expand-collapsed"]')?.click());
    ck.check("菜单「展开全部收纳」清空收纳区",
      await poll(page, () => document.querySelectorAll('.tab[data-collapsed="true"]').length === 0, null, 4000), "");
    await page.evaluate(() => document.querySelector(".tab-all")?.click());
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('[data-testid="tm-collapse-others"]')?.click());
    ck.check("菜单「收纳其余」把非活动标签全部收成短胶囊（2 张），分隔钮报 2",
      await poll(page, () => {
        const g = document.querySelector('[data-testid="tab-collapse-gate"]');
        return document.querySelectorAll('.tab[data-collapsed="true"]').length === 2
          && !!g && (g.textContent ?? "").includes("2");
      }, null, 5000), String(await collapsedCount(page)));

    // ── 撤销 toast：收纳可一键还原 ──
    await page.evaluate(() => document.querySelector('[data-testid="tab-collapse-gate"]')?.click());
    await page.waitForTimeout(400);
    await rightClickTabIdx(page, 1);
    await clickItem(page, "收纳标签（缩短并移到右侧）");
    ck.check("收纳后弹带「撤销」的 toast",
      await poll(page, () => [...document.querySelectorAll(".toast")].some((e) => (e.textContent ?? "").includes("已收纳")), null, 4000), "");
    await page.evaluate(() => document.querySelector('[data-testid="toast-action"]')?.click());
    ck.check("点「撤销」恢复原样",
      await poll(page, () => document.querySelectorAll('.tab[data-collapsed="true"]').length === 0, null, 4000), "");

    // ── 回归：三张全收纳且 active 本身是短胶囊时，「收纳其余」要把 active 展开并提交 ──
    // 旧实现用「本次新收纳数」当提交条件：active 从短变长时 n=0，提前 return，
    // 实体已改但界面与存档不动，直到下一次无关重渲染才静默变长。
    const openTabList = async () => {
      await page.evaluate(() => document.querySelector(".tab-all")?.click());
      await page.waitForTimeout(300);
    };
    await openTabList();
    await page.evaluate(() => document.querySelector('[data-testid="tm-collapse-others"]')?.click());
    await poll(page, () => document.querySelectorAll('.tab[data-collapsed="true"]').length === 2, null, 5000);
    // 把仍展开的 active 也收纳，制造「三张全短、active 也是短胶囊」的合法现场
    const expandedIdx = await page.evaluate(() =>
      [...document.querySelectorAll(".tab")].findIndex((t) => t.dataset.collapsed !== "true"));
    await rightClickTabIdx(page, expandedIdx);
    await clickItem(page, "收纳标签（缩短并移到右侧）");
    await poll(page, () => document.querySelectorAll('.tab[data-collapsed="true"]').length === 3, null, 5000);
    // 点一张短胶囊（只打开视图、保持短），再从菜单「收纳其余」
    await page.evaluate(() => document.querySelectorAll(".tab")[0]?.click());
    await poll(page, () => document.querySelectorAll(".tab")[0]?.classList.contains("tab-active") === true, null, 5000);
    await openTabList();
    await page.evaluate(() => document.querySelector('[data-testid="tm-collapse-others"]')?.click());
    ck.check("全部收纳后点短胶囊再「收纳其余」：active 展开、其余仍短，且展开态已落盘",
      await poll(page, () => {
        const tabs = [...document.querySelectorAll(".tab")];
        const active = document.querySelector(".tab.tab-active");
        const saved = JSON.parse(localStorage.getItem("ui.v2.workspace") ?? "{}")?.tabs?.tabs ?? [];
        return tabs.length === 3
          && tabs.filter((t) => t.dataset.collapsed === "true").length === 2
          && !!active && active.dataset.collapsed !== "true"
          && active.getBoundingClientRect().width > 100
          && saved.length === 3 && saved.filter((t) => t.collapsed === true).length === 2;
      }, null, 5000), JSON.stringify(await blobTabs(page)));
  },
};
