module.exports = {
  title: "无 SSH 标签时选中主机自动感知远端持久会话与手动检查入口",
  async run({ page, ck }) {
    page.setDefaultTimeout(6500);
    const macId = "5".repeat(32);
    const macEpoch = "6".repeat(32);
    const winId = "7".repeat(32);
    const winEpoch = "8".repeat(32);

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
          window.probeCalls = [];
          window.hostRemoteMap = {
            "h-noint": [{
              host_id: "h-noint",
              remote_uid: 1000,
              session_id: ${JSON.stringify(macId)},
              session_epoch: ${JSON.stringify(macEpoch)},
              name: "Mac-ZeroTab",
              cols: 120,
              rows: 32,
              last_cursor_event: 0,
              last_cursor_byte: 0,
              foreground_agent: "codex",
            }],
            "h-otp1": [{
              host_id: "h-otp1",
              remote_uid: 1000,
              session_id: ${JSON.stringify(winId)},
              session_epoch: ${JSON.stringify(winEpoch)},
              name: "Win-Explicit",
              cols: 120,
              rows: 32,
              last_cursor_event: 0,
              last_cursor_byte: 0,
              foreground_agent: "claude",
            }],
          };
          export async function invoke(cmd, args) {
            if (cmd === "discover_remote_sessions_host") {
              window.probeCalls.push({ hostId: args?.hostId, silent: args?.silent !== false });
              if (args?.hostId === "h-noint") return window.hostRemoteMap["h-noint"];
              if (args?.hostId === "h-otp1") {
                // 模拟未保存指纹/需交互认证的主机：静默探测返回 null，手动检查返回远端会话
                return args?.silent === false ? window.hostRemoteMap["h-otp1"] : null;
              }
              return null;
            }
            if (cmd === "open_persistent_session" && args?.remoteSessionId === ${JSON.stringify(macId)}) {
              const res = await original("open_persistent_session", {
                hostId: args.hostId,
                sessionName: args.sessionName || "Mac-ZeroTab",
              });
              window.hostRemoteMap["h-noint"] = [];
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

    // 1. 切换到按主机分组，选中 noint-1（当前无任何 SSH 标签）进入主机起始页
    await id("tabs-by-host").click();
    await page.locator(".host-card-main").filter({ hasText: "noint-1" }).first().click();
    await id("host-empty").waitFor();

    // 2. 无需新建普通 SSH 标签，静默探测自动将远端持久会话同步到主机起始页与左侧导航树
    const startRow = id("host-empty").locator(".host-resume").filter({ hasText: "Mac-ZeroTab" });
    await startRow.waitFor();
    ck.check("主机起始页标注远端运行中", (await startRow.innerText()).includes("远端运行中"));
    ck.eq("主机起始页显示前台工具图标", await startRow.locator(".session-symbol").getAttribute("data-kind"), "codex");

    const treeRow = id("host-persistent-session").filter({ hasText: "Mac-ZeroTab" });
    await treeRow.waitFor();
    ck.check("左侧导航树同步远端运行中", (await treeRow.innerText()).includes("远端运行中"));
    ck.eq("静默探测不产生任何普通 SSH 会话", await page.locator(".host-card").filter({ hasText: "noint-1" }).getByTestId("host-ordinary-session").count(), 0);
    const nointCalls = await page.evaluate(() => window.probeCalls.filter(c => c.hostId === "h-noint"));
    ck.check("自动触发静默主机探测", nointCalls.some(c => c.silent === true));

    // 3. 选中需显式检查的主机 otp-1：静默探测被门控跳过，点「检查远端持久会话」主动发现
    await page.locator(".host-card-main").filter({ hasText: "otp-1" }).first().click();
    await id("host-empty").waitFor();
    await page.waitForTimeout(200);
    ck.eq("静默门控主机未提前展示远端会话", await id("host-empty").locator(".host-resume").filter({ hasText: "Win-Explicit" }).count(), 0);

    await id("host-check-persistent").click();
    const explicitRow = id("host-empty").locator(".host-resume").filter({ hasText: "Win-Explicit" });
    await explicitRow.waitFor();
    ck.check("主动检查后展示远端会话", (await explicitRow.innerText()).includes("远端运行中"));
    const otpCalls = await page.evaluate(() => window.probeCalls.filter(c => c.hostId === "h-otp1"));
    ck.check("点击检查按钮使用 silent=false 显式探测", otpCalls.some(c => c.silent === false));

    // 4. 右键主机菜单同样提供「检查远端持久会话」入口
    await page.locator(".host-card-main").filter({ hasText: "otp-1" }).first().click({ button: "right" });
    await id("host-check-persistent-menu").waitFor();
    await id("host-check-persistent-menu").click();
    await page.getByText(/已在 otp-1.*发现 1 个运行中的远端持久会话/).first().waitFor();

    // 5. 切回 noint-1 直接点「继续」接回持久会话，跳过普通 SSH 流程
    await page.locator(".host-card-main").filter({ hasText: "noint-1" }).first().click();
    await id("host-empty").locator(".host-resume").filter({ hasText: "Mac-ZeroTab" }).click();
    await page.locator(".hk-actions button").filter({ hasText: "信任并连接" }).click();
    await id("host-persistent-session").filter({ hasText: "Mac-ZeroTab" }).getByText("已连接").waitFor();
    await id("host-empty").waitFor({ state: "detached" });
    ck.eq("直接接回未产生普通 SSH 会话", await page.locator(".host-card").filter({ hasText: "noint-1" }).getByTestId("host-ordinary-session").count(), 0);
  },
};
