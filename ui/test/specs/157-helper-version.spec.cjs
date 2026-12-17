const path = require("node:path");
const {version} = require("../../package.json");
module.exports = {
  title:"标题栏版本与远端助手授权更新",
  async run({page,ck}) {
    page.setDefaultTimeout(4500);
    await page.route(/\/src\/demo\.ts(?:\?.*)?$/, async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("original")) return route.continue();
      url.searchParams.set("original","1");
      const src = JSON.stringify(url.href);
      await route.fulfill({contentType:"application/javascript",body:`
        export * from ${src};
        import {invoke as original} from ${src};
        window.installCalls = [];
        window.usageCalls = 0;
        export async function invoke(cmd,args) {
          if (cmd==="list_remote_sessions") {
            const [,rows]=await original(cmd,args);
            return [window.runtime??null,rows];
          }
          if (cmd==="persistent_daemon_usage") {
            window.usageCalls++;
            if (window.noUsage) throw new Error("no proc");
            return {cpu_percent: 102.5, rss_kib: 3584};
          }
          if (cmd==="probe_persistent_host") {
            return {...await original(cmd,args),installed:true,version_state:window.versionState,
              installed_version:"tinyssh-sessiond 2.0.0-beta.1 protocol=2 range=2..=2"};
          }
          if (cmd==="install_persistent_daemon") window.installCalls.push(args);
          return original(cmd,args);
        }`});
    });
    await page.reload({waitUntil:"networkidle"});
    const id=name=>page.getByTestId(name);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    for (const width of [1360,960]) {
      await page.setViewportSize({width,height:600});
      await page.evaluate(()=>document.documentElement.style.setProperty("--ui-font-scale","1.25"));
      await page.waitForTimeout(220);
      const ver = page.locator(".tb-left .ver-tag");
      ck.check(width+" 标题栏应用名旁显示完整版本",await ver.innerText()==="v"+version && await ver.evaluate(el=>{
        const box=s=>document.querySelector(s).getBoundingClientRect();
        const b=el.getBoundingClientRect();
        return b.width>0 && b.left>=box(".app-title").right && b.right<=box(".tabbar-row").left &&
          box(".tabbar-row").right<=innerWidth && box(".tab-active").width>50;
      }));
    }
    const open = async state => {
      await page.evaluate(state=>{window.versionState=state;},state);
      await id("persistent-enable-btn").click();
      await id("helper-version").waitFor();
    };
    for (const state of ["unknown","newer","current","incompatible"]) {
      await open(state);
      ck.eq(state+" 不提供更新",await id("helper-update").count(),0);
      await page.keyboard.press("Escape");
    }
    await open("older");
    await id("helper-runtime").filter({hasText:"运行版本未知"}).waitFor();
    ck.eq("旧助手不猜测升级状态",await id("helper-pending").count(),0);
    await page.evaluate(()=>{window.runtime="2.0.0-beta.1"});
    await page.locator(".pi-directory-head button").click();
    await id("helper-runtime").filter({hasText:"2.0.0-beta.1"}).waitFor();
    ck.eq("已部署和运行版本相同",await id("helper-pending").count(),0);
    ck.check("旧版和更新目标均可见",(await id("helper-version").innerText()).includes("2.0.0-beta.1") &&
      (await id("helper-update").innerText()).includes(version));
    ck.eq("打开面板不更新",await page.evaluate(()=>window.installCalls.length),0);
    const usage = id("helper-usage");
    await usage.filter({hasText:"102.5%"}).waitFor();
    ck.check("助手单核 CPU 和 RSS 可读，架构收进详情", (await usage.innerText()).includes("3.5 MiB") &&
      !(await usage.innerText()).includes("musl") && (await usage.getAttribute("title")).includes("musl") &&
      await usage.evaluate(el => el.scrollWidth <= el.clientWidth && el.parentElement.scrollWidth <= el.parentElement.clientWidth));
    if (process.env.TINYSSH_UI_SHOTS) await page.screenshot({path:path.join(process.env.TINYSSH_UI_SHOTS,"versions.png")});
    const calls = await page.evaluate(() => { window.noUsage=true; return window.usageCalls; });
    await page.locator(".pi-directory-head button").click();
    await usage.filter({hasText:"暂不可用"}).waitFor();
    ck.eq("刷新只取一次样，失败不残留上次读数", await page.evaluate(()=>window.usageCalls), calls+1);
    ck.check("权限不足不影响会话和更新", !(await usage.innerText()).includes("%") &&
      await id("persistent-directory").isVisible() && await id("helper-update").isEnabled());
    await page.locator(".pi-offline-toggle").click();
    await id("persistent-bundle-dir-input").fill("/tmp/verified");
    await id("helper-update").click();
    await id("persistent-install-status").filter({hasText:"下次启动生效"}).waitFor();
    await id("helper-pending").waitFor();
    ck.check("升级保留旧进程，分别显示刚部署和仍在运行的版本", (await id("helper-runtime").innerText()).includes("2.0.0-beta.1") &&
      (await id("helper-version").innerText()).includes(version) &&
      await id("helper-version").evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.evaluate(v=>{window.runtime=v},version);
    await page.locator(".pi-directory-head button").click();
    await id("helper-runtime").filter({hasText:version}).waitFor();
    ck.eq("重启后提示消失",await id("helper-pending").count(),0);
    ck.eq("一次明确授权，使用指定离线包",await page.evaluate(()=>JSON.stringify(window.installCalls)),
      JSON.stringify([{sid:"s-demo-0001",bundleDir:"/tmp/verified"}]));
    ck.check("升级后不再提示，不启动或切换会话",!await id("helper-update").count() &&
      await page.locator(".tab").count()===2 && await page.locator(".tab-active").getAttribute("data-sid")==="s-demo-0001");
    await page.keyboard.press("Escape");
    await id("persistent-install-card").waitFor({state:"hidden"});
    const closed=await page.evaluate(()=>window.usageCalls);
    await page.waitForTimeout(650);
    ck.eq("关闭后不再采样",await page.evaluate(()=>window.usageCalls),closed);
  }
};
