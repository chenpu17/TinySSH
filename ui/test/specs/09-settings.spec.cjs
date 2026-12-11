// 09 设置：外观 / 终端 / 凭据 / Agent 接入 / 记录审计 / 关于 分区（§6.7 / §10.1）。

const openSettings = async (page) => {
  await page.click(".hb-settings");
  await page.waitForTimeout(700);
};

const paneIds = (page) => page.evaluate(() => [...document.querySelectorAll("[data-testid]")].map((e) => e.getAttribute("data-testid")));
const bodyText = (page) => page.evaluate(() => document.querySelector(".settings-pane")?.innerText.replace(/\n+/g, " | ") ?? "");
/** 指定分区面板的可见文字（用于断言分区**内容**，而非「有字」）。 */
const paneTextOf = (page, testid) => page.evaluate((t) => {
  const e = document.querySelector(`[data-testid=${t}]`);
  return e ? e.innerText.replace(/\n+/g, " | ") : "";
}, testid);
const themeAttr = (page) => page.evaluate(() => document.documentElement.dataset.chrome || "");
const paletteAttr = (page) => page.evaluate(() => document.documentElement.dataset.theme || "");

module.exports = {
  title: "设置对话框与分区",
  async run({ page, ck, BASE }) {
    ck.check("主机栏底部有设置入口", await page.evaluate(() => !!document.querySelector(".hb-settings")));
    await page.waitForTimeout(400);
    // #27：默认 demo 域无新版本 → 标题栏不出现升级徽标（不造假提醒）
    ck.check("无新版本时标题栏无升级徽标",
      await page.evaluate(() => !document.querySelector("[data-testid=update-badge]")));
    await openSettings(page);

    const ids = await paneIds(page);
    for (const t of ["settings-close", "settings-cat-appearance", "settings-cat-terminal", "settings-cat-credentials", "settings-cat-agent", "settings-cat-records", "settings-cat-data", "settings-cat-about"]) {
      ck.check(`设置含 ${t}`, ids.includes(t));
    }
    ck.check("默认打开外观分区（settings-pane-appearance）", ids.includes("settings-pane-appearance"));
    // 移动端专属卡片（自动横屏 #45）桌面不渲染
    ck.check("桌面设置不含移动端自动横屏开关", !ids.includes("mobile-auto-rotate"));
    // 助力球桌面开关（手机远程桌面触控场景）在桌面外观分区、默认关
    const assistChk = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="desktop-assist-ball"]');
      return el ? el.checked : null;
    });
    ck.check("桌面设置含助力球开关且默认关", assistChk === false, JSON.stringify(assistChk));
    // 开关只在有活动会话时生效；设置页必须说明前提与位置，不把「开启后常显」
    // 误解成欢迎页/设置页立即出现。完整开启→连接→可见链路由桌面视觉探针验收。
    const assistHint = await page.locator('[data-testid="desktop-assist-ball-hint"]').innerText();
    ck.check("助力球开关明确说明进入本地终端或 SSH 后显示在终端右缘",
      assistHint.includes("进入本地终端或 SSH 会话") && assistHint.includes("终端右缘"), assistHint);

    const t0 = await bodyText(page);
    ck.check("外观分区有三档应用外观", t0.includes("跟随系统") && t0.includes("深色") && t0.includes("浅色"));
    // 二十二轮主题统一：独立「终端配色」清单退役（Solarized 等双轨项不再出现），
    // 主题=九族色板单一事实源，终端配色由色板×深浅派生
    ck.check("外观分区无独立终端配色清单（主题统一）", !t0.includes("Solarized") && t0.includes("主题"));

    // 切深色 → 切浅色：主题标记随之翻转
    const before = await themeAttr(page);
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === "深色");
      if (btns.length) btns[0].click();
    });
    await page.waitForTimeout(600);
    const dark = await themeAttr(page);
    ck.check("点「深色」后主题标记为 dark", dark === "dark", `${before} → ${dark}`);
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll("button")].filter((b) => b.textContent.trim() === "浅色");
      if (btns.length) btns[0].click();
    });
    await page.waitForTimeout(600);
    const light = await themeAttr(page);
    ck.check("点「浅色」后主题标记为 light", light === "light", `${dark} → ${light}`);

    // ── 主题⑥轮：墨水屏族（e-ink：纸墨身份面 + 专项铲阴影/过渡/动画）──
    ck.check("外观分区有「墨水屏」色板芯片",
      await page.evaluate(() => !!document.querySelector('[data-testid="chrome-palette-eink"]')));
    await page.evaluate(() => document.querySelector('[data-testid="chrome-palette-eink"]').click());
    await page.waitForTimeout(600);
    const einkTheme = await paletteAttr(page);
    ck.check("点「墨水屏」后 data-theme=eink", einkTheme === "eink", `${light} → ${einkTheme}`);
    // 专项块探针：裸 button 命中基础规则（自带 inset 阴影+0.12s 过渡），
    // eink 下被铲成 none/0s——基础主题下非 none 非零，断言不恒真
    const probe = await page.evaluate(() => {
      const b = document.createElement("button");
      document.body.appendChild(b);
      const shadow = getComputedStyle(b).boxShadow;
      const trans = getComputedStyle(b).transitionDuration;
      b.remove();
      return { shadow, trans };
    });
    ck.check("eink 专项：阴影铲平（裸按钮 box-shadow=none）", probe.shadow === "none", probe.shadow);
    ck.check("eink 专项：过渡归零（裸按钮 transition-duration=0s）", probe.trans === "0s", probe.trans);
    // 主题⑦轮：护眼族入口与即时切换（低蓝光苔纸，深/浅两面都由 data-chrome 驱动）
    ck.check("外观分区有「护眼」色板芯片",
      await page.evaluate(() => !!document.querySelector('[data-testid="chrome-palette-sage"]')));
    await page.evaluate(() => document.querySelector('[data-testid="chrome-palette-sage"]').click());
    await page.waitForTimeout(500);
    ck.check("点「护眼」后 data-theme=sage", (await paletteAttr(page)) === "sage", await paletteAttr(page));
    // 主题⑧轮：静林族入口与即时切换（长时 SSH 护眼，GitHub #73 设计规范）
    ck.check("外观分区有「静林」色板芯片",
      await page.evaluate(() => !!document.querySelector('[data-testid="chrome-palette-quiet-forest"]')));
    await page.evaluate(() => document.querySelector('[data-testid="chrome-palette-quiet-forest"]').click());
    await page.waitForTimeout(500);
    ck.check("点「静林」后 data-theme=quiet-forest",
      (await paletteAttr(page)) === "quiet-forest", await paletteAttr(page));
    // 还原默认色板（东京夜），不把 eink 泄给后续断言
    await page.evaluate(() => document.querySelector('[data-testid="chrome-palette-tokyo"]').click());
    await page.waitForTimeout(400);
    ck.check("还原：data-theme 回 tokyo", (await paletteAttr(page)) === "tokyo");

    // 字号
    ck.check("外观分区有字号控件", (await bodyText(page)).includes("字号"));

    // 切到终端分区（断言该分区的实际内容，不是「有字」这种近乎恒真的条件）
    await page.click("[data-testid=settings-cat-terminal]");
    await page.waitForTimeout(500);
    const termPane = await paneTextOf(page, "settings-pane-terminal");
    ck.check("终端分区显示其内容（多行粘贴保护）", termPane.includes("多行粘贴保护"), termPane.slice(0, 80));

    // ── 本地终端一等公民轮：本地 Shell 选择 ──
    const shellSel = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="local-shell-select"]');
      if (!el) return null;
      return {
        value: el.value,
        options: [...el.querySelectorAll("option")].map((o) => ({ v: o.value, t: o.textContent })),
      };
    });
    ck.check("本地 Shell 下拉在场且默认系统默认", !!shellSel && shellSel.value === "", JSON.stringify(shellSel));
    ck.check("本地 Shell 列出探测 fixture（5 族 + 系统默认）",
      !!shellSel && shellSel.options.length === 6 &&
      shellSel.options.some((o) => o.t === "Git Bash") && shellSel.options.some((o) => o.t.includes("cmd") && o.t.includes("无命令块")),
      JSON.stringify(shellSel && shellSel.options));
    // 保存回显：选 Git Bash → select 值切换（KV 写走 persistSetting 同路）
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="local-shell-select"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
      setter.call(el, "git-bash");
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(400);
    const shellSel2 = await page.evaluate(() => document.querySelector('[data-testid="local-shell-select"]')?.value);
    ck.check("本地 Shell 切换生效（git-bash）", shellSel2 === "git-bash", String(shellSel2));
    // 复位默认（不污染其他用例域；本 spec 域隔离无碍，habit 上收干净）
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="local-shell-select"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value").set;
      setter.call(el, "");
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(200);

    // 本地终端补充：启动自动打开开关（默认开；关闭写 KV）
    const autoLocal = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="auto-local-toggle"]');
      return el ? { checked: el.checked } : null;
    });
    ck.check("启动自动开本地终端开关在场且默认开", !!autoLocal && autoLocal.checked, JSON.stringify(autoLocal));
    await page.evaluate(() => document.querySelector('[data-testid="auto-local-toggle"]')?.click());
    await page.waitForTimeout(300);
    ck.check("关闭启动自动开本地终端写 KV",
      await page.evaluate(() => localStorage.getItem("ui.v2.terminal.auto_local") === "0"), "");
    // 复位默认（本 spec 域隔离，habit 上收干净）
    await page.evaluate(() => document.querySelector('[data-testid="auto-local-toggle"]')?.click());
    await page.waitForTimeout(200);

    // 切到凭据分区
    // R07：数据与备份——运行中一键备份（demo 域如实「不落盘」），恢复走 CLI
    await page.click("[data-testid=settings-cat-data]");
    await page.waitForTimeout(300);
    const dataIds = await paneIds(page);
    ck.check("数据分区含备份按钮与恢复命令", dataIds.includes("data-backup-run") && dataIds.includes("data-restore-cmd"));
    const restoreCmd = await paneTextOf(page, "data-restore-cmd");
    ck.check("恢复说明给出 CLI 命令", restoreCmd.includes("tinyssh vault restore"), restoreCmd);
    ck.check("未备份时如实显示「尚未备份」", (await paneTextOf(page, "data-backup-last")).includes("尚未备份"));
    await page.click("[data-testid=data-backup-run]");
    await page.waitForTimeout(500);
    const lastBackup = await paneTextOf(page, "data-backup-last");
    ck.check("演示域备份后如实回显不落盘路径", lastBackup.includes("演示模式不落盘"), lastBackup);
    await page.click("[data-testid=settings-cat-credentials]");
    await page.waitForTimeout(600);
    const credIds = await paneIds(page);
    ck.check("凭据分区有新建凭据入口（cred-new）", credIds.includes("cred-new"));
    ck.check("凭据分区有空态或列表（cred-empty / cred-uses）", credIds.includes("cred-empty") || credIds.includes("cred-uses"));
    // 私钥口令可见性开关（凭据表单与主机/快速连接同款）：默认隐藏，切换只改 type
    await page.click("[data-testid=cred-new]");
    await page.waitForTimeout(400);
    const credEye = await page.evaluate(() => {
      const i = document.querySelector('[data-testid="cred-new-pass"]');
      const b = document.querySelector('[data-testid="cred-new-form"] .secret-toggle');
      return { type: i?.type, pressed: b?.getAttribute("aria-pressed"), label: b?.getAttribute("aria-label"), hasTypeButton: b?.getAttribute("type") };
    });
    ck.check("凭据口令默认隐藏且开关为 type=button（不提交表单）",
      credEye.type === "password" && credEye.pressed === "false" && !!credEye.label && credEye.hasTypeButton === "button",
      JSON.stringify(credEye));
    await page.click('[data-testid="cred-new-form"] .secret-toggle');
    await page.waitForTimeout(150);
    ck.check("切换后凭据口令明文显示",
      await page.evaluate(() => document.querySelector('[data-testid="cred-new-pass"]')?.type === "text"), "");
    await page.click('[data-testid=cred-new]'); // 收起表单，不留下半成品
    await page.waitForTimeout(300);

    // 切到 Agent 接入分区
    await page.click("[data-testid=settings-cat-agent]");
    await page.waitForTimeout(600);
    const agentIds = await paneIds(page);
    ck.check("Agent 分区有协作状态区（collab-state）", agentIds.includes("collab-state"));
    ck.check("Agent 分区有状态行（collab-state-row）", agentIds.includes("collab-state-row"));

    // ── rev-r47：GUI 内 Token 生命周期（签发→仅展示一次→吊销二次确认）──
    if (agentIds.includes("agent-issue-form")) {
      ck.check("Agent 分区有接入文档链接（agent-doc-url）", agentIds.includes("agent-doc-url"));
      // 签发：填 id → 点签发 → token 弹层只此一次
      await page.evaluate(() => {
        const inp = document.querySelector('[data-testid=agent-issue-form] input[aria-label="Agent id"]');
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        setter.call(inp, "spec-agent");
        inp.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await page.click("[data-testid=agent-issue-btn]");
      await page.waitForTimeout(600);
      ck.check("签发后 token 仅展示一次弹层出现", await page.evaluate(() => !!document.querySelector("[data-testid=agent-token-once]")));
      const onceText = await paneTextOf(page, "agent-token-once");
      ck.check("token 弹层标注仅此一次并给全 token", onceText.includes("仅此一次展示"), onceText.slice(0, 60));
      await page.click("[data-testid=agent-token-close]");
      await page.waitForTimeout(400);
      const rowText = await page.evaluate(() => {
        const row = [...document.querySelectorAll("[data-testid=agent-row]")].find((r) => r.innerText.includes("spec-agent"));
        return row ? row.innerText.replace(/\n+/g, " ") : "";
      });
      ck.check("签发后列表出现新 Agent（含从未使用标注）", rowText.includes("spec-agent") && rowText.includes("从未使用"), rowText.slice(0, 80));
      // 吊销：二次确认才生效
      const revokeBtn = await page.evaluateHandle(() => {
        const row = [...document.querySelectorAll("[data-testid=agent-row]")].find((r) => r.innerText.includes("spec-agent"));
        return row.querySelector("[data-testid=agent-revoke]");
      });
      await revokeBtn.asElement().click();
      await page.waitForTimeout(300);
      ck.check("吊销首次点击只进入确认态", await page.evaluate(() => !!document.querySelector("[data-testid=agent-revoke-confirm]")));
      await page.click("[data-testid=agent-revoke-confirm]");
      await page.waitForTimeout(600);
      const still = await page.evaluate(() => [...document.querySelectorAll("[data-testid=agent-row]")].some((r) => r.innerText.includes("spec-agent")));
      ck.check("确认吊销后 Agent 从列表消失", !still);
    } else {
      ck.check("Agent 分区含接入引导（未启用态）", (await bodyText(page)).includes("接入"));
    }

    // 切到关于分区
    await page.click("[data-testid=settings-cat-about]");
    await page.waitForTimeout(500);
    const aboutPane = await paneTextOf(page, "settings-pane-about");
    ck.check("关于分区显示产品说明（TinySSH / 本地优先）", aboutPane.includes("TinySSH") && aboutPane.includes("本地优先"), aboutPane.slice(0, 80));
    // 版本号轮：断言从 package.json 动态取（演示模式回退 package.json 同源；演示域无编译产物，
    // 「（… 编译）」段自动略去——真机由 get_build_time 注入）——升版不再需要改这里
    const pkgVer = require("../../package.json").version;
    const ver = await page.textContent("[data-testid=about-version]");
    ck.check(`关于分区显示版本号 v${pkgVer}（无编译时间段）`,
      new RegExp(`TinySSH v${pkgVer.replace(/\./g, "\\.")}`).test(ver ?? "") && !/编译/.test(ver ?? ""), ver ?? "");
    const author = await page.textContent("[data-testid=about-author]");
    ck.check("关于分区署名作者：陈普", author === "作者：陈普", author ?? "");
    // 版本号轮：标题栏应用名右侧常驻版本标签（同源 package.json 回退）
    ck.check(`标题栏应用名右侧显示版本标签 v${pkgVer}`,
      await page.evaluate((v) =>
        new RegExp(`^v${v.replace(/\./g, "\\.")}$`).test(document.querySelector(".titlebar .tb-left .ver-tag")?.textContent.trim() ?? ""), pkgVer));

    // 发布轮：关于卡常驻「导出诊断包」——demo 镜像返回演示路径说明，toast 带
    // 「打开所在文件夹」动作；demo 域 check_update 恒 hasUpdate=false，更新行不出现
    await page.click("[data-testid=diag-export-btn]");
    await page.waitForSelector(".toast", { timeout: 5000 });
    const diagToast = await page.textContent(".toast");
    const diagAct = await page.textContent("[data-testid=toast-action]");
    ck.check("导出诊断包出 toast 且带「打开所在文件夹」动作",
      (diagToast ?? "").includes("诊断包已导出") && (diagAct ?? "").includes("打开所在文件夹"), diagToast ?? "");
    ck.check("演示域不出现新版本更新行", await page.evaluate(() => !document.querySelector("[data-testid=about-update]")));

    // 本轮：手动检测更新——启动自动检测之外的随时入口。demo 镜像恒已是最新，
    // 点按出「已是最新（v…）」toast（带版本号，区别于自动更新的「已是最新版本」）
    ck.check("关于卡有「检测更新」按钮",
      await page.evaluate(() => !!document.querySelector("[data-testid=about-check-update]")));
    await page.click("[data-testid=about-check-update]");
    await page.waitForTimeout(600);
    ck.check(`手动检测回「已是最新（v${pkgVer}）」toast`,
      await page.evaluate((v) => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes(`已是最新（v${v}）`)), pkgVer));

    // GitHub 加星（关于卡）：仓库路径可见 + 打开入口；演示域默认没有本机 gh，
    // 一键加星如实退到「打开仓库 / 关闭」提醒，文案里带仓库路径。
    ck.check("关于卡有 GitHub 仓库入口、一键加星与仓库路径",
      await page.evaluate(() => {
        const row = document.querySelector("[data-testid=about-github]");
        return !!document.querySelector("[data-testid=about-github-open]")
          && !!document.querySelector("[data-testid=about-github-star]")
          && (row?.textContent ?? "").includes("github.com/chenpu17/TinySSH");
      }));
    await page.click("[data-testid=about-github-star]");
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("GitHub CLI")),
      null, { timeout: 5000 });
    const starToast = await page.evaluate(() => {
      const el = [...document.querySelectorAll(".toast")].find((t) => t.textContent.includes("GitHub CLI"));
      return el ? el.textContent : "";
    });
    ck.check("无 gh 时一键加星给提醒：带仓库路径与「打开 GitHub」动作",
      starToast.includes("github.com/chenpu17/TinySSH") && starToast.includes("打开 GitHub"), starToast);
    ck.check("提醒的 × 语义是「不再提醒」",
      await page.evaluate(() => {
        const el = [...document.querySelectorAll(".toast")].find((t) => t.textContent.includes("GitHub CLI"));
        return el?.querySelector(".toast-x")?.getAttribute("title") === "不再提醒";
      }));
    ck.check("加星提醒可关闭（toast ×）", await page.evaluate(() => {
      const el = [...document.querySelectorAll(".toast")].find((t) => t.textContent.includes("GitHub CLI"));
      el?.querySelector(".toast-x")?.click();
      return !!el;
    }));
    await page.waitForFunction(() =>
      ![...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("GitHub CLI")),
      null, { timeout: 3000 });
    ck.check("关闭提醒后永久静默（ui.starNudge.off=1）",
      await page.evaluate(() => localStorage.getItem("ui.starNudge.off") === "1"));

    // 失败是偶发的：错误 toast 的 × 只关本条、不得永久静默（否则「每版本一次」
    // 的提醒被一次网络抖动吞掉）
    await page.evaluate(() => {
      localStorage.removeItem("ui.starNudge.off");
      window.__demoInvoke?.("demo_github_state", { starStatus: "failed", starMessage: "网络错误" });
    });
    await page.click("[data-testid=about-github-star]");
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("加星失败")),
      null, { timeout: 5000 });
    const failToast = await page.evaluate(() => {
      const el = [...document.querySelectorAll(".toast")].find((t) => t.textContent.includes("加星失败"));
      return el ? { text: el.textContent, title: el.querySelector(".toast-x")?.getAttribute("title") } : null;
    });
    ck.check("加星失败如实报因且 × 不是「不再提醒」",
      !!failToast && failToast.text.includes("网络错误") && failToast.title !== "不再提醒",
      JSON.stringify(failToast));
    await page.evaluate(() => {
      [...document.querySelectorAll(".toast")].find((t) => t.textContent.includes("加星失败"))
        ?.querySelector(".toast-x")?.click();
    });
    ck.check("关掉失败提示不永久静默",
      await page.evaluate(() => localStorage.getItem("ui.starNudge.off") !== "1"));

    // 已登录 → 一键加星成功：致谢 toast + 自动静默后续提醒
    await page.evaluate(() => window.__demoInvoke?.("demo_github_state", { status: "ready", starStatus: "starred" }));
    await page.click("[data-testid=about-github-star]");
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("已加星")),
      null, { timeout: 5000 });
    ck.check("有已登录 gh 时一键加星成功：致谢并静默后续提醒",
      await page.evaluate(() => localStorage.getItem("ui.starNudge.off") === "1"));
    // 复位，避免影响后续「关闭设置」等无关断言
    await page.evaluate(() => window.__demoInvoke?.("demo_github_state", { status: "gh_missing", starStatus: "gh_missing" }));

    // 关闭
    await page.click("[data-testid=settings-close]");
    await page.waitForTimeout(500);
    ck.check("关闭后设置对话框消失", await page.evaluate(() => !document.querySelector("[data-testid=settings-close]")));

    // 便携自更新轮：?autoupdater 场景——demo 镜像为「可自动更新的 win32 便携构建
    // + 远端 v99.0.0」。更新行与自动更新钮出现；点按安装桩回「已是最新」，
    // 走「已是最新版本」toast（真实换身/重启不进 demo，由真机走查覆盖）。
    await page.goto(`${BASE}/?autoupdater`, { waitUntil: "networkidle" });
    await page.waitForSelector(".hostbar", { timeout: 10000 });
    await page.waitForTimeout(600);
    ck.check("autoupdater 场景启动 toast 提示新版本 v99.0.0",
      await page.evaluate(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("新版本 v99.0.0 已发布"))));
    // #27：标题栏常驻升级徽标——版本号可见、tooltip 指引打开发布页
    ck.check("autoupdater 场景标题栏出现升级徽标",
      await page.evaluate(() => !!document.querySelector("[data-testid=update-badge]")));
    const badgeTxt = await page.textContent("[data-testid=update-badge]");
    ck.check("升级徽标带新版本号 v99.0.0", (badgeTxt ?? "").includes("v99.0.0"), badgeTxt ?? "");
    const badgeTitle = await page.evaluate(() => document.querySelector("[data-testid=update-badge]")?.getAttribute("title") ?? "");
    ck.check("升级徽标 tooltip 指引打开发布页", badgeTitle.includes("打开发布页"), badgeTitle.slice(0, 100));
    await openSettings(page);
    await page.click("[data-testid=settings-cat-about]");
    await page.waitForTimeout(500);
    ck.check("autoupdater 场景关于卡出现更新行", await page.evaluate(() => !!document.querySelector("[data-testid=about-update]")));
    const updRow = await page.textContent("[data-testid=about-update]");
    ck.check("更新行带「打开发布页」与「自动更新」双钮",
      (updRow ?? "").includes("打开发布页") && (updRow ?? "").includes("自动更新（下载并重启）"), updRow ?? "");
    await page.click("[data-testid=about-update-auto]");
    await page.waitForTimeout(400);
    ck.check("点按自动更新走「已是最新版本」toast",
      await page.evaluate(() => [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("已是最新版本"))));
    // 本轮：手动检测在 autoupdater 场景补发「新版本 v99.0.0」toast——启动 toast
    // 可能还在驻留（action 档 8s），断言靠计数增量防残留假绿（坑 77 同族）
    const toastN = await page.evaluate(() => document.querySelectorAll(".toast").length);
    await page.click("[data-testid=about-check-update]");
    await page.waitForTimeout(700);
    ck.check("手动检测在 autoupdater 场景补发「新版本 v99.0.0」toast",
      await page.evaluate((n) => document.querySelectorAll(".toast").length > n
        && [...document.querySelectorAll(".toast")].some((t) => t.textContent.includes("新版本 v99.0.0 已发布")), toastN));
    await page.click("[data-testid=settings-close]");
  },
};
