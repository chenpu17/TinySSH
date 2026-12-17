import { useState } from "react";
import { invoke, inTauri, type ArchivePreview } from "../adapter/bridge";
import { friendlyError } from "../app-data";
import { t } from "../i18n";
import { isMobilePlatform } from "../platform";

type Mode = "backup" | "import" | "config";
type Plan = ArchivePreview & { path: string };
const skipReason = {
  host_id: "同一主机已存在或已删除",
  credential: "凭据有冲突或未包含在备份中",
  missing_key: "未关联私钥",
  name: "主机名称重复",
  endpoint: "地址、端口和用户名重复",
  jump: "跳板未导入或跳板链无效",
} as const satisfies Record<ArchivePreview["skipped"][number]["reason"], string>;

export function ConnectionArchive({ refresh }: { refresh: () => void }) {
  const [mode, setMode] = useState<Mode>("backup");
  const [pass, setPass] = useState("");
  const [repeat, setRepeat] = useState("");
  const [plan, setPlan] = useState<Plan>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const reset = () => { setPass(""); setRepeat(""); setPlan(undefined); };
  if (isMobilePlatform()) return null;
  const run = async () => {
    if (busy) return;
    setBusy(true); setMessage("");
    try {
      const path = plan?.path ?? (mode === "import"
        ? (await invoke("pick_upload_files", undefined))[0]
        : await invoke("pick_save_file", { defaultName: mode === "config" ? "tinyssh.config" : "connections.tssh" }));
      if (!path) return;
      const result = await invoke("connection_archive", { mode, path, pass, token: plan?.token });
      if (mode === "import" && result && !plan) { setPlan({ path, ...result }); return; }
      if (mode === "import") refresh();
      reset();
      setMessage(!inTauri ? t("演示模式，未写入文件") : mode === "import" ? t("已导入主机与凭据") : t("已保存到 {0}", path));
    } catch (e) { setPlan(undefined); setMessage(friendlyError(e)); }
    finally { setBusy(false); }
  };
  return <details className="set-card archive-card" onToggle={e => { if (!e.currentTarget.open && !busy) reset(); }}>
    <summary data-testid="archive-open">{t("备份与迁移")}</summary>
    <div className="archive-body">
      <select value={mode} data-testid="archive-mode" disabled={busy} onChange={e => {
        reset(); setMessage(""); setMode(e.target.value as Mode);
      }}>
        <option value="backup">{t("加密导出主机与凭据")}</option>
        <option value="import">{t("从加密备份导入")}</option>
        <option value="config">{t("导出 OpenSSH 配置")}</option>
      </select>
      <span className="dim">{mode === "config" ? t("配置为明文，仅含连接地址、账号、端口和跳板。请选择新文件。")
        : t("包含主机指纹和凭据，不含启动命令、会话与转发授权。请妥善保管口令，遗失无法找回。")}</span>
      {mode !== "config" && !plan && <input type="password" data-testid="archive-pass" autoComplete="new-password"
        placeholder={t("备份口令（至少 12 个字符）")} value={pass} onChange={e => setPass(e.target.value)} disabled={busy}/>}
      {mode === "backup" && <input type="password" data-testid="archive-repeat" autoComplete="new-password"
        placeholder={t("再次输入口令")} value={repeat} onChange={e => setRepeat(e.target.value)} disabled={busy}/>}
      {mode === "backup" && repeat && pass !== repeat && <span className="err">{t("两次口令不一致")}</span>}
      {plan && <div data-testid="archive-preview">
        <b>{t("将新增 {0} 台主机、{1} 份凭据", plan.hosts.length, plan.keys)}</b>
        {plan.credentials?.map((key,i) => <div key={"cred-"+i} className="mono"><bdi>{key}</bdi></div>)}
        {plan.hosts.map((h,i) => <div key={"host-"+i}><bdi>{h}</bdi></div>)}
        <strong>{t("跳过冲突或依赖缺失的主机（{0}）", plan.skipped.length)}</strong>
        {plan.skipped.map(({host, reason},i) => <div key={"skip-"+i}>
          <bdi>{host}</bdi> <span className="dim">· {t(skipReason[reason])}</span>
        </div>)}
      </div>}
      <div className="row">
        <button data-testid="archive-run" disabled={busy || (mode !== "config" && pass.trim().length < 12) ||
          (mode === "backup" && pass !== repeat) || (plan && !plan.keys && !plan.hosts.length)}
          onClick={() => void run()}>{busy ? t("处理中…") : plan ? t("确认导入") : mode === "import" ? t("选择备份并预览") : t("另存为…")}</button>
        {plan && <button className="ghost" disabled={busy} onClick={reset}>{t("取消")}</button>}
      </div>
      {message && <span role="status">{message}</span>}
    </div>
  </details>;
}
