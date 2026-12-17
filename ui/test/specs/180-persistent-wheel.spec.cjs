// Codex 0.177.4 的启动序列。用真实 xterm 和滚轮事件检查最终字节，
// 防止仅验证 modes 而漏掉备用屏的方向键回退。
module.exports = {
  title: "常驻 Codex 热续流、快照与备用屏滚轮",
  globalTabs: true,
  async run({ page, ck }) {
    page.setDefaultTimeout(6500);
    await page.locator('.tab[data-sid="s-demo-0001"]').click();
    await page.getByTestId("tabs-by-host").click();
    await page.getByTestId("persistent-enable-btn").click();
    await page.getByTestId("persistent-name").fill("Codex-wheel");
    await page.locator(".pi-actions .sc-send-btn").click();
    await page.getByTestId("host-persistent-session").filter({ hasText: "Codex-wheel" }).waitFor();
    const sid = await page.locator(".tab-active").getAttribute("data-sid");
    await page.waitForFunction(id => window.__t_terms.get(id)?.element?.offsetHeight, sid);
    const point = await page.evaluate(id => {
      const term = window.__t_terms.get(id);
      const box = term.element.querySelector(".xterm-screen").getBoundingClientRect();
      window.wheelLog = [];
      term.onData(d => window.wheelLog.push(d));
      term.focus();
      return [box.x + box.width / 2, box.y + box.height / 2];
    }, sid);
    await page.mouse.move(...point);
    const write = data => page.evaluate(({id, data}) =>
      new Promise(done => window.__t_terms.get(id).write(data, done)), {id: sid, data});
    const read = () => page.evaluate(() => window.wheelLog.splice(0).join(""));
    const wheel = async (rounds = 1) => {
      await read();
      for (let i = 0; i < rounds * 2; i++) {
        const dy = i % 2 ? 80 : -80;
        await page.mouse.wheel(0, dy);
        await page.waitForTimeout(95);
      }
      return read();
    };
    const mouse = async label => {
      const data = await wheel(10);
      ck.check(label, (data.match(/\x1b\[<64;\d+;\d+M/g) ?? []).length === 10 && (data.match(/\x1b\[<65;\d+;\d+M/g) ?? []).length === 10
        && !/\x1b(?:O|\[)[AB]/.test(data), JSON.stringify(data));
    };
    await write("\x1b[?2004h\x1b[?1004h\x1b[?1049h\x1b[?1007l\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h");
    await mouse("正常启动后发送上下滚轮");
    await page.evaluate(id => window.__demoInvoke("demo_drop_session", {sid: id, recoverOnAttempt: 1}), sid);
    await page.waitForFunction(async id => (await window.__demoInvoke("list_sessions", {}))
      .some(s => s.id === id && s.persistent && s.state === "Reconfirming"), sid);
    await mouse("常驻热续流后滚轮不变成历史输入");
    await write("\x1b[?1003l\x1b[?1007$p");
    ck.eq("Codex 可查询关闭的备用屏滚动模式", await read(), "\x1b[?1007;2$y");
    ck.eq("暂时关闭鼠标时不发送方向键", await wheel(), "");
    await page.evaluate(id => window.__t_terms.get(id).focus(), sid);
    await read();
    await page.keyboard.press("ArrowUp");
    ck.eq("实体方向键不受影响", await read(), "\x1b[A");
    await write("\x1b[?1007h");
    ck.eq("重新启用后保留其他 TUI 的默认滚动", await wheel(), "\x1b[A\x1b[B");
    await write("\x1b[?1007l\x1bc\x1b[?1049h");
    ck.eq("完整重置后恢复默认", await wheel(), "\x1b[A\x1b[B");
    for (const mode of [1000, 1002, 1003]) {
      await write("\x1bc\x1b[?1049h\x1b[?" + mode + "h\x1b[?1004h\x1b[?1006h\x1b[?1007l\x1b[?2004h");
      await mouse("快照恢复鼠标协议 " + mode);
    }
    await write("\x1bc");
    await page.evaluate(async id => {
      const { applyCheckpoint } = await import("/src/terminal/checkpoint.ts");
      const term = window.__t_terms.get(id);
      const grid = { lines: Array.from({length: term.rows}, () => []) };
      await new Promise(done => applyCheckpoint(term, {
        cols: term.cols, rows: term.rows, active_buffer: 1, buffers: [grid, grid],
        cursor: {x: 0, y: 0, visible: true, style: "block"},
        modes: {autowrap: true, application_cursor: false, bracketed_paste: true, origin_mode: false,
          mouse: {protocol: 1003, sgr: true, alternate_scroll: false}},
      }, done));
    }, sid);
    await mouse("退出客户端后重新接回常驻会话，检查点保留滚轮协议");
    await write("\x1b[?1003l");
    ck.eq("检查点仍保留禁用滚轮转按键的状态", await wheel(), "");
    await write("\x1b[?1049l");
    ck.eq("退出回到 Shell 后无滚轮输入", await wheel(), "");
  },
};
