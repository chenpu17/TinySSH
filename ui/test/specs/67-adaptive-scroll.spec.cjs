// 67 KI-004：终端滚动平滑度自适应 + 鼠标上报滚轮节流。
// 精确触摸板给像素级连续小 delta，xterm 100ms 补间会逐事件重启、落后手指；
// 经典滚轮保留补间更顺。这里直接加载 dev 模块测量 installAdaptiveSmoothScroll
// 的档位切换，不依赖真实触摸板/SSH 会话。
// 滚轮部分覆盖：伪 core 验证排队/保序/卸载恢复/匀速与丢旧保新/运行中改档；
// 「跟随刷新率」实测间隔夹取；真实 xterm 开启 SGR 上报后同一任务连发 30 次滚轮，
// 只能匀速排空队列上限内的报文。

const connectHost = async (page, name) => {
  const card = await page.$(`.host-card:has(.host-name:text-is("${name}"))`);
  if (!card) throw new Error(`主机卡不在场：${name}`);
  await card.hover();
  await page.waitForTimeout(250);
  await (await card.$('button[title^="连接"]')).click();
  await page.waitForTimeout(1600);
};

module.exports = {
  title: "终端滚动：触摸板直跟/滚轮补间 + 鼠标上报滚轮节流",
  async run({ page, ck }) {
    const r = await page.evaluate(async () => {
      const mod = await import("/src/terminal/scroll.ts");
      const el = document.createElement("div");
      document.body.appendChild(el);
      const term = { options: { smoothScrollDuration: 100 } };
      const off = mod.installAdaptiveSmoothScroll(term, el, 100);
      const wheel = (deltaY, deltaMode = WheelEvent.DOM_DELTA_PIXEL) =>
        el.dispatchEvent(
          new WheelEvent("wheel", { deltaY, deltaMode, bubbles: true, cancelable: true }),
        );

      const out = {};
      wheel(3);
      out.fine = term.options.smoothScrollDuration;
      wheel(100);
      out.coarse = term.options.smoothScrollDuration;
      wheel(3);
      out.fineAgain = term.options.smoothScrollDuration;
      // 先切回补间档，再卸载监听：后续小 delta 不得再改写选项
      wheel(100);
      off();
      wheel(3);
      out.afterOff = term.options.smoothScrollDuration;
      el.remove();
      return out;
    });
    ck.eq("触摸板小像素 delta → 0（1:1 直跟）", r.fine, 0);
    ck.eq("经典滚轮 delta 100 → 保留 100ms 补间", r.coarse, 100);
    ck.eq("再次触摸板 → 回到 0", r.fineAgain, 0);
    ck.eq("卸载监听后不再改写选项", r.afterOff, 100);

    // ── 节流：伪 core 验证排队/保序语义 ──
    const batch = await page.evaluate(async () => {
      const mod = await import("/src/terminal/wheel-batch.ts");
      const data = [];
      const core = {
        coreService: { triggerDataEvent(d) { data.push(d); } },
        coreMouseService: {
          calls: 0,
          triggerMouseEvent(e) {
            this.calls++;
            core.coreService.triggerDataEvent(`R${this.calls}`, true);
            return true;
          },
        },
      };
      const off = mod.installWheelBatch({ _core: core });
      const ev = (button, action) => ({ button, action, col: 0, row: 0 });
      core.coreMouseService.triggerMouseEvent(ev(4, 0)); // 滚轮上
      core.coreMouseService.triggerMouseEvent(ev(4, 0));
      core.coreMouseService.triggerMouseEvent(ev(4, 1)); // 滚轮下
      const beforeFlush = data.slice();
      core.coreMouseService.triggerMouseEvent(ev(0, 1)); // 左键：不得排队
      const afterClick = data.slice();
      await new Promise((resolve) => setTimeout(resolve, 60));
      const afterFlush = data.slice();
      off();
      core.coreMouseService.triggerMouseEvent(ev(4, 0));
      await new Promise((resolve) => setTimeout(resolve, 60));
      const afterOff = data.slice();
      return { beforeFlush, afterClick, afterFlush, afterOff };
    });
    ck.eq("滚轮报文先排队、不同步发出", JSON.stringify(batch.beforeFlush), "[]");
    ck.eq("非滚轮事件先冲刷排队滚轮再透传（保序）",
      JSON.stringify(batch.afterClick), JSON.stringify(["R1R2R3", "R4"]));
    ck.eq("冲刷后不再重复发送排队滚轮",
      JSON.stringify(batch.afterFlush), JSON.stringify(["R1R2R3", "R4"]));
    ck.eq("卸载后滚轮恢复逐条发出",
      JSON.stringify(batch.afterOff), JSON.stringify(["R1R2R3", "R4", "R5"]));

    // ── 节流：xterm 6.1 的浏览器 MouseService 私有触发器 ──
    const modern = await page.evaluate(async () => {
      const mod = await import("/src/terminal/wheel-batch.ts");
      const data = [];
      const core = {
        coreService: { triggerDataEvent(d) { data.push(d); } },
        _mouseService: {
          calls: 0,
          _triggerMouseEvent(e) {
            this.calls++;
            core.coreService.triggerDataEvent(`M${this.calls}`, true);
            return true;
          },
        },
      };
      const original = core._mouseService._triggerMouseEvent;
      const off = mod.installWheelBatch({ _core: core }, { intervalMs: 0 });
      core._mouseService._triggerMouseEvent({ button: 4, action: 0, col: 0, row: 0 });
      const queued = data.slice();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const sent = data.slice();
      off();
      return { queued, sent, restored: core._mouseService._triggerMouseEvent === original };
    });
    ck.eq("xterm 6.1 MouseService 滚轮先排队", JSON.stringify(modern.queued), "[]");
    ck.eq("xterm 6.1 MouseService 滚轮可正常发出", JSON.stringify(modern.sent), JSON.stringify(["M1"]));
    ck.eq("xterm 6.1 MouseService 卸载后恢复原方法", modern.restored, true);

    // ── 节流：用户输入必须排在排队滚轮之后（滚完马上打字不得乱序） ──
    const order = await page.evaluate(async () => {
      const mod = await import("/src/terminal/wheel-batch.ts");
      const data = [];
      const core = {
        coreService: { triggerDataEvent(d) { data.push(d); } },
        coreMouseService: {
          calls: 0,
          triggerMouseEvent(e) {
            this.calls++;
            core.coreService.triggerDataEvent(`W${this.calls}`, true);
            return true;
          },
        },
      };
      const off = mod.installWheelBatch({ _core: core });
      const ev = (button, action) => ({ button, action, col: 0, row: 0 });
      core.coreMouseService.triggerMouseEvent(ev(4, 0));
      core.coreMouseService.triggerMouseEvent(ev(4, 0));
      const queued = data.slice();
      core.coreService.triggerDataEvent("K", true); // 窗口内用户键入
      const afterKey = data.slice();
      await new Promise((resolve) => setTimeout(resolve, 60));
      const afterWait = data.slice();
      off();
      return { queued, afterKey, afterWait };
    });
    ck.eq("滚轮先排队、不同步发出",
      JSON.stringify(order.queued), "[]");
    ck.eq("用户键入先冲刷排队滚轮再透传（保序）",
      JSON.stringify(order.afterKey), JSON.stringify(["W1W2", "K"]));
    ck.eq("冲刷后不再重复发送排队滚轮",
      JSON.stringify(order.afterWait), JSON.stringify(["W1W2", "K"]));

    // ── 节流：60Hz 匀速排空，甩动超出队列上限时丢旧保新 ──
    const paced = await page.evaluate(async () => {
      const mod = await import("/src/terminal/wheel-batch.ts");
      const data = [];
      const core = {
        coreService: { triggerDataEvent(d) { data.push(d); } },
        coreMouseService: {
          triggerMouseEvent(e) {
            // 事件自带序号：报文在发送时才编码，序号才能证明「丢旧保新」。
            core.coreService.triggerDataEvent(`R${e.id}`, true);
            return true;
          },
        },
      };
      const off = mod.installWheelBatch({ _core: core }, { intervalMs: 80, maxQueue: 4 });
      const ev = (id) => ({ button: 4, action: 0, id });
      for (let i = 1; i <= 10; i++) core.coreMouseService.triggerMouseEvent(ev(i));
      const sync = data.slice();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const first = data.slice();
      await new Promise((resolve) => setTimeout(resolve, 400));
      const all = data.slice();
      off();
      return { sync, first, all };
    });
    ck.eq("滚轮报文不在同一任务内同步发出（交给匀速泵）",
      JSON.stringify(paced.sync), "[]");
    ck.eq("首条立即发出；甩动超出上限时丢最旧、保留最新方向",
      JSON.stringify(paced.first), JSON.stringify(["R7"]));
    ck.eq("队列按发送间隔匀速排空（4 条 = R7..R10）",
      JSON.stringify(paced.all), JSON.stringify(["R7", "R8", "R9", "R10"]));

    // ── 节流：间隔提供者可运行时改档（设置项），无需重装补丁 ──
    const adaptive = await page.evaluate(async () => {
      const mod = await import("/src/terminal/wheel-batch.ts");
      const data = [];
      let interval = 80;
      const core = {
        coreService: { triggerDataEvent(d) { data.push(d); } },
        coreMouseService: {
          triggerMouseEvent(e) { core.coreService.triggerDataEvent(`R${e.id}`, true); return true; },
        },
      };
      const off = mod.installWheelBatch({ _core: core }, { intervalMs: () => interval });
      for (let i = 1; i <= 5; i++) core.coreMouseService.triggerMouseEvent({ button: 4, action: 0, id: i });
      await new Promise((r) => setTimeout(r, 30));
      const slowPhase = data.slice();
      interval = 10; // 运行中改档（等价设置面板切到更高频率）
      await new Promise((r) => setTimeout(r, 200));
      const all = data.slice();
      off();
      return { slowPhase, all };
    });
    ck.eq("间隔提供者：首条立即发，80ms 档下 30ms 内只有 1 条",
      JSON.stringify(adaptive.slowPhase), JSON.stringify(["R1"]));
    ck.eq("间隔提供者：改档后按新间隔排空（200ms 内 5 条全部发出）",
      JSON.stringify(adaptive.all), JSON.stringify(["R1", "R2", "R3", "R4", "R5"]));

    // ── 跟随刷新率：rAF 实测帧间隔，夹在 30–120Hz（60Hz 环境≈16.7ms）──
    const refresh = await page.evaluate(async () => {
      const mod = await import("/src/terminal/wheel-batch.ts");
      const first = mod.displayIntervalMs();
      await new Promise((r) => setTimeout(r, 350));
      const measured = mod.displayIntervalMs();
      return { first, measured };
    });
    ck.check("跟随刷新率返回实测帧间隔（30–120Hz 夹取）",
      Number.isFinite(refresh.measured) && refresh.measured >= 1000 / 120 - 0.01 && refresh.measured <= 1000 / 30 + 0.01,
      JSON.stringify(refresh));

    // ── 节流：真实 xterm（开启 SGR 上报）同一任务 30 次滚轮 + 慢速 1:1 ──
    await connectHost(page, "本机");
    const real = await page.evaluate(async () => {
      const entry = [...window.__t_terms.entries()].find(([, t]) => {
        const el = t.element;
        return el && el.isConnected && el.getBoundingClientRect().height > 0;
      });
      if (!entry) throw new Error("看不见终端实例");
      const term = entry[1];
      const el = term.element;
      const events = [];
      const sub = term.onData((d) => events.push(d));
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      term.write("\x1b[?1000h\x1b[?1006h"); // 模拟 tmux set -g mouse on
      await sleep(60);
      events.length = 0;
      // 清掉视口滚轮余量，并按行模式 delta 发：每次滚轮 = 1 条报文，结果确定。
      // xterm 6 会把 |deltaY|<50 的像素滚动当触控板打折 0.3，像素模式无法逐次对齐，
      // 行模式（DOM_DELTA_LINE）不折算、不折扣，两代语义一致。
      const core = term._core;
      const mouse = core._mouseService ?? core.coreMouseService;
      if (mouse) mouse._wheelPartialScroll = 0;
      else if (core.viewport) core.viewport._wheelPartialScroll = 0;
      const fire = () =>
        el.dispatchEvent(new WheelEvent("wheel", {
          deltaY: -1, deltaMode: 1, clientX: 500, clientY: 300, bubbles: true, cancelable: true,
        }));
      const reports = () => (events.join("").match(/\x1b\[<64;/g) || []).length;
      // 排空是 16ms 一拍的计时器链：CI 负载下会晚拍，固定等待会读到「还差一条」的
      // 半路值（曾红「期望 8 实得 7」并把尾条算进慢速段，连带「[1,2,3]→[2,3,4]」）。
      // 轮询到目标再断言，上限仍由「等稳定后不得多出第 9 条」钉住。
      const waitFor = async (pred, ms = 3000) => {
        const dl = performance.now() + ms;
        while (!pred() && performance.now() < dl) await sleep(20);
        return pred();
      };
      for (let i = 0; i < 30; i++) fire();
      const sync = reports();
      await waitFor(() => reports() >= 1, 1500);
      const early = reports();
      await waitFor(() => reports() >= 8, 3000);
      // 队列上限 8：等到稳定（多等几拍）仍须恰好 8，多一条即上限失守
      await sleep(150);
      const burst = reports();
      // 慢速滚动（间隔远大于 16ms）：队列已空，每次滚轮应立即 1:1 发出，不排队
      events.length = 0;
      const slow = [];
      for (let i = 0; i < 3; i++) {
        fire();
        await waitFor(() => reports() >= i + 1, 1500);
        slow.push(reports());
      }
      term.write("\x1b[?1000l\x1b[?1006l");
      sub.dispose();
      return {
        sync,
        early,
        burst,
        slow,
        modernPatched: !!core._mouseService?.[Symbol.for("tinyssh.xterm-wheel-batch")],
      };
    });
    ck.eq("真实 xterm：同一任务内连发滚轮不得同步写出", real.sync, 0);
    ck.eq("真实 xterm：节流泵已开始排空（首条异步发出）", real.early >= 1, true);
    ck.eq("真实 xterm：甩动超出队列上限，只发最新 8 条", real.burst, 8);
    ck.eq("真实 xterm：慢速滚动仍逐条立即发出（1:1）",
      JSON.stringify(real.slow), JSON.stringify([1, 2, 3]));
    ck.eq("真实 xterm：新版 MouseService 已安装节流补丁", real.modernPatched, true);

    // KI-183：同步输出刚挤掉旧行、画布尚未重绘时收到滚轮。用首行编号判断
    // 实际内容位移，不能直接比较 viewportY（满缓冲每裁一行都会减一）。
    const trim = await page.evaluate(async () => {
      const term = [...window.__t_terms.values()].find(t => t.element?.clientHeight);
      const screen = term.element.querySelector(".xterm-screen");
      const write = s => new Promise(done => term.write(s, done));
      const frame = () => new Promise(done => requestAnimationFrame(done));
      const row = n => "row-" + n + "\r\n";
      const output = n => "\x1b[?2026h" + row(n) + "\x1b[?2026l";
      const b = term.buffer.normal;
      const top = () => Number(b.getLine(b.viewportY).translateToString(true).slice(4));
      const events = [];
      const sub = term.onData(d => events.push(d));
      const run = async (live, deltaY) => {
        term.reset();
        term.clear();
        term.options.scrollback = 160;
        term.options.smoothScrollDuration = 0;
        await write(Array.from({length: term.rows + 180}, (_, i) => row(i)).join(""));
        await frame();
        term.scrollLines(-70);
        await frame();
        const start = top();
        let prev = start, reversed = 0;
        for (let i = 0; i < 24; i++) {
          if (live) await write(output(term.rows + 180 + i));
          // Chromium 合成事件的旧属性和物理滚轮符号相反。xterm 优先读取旧属性。
          const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
          Object.defineProperty(event, "wheelDeltaY", { value: -deltaY });
          screen.dispatchEvent(event);
          await frame();
          const next = top();
          if ((next - prev) * deltaY < 0) reversed++;
          prev = next;
        }
        return { moved: prev - start, reversed };
      };
      const up = await run(false, -3);
      const upLive = await run(true, -3);
      const down = await run(false, 3);
      const downLive = await run(true, 3);
      term.scrollToBottom();
      await write(output(999));
      await frame();
      sub.dispose();
      return { up, upLive, down, downLive, bottom: b.baseY === b.viewportY, data: events.join("") };
    });
    ck.check("小幅滚轮基线确实移动", trim.up.moved < 0 && trim.down.moved > 0, JSON.stringify(trim));
    ck.eq("满回滚同步输出时向上不反跳", trim.upLive.reversed, 0);
    ck.eq("满回滚同步输出时向上保留不足一行的滚动量", trim.upLive.moved, trim.up.moved);
    ck.eq("满回滚同步输出时向下不多滑", trim.downLive.moved, trim.down.moved);
    ck.eq("回到底部后仍跟随新输出", trim.bottom, true);
    ck.eq("普通屏滚动不发终端输入", trim.data, "");

    // KI-184：静止时连续慢滑。只数 viewportY 会漏掉行内移动，按文字的实际位置测。
    const pixel = await page.evaluate(async () => {
      const term = [...window.__t_terms.values()].find(t => t.element?.clientHeight);
      const screen = term.element.querySelector(".xterm-screen");
      const { isMacPlatform } = await import("/src/actions.ts");
      if (!isMacPlatform()) {
        const { installMacPixelScroll } = await import("/src/terminal/scrollback.ts");
        installMacPixelScroll(term);
      }
      const frame = () => new Promise(done => requestAnimationFrame(done));
      const waitIdle = () => new Promise(done => setTimeout(done, 320));
      const write = s => new Promise(done => term.write(s, done));
      const h = term._core._renderService.dimensions.css.cell.height;
      const b = term.buffer.active;
      const pos = () => screen.getBoundingClientRect().top - b.viewportY * h;
      const fire = deltaY => {
        const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
        Object.defineProperty(event, "wheelDeltaY", { value: -3 * deltaY }); // Mac WKWebView 精确滚动
        screen.dispatchEvent(event);
      };
      await waitIdle();
      const initial = pos();
      const top = screen.getBoundingClientRect().top;
      const packets = [];
      const sub = term.onData(d => packets.push(d));
      let moved = 0, previous = initial;
      for (let i = 0; i < 32; i++) {
        const sign = i < 16 ? -1 : 1;
        fire(sign * 3);
        const immediate = pos();
        await frame();
        const next = pos();
        if (Math.abs(immediate - previous + sign * 6) <= 1 && next === immediate) moved++;
        previous = next;
      }
      const bottom = pos() === initial && b.viewportY === b.baseY;
      fire(-4);
      const whole = pos() - initial;
      fire(4);
      for (let i = 0; i < 4; i++) fire(-1);
      const split = pos() - initial;
      fire(-8);
      const stopped = pos();
      await waitIdle();
      const drift = pos() - stopped;
      fire(1);
      const reverse = pos() - stopped;

      // 新输出裁头只改变缓冲区坐标，行内的偏移仍应保留。
      const before = screen.getBoundingClientRect().top;
      const row = () => b.getLine(b.viewportY).translateToString(true);
      const label = row();
      await write("\x1b[?2026hnext\r\n\x1b[?2026l");
      await frame();
      const stable = row() === label && screen.getBoundingClientRect().top === before;
      term.scrollToBottom();
      await frame();
      const aligned = screen.getBoundingClientRect().top === top && b.viewportY === b.baseY;
      fire(-2);
      sub.dispose();
      await write("\x1b[?1049h\x1b[?1007l");
      fire(-3);
      await frame();
      const alt = screen.getBoundingClientRect().top === top;
      await write("\x1b[?1049l\x1b[?1007h");
      return { moved, bottom, whole, split, drift, reverse, stable, aligned, alt, packets };
    });
    ck.eq("Mac 双指上下慢滑，每次位移立即生效且下一帧不补滑", pixel.moved, 32);
    ck.check("同样的位移拆成多次输入速度不变", pixel.whole === 8 && pixel.split === pixel.whole, JSON.stringify(pixel));
    ck.eq("松手后没有二次移动", pixel.drift, 0);
    ck.eq("反向起滑直接跟手", pixel.reverse, -2);
    ck.check("满回滚同步裁行后文字位置不变", pixel.stable, JSON.stringify(pixel));
    ck.check("上下来回及回到底部恢复整行", pixel.bottom && pixel.aligned, JSON.stringify(pixel));
    ck.check("备用屏没有残余位移，普通屏无输入", pixel.alt && !pixel.packets.length, JSON.stringify(pixel));
  },
};
