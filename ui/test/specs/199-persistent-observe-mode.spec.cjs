module.exports = {
  title: "跨设备持久会话观察模式视觉区分、输入锁定与控制权接管",
  async run({ page, ck }) {
    page.setDefaultTimeout(6500);
    const macId = "a".repeat(32);
    const macEpoch = "b".repeat(32);

    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const u = new URL(route.request().url());
      if (u.searchParams.has("original")) return route.continue();
      u.searchParams.set("original", "1");
      const src = JSON.stringify(u.href);
      await route.fulfill({
        contentType: "application/javascript",
        body: `
          export * from ${src};
          import { invoke as original } from ${src};
          window.__macControls = true;
          window.__roSid = null;
          window.__sendKeysCalls = [];
          const macRow = {
            host_id: "h-prod1",
            remote_uid: 1000,
            session_id: ${JSON.stringify(macId)},
            session_epoch: ${JSON.stringify(macEpoch)},
            name: "Mac-Session",
            cols: 120,
            rows: 32,
            last_cursor_event: 0,
            last_cursor_byte: 0,
            foreground_agent: "claude",
          };
          export async function invoke(cmd, args) {
            if (cmd === "send_keys") {
              window.__sendKeysCalls.push({ sid: args?.sid, keys: args?.keys });
            }
            if (cmd === "probe_persistent_host") {
              const res = await original(cmd, args);
              return { ...res, installed: true, version_state: "current" };
            }
            if (cmd === "discover_remote_sessions") {
              const sessions = await original("list_sessions", {});
              const s = sessions.find(x => x.id === args?.sid);
              if (!s || s.host_id !== "h-prod1" || s.state !== "Connected") return null;
              return [macRow];
            }
            if (cmd === "list_remote_sessions" && args?.hostId === "h-prod1") {
              return ["2.1.0-preview.1", [macRow], true];
            }
            if (cmd === "open_persistent_session" && args?.remoteSessionId === ${JSON.stringify(macId)}) {
              const res = await original("open_persistent_session", {
                hostId: args.hostId,
                sessionName: args.sessionName || "Mac-Session",
              });
              window.__roSid = res.session_id;
              return { ...res, report: { ...res.report, session_id: ${JSON.stringify(macId)}, session_epoch: ${JSON.stringify(macEpoch)} } };
            }
            if (cmd === "list_persistent_refs") {
              const rows = await original(cmd, args);
              return rows.filter(r => r.name !== "Mac-Session" || r.session_id === ${JSON.stringify(macId)});
            }
            if (cmd === "list_sessions") {
              const rows = await original(cmd, args);
              return rows.map(s => s.id === window.__roSid
                ? { ...s, persistent: [${JSON.stringify(macId)}, ${JSON.stringify(macEpoch)}], persistent_read_only: window.__macControls }
                : s);
            }
            if (cmd === "read_blocks" && args?.sid === window.__roSid) {
              return [{
                command: "cargo test",
                start: new Date().toISOString(),
                end: null,
                exit_code: null,
                output: "running 12 tests...",
                source: "human",
                output_truncated: false,
                exec_id: "exec-1",
              }];
            }
            if (cmd === "acquire_persistent_writer" && args?.sid === window.__roSid) {
              if (window.__macControls) return false;
              return true;
            }
            return original(cmd, args);
          }
        `,
      });
    });

    await page.setViewportSize({ width: 1180, height: 680 });
    await page.reload({ waitUntil: "networkidle" });
    const id = key => page.getByTestId(key);

    // 1. 建立 SSH 后自动发现远端 Mac 会话并接回，自动进入观察模式
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await id("tabs-by-host").click();
    await id("host-new-session").click();
    const macRow = id("host-persistent-session").filter({ hasText: "Mac-Session" });
    await macRow.waitFor();
    await macRow.click();

    // 2. 验证观察模式的多处明确视觉区别（顶栏横幅、标签角标、工具栏徽标、终端内框、侧栏行）
    await id("observe-banner").waitFor();
    ck.check("观察模式横幅显示清晰说明", (await id("observe-banner").innerText()).includes("输入已锁定"));
    ck.check("标签显示观察角标", await id("tab-observe").isVisible());
    ck.eq("活动标签标记 data-readonly", await page.locator(".tab.tab-active").getAttribute("data-readonly"), "1");
    ck.check("工具栏显示观察中徽标", await id("toolbar-observe-badge").isVisible());
    ck.eq("终端画布标记 term-readonly", await page.locator(".term-session.active").getAttribute("data-readonly"), "1");
    ck.check("左侧导航树显示观察中", (await macRow.innerText()).includes("观察中"));

    // 3. 经典终端敲键盘被安全拦截：不发 send_keys，不污染终端，触发横幅脉冲提示
    await page.locator(".term-session.active .xterm-helper-textarea").focus();
    await page.keyboard.type("ls");
    await page.waitForTimeout(120);
    const callsWhileObserve = await page.evaluate(() => window.__sendKeysCalls.filter(x => x.sid === window.__roSid).length);
    ck.eq("观察模式下键入不向远端发 send_keys", callsWhileObserve, 0);
    ck.check("观察模式按键弹出锁定提示", await page.locator(".toast").filter({ hasText: "当前为观察模式" }).first().isVisible());

    // 4. 切换到流式视图（含远端命令运行中场景）：底部变为观察锁定条，不展示命令输入框或直通运行条
    await id("console-mode-toggle").click();
    await id("stream-observe-lock").waitFor();
    ck.eq("流式视图观察模式下不渲染可输入命令框", await id("stream-composer-input").count(), 0);
    ck.eq("流式视图观察模式下不渲染运行直通/Ctrl+C 条", await id("stream-running-bar").count(), 0);
    await id("stream-to-classic-btn").click();

    // 5. 另一端仍在线时点击「接管控制」：保持观察模式并明确提示对方仍持有控制权
    await id("observe-take-control").click();
    await page.locator(".toast").filter({ hasText: "另一设备仍持有控制权" }).first().waitFor();
    ck.check("对方仍持有控制权时维持观察模式", await id("observe-banner").isVisible());

    // 6. 模拟另一设备断开后点击「接管控制」：立即退出观察模式、恢复控制态与输入能力
    await page.evaluate(() => { window.__macControls = false; });
    await id("observe-take-control").click();
    await id("observe-banner").waitFor({ state: "detached" });
    await page.locator(".toast").filter({ hasText: "已接管控制权" }).first().waitFor();
    ck.eq("接管后标签观察角标消失", await id("tab-observe").count(), 0);
    ck.eq("接管后终端画布恢复可写控制态", await page.locator(".term-session.active").getAttribute("data-readonly"), null);

    // 7. 接管后正常敲键盘可发往远端
    await page.locator(".term-session.active .xterm-helper-textarea").focus();
    await page.keyboard.type("a");
    await page.waitForTimeout(120);
    const callsAfterTakeover = await page.evaluate(() => window.__sendKeysCalls.filter(x => x.sid === window.__roSid).length);
    ck.check("接管控制权后键盘输入恢复正常发送", callsAfterTakeover >= 1);
  },
};
