// 124 TinySSH 2.0 双态流式命令终端（Hybrid Stream Console）：
// - 默认经典终端（零回归）；
// - 顶栏一键切入流式视图，渲染 OSC 133 命令回合卡片与底部现代 CommandComposer；
// - 验证退出码徽章、危险命令人类安全护栏（重跑拦截）、Shift+Enter 换行不误提交、
//   Enter 执行、以及一键无损切回经典终端视图。

module.exports = {
  title: "TinySSH 2.0：双态流式命令终端（回合卡片 / Composer / 安全护栏 / 模式切换）",
  async run({ page, ck }) {
    // 1. 欢迎页 2.0 定位文案
    const welcomeSub = await page.evaluate(
      () => document.querySelector(".welcome-sub")?.textContent?.trim() ?? "",
    );
    ck.check(
      "欢迎页显示 2.0 定位（原生持久 SSH 工作台）",
      welcomeSub.includes("原生持久 SSH 工作台"),
      welcomeSub,
    );

    // 2. 激活预置会话 prod-1（demo 预置 5 条 OSC 133 块）
    const tabOk = await page.evaluate(() => {
      const tab = [...document.querySelectorAll(".tab")].find((t) =>
        t.textContent?.includes("prod-1"),
      );
      if (!tab) return false;
      tab.click();
      return true;
    });
    await page.waitForTimeout(500);
    ck.check("预置会话 prod-1 激活成功", tabOk, "");

    // 3. 默认保持经典终端视图（stream-console 未挂载）
    const defaultClassic = await page.evaluate(
      () =>
        document.querySelector('[data-testid="stream-console"]') === null &&
        document.querySelector('[data-testid="console-mode-toggle"]') !== null,
    );
    ck.check("默认保持经典终端视图且模式切换钮在场", defaultClassic, "");

    // 4. 点击工具栏切换钮进入流式命令回合视图
    await page.click('[data-testid="console-mode-toggle"]');
    await page.waitForTimeout(700);
    const streamMounted = await page.evaluate(
      () => document.querySelector('[data-testid="stream-console"]') !== null,
    );
    ck.check("一键切入流式视图（stream-console 挂载）", streamMounted, "");

    // 5. 渲染 5 条 OSC 133 回合卡片，含成功 ✓ 与失败 ✗ 徽章
    const turnSummary = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('[data-testid="stream-turn-card"]')];
      return cards.map((c) => ({
        cmd: c.querySelector(".sc-turn-cmd")?.textContent?.trim() ?? "",
        status: c.querySelector(".sc-turn-status")?.textContent?.trim() ?? "",
        isErr: c.classList.contains("sc-turn-err"),
      }));
    });
    ck.check(
      "流式视图呈现 5 条命令回合卡片",
      turnSummary.length === 5,
      JSON.stringify(turnSummary),
    );
    ck.check(
      "非零退出码回合明确标红（✗ 1）",
      turnSummary.some((x) => x.isErr && x.status.includes("✗")),
      JSON.stringify(turnSummary),
    );
    const ansiColoredCount = await page.evaluate(
      () => document.querySelectorAll('[data-testid="stream-turn-card"] .sc-fg-err, [data-testid="stream-turn-card"] .sc-fg-accent').length,
    );
    ck.check(
      "流式回合卡片保留 SGR 语义高亮渲染（output_ansi → .sc-fg-err / .sc-fg-accent）",
      ansiColoredCount >= 2,
      String(ansiColoredCount),
    );

    // 6. Composer 支持 Shift+Enter 换行（不误提交）且 Enter 执行并清空草稿
    const inputSel = '[data-testid="stream-composer-input"]';
    await page.click(inputSel);
    await page.keyboard.type("echo line1");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("echo line2");
    const multilineVal = await page.inputValue(inputSel);
    ck.check(
      "Composer 支持 Shift+Enter 换行而不提前提交",
      multilineVal === "echo line1\necho line2",
      JSON.stringify(multilineVal),
    );

    // 清空后输入安全单行命令并按 Enter 执行
    await page.fill(inputSel, "echo hello_v2");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(300);
    const clearedAfterEnter = await page.inputValue(inputSel);
    ck.check("Composer 按 Enter 执行后自动清空草稿", clearedAfterEnter === "", clearedAfterEnter);

    // 7. 危险命令（shutdown -h now）经 Composer 提交触发人类粘贴安全护栏
    await page.fill(inputSel, "shutdown -h now");
    await page.keyboard.press("Enter");
    await page.waitForTimeout(500);
    const guardTitle = await page.evaluate(
      () => document.querySelector('[data-testid="paste-dialog-title"]')?.textContent ?? null,
    );
    ck.check("危险命令提交走人类安全护栏二次确认", guardTitle !== null, String(guardTitle));
    // 取消确认框
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);

    // 8. 一键切回经典终端视图
    await page.click('[data-testid="stream-to-classic-btn"]');
    await page.waitForTimeout(400);
    const backToClassic = await page.evaluate(
      () => document.querySelector('[data-testid="stream-console"]') === null,
    );
    ck.check("一键平滑切回经典终端视图", backToClassic, "");

    // 9. 点击「持久会话」弹出显式授权安装卡（含远端平台探测结果、离线包入口与安全承诺）
    await page.click('[data-testid="persistent-enable-btn"]');
    await page.waitForTimeout(400);
    const cardState = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="persistent-install-card"]');
      return {
        text: card?.textContent ?? "",
        cta: card?.querySelector(".sc-send-btn")?.textContent?.trim() ?? "",
      };
    });
    ck.check(
      "持久会话显式授权卡弹出并展示探测平台、未安装 CTA 与非侵入承诺",
      cardState.text.includes("linux/x86_64") &&
        cardState.text.includes("无需 root") &&
        cardState.cta.includes("授权安装并启用"),
      JSON.stringify(cardState),
    );

    // 10. 点击「授权安装并启用」执行 install_persistent_daemon → open_persistent_session 闭环
    await page.click('[data-testid="persistent-install-card"] .sc-send-btn');
    await page.waitForTimeout(600);
    const cardClosed = await page.evaluate(
      () => document.querySelector('[data-testid="persistent-install-card"]') === null,
    );
    ck.check("授权后完成安装并建立持久会话，关闭授权卡", cardClosed, "");

    // 11. 再次点开同主机的「持久会话」，确认探测反映「已安装」并切换为快速启用 CTA
    await page.click('[data-testid="persistent-enable-btn"]');
    await page.waitForTimeout(400);
    const secondCard = await page.evaluate(() => {
      const card = document.querySelector('[data-testid="persistent-install-card"]');
      return {
        text: card?.textContent ?? "",
        cta: card?.querySelector(".sc-send-btn")?.textContent?.trim() ?? "",
      };
    });
    ck.check(
      "已安装主机再次打开卡片显示「已安装」与「立即启用持久会话」",
      secondCard.text.includes("已安装") && secondCard.cta.includes("立即启用持久会话"),
      JSON.stringify(secondCard),
    );
    await page.click('[data-testid="persistent-install-card"] .pi-actions button.ghost');
    await page.waitForTimeout(250);

    await page.click('[data-testid="console-mode-toggle"]');
    await page.waitForTimeout(500);
    const resumeBanner = await page.evaluate(
      () => document.querySelector('[data-testid="persistent-resume-banner"]')?.textContent ?? "",
    );
    ck.check(
      "持久会话在流式视图显示诚实恢复状态横幅",
      resumeBanner.includes("原生持久会话"),
      resumeBanner,
    );
  },
};
