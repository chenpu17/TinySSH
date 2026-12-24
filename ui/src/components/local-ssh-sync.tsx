import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as clipboard from "@tauri-apps/plugin-clipboard-manager";
import { invoke, inTauri } from "../adapter/bridge";
import type {
  LocalSshKeyAction,
  LocalSshSyncHostPreview,
  LocalSshSyncOutcome,
  LocalSshSyncPreview,
} from "../adapter/wire";
import { friendlyError } from "../app-data";
import { t } from "../i18n";
import { isMobilePlatform } from "../platform";

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function outcomeText(o: LocalSshSyncOutcome, mode: "apply" | "revoke"): string {
  if (!o.ok) return o.error ?? t("操作失败");
  const action: LocalSshKeyAction | null = o.key_action;
  if (mode === "apply") {
    if (action === "already_present") {
      return t("公钥已存在，已同步本机配置（ssh {0}）", o.alias);
    }
    return t("已写入远端公钥并同步配置（ssh {0}）", o.alias);
  }
  if (action === "removed") return t("已移除本机配置并清理远端公钥");
  if (action === "not_present") return t("已移除本机配置（远端未找到该公钥）");
  return t("已从本机 ~/.ssh/tinyssh_config 移除");
}

export function LocalSshSyncCard({
  hostsRevision,
  preselectHostId,
  onClearPreselect,
}: {
  hostsRevision: number;
  preselectHostId?: string | null;
  onClearPreselect?: () => void;
}) {
  const [open, setOpen] = useState(Boolean(preselectHostId));
  const [preview, setPreview] = useState<LocalSshSyncPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<"apply" | "revoke" | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 永远默认不勾选，只操作用户显式选中的主机；右键单台进入时仅预选那一台。
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [aliases, setAliases] = useState<Record<string, string>>({});
  const [removeRemoteKey, setRemoveRemoteKey] = useState(false);
  const [lastMode, setLastMode] = useState<"apply" | "revoke">("apply");
  const [outcomes, setOutcomes] = useState<Record<string, LocalSshSyncOutcome>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const cardRef = useRef<HTMLDetailsElement>(null);

  const loadPreview = useCallback(async (keepAliases = false) => {
    setLoading(true);
    setErr(null);
    try {
      const data = await invoke("local_ssh_sync_preview", undefined);
      setPreview(data);
      setAliases((prev) => {
        const next: Record<string, string> = {};
        for (const h of data.hosts) {
          next[h.host_id] = keepAliases && prev[h.host_id] !== undefined ? prev[h.host_id] : h.alias;
        }
        return next;
      });
      setSelected((prev) => {
        const valid = new Set(data.hosts.map((h) => h.host_id));
        const next = new Set<string>();
        for (const id of prev) if (valid.has(id)) next.add(id);
        return next;
      });
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadPreview(false);
  }, [open, hostsRevision, loadPreview]);

  useEffect(() => {
    if (!preselectHostId) return;
    setOpen(true);
    setNotice(null);
    setErr(null);
    setOutcomes({});
    setSelected(new Set([preselectHostId]));
    cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    onClearPreselect?.();
  }, [preselectHostId, onClearPreselect]);

  const hostsById = useMemo(() => {
    const map = new Map<string, LocalSshSyncHostPreview>();
    for (const h of preview?.hosts ?? []) map.set(h.host_id, h);
    return map;
  }, [preview]);

  // 勾选带跳板的主机时，若跳板机尚未同步，联动勾选整条跳板链（避免本机 ProxyJump 失灵）
  const toggleHost = (hostId: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(hostId);
        let cur = hostsById.get(hostId);
        const linked: string[] = [];
        for (let depth = 0; depth < 4 && cur?.jump_host_id; depth++) {
          const jump = hostsById.get(cur.jump_host_id);
          if (!jump) break;
          if (!jump.synced && !next.has(jump.host_id)) {
            next.add(jump.host_id);
            linked.push(jump.name);
          }
          cur = jump;
        }
        if (linked.length > 0) {
          setNotice(t("已联动勾选跳板机：{0}", linked.join("、")));
        }
      } else {
        next.delete(hostId);
      }
      return next;
    });
  };

  if (isMobilePlatform()) return null;

  const hosts = preview?.hosts ?? [];
  const syncedCount = hosts.filter((h) => h.synced).length;
  const selectedIds = hosts.filter((h) => selected.has(h.host_id)).map((h) => h.host_id);
  const selectedSyncedIds = hosts
    .filter((h) => selected.has(h.host_id) && h.synced)
    .map((h) => h.host_id);

  const invalidSelectedAlias = selectedIds.find((id) => {
    const val = (aliases[id] ?? hostsById.get(id)?.alias ?? "").trim();
    return !ALIAS_RE.test(val);
  });

  const runApply = async () => {
    if (busy || selectedIds.length === 0) return;
    if (invalidSelectedAlias) {
      setErr(t("别名仅允许字母、数字、.、_、-，且不能以 - 开头"));
      return;
    }
    setBusy("apply");
    setErr(null);
    setNotice(null);
    setLastMode("apply");
    try {
      const selections = selectedIds.map((host_id) => ({
        host_id,
        alias: (aliases[host_id] ?? "").trim() || null,
      }));
      const report = await invoke("local_ssh_sync_apply", { selections });
      const byId: Record<string, LocalSshSyncOutcome> = {};
      for (const o of report.outcomes) byId[o.host_id] = o;
      setOutcomes(byId);
      const okCount = report.outcomes.filter((o) => o.ok).length;
      const failCount = report.outcomes.length - okCount;
      const genNote = report.key_generated ? t("（已自动生成 ~/.ssh/id_ed25519）") : "";
      if (!inTauri) {
        setNotice(t("演示模式：已模拟为 {0} 台主机配置本机免密", okCount));
      } else if (failCount === 0) {
        setNotice(t("已完成 {0} 台主机的本机免密配置{1}", okCount, genNote));
      } else {
        setNotice(t("成功 {0} 台，失败 {1} 台{2}", okCount, failCount, genNote));
      }
      await loadPreview(false);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(null);
    }
  };

  const runRevoke = async () => {
    if (busy || selectedSyncedIds.length === 0) return;
    setBusy("revoke");
    setErr(null);
    setNotice(null);
    setLastMode("revoke");
    try {
      const report = await invoke("local_ssh_sync_revoke", {
        hostIds: selectedSyncedIds,
        removeRemoteKey,
      });
      const byId: Record<string, LocalSshSyncOutcome> = {};
      for (const o of report.outcomes) byId[o.host_id] = o;
      setOutcomes(byId);
      const okCount = report.outcomes.filter((o) => o.ok).length;
      const failCount = report.outcomes.length - okCount;
      if (failCount === 0) {
        setNotice(t("已撤销 {0} 台主机的本机免密配置", okCount));
        setSelected((prev) => {
          const next = new Set(prev);
          for (const o of report.outcomes) if (o.ok) next.delete(o.host_id);
          return next;
        });
      } else {
        setNotice(t("撤销成功 {0} 台，失败 {1} 台", okCount, failCount));
      }
      await loadPreview(false);
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setBusy(null);
    }
  };

  const copySshCmd = async (hostId: string, alias: string) => {
    const cmd = `ssh ${alias}`;
    try {
      if (inTauri) await clipboard.writeText(cmd);
      else await navigator.clipboard?.writeText(cmd);
      setCopiedId(hostId);
      window.setTimeout(() => setCopiedId((cur) => (cur === hostId ? null : cur)), 1800);
    } catch {
      /* 剪贴板权限受限时静默忽略 */
    }
  };

  return (
    <details
      ref={cardRef}
      className="set-card local-ssh-card"
      open={open}
      onToggle={(e) => {
        const nextOpen = e.currentTarget.open;
        setOpen(nextOpen);
        if (!nextOpen && !busy) {
          setErr(null);
          setNotice(null);
        }
      }}
    >
      <summary data-testid="local-ssh-open">
        <span>{t("本机免密登录")}</span>
        {syncedCount > 0 && (
          <span className="dim" style={{ marginLeft: 8, fontWeight: 400 }}>
            {t("已配置 {0} 台", syncedCount)}
          </span>
        )}
      </summary>
      <div className="local-ssh-body">
        <div className="dim">
          {t("仅对你勾选的主机推送本机公钥到远端 authorized_keys，并把别名同步到 ~/.ssh/tinyssh_config（通过 ~/.ssh/config 顶部 Include 引入，不改写原有配置）。")}
        </div>

        {preview && (
          <div className="lss-key-line mono" data-testid="local-ssh-key-status">
            {preview.needs_passphrase_pubkey ? (
              <span className="err">
                {t("检测到 ~/.ssh/id_ed25519 但缺少 .pub 文件且私钥有口令，请先在终端导出公钥后再配置。")}
              </span>
            ) : preview.key_exists ? (
              <span>
                {t("复用本机密钥：")}
                {preview.key_path}
                {preview.key_fingerprint ? ` · ${preview.key_fingerprint}` : ""}
              </span>
            ) : (
              <span>
                {t("尚未检测到 ~/.ssh/id_ed25519，首次配置时将自动生成（0600 权限）。")}
              </span>
            )}
          </div>
        )}

        {err && (
          <div className="err" role="alert" data-testid="local-ssh-err">
            ✕ {err}
          </div>
        )}
        {notice && (
          <div className="ok" role="status" data-testid="local-ssh-status">
            {notice}
          </div>
        )}

        {loading && !preview && <div className="dim">{t("读取主机与本机配置…")}</div>}

        {preview && hosts.length === 0 && (
          <div className="dim">{t("还没有可配置的远端 SSH 主机。")}</div>
        )}

        {preview && hosts.length > 0 && (
          <>
            <div className="row lss-toolbar">
              <span className="dim">
                {t("已选 {0} / {1} 台（默认全不选，请按需勾选）", selectedIds.length, hosts.length)}
              </span>
              <span style={{ flex: 1 }} />
              {selectedIds.length > 0 && (
                <button
                  type="button"
                  className="ghost"
                  disabled={busy !== null}
                  onClick={() => setSelected(new Set())}
                >
                  {t("清空选择")}
                </button>
              )}
              <button
                type="button"
                className="ghost"
                disabled={busy !== null || loading}
                onClick={() => void loadPreview(true)}
              >
                {loading ? t("刷新中…") : t("刷新")}
              </button>
            </div>

            <div className="lss-list" data-testid="local-ssh-list">
              {hosts.map((h) => {
                const isChecked = selected.has(h.host_id);
                const aliasVal = aliases[h.host_id] ?? h.alias;
                const aliasBad = isChecked && !ALIAS_RE.test(aliasVal.trim());
                const out = outcomes[h.host_id];
                return (
                  <div
                    key={h.host_id}
                    className={"lss-row" + (isChecked ? " on" : "")}
                    data-testid="local-ssh-row"
                    data-host-id={h.host_id}
                  >
                    <input
                      type="checkbox"
                      data-testid="local-ssh-check"
                      checked={isChecked}
                      disabled={busy !== null}
                      aria-label={t("选择主机 {0}", h.name)}
                      onChange={(ev) => toggleHost(h.host_id, ev.target.checked)}
                    />
                    <div className="lss-main">
                      <div className="lss-head">
                        <strong><bdi>{h.name}</bdi></strong>
                        <span className={h.synced ? "lss-badge synced" : "lss-badge"}>
                          {h.synced ? t("已配置") : t("未配置")}
                        </span>
                        {h.jump_host_name && (
                          <span className="lss-badge">{t("跳板：{0}", h.jump_host_name)}</span>
                        )}
                        {h.missing_credential && (
                          <span className="lss-badge warn">{t("待补密码")}</span>
                        )}
                      </div>
                      <div className="dim mono lss-endpoint">
                        <bdi>{h.username}@{h.address}:{h.port}</bdi>
                      </div>
                      <div className="lss-alias-row">
                        <span className="dim mono">ssh</span>
                        <input
                          type="text"
                          className={"mono lss-alias-input" + (aliasBad ? " invalid" : "")}
                          data-testid="local-ssh-alias"
                          value={aliasVal}
                          disabled={busy !== null}
                          aria-label={t("{0} 的本机 SSH 别名", h.name)}
                          placeholder={h.alias}
                          onChange={(ev) =>
                            setAliases((prev) => ({ ...prev, [h.host_id]: ev.target.value }))
                          }
                        />
                        {h.synced && (
                          <button
                            type="button"
                            className="ghost lss-copy"
                            disabled={busy !== null}
                            onClick={() => void copySshCmd(h.host_id, h.alias)}
                          >
                            {copiedId === h.host_id ? t("已复制") : t("复制命令")}
                          </button>
                        )}
                      </div>
                      {aliasBad && (
                        <div className="err lss-msg">
                          {t("别名仅允许字母、数字、.、_、-，且不能以 - 开头")}
                        </div>
                      )}
                      {out && (
                        <div className={(out.ok ? "ok" : "err") + " lss-msg"} data-testid="local-ssh-outcome">
                          {out.ok ? "✓ " : "✕ "}
                          {outcomeText(out, lastMode)}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {selectedSyncedIds.length > 0 && (
              <label className="lss-opt-check">
                <input
                  type="checkbox"
                  checked={removeRemoteKey}
                  disabled={busy !== null}
                  onChange={(ev) => setRemoveRemoteKey(ev.target.checked)}
                />
                <span>{t("撤销时同时从远端 authorized_keys 移除此公钥（若其他工具也用 ~/.ssh/id_ed25519 请勿勾选）")}</span>
              </label>
            )}

            <div className="row lss-actions">
              <button
                type="button"
                className="primary"
                data-testid="local-ssh-apply"
                disabled={
                  busy !== null ||
                  selectedIds.length === 0 ||
                  Boolean(invalidSelectedAlias) ||
                  Boolean(preview.needs_passphrase_pubkey)
                }
                onClick={() => void runApply()}
              >
                {busy === "apply"
                  ? t("正在推送公钥并同步…")
                  : t("为选中主机配置免密（{0}）", selectedIds.length)}
              </button>
              {selectedSyncedIds.length > 0 && (
                <button
                  type="button"
                  className="ghost"
                  data-testid="local-ssh-revoke"
                  disabled={busy !== null}
                  onClick={() => void runRevoke()}
                >
                  {busy === "revoke"
                    ? t("正在撤销…")
                    : t("撤销选中配置（{0}）", selectedSyncedIds.length)}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </details>
  );
}
