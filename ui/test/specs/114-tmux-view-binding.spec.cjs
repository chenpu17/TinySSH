// 114 tmux 视图绑定：同一主机的多个标签共用一个 tmux 服务器，「哪个标签看哪个会话」
// 必须各归其位。此前三处记账的归属放错了，叠出用户报的串标签（标签 1 建了会话，没接
// tmux 的标签 2 新建后被切到标签 1 的会话）：
//   · 「这个标签上次接着哪个会话」由前端按主机记（prefs.last[host_id]）——同一主机的
//     两个标签共用一条，谁最后接入谁改写；
//   · 「此刻接着什么」的记录跨重连不清——重连后是新 shell，却照旧下发 switch-client；
//   · 自动恢复不点名时「服务器上恰好一个会话就接」——把别人的现场认作自己的。
// 现在：绑定属于**视图**（核心随 list_sessions 下发 tmux_attached / tmux_bound），自动
// 恢复只认本视图绑定过、且清单证实在跑的会话；「同一会话不做两路视图」是核心的规则，
// 被拒是规则拒绝（kind=view_conflict）而不是操作失败。覆盖：
//   A 各归其位：接入记录与绑定落在本标签上，前端不再按主机另记
//   B 自动恢复只认绑定：没接过 tmux 的标签，勾了「下次自动」也不会接走别人的会话；
//     教学点过「仅重连」后回普通横幅（按主机压制，只压没有现场的）
//   C 新建会话接入的是发起的那个标签
//   D 跨标签标注与拒绝不留痕：被拒会话的近史不进本地 scrollback、本视图一动不动
//     （快接菜单 / ⌘K / 面板格三条路）
//   G 自动恢复被规则拒绝也如实说一句（info），现场仍欠着：对方放手后下一次照常接回
//   E 重连后用户敲键即接管：这一轮连接不恢复，绑定作废
//   F 显式分离清绑定：重连后不再把已经关掉的视图接回来
// demo 镜像：prod-1（预置信任，复制标签页不过指纹门）、清单 work（2 窗口）；同一主机
// 的标签共用一份清单对象（demoTmuxServer）。__demoInvoke 直达 list_sessions /
// stop_auto_reconnect / send_keys；toast 事后判定读 window.__t_toasts（见 harness 说明）。
const poll = async (page, fn, arg, tmo = 6000) => {
  const dl = Date.now() + tmo;
  while (Date.now() < dl) {
    if (await page.evaluate(fn, arg).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
};
const sessions = (page) => page.evaluate(() => window.__demoInvoke("list_sessions", {}));
/** 一条会话的视图事实：状态 / 此刻接着的 / 绑定过的 / 清单（name:windows）/ 面板格。 */
const view = async (page, sid) => {
  const s = ((await sessions(page)) ?? []).find((x) => x.id === sid);
  return s ? {
    state: s.state, attached: s.tmux_attached ?? null, bound: s.tmux_bound ?? null,
    names: (s.tmux?.sessions ?? []).map((x) => `${x.name}:${x.windows}`),
    panes: (s.panes ?? []).map((p) => `${p.tmux_session}${p.alive ? "" : "(dead)"}`),
  } : null;
};
const termText = (page, sid) => page.evaluate((s) => {
  const t = window.__t_terms?.get(s);
  if (!t) return null;
  const b = t.buffer.active;
  const out = [];
  for (let y = 0; y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? "");
  return out.join("\n");
}, sid);
/** 等终端末尾出现某段文本（xterm 写入是异步合帧的）。 */
const waitTerm = (page, sid, sub, tmo = 6000) => poll(page, ({ s, x }) => {
  const t = window.__t_terms?.get(s);
  if (!t) return false;
  const b = t.buffer.active;
  for (let y = Math.max(0, b.length - 200); y < b.length; y++) {
    if ((b.getLine(y)?.translateToString(true) ?? "").includes(x)) return true;
  }
  return false;
}, { s: sid, x: sub }, tmo);
const count = (text, sub) => (text ? text.split(sub).length - 1 : 0);
const prefs = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("tmux.v1.prefs") ?? "{}"));
const activate = async (page, sid) => {
  const ok = await page.evaluate((s) => {
    const tab = document.querySelector(`.tab[data-sid="${s}"]`);
    if (!tab) return false;
    tab.click();
    return true;
  }, sid);
  if (!ok) throw new Error(`标签不在场：${sid}`);
  await page.waitForTimeout(600);
};
const openMenu = async (page) => {
  await page.evaluate(() => {
    if (!document.querySelector('[data-testid="tmux-quick-menu"]')) document.querySelector('[data-testid="tmux-quick"] button')?.click();
  });
  return poll(page, () => !!document.querySelector('[data-testid="tmux-quick-menu"]'), null, 3000);
};
/** 关菜单用同一个钮（不往终端敲 Esc——按键会送到远端）。 */
const closeMenu = async (page) => {
  await page.evaluate(() => {
    if (document.querySelector('[data-testid="tmux-quick-menu"]')) document.querySelector('[data-testid="tmux-quick"] button')?.click();
  });
  await page.waitForTimeout(250);
};
/** 快接菜单里某个会话的行：文案 / 是否标了另一标签 /「＋面板」的禁用与原因。 */
const row = (page, name) => page.evaluate((n) => {
  const item = document.querySelector(`[data-testid="tmux-quick-item-${n}"]`);
  const add = document.querySelector(`[data-testid="tmux-pane-add-${n}"]`);
  return item ? {
    text: item.textContent ?? "", elsewhere: item.getAttribute("data-elsewhere") === "true",
    addDisabled: !!add?.disabled, addTitle: add?.getAttribute("title") ?? "",
  } : null;
}, name);
/** 作曲行建会话（target=main 接入主视图 / panel 开进面板）。 */
const createTmux = async (page, name, target = "main") => {
  if (!(await openMenu(page))) throw new Error("tmux 快接菜单没打开");
  await page.evaluate(() => document.querySelector('[data-testid="tmux-create-open"]')?.click());
  const focused = await poll(page, () => !!document.querySelector('[data-testid="tmux-create-row"]')
    && document.activeElement?.classList.contains("tmux-create-input") === true, null, 3000);
  if (!focused) throw new Error("作曲行没出现 / 输入框没聚焦");
  await page.fill('[data-testid="tmux-create-input"]', name);
  if (target === "panel") {
    await page.evaluate(() => document.querySelector('[data-testid="tmux-create-target-panel"]')?.click());
    await page.waitForTimeout(150);
  }
  // 「创建」在 busy 期间是 disabled（上一轮提交的 invoke 落定才解除）
  const ready = await poll(page, () => {
    const b = document.querySelector('[data-testid="tmux-create-ok"]');
    return !!b && !b.disabled;
  }, null, 3000);
  if (!ready) throw new Error("「创建」按钮不可用");
  await page.evaluate(() => document.querySelector('[data-testid="tmux-create-ok"]')?.click());
};
const clock = (page) => page.evaluate(() => Date.now());
const toastsSince = (page, t0) => page.evaluate((t) =>
  (window.__t_toasts ?? []).filter((x) => x.at >= t).map((x) => ({ kind: x.kind, text: x.text })), t0);
const waitToastSince = (page, sub, t0, tmo = 8000) => poll(page, ({ s, t }) =>
  (window.__t_toasts ?? []).some((x) => x.at >= t && x.text.includes(s)), { s: sub, t: t0 }, tmo);
const waitState = (page, sid, st, tmo = 8000) => poll(page, ({ s, want }) =>
  window.__demoInvoke("list_sessions", {}).then((xs) => (xs ?? []).some((x) => x.id === s && x.state === want)),
{ s: sid, want: st }, tmo);
/** 立即断线（停自动重连）并等横幅出来。 */
const drop = async (page, sid) => {
  await page.evaluate((s) => window.__demoInvoke("stop_auto_reconnect", { sid: s }), sid);
  await waitState(page, sid, "Disconnected");
  await page.waitForTimeout(450);
};
const banner = (page) => page.evaluate(() => document.querySelector(".dead-banner")?.innerText ?? "");
const hasRestoreBtn = (page) => page.evaluate(() => !!document.querySelector('[data-testid="tmux-restore-btn"]'));

module.exports = {
  legacyTmux: true,
  title: "tmux 视图绑定：各归其位/自动恢复只认绑定/新建接入本标签/跨标签标注与拒绝不留痕/被拒仍欠现场/敲键接管/显式分离",
  async run({ page, ck }) {
    await page.waitForTimeout(1200);
    const A = "s-demo-0001";

    // ── A. 各归其位 ──
    await activate(page, A);
    const vA0 = await view(page, A);
    ck.check("起点：prod-1 已连接、没接 tmux、服务器上只有 work（2 窗口）",
      vA0?.state === "Connected" && vA0.attached === null && vA0.bound === null
        && JSON.stringify(vA0.names) === JSON.stringify(["work:2"]), JSON.stringify(vA0));
    let t0 = await clock(page);
    await openMenu(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-work"]')?.click());
    ck.check("A 接入 work：toast 已恢复现场（tmux work · 2 个窗口）",
      await waitToastSince(page, "已恢复现场（tmux work · 2 个窗口）", t0), JSON.stringify(await toastsSince(page, t0)));
    ck.check("A 的终端：近史 + 首次 attach 回显",
      await waitTerm(page, A, "tmux attach -t '=work'") && (await termText(page, A))?.includes("tail -f app.log"),
      (await termText(page, A))?.slice(-200) ?? "无缓冲");
    const vA = await view(page, A);
    ck.check("接入记录与绑定都落在 A 这条会话上（tmux_attached / tmux_bound = work）",
      vA?.attached === "work" && vA?.bound === "work", JSON.stringify(vA));
    const pA = await prefs(page);
    ck.check("前端不再按主机记「最后会话」（prefs 无 last）", !!pA && !("last" in pA), JSON.stringify(pA));

    // 复制标签页（同主机新会话）：B 与 A 同主机，看的是同一个 tmux 服务器
    const idx = await page.evaluate((s) => [...document.querySelectorAll(".tab")].findIndex((t) => t.dataset.sid === s), A);
    await page.evaluate((i) => document.querySelectorAll(".tab")[i]
      ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 380, clientY: 130 })), idx);
    await page.waitForTimeout(350);
    await page.evaluate(() => [...document.querySelectorAll(".ctx-menu [role=menuitem]")]
      .find((x) => x.textContent.includes("复制标签页（同主机新会话）"))?.click());
    await page.waitForTimeout(1300);
    const twins = ((await sessions(page)) ?? []).filter((s) => s.host_id === "h-prod1");
    const B = twins.find((s) => s.id !== A)?.id ?? null;
    ck.check("复制出同主机的第二张标签（B）", twins.length === 2 && !!B, JSON.stringify(twins.map((s) => s.id)));
    if (!B) return;
    const vB0 = await view(page, B);
    ck.check("B 是同主机的一条新连接：没接过 tmux（记录与绑定皆空）；清单与 A 是同一份服务器",
      vB0?.state === "Connected" && vB0.attached === null && vB0.bound === null
        && JSON.stringify(vB0.names) === JSON.stringify(["work:2"]), JSON.stringify(vB0));
    ck.check("复制后落在新的标签上", await page.evaluate((s) => document.querySelector(".tab-active")?.dataset.sid === s, B), "");

    // ── B. 自动恢复只认绑定：没接过 tmux 的标签，不会接走别人的会话 ──
    await page.evaluate((s) => window.__demoInvoke("demo_drop_session", { sid: s, recoverOnAttempt: 0 }), B);
    ck.check("B 三次自动重连耗尽后断开", await waitState(page, B, "Disconnected", 8000), JSON.stringify(await view(page, B)));
    await page.waitForTimeout(400);
    const bB = await banner(page);
    ck.check("没接过 tmux 的标签断线：是教学横幅（服务器上恰一个会话 work），不是它的现场",
      bB.includes("检测到远端有 tmux 会话在运行（work）") && !bB.includes("仍在运行") && await hasRestoreBtn(page)
        && await page.evaluate(() => !!document.querySelector('[data-testid="tmux-reconn-only-btn"]')
          && !!document.querySelector('[data-testid="tmux-auto-chk"]')), bB);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-auto-chk"]')?.click());
    await page.waitForTimeout(300);
    t0 = await clock(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-reconn-only-btn"]')?.click());
    ck.check("B 仅重连成功", await waitState(page, B, "Reconfirming", 6000), JSON.stringify(await view(page, B)));
    await page.waitForTimeout(4500); // 越过 1.2s 延迟的自动恢复窗口
    const vB1 = await view(page, B);
    const toastsB1 = await toastsSince(page, t0);
    ck.check("勾了「下次自动」也不会替它认领：没有「已恢复现场」toast",
      !toastsB1.some((x) => x.text.includes("已恢复现场")), JSON.stringify(toastsB1));
    ck.check("B 仍在 shell 里（记录与绑定皆空）", vB1?.attached === null && vB1?.bound === null, JSON.stringify(vB1));
    const textB1 = await termText(page, B);
    ck.check("B 的终端里没有补史、没有 attach 回显",
      !!textB1 && !textB1.includes("tail -f app.log") && !textB1.includes("tmux attach") && !textB1.includes("switch-client"),
      textB1?.slice(-200) ?? "无缓冲");

    // ── B2. 教学态点过「仅重连」：再断线回普通横幅 ──
    await drop(page, B);
    const bB2 = await banner(page);
    ck.check("再断线：教学不再出现，横幅是普通重连形态",
      bB2.includes("画面是断开前的最后状态") && !bB2.includes("tmux") && !(await hasRestoreBtn(page)), bB2);
    await page.evaluate(() => [...document.querySelectorAll(".dead-banner button")]
      .find((b) => b.textContent?.includes("重连恢复"))?.click());
    ck.check("B 原样重连成功", await waitState(page, B, "Reconfirming", 6000), JSON.stringify(await view(page, B)));
    await page.waitForTimeout(2500);
    ck.check("原样重连后 B 仍在 shell 里", (await view(page, B))?.attached === null, JSON.stringify(await view(page, B)));

    // ── C. 新建会话接入的是发起的那个标签 ──
    t0 = await clock(page);
    await createTmux(page, "deploy");
    ck.check("B 新建 deploy：toast 已创建并接入 tmux 会话「deploy」",
      await waitToastSince(page, "已创建并接入 tmux 会话「deploy」", t0), JSON.stringify(await toastsSince(page, t0)));
    const textB2 = await termText(page, B);
    ck.check("B 的终端：new-session 回显 + 首次 attach deploy（不是 switch-client）",
      await waitTerm(page, B, "tmux attach -t '=deploy'") && !!textB2 && textB2.includes("tmux new-session -d -s 'deploy'")
        && !textB2.includes("switch-client"), textB2?.slice(-220) ?? "无缓冲");
    const vB2 = await view(page, B);
    ck.check("B 接着的是自己建的 deploy", vB2?.attached === "deploy" && vB2?.bound === "deploy", JSON.stringify(vB2));
    const vA1 = await view(page, A);
    const textA1 = await termText(page, A);
    ck.check("A 一动不动：仍接着 work，终端里没有 deploy、没有 switch-client",
      vA1?.attached === "work" && vA1?.bound === "work" && !textA1.includes("deploy") && !textA1.includes("switch-client"),
      `${JSON.stringify(vA1)} · ${textA1?.slice(-160)}`);
    ck.check("deploy 进的是服务器：A 的清单里也有了",
      await poll(page, async ({ s, n }) => {
        const x = ((await window.__demoInvoke("list_sessions", {})) ?? []).find((y) => y.id === s);
        return !!x?.tmux?.sessions?.some((y) => y.name === n);
      }, { s: A, n: "deploy" }, 6000), JSON.stringify(await view(page, A)));

    // ── D. 跨标签标注与拒绝不留痕 ──
    ck.check("B 的快接菜单打开", await openMenu(page), "");
    ck.check("B 菜单：work 标「另一标签」，「＋面板」禁用并写明原因", await poll(page, () => {
      const item = document.querySelector('[data-testid="tmux-quick-item-work"]');
      const add = document.querySelector('[data-testid="tmux-pane-add-work"]');
      return !!item && item.getAttribute("data-elsewhere") === "true" && (item.textContent ?? "").includes("另一标签")
        && !!add && add.disabled && (add.getAttribute("title") ?? "").includes("另一个标签");
    }, null, 6000), JSON.stringify(await row(page, "work")));
    ck.check("B 菜单：deploy 标「当前」", ((await row(page, "deploy"))?.text ?? "").includes("当前"), JSON.stringify(await row(page, "deploy")));
    const histB0 = count(await termText(page, B), "tail -f app.log");
    t0 = await clock(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-work"]')?.click());
    ck.check("B 点 A 正在看的 work：按错误提示拒绝", await waitToastSince(page, "另一个标签", t0), JSON.stringify(await toastsSince(page, t0)));
    const refuseB = await toastsSince(page, t0);
    ck.check("拒绝文案说得出哪个会话、是规则拒绝；toast 类型 err",
      refuseB.some((x) => x.kind === "err" && x.text.includes("work") && x.text.includes("同一会话不做两路视图")), JSON.stringify(refuseB));
    const vB3 = await view(page, B);
    const textB3 = await termText(page, B);
    ck.check("拒绝不留痕：B 仍在 deploy，终端里没有 work 的近史、没有 switch-client",
      vB3?.attached === "deploy" && !textB3.includes("tmux switch-client -t '=work'")
        && count(textB3, "tail -f app.log") === histB0,
      `${JSON.stringify(vB3)} · 近史 ${histB0}→${count(textB3, "tail -f app.log")}`);
    await closeMenu(page);

    t0 = await clock(page);
    await createTmux(page, "logs");
    ck.check("B 再新建 logs 并接入", await waitToastSince(page, "已创建并接入 tmux 会话「logs」", t0), JSON.stringify(await toastsSince(page, t0)));

    // 换到 A：B 正在看的标出来；点选照样下发，由核心规则拒绝
    await activate(page, A);
    ck.check("A 的快接菜单打开", await openMenu(page), "");
    ck.check("A 菜单：work 当前；logs 标「另一标签」且「＋面板」禁用；deploy 没人看——可点可加", await poll(page, () => {
      const g = (n) => document.querySelector(`[data-testid="tmux-quick-item-${n}"]`);
      const a = (n) => document.querySelector(`[data-testid="tmux-pane-add-${n}"]`);
      return (g("work")?.textContent ?? "").includes("当前") && (g("logs")?.textContent ?? "").includes("另一标签")
        && a("logs")?.disabled === true && a("deploy")?.disabled === false
        && !(g("deploy")?.textContent ?? "").includes("另一标签");
    }, null, 6000), JSON.stringify({ work: await row(page, "work"), logs: await row(page, "logs"), deploy: await row(page, "deploy") }));
    const histA0 = count(await termText(page, A), "tail -f app.log");
    t0 = await clock(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-logs"]')?.click());
    ck.check("A 点 B 正在看的 logs：同样被拒", await waitToastSince(page, "另一个标签", t0), JSON.stringify(await toastsSince(page, t0)));
    const vA2 = await view(page, A);
    const textA2 = await termText(page, A);
    ck.check("A 仍在 work；终端里没有 logs 的近史、没有 switch-client",
      vA2?.attached === "work" && count(textA2, "tail -f app.log") === histA0 && !textA2.includes("switch-client"),
      `${JSON.stringify(vA2)} · 近史 ${histA0}→${count(textA2, "tail -f app.log")}`);

    // ⌘K：另一标签正在看的会话照常列出并标注；点选由核心规则拒绝
    await page.click('[data-testid="palette-open"]');
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="palette-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, "tmux");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.waitForTimeout(300);
    const titles = await page.evaluate(() => [...document.querySelectorAll(".palette-item .palette-title")].map((x) => x.textContent ?? ""));
    ck.check("⌘K：logs 条目标「另一标签正在查看」，work 不标",
      titles.some((x) => x.includes("切换到 tmux 会话：logs") && x.includes("另一标签正在查看"))
        && titles.some((x) => x.includes("切换到 tmux 会话：work") && !x.includes("另一标签")), titles.join(" | "));
    t0 = await clock(page);
    await page.evaluate(() => [...document.querySelectorAll(".palette-item")]
      .find((x) => x.textContent?.includes("切换到 tmux 会话：logs"))?.click());
    ck.check("⌘K 点选同样被拒（错误提示）", await waitToastSince(page, "另一个标签", t0), JSON.stringify(await toastsSince(page, t0)));
    ck.check("⌘K 点选后命令面板收起", await poll(page, () => !document.querySelector('[data-testid="palette-input"]'), null, 3000), "");
    ck.check("A 仍在 work", (await view(page, A))?.attached === "work", JSON.stringify(await view(page, A)));

    // ── D2. 面板分支：B 把新会话开进面板格；A 这边同样标注、同样拒绝 ──
    await activate(page, B);
    t0 = await clock(page);
    await createTmux(page, "db", "panel");
    ck.check("B 把新会话 db 开进面板：toast 已并入面板：db",
      await waitToastSince(page, "已并入面板：db", t0), JSON.stringify(await toastsSince(page, t0)));
    const vB4 = await view(page, B);
    ck.check("B：主视图仍是 logs，面板格里是 db", vB4?.attached === "logs" && JSON.stringify(vB4?.panes) === JSON.stringify(["db"]), JSON.stringify(vB4));
    ck.check("B 的快接菜单打开", await openMenu(page), "");
    ck.check("B 菜单：db 标「面板中」；本标签的两路视图防呆照旧（主视图的 / 已在面板的不能「＋面板」）", await poll(page, () => {
      const g = (n) => document.querySelector(`[data-testid="tmux-quick-item-${n}"]`);
      const a = (n) => document.querySelector(`[data-testid="tmux-pane-add-${n}"]`);
      return (g("db")?.textContent ?? "").includes("面板中") && a("logs")?.disabled === true
        && (a("logs")?.getAttribute("title") ?? "").includes("主视图")
        && a("db")?.disabled === true && (a("db")?.getAttribute("title") ?? "").includes("已在面板");
    }, null, 6000), JSON.stringify({ logs: await row(page, "logs"), db: await row(page, "db") }));
    await closeMenu(page);
    await activate(page, A);
    ck.check("A 的快接菜单打开", await openMenu(page), "");
    ck.check("A 菜单：db 标「另一标签」且「＋面板」禁用", await poll(page, () => {
      const g = document.querySelector('[data-testid="tmux-quick-item-db"]');
      const a = document.querySelector('[data-testid="tmux-pane-add-db"]');
      return g?.getAttribute("data-elsewhere") === "true" && a?.disabled === true;
    }, null, 6000), JSON.stringify(await row(page, "db")));
    t0 = await clock(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-db"]')?.click());
    ck.check("A 点 B 面板里的 db：被拒，说得出在面板窗格中", await waitToastSince(page, "面板窗格中", t0), JSON.stringify(await toastsSince(page, t0)));
    ck.check("A 仍在 work", (await view(page, A))?.attached === "work", JSON.stringify(await view(page, A)));

    // ── G. 自动恢复被规则拒绝：如实说一句、不留痕、现场仍欠着 ──
    await activate(page, A);
    await drop(page, A);
    const bG = await banner(page);
    ck.check("A 断线：有现场的横幅（远端会话 work 仍在运行），「下次自动」仍勾着",
      bG.includes("远端会话 work 仍在运行")
        && await page.evaluate(() => document.querySelector('[data-testid="tmux-auto-chk"]')?.checked === true), bG);
    // A 断开期间 B 接管 work（A 的连接已不在，不算两路视图）；B 自己的客户端从 logs 切过去
    await activate(page, B);
    t0 = await clock(page);
    await openMenu(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-work"]')?.click());
    ck.check("A 断开期间 B 接入 work：toast 已恢复现场",
      await waitToastSince(page, "已恢复现场（tmux work · 2 个窗口）", t0), JSON.stringify(await toastsSince(page, t0)));
    ck.check("B 的终端：switch-client（本视图自己的客户端从 logs 切到 work）",
      await waitTerm(page, B, "tmux switch-client -t '=work'"), (await termText(page, B))?.slice(-200));
    ck.check("B 现在接着 work", (await view(page, B))?.attached === "work", JSON.stringify(await view(page, B)));
    // A 重连：自动恢复认的是 A 自己的绑定（work），但 work 此刻由 B 的主视图看着 → 规则拒绝
    await activate(page, A);
    const histA1 = count(await termText(page, A), "tail -f app.log");
    const attachA1 = count(await termText(page, A), "tmux attach -t '=work'");
    t0 = await clock(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-reconn-only-btn"]')?.click());
    ck.check("A 仅重连成功", await waitState(page, A, "Reconfirming", 6000), JSON.stringify(await view(page, A)));
    ck.check("A 的自动恢复被规则拒绝：如实说一句", await waitToastSince(page, "另一个标签", t0, 9000), JSON.stringify(await toastsSince(page, t0)));
    await page.waitForTimeout(1500); // 第二条触发路径（重连事件钩子）也走完
    const toastsG = await toastsSince(page, t0);
    ck.check("是 info 不是 err，也没有谎报「已恢复现场」",
      toastsG.some((x) => x.kind === "info" && x.text.includes("另一个标签") && x.text.includes("work"))
        && !toastsG.some((x) => x.kind === "err" || x.text.includes("已恢复现场")), JSON.stringify(toastsG));
    const vG = await view(page, A);
    const textG = await termText(page, A);
    ck.check("拒绝不留痕：A 的终端没有多出 work 的近史、没有 attach 回显",
      count(textG, "tail -f app.log") === histA1 && count(textG, "tmux attach -t '=work'") === attachA1,
      `近史 ${histA1}→${count(textG, "tail -f app.log")} · attach ${attachA1}→${count(textG, "tmux attach -t '=work'")}`);
    ck.check("A 在 shell 里，现场仍欠着（绑定保留）", vG?.attached === null && vG?.bound === "work", JSON.stringify(vG));
    // B 放手（切回 logs）→ A 再断线重连，自动恢复照常接回
    await activate(page, B);
    t0 = await clock(page);
    await openMenu(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-logs"]')?.click());
    ck.check("B 切回 logs", await waitToastSince(page, "已恢复现场（tmux logs · 1 个窗口）", t0)
      && (await view(page, B))?.attached === "logs", JSON.stringify(await toastsSince(page, t0)));
    await activate(page, A);
    await drop(page, A);
    ck.check("A 再断线：横幅仍是现场（绑定没丢）", (await banner(page)).includes("远端会话 work 仍在运行"), await banner(page));
    t0 = await clock(page);
    await page.evaluate(() => document.querySelector('[data-testid="tmux-reconn-only-btn"]')?.click());
    ck.check("对方放手后，A 的自动恢复照常接回 work",
      await waitToastSince(page, "已恢复现场（tmux work · 2 个窗口）", t0, 9000), JSON.stringify(await toastsSince(page, t0)));
    ck.check("A 重新接着 work（记录与绑定）", await poll(page, async (s) => {
      const x = ((await window.__demoInvoke("list_sessions", {})) ?? []).find((y) => y.id === s);
      return x?.tmux_attached === "work" && x?.tmux_bound === "work";
    }, A, 6000), JSON.stringify(await view(page, A)));

    // ── E. 重连后用户敲键即接管：这一轮连接不恢复，绑定作废 ──
    await drop(page, A);
    ck.check("A 断线：现场横幅", (await banner(page)).includes("远端会话 work 仍在运行"), await banner(page));
    await page.evaluate(() => {
      const c = document.querySelector('[data-testid="tmux-auto-chk"]');
      if (c?.checked) c.click();
    });
    await page.waitForTimeout(300);
    ck.check("「下次自动」已取消勾选（这一段验的是不等自动恢复的路径）",
      await page.evaluate(() => document.querySelector('[data-testid="tmux-auto-chk"]')?.checked === false), "");
    await page.evaluate(() => document.querySelector('[data-testid="tmux-reconn-only-btn"]')?.click());
    ck.check("A 仅重连成功", await waitState(page, A, "Reconfirming", 6000), JSON.stringify(await view(page, A)));
    await page.waitForTimeout(2500);
    const vE0 = await view(page, A);
    ck.check("不等自动恢复：A 在 shell 里，现场还欠着（绑定 work）", vE0?.attached === null && vE0?.bound === "work", JSON.stringify(vE0));
    await page.evaluate((s) => window.__demoInvoke("send_keys", { sid: s, keys: "x" }), A);
    await page.waitForTimeout(400);
    const vE1 = await view(page, A);
    ck.check("用户敲键 = 这一轮连接不恢复：绑定作废", vE1?.attached === null && vE1?.bound === null, JSON.stringify(vE1));
    // 横幅读的是前端手里那份会话快照（tmux_bound 随 3s 一拍的 list_sessions 下发）：
    // 等一拍让「绑定已作废」传到前端再断线（断线后的 ≤3s 内横幅可能还按旧快照认现场，
    // 自动恢复走的是核心里的绑定，不受这份快照影响）
    await page.waitForTimeout(3400);
    await drop(page, A);
    const bE = await banner(page);
    ck.check("再断线：横幅不再是现场", !bE.includes("仍在运行") && !(await hasRestoreBtn(page)), bE);

    // ── F. 显式分离清绑定：重连后不再把已经关掉的视图接回来 ──
    // 主视图的 × 只在该标签有面板格、且主视图挂着 tmux 时显示；每个标签的终端各带一枚
    //（不活动的藏在 DOM 里），选择器要落到 B 自己那个终端上
    await activate(page, B);
    const detachBtn = '.term-session[data-sid="' + B + '"] [data-testid="main-detach"]';
    ck.check("B 的主视图标题栏露出分离钮（接着 logs）", await page.evaluate((sel) => {
      const b = document.querySelector(sel);
      return !!b && getComputedStyle(b).display !== "none";
    }, detachBtn), "");
    t0 = await clock(page);
    await page.evaluate((sel) => document.querySelector(sel)?.click(), detachBtn);
    ck.check("点 × 分离：toast 已从 tmux 分离：logs", await waitToastSince(page, "已从 tmux 分离：logs", t0), JSON.stringify(await toastsSince(page, t0)));
    const vF = await view(page, B);
    ck.check("B 回到 shell：记录与绑定都清了", vF?.attached === null && vF?.bound === null, JSON.stringify(vF));
    await drop(page, B);
    const bF = await banner(page);
    ck.check("显式分离过的视图，断线后不再是现场", !bF.includes("仍在运行") && !(await hasRestoreBtn(page)), bF);
  },
};
