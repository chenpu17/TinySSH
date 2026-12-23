module.exports = {
  globalTabs: true,
  title: "Agent 等待任务定位、agy Hub 和历史会话",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    const id = (x) => page.getByTestId(x);
    await page.setViewportSize({ width: 960, height: 600 });
    const sid = "s-demo-0001";
    const original = page.locator('.tab[data-sid="' + sid + '"]');
    await original.click();
    const write = (b) =>
      page.evaluate(([s, b]) => new Promise((resolve) => window.__t_terms.get(s).write(b, resolve)), [sid, b]);
    await page.evaluate(
      (s) =>
        localStorage.setItem(
          "ui.v2.blocksExtra:" + s,
          JSON.stringify([
            {
              command: "codex",
              start: new Date().toISOString(),
              end: null,
              exit_code: null,
              source: "human",
              output: "",
              output_truncated: false,
            },
          ]),
        ),
      sid,
    );
    await write("\x1b]133;C\x07");
    await original.locator('[data-kind="codex"]').waitFor();
    const menu = () => page.locator(".session-toolbar .st-more").click();
    await menu();
    await id("tools-hooks").click();
    await write("\x1b]777;TinySSH;1;codex;waiting\x07");
    await page.locator(".host-card-main").filter({ hasText: "本机" }).first().click();
    await page.waitForFunction(() => document.querySelectorAll(".tab[data-sid]").length >= 3);
    const local = page.locator(".tab-active").first();
    const second = await local.getAttribute("data-sid");
    await id("agent-desk-open").click();
    await id("desk-tasks").click();
    const row = id("desk-task").filter({ hasText: "Codex" }).first();
    await row.waitFor();
    ck.check(
      "显示等待，不将终端静默当作完成",
      (await row.textContent()).includes("等待输入"),
      await row.textContent(),
    );
    await row.click();
    await page.locator('.tab-active[data-sid="' + sid + '"]').waitFor();
    ck.eq("任务定位原会话", await local.getAttribute("data-sid"), sid);
    await page.locator('.tab[data-sid="' + second + '"]').click();
    await page.waitForFunction((s) => document.querySelector(".tab-active")?.dataset.sid === s, second);
    await page.keyboard.press("Control+Shift+Period");
    await page.locator('.tab-active[data-sid="' + sid + '"]').waitFor();
    ck.eq("快捷键切回等待终端", await local.getAttribute("data-sid"), sid);
    await write("\x1b]777;TinySSH;1;codex;done\x07");
    await id("agent-desk-open").click();
    await id("desk-tasks").click();
    await page.waitForFunction(() =>
      document.querySelector('[data-testid="desk-task"]')?.textContent.includes("完成"),
    );
    ck.eq("完成后清除等待标记", await row.getAttribute("data-attention"), "false");
    await page.keyboard.press("Escape");
    await menu();
    await id("tools-projects").click();
    await id("project-path").fill("/srv/agent");
    await id("project-name").fill("agy test");
    await id("project-tool").selectOption("agy");
    await id("project-save").click();
    const cmd = () => id("project-panel").locator("code").textContent();
    await id("agy-mode").selectOption("agy_hub");
    ck.eq("Hub 固定端口", await cmd(), "agy --hub --hub-port 4400");
    await id("agy-mode").selectOption("agy_history");
    ck.eq("官方历史入口", await cmd(), "agy conversations list --sort age --limit 20");
    await id("agy-mode").selectOption("conversation");
    for (const bad of ["--help", "a;pwd", "$x", "foo bar"]) {
      await id("agy-id").fill(bad);
      ck.check("阻止无效 ID " + bad, await id("project-launch").isDisabled());
    }
    await id("agy-id").fill("demo-123_A");
    ck.eq("只恢复指定对话", await cmd(), "agy --conversation demo-123_A");
    ck.check(
      "ID 不保存到项目",
      !(await page.evaluate(() => localStorage.getItem("ui.savedProjects.v1")?.includes("demo-123_A"))),
    );
  },
};
