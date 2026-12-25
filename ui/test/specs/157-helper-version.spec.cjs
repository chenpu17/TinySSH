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
        window.restartCalls = [];
        window.usageCalls = 0;
        window.remoteRows = [];
        export async function invoke(cmd,args) {
          if (cmd==="list_remote_sessions") {
            const [,rows]=await original(cmd,args);
            return [window.runtime??null, window.remoteRows.length ? window.remoteRows : rows, true];
          }
          if (cmd==="persistent_daemon_usage") {
            window.usageCalls++;
            if (window.noUsage) throw new Error("no proc");
            return {cpu_percent: 102.5, rss_kib: 3584};
          }
          if (cmd==="probe_persistent_host") {
            const ver = window.versionState === "current" ? ${JSON.stringify(version)} : "2.0.0-beta.1";
            return {...await original(cmd,args),installed:true,version_state:window.versionState,
              installed_version:"tinyssh-sessiond " + ver + " protocol=2 range=2..=2"};
          }
          if (cmd==="install_persistent_daemon") window.installCalls.push(args);
          if (cmd==="restart_persistent_daemon") {
            window.restartCalls.push(args);
            if (!args?.force && window.raceActiveOnce) {
              window.raceActiveOnce = false;
              return {restarted:false, active_sessions:1, running_version:window.runtime??null};
            }
            if (!args?.force && window.remoteRows.length > 0) {
              return {restarted:false, active_sessions:window.remoteRows.length, running_version:window.runtime??null};
            }
            window.remoteRows = [];
            window.runtime = ${JSON.stringify(version)};
            return {restarted:true, active_sessions:0, running_version:window.runtime};
          }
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
    // 场景 A：远端有运行中持久会话时，升级保留旧进程并提供「重启助手以生效」与二次确认
    await page.evaluate(() => {
      window.remoteRows = [{
        host_id: "h-prod1",
        session_id: "11111111111111111111111111111111",
        session_epoch: "22222222222222222222222222222222",
        name: "build-job",
        cols: 120,
        rows: 34,
        last_seen_ms: Date.now(),
      }];
    });
    await page.locator(".pi-directory-head button").click();
    await page.locator(".pi-row").filter({hasText:"build-job"}).waitFor();
    await page.locator(".pi-offline-toggle").click();
    await id("persistent-bundle-dir-input").fill("/tmp/verified");
    await id("helper-update").click();
    await id("persistent-install-status").filter({hasText:"运行中会话"}).waitFor();
    await id("helper-pending").waitFor();
    await id("helper-restart").waitFor();
    ck.check("有会话升级保留旧进程，分别显示刚部署和仍在运行的版本", (await id("helper-runtime").innerText()).includes("2.0.0-beta.1") &&
      (await id("helper-version").innerText()).includes(version) &&
      await id("helper-version").evaluate(el=>el.scrollWidth<=el.clientWidth));
    await id("helper-restart").click();
    await id("helper-restart-confirm").waitFor();
    ck.check("二次确认框自动聚焦取消按钮且危险按钮使用设计系统 ghost-danger 红色",
      await page.evaluate(() => {
        const cancel = document.querySelector('[data-testid="helper-restart-cancel"]');
        const danger = document.querySelector('[data-testid="helper-restart-force"]');
        if (!cancel || !danger) return false;
        const cs = getComputedStyle(danger);
        const rootDanger = getComputedStyle(document.documentElement).getPropertyValue("--danger").trim();
        return document.activeElement === cancel && danger.classList.contains("ghost-danger") &&
          cs.color !== getComputedStyle(cancel).color && rootDanger.length > 0;
      }));
    await id("helper-restart-cancel").click();
    await id("helper-restart-confirm").waitFor({state:"hidden"});
    ck.check("取消二次确认后焦点回到重启按钮",
      await page.evaluate(() => document.activeElement === document.querySelector('[data-testid="helper-restart"]')));
    await id("helper-restart").click();
    await id("helper-restart-confirm").waitFor();
    await id("helper-restart-force").click();
    await id("helper-runtime").filter({hasText:version}).waitFor();
    ck.eq("手动强制重启后提示消失",await id("helper-pending").count(),0);
    ck.eq("重启调用记录（先非强制探测、再用户确认强制重启）",await page.evaluate(()=>JSON.stringify(window.restartCalls)),
      JSON.stringify([{sid:"s-demo-0001",force:false},{sid:"s-demo-0001",force:true}]));
    ck.eq("一次明确授权，使用指定离线包",await page.evaluate(()=>JSON.stringify(window.installCalls)),
      JSON.stringify([{sid:"s-demo-0001",bundleDir:"/tmp/verified"}]));
    ck.check("升级后不再提示，不启动或切换会话",!await id("helper-update").count() &&
      await page.locator(".tab").count()===2 && await page.locator(".tab-active").getAttribute("data-sid")==="s-demo-0001");
    await page.keyboard.press("Escape");
    await id("persistent-install-card").waitFor({state:"hidden"});

    // 场景 B：远端无运行中持久会话时，升级自动秒切到新版本
    await page.evaluate(() => { window.runtime = "2.0.0-beta.1"; window.remoteRows = []; window.restartCalls = []; });
    await open("older");
    await id("helper-runtime").filter({hasText:"2.0.0-beta.1"}).waitFor();
    await id("helper-update").click();
    await id("persistent-install-status").filter({hasText:"已重启助手立即生效"}).waitFor();
    await id("helper-runtime").filter({hasText:version}).waitFor();
    ck.eq("零会话升级自动秒切，无待生效提示",await id("helper-pending").count(),0);
    ck.eq("零会话升级仅走非强制重启",await page.evaluate(()=>JSON.stringify(window.restartCalls)),
      JSON.stringify([{sid:"s-demo-0001",force:false}]));
    await page.keyboard.press("Escape");
    await id("persistent-install-card").waitFor({state:"hidden"});

    // 场景 C：无版本号旧助手（running=null）有运行中会话升级后仍显示待重启提示与按钮
    await page.evaluate(() => {
      window.runtime = null;
      window.restartCalls = [];
      window.remoteRows = [{
        host_id: "h-prod1",
        session_id: "33333333333333333333333333333333",
        session_epoch: "44444444444444444444444444444444",
        name: "legacy-job",
        cols: 120,
        rows: 34,
        last_seen_ms: Date.now(),
      }];
    });
    await open("older");
    await id("helper-runtime").filter({hasText:"运行版本未知"}).waitFor();
    await id("helper-update").click();
    await id("persistent-install-status").filter({hasText:"运行中会话"}).waitFor();
    await id("helper-pending").waitFor();
    await id("helper-restart").waitFor();
    ck.check("旧助手 running=null 有会话升级后仍暴露待重启提示与重启按钮",
      await id("helper-pending").isVisible() && await id("helper-restart").isVisible());
    await page.keyboard.press("Escape");
    await id("persistent-install-card").waitFor({state:"hidden"});

    // 场景 D：版本不一致且 0 运行中会话时，直接点击「重启助手以生效」无需二次确认；竞态返回活跃会话时兜底弹确认
    await page.evaluate(() => {
      window.runtime = "2.0.0-beta.1";
      window.remoteRows = [];
      window.restartCalls = [];
      window.raceActiveOnce = true;
    });
    await open("current");
    await id("helper-runtime").filter({hasText:"2.0.0-beta.1"}).waitFor();
    await id("helper-restart").waitFor();
    await id("helper-restart").click();
    await id("helper-restart-confirm").waitFor();
    ck.check("本地 0 会话但远端竞态新建会话时，安全兜底弹出二次确认",
      (await id("helper-restart-confirm").innerText()).includes("1"));
    await id("helper-restart-cancel").click();
    await id("helper-restart-confirm").waitFor({state:"hidden"});
    await id("helper-restart").click();
    await id("helper-runtime").filter({hasText:version}).waitFor();
    ck.eq("零会话手动点击重启直接生效且不弹确认",await id("helper-restart-confirm").count(),0);
    await page.keyboard.press("Escape");
    await id("persistent-install-card").waitFor({state:"hidden"});
    const closed=await page.evaluate(()=>window.usageCalls);
    await page.waitForTimeout(650);
    ck.eq("关闭后不再采样",await page.evaluate(()=>window.usageCalls),closed);
  }
};
