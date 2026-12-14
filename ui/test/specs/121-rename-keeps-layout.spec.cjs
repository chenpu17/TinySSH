// 121 改名不动布局（KI-163）：窗格布局树、最大化、落焦在运行态按视图 id（viewId）记，
// tmux 会话名只在存档/恢复边界翻译（见 workspace/view-state.ts 的 mapLayoutKeys）。
// 此前的实现拿 tmux 会话名当布局叶子键，改名要回写树、且按名记的最大化会直接失效。
// 这里用真实回放钉住：
//   1. 拖过分隔条的布局（主视图 0.5→0.64）+ 最大化 logs 格；
//   2. C-b $ 把 logs 改名成 app（demo 计 3s 快照对账）；
//   3. 改名后最大化仍在同一格；还原后布局仍是拖过的位置；
//   4. 布局树的叶子键是视图 id，不是 tmux 会话名。
// 纯模块翻译（viewId ↔ 存档名）在 test/workspace-model.cjs。
const SID = "s-demo-0001";

const poll = async (page, fn, arg, tmo = 8000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};
/** 逐行扫终端缓冲（xterm 走 WebGL 画布，DOM 文本读不到——只能读 buffer）。 */
const bufHas = (page, key, needle) =>
  page.evaluate(({ key, needle }) => {
    const t = window.__t_pane_terms?.get(key);
    if (!t) return false;
    const b = t.buffer.active;
    for (let i = Math.max(0, b.length - 300); i < b.length; i++) {
      if ((b.getLine(i)?.translateToString(true) ?? "").includes(needle)) return true;
    }
    return false;
  }, { key, needle });
const pollBuf = async (page, key, needle, tmo = 5000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await bufHas(page, key, needle)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};
const clickTab = (page, namePart) =>
  page.evaluate((t) => {
    const tab = [...document.querySelectorAll(".tab")].find((x) => x.textContent?.includes(t));
    if (tab) tab.click();
  }, namePart);
const waitToast = (page, substr, timeout = 7000) =>
  poll(page, (s) => [...document.querySelectorAll(".toast")].some((e) => (e.textContent ?? "").includes(s)), substr, timeout);
const openQuickMenu = async (page) => {
  await page.evaluate(() => {
    const open = !!document.querySelector('[data-testid="tmux-quick-menu"]');
    const btn = document.querySelector('[data-testid="tmux-quick"] button');
    if (btn && !open) btn.click();
  });
  return poll(page, () => !!document.querySelector('[data-testid="tmux-quick-menu"]'), null, 2000);
};
const cellOf = (page, name) =>
  page.evaluate((n) => {
    const c = document.querySelector(`.tmux-cell[data-tmux="${n}"]`);
    return c ? { id: c.dataset.paneId, shown: c.style.display === "flex" } : null;
  }, name);
/** #term 内分数坐标 → 视口坐标。 */
const termPt = (page, fx, fy) =>
  page.evaluate(({ fx, fy }) => {
    const r = document.getElementById("term").getBoundingClientRect();
    return { x: r.left + r.width * fx, y: r.top + r.height * fy };
  }, { fx, fy });
/** 找分隔条：dir="v" 时条身竖立、at 为 x 分数；返回条身上 across 处的视口坐标。 */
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
const mouseDrag = async (page, from, to) => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 4, from.y + 4, { steps: 2 });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
};
/** 各格相对 #term 的几何分数：主视图键 ":main"，可见格子按当前 tmux 会话名。 */
const tileGeo = (page) =>
  page.evaluate((sid) => {
    const box = document.getElementById("term").getBoundingClientRect();
    const out = {};
    const put = (k, el) => {
      const r = el.getBoundingClientRect();
      out[k] = { l: (r.left - box.left) / box.width, t: (r.top - box.top) / box.height, w: r.width / box.width, h: r.height / box.height };
    };
    const main = document.querySelector(`.term-session[data-sid="${sid}"]`);
    if (main) put(":main", main);
    for (const c of document.querySelectorAll(".tmux-cell")) if (c.style.display === "flex") put(c.dataset.tmux, c);
    return out;
  }, SID);
const approx = (a, b, eps = 0.012) => Math.abs(a - b) < eps;
/** 当前整幅呈哪一格：主视图隐藏 + 该格铺满 #term。 */
const zoomedOn = (page, name) =>
  page.evaluate(({ sid, name }) => {
    const box = document.getElementById("term").getBoundingClientRect();
    const c = document.querySelector(`.tmux-cell[data-tmux="${name}"]`);
    const m = document.querySelector(`.term-session[data-sid="${sid}"]`);
    if (!c || !m) return null;
    const r = c.getBoundingClientRect();
    return {
      cellShown: c.style.display === "flex",
      mainHidden: m.style.display === "none",
      full: Math.abs(r.width - box.width) < 2 && Math.abs(r.height - box.height) < 2,
      zoomTitle: c.querySelector("[data-testid='tmux-cell-zoom']")?.getAttribute("title") ?? "",
    };
  }, { sid: SID, name });

module.exports = {
  legacyTmux: true,
  title: "改名不动布局：布局树/最大化按 viewId 记，tmux 会话改名后位置与最大化原样保留（KI-163）",
  async run({ page, ck }) {
    await page.waitForTimeout(1200);
    // 远端清单扩成 work/logs；主视图 attach work，logs 并入面板格
    await page.evaluate((sid) => window.__demoInvoke("demo_tmux_fixture", { sid, sessions: ["work", "logs"] }), SID);
    await clickTab(page, "prod-1");
    await page.waitForTimeout(800);
    ck.check("准备：快接菜单可开", await openQuickMenu(page), "");
    await page.click('[data-testid="tmux-quick-item-work"]');
    ck.check("准备：主视图 attach work", await waitToast(page, "已恢复现场（tmux work"), "");
    await openQuickMenu(page);
    await page.click('[data-testid="tmux-pane-add-logs"]');
    ck.check("准备：logs 格出现",
      await poll(page, () => document.querySelector('.tmux-cell[data-tmux="logs"]')?.style.display === "flex", null, 5000), "");

    // ── 1. 拖过分隔条：主视图 0.5 → 0.64（自定义布局树）──
    const g0 = await tileGeo(page);
    ck.check("准备：自动平铺主视图左半", approx(g0[":main"].w, 0.5), JSON.stringify(g0));
    await mouseDrag(page, await divAt(page, "v", 0.5, 0.3), await termPt(page, 0.64, 0.3));
    const g1 = await tileGeo(page);
    ck.check("自定义布局：主视图 0.5→0.64、logs 从 0.64 起",
      approx(g1[":main"].w, 0.64) && approx(g1.logs.l, 0.64) && approx(g1.logs.w, 0.36), JSON.stringify(g1));

    // ── 2. 最大化 logs 格（按 viewId 记）──
    await page.click('.tmux-cell[data-tmux="logs"] [data-testid="tmux-cell-zoom"]');
    ck.check("最大化 logs 格：整幅呈这一格、主视图暂隐",
      await poll(page, ({ sid, name }) => {
        const box = document.getElementById("term").getBoundingClientRect();
        const c = document.querySelector(`.tmux-cell[data-tmux="${name}"]`);
        const m = document.querySelector(`.term-session[data-sid="${sid}"]`);
        if (!c || !m) return false;
        const r = c.getBoundingClientRect();
        return c.style.display === "flex" && m.style.display === "none"
          && Math.abs(r.width - box.width) < 2 && Math.abs(r.height - box.height) < 2;
      }, { sid: SID, name: "logs" }, 2000), JSON.stringify(await zoomedOn(page, "logs")));

    // ── 3. C-b $ 改名 logs → app（demo 3s 快照带回新名）──
    const c1 = await cellOf(page, "logs");
    const k1 = `${SID}:${c1.id}`;
    await page.evaluate((k) => window.__t_pane_terms?.get(k)?.focus(), k1);
    await page.waitForTimeout(200);
    await page.keyboard.press("Control+b");
    await page.keyboard.insertText("￥");
    ck.check("改名：C-b $ 出改名提示符（预填旧名）", await pollBuf(page, k1, "(rename-session) logs"), "");
    for (let i = 0; i < 40; i++) await page.keyboard.press("Backspace"); // 清预填旧名
    await page.keyboard.type("app");
    await page.keyboard.press("Enter");
    ck.check("改名跟随：格子标题换成 app（旧名格摘除）",
      await poll(page, () => !document.querySelector('.tmux-cell[data-tmux="logs"]')
        && document.querySelector('.tmux-cell[data-tmux="app"]')?.style.display === "flex", null, 9000), "");

    // ── 4. 改名后：最大化仍在同一格；还原后布局仍是拖过的位置 ──
    const z1 = await zoomedOn(page, "app");
    ck.check("改名后最大化不变（同一视图仍在放大、主视图仍暂隐）",
      !!z1 && z1.cellShown && z1.mainHidden && z1.full && z1.zoomTitle.includes("还原"), JSON.stringify(z1));
    await page.click('.tmux-cell[data-tmux="app"] [data-testid="tmux-cell-zoom"]');
    await page.waitForTimeout(400);
    const g2 = await tileGeo(page);
    ck.check("还原后布局仍是拖过的位置（改名没把树打回自动平铺）",
      approx(g2[":main"].w, 0.64) && approx(g2.app.l, 0.64) && approx(g2.app.w, 0.36), JSON.stringify(g2));

    // ── 5. 树叶子按视图 id 记：名字只是展示/存档，改名不需要动树 ──
    const leafKeys = await page.evaluate((sid) => {
      const tree = window.__t_pane_layout?.get(sid);
      const out = [];
      const walk = (n) => { if (!n) return; if (n.kids) n.kids.forEach(walk); else out.push(n.key); };
      walk(tree);
      return out;
    }, SID);
    ck.check("布局树叶子是视图 id（不是 tmux 会话名）：改名与树无关",
      leafKeys.length >= 2 && leafKeys.every((k) => /^v-/.test(k)), JSON.stringify(leafKeys));
  },
};
