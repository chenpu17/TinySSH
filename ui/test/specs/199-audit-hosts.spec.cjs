module.exports = {
  title:"同机多账号与主机认证轮换",
  async run({page,ck}) {
    page.setDefaultTimeout(5000);
    const field = id => page.locator("#ah-"+id);
    await page.click('.hostbar button[title="添加主机"]');
    await field("name").fill("audit-deploy");
    await field("address").fill("10.0.0.11");
    await field("username").fill("ops");
    await field("auth-mode").selectOption("agent");
    const save = page.getByRole("button",{name:"仅保存",exact:true});
    await save.click();
    await field("error").waitFor();
    ck.check("相同账户和跳板阻止重复建档", (await field("error").innerText()).includes("prod-1"));
    await field("username").fill("deploy");
    await save.click();
    const card = page.locator(".host-card").filter({hasText:"audit-deploy"}).first();
    await card.waitFor();
    const read = () => page.evaluate(async () => (await window.__demoInvoke("list_hosts")).find(h => h.name === "audit-deploy"));
    const before = await read();
    ck.eq("同机第二个账号",before.username,"deploy");
    await card.click({button:"right"});
    await page.locator(".ctx-menu [role=menuitem]").filter({hasText:"编辑"}).first().click();
    ck.eq("编辑展示真实认证方式",await field("auth-mode").inputValue(),"agent");
    await field("auth-mode").selectOption("password");
    await field("password").fill("test-only");
    await page.getByRole("button",{name:"保存修改",exact:true}).click();
    await field("name").waitFor({state:"hidden"});
    const after=await read();
    ck.check("认证更新保留主机 ID",after.id===before.id && after.auth_type==="Password");
  }
};
