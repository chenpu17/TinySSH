module.exports = {
  title: "已有远端连接时仅提供未恢复的现场，保留不同持久任务与多标签",
  async run({page, ck}) {
    await page.evaluate(() => {
      const saved_at = new Date().toISOString();
      const entry = { host_id:"h-prod1", saved_at, checkpoint:{
        cols:80, rows:24, buffers:[{ lines:[] }, { lines:[] }], active_buffer:0,
        cursor:{x:0,y:0,visible:true,style:"block"}, modes:{autowrap:true}, title:null
      }};
      localStorage.setItem("ui.v2.restore", JSON.stringify([
        entry, {...entry, tab_name:"同主机第二个终端"},
        {...entry, persistent:["a","1"]}, {...entry, persistent:["b","2"]},
        {...entry, host_id:"deleted-host"}
      ]));
    });
    await page.reload({waitUntil:"networkidle"});
    const action = page.getByTestId("host-restore-workspace");
    await action.waitFor({timeout:5000});
    ck.check("同主机已有普通连接只抵扣一个普通现场，跳过已删除主机", (await action.innerText()).includes("3"));
    ck.eq("提示本身不创建连接", await page.evaluate(async () => (await window.__demoInvoke("list_sessions")).length), 2);
  }
};
