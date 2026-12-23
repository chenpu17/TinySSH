module.exports = {
  title: "Agent 文件与远端服务预览、引用到草稿",
  async run({ page, ck }) {
    page.setDefaultTimeout(5000);
    const id = (x) => page.getByTestId(x);
    const link = (x) => page.locator('[data-path="' + x + '"]');
    const close = async () => {
      await page.keyboard.press("Escape");
      await id("agent-preview").waitFor({ state: "hidden" });
    };
    await page.setViewportSize({ width: 960, height: 600 });
    const loads = [];
    page.on("request", (req) => {
      if (req.url().startsWith("https://example.org")) loads.push(req.url());
    });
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
          ";window.ops=[];" +
          'export async function invoke(cmd,args){if(["preview_file","send_keys","start_forward","stop_forward"].includes(cmd)) window.ops.push({cmd,args});' +
          'if(cmd==="preview_file" && args.path.endsWith("/README.md")){const file=await orig(cmd,args);return {...file,text:file.text+"\\n\\n[上级](../guide.md?lang=zh#macos) [越界](../../../../../no.md)"}}' +
          'if(cmd==="start_forward" && window.conflict){window.conflict=false;throw {kind:"forward_listen_failed",message:"in use"}}' +
          'if(cmd==="start_forward" && window.slow)await new Promise(r=>window.release=r);return orig(cmd,args);}',
      });
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.locator(".host-card-main").filter({ hasText: "prod-1" }).first().click();
    await id("console-mode-toggle").waitFor();
    const paths = await page.evaluate(async () => {
      const { markdownFile, resolveFile } = await import("/src/console/preview-links.ts");
      const allowed = [
        markdownFile("docs/guide.md#macos", "/repo/", false),
        markdownFile("../README.md?raw#L8-L10", "/repo/docs/", false),
        markdownFile("../assets/a%20b.png", "C:\\repo\\docs\\", true),
      ];
      const forbidden = ["../../no", "../proc/version", "//example.org", "https%3A//example.org",
        "../dev/null", "%00.txt", "%2f%2fhost", "C:/docs/abc", "?query", "%2e%2e/../oops"];
      return [allowed, forbidden.every(value => {
        try { markdownFile(value, "/repo/", false); return false; } catch { return true; }
      }), (() => { try { resolveFile("../a", "/repo/", false); return false; } catch { return true; } })()];
    });
    ck.eq("文档链接归一和目录边界", JSON.stringify(paths),
      JSON.stringify([["/repo/docs/guide.md", "/repo/README.md#L8-L10", "C:\\repo\\assets\\a b.png"], true, true]));
    const samples = await page.evaluate(async () => {
      const { matchPaths } = await import("/src/term-links.ts");
      return [
        "src/app.tsx:42:8",
        "/srv/项目/文档.md",
        "[引用](src/main.rs#L42-L50)",
        ' "artifacts/登录 页.png"',
        "https://example.org/a.png",
        "~/out/image.png",
        "file:///tmp/a%20b.png",
        "../src/test.rs",
        "C:\\src\\a.ts:4",
      ].map((s) =>
        matchPaths(s)
          .map((h) => h.path)
          .join(","),
      );
    });
    ck.eq(
      "统一路径识别",
      JSON.stringify(samples),
      JSON.stringify([
        "src/app.tsx",
        "/srv/项目/文档.md",
        "src/main.rs",
        "artifacts/登录 页.png",
        "",
        "~/out/image.png",
        "/tmp/a b.png",
        "../src/test.rs",
        "C:\\src\\a.ts",
      ]),
    );
    await page.evaluate(() => {
      window.opened = [];
      window.open = (x) => window.opened.push(x);
      window.conflict = true;
      const now = new Date().toISOString();
      const output =
        'src/main.ts:42:8\n[改动](src/main.rs#L42-L50)\n"artifacts/登录 页.png"\n./docs/README.md\nhttp://localhost:5173/demo?q=2#here\nhttp://127.0.0.1:8765/\n/var/private/key.txt';
      localStorage.setItem(
        "ui.v2.blocksExtra:s-demo-0001",
        JSON.stringify([
          {
            start: now,
            end: now,
            command: "codex",
            exit_code: 0,
            source: "human",
            output,
            output_ansi: output.replace("src/main.ts", "src/\x1b[32mmain.ts\x1b[0m"),
            output_truncated: false,
          },
        ]),
      );
      document.documentElement.style.setProperty("--ui-font-scale", "1.25");
    });
    await id("console-mode-toggle").click();
    await link("src/main.ts").waitFor();
    await id("stream-composer-input").fill("original");
    const ops = (cmd) => page.evaluate((cmd) => window.ops.filter((x) => x.cmd === cmd).map((x) => x.args), cmd);
    ck.eq("未点击不读文件", (await ops("preview_file")).length, 0);
    await link("src/main.ts").click();
    await id("preview-code").waitFor();
    ck.eq("保留行列", await page.locator("[data-current] mark").textContent(), "a");
    ck.eq("相对路径使用原会话目录", (await ops("preview_file"))[0].path, "/var/log/nginx/src/main.ts");
    ck.check(
      "125% 下预览不溢出",
      await id("agent-preview").evaluate(
        (e) => e.scrollWidth <= e.clientWidth + 1 && e.getBoundingClientRect().bottom <= innerHeight,
      ),
    );
    if (process.env.TINYSSH_UI_SHOTS)
      await page.screenshot({ path: process.env.TINYSSH_UI_SHOTS + "/preview-code.png" });
    await id("preview-code").evaluate((e) => {
      const r = document.createRange();
      r.setStart(e.querySelector('[data-line="42"]').firstChild, 0);
      r.setEnd(e.querySelector('[data-line="45"]').firstChild, 2);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
      e.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    await id("preview-reference").click();
    ck.eq(
      "保留草稿并引用选区",
      await id("stream-composer-input").inputValue(),
      "original\n/var/log/nginx/src/main.ts#L42-L45",
    );
    ck.eq("引用没有写入 PTY", (await ops("send_keys")).length, 0);
    await link("src/main.rs").click();
    await id("preview-code").waitFor();
    ck.eq("行区间", await id("preview-code").locator("[data-current]").count(), 9);
    await close();
    await link("artifacts/登录 页.png").click();
    ck.check(
      "图片可解码",
      await id("preview-image").evaluate(async (e) => {
        await e.decode();
        return e.naturalWidth > 0;
      }),
    );
    await page.getByRole("button", { name: "放大", exact: true }).click();
    ck.eq("放大", await id("preview-image").evaluate((e) => e.style.width), "2px");
    await close();
    await link("./docs/README.md").click();
    await id("preview-markdown").waitFor();
    ck.eq("Markdown 标题", await id("preview-markdown").locator("h1").innerText(), "TinySSH");
    ck.eq("无外部图片和脚本", (await id("preview-markdown").locator("script,img").count()) + loads.length, 0);
    await id("preview-source").click();
    await id("preview-code").waitFor();
    await id("preview-source").click();
    await id("preview-markdown").getByText("示例").click();
    await id("preview-code").waitFor();
    ck.eq("文档相对引用", (await ops("preview_file")).at(-1).path, "/var/log/nginx/docs/src/main.ts");
    await close();
    await link("./docs/README.md").click();
    const beforeLink = (await ops("preview_file")).length;
    await id("preview-markdown").getByText("越界").click();
    await id("agent-preview").getByRole("alert").waitFor();
    ck.eq("根目录外不读文件", (await ops("preview_file")).length, beforeLink);
    await id("preview-markdown").getByText("上级").click();
    await id("preview-markdown").getByText("示例").waitFor();
    ck.eq("跟随上级链接并剥离查询和锚点", (await ops("preview_file")).at(-1).path, "/var/log/nginx/guide.md");
    await close();
    await link("/var/private/key.txt").click();
    await id("agent-preview").getByRole("alert").waitFor();
    ck.eq("权限拒绝不沿用旧内容", await id("preview-code").count(), 0);
    await close();
    const svc = page.getByRole("link", { name: /localhost:5173/ });
    await svc.click();
    ck.eq("确认前不创建转发", (await ops("start_forward")).length, 0);
    await id("preview-forward").click();
    await id("agent-preview").waitFor({ state: "hidden" });
    const a = await ops("start_forward");
    ck.eq("首次端口冲突后换端口", a.length, 2);
    const f = a[1].spec.Local;
    ck.check(
      "只监听回环且目标正确",
      f.listen_addr === "127.0.0.1" && f.target_host === "127.0.0.1" && f.target_port === 5173,
    );
    ck.eq(
      "浏览器保留路径参数和片段",
      await page.evaluate(() => window.opened[0]),
      "http://127.0.0.1:" + f.listen_port + "/demo?q=2#here",
    );
    await svc.click();
    await id("preview-forward").click();
    await id("agent-preview").waitFor({ state: "hidden" });
    ck.eq("复用同会话已有转发", (await ops("start_forward")).length, 2);
    await page.evaluate(() => (window.slow = true));
    await page.getByRole("link", { name: /127.0.0.1:8765/ }).click();
    await id("preview-forward").click();
    await page.waitForFunction(() => !!window.release);
    await close();
    await page.evaluate(() => window.release());
    await page.waitForFunction(() => window.ops.some((x) => x.cmd === "stop_forward"));
    ck.eq("取消后不打开迟到的链接", await page.evaluate(() => window.opened.length), 2);
  },
};
