module.exports = {
  globalTabs: true,
  title: "成果、图像标注与跨主机草稿隔离",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({ width: 960, height: 600 });
    const id = (x) => page.getByTestId(x);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original", "1");
      const src = JSON.stringify(url.href);
      await route.fulfill({
        contentType: "application/javascript",
        body:
          "export * from " +
          src +
          ";import {invoke as orig} from " +
          src +
          ";window.ops=[];window.downloads=[];" +
          'export async function invoke(cmd,args){if(cmd==="download_file")window.downloads.push(args.remote);if(["send_keys","upload_clipboard_png","preview_file","project_git"].includes(cmd))window.ops.push(cmd);' +
          'if(cmd==="preview_file"&&args.path.endsWith(".png")){const c=document.createElement("canvas");c.width=400;c.height=180;const ctx=c.getContext("2d");ctx.fillStyle=args.path.endsWith("a.png")?"#254c61":"#934619";ctx.fillRect(0,0,400,180);return{image:c.toDataURL(),width:400,height:180}}return orig(cmd,args);}',
      });
    });
    await page.reload({ waitUntil: "networkidle" });
    const sid = "s-demo-0001";
    await page.locator(".host-card-main").filter({ hasText: "本机" }).first().click();
    await page.waitForFunction(() => document.querySelectorAll(".tab[data-sid]").length >= 3);

    await page.locator('.tab[data-sid="' + sid + '"]').click();
    await page.waitForFunction(() => document.querySelector(".st-path-label")?.textContent.includes("nginx"));
    await page.evaluate((sid) => {
      document.documentElement.style.setProperty("--ui-font-scale", "1.25");
      const now = new Date().toISOString();
      const output =
        'src/main.ts:12\nshots/a.png\nshots/a.png\n/other/a.png\n/docs/设计.md\nhttp://localhost:4400/#t=SECRET_TOKEN\npassword=KEEP_PRIVATE.md\n--api-key KEEP_OPTION\nhttp://127.1:3100/?q=KEEP_LOOPBACK\nsrc/\x1b[32mcolor.ts\x1b[0m\n"api_key": "KEEP_JSON"\ntoken=\x1b[31mKEEP_COLOR\x1b[0m';
      localStorage.setItem(
        "ui.v2.blocksExtra:" + sid,
        JSON.stringify([
          {
            command: "codex",
            start: now,
            end: now,
            exit_code: 1,
            source: "human",
            output,
            output_truncated: false,
          },
        ]),
      );
    }, sid);
    const open = () => id("agent-desk-open").click();
    await open();
    const shot = id("result-row").filter({ hasText: "shots/a.png" });
    await shot.waitFor();
    ck.eq("图片去重", await shot.count(), 1);
    ck.eq("浏览成果不读文件或 Git", await page.evaluate(() => window.ops.length), 0);
    ck.check("隐藏 Hub 登录令牌", !(await id("agent-desk").textContent()).includes("SECRET_TOKEN"));
    ck.check(
      "小窗大字号无水平溢出",
      await id("agent-desk").evaluate(
        (e) => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().bottom <= innerHeight,
      ),
    );
    ck.check("成果列表和来源不显示凭据", !(await id("agent-desk").textContent()).includes("KEEP_"));
    ck.eq("识别跨颜色控制符的文件路径", await id("result-open").filter({ hasText: "src/color.ts" }).count(), 1);
    await shot.getByRole("checkbox").check();
    const duplicate = id("result-row").filter({ hasText: "/other/a.png" }).getByRole("checkbox");
    await duplicate.check();
    await id("desk-download").click();
    ck.check(
      "同名文件不静默覆盖",
      (await id("agent-desk").getByRole("alert").innerText()).includes("重名") &&
        (await page.evaluate(() => !window.downloads.length)),
    );
    await duplicate.uncheck();
    await id("result-row").filter({ hasText: "src/main.ts:12" }).getByRole("checkbox").check();
    await id("desk-download").click();
    await id("desk-download").waitFor({ state: "hidden" });
    ck.check(
      "批量下载解析相对路径并去掉行号",
      await page.evaluate(
        () =>
          window.downloads.length === 2 &&
          window.downloads.some((s) => s.endsWith("/src/main.ts")) &&
          window.downloads.some((s) => s.endsWith("/shots/a.png")),
      ),
    );
    await id("desk-git").click();
    await id("agent-desk").getByText("引用暂存差异", { exact: true }).first().click();
    ck.check(
      "暂存差异在引用中单独核对",
      (await id("desk-context").inputValue()).includes("+const timeout = 2000"),
    );
    await id("desk-results").click();
    await shot.getByTestId("result-pin").click();
    await id("agent-desk").getByLabel("显示范围").selectOption("pin");
    ck.eq("仅收藏", await id("result-row").count(), 1);
    await shot.getByTestId("result-open").click();
    await id("image-review").click();
    await id("compare-path").fill("/shots/b.png");
    await id("compare-load").click();
    await id("compare-slider").fill("28");
    ck.check("滑块裁切对比图", (await id("compare-overlay").evaluate((e) => e.style.clipPath)).includes("72%"));
    await id("compare-end").click();
    await id("mark-label").fill("这里调整间距");
    const mark = async () => {
      const box = await id("mark-canvas").boundingBox();
      await page.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.4);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.7, box.y + box.height * 0.8, { steps: 5 });
      await page.mouse.up();
    };
    await mark();
    ck.check(
      "框选绘制到原始像素",
      await id("mark-canvas").evaluate((c) => c.getContext("2d").getImageData(80, 110, 1, 1).data[0] > 180),
    );
    await id("mark-undo").click();
    ck.check(
      "撤销恢复原像素",
      await id("mark-canvas").evaluate((c) => c.getContext("2d").getImageData(80, 110, 1, 1).data[0] < 100),
    );
    await id("mark-arrow").click();
    await id("mark-label").fill("调整间距");
    await mark();
    if (process.env.TINYSSH_UI_SHOTS)
      await page.screenshot({ path: process.env.TINYSSH_UI_SHOTS + "/p1-image.png" });
    await id("mark-upload").click();
    ck.eq(
      "确认前未上传",
      await page.evaluate(() => window.ops.filter((x) => x === "upload_clipboard_png").length),
      0,
    );
    await id("mark-confirm").click();
    await id("draft-text").waitFor();
    const draft = await id("draft-text").inputValue();
    ck.check(
      "标注图与反馈仅进入草稿",
      draft.includes("调整间距") && draft.includes("/tmp/tinyssh-") && draft.includes("箭头"),
      draft,
    );
    await page.keyboard.press("Escape");
    await open();
    await id("desk-handoff").click();
    await id("desk-last").click();
    const out = await id("desk-context").inputValue();
    ck.check(
      "常见凭据被遮盖",
      out.includes("codex") && !out.includes("KEEP_") && !out.includes("SECRET_TOKEN"),
      out,
    );
    await id("desk-context").fill("a".repeat(15999));
    await id("desk-last").click();
    ck.check("长引用显示截断提示", await id("agent-desk").getByRole("status").isVisible());
    await id("desk-context").fill("请检查这一段输出");
    await id("desk-destination").selectOption({ index: 1 });
    await id("desk-confirm").waitFor();
    ck.check("跨主机需要确认", await id("desk-transfer").isDisabled());
    await id("desk-confirm").check();
    await id("desk-context").fill("请检查这一段输出。");
    ck.check("修改正文后重新确认", await id("desk-transfer").isDisabled());
    await id("desk-confirm").check();
    await id("desk-transfer").click();
    await id("draft-text").waitFor();
    ck.eq("目标只收到核对的正文", await id("draft-text").inputValue(), "请检查这一段输出。");
    ck.eq(
      "未经发送没有写入终端",
      await page.evaluate(() => window.ops.filter((x) => x === "send_keys").length),
      0,
    );
    await page.keyboard.press("Escape");
    await open();
    ck.eq("收藏没有跨会话泄露", await shot.count(), 0);
  },
};
