module.exports = {
  title: "跨设备远端持久会话自动同步至导航树与引导条入口",
  async run({ page, ck }) {
    page.setDefaultTimeout(6500);
    const macId = "1".repeat(32);
    const macEpoch = "2".repeat(32);
    const mac2Id = "3".repeat(32);
    const mac2Epoch = "4".repeat(32);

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
          window.remoteSeed = [{
            host_id: "h-prod1",
            remote_uid: 1000,
            session_id: ${JSON.stringify(macId)},
            session_epoch: ${JSON.stringify(macEpoch)},
            name: "Mac-Codex",
            cols: 120,
            rows: 32,
            last_cursor_event: 0,
            last_cursor_byte: 0,
            foreground_agent: "codex",
          }];
          export async function invoke(cmd, args) {
            if (cmd === "probe_persistent_host") {
              const res = await original(cmd, args);
              return { ...res, installed: true, version_state: "current" };
            }
            if (cmd === "discover_remote_sessions") {
              const sessions = await original("list_sessions", {});
              const s = sessions.find(x => x.id === args?.sid);
              if (!s || s.host_id !== "h-prod1" || s.state !== "Connected") return null;
              const live = await original("list_remote_sessions", { hostId: "h-prod1" });
              const merged = [...window.remoteSeed];
              for (const row of live[1]) {
                if (!merged.some(m => m.session_id === row.session_id && m.session_epoch === row.session_epoch)) {
                  merged.push(row);
                }
              }
              return merged;
            }
            if (cmd === "list_remote_sessions" && args?.hostId === "h-prod1") {
              const [ver, rows, alerts] = await original(cmd, args);
              const merged = [...window.remoteSeed];
              for (const row of rows) {
                if (!merged.some(m => m.session_id === row.session_id && m.session_epoch === row.session_epoch)) {
                  merged.push(row);
                }
              }
              return [ver, merged, alerts];
            }
            if (cmd === "open_persistent_session" && args?.remoteSessionId === ${JSON.stringify(macId)}) {
              const res = await original("open_persistent_session", {
                hostId: args.hostId,
                sessionName: args.sessionName || "Mac-Codex",
              });
              // Re-seed demo ref/session with Mac's identity for exact match in UI
              window.remoteSeed = window.remoteSeed.filter(x => x.session_id !== ${JSON.stringify(macId)});
              return res;
            }
            return original(cmd, args);
          }
        `,
      });
    });

    await page.setViewportSize({ width: 1180, height: 680 });
    await page.reload({ waitUntil: "networkidle" });
    const id = key => page.getByTestId(key);
    const macRow = id("host-persistent-session").filter({ hasText: "Mac-Codex" });

    // 1. 点击 prod-1 建立普通 SSH 连接后，远端已运行的 Mac 会话自动同步进左侧导航树，标注「远端运行中」与前台工具图标
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await id("tabs-by-host").click();
    await id("host-new-session").click();
    await macRow.waitFor();
    ck.check("自动同步远端运行中状态", (await macRow.innerText()).includes("远端运行中"));
    ck.eq("远端运行中会话同步前台工具图标", await macRow.locator(".session-symbol").getAttribute("data-kind"), "codex");

    // 2. 右键未在本机落盘的远端会话，不显示「移除本机记录」
    await macRow.click({ button: "right" });
    await id("session-menu").waitFor();
    ck.eq("纯远端会话菜单不展示移除本机记录", await id("session-menu").getByText("移除本机记录").count(), 0);
    await page.keyboard.press("Escape");

    // 3. 首次连接引导条明确提示远端运行数并提供「查看远端会话」入口
    await id("session-offer").waitFor();
    ck.check("引导条显示远端运行会话数", (await id("session-offer").innerText()).includes("1 个运行中的持久会话"));
    await id("offer-view-remote").click();
    await id("persistent-install-card").waitFor();
    ck.check("点击查看远端会话打开目录并列出 Mac 会话", (await id("persistent-directory").innerText()).includes("Mac-Codex"));

    // 4. 在目录中点继续接回后，变为本机已连接持久会话
    await page.locator(".pi-row").filter({ hasText: "Mac-Codex" }).getByTestId("persistent-attach").click();
    await id("persistent-install-card").waitFor({ state: "detached" });
    await id("host-persistent-session").filter({ hasText: "Mac-Codex" }).getByText("已连接").waitFor();

    // 5. 连接中其他设备再新建 / 结束会话时，窗口回焦自动同步进/出导航树
    await page.evaluate(([sid, ep]) => {
      window.remoteSeed.push({
        host_id: "h-prod1",
        remote_uid: 1000,
        session_id: sid,
        session_epoch: ep,
        name: "Mac-Claude",
        cols: 120,
        rows: 32,
        last_cursor_event: 0,
        last_cursor_byte: 0,
        foreground_agent: "claude",
      });
      window.dispatchEvent(new Event("focus"));
    }, [mac2Id, mac2Epoch]);
    const mac2Row = id("host-persistent-session").filter({ hasText: "Mac-Claude" });
    await mac2Row.waitFor();
    ck.check("他端新建持久会话自动同步入导航树", (await mac2Row.innerText()).includes("远端运行中"));

    await page.evaluate(sid => {
      window.remoteSeed = window.remoteSeed.filter(x => x.session_id !== sid);
      window.dispatchEvent(new Event("focus"));
    }, mac2Id);
    await mac2Row.waitFor({ state: "detached" });
    ck.eq("他端结束持久会话自动从导航树移除", await mac2Row.count(), 0);
  },
};
