import { useEffect, useState } from "react";
import { invoke, inTauri, type BetaPreview } from "../adapter/bridge";
import { friendlyError } from "../app-data";
import { t } from "../i18n";

export function BetaMigration({ refresh }: { refresh: () => void }) {
  const [available, setAvailable] = useState(false);
  const [preview, setPreview] = useState<BetaPreview>();
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => {
    void invoke("beta_sync_status").then(s => setAvailable(!!s && "beta_available" in s)).catch(() => {});
  }, []);
  if (!available) return null;

  function reset() { setPreview(undefined); setSelected([]); }
  async function run() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await invoke("reconcile_beta", { token: preview?.token, selected });
      if (preview) {
        reset();
        refresh();
        setMessage(inTauri ? t("已导入 {0} 项。原库备份已保存到 {1}", selected.length, result.backup ?? "")
          : t("演示模式，未写入文件"));
      } else if (result.items.length) {
        setPreview(result);
      } else {
        setMessage(t("没有待导入的变更"));
      }
    } catch (e) {
      reset();
      setMessage(friendlyError(e));
    } finally { setBusy(false); }
  }
  const items = preview?.items ?? [];
  const byId = new Map(items.map(item => [item.id, item]));
  const chosen = new Set(selected);
  const missing = (id: string) => !chosen.has(id);
  const needsHost = (item: BetaPreview["items"][number]) =>
    item.password_for.length > 0 && item.password_for.every(missing);
  const incomplete = items.some(i => chosen.has(i.id) && (i.requires.some(missing) || needsHost(i)));
  const deletes = items.filter(i => selected.includes(i.id) && i.action === "delete").length;
  return <section className="set-card beta-migration" data-testid="beta-migration">
    <h4>{t("从 Beta 导入")}</h4>
    <p className="dim">{t("请先退出 Beta。仅导入勾选的主机和凭据，不导入启动命令。确认后先备份正式库。")}</p>
    {preview && <div className="bm-list">
      {items.map(i => <label key={i.id} className="bm-row">
        <input type="checkbox" data-testid={"beta-" + i.id} disabled={busy || i.blocked}
          checked={chosen.has(i.id)} onChange={e => setSelected(e.target.checked ?
            [...selected, i.id] : selected.filter(id => id !== i.id))}/>
        <span>
          <strong className={i.action === "delete" ? "err" : ""}>
            {i.action === "delete" ? t("删除") : i.action === "update" ? t("更新") : t("新增")}
            {i.credential_changed && !i.blocked ? t(" · 登录凭据有变更") : ""}
            {i.conflict && !i.blocked ? t(" · 冲突，请核对") : ""}
          </strong>
          <bdi>Beta · {i.label}</bdi>
          {i.current && <bdi className="dim">{t("正式版")} · {i.current}</bdi>}
          {!i.blocked && needsHost(i) && <span className="dim">
            {t("密码需随关联主机导入，请至少勾选一台")}
          </span>}
          {i.blocked ? <span className="err">{t("指纹、凭据或依赖不兼容，保留正式版")}</span>
            : i.requires.filter(missing).map(id =>
              <span className="dim" key={id}>{t("需同时勾选 {0}", byId.get(id)?.label ?? id)}</span>)}
        </span>
      </label>)}
    </div>}
    {!!deletes && <p className="err" role="alert">{t("将从正式版删除 {0} 项", deletes)}</p>}
    <div className="row">
      <button data-testid="beta-run" disabled={busy || (!!preview && (!selected.length || incomplete))}
        onClick={() => void run()}>{busy ? t("处理中…") : preview ?
          t("确认应用 {0} 项", selected.length) : t("预览变更")}</button>
      {preview && <button className="ghost" disabled={busy} onClick={reset}>{t("取消")}</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
