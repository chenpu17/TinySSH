// 61 tmux 联动（恢复现场轮）：产品承诺「远端现场，断线也丢不了」——
// 断线横幅三态（多会话挑选 / 单键恢复 / 30 天压制后原样重连）、恢复=重连+补史+
// attach 一次点击（近史写进本地 scrollback、attach 回显可见）、「下次自动」记忆与
// 静默自动恢复（重连成功事件驱动，核心侧 2s 敲键守卫不在此验）、⌘K 按需切换条目、
// 主机表单「连接后执行的命令」落库与建连回显。
// 「这个视图上次接着哪个 tmux 会话」属于**视图**（核心下发的 SessionInfo.tmux_attached /
// tmux_bound），前端不再按主机另记一条「最后会话」；重连之后是新 shell，再挂是首次
// attach 而不是 switch-client。同主机多标签各归其位见 spec 114。
// demo 镜像：staging-1 预置 Disconnected+双会话、prod-1 带 tmux fixture、
// __demoInvoke 直达 demo_drop_session / stop_auto_reconnect 制造断线。

const bufText = (page, sid) =>
  page.evaluate((s) => {
    const t = window.__t_terms && window.__t_terms.get(s);
    if (!t) return null;
    const b = t.buffer.active;
    const out = [];
    for (let i = Math.max(0, b.length - 400); i < b.length; i++) {
      out.push(b.getLine(i) ? b.getLine(i).translateToString(true) : "");
    }
    return out.join("\n");
  }, sid);

const activateTab = async (page, label) => {
  const ok = await page.evaluate((t) => {
    const tab = [...document.querySelectorAll(".tab")].find((x) => x.textContent?.includes(t));
    if (!tab) return false;
    tab.click();
    return true;
  }, label);
  if (!ok) throw new Error(`标签不在场：${label}`);
  await page.waitForTimeout(700);
};

/** 一条会话的 tmux 视图事实（核心随 list_sessions 下发）：此刻接着的 / 绑定过的。 */
const tmuxView = (page, sid) => page.evaluate(async (s) => {
  const x = ((await window.__demoInvoke("list_sessions", {})) ?? []).find((y) => y.id === s);
  return x ? { attached: x.tmux_attached, bound: x.tmux_bound } : null;
}, sid);

/** 轮询等 toast 文案（坑 55：不 用 waitForFunction，evaluate 内轮询） */
const waitToast = async (page, substr, timeout = 7000) =>
  page.evaluate(async ({ s, tmo }) => {
    const dl = Date.now() + tmo;
    while (Date.now() < dl) {
      const els = [...document.querySelectorAll(".toast")];
      if (els.some((e) => (e.textContent ?? "").includes(s))) return true;
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }, { s: substr, tmo: timeout });

module.exports = {
  title: "tmux 恢复现场：横幅三态/一键恢复/绑定属于视图/自动记忆/30 天压制/⌘K 切换/启动命令",
  async run({ page, ck }) {
    await page.waitForTimeout(1200);

    // ── A. 断线横幅·多会话挑选（staging-1 预置 Disconnected + work/logs）──
    await activateTab(page, "staging-1");
    ck.check("横幅教学文案：检测到远端 tmux 会话（work、logs）",
      (await page.evaluate(() => document.querySelector(".dead-banner")?.textContent ?? "")).includes("检测到远端有 tmux 会话在运行（work、logs）"),
      await page.evaluate(() => document.querySelector(".dead-banner")?.innerText ?? "无横幅"));
    ck.check("多会话内联挑选：work/logs 两按钮 + 仅重连",
      await page.evaluate(() => !!document.querySelector('[data-testid="tmux-pick-work"]')
        && !!document.querySelector('[data-testid="tmux-pick-logs"]')
        && !!document.querySelector('[data-testid="tmux-reconn-only-btn"]')), "");

    // ── B. 挑选 work 恢复现场：重连 + 补史 + attach 一次点击 ──
    await page.click('[data-testid="tmux-pick-work"]');
    ck.check("恢复现场 toast（tmux work · 2 个窗口）",
      await waitToast(page, "已恢复现场（tmux work · 2 个窗口）"), "");
    await page.waitForTimeout(400);
    const bufA = await bufText(page, "s-demo-0002");
    ck.check("近史已写入本地 scrollback（capture-pane 补史）",
      !!bufA && bufA.includes("capture-pane 近史"), bufA?.slice(-200) ?? "无缓冲");
    ck.check("attach 回显进终端（tmux attach -t '=work'）",
      !!bufA && bufA.includes("tmux attach -t '=work'"), "");
    ck.check("断线横幅已随重连消失",
      await page.evaluate(() => !document.querySelector(".dead-overlay")), "");
    // 「上次接入」属于视图：核心下发的记录与绑定落在 staging-1 这条会话上；前端
    // 不再按主机另记一条（同主机的多个标签共用一条，正是串标签的源头，见 spec 114）
    const prefsA = await page.evaluate(() => JSON.parse(localStorage.getItem("tmux.v1.prefs") ?? "{}"));
    ck.check("前端不再按主机记「最后会话」（prefs 无 last）",
      !!prefsA && !("last" in prefsA), JSON.stringify(prefsA));
    const viewA = await tmuxView(page, "s-demo-0002");
    ck.check("接入记录与视图绑定都在 staging-1 上（tmux_attached / tmux_bound = work）",
      viewA?.attached === "work" && viewA?.bound === "work", JSON.stringify(viewA));

    // ── C. prod-1 断线 → 单键恢复（teach 文案 + 单会话直进）→ 勾「下次自动」──
    await page.evaluate(() => window.__demoInvoke?.("demo_drop_session", { sid: "s-demo-0001", recoverOnAttempt: 0 }));
    // 5 次 attempt × 700ms → Disconnected（R04 起演示链由 3 次加长到 5 次）：
    // 轮询会话状态，不拿固定 sleep 赌重连节奏
    const drained = await page.evaluate(async () => {
      const dl = Date.now() + 9000;
      while (Date.now() < dl) {
        const s = ((await window.__demoInvoke("list_sessions", {})) ?? []).find((x) => x.id === "s-demo-0001");
        if (s?.state === "Disconnected") return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return false;
    });
    ck.check("5 次自动重连耗尽后落 Disconnected", drained, "9s 内未耗尽");
    await activateTab(page, "prod-1");
    ck.check("单会话教学横幅：检测到 tmux（work）+ 恢复现场主键",
      (await page.evaluate(() => document.querySelector(".dead-banner")?.textContent ?? "")).includes("检测到远端有 tmux 会话在运行（work）")
        && await page.evaluate(() => !!document.querySelector('[data-testid="tmux-restore-btn"]')),
      await page.evaluate(() => document.querySelector(".dead-banner")?.innerText ?? "无横幅"));
    await page.click('[data-testid="tmux-auto-chk"]');
    await page.waitForTimeout(300);
    const prefsB = await page.evaluate(() => JSON.parse(localStorage.getItem("tmux.v1.prefs") ?? "{}"));
    ck.check("「下次自动」已记忆：prefs.auto 含 h-prod1",
      Array.isArray(prefsB?.auto) && prefsB.auto.includes("h-prod1"), JSON.stringify(prefsB));
    await page.click('[data-testid="tmux-restore-btn"]');
    ck.check("prod-1 恢复现场 toast", await waitToast(page, "已恢复现场（tmux work"), "");

    // ── D. 自动恢复：再断线 → 仅重连 → 重连成功事件驱动静默恢复（新 shell 里是首次 attach）──
    await page.evaluate(() => window.__demoInvoke?.("stop_auto_reconnect", { sid: "s-demo-0001" }));
    await page.waitForTimeout(600);
    await activateTab(page, "prod-1");
    ck.check("有记忆后横幅不再教学（远端会话 work 仍在运行）",
      (await page.evaluate(() => document.querySelector(".dead-banner")?.textContent ?? "")).includes("远端会话 work 仍在运行"),
      await page.evaluate(() => document.querySelector(".dead-banner")?.innerText ?? "无横幅"));
    await page.click('[data-testid="tmux-reconn-only-btn"]');
    ck.check("自动恢复 toast（1.2s 延迟事件驱动）", await waitToast(page, "已恢复现场（tmux work"), 9000);
    // 自动恢复链路：补史 + attach 回显。重连之后是一个**新 shell**（旧连接上的 tmux
    // 客户端随连接一起没了），所以是首次 attach——旧实现「此刻接着什么」的记录跨重连
    // 不清，重连后照样下发 switch-client，对着没有客户端的 shell 切（feed 合帧有百 ms
    // 级延迟，轮询等）
    const swOk = await page.evaluate(async () => {
      const dl = Date.now() + 4000;
      const read = () => {
        const t = window.__t_terms && window.__t_terms.get("s-demo-0001");
        if (!t) return "";
        const b = t.buffer.active;
        const out = [];
        for (let i = Math.max(0, b.length - 400); i < b.length; i++) {
          out.push(b.getLine(i) ? b.getLine(i).translateToString(true) : "");
        }
        return out.join("\n");
      };
      while (Date.now() < dl) {
        if (read().includes("tmux attach -t '=work'")) return true;
        await new Promise((r) => setTimeout(r, 150));
      }
      return read().includes("tmux attach -t '=work'");
    });
    const bufB = await bufText(page, "s-demo-0001");
    ck.check("重连后的自动恢复是首次 attach（tmux attach -t '=work'），没有 switch-client",
      swOk && !bufB.includes("switch-client"), bufB?.slice(-160) ?? "无缓冲");
    const viewB = await tmuxView(page, "s-demo-0001");
    ck.check("恢复后记录与绑定回到 work（tmux_attached / tmux_bound）",
      viewB?.attached === "work" && viewB?.bound === "work", JSON.stringify(viewB));

    // ── E. ⌘K 按需切换条目（当前主机有 tmux 时才出现）──
    await page.click('[data-testid="palette-open"]');
    await page.waitForTimeout(400);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="palette-input"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, "tmux");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await page.waitForTimeout(300);
    const titles = await page.evaluate(() => [...document.querySelectorAll(".palette-item .palette-title")].map((x) => x.textContent));
    ck.check("⌘K 出现「切换到 tmux 会话：work（2 窗口）」",
      titles.some((x) => x?.includes("切换到 tmux 会话：work（2 窗口）")), titles.join(" | "));
    await page.evaluate(() => {
      const item = [...document.querySelectorAll(".palette-item")].find((x) => x.textContent?.includes("切换到 tmux 会话"));
      item?.click();
    });
    ck.check("⌘K 切换执行：toast 已恢复现场", await waitToast(page, "已恢复现场（tmux work"), "");
    // 点选即关面板（palette.tsx:53 先 onClose 再 run）。面板已关时再按 Escape 会落进
    // 终端（焦点已回到 xterm）——裸 ESC 被 demo 回显成一帧输出，xterm 解析器据此进
    // CSI_ENTRY，随后输出开头的「[」被当成 CSI 起始，紧跟的汉字触发 Parsing error。
    // 只在面板还开着时按（断言的是「能关」，不是「必须按」）。
    if (await page.evaluate(() => !!document.querySelector('[data-testid="palette-input"]'))) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
    }
    ck.check("⌘K 面板已关闭", await page.evaluate(() => !document.querySelector('[data-testid="palette-input"]')), "");

    // ── F.「仅重连」30 天压制：教学态点仅重连 → 再断线回普通重连横幅 ──
    // 教学态 = 这个视图没有现场（从没接过 tmux；压制只对没有现场的横幅生效，按
    // 主机记）。reload 后 demo 回到预置：staging-1 断开、没有绑定 → 教学横幅。
    //（此前 staging 的「最后会话」由前端按主机记，要手动清掉才回得了教学态）
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1400);
    await activateTab(page, "staging-1");
    ck.check("reload 后回到教学态（带 tmux 按钮）",
      await page.evaluate(() => !!document.querySelector('[data-testid="tmux-pick-work"]')), "");
    await page.click('[data-testid="tmux-reconn-only-btn"]');
    await page.waitForTimeout(2200);
    ck.check("仅重连后 staging 已重连（横幅消失）",
      await page.evaluate(() => !document.querySelector(".dead-overlay")), "");
    await page.evaluate(() => window.__demoInvoke?.("stop_auto_reconnect", { sid: "s-demo-0002" }));
    await page.waitForTimeout(600);
    ck.check("「仅重连」30 天压制：横幅回普通重连形态（无 tmux 按钮）",
      (await page.evaluate(() => document.querySelector(".dead-banner")?.textContent ?? "")).includes("画面是断开前的最后状态")
        && await page.evaluate(() => !document.querySelector('[data-testid="tmux-pick-work"]')),
      await page.evaluate(() => document.querySelector(".dead-banner")?.innerText ?? "无横幅"));

    // ── G. 主机表单「连接后执行的命令」：落库回读 + 建连回显 ──
    await page.click('.hostbar button[title="添加主机"]');
    await page.waitForTimeout(500);
    const inputs = await page.$$(".add-host-dlg input");
    // 0=名称 1=地址 2=端口 3=用户名 4=密码 …（启动命令在跳板 select 之后、标签之前）
    await inputs[0].fill("tmux-host");
    await inputs[1].fill("tmux.demo");
    await inputs[2].fill("22");
    await inputs[3].fill("ops");
    await inputs[4].fill("pw");
    await page.fill('[data-testid="startup-cmd-input"]', "tmux new -A -s work");
    await page.evaluate(() => [...document.querySelectorAll(".add-host-dlg button")].find((b) => b.textContent.trim() === "仅保存").click());
    await page.waitForTimeout(900);
    const card = await page.$('.host-card:has(.host-name:text-is("tmux-host"))');
    ck.check("新主机落库（tmux-host 在列表）", !!card, "");
    await card.hover();
    await page.waitForTimeout(300);
    await (await card.$('button[title^="连接"]')).click();
    // 首连必过 TOFU 指纹门（demo 只有 prod-1 预置信任）
    await page.waitForTimeout(1300);
    await page.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((y) => y.textContent.trim() === "信任并连接");
      if (b) b.click();
    });
    await page.waitForTimeout(1800);
    const sids = await page.evaluate(() => {
      const out = [];
      window.__t_terms && window.__t_terms.forEach((_, k) => out.push(k));
      return out;
    });
    const newSid = sids[sids.length - 1];
    const bufC = await bufText(page, newSid);
    ck.check("建连回显：启动命令于提示符处执行（[演示] tmux new -A -s work）",
      !!bufC && bufC.includes("[演示] tmux new -A -s work"), bufC?.slice(-160) ?? "无缓冲");
    // 编辑回读：表单预填启动命令（demo upsert 持久化）——走查 P1 后入口在右键菜单
    const card2 = await page.$('.host-card:has(.host-name:text-is("tmux-host"))');
    await card2.hover();
    await page.waitForTimeout(250);
    await page.evaluate(() => {
      const card = [...document.querySelectorAll(".host-card")]
        .find((c) => c.querySelector(".host-name")?.textContent.trim() === "tmux-host");
      card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 90, clientY: 320 }));
    });
    await page.waitForSelector(".ctx-menu", { timeout: 3000 });
    await page.evaluate(() => {
      [...document.querySelectorAll(".ctx-menu [role=menuitem]")].find((x) => x.textContent.includes("编辑主机")).click();
    });
    await page.waitForTimeout(500);
    ck.check("编辑表单回读启动命令",
      (await page.evaluate(() => document.querySelector('[data-testid="startup-cmd-input"]')?.value)) === "tmux new -A -s work",
      await page.evaluate(() => document.querySelector('[data-testid="startup-cmd-input"]')?.value));
    await page.evaluate(() => [...document.querySelectorAll(".add-host-dlg button")].find((b) => b.textContent.trim() === "保存修改").click());
    await page.waitForTimeout(600);

    // ── G. 工具栏 tmux 快接钮（常驻主动入口）：ssh+探测到 tmux 才渲染；点开重探
    // 清单、点选即恢复现场；attach 后钮面显示 tmux:work、菜单标「当前」；Esc 可关──
    await activateTab(page, "tmux-host");
    ck.check("工具栏出现 tmux 快接钮（未 attach 态，label=tmux）",
      await page.evaluate(() => !!document.querySelector('[data-testid="tmux-quick"]')
        && (document.querySelector('[data-testid="tmux-quick"] button')?.textContent ?? "").includes("tmux")
        && !(document.querySelector('[data-testid="tmux-quick"] button')?.textContent ?? "").includes("tmux:")), "");
    await page.click('[data-testid="tmux-quick"] button');
    await page.waitForTimeout(500);
    ck.check("快接菜单列出 work（点开重探清单）",
      await page.evaluate(() => !!document.querySelector('[data-testid="tmux-quick-item-work"]')), "");
    await page.click('[data-testid="tmux-quick-item-work"]');
    ck.check("快接项点击=恢复现场（toast）", await waitToast(page, "已恢复现场（tmux work"), "");
    // tmux_attached 随会话清单轮询下发（3s 一拍）——evaluate 内轮询等钮面换装（坑 55）
    const labelOk = await page.evaluate(async () => {
      const dl = Date.now() + 6000;
      while (Date.now() < dl) {
        if ((document.querySelector('[data-testid="tmux-quick"] button')?.textContent ?? "").includes("tmux:work")) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return (document.querySelector('[data-testid="tmux-quick"] button')?.textContent ?? "").includes("tmux:work");
    });
    ck.check("attach 后钮面显示 tmux:work", labelOk, "");
    await page.click('[data-testid="tmux-quick"] button');
    await page.waitForTimeout(500);
    ck.check("菜单里 work 标「当前」",
      (await page.evaluate(() => document.querySelector('[data-testid="tmux-quick-item-work"]')?.textContent ?? "")).includes("当前"), "");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(400);
    ck.check("Esc 关快接菜单", await page.evaluate(() => !document.querySelector('[data-testid="tmux-quick-menu"]')), "");
  },
};
