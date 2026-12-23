// 标签活跃度：标签条状态点的两种衍生视觉（样式见 styles.css 的 .tab-ping / .tab-idle）。
//  · 正在输出——后端输出帧到达后的 LIVE_HOLD_MS 内，状态点向外扩散一圈同色光环；连续
//    输出每 BEAT_MS 一圈，零星输出（相邻两行间隔超过 LIVE_HOLD_MS）来一行只出一圈。
//  · 久未输出——已连接、且 IDLE_AFTER_MS 内既没有输出也没有被切到过的**后台**会话：实心点
//    变空心环，非活动标签的文字退一档，提示里报「N 分钟无输出」。活动标签不判闲置。
//
// 真源是输出帧本身：createOutputThrottle / createOutputFeed 的 onOutput 在字节到达时记账
// （后台标签被合批降频时照样记；检查点重放与前端直写的提示语不过节流器，不算）。
// 屏幕上看得到的终端（活动标签及其分屏伙伴）里，本地输入之后 ECHO_MS 以内到达的帧不记：
// 那是刚敲的键的回显，就在眼前，不该让正在打字的标签自己一圈圈闪。按「离上一次本地输入
// 多久」判，不按帧的长短——PowerShell / zsh / fish 每敲一键都会重绘整行输入（带配色往往
// 几十字节），粘贴一条长命令的回显更长，帧长分不出回显与输出；本地的每种输入（键盘、
// 粘贴、广播扇出、控制字符接管）都经 keyed 报到，规则只有一条。后台标签一律记——那里
// 「有动静」本身就是信息（单字符转圈的进度也算）。
// 「看过」也算活动：切到某标签即记一笔，活动标签不判闲置。
//
// 没点开过的标签走另一条路（KI-148）：输出帧只发给订阅者，而订阅在点开标签时才建（终端
// 懒挂载），没点开过的已连接会话一帧都收不到——照上面记，它永不出光环，满 30 分钟必被
// 误报「N 分钟无输出」（Android 活动重建后只回接上次的标签、广播输入里没点开的目标、
// Agent 建的会话都会碰到）。这类会话由后端快照记账（remote）：核心在产生每一帧的同一点
// 记着「最近一次输出时刻」，前端低频取「距上次输出多久」。点开之后帧接管，快照不再过问
// ——回显静默那些细则只在那条路上有。
//
// 光环用 WAAPI 一拍一拍地放，而不是挂 class 跑 infinite 动画：
//  · 动画有限、自然收尾——输出停下时光环不会在半圈上被掐断；
//  · 每拍只碰状态点里那一个节点，不为节拍整树重渲染（标签结构仍全归 React）。
// 标签上只留一个命令式属性 data-live（减弱动效时的静态高亮 + 测试读数）。

export const LIVE_HOLD_MS = 1300;
export const BEAT_MS = 1600;
const RING_MS = 1500;
/** 看得到的终端里，本地输入之后这么久以内到达的帧按回显处理、不记账。取值要盖住高延迟
 *  链路上一次按键的往返（键 → PTY → 回显回来）；代价是回车后这么久之内就跑完的短命令
 *  在活动标签上不出圈——输出本来就在眼前，持续更久的输出照常出圈。 */
export const ECHO_MS = 600;
export const TICK_MS = 250;
export const IDLE_AFTER_MS = 30 * 60_000;
export const IDLE_CHECK_MS = 15_000;
/** 向后端取「每个会话距最近一次输出多久」的间隔（KI-148）。只在有没订阅的已连接会话时轮询。 */
export const REMOTE_POLL_MS = 500;
/** 快照记账的活跃保持比帧记账多留一个轮询周期：刚出的输出最晚要一个周期后才被看到，
 *  不留的话 1 秒一行的慢周期输出每次都会熄 200ms 左右。留了之后「周期不超过
 *  LIVE_HOLD_MS 即连续」与帧记账是同一个判据。 */
const REMOTE_HOLD_MS = LIVE_HOLD_MS + REMOTE_POLL_MS;
/** 快照与手头记账差这么多以内算同一次输出的重复上报（差的只是往返抖动），什么都不动。
 *  取小不取大：两次输出隔得比它近时后一次被略过，最近输出时刻最多滞后这么点，无关痛痒。 */
const REMOTE_SETTLE_MS = 250;

/** 标签条目（App.tsx 的 TabEntry 的结构子集：只读 key 与成员 id）。 */
export type ActivityTabEntry =
  | { key: string; kind: "session"; session: { id: string } }
  | { key: string; kind: "group"; members: { id: string }[] };

export interface ActivityTickInput {
  now: number;
  entries: readonly ActivityTabEntry[];
  sessions: readonly { id: string; state: string }[];
  /** 活动会话：不判闲置（闲置 = 后台没人看；活动标签的画面就在眼前）。 */
  activeSid: string | null;
  bar: HTMLElement | null;
}

const reduceMotion = (): boolean =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

const tabOf = (bar: HTMLElement | null, key: string): HTMLElement | null =>
  bar?.querySelector<HTMLElement>(`.tab[data-key="${key.replace(/["\\]/g, "\\$&")}"]`) ?? null;

/** 放一圈光环：与状态点同色的细环从点本身扩散到约 2.5 倍，边扩边淡。 */
const ring = (tab: HTMLElement | null): void => {
  const el = tab?.querySelector<HTMLElement>(".tab-ping");
  if (!el || reduceMotion() || typeof el.animate !== "function") return;
  for (const a of typeof el.getAnimations === "function" ? el.getAnimations() : []) a.cancel();
  el.animate(
    [
      { transform: "scale(1)", opacity: 0.7 },
      { transform: "scale(1.9)", opacity: 0.42, offset: 0.5 },
      { transform: "scale(2.5)", opacity: 0 },
    ],
    { duration: RING_MS, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" },
  );
};

const sameRecord = (a: Record<string, number>, b: Record<string, number>): boolean => {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => a[k] === b[k]);
};

export interface TabActivity {
  /** 只跟踪需要在上一轮完成后重新识别输出的会话，不保存输出内容。 */
  watchResume: (ids: Set<string>) => void;
  /** 本地输入正发往这个会话的 PTY（键盘、粘贴、广播扇出、控制字符接管）：随后的回显
   *  不算输出（见文件头）。只影响此刻看得到的终端。 */
  keyed: (sid: string) => void;
  /** 输出帧到达；visible 表示这个终端此刻在屏幕上（见文件头）。 */
  note: (sid: string, visible: boolean) => void;
  /** 后端快照：这个会话距最近一次活动（输出；尚无输出则建连）多久。只对没有输出订阅的
   *  会话调用（见文件头「没点开过的标签」）；调用之后这个会话归快照记账，直到帧到达。 */
  remote: (sid: string, ageMs: number) => void;
  /** 用户看到了这个会话（切到 / 切走标签）：闲置即刻解除。 */
  touch: (sid: string) => void;
  /** 节拍：由 App 的定时器每 TICK_MS 调一次。 */
  tick: (i: ActivityTickInput) => void;
}

export function createTabActivity(opts: {
  onIdle: (next: Record<string, number>) => void;
  /** 会话菜单行的「正在输出」静态辉光（KI-144）：只在活跃集合的边沿（输出起/停）回调，
   *  不逐拍进 React。标签条仍是命令式属性；这里服务的是没有标签条的移动端切换菜单。 */
  onLive?: (sids: string[]) => void;
  onResumed?: (sids: Set<string>) => void;
}): TabActivity {
  const lastOut = new Map<string, number>(); // sid → 最近一次输出的时刻（Date.now 口径）
  const lastKey = new Map<string, number>(); // sid → 最近一次本地输入的时刻（回显窗口的起点）
  const seen = new Map<string, number>();    // sid → 最近一次被看到 / 建连的时刻
  const nextBeat = new Map<string, number>(); // 标签 key → 下一拍最早时刻
  const liveKeys = new Set<string>();
  const beats: Record<string, number> = {};  // 标签 key → 已放的光环圈数（测试读数）
  const remoteFed = new Set<string>();       // 最近一次活动来自后端快照的会话
  let idleDirty = false;                     // 快照改了记账：下一次节拍不等低频重算
  let idleNow: Record<string, number> = {};  // sid → 闲置分钟数
  let lastIdleCheck = 0;
  let liveSidsNow = new Set<string>();       // 最近 LIVE_HOLD_MS 内有输出的会话（菜单行静态辉光用）
  let lastInput: ActivityTickInput = { now: 0, entries: [], sessions: [], activeSid: null, bar: null };

  const commitIdle = (next: Record<string, number>) => {
    idleNow = next;
    opts.onIdle(next);
  };

  /** 这个会话的活跃保持到何时（快照记账的多留一个轮询周期，见 REMOTE_HOLD_MS）。 */
  const liveUntil = (sid: string): number =>
    (lastOut.get(sid) ?? 0) + (remoteFed.has(sid) ? REMOTE_HOLD_MS : LIVE_HOLD_MS);

  // 闲置表低频重算：一分钟才换一次读数（title 里的分钟数），没必要每拍算
  const recomputeIdle = (i: ActivityTickInput, force = false) => {
    if (!force && !idleDirty && i.now - lastIdleCheck < IDLE_CHECK_MS) return;
    idleDirty = false;
    lastIdleCheck = i.now;
    const next: Record<string, number> = {};
    const alive = new Set<string>();
    for (const s of i.sessions) {
      alive.add(s.id);
      // 首次见到的会话：把「建连」当作一次活动，否则首屏输出还没到就先判闲置
      if (!seen.has(s.id)) seen.set(s.id, i.now);
      if (s.state !== "Connected" || s.id === i.activeSid) continue;
      const age = i.now - Math.max(lastOut.get(s.id) ?? 0, seen.get(s.id) ?? i.now);
      if (age >= IDLE_AFTER_MS) next[s.id] = Math.floor(age / 60_000);
    }
    for (const id of lastOut.keys()) if (!alive.has(id)) lastOut.delete(id);
    for (const id of lastKey.keys()) if (!alive.has(id)) lastKey.delete(id);
    for (const id of seen.keys()) if (!alive.has(id)) seen.delete(id);
    for (const id of remoteFed) if (!alive.has(id)) remoteFed.delete(id);
    if (!sameRecord(idleNow, next)) commitIdle(next);
  };

  const wake = (sid: string) => {
    if (!(sid in idleNow)) return;
    const next = { ...idleNow };
    delete next[sid];
    commitIdle(next);
  };

  // dev 门控探针钩子（spec 专用；release 构建里 DEV 为 false，整段被摇掉）。等到第一次
  // tick 才装：StrictMode dev 下 useState 的初始化器会跑两遍、留一个没人用的孤儿实例，
  // 构造即装的话 window.__t_activity 可能指向孤儿（读数恒为空）。
  let devHook: (() => void) | null = import.meta.env.DEV
    ? () => {
      (window as unknown as { __t_activity?: unknown }).__t_activity = {
        stats: () => ({
          lastOut: Object.fromEntries(lastOut),
          lastKey: Object.fromEntries(lastKey),
          seen: Object.fromEntries(seen),
          beats: { ...beats },
          live: [...liveKeys],
          liveSids: [...liveSidsNow],
          idle: { ...idleNow },
          remote: [...remoteFed],
        }),
        /** 把某会话的最近活动往回拨 ms 毫秒并立即重算闲置表（验证「久未输出」不必真等）。
         *  归快照记账的会话（没点开过的）要连后端的记录一起拨，否则下一次轮询就被拉回真值。 */
        age: (sid: string, ms: number) => {
          for (const m of [lastOut, seen]) {
            const t = m.get(sid);
            if (t !== undefined) m.set(sid, t - ms);
          }
          recomputeIdle({ ...lastInput, now: Date.now() }, true);
        },
        /** 把这个会话的记账整个忘掉——模拟 WebView 重建后的引擎（Android 活动重建：前端是
         *  新的，一帧没见过、也没对过表；它静了多久只有核心知道）。下一次快照就是「第一次对表」。 */
        forget: (sid: string) => {
          lastOut.delete(sid);
          seen.delete(sid);
          remoteFed.delete(sid);
        },
      };
    }
    : null;

  // 过滤完成事件本身的尾帧、单次重绘及本机回显。仅在持续收到新帧时报告输出。
  const watching = new Map<string, { first: number; last: number }>();
  let resumed = new Set<string>();
  const api: TabActivity = {
    watchResume: ids => {
      for (const id of watching.keys()) if (!ids.has(id)) watching.delete(id);
      for (const id of ids) if (!watching.has(id)) watching.set(id, { first: 0, last: 0 });
    },
    keyed: (sid) => {
      lastKey.set(sid, Date.now());
    },
    note: (sid, visible) => {
      if (visible && Date.now() - (lastKey.get(sid) ?? 0) < ECHO_MS) return;
      const now = Date.now();
      lastOut.set(sid, now);
      const sample = watching.get(sid);
      if (sample) {
        if (!sample.last || now - sample.last > LIVE_HOLD_MS) sample.first = now;
        sample.last = now;
      }
      remoteFed.delete(sid); // 帧到了，这个会话从此归帧记账
      wake(sid);
    },
    remote: (sid, ageMs) => {
      const now = Date.now();
      const at = now - Math.max(0, ageMs);
      const cur = lastOut.get(sid);
      // 同一次输出的重复上报：什么都不动
      if (cur !== undefined && Math.abs(at - cur) <= REMOTE_SETTLE_MS) return;
      if (cur === undefined) {
        // 第一次对表。WebView 可能是刚重建的（Android 活动重建）：「第一次看到」比真实的
        // 最近活动晚得多，以核心报的为准，闲置时长不从头算
        const s = seen.get(sid);
        if (s === undefined || at < s) seen.set(sid, at);
      }
      // 第一次对表，或闲置与否可能翻转：闲置表不等下一次低频重算，下一拍就重算
      // （闲置中的会话出了输出，靠这一下解除——与帧记账同样最多晚一拍）
      if (cur === undefined || (cur + IDLE_AFTER_MS > now) !== (at + IDLE_AFTER_MS > now)) idleDirty = true;
      lastOut.set(sid, at);
      remoteFed.add(sid);
    },
    touch: (sid) => {
      seen.set(sid, Date.now());
      wake(sid);
    },
    tick: (i) => {
      if (devHook) {
        devHook();
        devHook = null;
      }
      lastInput = i;
      const live = new Set<string>();
      for (const e of i.entries) {
        const ids = e.kind === "group" ? e.members : [e.session];
        let until = 0;
        for (const m of ids) until = Math.max(until, liveUntil(m.id));
        if (until <= i.now) continue;
        live.add(e.key);
        // 孤立的一行只出一圈：下一拍最早要等 BEAT_MS，而 LIVE_HOLD_MS < BEAT_MS
        if (i.now >= (nextBeat.get(e.key) ?? 0)) {
          nextBeat.set(e.key, i.now + BEAT_MS);
          beats[e.key] = (beats[e.key] ?? 0) + 1;
          const tab = tabOf(i.bar, e.key);
          tab?.setAttribute("data-live", "1");
          ring(tab);
        }
      }
      if (live.size !== liveKeys.size || [...live].some((k) => !liveKeys.has(k))) {
        for (const k of liveKeys) if (!live.has(k)) tabOf(i.bar, k)?.removeAttribute("data-live");
        // 刚变活跃但这一拍还没到下一圈的（两次输出间隔落在 LIVE_HOLD_MS 与 BEAT_MS 之间）
        for (const k of live) if (!liveKeys.has(k)) tabOf(i.bar, k)?.setAttribute("data-live", "1");
        liveKeys.clear();
        for (const k of live) liveKeys.add(k);
      }
      for (const k of nextBeat.keys()) if (!i.entries.some((e) => e.key === k)) nextBeat.delete(k);
      // 菜单行的活跃集合按会话算（组标签的 key 集合帮不上逐会话的菜单行）；边沿才回调。
      if (opts.onLive) {
        const sids = new Set<string>();
        for (const s of i.sessions) {
          if (liveUntil(s.id) > i.now) sids.add(s.id);
        }
        if (sids.size !== liveSidsNow.size || [...sids].some((id) => !liveSidsNow.has(id))) {
          liveSidsNow = sids;
          opts.onLive([...sids]);
        }
      }
      if (opts.onResumed && (watching.size || resumed.size)) {
        const next = new Set<string>();
        for (const [id, {first,last}] of watching) {
          if (last - first >= 400 && i.now - last < LIVE_HOLD_MS) next.add(id);
        }
        if (next.size !== resumed.size || [...next].some(id => !resumed.has(id))) {
          resumed = next;
          opts.onResumed(next);
        }
      }
      recomputeIdle(i);
    },
  };
  return api;
}
