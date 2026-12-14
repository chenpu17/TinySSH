module.exports = {
  title: "按主机恢复跨主机组、键盘目标和同机历史",
  async run({ page, ck }) {
    page.setDefaultTimeout(9000);
    const panel = (host_id, title) => ({host_id, title, tmux:null, panes:[], layout:null, zoom:null, focus:null, shell:null});
    const ws = {
      schema_version:1, chrome:"dark", hostbar:null, terminal:null, transfers:null,
      tabs: {v:1, saved_at:Date.now(), active:0, tabs:[
        {tab_id:"split-test", title:null, split:{dir:"lr", frac:0.6, maximized:null, focus:"second"},
          panels:[panel("h-prod1","部署"),panel("local","本机日志")]},
        {tab_id:"ssh-one",title:"运维",split:null,panels:[panel("h-prod1","运维")]},
        {tab_id:"ssh-two",title:"观察",split:null,panels:[panel("h-prod1","观察")]},
      ]}
    };
    await page.addInitScript(archive => {
      localStorage.setItem("ui.hostTabs","1");
      localStorage.setItem("ui.hostTabVisits",JSON.stringify([{host:"h-prod1", tab:"ssh-one"}]));
      localStorage.setItem("ui.v2.workspace", JSON.stringify(archive));
    }, ws);
    await page.reload({waitUntil:"networkidle"});
    await page.evaluate(async () => {
      for (const s of await window.__demoInvoke("list_sessions")) await window.__demoInvoke("close_session",{sid:s.id});
    });
    await page.getByTestId("reconnect-last").click();
    await page.locator(".pane-right.pane-focused").waitFor();
    const host = () => page.getByTestId("host-context").innerText();
    const open = name => page.locator(".host-card-main").filter({hasText:name}).first().click();
    const group = () => page.locator(".tab-pane").getAttribute("data-gid");
    const sid = await page.locator(".pane-right").getAttribute("data-sid");
    const gid = await group();
    ck.eq("恢复时选中归档焦点所在主机", await host(), "本机");
    ck.eq("本机只出现一份分屏组", await page.locator(".tab").count(), 1);
    await open("prod-1");
    ck.eq("自动挂载不改写远端主机上次主动访问", await page.locator(".tab-active .tab-label").innerText(), "运维");
    ck.eq("另一侧标签仍指向同一个组", await group(), gid);
    const source = await page.locator(".tab").filter({hasText:"观察"}).locator(".tab-label").boundingBox();
    const first = await page.locator(".tab-pane").boundingBox();
    await page.mouse.move(source.x+source.width/2,source.y+source.height/2);
    await page.mouse.down();
    await page.mouse.move(first.x+5, first.y+first.height/2, {steps:12});
    await page.mouse.up();
    await page.locator(".tab").first().filter({hasText:"观察"}).waitFor();
    await open("本机");
    await page.locator(".pane-right.pane-focused").waitFor();
    ck.eq("拖动后回访仍是原本机终端", await page.locator(".pane-focused").getAttribute("data-sid"), sid);
    ck.eq("恢复和重排不复制连接", await page.evaluate(async () => (await window.__demoInvoke("list_sessions")).length), 4);
  }
};
