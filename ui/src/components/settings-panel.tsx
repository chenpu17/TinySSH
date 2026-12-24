import { BetaMigration } from "./beta-migration";
import { ConnectionArchive } from "./connection-archive";
import { LocalSshSyncCard } from "./local-ssh-sync";
// 设置面板（App.tsx 拆分②）：单实例六分类对话框（外观/快捷键/终端/输出触发器/凭据/关于）。
// 从 App.tsx 原样出仓——全部状态与动作仍归 App()（切分类草稿丢弃守卫、关闭即清草稿、
// useDialogFocus 焦点陷阱都留在宿主），本组件只收 props 呈现，零语义变更。
// 例外：P2-b 输出触发器卡的草稿态是**面板本地**（TriggersCard 内聚，关面板即弃）。
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  APP_VERSION, buildBugReportUrl,
  APPEARANCES, FONT_DEFAULT, FONT_MAX, FONT_MIN, PALETTES, SETTINGS_CATS,
  fmtBytes, friendlyError,
  settingsCatIcon, settingsCatLabel,
  TERM_CURSOR_STYLES, TERM_FONTS, TERM_LETTER_SPACINGS, TERM_LINE_HEIGHTS, TERM_LINE_HEIGHT_DEFAULT,
  TERM_SCROLLBACK_DEFAULT, TERM_SCROLLBACKS, TERM_WHEEL_RATES,
  type Appearance, type SettingsCat, type TermCursorStyle, type TermWheelRate,
} from "../app-data";
import {
  defaultKeymap, KEYMAP_ACTIONS, KEYMAP_SETTING, formatBinding, parseKeymap, sameBinding,
  type Binding, type KeyActionId,
} from "../keymap";
import { ZOOM_LEVELS, setZoomScale, zoomReset } from "../zoom";
import { UI_FONT_SCALES, type UiFontScale } from "../ui-scale";
import { UI_DENSITIES, type UiDensity } from "../ui-density";
import { isMacPlatform } from "../actions";
import type { AssistBallSize } from "./assist-ball";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { inTauri, invoke } from "../adapter/bridge";
import type { Host, IdentityMeta, IdentityReq, LocalShell, TriggerRule, UpdateCheck, UpdaterInfo } from "../adapter/wire";
import { IconMinus, IconPlus, IconTerminal, IconTrash, IconX } from "../icons";
import { SelfMeterDetail } from "../self-meter";
import { t, LOCALE_OPTIONS, type Locale } from "../i18n";
import type { StartupMode } from "../app-data";
import { isMobilePlatform } from "../platform";
import { SecretInput } from "./secret-input";

// ── 设置草稿持久化（仅非机密字段）──────────────────────────────────────────
// 纪律：密码、私钥**绝不**写入 localStorage/sessionStorage——机密
// 字段保持「关闭即丢」，重启后只能重填。这里只存凭据名称等非密钥输入；
// 键名统一加前缀，读写失败（隐私模式/配额满）静默降级。
const DRAFT_KEY_PREFIX = "ui.settingsDraft.";

function readDraft(field: string): string | null {
  try { return localStorage.getItem(DRAFT_KEY_PREFIX + field); } catch { return null; }
}

function writeDraft(field: string, value: string): boolean {
  try {
    const key = DRAFT_KEY_PREFIX + field;
    if (value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch { return false; } // 草稿持久化是可选项：失败不影响设置本身，由调用方提示
}

function clearDraft(...fields: string[]) {
  for (const field of fields) {
    try { localStorage.removeItem(DRAFT_KEY_PREFIX + field); } catch { /* 同上 */ }
  }
}

// ── 终端字体可用性检测（任务 1）────────────────────────────────────────────
// 选中字体族在本机不存在时，终端只会静默回退到字体栈后备，用户看不出「字体没装上」。
// 检测以 canvas measureText 宽度差异为准：同一段样例文本，装了字体与回退 generic
// 的宽度必然不同（monospace 同宽度的情况再以 serif 兜底复核，避免 Menlo 这类
// 「与系统 monospace 同度量」的误报）。document.fonts.check 只用于决定是否要显式
// load 内置 @font-face——系统字体可能 check 为 true 却实际量不出来，不能作准。
const FONT_PROBE_SENTINEL = "__tinyssh_font_probe_missing__";
const FONT_PROBE_SAMPLE = "mmmmmmmmmmlliWWW@#0123456789中文测试";
const FONT_PROBE_TOLERANCE = 0.5;

// 每个字体选项声明的「主字体」候选：任一存在即视为可用（如 Cascadia Mono / Code、
// SF Mono / Menlo / Monaco）。system = ui-monospace 通用关键字，恒可用，不检测。
const FONT_PROBE_FAMILIES: Record<string, string[]> = {
  maple: ["Maple Mono CN Term"],
  jetbrains: ["JetBrains Mono Term"],
  "jetbrains-nerd": ["JetBrainsMono Nerd Font", "JetBrainsMono NF"],
  cascadia: ["Cascadia Mono", "Cascadia Code"],
  consolas: ["Consolas"],
  menlo: ["SF Mono", "Menlo", "Monaco"],
  sarasa: ["Sarasa Mono SC", "Sarasa Mono CL", "Sarasa Fixed SC", "Sarasa Term SC"],
  "noto-cjk": ["Noto Sans Mono CJK SC", "Noto Sans Mono CJK", "Noto Sans Mono"],
  fira: ["Fira Code", "Fira Mono"],
  "source-code-pro": ["Source Code Pro"],
  "ibm-plex": ["IBM Plex Mono"],
  ubuntu: ["Ubuntu Mono"],
  system: [],
};

let fontProbeCtx: CanvasRenderingContext2D | null | undefined;
function getFontProbeCtx(): CanvasRenderingContext2D | null {
  if (fontProbeCtx !== undefined) return fontProbeCtx;
  try { fontProbeCtx = document.createElement("canvas").getContext("2d"); }
  catch { fontProbeCtx = null; }
  return fontProbeCtx;
}

function cssFontFamily(name: string): string {
  return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function measureFont(ctx: CanvasRenderingContext2D, familySpec: string): number {
  ctx.font = `72px ${familySpec}`;
  return ctx.measureText(FONT_PROBE_SAMPLE).width;
}

/** 单个字体族是否可用：与两种 generic 回退的宽度都无差异 → 视为未安装。 */
function fontFamilyAvailable(name: string): boolean {
  const ctx = getFontProbeCtx();
  if (!ctx) return true; // 量不了就不误报
  const quoted = cssFontFamily(name);
  // 哨兵：确认「不存在的字体 → 落到 generic」这条链路在当前环境成立；异常则不误报。
  const mono = measureFont(ctx, "monospace");
  if (Math.abs(measureFont(ctx, `${cssFontFamily(FONT_PROBE_SENTINEL)}, monospace`) - mono) > FONT_PROBE_TOLERANCE) {
    return true;
  }
  // monospace 同度量（如 macOS 选 Menlo）时，serif 回退仍会因等宽/比例字形而露差异。
  for (const generic of ["monospace", "serif"] as const) {
    const baseline = measureFont(ctx, generic);
    if (Math.abs(measureFont(ctx, `${quoted}, ${generic}`) - baseline) > FONT_PROBE_TOLERANCE) return true;
  }
  return false;
}

type FontProbeState = { fontId: string; missing: string[] };

/** 检测某字体选项：主字体候选全部缺失时返回候选名（用于就地提示）。 */
function probeTermFont(fontId: string): FontProbeState {
  const families = FONT_PROBE_FAMILIES[fontId] ?? [];
  if (families.length === 0) return { fontId, missing: [] };
  return { fontId, missing: families.some((f) => fontFamilyAvailable(f)) ? [] : families };
}

interface SettingsPanelProps {
  legacyTmux: boolean;
  changeLegacyTmux: (enabled: boolean) => void;
  // 呈现框架
  settingsCat: SettingsCat;
  switchSettingsCat: (next: SettingsCat) => void;
  closeSettings: () => void;
  settingsPanelRef: { current: HTMLDivElement | null };
  appVersion: string | null;
  // i18n 轮：界面语言（宿主持有 state——变化触发全树重渲染刷新 t() 读数；持久化在宿主）
  locale: Locale;
  onChangeLocale: (l: Locale) => void;
  // 版本号轮：编译时间（build.rs 注入；演示域 null → 关于卡略去「编译于」段）
  buildTime: string | null;
  // 发布轮：版本检查结果（启动静默查一次；null=未返回或演示域未启用检查）
  updateInfo: UpdateCheck | null;
  // 发布轮：诊断包导出（动作在宿主，toast 带「打开所在文件夹」；本面板只呈现按钮）
  diagBusy: boolean;
  onExportDiagnostics: () => void;
  // updater 轮：自动更新能力面（demo 域 null；supported 只在 macOS+真公钥构建 true）
  updaterCap: UpdaterInfo | null;
  updaterBusy: boolean;
  updaterProgress?: { downloaded: number; total?: number | null } | null;
  onAutoUpdate: () => void;
  // 本轮：手动检测更新（启动自动检测之外的随时入口；结果 toast 三态如实）
  checkBusy: boolean;
  onCheckUpdate: () => void;
  // KI-063：打开外部链接的唯一入口（宿主统一弹失败 toast，不再静默 catch）
  onOpenUrl: (url: string) => void;
  // 外观与字号/缩放
  appearance: Appearance;
  changeAppearance: (a: Appearance) => void;
  palette: string;
  changePalette: (id: string) => void;
  fontSize: number;
  changeFontSize: (n: number) => void;
  zoomLevel: number;
  // 界面字号（KI-024 口径②）：只作用于应用界面文字，终端字号与整窗缩放各自独立
  uiFontScale: UiFontScale;
  changeUiFontScale: (n: UiFontScale) => void;
  // 界面密度（#24）：紧凑档压矮四条 chrome，给终端多留纵向空间
  uiDensity: UiDensity;
  changeUiDensity: (d: UiDensity) => void;
  // 专注模式底部资源条（用户反馈 #21）：默认开，关掉后专注态仍是纯终端
  focusMetrics: boolean;
  onChangeFocusMetrics: (on: boolean) => void;
  // 自动横屏（GitHub #45，仅移动端卡片）：系统旋转锁打开时也按物理朝向转屏
  autoRotate: boolean;
  onChangeAutoRotate: (on: boolean) => void;
  // 桌面端助力球（仅桌面卡片，默认关）：手机远程桌面触控控制本机时开启，
  // 右缘常显与移动端同一面板；移动端始终显示，不受此开关影响
  desktopAssist: boolean;
  onChangeDesktopAssist: (on: boolean) => void;
  // 球大小三档（两平台同卡）：--assist-ball-size 落地，设备级偏好
  assistBallSize: AssistBallSize;
  onChangeAssistBallSize: (s: AssistBallSize) => void;
  // 快捷键
  keymap: Record<KeyActionId, Binding>;
  /** 单条重置（宿主校验默认键是否已被别的动作占用，冲突则拒绝并提示） */
  resetKeyBinding: (id: KeyActionId) => void;
  keyCapture: KeyActionId | null;
  setKeyCapture: (v: KeyActionId | null) => void;
  applyKeymap: (km: Record<KeyActionId, Binding>) => void;
  persistSetting: (key: string, value: string) => void;
  // 终端行为
  pasteGuard: boolean;
  changePasteGuard: (v: boolean) => void;
  copyOnSelect: boolean;
  changeCopyOnSelect: (v: boolean) => void;
  bellNotify: boolean;
  changeBellNotify: (v: boolean) => void;
  // P2-c：OSC 52 写剪贴板策略（allow/ask/deny，默认 ask）
  osc52Policy: "allow" | "ask" | "deny";
  changeOsc52Policy: (v: "allow" | "ask" | "deny") => void;
  // 本地终端一等公民轮：本机默认 shell（id 空串=系统默认 $SHELL/PowerShell 回退）
  localShells: LocalShell[];
  localShellId: string;
  onChangeLocalShell: (id: string) => void;
  // 本地终端补充：启动自动打开（默认开；关掉后冷启动零本地 shell）
  startupMode: StartupMode;
  onChangeStartup: (mode: StartupMode) => void;
  // P0 终端品质轮：外观五项 + 连字（状态与即时应用在宿主，本面板只呈现）
  termFont: string;
  onChangeTermFont: (id: string) => void;
  termLigatures: boolean;
  onChangeTermLigatures: (on: boolean) => void;
  termCursorStyle: TermCursorStyle;
  onChangeTermCursorStyle: (s: TermCursorStyle) => void;
  termCursorBlink: boolean;
  onChangeTermCursorBlink: (on: boolean) => void;
  termScrollback: number;
  onChangeTermScrollback: (n: number) => void;
  termLetterSpacing: number;
  onChangeTermLetterSpacing: (n: number) => void;
  termLineHeight: number;
  onChangeTermLineHeight: (n: number) => void;
  // 舒适阅读预设（主题⑧轮）：一键 16px / 1.30 / 关闪烁 / 零字距，可撤销
  comfortActive: boolean;
  onApplyComfortPreset: () => void;
  onUndoComfortPreset: () => void;
  // 滚轮上报频率（tmux/全屏 TUI 鼠标上报路径；auto=跟随显示刷新率）
  termWheelRate: TermWheelRate;
  onChangeTermWheelRate: (r: TermWheelRate) => void;
  // 凭据库（显式提交；草稿状态仍在宿主——切分类守卫与关闭清理都依赖它）
  identities: IdentityMeta[];
  hosts: Host[];
  referencedIdentityIds: Set<string>;
  refreshArchive: () => void;
  localSshPreselectHostId?: string | null;
  onClearLocalSshPreselect?: () => void;
  credNewOpen: boolean;
  setCredNewOpen: (v: boolean) => void;
  credNewErr: string | null;
  setCredNewErr: (v: string | null) => void;
  credNewOk: IdentityMeta | null;
  setCredNewOk: (v: IdentityMeta | null) => void;
  credLabel: string;
  setCredLabel: (v: string) => void;
  credPem: string;
  setCredPem: (v: string) => void;
  credPass: string;
  setCredPass: (v: string) => void;
  credBusy: boolean;
  credErr: string | null;
  setCredErr: (v: string | null) => void;
  credDraftTo: SettingsCat | null;
  setCredDraftTo: (v: SettingsCat | null) => void;
  discardCredDraft: () => void;
  submitNewIdentity: (req: IdentityReq) => Promise<void>;
  setConfirm: (c: { kind: "deleteIdentity"; id: string; label: string } | null) => void;
  /** P2-b 输出触发器：读（宿主包 invoke）/整卡保存（返回归一后的规则）。 */
  loadTriggers: () => Promise<TriggerRule[]>;
  saveTriggers: (rules: TriggerRule[]) => Promise<TriggerRule[]>;
}

export function SettingsPanel({
  legacyTmux, changeLegacyTmux,
  settingsCat, switchSettingsCat, closeSettings, settingsPanelRef, appVersion, buildTime, locale, onChangeLocale,
  updateInfo, diagBusy, onExportDiagnostics, updaterCap, updaterBusy, updaterProgress, onAutoUpdate, checkBusy, onCheckUpdate, onOpenUrl,
  appearance, changeAppearance, palette, changePalette, fontSize, changeFontSize, zoomLevel,
  uiFontScale, changeUiFontScale, uiDensity, changeUiDensity, focusMetrics, onChangeFocusMetrics,
  autoRotate, onChangeAutoRotate,
  desktopAssist, onChangeDesktopAssist, assistBallSize, onChangeAssistBallSize,
  keymap, resetKeyBinding, keyCapture, setKeyCapture, applyKeymap, persistSetting,
  pasteGuard, changePasteGuard, copyOnSelect, changeCopyOnSelect, bellNotify, changeBellNotify,
  osc52Policy, changeOsc52Policy,
  localShells, localShellId, onChangeLocalShell, startupMode, onChangeStartup,
  termFont, onChangeTermFont, termLigatures, onChangeTermLigatures,
  termCursorStyle, onChangeTermCursorStyle, termCursorBlink, onChangeTermCursorBlink,
  termScrollback, onChangeTermScrollback, termLetterSpacing, onChangeTermLetterSpacing,
  termLineHeight, onChangeTermLineHeight,
  comfortActive, onApplyComfortPreset, onUndoComfortPreset,
  termWheelRate, onChangeTermWheelRate,
  identities, hosts, referencedIdentityIds,
  refreshArchive, localSshPreselectHostId, onClearLocalSshPreselect, credNewOpen, setCredNewOpen, credNewErr, setCredNewErr, credNewOk, setCredNewOk,
  credLabel, setCredLabel, credPem, setCredPem, credPass, setCredPass,
  credBusy, credErr, setCredErr, credDraftTo, setCredDraftTo, discardCredDraft, submitNewIdentity, setConfirm,
  loadTriggers, saveTriggers,
}: SettingsPanelProps) {
  const mobilePlatform = isMobilePlatform();
  const cats = SETTINGS_CATS;
  // 终端字体可用性（任务 1）：只在终端分类可见时探测；结果按「字体 + 缺失集合」去重，
  // 防抖 150ms，并在 document.fonts.ready 后复核（内置 @font-face 可能异步加载）。
  const [fontProbe, setFontProbe] = useState<FontProbeState | null>(null);
  const [fontProbeNonce, setFontProbeNonce] = useState(0);
  const fontProbeSigRef = useRef("");
  useEffect(() => {
    if (settingsCat !== "terminal") return;
    let cancelled = false;
    const families = FONT_PROBE_FAMILIES[termFont] ?? [];
    const publish = () => {
      if (cancelled) return;
      const next = probeTermFont(termFont);
      const sig = `${next.fontId}:${next.missing.join("|")}`;
      if (sig === fontProbeSigRef.current) return; // 结果没变不触发渲染
      fontProbeSigRef.current = sig;
      setFontProbe(next);
    };
    const timer = setTimeout(() => {
      const fontSet = document.fonts;
      if (!fontSet) { publish(); return; }
      // 内置字体：check 为 false 时显式 load；系统字体 load 是即时 no-op。
      const loads = families
        .filter((f) => {
          try { return !fontSet.check(`12px ${cssFontFamily(f)}`); } catch { return false; }
        })
        .map((f) => fontSet.load(`12px ${cssFontFamily(f)}`).catch(() => [] as FontFace[]));
      // 等显式 load 与 document.fonts.ready 都落定再判决：内置字体未加载完就测会误报缺失。
      void Promise.all([...loads, fontSet.ready]).then(publish).catch(publish);
    }, 150);
    // 窗口聚焦回来时重测一次（用户可能刚在系统里装了字体，不必重开设置）。
    const onFocus = () => { if (!cancelled) publish(); };
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [termFont, settingsCat, fontProbeNonce]);
  // 凭据表单只有「名称」是非机密字段：跨关闭保留草稿；私钥/口令保持「关闭即丢」，
  // 绝不写入 localStorage/sessionStorage（机密纪律）。表单重新展开且宿主内存态为空时
  // 回填一次——关闭设置时宿主会清空 credLabel，这里是恢复入口。
  useEffect(() => {
    if (!credNewOpen || credLabel !== "") return;
    const draft = readDraft("credential.label");
    if (draft) setCredLabel(draft);
    // 只跟随展开动作回填；credLabel 刻意不入依赖（否则用户手动清空会立刻被回填）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credNewOpen]);
  // 显式提交成功即清草稿（草稿使命结束；宿主的 credLabel 仍保持当前会话显示）。
  useEffect(() => {
    if (credNewOk) clearDraft("credential.label");
  }, [credNewOk]);

  // 自适应色板会随字号变列。移动焦点只预览，不写入偏好。
  const onPaletteKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey ||
        !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    const items = Array.from(e.currentTarget.querySelectorAll("button"));
    const index = items.findIndex(item => item === e.target);
    if (index < 0) return;
    e.preventDefault();
    const columns = items.filter(item => item.offsetTop === items[0].offsetTop).length;
    const last = items.length - 1;
    switch (e.key) {
      case "ArrowDown": items[Math.min(index + columns, last)].focus(); break;
      case "ArrowUp": items[Math.max(index - columns, 0)].focus(); break;
      case "ArrowRight": items[index + 1]?.focus(); break;
      case "ArrowLeft": items[index - 1]?.focus(); break;
      case "Home": items[0].focus(); break;
      case "End": items[last].focus(); break;
    }
  };
  // 设置分类 tablist 键盘导航（WAI-ARIA tabs）：↑↓/←→ 循环、Home/End 首尾
  const onNavKey = (e: ReactKeyboardEvent<HTMLElement>) => {
    const forward = e.key === "ArrowDown" || e.key === "ArrowRight";
    const backward = e.key === "ArrowUp" || e.key === "ArrowLeft";
    if (!forward && !backward && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    const idx = cats.findIndex(([id]) => id === settingsCat);
    const next = e.key === "Home" ? 0
      : e.key === "End" ? cats.length - 1
      : (idx + (forward ? 1 : -1) + cats.length) % cats.length;
    const nextId = cats[next][0];
    switchSettingsCat(nextId);
    requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(`[data-testid="settings-cat-${nextId}"]`)?.focus();
    });
  };
  return (
            <>
              <div className="pop-mask" onClick={closeSettings} />
              <div className="term-settings settings-wide" ref={settingsPanelRef} role="dialog" aria-modal="true" aria-label={t("设置")}>
                <div className="settings-head">
                  <div className="settings-head-txt">
                    <b className="settings-title">{t("设置")}</b>
                  </div>
                  <span style={{ flex: 1 }} />
                  <button className="ghost icon-btn" title={t("关闭")} aria-label={t("关闭设置")} data-testid="settings-close" onClick={closeSettings}><IconX size={16} /></button>
                </div>
                {/* §231：单个对话框，左分类 + 右内容；外观/终端偏好即时预览，凭据显式提交 */}
                <div className="settings-body">
                  <nav className="settings-nav" role="tablist" aria-label={t("设置分类")} onKeyDown={onNavKey}>
                    {cats.map(([id, label, desc]) => {
                      const Ic = settingsCatIcon[id];
                      return (
                        <button key={id} role="tab" data-testid={`settings-cat-${id}`}
                          data-autofocus={settingsCat === id ? true : undefined}
                          aria-selected={settingsCat === id} className={settingsCat === id ? "on" : ""}
                          onClick={() => switchSettingsCat(id)}>
                          <span className="set-ic"><Ic size={15} /></span>
                          <span className="set-nav-txt">
                            <span>{t(label)}</span>
                            <span className="set-nav-desc">{t(desc)}</span>
                          </span>
                        </button>
                      );
                    })}
                  </nav>
                  <div className="settings-pane" key={settingsCat} role="tabpanel" data-testid={`settings-pane-${settingsCat}`}>
                {settingsCat === "appearance" && (<>
                {/* 二十二轮：卡片收紧 + 主题统一——外观两卡（应用外观/字号与缩放）；
                    终端配色不再单独成卡，由色板×深浅派生（ui.theme 双轨退役） */}
                <div className="set-card">
                  <div className="appearance-mode">
                  <h4>{t("应用外观")}</h4>
                  <div className="row ts-appearance" role="group" aria-label={t("应用外观")}>
                    {APPEARANCES.map((a) => (
                      <button key={a.id} className={"ghost" + (appearance === a.id ? " ts-active" : "")}
                        aria-pressed={appearance === a.id}
                        onClick={() => changeAppearance(a.id)}>{t(a.label)}</button>
                    ))}
                  </div>
                  </div>
                  <h4>{t("主题")}</h4>
                  <div className="ts-themes cols3" role="group" aria-label={t("主题")} onKeyDown={onPaletteKey}>
                    {PALETTES.map((p) => (
                      <button
                        key={p.id}
                        data-testid={`chrome-palette-${p.id}`}
                        className={"ghost ts-opt" + (palette === p.id ? " ts-active" : "")}
                        aria-pressed={palette === p.id}
                        onClick={() => changePalette(p.id)}
                      >
                        <span className="ts-swatch" aria-hidden="true">
                          <i style={{ background: p.dot[0], color: p.dot[1] }}><IconTerminal size={14} /></i>
                          <i style={{ background: p.lite[0], color: p.lite[1] }}><IconTerminal size={14} /></i>
                        </span>
                        <span className="palette-name">{t(p.label)}</span>
                        <span className="palette-check" aria-hidden="true" />
                      </button>
                    ))}
                  </div>
                  {/* i18n 轮：界面语言（宿主持 state，切换即全树重渲染刷新 t() 读数；
                      双域持久化在宿主 persistSetting） */}
                  <div className="set-item" style={{ marginTop: 14 }}>
                    <span className="set-item-txt">
                      <b>{t("界面语言")}</b>
                    </span>
                    <select className="set-item-ctl" data-testid="locale-select" aria-label={t("界面语言")}
                      value={locale} onChange={(e) => onChangeLocale(e.target.value as Locale)}>
                      {LOCALE_OPTIONS.map((o) => <option key={o.id} value={o.id}>{t(o.label)}</option>)}
                    </select>
                  </div>
                </div>
                <div className="set-card">
                  <h4>{t("字号与缩放")}</h4>
                  <div className="ts-label" style={{ marginTop: 8 }}>{t("终端字号")}</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    <button className="ghost" title={t("减小字号")} aria-label={t("减小字号")} disabled={fontSize <= FONT_MIN} onClick={() => changeFontSize(fontSize - 1)}><IconMinus size={13} /></button>
                    <span className="ts-val mono">{fontSize}</span>
                    <button className="ghost" title={t("增大字号")} aria-label={t("增大字号")} disabled={fontSize >= FONT_MAX} onClick={() => changeFontSize(fontSize + 1)}><IconPlus size={13} /></button>
                    <button className="ghost" disabled={fontSize === FONT_DEFAULT} onClick={() => changeFontSize(FONT_DEFAULT)}>{t("重置")}</button>
                  </div>
                  {/* 界面字号（KI-024）：CSS 变量 --ui-font-scale，只放大 UI 文字；
                      与终端字号、整窗缩放三者互不影响（用户反馈：调字号时左侧连接
                      管理/菜单不跟随） */}
                  <div className="ts-label" style={{ marginTop: 12 }}>{t("界面字号")}</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    <select data-testid="ui-font-scale-select" aria-label={t("界面字号")}
                      value={uiFontScale}
                      onChange={(e) => changeUiFontScale(Number(e.target.value) as UiFontScale)}>
                      {UI_FONT_SCALES.map((z) => (
                        <option key={z} value={z}>{z === 1 ? t("标准（100%）") : t("{0}%", String(Math.round(z * 100)))}</option>
                      ))}
                    </select>
                  </div>
                  {/* 界面密度（#24）：非全屏矮窗里四条 chrome 占纵向空间过多；
                      紧凑档只压高度，不隐藏入口（专注模式仍是极端档）。 */}
                  <div className="ts-label" style={{ marginTop: 12 }}>{t("界面密度")}</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    <select data-testid="ui-density-select" aria-label={t("界面密度")}
                      value={uiDensity}
                      onChange={(e) => changeUiDensity(e.target.value as UiDensity)}>
                      {UI_DENSITIES.map((d) => (
                        <option key={d} value={d}>{d === "compact" ? t("紧凑") : t("舒适（默认）")}</option>
                      ))}
                    </select>
                  </div>
                  <div className="dim" style={{ marginTop: 8, fontSize: "calc(11px * var(--ui-font-scale))" }}>{t("紧凑档压缩标题栏、标签栏、会话工具栏与状态条的高度，不隐藏入口。")}</div>
                  {/* UX 五轮：整页缩放（参考 tiny-worker）——webview 缩放，浏览器 demo
                      不渲染（浏览器自带缩放；zoom.ts 亦不注册键盘/滚轮路径）。
                      Android/iOS 的 Tauri 2 未注册 set_webview_zoom（Not supported），
                      移动端不暴露这个点了没用的入口（助力球摇杆在移动端走字号步进）。 */}
                  {inTauri && !mobilePlatform && (<>
                  <div className="ts-label" style={{ marginTop: 12 }}>{t("界面缩放")}</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    <select value={zoomLevel} aria-label={t("界面缩放")}
                      onChange={(e) => setZoomScale(Number(e.target.value))}>
                      {[...new Set([...ZOOM_LEVELS, zoomLevel])].sort((a, b) => a - b).map((z) => (
                        <option key={z} value={z}>{Math.round(z * 100)}%</option>
                      ))}
                    </select>
                    <button className="ghost" disabled={zoomLevel === 1} onClick={() => zoomReset()}>{t("重置")}</button>
                  </div>
                  <div className="dim" style={{ marginTop: 8, fontSize: "calc(11px * var(--ui-font-scale))" }}>{t(isMacPlatform()
                    ? "界面缩放：⌘ + 放大 · − 缩小 · 0 复位 · 滚轮缩放已停用（原生窗口生效）"
                    : "界面缩放：Ctrl + 放大 · − 缩小 · 0 复位 · Ctrl+滚轮（原生窗口生效）")}</div>
                  </>)}
                </div>
                {/* 专注模式（用户反馈 #21）：默认保留底部资源采样条——专注态隐藏
                    状态条后，远端 CPU/内存/网络仍要一眼可见；关掉即回到纯终端。 */}
                <div className="set-card">
                  <h4>{t("专注模式")}</h4>
                  <div className="set-desc">{t("专注模式会隐藏标题栏、主机栏、会话工具栏与状态条，把窗口让给终端；标签条形态在专注态右上角切换。")}</div>
                  <label className="set-item">
                    <input type="checkbox" data-testid="focus-metrics-toggle" checked={focusMetrics}
                      onChange={(e) => onChangeFocusMetrics(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("底部显示主机资源")}</b>
                      <span className="set-item-desc">{t("在专注模式底部保留一条远端资源采样条（CPU/内存/网络/磁盘）；没有活动会话或采样不可用时自动隐藏。")}</span>
                    </span>
                  </label>
                </div>
                {/* 助力球（#40 延伸 + 尺寸/拖动轮）：手机远程桌面（ToDesk 等）
                    触控控制本机时需要翻页/常用键的悬浮球；远控注入鼠标事件无法
                    自动识别，桌面走确定性开关，默认关；移动端始终显示。球大小
                    两平台都可调（拖动换位在球上直接做，无设置项）。 */}
                <div className="set-card">
                  <h4>{t("助力球")}</h4>
                  {/* 审核轮 review-contract 低-5：卡片现两平台渲染，描述要覆盖
                      两端（不再只说桌面远控场景）、列出新增的粘贴/字号项 */}
                  <div className="set-desc">{t("翻页、回到底部、粘贴剪贴板、常用键与终端字号调节的悬浮球；手机端常显，桌面端默认关。按住球拖动可换位。")}</div>
                  {!mobilePlatform && (
                  <label className="set-item">
                    <input type="checkbox" data-testid="desktop-assist-ball" checked={desktopAssist}
                      onChange={(e) => onChangeDesktopAssist(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("在桌面端显示助力球")}</b>
                      <span className="set-item-desc" data-testid="desktop-assist-ball-hint">{t("供手机远程桌面控制本机时使用；开启后进入本地终端或 SSH 会话，显示在终端右缘。关闭即彻底隐藏。")}</span>
                    </span>
                  </label>
                  )}
                  <div className="ts-label" style={{ marginTop: 10 }}>{t("助力球大小")}</div>
                  <div className="row" style={{ marginTop: 4 }}>
                    <select value={assistBallSize} data-testid="assist-ball-size"
                      aria-label={t("助力球大小")}
                      onChange={(e) => onChangeAssistBallSize(e.target.value as AssistBallSize)}>
                      <option value="s">{t("小（32px）")}</option>
                      <option value="m">{t("中（40px，默认）")}</option>
                      <option value="l">{t("大（52px）")}</option>
                    </select>
                  </div>
                  <div className="dim" style={{ marginTop: 8, fontSize: "calc(11px * var(--ui-font-scale))" }}>{t("按住球拖到任意位置，松手贴边落位；面板字号跟随界面缩放。")}</div>
                </div>
                {/* 自动横屏（GitHub #45）：手机上常开「旋转锁定」，终端却经常想横过来
                    看多列输出。开关只在移动平台出现，缺省开；原生按物理朝向显式请求
                    方向，关掉即交还系统（含旋转锁原语义）。 */}
                {mobilePlatform && (
                <div className="set-card">
                  <h4>{t("移动端屏幕")}</h4>
                  <div className="set-desc">{t("手机上系统常开着「旋转锁定」；打开后本应用按握持方向转屏，不受系统锁影响。")}</div>
                  <label className="set-item">
                    <input type="checkbox" data-testid="mobile-auto-rotate" checked={autoRotate}
                      onChange={(e) => onChangeAutoRotate(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("自动横屏（忽略系统旋转锁）")}</b>
                      <span className="set-item-desc">{t("根据重力方向在横屏/竖屏间切换，转过对角线才翻（带死区防抖动）；关闭后恢复跟随系统设置。")}</span>
                    </span>
                  </label>
                </div>
                )}
                </>)}

                {settingsCat === "keys" && (<>
                {/* 键位配置轮：六个可重绑动作 + 固定键位说明。录入=点修改后按组合；
                    冲突拒绝、单条重置；表持久化 ui.keymap.v1（demo=localStorage） */}
                <div className="set-card">
                  <h4>{t("应用快捷键")}</h4>
                  <div className="set-desc">{t(inTauri
                    ? "点「修改」后按下新组合（Ctrl/⌘ + 字母，可加 Shift），Esc 取消。被占用的字母不再发往终端——同名 shell 控制键让位（例如将 Ctrl+D 改绑为分屏后，EOF 请用 exit）；Ctrl+B 始终留给终端（tmux 前缀键），不可占用。固定键位：Ctrl+1-9 切换标签 · Ctrl+Tab 循环 · Ctrl/⌘ ±/0 缩放 · Esc 关浮层 · F11 专注模式。"
                    : "点「修改」后按下新组合（Ctrl/⌘ + 字母，可加 Shift），Esc 取消。被占用的字母不再发往终端——同名 shell 控制键让位（例如将 Ctrl+D 改绑为分屏后，EOF 请用 exit）；Ctrl+B 始终留给终端（tmux 前缀键），不可占用。固定键位：Esc 关浮层；Ctrl+1-9 切换标签 · Ctrl+Tab 循环 · Ctrl/⌘ ±/0 缩放 · F11 专注模式在桌面版生效（浏览器演示里归浏览器语义）。")}</div>
                  <div className="km-rows" role="group" aria-label={t("快捷键绑定")}>
                    {KEYMAP_ACTIONS.map(({ id, label, desc }) => {
                      const capturing = keyCapture === id;
                      return (
                        <div className="km-row" key={id} data-testid={`keymap-row-${id}`}>
                          <span className="km-name">
                            <b>{t(label)}</b>
                            <span className="set-item-desc">{t(desc)}</span>
                          </span>
                          <span className="km-key mono" data-testid={`keymap-key-${id}`}>
                            {capturing ? t("按下新组合…") : formatBinding(keymap[id], isMacPlatform())}
                          </span>
                          {capturing ? (
                            <button className="ghost" data-testid={`keymap-cancel-${id}`} onClick={() => setKeyCapture(null)}>{t("取消")}</button>
                          ) : (
                            <>
                              <button className="ghost" data-testid={`keymap-edit-${id}`} onClick={() => setKeyCapture(id)}>{t("修改")}</button>
                              <button className="ghost" data-testid={`keymap-reset-${id}`}
                                disabled={sameBinding(keymap[id], defaultKeymap(isMacPlatform())[id])}
                                onClick={() => resetKeyBinding(id)}>{t("重置")}</button>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="row" style={{ marginTop: 12 }}>
                    <button className="ghost" data-testid="keymap-reset-all"
                      disabled={KEYMAP_ACTIONS.every(({ id }) => sameBinding(keymap[id], defaultKeymap(isMacPlatform())[id]))}
                      onClick={() => {
                        applyKeymap(parseKeymap(null, isMacPlatform()));
                        persistSetting(KEYMAP_SETTING, JSON.stringify(parseKeymap(null, isMacPlatform())));
                      }}>{t("全部恢复默认")}</button>
                  </div>
                </div>
                </>)}

                {settingsCat === "terminal" && (<>
                {/* 二十二轮：单卡三条紧凑设置行（set-item）——卡片不再一卡一开关铺空；
                    开关与测试锚点不变 */}
                <div className="set-card">
                  <h4>{t("终端行为")}</h4>
                  <label className="set-item">
                    <input type="checkbox" checked={pasteGuard} onChange={(e) => changePasteGuard(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("多行粘贴保护")}</b>
                      <span className="set-item-desc">{t("内容含换行且远端未开启 bracketed paste 时，先预览确认再发送，防止把本地多行文本误当命令流灌进远端；内容命中内置危险命令形态（如 rm -rf /、mkfs、dd 覆写块设备）时同样先确认。关闭后立即发送。")}</span>
                    </span>
                  </label>
                  <label className="set-item">
                    <input type="checkbox" data-testid="cos-toggle" checked={copyOnSelect} onChange={(e) => changeCopyOnSelect(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("选中即复制")}</b>
                      <span className="set-item-desc">{t("划选终端文字立即写入系统剪贴板（PuTTY/Xshell 惯例，默认关）；关闭后用 ⌘C 或右键「复制」。")}</span>
                    </span>
                  </label>
                  <label className="set-item">
                    <input type="checkbox" data-testid="bell-toggle" checked={bellNotify} onChange={(e) => changeBellNotify(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("终端响铃与任务通知")}</b>
                      <span className="set-item-desc">{t("窗口在后台时，响铃、远端通知、命令失败和运行满 30 秒的命令完成会发出通知。每个会话 10 秒内最多一条。关闭后仍显示应用内提醒。")}</span>
                    </span>
                  </label>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("远端写剪贴板（OSC 52）")}</b>
                      <span className="set-item-desc">{t("远端程序可用转义序列改写你本机剪贴板——tmux/ssh 里复制回本地靠它，也可能被用来投毒（悄悄替换你将要粘贴的内容）。读取类请求（查询）一律拒绝；写入按此策略执行，「拒绝」为静默丢弃。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="osc52-select" aria-label={t("OSC 52 写剪贴板策略")}
                      value={osc52Policy} onChange={(e) => changeOsc52Policy(e.target.value as "allow" | "ask" | "deny")}>
                      <option value="ask">{t("每次询问（默认）")}</option>
                      <option value="allow">{t("允许")}</option>
                      <option value="deny">{t("拒绝")}</option>
                    </select>
                  </div>
                  {/* 本地终端一等公民轮：本机默认 shell——启动自动开的本地终端与本机卡
                      「连接」用此 shell；本机右键可临时用指定 shell 新开（不改默认） */}
                  {!mobilePlatform && <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("启动时")}</b>
                      <span className="set-item-desc">{t("恢复工作区会自动重连 SSH、接回持久任务，并在原目录新开本地终端。可在恢复时取消。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="startup-mode" aria-label={t("启动时")}
                      value={startupMode} onChange={e => onChangeStartup(e.currentTarget.value as StartupMode)}>
                      <option value="ask">{t("有现场时询问")}</option>
                      <option value="restore">{t("恢复上次工作区")}</option>
                      <option value="local">{t("打开本地终端")}</option>
                      <option value="welcome">{t("显示欢迎页")}</option>
                    </select>
                  </div>}
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("本地 Shell")}</b>
                      <span className="set-item-desc">{t("本地终端（含启动时自动打开的那个）使用的 shell。标注「无命令块」的 shell（cmd、WSL）无 shell 集成——命令块、现场延续与 Shell 模式执行不可用，如实降级为纯终端。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="local-shell-select" aria-label={t("本地 Shell")}
                      value={localShellId} onChange={(e) => onChangeLocalShell(e.target.value)}>
                      <option value="">{t("系统默认（$SHELL / PowerShell）")}</option>
                      {localShells.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}{s.integrable ? "" : t("（无命令块）")}</option>
                      ))}
                    </select>
                  </div>
                </div>
                {/* P0 终端品质轮：外观五项 + 连字——即时应用到全部终端（新实例继承） */}
                <div className="set-card">
                  <h4>{t("终端外观")}</h4>
                  <div className="set-desc">
                    {t("作用于全部终端，改动即时生效；字体族/字距改变字符度量，会重排版并按新尺寸校准远端 PTY。")}
                  </div>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("字体")}</b>
                      <span className="set-item-desc">{t("默认内置 Maple Mono 圆润中文等宽（中文输出对齐不落宋体）；JetBrains Mono 全量字形（框线/箭头/powerline）；其余选项按系统是否安装回落，中文一律垫 MiSans/雅黑。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="term-font-select" aria-label={t("终端字体")}
                      value={termFont} onChange={(e) => onChangeTermFont(e.target.value)}>
                      {TERM_FONTS.map((f) => <option key={f.id} value={f.id}>{t(f.label)}</option>)}
                    </select>
                  </div>
                  {/* 字体缺失就地提示：不阻塞选择、不改已写入的值；只陈述检测事实 */}
                  {fontProbe && fontProbe.fontId === termFont && fontProbe.missing.length > 0 && (
                    <div className="set-item-desc" data-testid="term-font-missing" role="status"
                      style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6, color: "var(--warn-text)" }}>
                      <span>
                        {t("本机未检测到 {0}，终端将回退到字体栈中的后备等宽字体；安装该字体后点「重新检测」或重开设置即可刷新。",
                          fontProbe.missing.join(" / "))}
                      </span>
                      <button className="ghost" data-testid="term-font-recheck"
                        onClick={() => setFontProbeNonce((n) => n + 1)}>{t("重新检测")}</button>
                    </div>
                  )}
                  <label className="set-item">
                    <input type="checkbox" data-testid="term-liga-toggle" checked={termLigatures} onChange={(e) => onChangeTermLigatures(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("连字（ligatures）")}</b>
                      <span className="set-item-desc">{t("把 =&gt;、!=、&gt;= 等合成连字图形（字体需含连字字形）。开启即改用 DOM 渲染器（关闭 GPU 合成），高吞吐输出时 CPU 占用更高——默认关。")}</span>
                    </span>
                  </label>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("光标样式")}</b>
                      <span className="set-item-desc">{t("默认光标形状；vim 等程序可在其运行期自行覆盖。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="term-cursor-select" aria-label={t("光标样式")}
                      value={termCursorStyle} onChange={(e) => onChangeTermCursorStyle(e.target.value as TermCursorStyle)}>
                      {TERM_CURSOR_STYLES.map((c) => <option key={c.id} value={c.id}>{t(c.label)}</option>)}
                    </select>
                  </div>
                  <label className="set-item">
                    <input type="checkbox" data-testid="term-cursor-blink-toggle" checked={termCursorBlink} onChange={(e) => onChangeTermCursorBlink(e.target.checked)} />
                    <span className="set-item-txt">
                      <b>{t("光标闪烁")}</b>
                      <span className="set-item-desc">{t("关闭后光标恒亮不闪。")}</span>
                    </span>
                  </label>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("滚动历史")}</b>
                      <span className="set-item-desc">{t("每会话回滚缓冲行数；越大越吃内存，长构建 / 大日志可调到 1 万行。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="term-scrollback-select" aria-label={t("滚动历史行数")}
                      value={String(termScrollback)} onChange={(e) => onChangeTermScrollback(Number(e.target.value))}>
                      {TERM_SCROLLBACKS.map((n) => (
                        <option key={n} value={String(n)}>{n === TERM_SCROLLBACK_DEFAULT
                          ? t("{0} 行（默认）", n.toLocaleString("en-US")) : t("{0} 行", n.toLocaleString("en-US"))}</option>
                      ))}
                    </select>
                  </div>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("字距")}</b>
                      <span className="set-item-desc">{t("额外字符间距（px）；0 为字体原生度量。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="term-spacing-select" aria-label={t("字符间距")}
                      value={String(termLetterSpacing)} onChange={(e) => onChangeTermLetterSpacing(Number(e.target.value))}>
                      {TERM_LETTER_SPACINGS.map((n) => <option key={n} value={String(n)}>{n === 0 ? t("0（默认）") : String(n)}</option>)}
                    </select>
                  </div>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("行高")}</b>
                      <span className="set-item-desc">{t("行与行之间的呼吸；1.15 为历史默认，长时读日志可升到 1.25–1.30。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="term-lineheight-select" aria-label={t("行高")}
                      value={String(termLineHeight)} onChange={(e) => onChangeTermLineHeight(Number(e.target.value))}>
                      {TERM_LINE_HEIGHTS.map((n) => (
                        <option key={n} value={String(n)}>{n === TERM_LINE_HEIGHT_DEFAULT
                          ? t("{0}（默认）", n.toFixed(2)) : n.toFixed(2)}</option>
                      ))}
                    </select>
                  </div>
                </div>
                {/* 舒适阅读预设（主题⑧轮，GitHub #73）：一键给长时 SSH 换「更松的行距 +
                    更大的字 + 不闪的光标」，原值快照供撤销；主题/专注切换不碰这些偏好 */}
                <div className="set-card">
                  <h4>{t("舒适阅读预设")}</h4>
                  <div className="set-desc">
                    {t("面向长时间 SSH 阅读：终端字号 16px、行高 1.30、光标不闪烁、零字距。只改终端阅读参数，不动主题、布局与会话；随时可撤销回原值。")}
                  </div>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("一键应用")}</b>
                      <span className="set-item-desc">{t("应用后仍可在上方逐项微调；撤销只回放应用前的字号/行高/光标/字距。")}</span>
                    </span>
                    <span className="set-item-ctl" style={{ display: "flex", gap: 6 }}>
                      <button className="ghost" data-testid="comfort-preset-apply" onClick={onApplyComfortPreset}>
                        {comfortActive ? t("重新应用") : t("应用舒适阅读预设")}
                      </button>
                      {comfortActive && (
                        <button className="ghost" data-testid="comfort-preset-undo" onClick={onUndoComfortPreset}>{t("撤销")}</button>
                      )}
                    </span>
                  </div>
                </div>
                {/* 滚轮上报频率（KI-004）：只影响 tmux/全屏 TUI 开启鼠标上报时的滚轮——
                    远端每条报文都要滚 3~5 行并重绘，频率越高越跟手、也越吃远端与链路。 */}
                <div className="set-card">
                  <h4>{t("滚轮与 TUI")}</h4>
                  <label className="set-item">
                    <span className="set-item-txt">{t("旧版 tmux 兼容模式")}</span>
                    <input data-testid="legacy-tmux" type="checkbox" checked={legacyTmux}
                      onChange={e => changeLegacyTmux(e.target.checked)} />
                  </label>
                  <div className="set-desc">
                    {t("tmux / 全屏 TUI 开启鼠标上报时，滚轮报文按此频率发给远端：频率越高越跟手，远端复制模式的重绘也越重，链路慢或卡顿时调低。普通终端的回滚滚动不受影响。")}
                  </div>
                  <div className="set-item">
                    <span className="set-item-txt">
                      <b>{t("滚轮上报频率")}</b>
                      <span className="set-item-desc">{t("默认 60 次/秒，与常见显示刷新同拍；本机或局域网 tmux 可试更高档或「跟随显示刷新率」。")}</span>
                    </span>
                    <select className="set-item-ctl" data-testid="term-wheel-rate-select" aria-label={t("滚轮上报频率")}
                      value={String(termWheelRate)}
                      onChange={(e) => onChangeTermWheelRate(e.target.value === "auto" ? "auto" : Number(e.target.value) as TermWheelRate)}>
                      {TERM_WHEEL_RATES.map((n) => (
                        <option key={n} value={String(n)}>{n === 60 ? t("{0} 次/秒（默认）", n) : t("{0} 次/秒", n)}</option>
                      ))}
                      <option value="auto">{t("跟随显示刷新率（30–120Hz）")}</option>
                    </select>
                  </div>
                </div>
                </>)}

                {/* 草稿跨分类存活（审查轮 P2）：触发器卡是面板本地草稿态，切分类
                    若卸载组件，未保存的编辑静默蒸发。常挂 + 隐藏：组件不卸载，
                    切回来草稿还在；关设置仍按草稿语义丢弃。 */}
                <div style={{ display: settingsCat === "triggers" ? undefined : "none" }}>
                  <TriggersCard load={loadTriggers} save={saveTriggers} />
                </div>

                {settingsCat === "credentials" && (<>
                {!mobilePlatform && <BetaMigration refresh={refreshArchive} />}
                {!mobilePlatform && (
                  <LocalSshSyncCard
                    hostsRevision={hosts.length}
                    preselectHostId={localSshPreselectHostId}
                    onClearPreselect={onClearLocalSshPreselect}
                  />
                )}
                <ConnectionArchive refresh={refreshArchive} />
                {/* R41（§231/§238/§267）设置 → 凭据：创建/删除/授权使用**显式提交**
                    （不即时保存）；未绑定态明确；删除前检查引用，不破坏其他主机认证。 */}
                <div className="set-card">
                <div className="row" style={{ alignItems: "center" }}>
                  <h4 style={{ margin: 0 }}>{t("凭据库")}</h4>
                  <span style={{ flex: 1 }} />
                  <button className="ghost" data-testid="cred-new"
                    onClick={() => { setCredNewOpen(!credNewOpen); setCredNewErr(null); setCredNewOk(null); }}>
                    {credNewOpen ? t("收起") : t("新建凭据…")}
                  </button>
                </div>
                {credErr && <div className="err" style={{ marginTop: 4, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="cred-err">✕ {credErr}</div>}
                {credNewOpen && (
                  <div className="cred-new" data-testid="cred-new-form">
                    <label className="cred-field">{t("名称")}
                      <input value={credLabel} data-testid="cred-new-label" placeholder={t("例如 prod-key")}
                        onChange={(e) => {
                          setCredLabel(e.target.value);
                          writeDraft("credential.label", e.target.value);
                        }} />
                    </label>
                    <div className="row" style={{ marginTop: 6, gap: 6 }}>
                      <button className="ghost" disabled={credBusy} data-testid="cred-new-gen-ed"
                        onClick={() => void submitNewIdentity({ Generate: { label: credLabel.trim() || t("新密钥"), kind: "Ed25519" } })}>{t("生成 Ed25519")}</button>
                      <button className="ghost" disabled={credBusy} data-testid="cred-new-gen-rsa"
                        onClick={() => void submitNewIdentity({ Generate: { label: credLabel.trim() || t("新密钥"), kind: "Rsa" } })}>{t("生成 RSA")}</button>
                    </div>
                    <label className="cred-field" style={{ marginTop: 8 }}>{t("粘贴私钥（OpenSSH / PEM）")}
                      <textarea value={credPem} data-testid="cred-new-pem" rows={4}
                        placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" onChange={(e) => setCredPem(e.target.value)} />
                    </label>
                    <label className="cred-field">{t("私钥口令（没有可留空）")}
                      <SecretInput value={credPass} data-testid="cred-new-pass" autoComplete="off"
                        onChange={(e) => setCredPass(e.target.value)} />
                    </label>
                    <div className="row" style={{ marginTop: 6, gap: 6 }}>
                      <button disabled={credBusy} data-testid="cred-new-import"
                        onClick={() => void submitNewIdentity({ Import: { label: credLabel.trim() || t("导入密钥"), pem: credPem, passphrase: credPass || null } })}>
                        {credBusy ? t("处理中…") : t("导入并保存")}
                      </button>
                      <button className="ghost" disabled={credBusy} data-testid="cred-new-cancel"
                        onClick={() => { setCredPem(""); setCredPass(""); setCredNewErr(null); setCredNewOpen(false); }}>{t("取消")}</button>
                    </div>
                    <div className="dim" style={{ marginTop: 4, fontSize: "calc(11px * var(--ui-font-scale))" }}>
                      {t("只有点「生成」或「导入并保存」才落库；取消或关闭对话框都不会留下半成品。")}
                    </div>
                    {credNewErr && <div className="err" style={{ marginTop: 4, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="cred-new-err">✕ {credNewErr}</div>}
                    {credNewOk && (
                      <div className="ok" style={{ marginTop: 4, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="cred-new-ok">
                        {t("已保存「{0}」·", credNewOk.label)} {t("指纹")} <span className="mono">{credNewOk.fingerprint}</span> <CopyPublicKey id={credNewOk.id} />
                      </div>
                    )}
                  </div>
                )}
                {credDraftTo && (
                  <div className="cred-draft" data-testid="cred-draft">
                    <div>{t("凭据表单里还有未提交的私钥内容——切到「{0}」会丢弃它。", settingsCatLabel(credDraftTo))}</div>
                    <div className="row" style={{ marginTop: 6, gap: 6 }}>
                      <button data-testid="cred-draft-discard" onClick={() => { clearDraft("credential.label"); discardCredDraft(); }}>{t("丢弃草稿并切换")}</button>
                      <button className="ghost" data-testid="cred-draft-keep" onClick={() => setCredDraftTo(null)}>{t("留下继续编辑")}</button>
                    </div>
                  </div>
                )}
                {identities.length === 0 ? (
                  <div className="dim cred-empty" style={{ marginTop: 4, fontSize: "calc(12px * var(--ui-font-scale))" }} data-testid="cred-empty">
                    {t("还没有凭据——用右上角的「新建凭据…」生成或导入私钥，也可以在连接表单里保存。")}
                  </div>
                ) : (
                  <div style={{ marginTop: 4 }}>
                    {identities.map((it) => {
                      const boundTo = hosts.filter((h) => h.identity_id === it.id).map((h) => h.name);
                      return (
                      <div key={it.id} className="cred-row">
                        {/* vis-r21：280px 面板单行排不下（label 被挤零宽、kind 与指纹
                            叠印 37.7px）——改两行：首行 label+徽章+删除，次行 kind+指纹 */}
                        <div className="cred-top">
                          <span className="cred-label" title={it.label}>{it.label}</span>
                          {referencedIdentityIds.has(it.id)
                            ? <span className="cred-bound">{t("使用中")}</span>
                            : <span className="cred-unbound" title={t("未被任何主机引用——保留在库中，可在表单里绑定")}>{t("未绑定")}</span>}
                          <button className="ghost host-del" title={t("删除凭据（被引用会被拒绝并列出主机）")}
                            aria-label={t("删除凭据 {0}", it.label)}
                            onClick={() => { setCredErr(null); setConfirm({ kind: "deleteIdentity", id: it.id, label: it.label }); }}>
                            <IconTrash size={12} />
                          </button>
                        </div>
                        <div className="cred-sub">
                          <span className="cred-kind">{it.kind === "Password" ? t("密码") : it.kind === "Rsa" ? t("RSA 密钥") : it.kind === "Ecdsa" ? t("ECDSA 密钥") : t("Ed25519 密钥")}</span>
                          <span className="mono cred-fp" title={it.fingerprint}>{it.fingerprint}</span>
                          {it.kind !== "Password" && <CopyPublicKey id={it.id} />}
                        </div>
                        {/* §267「授权使用」：绑定在主机表单里显式选择，这里如实列出占用者 */}
                        {boundTo.length > 0 && (
                          <div className="cred-uses" data-testid="cred-uses">{t("用于：{0}（换绑请到对应主机的编辑表单）", boundTo.join(t("、")))}</div>
                        )}
                      </div>
                      );
                    })}
                    <div className="dim" style={{ marginTop: 4, fontSize: "calc(11px * var(--ui-font-scale))" }}>
                      {t("删除前自动检查引用；指纹用于核对库里存的是哪把钥匙，不会出现在日志里。")}
                    </div>
                  </div>
                )}
                </div>
                </>)}

                {settingsCat === "about" && (<>
                <div className="set-card">
                <h4 style={{ margin: "0 0 8px" }}>{t("关于")}</h4>
                <div style={{ fontSize: "calc(12px * var(--ui-font-scale))", lineHeight: 1.9 }}>
                  {/* 版本号轮：编译时间随版本号同排展示（build.rs 编译期注入；演示域
                      无编译产物自动略去） */}
                  <div data-testid="about-version">
                    TinySSH v{appVersion ?? APP_VERSION}
                    {buildTime ? <span className="dim">{t("（{0} 编译）", buildTime)}</span> : null}
                    {inTauri ? "" : t("（浏览器演示模式）")}
                  </div>
                  {!mobilePlatform && (appVersion ?? APP_VERSION).includes("-") && (
                    <div className="dim" data-testid="beta-storage-note">
                      {t("桌面 Beta 默认使用独立数据库。启动时从正式版单向同步主机和凭据，保留本地修改，不同步删除。指定自定义数据库时关闭同步。")}
                    </div>
                  )}
                  <div data-testid="about-author">{t("作者：陈普")}</div>
                  <div className="dim">{t("本地优先的 SSH 客户端：终端、主机库与凭据都留在本机。")}</div>
                  <div className="dim">{t("凭据以加密形式存于本机凭据库，界面与日志只显示指纹。")}</div>
                  {/* 发布轮：有新版才出现的更新行（demo 域 check_update 恒 hasUpdate=false） */}
                  {updateInfo?.hasUpdate && updateInfo.latest ? (
                    <div data-testid="about-update" style={{ marginTop: 6 }}>
                      {t("新版本 {0} 已发布", `v${updateInfo.latest}`)}
                      <button className="ghost" data-testid="about-update-open" style={{ marginLeft: 8 }}
                        title={updateInfo.url ?? ""}
                        onClick={() => { if (updateInfo.url) onOpenUrl(updateInfo.url); }}>
                        {t("打开发布页")}
                      </button>
                      {/* updater 轮：只在可自动更新的构建出现（真公钥构建：mac
                          插件通道 / Windows 便携自替换通道；Linux 与未配签名的
                          构建走发布页——能力面如实，不摆无效按钮 */}
                      {updaterCap?.supported && (
                        <button className="ghost" data-testid="about-update-auto" style={{ marginLeft: 8 }}
                          disabled={updaterBusy} onClick={onAutoUpdate}>
                          {updaterBusy
                            ? updaterProgress && updaterProgress.downloaded > 0
                              ? updaterProgress.total && updaterProgress.total > 0
                                ? t(
                                    "下载中 {0} / {1}（{2}%）",
                                    fmtBytes(updaterProgress.downloaded),
                                    fmtBytes(updaterProgress.total),
                                    String(Math.min(100, Math.round((updaterProgress.downloaded / updaterProgress.total) * 100))),
                                  )
                                : t("下载中 {0}…", fmtBytes(updaterProgress.downloaded))
                              : t("下载中…完成后自动重启")
                            : t("自动更新（下载并重启）")}
                        </button>
                      )}
                    </div>
                  ) : null}
                  {/* 本轮：手动检测更新——启动自动检测之外的随时入口；结果三态如实
                      （新版本 toast/已是最新带版本号/失败原因），结果写回后上方更新
                      行即时出现 */}
                  <div style={{ marginTop: 6 }}>
                    <button className="ghost" data-testid="about-check-update"
                      disabled={checkBusy} onClick={onCheckUpdate}>
                      {checkBusy ? t("检测中…") : t("检测更新")}
                    </button>
                    <span className="dim" style={{ marginLeft: 8, fontSize: "calc(11px * var(--ui-font-scale))" }}>
                      {t("启动时也会自动检测一次")}
                    </span>
                  </div>
                  {/* 发布轮：诊断包导出（报障附件，Rust 侧从源头封死泄露通道）+ GitHub Issue 反馈入口 */}
                  <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                    <button className="ghost" data-testid="diag-export-btn" disabled={diagBusy} onClick={onExportDiagnostics}>
                      {diagBusy ? t("导出中…") : t("导出诊断包")}
                    </button>
                    <button className="ghost" data-testid="about-feedback-btn"
                      title="https://github.com/chenpu17/TinySSH/issues"
                      onClick={() => onOpenUrl(buildBugReportUrl(appVersion ?? APP_VERSION, buildTime))}>
                      {t("反馈 Bug（GitHub）")}
                    </button>
                  </div>
                  <div className="dim" style={{ marginTop: 2, fontSize: "calc(11px * var(--ui-font-scale))" }}>
                    {t("遇到 Bug 可先导出诊断包（不含凭据与主机信息），再前往 GitHub Issues 直接反馈。")}
                  </div>
                </div>
                {/* 自身开销监控（本轮）：本进程 CPU/内存 2s 实时采样；核心不可达时整块自隐藏 */}
                <SelfMeterDetail />
                </div>
                </>)}
                  </div>
                </div>
              </div>
            </>
  );
}

// ---- P2-b 输出触发器卡：草稿态**面板本地**（关面板即弃，与签发表单同工艺）。
// 载入一次；保存整卡提交，后端归一后回填（真实 id/冷却 clamp 以回显为准）。
const blankTrigger = (): TriggerRule => ({
  id: "", name: "", pattern: "", action: "Notify", keys: null, enabled: true, cooldown_secs: 60,
});

function TriggersCard({ load, save }: {
  load: () => Promise<TriggerRule[]>;
  save: (rules: TriggerRule[]) => Promise<TriggerRule[]>;
}) {
  const [rules, setRules] = useState<TriggerRule[] | null>(null); // null=载入中
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  // 读取失败 ≠ 没有规则：保存是整表替换，把失败画成空列表会让用户一点保存
  // 就把已存规则清空。失败态禁用保存，只给「重试」。
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    let dead = false;
    setRules(null);
    setLoadErr(null);
    load()
      .then((rs) => { if (!dead) setRules(rs); })
      .catch((e) => { if (!dead) { setLoadErr(friendlyError(e)); setRules([]); } });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);
  if (loadErr) {
    return (
      <div className="set-card">
        <h4>{t("输出触发器")}</h4>
        <div className="err" data-testid="triggers-load-err">✕ {loadErr}</div>
        <div className="set-desc">{t("读取失败时禁止保存——整表保存会用空列表覆盖已存规则。")}</div>
        <button className="ghost" onClick={() => setReloadKey((k) => k + 1)}>{t("重试")}</button>
      </div>
    );
  }
  if (rules === null) {
    return (
      <div className="set-card">
        <h4>{t("输出触发器")}</h4>
        <div className="set-desc" data-testid="triggers-loading">{t("载入中…")}</div>
      </div>
    );
  }
  const doSave = async () => {
    if (busy) return;
    setBusy(true); setErr(null); setOk(null);
    try {
      const norm = await save(rules);
      setRules(norm);
      setOk(t("已保存 {0} 条。命中即生效。", norm.length));
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };
  const patch = (i: number, p: Partial<TriggerRule>) =>
    setRules((cur) => (cur ?? []).map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <div className="set-card">
      <h4>{t("输出触发器")}</h4>
      <div className="set-desc">
        {t("终端输出按完整行匹配正则（匹配前剥离颜色码；跨行不命中——如实边界）。命中「通知」= toast + 标签铃。同规则同会话受冷却节流（5–3600 秒）；最多 32 条。")}
      </div>
      {rules.length === 0 && (
        <div className="empty" data-testid="triggers-empty">{t("还没有规则——用「新增规则」建第一条。")}</div>
      )}
      {rules.map((r, i) => (
        <div className="trigger-row" data-testid="trigger-row" key={r.id || `new-${i}`}>
          <div className="trigger-line">
            <input className="trigger-in" data-testid="trigger-name" placeholder={t("规则名")} value={r.name}
              onChange={(e) => patch(i, { name: e.target.value })} />
            <label className="trigger-check">
              <input type="checkbox" data-testid="trigger-enabled" checked={r.enabled}
                onChange={(e) => patch(i, { enabled: e.target.checked })} />{t("启用")}
            </label>
            <button className="ghost icon-btn" data-testid="trigger-del" title={t("删除规则")} aria-label={t("删除规则 {0}", r.name || i + 1)}
              onClick={() => setRules((cur) => (cur ?? []).filter((_, j) => j !== i))}><IconTrash size={13} /></button>
          </div>
          <input className="trigger-in mono" data-testid="trigger-pattern" placeholder={t("正则（按行匹配，如 BUILD FAILED）")}
            value={r.pattern} onChange={(e) => patch(i, { pattern: e.target.value })} />
          <div className="trigger-line">
            <select className="trigger-in" data-testid="trigger-action" value={r.action} aria-label={t("触发动作")}
              onChange={(e) => patch(i, {
                action: e.target.value as TriggerRule["action"],
                keys: null,
              })}>
              <option value="Notify">{t("动作：通知（toast + 标签铃）")}</option>
            </select>
          </div>
        </div>
      ))}
      <div className="row" style={{ marginTop: 10 }}>
        <button className="ghost" data-testid="trigger-add" disabled={rules.length >= 32}
          onClick={() => setRules((cur) => [...(cur ?? []), blankTrigger()])}><IconPlus size={12} /> {t("新增规则")}</button>
        <span style={{ flex: 1 }} />
        <button className="primary" data-testid="trigger-save" disabled={busy} onClick={() => void doSave()}>
          {busy ? t("保存中…") : t("保存")}</button>
      </div>
      {err && <div className="err" style={{ fontSize: "calc(12px * var(--ui-font-scale))", marginTop: 6 }} data-testid="triggers-err" role="alert">✕ {err}</div>}
      {ok && <div className="dim" style={{ fontSize: "calc(12px * var(--ui-font-scale))", marginTop: 6 }} data-testid="triggers-ok" role="status">✓ {ok}</div>}
    </div>
  );
}

function CopyPublicKey({ id }: { id: string }) {
  const [status, setStatus] = useState("");
  const owner = useRef<HTMLButtonElement>(null);
  const copy = async () => {
    const button = owner.current;
    setStatus("busy");
    try {
      const key = await invoke("identity_public_key", { id });
      if (!button?.isConnected || button.dataset.id !== id) return;
      await (inTauri ? writeText(key) : navigator.clipboard.writeText(key));
      setStatus("ok");
    } catch { setStatus("err"); }
  };
  useEffect(() => {
    setStatus("");
  }, [id]);
  useEffect(() => {
    if (!status || status === "busy") return;
    const timer = window.setTimeout(() => setStatus(""), 2500);
    return () => clearTimeout(timer);
  }, [status]);
  return <button ref={owner} className="ghost" data-id={id} data-testid="copy-public-key"
    aria-live="polite" disabled={status === "busy"} onClick={() => void copy()}>
    {status === "ok" ? t("已复制公钥") : status === "err" ? t("复制失败") : t("复制公钥")}
  </button>;
}
