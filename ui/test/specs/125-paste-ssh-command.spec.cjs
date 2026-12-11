// 125 快速连接：粘贴 SSH 命令（R06 / KI-027）。
// 只解析、不执行：支持的形态填进表单；远程命令、shell 元字符、端口转发与
// ProxyCommand 等不支持的选项必须明确拒绝；-i/-J 能解析但不生效的部分要如实提示。
const openQuick = async (page) => {
  await page.locator(".welcome-actions button", { hasText: "快速连接" }).click();
  await page.waitForSelector('[data-testid="quick-connect-form"]', { timeout: 5000 });
};
const fillPaste = async (page, text) => {
  await page.fill('[data-testid="qc-paste"]', text);
  await page.click('[data-testid="qc-paste-apply"]');
  await page.waitForTimeout(120);
};
const fields = (page) => page.evaluate(() => ({
  address: document.querySelector("#qc-address")?.value,
  port: document.querySelector("#qc-port")?.value,
  username: document.querySelector("#qc-username")?.value,
  msg: document.querySelector("#qc-paste-msg")?.textContent ?? "",
}));

module.exports = {
  title: "快速连接：粘贴 SSH 命令只解析不执行，危险/不支持输入明确拒绝",
  async run({ page, ck }) {
    await openQuick(page);

    // ── 支持：ssh -p 2222 user@host ──
    await fillPaste(page, "ssh -p 2222 ops@10.0.0.99");
    let f = await fields(page);
    ck.check("ssh -p 2222 user@host 填入地址/端口/用户名",
      f.address === "10.0.0.99" && f.port === "2222" && f.username === "ops", JSON.stringify(f));
    ck.check("成功后显示已填入提示", f.msg.includes("已填入"), f.msg);

    // ── 支持：ssh://user@[IPv6]:port ──
    await fillPaste(page, "ssh://ops@[2001:db8::1]:2200");
    f = await fields(page);
    ck.check("ssh:// IPv6 地址去掉方括号、端口正确",
      f.address === "2001:db8::1" && f.port === "2200" && f.username === "ops", JSON.stringify(f));

    // ── 能解析但不生效：-i / -J 必须如实提示 ──
    await fillPaste(page, "ssh -i ~/.ssh/id_ed25519 ops@example.com");
    f = await fields(page);
    ck.check("-i 仍填目标地址，但提示私钥未自动使用",
      f.address === "example.com" && f.username === "ops" && f.msg.includes("私钥"), JSON.stringify(f));

    await fillPaste(page, "ssh -J jump@bastion ops@example.com");
    f = await fields(page);
    ck.check("-J 提示快速连接不支持跳板", f.msg.includes("跳板"), f.msg);

    // ── 拒绝：远程命令不改表单 ──
    const before = await fields(page);
    await fillPaste(page, "ssh ops@example.com uptime");
    f = await fields(page);
    ck.check("远程命令被拒且表单保持原值",
      f.msg.includes("远程命令") && f.address === before.address && f.username === before.username,
      JSON.stringify({ before, after: f }));

    // ── 拒绝：shell 元字符 / ProxyCommand ──
    await fillPaste(page, "ssh ops@example.com; rm -rf /");
    f = await fields(page);
    ck.check("shell 元字符被拒", f.msg.includes("shell 字符"), f.msg);

    await fillPaste(page, "ssh -o ProxyCommand=evil ops@example.com");
    f = await fields(page);
    ck.check("-o/ProxyCommand 被明确拒绝", f.msg.includes("不支持的选项"), f.msg);

    // ── 回车即填入（不必点按钮）──
    await page.fill('[data-testid="qc-paste"]', "ssh -l root ops@10.1.1.1");
    await page.press('[data-testid="qc-paste"]', "Enter");
    await page.waitForTimeout(120);
    f = await fields(page);
    ck.check("命令框回车同样填入（用户名以 -l 为准）",
      f.address === "10.1.1.1" && f.port === "22" && f.username === "root", JSON.stringify(f));

    await page.click('[data-testid="quick-connect-cancel"]');
  },
};
