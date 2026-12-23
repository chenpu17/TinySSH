module.exports = {
  globalTabs: true,
  title: "主机折叠、筛选范围与会话保留",
  async run({page, ck}) {
    page.setDefaultTimeout(5500);
    const id = name => page.getByTestId(name);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await id("tabs-by-host").click();
    const card = name => page.locator(".host-card").filter({has: page.locator(".host-name", {hasText:name})}).first();
    const prod = card("prod-1");
    const fold = prod.getByTestId("host-fold");
    const all = id("host-fold-all");
    const shot = async name => {
      if (process.env.TINYSSH_UI_SHOTS) await page.locator(".hostbar").screenshot({path:process.env.TINYSSH_UI_SHOTS+"/"+name+".png",animations:"disabled"});
    };
    await id("persistent-enable-btn").click();
    await id("persistent-name").fill("项目构建");
    await page.locator(".pi-actions .sc-send-btn").click();
    const task = id("host-persistent-session").filter({hasText:"项目构建"});
    await task.waitFor();
    const active = () => page.locator(".tab-active").getAttribute("data-sid");
    const sid = await active();
    const sessions = () => page.evaluate(async () => (await window.__demoInvoke("list_sessions",{})).map(s => s.id).join(","));
    const before = await sessions();
    const ordinary = id("host-terminal").filter({hasText:"终端 1"}).and(page.locator('[data-sid="s-demo-0001"]'));
    ck.eq("持久标签不重复进入普通会话", await id("host-terminal").count(), 2);
    await ordinary.click();
    await page.locator('.tab-active[data-sid="s-demo-0001"]').waitFor();
    await task.click();
    await page.locator('.tab-active[data-sid="'+sid+'"]').waitFor();
    ck.eq("普通与持久分组来回切换不新建连接", await sessions(), before);
    await fold.click();
    ck.eq("收起隐藏整棵会话树", await task.count() + await ordinary.count(), 0);
    ck.eq("收起不改变当前终端", await active(), sid);
    await fold.click();
    await task.waitFor();
    ck.eq("展开仍是原会话", await sessions(), before);
    await all.click();
    ck.eq("批量收起所有远程主机", await page.locator(".host-card[data-expanded=true]").count(), 0);
    ck.eq("本机没有折叠入口", await id("local-host-section").getByTestId("host-fold").count(), 0);
    await prod.focus();
    await prod.press("ArrowRight");
    await task.waitFor();
    await page.mouse.move(500,200);
    await shot("one");
    await prod.press("ArrowLeft");
    ck.eq("方向键只收起主机",await active(),sid);
    await page.setViewportSize({width:960,height:600});
    await page.evaluate(() => document.documentElement.style.setProperty("--ui-font-scale","1.25"));
    await prod.hover();
    ck.check("小窗大字下主机名和三个操作互不遮挡",await prod.evaluate(el=>{
      const boxes=[".host-name",".host-more-btn",".host-connect-btn",".host-fold"].map(s=>el.querySelector(s).getBoundingClientRect());
      return boxes.every((b,i)=> b.width>=20 && (!i || boxes[i-1].right<=b.left+1));
    }));
    await shot("fold");
    await page.locator(".hb-search input").fill("prod");
    await page.waitForFunction(()=> document.querySelectorAll(".host-fold").length===2);
    await all.click();
    await page.locator(".hb-search input").press("Escape");
    await card("staging-1").waitFor();
    ck.eq("清除筛选后其他主机仍然收起",await card("staging-1").getByTestId("host-fold").getAttribute("aria-expanded"),"false");
    await page.reload({waitUntil:"networkidle"});
    ck.eq("重载记住展开",await fold.getAttribute("aria-expanded"),"true");
    ck.eq("重载记住收起",await card("staging-1").getByTestId("host-fold").getAttribute("aria-expanded"),"false");
    await page.evaluate(async () => {
      for (let i = 0; i < 8; i++) await window.__demoInvoke("upsert_host", {host: {
        id:null, name:"region-"+i, address:"192.0.2."+(i+1), port:22, username:"ops",
      }});
    });
    await card("region-7").waitFor();
    ck.eq("大量主机默认收起非当前行",await card("region-7").getByTestId("host-fold").getAttribute("aria-expanded"),"false");
    ck.eq("主机数量变化保留手动展开",await fold.getAttribute("aria-expanded"),"true");
  },
};
