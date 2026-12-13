// 05 远程文件：面包屑、列表、进入目录、选中条、下载菜单、传输队列（§6.6 / S09）。

const openFiles = async (page) => {
  await page.click('[data-testid="rb-files"]');
  await page.waitForTimeout(900);
};

const names = (page) => page.$$eval(".sftp-row .sftp-name", (els) => els.map((e) => e.textContent.trim()));
const crumbs = (page) => page.evaluate(() => {
  const c = document.querySelector("[data-testid=sftp-crumbs]");
  return c ? c.innerText.replace(/\s+/g, " ").trim() : null;
});

module.exports = {
  title: "远程文件浏览与传输入口",
  async run({ page, ck }) {
    const card = await page.$('.host-card:has(.host-name:text-is("本机"))');
    await card.hover();
    await page.waitForTimeout(200);
    await (await card.$('button[title^="连接"]')).click();
    await page.waitForTimeout(1300);
    await openFiles(page);

    ck.check("文件面板有上传入口", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-upload-btn]")));
    ck.check("文件面板有「按路径」入口", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-by-path-btn]")));

    const c0 = await crumbs(page);
    ck.check("面包屑起始于简报 cwd（/var/log/nginx）", !!c0 && c0.includes("var") && c0.includes("log") && c0.includes("nginx"), `实得「${c0}」`);

    const n0 = await names(page);
    ck.check("列出目录内容（≥4 项）", n0.length >= 4, `实得 ${n0.length}：${n0.join(" / ")}`);
    ck.check("含目录项 archive", n0.includes("archive"));
    ck.check("含文件项 access.log", n0.includes("access.log"));
    const columns = await page.evaluate(() => [".sftp-size", ".sftp-time"].map((key) =>
      [...document.querySelectorAll(".sftp-row " + key)].map((e) => Math.round(e.getBoundingClientRect().right))));
    ck.check("文件夹、文件与链接的大小和时间列右对齐",
      columns.every((values) => values.length >= 4 && values[0] > 0 && new Set(values).size === 1), JSON.stringify(columns));

    const fileVisual = await page.evaluate(() => {
      const inactive = document.querySelector('.sftp-tools button[aria-pressed="false"]');
      const active = document.querySelector('.sftp-tools button[aria-pressed="true"]');
      const row = document.querySelector('.sftp-row');
      const meta = row?.querySelector('.sftp-size');
      return {
        inactiveBorder: inactive ? getComputedStyle(inactive).borderTopColor : "",
        activeBorder: active ? getComputedStyle(active).borderTopColor : "",
        rowPadding: row ? getComputedStyle(row).padding : "",
        numeric: meta ? getComputedStyle(meta).fontVariantNumeric : "",
      };
    });
    ck.check("文件工具仅当前状态保留描边，未选项无静态方框",
      fileVisual.inactiveBorder === "rgba(0, 0, 0, 0)"
      && fileVisual.activeBorder !== "rgba(0, 0, 0, 0)" && fileVisual.activeBorder !== "", JSON.stringify(fileVisual));
    ck.check("文件行内边距与等宽数字层级保留",
      fileVisual.rowPadding === "5px 6px" && fileVisual.numeric === "tabular-nums", JSON.stringify(fileVisual));

    // 隐藏项是跨平台语义：POSIX 看点前缀，Windows 看 Hidden 属性。浏览器演示用
    // desktop.ini（不带点、hidden=true）锁住后者，避免 Windows 本地会话默认泄露隐藏文件。
    // 放在两条静态描边断言之后：第二次点击后「隐藏项」又是第一个未选项，描边还在
    // 0.12s 的过渡里退回透明，紧跟着取样会读到半路的值（mac 上恒失败）。
    ck.check("默认不显示 Windows Hidden 属性项", !n0.includes("desktop.ini"),
      n0.join(" / "));
    await page.click('button[title^="显示隐藏项"]');
    await page.waitForTimeout(200);
    const nHidden = await names(page);
    ck.check("开启隐藏项后显示 Windows Hidden 属性项", nHidden.includes("desktop.ini"),
      nHidden.join(" / "));
    await page.click('button[title^="显示隐藏项"]');

    // 选中一行 → 选中条出现
    await page.click('.sftp-row[data-name="access.log"]');
    await page.waitForTimeout(350);
    const selbar = await page.evaluate(() => {
      const e = document.querySelector("[data-testid=sftp-selbar]");
      return e ? e.innerText.replace(/\s+/g, " ").trim() : null;
    });
    ck.check("选中后出现选中条", !!selbar, selbar || "(无)");
    ck.check("选中条含「下载」", !!selbar && selbar.includes("下载"), selbar || "");

    // 选中条可下载所选
    ck.check("选中条有「下载所选」按钮", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-sel-download]")));
    // 清除选择（点选中条的 ✕）——点完必须**真的**清掉选中条（此前包在 if 里，找不到 ✕ 会静默跳过）
    const hadClear = await page.evaluate(() => {
      const bar = document.querySelector("[data-testid=sftp-selbar]");
      const x = bar && [...bar.querySelectorAll("button")].find((b) => b.textContent.trim() === "✕");
      if (x) x.click();
      return !!x;
    });
    ck.check("选中条有清除选择按钮 ✕", hadClear);
    await page.waitForTimeout(300);
    ck.check("清除后选中条消失", await page.evaluate(() => !document.querySelector("[data-testid=sftp-selbar]")));

    // 双击文件 → 行内动作菜单（下载 / 另存为…）
    await page.dblclick('.sftp-row[data-name="access.log"]');
    await page.waitForTimeout(500);
    ck.check("双击文件弹出动作菜单 sftp-menu", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-menu]")));
    ck.check("菜单含「下载」", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-menu-download]")));
    ck.check("菜单含「另存为…」", await page.evaluate(() => !!document.querySelector("[data-testid=sftp-menu-saveas]")));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    ck.check("Escape 关闭动作菜单", await page.evaluate(() => !document.querySelector("[data-testid=sftp-menu]")));

    // 下载一次 → 传输队列抽屉（完成卡：打开 + 定位）。放在进入 archive **之前**——
    // 进目录后 access.log 不在列表里， dblclick 会超时（首轮实测）。
    await page.dblclick('.sftp-row[data-name="access.log"]');
    await page.waitForTimeout(400);
    await page.click("[data-testid=sftp-menu-download]");
    await page.waitForTimeout(300);
    // 抽屉条件挂载——不开就没有 xfer-* 节点；demo 传输 ~3s 到 done，轮询等不硬睡
    ck.check("状态条有传输入口（sb-transfer）", await page.evaluate(() => !!document.querySelector("[data-testid=sb-transfer]")));
    await page.click("[data-testid=sb-transfer]");
    ck.check("传输抽屉可打开（queue-drawer）", await page.evaluate(() => !!document.querySelector("[data-testid=queue-drawer]")));
    await page.waitForSelector('[data-testid="xfer-done"]', { timeout: 9000 });
    const doneCard = await page.evaluate(() => {
      const row = document.querySelector('[data-testid="xfer-done"]');
      if (!row) return null;
      return {
        open: !!row.querySelector('[data-testid="xfer-open"]'),
        locate: !!row.querySelector('[data-testid="xfer-locate"]'),
      };
    });
    ck.check("下载完成卡带「打开」按钮（xfer-open）", !!doneCard && doneCard.open, JSON.stringify(doneCard));
    ck.check("完成卡仍带「定位」（打开不替代定位）", !!doneCard && doneCard.locate, JSON.stringify(doneCard));
    // 0.10.0 轮：完成 toast 附「打开所在文件夹」动作（带动作驻留 8s，不抓瞬）；点按=定位语义
    const doneToast = await page.evaluate(() => ({
      text: document.querySelector(".toast.ok")?.textContent ?? "",
      label: document.querySelector('[data-testid="toast-action"]')?.textContent ?? "",
    }));
    ck.check("下载完成 toast 出现且附「打开所在文件夹」动作",
      doneToast.text.includes("传输完成") && doneToast.label === "打开所在文件夹", JSON.stringify(doneToast));
    await page.evaluate(() => document.querySelector('[data-testid="toast-action"]').click());
    await page.waitForTimeout(300);
    ck.check("点 toast 动作后该条消失（动作即消费；演示域 reveal_path no-op 无报错）",
      await page.evaluate(() => !document.querySelector('[data-testid="toast-action"]') && !document.querySelector(".toast.err")));
    // 点「打开」（演示域 open_path=no-op）：不得报错（真实面=系统默认程序拉起文件）
    await page.evaluate(() => document.querySelector('[data-testid="xfer-open"]').click());
    await page.waitForTimeout(400);
    ck.check("点「打开」无错误提示（演示域 no-op；真实面走 open_path）", await page.evaluate(() => !document.querySelector(".toast.err")));
    ck.check("点「打开」后完成卡动作仍在", await page.evaluate(() => !!document.querySelector('[data-testid="xfer-open"]')));
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    // 双击目录进入
    await page.dblclick('.sftp-row.dir[data-name="archive"]');
    await page.waitForTimeout(800);
    const c1 = await crumbs(page);
    ck.check("双击目录后面包屑加深（含 archive）", !!c1 && c1.includes("archive"), `实得「${c1}」`);

    // ── Windows 全路径上传回归（2026-10-23 实锤）：拖拽/文件选择器给 C:\ 全反斜杠
    // 路径，pathBasename 只切 "/" 时整个全路径被当文件名拼进 remote，远端落盘的
    // 文件名是 Windows 全路径。pick 桩预置 Windows 风格路径，断言远端名只取 basename。
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", {
      paths: ["C:\\Users\\demo\\Desktop\\report.docx", "/var/tmp/posix.txt"],
    }));
    await page.click("[data-testid=sftp-upload-btn]");
    await page.waitForTimeout(900);
    // 抽屉条件挂载——Escape 关过就重开（点 sb-transfer 是 toggle，先探再点）
    const drawerOpen = await page.evaluate(() => !!document.querySelector("[data-testid=queue-drawer]"));
    if (!drawerOpen) { await page.click("[data-testid=sb-transfer]"); await page.waitForTimeout(400); }
    const uploadRow = (page, needle) => page.evaluate((n) => {
      const row = [...document.querySelectorAll(".xfer-row")].find(
        (r) => r.querySelector(".xfer-dir.up") && r.textContent.includes(n));
      if (!row) return null;
      const subs = row.querySelectorAll(".xfer-sub");
      return { name: row.querySelector(".xfer-name")?.textContent ?? "", line: subs[subs.length - 1]?.textContent ?? "" };
    }, needle);
    const upWin = await uploadRow(page, "report.docx");
    const winRemote = upWin ? upWin.line.split("→").pop().trim() : "";
    ck.check("Windows 路径上传：卡片名只显示 basename",
      upWin !== null && upWin.name === "report.docx", JSON.stringify(upWin));
    ck.check("Windows 路径上传：远端名 = 浏览目录/basename（无反斜杠全路径）",
      upWin !== null && winRemote.endsWith("/report.docx") && !winRemote.includes("\\"),
      `remote=「${winRemote}」`);
    const upPosix = await uploadRow(page, "posix.txt");
    const posixRemote = upPosix ? upPosix.line.split("→").pop().trim() : "";
    ck.check("POSIX 路径上传照常（回归不伤旧路）",
      upPosix !== null && posixRemote.endsWith("/posix.txt") && !posixRemote.includes("\\"),
      `remote=「${posixRemote}」`);
    await page.evaluate(() => window.__demoInvoke?.("demo_pick_result", {}));

    // ── 冲突决策卡必须浮出 + 下载覆盖可用（2026-10-30 用户实测 mac：同文件第二次
    // 下载静默无响应——决策卡只活在传输抽屉里，抽屉关着=什么都不发生，300s 决策
    // 窗超时静默取消）。conflict-demo 名单注入预检冲突（demo 与真实核心同序：
    // 预检在数据阶段之前）。断言：抽屉自动展开 + 决策卡在场 + 计数注意色 +
    // 覆盖裁决翻完成态（下载覆盖=替换本地文件，2026-10-30 解冻）。
    await page.keyboard.press("Escape"); // 关抽屉（自动展开只对关着的抽屉触发）
    await page.waitForTimeout(300);
    await page.click("[data-testid=sftp-by-path-btn]");
    await page.waitForTimeout(250);
    await page.fill(".xfer-input input", "/tmp/conflict-demo.bin");
    await page.click(".xfer-input button");
    await page.waitForSelector('[data-testid="queue-drawer"]', { timeout: 5000 });
    ck.check("冲突待决：传输抽屉自动展开（不再静默无响应）", await page.evaluate(() => !!document.querySelector('[data-testid="queue-drawer"]')));
    ck.check("冲突待决：决策卡带跳过/覆盖/两个都要三钮", await page.evaluate(() => {
      const row = [...document.querySelectorAll(".xfer-row")].find((r) => r.textContent.includes("conflict-demo.bin"));
      return !!row && !!row.querySelector('[data-testid="cf-skip"]') && !!row.querySelector('[data-testid="cf-overwrite"]') && !!row.querySelector('[data-testid="cf-keepboth"]');
    }));
    ck.check("冲突待决：状态条传输计数带注意色（attn）", await page.evaluate(() => !!document.querySelector('[data-testid="sb-transfer"].attn')));
    await page.evaluate(() => document.querySelector('[data-testid="cf-overwrite"]').click());
    let overwritten = false;
    for (let i = 0; i < 30 && !overwritten; i++) {
      await page.waitForTimeout(300);
      overwritten = await page.evaluate(() => {
        const row = [...document.querySelectorAll(".xfer-row")].find((r) => r.textContent.includes("conflict-demo.bin"));
        return !!row && row.getAttribute("data-testid") === "xfer-done";
      });
    }
    ck.check("下载覆盖裁决后翻完成态（替换本地文件发布成功）", overwritten);
    // 第三次下载同文件：决策卡再次自动浮出——每次冲突都是新裁决，无静默复现路径
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);
    await page.fill(".xfer-input input", "/tmp/conflict-demo.bin");
    await page.click(".xfer-input button");
    await page.waitForSelector('[data-testid="queue-drawer"]', { timeout: 5000 });
    ck.check("再次下载同文件：决策卡再次自动浮出", await page.evaluate(() => {
      const row = [...document.querySelectorAll(".xfer-row")].find((r) => r.textContent.includes("conflict-demo.bin"));
      return !!row && !!row.querySelector('[data-testid="cf-overwrite"]');
    }));
    // 收尾：跳过裁决清卡（Skipped 终态），不悬挂待决卡
    await page.evaluate(() => document.querySelector('[data-testid="cf-skip"]').click());
    await page.waitForTimeout(300);
  },
};
