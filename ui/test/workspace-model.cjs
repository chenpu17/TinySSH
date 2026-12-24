// 标签结构域的纯函数单测（archive.ts 存档形状与新旧换算、restore.ts 恢复计划）。
// 直接转译纯 TS 运行，不依赖开发服务器；两个模块除彼此外只有 `import type`。
// 断言写的是行为契约：分屏跨恢复不丢（KI-158）、同主机多标签各归各位、
// 快照条目定成员而存档补结构、旧 sessions 域与新 tabs 域双向不丢信息。
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const cache = new Map();
const load = (rel) => {
  const file = path.join(__dirname, "..", "src", rel);
  if (cache.has(file)) return cache.get(file);
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  const localRequire = (id) => {
    if (id.startsWith(".")) return load(path.join(path.dirname(rel), `${id}.ts`));
    throw new Error(`纯模块不允许运行时依赖：${id}`);
  };
  new Function("module", "exports", "require", js)(mod, mod.exports, localRequire);
  cache.set(file, mod.exports);
  return mod.exports;
};
const { buildWorkspaceTabs, sanitizeWorkspaceTabs, legacySessionsOf, legacyTabs } = load("workspace/archive.ts");
const { planSceneRestore, planWorkspaceRestore, planPanelCount } = load("workspace/restore.ts");
const { planLiveRehydrate } = load("workspace/rehydrate.ts");
const { adoptTabEntity, createTabState, deriveTabEntries, displayTabEntries, flattenTabOrder, forgetTabEntity, reconcileTabEntities, seedTabOrder, setTabCollapsed, syncTabEntities, tabEntityOf, tabEntityOfSid, tabShortLabel } = load("workspace/tab-state.ts");
const { mapLayoutKeys } = load("workspace/view-state.ts");
const { hostTabs, hostMember, recordVisit, recentSession } = load("workspace/host-tabs.ts");

let failed = 0;
let passed = 0;
const stable = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const eq = (name, got, want) => {
  const ok = stable(got) === stable(want);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n  got:  ${stable(got)}\n  want: ${stable(want)}`}`);
  if (ok) passed++; else failed++;
};
const ok = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  ${detail}`}`);
  if (cond) passed++; else failed++;
};

{
  const a = { id: "a", host_id: "A", state: "Disconnected" };
  const b = { id: "b", host_id: "B", state: "Connected" };
  const c = { id: "c", host_id: "A", state: "Connected" };
  const group = { kind: "group", tabId: "ab", members: [a,b] };
  const entries = [group, { kind: "session", session: c, tabId: "other" }];
  eq("按主机投影：跨主机组两侧各一份入口", [hostTabs(entries, "A").length, hostTabs(entries, "B").length], [2, 1]);
  eq("全局原序不变", hostTabs(entries, null).map(e => e.tabId), ["ab","other"]);
  eq("选择 B 不会命中上次聚焦的 A 格", hostMember(group, "B", "a"), "b");
  eq("尚未访问过优先选在线会话", recentSession(entries, "A", []).id, "c");
  const visits = recordVisit([{host:"A", tab:"other", sid:"c"}], {host:"A", tab:"ab", sid:"a"});
  eq("最近主动使用的断线标签仍可找到", recentSession(entries, "A", visits).id, "a");
  const live = {liveOnly:true};
  eq("全部标签跳过断线历史", recentSession(entries, "A", visits, live).id, "c");
  eq("全部标签仅有断线会话时可直连", recentSession([group], "A", visits, live), undefined);
  const pair = [{kind:"group", tabId:"ac", members:[{...a,state:"Connected",created_at:"2026-01-01T00:00:00Z"},
    {...c,created_at:"2026-01-01T00:00:00.123Z"}]}];
  eq("全部标签无访问记录时按创建时间回退", recentSession(pair, "A", [], live).id, "c");
  eq("同机分屏优先找回最近窗格", recentSession(pair, "A", [{host:"A",tab:"ac",sid:"a"}], live).id, "a");
  eq("排除正在关闭的会话", recentSession(entries, "A", visits, {exclude:"a"}).id, "c");
  eq("关掉最后一个标签不跨主机", recentSession(entries, "B", visits, {exclude:"b"}), undefined);
  eq("旧连接 ID 失效后通过稳定标签找回", recentSession(entries, "A", [{host:"A",tab:"ab",sid:"old"}]).id, "a");
}

// ── 夹具 ──────────────────────────────────────────────────────────────────
const panel = (hostId, extra = {}) => ({
  hostId, title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, ...extra,
});
const layout = {
  key: "", dir: "row", w: 1, kids: [
    { key: ":main", dir: null, kids: null, w: 3 },
    { key: "", dir: "col", w: 1, kids: [
      { key: "work", dir: null, kids: null, w: 1 },
      { key: "logs", dir: null, kids: null, w: 1 },
    ] },
  ],
};
const entry = (hostId, extra = {}) => ({
  host_id: hostId, saved_at: "2026-12-01T08:00:00Z", checkpoint: { cols: 80, rows: 24, buffers: [], active_buffer: 0, cursor: { x: 0, y: 0, visible: true, style: "block" }, modes: {}, title: null },
  ...extra,
});
const NOW = Date.parse("2026-12-01T08:00:05Z");

// ── buildWorkspaceTabs：运行态 → 存档 ─────────────────────────────────────
const built = buildWorkspaceTabs({
  tabs: [
    {
      title: "  构建  ",
      split: { dir: "tb", frac: 0.9, maximized: "second", focus: "main" },
      panels: [
        panel("local", { title: "x".repeat(130) }),
        panel("h-prod1", { tmux: "deploy", panes: ["logs", "logs", "build"], layout, zoom: ":main", focus: "logs" }),
        panel("h-extra"),
      ],
    },
    { title: "staging", split: null, panels: [panel("h-staging1", { title: "旧名" })] },
    { title: "空标签", split: null, panels: [panel("")] },
  ],
  active: 5,
}, NOW);
eq("存档形状：版本、写入时刻与标签数", [built.v, built.saved_at, built.tabs.length], [1, NOW, 2]);
eq("分屏标签：组名去空白、占比越界回 0.5、至多两个面板（第三个丢弃）、空标签不落盘", built.tabs[0], {
  tab_id: null,
  title: "构建",
  split: { dir: "tb", frac: 0.5, maximized: "second", focus: "main" },
  panels: [
    { host_id: "local", title: "x".repeat(120), tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, view_id: null },
    { host_id: "h-prod1", title: null, tmux: "deploy", panes: ["logs", "build"], layout, zoom: ":main", focus: "logs", shell: null, view_id: null },
  ],
});
eq("attach 与格子重名时 attach 作废（两路视图撞车不变式，写入与读回两个出口同口径）",
  [buildWorkspaceTabs({ tabs: [{ panels: [panel("h", { tmux: "w", panes: ["w", "x"] })] }] }, NOW).tabs[0].panels[0].tmux,
    sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h", tmux: "w", panes: ["w", "x"] }] }] }).tabs[0].panels[0].tmux],
  [null, null]);
// 视图 id：写入与读回同口径（trim、至多 64 字符）；非字符串/空白 = 未下发
const vidBuilt = buildWorkspaceTabs({ tabs: [{ panels: [panel("local", { viewId: `  ${"v".repeat(80)}  ` })] }] }, NOW);
ok("视图 id 写入截断到 64 字符",
  vidBuilt.tabs[0].panels[0].view_id.length === 64 && vidBuilt.tabs[0].panels[0].view_id.startsWith("vvvv"));
ok("视图 id 读回保留；脏值归一 null",
  sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h", panes: [], view_id: " v-1 " }] }] }).tabs[0].panels[0].view_id === "v-1"
  && sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h", panes: [], view_id: 7 }] }] }).tabs[0].panels[0].view_id === null
  && sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h", panes: [], view_id: "   " }] }] }).tabs[0].panels[0].view_id === null);

// 标签 id（TabState.tabIds）：存档写入/读回同口径，恢复计划原样带回
const tidBuilt = buildWorkspaceTabs({ tabs: [{ tabId: `  ${"t".repeat(80)}  `, panels: [panel("h")] }] }, NOW);
ok("标签 id 写入截断到 64 字符", tidBuilt.tabs[0].tab_id.length === 64 && tidBuilt.tabs[0].tab_id.startsWith("tttt"));
ok("标签 id 读回保留；脏值归一 null",
  sanitizeWorkspaceTabs({ v: 1, tabs: [{ tab_id: " t-1 ", panels: [{ host_id: "h", panes: [] }] }] }).tabs[0].tab_id === "t-1"
  && sanitizeWorkspaceTabs({ v: 1, tabs: [{ tab_id: 7, panels: [{ host_id: "h", panes: [] }] }] }).tabs[0].tab_id === null
  && sanitizeWorkspaceTabs({ v: 1, tabs: [{ tab_id: "   ", panels: [{ host_id: "h", panes: [] }] }] }).tabs[0].tab_id === null);
ok("旧档没有标签 id：读回 null，恢复计划也 null（恢复后新生成，旧路径不变）",
  sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h", panes: [] }] }] }).tabs[0].tab_id === null
  && planWorkspaceRestore(sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h", panes: [] }] }] })).tabs[0].tabId === null);
ok("恢复计划带回标签 id（分屏标签与单面板标签各带各的）",
  planWorkspaceRestore(sanitizeWorkspaceTabs({ v: 1, tabs: [
    { tab_id: " t-split ", split: { dir: "lr", frac: 0.5 }, panels: [{ host_id: "a", panes: [] }, { host_id: "b", panes: [] }] },
    { tab_id: "t-solo", panels: [{ host_id: "c", panes: [] }] },
  ] })).tabs.map((t) => t.tabId).join(",") === "t-split,t-solo");

// 收纳（暂不关注）：只写 true；读回只认严格的 true；恢复计划原样带回，旧档缺字段 = 未收纳
const colBuilt = buildWorkspaceTabs({ tabs: [
  { tabId: "t-1", panels: [panel("h")], collapsed: true },
  { tabId: "t-2", panels: [panel("h")], collapsed: false },
] }, NOW);
ok("收纳只写 true（未收纳不落字段，旧档形状不变）",
  colBuilt.tabs[0].collapsed === true && !("collapsed" in colBuilt.tabs[1]));
ok("收纳读回只认 true（false/脏值 = 未收纳）",
  sanitizeWorkspaceTabs({ v: 1, tabs: [
    { panels: [{ host_id: "h" }], collapsed: true },
    { panels: [{ host_id: "h" }], collapsed: false },
    { panels: [{ host_id: "h" }], collapsed: "true" },
  ] }).tabs.map((t) => t.collapsed).join(",") === "true,,");
ok("恢复计划带回收纳状态（两种入口一致，旧档缺字段 = false）",
  planWorkspaceRestore(colBuilt).tabs.map((t) => t.collapsed).join(",") === "true,false"
  && planSceneRestore(colBuilt, [entry("h")]).tabs.every((t) => t.collapsed === true)
  && planWorkspaceRestore(sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [{ host_id: "h" }] }] })).tabs[0].collapsed === false);
ok("收纳短胶囊两个字按码点取（emoji/前缀空白不切半）",
  tabShortLabel("  生产环境 ") === "生产" && tabShortLabel("🚀 部署") === "🚀 " && tabShortLabel("") === "");

// 标签实体表（TabState.tabs）：身份挂在实体上，分屏结构变化时迁移实体本身
const grp = (id, main, second) => ({ id, main, second, dir: "lr", frac: 0.5, name: null, maximized: null });
{
  const st = createTabState();
  const first = adoptTabEntity(st, "session", "a");
  ok("标签 id 首次采集生成、再次采集沿用", !!first && adoptTabEntity(st, "session", "a") === first);
  ok("恢复计划带来的 id 优先于已记的", adoptTabEntity(st, "session", "a", " wanted ") === "wanted");
  ok("实体表里同一结构只有一条", st.tabs.length === 1 && st.tabs[0].id === "wanted");
  forgetTabEntity(st, "session", "a");
  ok("标签关闭后实体消失（身份不复用）", st.tabs.length === 0 && !tabEntityOf(st, "session", "a"));
}
{
  const st = createTabState();
  adoptTabEntity(st, "session", "a", "t-a");
  adoptTabEntity(st, "session", "b", "t-b");
  reconcileTabEntities(st, [], [grp("sg-1", "a", "b")]);
  ok("分屏并入：主格实体原位变成组实体（继承主格身份），被并入的副格实体清掉",
    st.tabs.length === 1 && st.tabs[0].kind === "group" && st.tabs[0].ref === "sg-1" && st.tabs[0].id === "t-a");
}
{
  const st = createTabState();
  adoptTabEntity(st, "session", "b", "t-b");
  reconcileTabEntities(st, [], [grp("sg-1", "a", "b")]);
  ok("并入时主格尚无实体：继承副格的（不丢这张标签的 id）", tabEntityOf(st, "group", "sg-1")?.id === "t-b");
}
{
  const st = createTabState();
  adoptTabEntity(st, "group", "sg-1", "t-g");
  reconcileTabEntities(st, [grp("sg-1", "a", "b")], []);
  const a = tabEntityOf(st, "session", "a");
  const b = tabEntityOf(st, "session", "b");
  ok("退出分屏：组实体变回主格实体保留身份，副格紧随其后成为新标签（新 id）",
    a?.id === "t-g" && !!b && b.id !== "t-g"
    && st.tabs.indexOf(b) === st.tabs.indexOf(a) + 1 && !tabEntityOf(st, "group", "sg-1"));
}
{
  const st = createTabState();
  adoptTabEntity(st, "group", "sg-1", "t-g");
  adoptTabEntity(st, "session", "c", "t-c");
  reconcileTabEntities(st, [grp("sg-1", "a", "b")], [grp("sg-1", "a", "c")]);
  ok("改组（换副格）：组身份不变，被移出的格成为新标签，移入格旧单标签实体作废",
    tabEntityOf(st, "group", "sg-1")?.id === "t-g" && !tabEntityOf(st, "session", "c")
    && !tabEntityOf(st, "session", "b") && st.tabs.length === 1);
}
{
  const st = createTabState();
  adoptTabEntity(st, "session", "a", "t-a");
  adoptTabEntity(st, "session", "b", "t-b");
  adoptTabEntity(st, "group", "sg-2", "t-g2");
  reconcileTabEntities(st, [], [grp("sg-1", "a", "b"), grp("sg-2", "c", "d")]);
  reconcileTabEntities(st, [grp("sg-1", "a", "b"), grp("sg-2", "c", "d")], [grp("sg-2", "c", "d")]);
  ok("两张分屏并存：只解散其中一张，另一张的身份不动",
    tabEntityOf(st, "group", "sg-2")?.id === "t-g2" && !tabEntityOf(st, "group", "sg-1")
    && tabEntityOf(st, "session", "a")?.id === "t-a" && !!tabEntityOf(st, "session", "b"));
}
{
  const s = (id) => ({ id });
  const st = createTabState();
  adoptTabEntity(st, "session", "a", "t-a");
  adoptTabEntity(st, "session", "c", "t-c");
  syncTabEntities(st, [s("a"), s("b"), s("c")], []);
  ok("sync 给新会话补实体，按会话表位置插入（不是一律追加到末尾）",
    st.tabs.map((e) => e.ref).join(",") === "a,b,c");
  eq("flattenTabOrder 按实体顺序摊平", flattenTabOrder(st), ["a", "b", "c"]);
  const entries = deriveTabEntries([s("a"), s("b"), s("c")], [], st.tabs);
  ok("标签条条目按实体顺序出、每条带标签身份",
    entries.map((e) => e.key).join(",") === "s:a,s:b,s:c" && entries[0].tabId === "t-a"
    && entries.every((e) => !!e.tabId));
}
{
  const st = createTabState();
  adoptTabEntity(st, "group", "sg-1", "t-g");
  adoptTabEntity(st, "session", "x", "t-x");
  seedTabOrder(st, [grp("sg-1", "a", "b")], ["x", "a", "b"]);
  ok("恢复组装按计划序摆实体（组按最早成员定位），缺实体的会话先补上",
    st.tabs.map((e) => e.kind + ":" + e.ref).join(",") === "session:x,group:sg-1");
}
{
  const s = (id) => ({ id });
  const st = createTabState();
  adoptTabEntity(st, "session", "a", "t-a");
  adoptTabEntity(st, "session", "b", "t-b");
  adoptTabEntity(st, "session", "c", "t-c");
  ok("setTabCollapsed 按标签 id 写；不存在的 id 返回 false",
    setTabCollapsed(st, "t-b", true) && !setTabCollapsed(st, "nope", true));
  const entries = deriveTabEntries([s("a"), s("b"), s("c")], [], st.tabs);
  ok("条目带收纳状态（底层实体序不动）",
    entries.map((e) => e.key).join(",") === "s:a,s:b,s:c" && !entries[0].collapsed && entries[1].collapsed);
  eq("displayTabEntries 稳定分区：关注区原序在前，收纳区原序在后",
    displayTabEntries(entries).map((e) => e.key), ["s:a", "s:c", "s:b"]);
}
{
  const st = createTabState();
  adoptTabEntity(st, "session", "a", "t-a");
  adoptTabEntity(st, "session", "b", "t-b");
  reconcileTabEntities(st, [], [grp("sg-1", "a", "b")]);
  st.groups = [grp("sg-1", "a", "b")];
  setTabCollapsed(st, "t-a", true);
  ok("收纳状态跟着标签身份：分屏并入后成员按 sid 找到组实体",
    tabEntityOfSid(st, "b")?.collapsed === true);
}
eq("单面板标签：自定名与面板原样落盘", built.tabs[1], {
  tab_id: null,
  title: "staging", split: null,
  panels: [{ host_id: "h-staging1", title: "旧名", tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, view_id: null }],
});
ok("活动标签越界回 null", built.active === null);
// 本机 shell（本地终端一等公民轮）：只有本机面板记 shell；非本机写了也不认，读回同口径
const shelly = buildWorkspaceTabs({
  tabs: [{ title: null, split: null, panels: [
    panel("local", { shell: "C:\\Program Files\\Git\\bin\\bash.exe" }),
    panel("h-prod1", { shell: "/bin/zsh" }),
  ] }],
}, NOW);
eq("shell 只随本机面板落盘",
  [shelly.tabs[0].panels[0].shell, shelly.tabs[0].panels[1].shell],
  ["C:\\Program Files\\Git\\bin\\bash.exe", null]);
eq("shell 读回同口径（去空白；非本机作废）",
  sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [
    { host_id: "local", shell: "  /usr/bin/fish  " },
    { host_id: "h-prod1", shell: "/bin/zsh" },
  ] }] }).tabs[0].panels.map((p) => p.shell),
  ["/usr/bin/fish", null]);

// ── sanitizeWorkspaceTabs：盘上读回 ───────────────────────────────────────
const reread = sanitizeWorkspaceTabs(JSON.parse(JSON.stringify(built)));
eq("往返不变：build → JSON → sanitize", reread, { ...built, active: null });
ok("非对象/缺版本/版本不认识 → null", sanitizeWorkspaceTabs(null) === null
  && sanitizeWorkspaceTabs("nope") === null
  && sanitizeWorkspaceTabs({ v: 2, tabs: built.tabs }) === null
  && sanitizeWorkspaceTabs({ v: 1 }) === null);
eq("逐项过滤：坏标签跳过、面板超两个截断、attach 撞格子作废、单面板的分屏域丢弃、活动下标越界回 null",
  sanitizeWorkspaceTabs({
    v: 1, saved_at: 7, active: 9, tabs: [
      { title: "ok", panels: [{ host_id: "a", tmux: "w", panes: ["w"] }, { host_id: "b" }, { host_id: "c" }] },
      { title: "no-host", panels: [{ title: "x" }] },
      { title: "split-with-one", split: { dir: "lr", frac: 0.4 }, panels: [{ host_id: "d", panes: ["p", 42, "p"] }] },
      42,
    ],
  }),
  {
    v: 1, saved_at: 7, active: null, tabs: [
      { tab_id: null, title: "ok", split: null, panels: [{ host_id: "a", title: null, tmux: null, panes: ["w"], layout: null, zoom: null, focus: null, shell: null, view_id: null }, { host_id: "b", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, view_id: null }] },
      { tab_id: null, title: "split-with-one", split: null, panels: [{ host_id: "d", title: null, tmux: null, panes: ["p"], layout: null, zoom: null, focus: null, shell: null, view_id: null }] },
    ],
  });
ok("一个合法标签都没有 → null（调用方落回旧形状）",
  sanitizeWorkspaceTabs({ v: 1, tabs: [{ panels: [] }, "x"] }) === null);

// ── 新旧形状换算 ──────────────────────────────────────────────────────────
const legacy = legacySessionsOf(built.tabs);
eq("存档 → 旧形状：主机清单按标签序去重；组合只收非本机且真在用面板的会话", legacy, {
  last: ["local", "h-prod1", "h-staging1"],
  panes: [{ host_id: "h-prod1", sessions: ["logs", "build"], attached: "deploy", layout }],
});
const v2Seed = {
  last: ["h-prod1", "h-staging1", "local"],
  panes: [
    { host_id: "h-prod1", sessions: ["work", "logs"], attached: null, layout },
    { host_id: "h-staging1", sessions: ["ghost"], attached: "work", layout: null },
  ],
};
const fromLegacy = legacyTabs(v2Seed);
eq("旧形状 → 存档：每份组合各成一张单面板标签，无组合的主机一张普通标签", fromLegacy, {
  v: 1, active: null, saved_at: 0,
  tabs: [
    { title: null, split: null, panels: [{ host_id: "h-prod1", title: null, tmux: null, panes: ["work", "logs"], layout, zoom: null, focus: null }] },
    { title: null, split: null, panels: [{ host_id: "h-staging1", title: null, tmux: "work", panes: ["ghost"], layout: null, zoom: null, focus: null }] },
    { title: null, split: null, panels: [{ host_id: "local", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null }] },
  ],
});
eq("旧形状往返不丢：legacyTabs → legacySessionsOf 还原组合与清单",
  legacySessionsOf(legacyTabs(legacy).tabs), legacy);
ok("主机清单为空 = 上次全部关闭 → null（入口不出现）",
  legacyTabs({ last: [], panes: [] }) === null && legacyTabs(null) === null && legacyTabs("x") === null);
ok("旧形状里挂在清单外主机上的组合不被捡起（清单是成员的权威）",
  legacyTabs({ last: ["h-prod1"], panes: [{ host_id: "h-other", sessions: ["a"] }] }).tabs.length === 1
  && legacyTabs({ last: ["h-prod1"], panes: [{ host_id: "h-other", sessions: ["a"] }] }).tabs[0].panels[0].host_id === "h-prod1");

// ── planSceneRestore：「恢复上次现场」───────────────────────────────────────
const e1 = entry("h-prod1", { tmux_session: "work", tmux_panes: ["logs"], tab_name: "构建" });
const e2 = entry("h-staging1");
const e3 = entry("h-other");
const alone = planSceneRestore(null, [e1, e2, e3]);
eq("没有存档：每条快照一张单面板标签，按快照序，结构取快照自带的", alone, {
  active: null,
  tabs: [
    { tabId: null, title: null, split: null, collapsed: false, panels: [{ hostId: "h-prod1", title: "构建", tmux: "work", panes: ["logs"], layout: null, zoom: null, focus: null, shell: null, viewId: null, content: e1 }] },
    { tabId: null, title: null, split: null, collapsed: false, panels: [{ hostId: "h-staging1", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, viewId: null, content: e2 }] },
    { tabId: null, title: null, split: null, collapsed: false, panels: [{ hostId: "h-other", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, viewId: null, content: e3 }] },
  ],
});
ok("没有存档时快照带几个格子就是几个格子（至多上限）",
  planSceneRestore(null, [entry("h", { tmux_panes: ["a", "b", "c", "d", "e", "f", "g"] })]).tabs[0].panels[0].panes.length === 5);

// 同一次运行的存档：分屏 [本机 | prod-1（主视图接 work，格子 logs）] + staging-1 单标签
const sameRun = buildWorkspaceTabs({
  active: 1,
  tabs: [
    {
      title: "构建", split: { dir: "lr", frac: 0.62, maximized: "second", focus: "second" },
      panels: [
        panel("local"),
        panel("h-prod1", { title: "构建", tmux: "work", panes: ["logs"], layout, zoom: "logs", focus: "logs" }),
      ],
    },
    { title: null, split: null, panels: [panel("h-staging1")] },
  ],
}, NOW);
const planned = planSceneRestore(sameRun, [e1, e2]);
eq("分屏跨恢复不丢：被认领的分屏标签整张恢复，另一半没有快照也照建（不带内容）", planned.tabs[0], {
  tabId: null,
  title: "构建",
  split: { dir: "lr", frac: 0.62, maximized: "second", focus: "second" },
  collapsed: false,
  panels: [
    { hostId: "local", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, viewId: null, content: null },
    { hostId: "h-prod1", title: "构建", tmux: "work", panes: ["logs"], layout, zoom: "logs", focus: "logs", shell: null, viewId: null, content: e1 },
  ],
});
eq("标签序跟存档；活动标签指向被恢复的标签", [planned.tabs.length, planned.tabs[1].panels[0].hostId, planned.active], [2, "h-staging1", 1]);
ok("快照顺序不影响恢复后的标签序（存档定序）",
  planSceneRestore(sameRun, [e2, e1]).tabs[0].panels[1].content === e1
  && planSceneRestore(sameRun, [e2, e1]).tabs[1].panels[0].content === e2);

// 同主机两张普通标签（各带自定名）：按结构签名各认各的
const twins = buildWorkspaceTabs({
  tabs: [
    { title: "build", split: null, panels: [panel("h-prod1", { panes: ["build"] })] },
    { title: "logs", split: null, panels: [panel("h-prod1", { panes: ["logs"] })] },
  ],
}, NOW);
const twinPlan = planSceneRestore(twins, [
  entry("h-prod1", { tmux_panes: ["logs"], tab_name: "logs" }),
  entry("h-prod1", { tmux_panes: ["build"], tab_name: "build" }),
]);
eq("同主机多标签：快照逆序也各归各位，标签序与格子不变",
  twinPlan.tabs.map((t) => [t.panels[0].title, t.panels[0].panes, t.panels[0].content?.tab_name]),
  [["build", ["build"], "build"], ["logs", ["logs"], "logs"]]);
const anonTwins = planSceneRestore(buildWorkspaceTabs({
  tabs: [{ title: null, panels: [panel("local")] }, { title: null, panels: [panel("local")] }],
}, NOW), [entry("local", { checkpoint: { tag: 1 } }), entry("local", { checkpoint: { tag: 2 } })]);
eq("同主机两张未改名标签：两条快照各占一张（不挤成一张、不丢一张）",
  anonTwins.tabs.map((t) => t.panels[0].content?.checkpoint), [{ tag: 1 }, { tag: 2 }]);
// 同主机分屏的两半签名可能全等（都是未改名的纯 shell）：一条快照只能认一个面板，
// 否则一条会占掉两半、另一条被挤成额外标签——恢复出来的标签数比存档多
const shellSplit = planSceneRestore(buildWorkspaceTabs({
  tabs: [{ title: null, split: { dir: "lr", frac: 0.5, maximized: null, focus: null }, panels: [panel("local"), panel("local")] }],
}, NOW), [entry("local", { checkpoint: { tag: "A" } }), entry("local", { checkpoint: { tag: "B" } })]);
eq("同主机分屏两半签名全等：两条快照各占一半，结构仍是一张分屏标签",
  [shellSplit.tabs.length, !!shellSplit.tabs[0].split, shellSplit.tabs[0].panels.map((p) => p.content?.checkpoint)],
  [1, true, [{ tag: "A" }, { tag: "B" }]]);
const twinSplits = planSceneRestore(buildWorkspaceTabs({
  tabs: [
    { title: null, split: { dir: "lr", frac: 0.5, maximized: null, focus: null }, panels: [panel("h1"), panel("h1")] },
    { title: null, split: { dir: "lr", frac: 0.5, maximized: null, focus: null }, panels: [panel("h1"), panel("h1")] },
  ],
}, NOW), [1, 2, 3, 4].map((n) => entry("h1", { checkpoint: { tag: `T${n}` } })));
eq("两张同主机同形状的分屏标签：四条快照各占一格，不增标签、不重复填",
  twinSplits.tabs.map((t) => t.panels.map((p) => p.content?.checkpoint)),
  [[{ tag: "T1" }, { tag: "T2" }], [{ tag: "T3" }, { tag: "T4" }]]);

// 视图身份：同主机分屏两半签名全等、各有稳定 id。快照按核心的采集序（创建时刻）
// 回来，与存档面板序不必一致；只有 id 能把「右半的滚回」认回右半——按结构首适认领
// 会让第一格拿走第一条条目，两半画面串台。
const idSplit = planSceneRestore(buildWorkspaceTabs({
  tabs: [{ title: null, split: { dir: "lr", frac: 0.5, maximized: null, focus: null },
    panels: [panel("local", { viewId: "v-left" }), panel("local", { viewId: "v-right" })] }],
}, NOW), [
  entry("local", { view_id: "v-right", checkpoint: { tag: "RIGHT" } }),
  entry("local", { view_id: "v-left", checkpoint: { tag: "LEFT" } }),
]);
eq("视图身份认领：同签名分屏两半按 id 各回各位（逆序快照也不串台），计划带上 id",
  [idSplit.tabs.length, idSplit.tabs[0].panels.map((p) => p.content?.checkpoint), idSplit.tabs[0].panels.map((p) => p.viewId)],
  [1, [{ tag: "LEFT" }, { tag: "RIGHT" }], ["v-left", "v-right"]]);
// 身份优先于签名：名字在两次运行间漂移过，id 仍把它认回同一格
const idDrift = planSceneRestore(buildWorkspaceTabs({
  tabs: [{ title: null, panels: [panel("h-prod1", { viewId: "v-a", title: "新名字", panes: ["build"] })] }],
}, NOW), [entry("h-prod1", { view_id: "v-a", tab_name: "旧名字", checkpoint: { tag: "kept" } })]);
eq("身份优先于结构签名：名字/格子有出入也按 id 认回，结构取存档",
  [idDrift.tabs.length, idDrift.tabs[0].panels[0].title, idDrift.tabs[0].panels[0].panes, idDrift.tabs[0].panels[0].content?.checkpoint],
  [1, "新名字", ["build"], { tag: "kept" }]);
// 存档没有这个 id（旧档/升级中）：退回结构签名，不被陌生 id 挡掉
const idGhost = planSceneRestore(buildWorkspaceTabs({
  tabs: [{ title: null, panels: [panel("h-prod1", { panes: ["logs"] })] }],
}, NOW), [entry("h-prod1", { view_id: "v-ghost", tmux_panes: ["logs"] })]);
eq("身份认不到（旧档无 id）时退回结构签名认领", [idGhost.tabs.length, !!idGhost.tabs[0].panels[0].content], [1, true]);
// id 与主机都要对得上：跨主机脏档撞 id 不许张冠李戴
const idCrossHost = planSceneRestore(buildWorkspaceTabs({
  tabs: [{ title: null, panels: [panel("h-a", { viewId: "v-x" })] }],
}, NOW), [entry("h-b", { view_id: "v-x" })]);
eq("身份须连同主机：跨主机的同 id 条目不被认领（自成标签）",
  [idCrossHost.tabs.length, idCrossHost.tabs[0].panels.length, idCrossHost.tabs[0].panels[0].hostId, !!idCrossHost.tabs[0].panels[0].content],
  [1, 1, "h-b", true]);

// 存档定不了的条目追加在后；没被认领的标签不恢复
const partial = planSceneRestore(sameRun, [e1, e3]);
eq("认不到的快照条目按自带形状追加在后；没被认领的标签不恢复",
  [partial.tabs.length, partial.tabs[1].panels[0].hostId, partial.tabs[1].panels[0].content, partial.active],
  [2, "h-other", e3, null]);

// 宽松匹配：自定名或格子与快照有出入时结构取存档、内容取快照
const drifted = buildWorkspaceTabs({
  tabs: [{ title: null, split: null, panels: [panel("h-prod1", { title: "新名字", tmux: "work", panes: ["logs", "build"], layout, zoom: null, focus: "build" })] }],
}, NOW);
const loosePlan = planSceneRestore(drifted, [entry("h-prod1", { tmux_session: "work", tmux_panes: ["logs"], tab_name: "旧名字" })]);
eq("宽松匹配（主机与主视图会话相同）：结构取存档", loosePlan.tabs[0].panels[0], {
  hostId: "h-prod1", title: "新名字", tmux: "work", panes: ["logs", "build"], layout, zoom: null, focus: "build", shell: null, viewId: null,
  content: entry("h-prod1", { tmux_session: "work", tmux_panes: ["logs"], tab_name: "旧名字" }),
});
ok("宽松匹配不许跨主视图会话：快照记着接 work、存档是普通 shell → 条目自成标签",
  planSceneRestore(drifted, [entry("h-prod1")]).tabs.length === 1
  && planSceneRestore(drifted, [entry("h-prod1")]).tabs[0].split === null);

// 存档比快照旧得多（中间那次运行没武装）：不作证
const stale = { ...sameRun, saved_at: NOW - 3 * 24 * 3600_000 };
eq("存档陈旧：条目各成标签，不借结构（不会凭旧存档多连一台主机）",
  planSceneRestore(stale, [e1, e2]), planSceneRestore(null, [e1, e2]));
eq("旧形状换算来的存档没有写入时刻：同样不作证", planSceneRestore(fromLegacy, [e1]), planSceneRestore(null, [e1]));
ok("存档比快照新（上次是强杀退出）：照常借结构", planSceneRestore(sameRun, [e1]).tabs[0].split !== null);
ok("单面板标签被认领：存档里的名字优先（它至少与快照一样新）",
  planSceneRestore(buildWorkspaceTabs({ tabs: [{ title: "存档名", panels: [panel("h-staging1")] }] }, NOW), [e2])
    .tabs[0].panels[0].title === "存档名");
ok("本机 shell：快照自带的 shell 进计划（旧存档没有字段也能恢复）",
  planSceneRestore(null, [entry("local", { local_shell: "/usr/bin/fish" })]).tabs[0].panels[0].shell === "/usr/bin/fish");
ok("本机 shell：被认领时存档缺省取快照的；名字漂移仍按 shell 认回同一张",
  planSceneRestore(buildWorkspaceTabs({ tabs: [{ title: null, panels: [panel("local")] }] }, NOW),
    [entry("local", { local_shell: "/usr/bin/fish" })]).tabs[0].panels[0].shell === "/usr/bin/fish"
  && planSceneRestore(buildWorkspaceTabs({ tabs: [{ title: null, panels: [panel("local", { shell: "/bin/zsh" })] }] }, NOW),
    [entry("local", { local_shell: "/bin/zsh", tab_name: "旧名" })]).tabs[0].panels[0].shell === "/bin/zsh");
// 同主机两张本机标签各用各的 shell：两者都「无 tmux、无格子、未改名」，签名只差 shell。
// 手拖过标签序后条目序与存档序不同，必须靠 shell 各认各的（认错 = 滚回画面串台）
const twoShells = buildWorkspaceTabs({
  tabs: [
    { title: null, split: null, panels: [panel("local", { shell: "/bin/zsh" })] },
    { title: null, split: null, panels: [panel("local", { shell: "/usr/bin/fish" })] },
  ],
}, NOW);
eq("两张本机标签各用各的 shell：快照逆序也各归各位",
  planSceneRestore(twoShells, [
    entry("local", { local_shell: "/usr/bin/fish", checkpoint: { tag: "fish" } }),
    entry("local", { local_shell: "/bin/zsh", checkpoint: { tag: "zsh" } }),
  ]).tabs.map((t) => [t.panels[0].shell, t.panels[0].content?.checkpoint.tag]),
  [["/bin/zsh", "zsh"], ["/usr/bin/fish", "fish"]]);
ok("宽松匹配不跨不同 shell：两边都有值且不同 = 另一张本机标签",
  (() => {
    const p = planSceneRestore(buildWorkspaceTabs({
      tabs: [{ title: null, panels: [panel("local", { shell: "/bin/zsh" })] }],
    }, NOW), [entry("local", { local_shell: "/usr/bin/fish" })]);
    return p.tabs.length === 1 && p.tabs[0].panels[0].shell === "/usr/bin/fish"
      && p.tabs[0].panels[0].content?.local_shell === "/usr/bin/fish";
  })());
ok("重连计划照存档带 shell",
  planWorkspaceRestore(buildWorkspaceTabs({ tabs: [{ title: null, panels: [panel("local", { shell: "/opt/homebrew/bin/fish" })] }] }, NOW))
    .tabs[0].panels[0].shell === "/opt/homebrew/bin/fish");
ok("形状版本不认识、或一张标签都没有的存档不作证", planSceneRestore({ ...sameRun, v: 2 }, [e1]).tabs.length === 1
  && planSceneRestore({ ...sameRun, tabs: [] }, [e1]).tabs.length === 1);

// ── planWorkspaceRestore：「重连上次会话」─────────────────────────────────
const wsPlan = planWorkspaceRestore(sameRun);
eq("照存档逐标签重建，不带内容；分屏与自定名原样", wsPlan, {
  active: 1,
  tabs: [
    { tabId: null, title: "构建", split: { dir: "lr", frac: 0.62, maximized: "second", focus: "second" },
      collapsed: false,
      panels: [
        { hostId: "local", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, viewId: null, content: null },
        { hostId: "h-prod1", title: "构建", tmux: "work", panes: ["logs"], layout, zoom: "logs", focus: "logs", shell: null, viewId: null, content: null },
      ] },
    { tabId: null, title: null, split: null, collapsed: false, panels: [{ hostId: "h-staging1", title: null, tmux: null, panes: [], layout: null, zoom: null, focus: null, shell: null, viewId: null, content: null }] },
  ],
});
eq("单面板标签的自定名落在面板上", planWorkspaceRestore(twins).tabs.map((t) => t.panels[0].title), ["build", "logs"]);
ok("没有可恢复的结构 → null", planWorkspaceRestore(null) === null
  && planWorkspaceRestore({ ...sameRun, v: 2 }) === null && planWorkspaceRestore({ ...sameRun, tabs: [] }) === null);
eq("面板总数 = 进度分母（分屏算两个）", planPanelCount(wsPlan), 3);

// ── planLiveRehydrate：WebView 重载后按身份把标签现场认回来 ────────────────
// Tauri 在 WebView 内容进程被系统回收后自动 reload（macOS 长时间运行常见）：
// 核心会话还在，前端的自定名/顺序/收纳/分屏组全丢。只用 view_id 身份认领；存档
// 可能来自上一次运行，按主机/形状宽松猜会把名字张冠李戴，认不到就用句柄事实。
const liveSession = (id, hostId, extra = {}) => ({ id, host_id: hostId, host_name: hostId, view_id: null, tab_name: null, ...extra });
const tabSummary = (t) => (t.kind === "group"
  ? [t.kind, t.group.main, t.group.second, t.group.name, t.tabId, t.collapsed,
    t.group.members.map((m) => [m.sid, m.title])]
  : [t.kind, t.sid, t.title, t.tabId, t.collapsed]);
const rehydrateArch = buildWorkspaceTabs({
  active: 0,
  tabs: [
    { tabId: "t-a", title: "prod-1", split: null, collapsed: false, panels: [panel("local", { viewId: "v-1" })] },
    { tabId: "t-b", title: "构建组", split: { dir: "lr", frac: 0.35, maximized: "second", focus: "second" }, collapsed: true, panels: [
      panel("local", { title: "左闸", viewId: "v-2" }),
      panel("local", { title: "右闸", viewId: "v-3" }),
    ] },
  ],
}, NOW);
const rehydrated = planLiveRehydrate(rehydrateArch, [
  liveSession("s-3", "local", { view_id: "v-3", tab_name: "右闸" }),
  liveSession("s-1", "local", { view_id: "v-1" }),
  liveSession("s-new", "local", { tab_name: "用过才建的" }),
  liveSession("s-2", "local", { view_id: "v-2", tab_name: "左闸（现名）" }),
]);
eq("身份认领：顺序按存档、句柄名比存档新、收纳随标签；两格都认回的分屏整组重建、未认领接后",
  rehydrated.tabs.map(tabSummary), [
    ["session", "s-1", "prod-1", "t-a", false], // 句柄无名 → 存档面板名托底
    ["group", "s-2", "s-3", "构建组", "t-b", true, // 分屏 = 一张组标签，身份整组认领
      [["s-2", "左闸（现名）"], ["s-3", "右闸"]]], // 句柄名优先于存档里的旧面板名
    ["session", "s-new", "用过才建的", null, false], // 未入档：名字用句柄事实、排最后
  ]);
eq("分屏组的形状字段随存档回来（方向/占比/最大化/落焦）", (() => {
  const g = rehydrated.tabs[1].group;
  return [g.dir, g.frac, g.maximized, g.focus];
})(), ["lr", 0.35, "second", "second"]);
// matched 是「存档就是本运行现场」的判据：唯它 >0 时才允许武装并照常落盘
eq("matched = 身份认领到的存档面板数", rehydrated.matched, 3);
eq("上一轮运行的存档（view_id 全不认识）不作证：只回句柄名、按入参序",
  planLiveRehydrate(rehydrateArch, [
    liveSession("s-x", "local", { view_id: "v-old-1", tab_name: "甲" }),
    liveSession("s-y", "local", { view_id: "v-old-2" }),
  ]).tabs.map(tabSummary),
  [["session", "s-x", "甲", null, false], ["session", "s-y", null, null, false]]);
eq("脏档一条都认不到时 matched=0（调用方不得武装，否则覆盖上一轮现场）",
  planLiveRehydrate(rehydrateArch, [liveSession("s-x", "local", { view_id: "v-old-1" })]).matched, 0);
ok("view_id 相同但主机不同不认领（跨运行脏档撞 id）", (() => {
  const arch = buildWorkspaceTabs({ tabs: [
    { tabId: "t-h", title: "别人的", split: null, panels: [panel("local", { viewId: "v-9" })] },
  ] }, NOW);
  const p = planLiveRehydrate(arch, [liveSession("s-1", "h-other", { view_id: "v-9", tab_name: "我的" })]);
  return p.tabs.length === 1 && p.tabs[0].kind === "session" && p.tabs[0].sid === "s-1"
    && p.tabs[0].title === "我的" && p.tabs[0].tabId === null && p.matched === 0;
})());
ok("存档里同一标签身份重复出现时只给第一条（身份不复用）", (() => {
  const arch = buildWorkspaceTabs({ tabs: [
    { tabId: "t-dup", title: null, split: null, panels: [panel("local", { viewId: "v-1" })] },
    { tabId: "t-dup", title: null, split: null, panels: [panel("local", { viewId: "v-2" })] },
  ] }, NOW);
  const p = planLiveRehydrate(arch, [
    liveSession("s-1", "local", { view_id: "v-1" }),
    liveSession("s-2", "local", { view_id: "v-2" }),
  ]);
  return p.tabs.length === 2 && p.tabs[0].tabId === "t-dup" && p.tabs[1].tabId === null;
})());
eq("分屏只认回一半：降级为单格标签（不虚构缺失的另一格），收纳仍继承",
  planLiveRehydrate(rehydrateArch, [
    liveSession("s-2", "local", { view_id: "v-2", tab_name: "左闸（现名）" }),
  ]).tabs.map(tabSummary),
  [["session", "s-2", "左闸（现名）", "t-b", true]]);
eq("没有存档：全部按句柄名与入参序（名字仍不回落 host_name）",
  planLiveRehydrate(null, [liveSession("s-1", "local", { tab_name: "甲" }), liveSession("s-2", "local")])
    .tabs.map(tabSummary),
  [["session", "s-1", "甲", null, false], ["session", "s-2", null, null, false]]);

// ── mapLayoutKeys：运行时 viewId ↔ 存档 tmux 会话名的边界翻译 ─────────────
// 布局树在运行态按视图 id 记（改名不动树，KI-163）；存档/恢复边界才换名字。
const runtimeTree = {
  dir: "row", w: 1, kids: [
    { key: "v-main", w: 3 },
    { dir: "col", w: 1, kids: [{ key: "v-work", w: 1 }, { key: "v-logs", w: 1 }] },
  ],
};
const nameOf = (k) => ({ "v-main": ":main", "v-work": "work", "v-logs": "logs" }[k] ?? null);
eq("导出：viewId 树翻成存档名树（结构与占比不动）", mapLayoutKeys(runtimeTree, nameOf), {
  dir: "row", w: 1, kids: [
    { key: ":main", w: 3 },
    { dir: "col", w: 1, kids: [{ key: "work", w: 1 }, { key: "logs", w: 1 }] },
  ],
});
eq("导入：存档名树翻回 viewId 树（恢复时按新会话的视图 id 套用）",
  mapLayoutKeys({ dir: "row", w: 1, kids: [{ key: ":main", w: 3 }, { dir: "col", w: 1, kids: [{ key: "work", w: 1 }, { key: "logs", w: 1 }] }] },
    (k) => ({ ":main": "v-main", work: "v-work", logs: "v-logs" }[k] ?? null)),
  runtimeTree);
eq("已不在的视图摘掉，权重让给兄弟（一格 Gone 不连坐整棵树）",
  mapLayoutKeys({ dir: "row", w: 1, kids: [{ key: "v-main", w: 1 }, { key: "v-gone", w: 3 }] }, nameOf),
  { key: ":main", w: 1 });
eq("摘空 → null（整树作废，回自动平铺）", mapLayoutKeys({ key: "v-gone", w: 1 }, nameOf), null);
eq("叶子翻不出名字 → null", mapLayoutKeys({ key: "v-x", w: 1 }, nameOf), null);

{
  const { restoreDestination } = load("workspace/restore.ts");
  const a = {hostId:"A"}, b = {hostId:"B"}, old = {hostId:"B"}, recent = {hostId:"B"};
  const plan = {active:0, tabs:[
    {tabId:"pair", panels:[a,b], split:{focus:"main", maximized:"second"}},
    {tabId:null, panels:[old]}, {tabId:"last", panels:[recent]},
  ]};
  const visits = [{host:"B",tab:"last"}];
  eq("按主机恢复最大化窗格", restoreDestination(plan, () => true, visits).panel === b, true);
  eq("按主机不误投存活的另一格", restoreDestination(plan, p => p === a, visits), {panel:undefined, emptyHost:"B"});
  eq("同主机按访问顺序回退", restoreDestination(plan, p => p !== b, visits).panel === recent, true);
  eq("旧标签无稳定身份仍能回退到同机", restoreDestination(plan, p => p === old, []).panel === old, true);
  eq("全局布局保留另一格回退规则", restoreDestination(plan, p => p !== b, null).panel === a, true);
}
{
  const { hostHints, endpointText, distinctLabels } = load("workspace/identity.ts");
  const h = {id:"a", name:"edge", username:"ops", address:"::1", port:22};
  const k = {...h,id:"b", name:"EDGE"};
  eq("单台主机保持简洁", hostHints([h]).size, 0);
  eq("IPv6 端点保留端口边界", endpointText(h), "ops@[::1]:22");
  eq("同名同账号按端口区分", hostHints([h,{...k,port:2222}]).get("b"), ":2222");
  eq("同名同账号按地址区分", hostHints([h,{...k,address:"::2"}]).get("b"), "::2");
  eq("同地址多账号常显账号", hostHints([h,{...k,name:"test",username:"root"}]).get("b"), "root");
  const names = new Map([["a","日志"],["b","日志"]]);
  const labels = distinctLabels([{id:"a",host_id:"A"},{id:"b",host_id:"B"}], names, new Map());
  eq("跨主机同名标签不加后缀", [...labels.values()], ["日志","日志"]);
}
{
  const { mergePersistentRefs } = load("workspace/persistent.ts");
  const local = [
    { host_id: "h-a", session_id: "1".repeat(32), session_epoch: "2".repeat(32), name: "自定义新名", cols: 80, rows: 24, last_cursor_event: 0, last_cursor_byte: 0 },
  ];
  const live = new Map([
    ["h-a", [
      { host_id: "h-a", session_id: "1".repeat(32), session_epoch: "2".repeat(32), name: "远端初始名", cols: 120, rows: 32, last_cursor_event: 0, last_cursor_byte: 0, foreground_agent: "codex" },
      { host_id: "h-a", session_id: "3".repeat(32), session_epoch: "4".repeat(32), name: "他端会话", cols: 100, rows: 30, last_cursor_event: 0, last_cursor_byte: 0 },
    ]],
  ]);
  const merged = mergePersistentRefs(local, live);
  eq("远端同步保留本机改名且同步几何与前台工具", [merged[0].name, merged[0].cols, merged[0].foreground_agent], ["自定义新名", 120, "codex"]);
  eq("纯远端新建会话沿用远端名称", merged[1].name, "他端会话");
}

console.log(`\nworkspace-model: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
