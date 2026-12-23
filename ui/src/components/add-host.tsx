import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { invoke } from "../adapter/bridge";
import type { AuthDraft, Host, IdentityMeta, SshConfigPreview } from "../adapter/wire";
import { friendlyError, hostAddressOk, normalizeHostAddress, parsePort } from "../app-data";
import { t } from "../i18n";
import { SecretInput } from "./secret-input";

// IME 组合期守卫（§7.3 与 resolveAction 同口径：isComposing 与 keyCode 229 双查）——
// 中文输入法敲 Enter 是「确认候选词」，不是提交表单。表单全部回车提交经此封装。
// preventDefault（六轮 D6-1）：提交成功关浮层后 useDialogFocus 回焦 opener，本
// keydown 的默认动作（合成激活 click，detail=0）会落在刚回焦的 opener 上——
// 「保存成功」随即被顶回成「重开对话框」。提交统一走 fn，默认激活一律取消。
const enterKey = (fn: () => void) => (e: ReactKeyboardEvent<HTMLInputElement>) => {
  if (e.key === "Enter" && !(e.nativeEvent.isComposing || e.keyCode === 229)) {
    e.preventDefault();
    fn();
  }
};

// prefill（C7/DF7.4）：导入面板「转手工表单」用预览载荷预填——upsert_host，零新命令。
// 挂在居中对话框里（用户反馈二轮：220px 侧栏塞不下），onCancel 由对话框传「取消」钮。

// 凭据草稿脏旗标（六轮 D6-4）：私钥/口令/密码是用户粘贴的高价值输入——Esc/✕
// 静默丢弃损失不成比例。表单内 effect 维护，App 层的关闭链（Esc/✕/取消）读它
// 做「第一次只提示、第二次才真关」的双击确认；关闭时由 App 复位。
export const addHostCredDirty = { value: false };
export function AddHostForm({ onSaved, editHost, prefill, onCancel, hosts, onSavingChange }: { onSaved: (hostId: string, wasEdit: boolean, connect: boolean) => void; editHost?: Host | null; prefill?: SshConfigPreview | null; onCancel?: () => void; hosts?: Host[]; onSavingChange?: (saving: boolean) => void }) {
  const editing = !!editHost;
  const [name, setName] = useState(editHost?.name ?? prefill?.name ?? "");
  const [address, setAddress] = useState(editHost?.address ?? prefill?.address ?? "");
  const [port, setPort] = useState(editHost ? String(editHost.port) : String(prefill?.port ?? 22));
  const [username, setUsername] = useState(editHost?.username ?? (prefill && !prefill.user_specified ? "" : prefill?.username ?? ""));
  const [authMode, setAuthMode] = useState<"password" | "key" | "agent">(
    editHost ? (editHost.auth_type === "Key" ? "key" : editHost.auth_type === "Agent" ? "agent" : "password") : prefill ? (prefill.has_identity ? "key" : "agent") : "password");
  const [charset, setCharset] = useState<"utf-8" | "gbk">(editHost?.charset ?? "utf-8");
  const [tagsInput, setTagsInput] = useState((editHost?.tags ?? (prefill ? ["ssh-config"] : [])).join(","));
  // ProxyJump：跳板机（可选）——引用既有主机条目（复用其凭据/TOFU/编辑/审计，
  // 不做内联凭据）。候选排除自身/「本机」/链路会绕回自身的主机（成环 UX 前置，
  // 后端 upsert 同门兜底）。
  const [jumpId, setJumpId] = useState<string>(editHost?.jump_host_id ?? "");
  const [jumpCandidates, setJumpCandidates] = useState<Host[]>([]);
  // tmux 联动：启动命令（连接成功后自动执行一次，如 tmux new -A -s work——
  // attach-or-create 惯用法）。通用原语而非 tmux 专属开关；本机条目无此概念。
  const [integration, setIntegration] = useState(editHost?.shell_integration === true);
  const [startupCmd, setStartupCmd] = useState<string>(editHost?.startup_command ?? "");
  const sameEndpoint = (h: Host) =>
    normalizeHostAddress(h.address).toLowerCase() === normalizeHostAddress(address).toLowerCase()
    && h.port === parsePort(port) && h.username === username.trim() && (h.jump_host_id ?? "") === jumpId;
  const canKeepPassword = editHost?.auth_type === "Password" && !!editHost.identity_id && sameEndpoint(editHost);
  const [password, setPassword] = useState("");
  const [pem, setPem] = useState("");
  const [passphrase, setPassphrase] = useState("");
  // 私钥先绑定后确认（FR-2 指纹确认）：粘贴/文件/生成 → create_identity 落库 →
  // 出示指纹给用户核对，保存时只引用 identity_id——明文与私钥都不随表单走
  const [identity, setIdentity] = useState<IdentityMeta | null>(null);
  // R21（§265「认证支持已有密钥」）：绑定凭据库里已有的（含取消表单后未绑定的）凭据
  const [pickedIdentity, setPickedIdentity] = useState<string>(editHost?.auth_type === "Key" ? editHost.identity_id ?? "" : "");
  const [knownIdentities, setKnownIdentities] = useState<IdentityMeta[]>([]);
  const [busy, setBusy] = useState(false);
  // 保存专用在途标记（busy 同时覆盖生成/导入密钥）：只有 upsert 已发出时
  // 取消才该明说「正在保存」——密钥操作往往几秒内可回退，不该被同一句话误导
  const [saving, setSaving] = useState(false);
  // 在途保存上抛给对话框壳：Esc/✕ 与「取消」钮同样必须停手——upsert 已发出后
  // 关框并不能撤销保存，成功回调仍会建连，「取消」就成了「保存并连接」。
  useEffect(() => { onSavingChange?.(saving); }, [saving, onSavingChange]);
  useEffect(() => () => { onSavingChange?.(false); }, [onSavingChange]);
  const [err, setErr] = useState<string | null>(null);
  // 错误与字段的关联（表单错误契约）：错误持续到**相关字段**修改或重新提交——
  // 只在出错字段被改时清除，避免「随便敲哪个框都闪掉」或「改对了错误还挂着」。
  // null = 跨字段错误（如 upsert 失败），只有重新提交才清。
  const [errField, setErrField] = useState<string | null>(null);
  const setFormErr = (msg: string | null, field: string | null = null) => {
    setErr(msg);
    setErrField(msg ? field : null);
  };
  const clearErrFor = (field: string) => {
    if (errField === field) setFormErr(null);
  };
  // 出错字段的读屏关联（容器在下方 role=alert，id=ah-error）
  const errA11y = (field: string) => err && errField === field
    ? { "aria-invalid": true as const, "aria-describedby": "ah-error" }
    : {};
  // 校验失败聚焦出错字段（审查二轮 UX2-6②）：错误条 role=alert 播报，焦点跟过去
  const nameRef = useRef<HTMLInputElement | null>(null);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const portRef = useRef<HTMLInputElement | null>(null);
  const usernameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    invoke("list_identities")
      .then((xs) => setKnownIdentities(xs.filter((x) => x.kind !== "Password")))
      .catch(() => { /* 选择器降级为空，仍可生成/导入 */ });
    invoke("list_hosts")
      .then((xs) => setJumpCandidates(xs))
      .catch(() => { /* 跳板选择器降级为空：仍可直连 */ });
  }, []);

  // 凭据草稿脏旗标上报（六轮 D6-4，见 addHostCredDirty 注）：随编辑即时翻转，
  // App 层关闭链据此做双击确认。不看 authMode——切走认证方式时 pem 草稿仍在
  // state（切回来还在），关闭仍会一起丢，dirty 必须保持。identity 已落库
  // （create_identity）不损失，不算 dirty。
  useEffect(() => {
    addHostCredDirty.value = password !== "" || pem.trim() !== "" || passphrase !== "";
    return () => { addHostCredDirty.value = false; };
  }, [authMode, password, pem, passphrase, identity]);

  // 跳板候选：排除自身/本机/成环（沿 jump_host_id 向上走，绕回自身即排除；
  // seen 集合同时防他人成环导致死循环）。后端 upsert 会再验一遍。
  const jumpOptions = jumpCandidates.filter((h) => {
    if (h.id === editHost?.id || h.id === "local") return false;
    let cur: string | null = h.jump_host_id ?? null;
    const seen = new Set<string>([h.id]);
    while (cur) {
      if (cur === editHost?.id || seen.has(cur)) return false;
      seen.add(cur);
      cur = jumpCandidates.find((x) => x.id === cur)?.jump_host_id ?? null;
    }
    return true;
  });

  const keyLabel = () => `${username.trim() || "key"}@${address.trim() || name.trim() || "host"}`;

  // 粘贴/文件读入的私钥 → 凭据库身份；只回元数据，不出私钥明文
  const importPem = async () => {
    setFormErr(null);
    // 私钥内容/口令相关错误挂在 pem 字段：改私钥或口令即视为已修改相关字段
    if (!pem.includes("PRIVATE KEY")) { setFormErr(t("请先粘贴 OpenSSH / PEM 格式的私钥内容，或「从文件导入…」"), "pem"); return; }
    setBusy(true);
    try {
      const meta = await invoke("create_identity", {
        req: { Import: { label: keyLabel(), pem, passphrase: passphrase || null } },
      });
      setIdentity(meta);
      setPickedIdentity(""); // 新导入的密钥接管当前表单（覆盖已有密钥选择）
    } catch (e) {
      setFormErr(friendlyError(e), "pem");
    } finally {
      setBusy(false);
    }
  };

  // FR-2 生成 ed25519：vault 侧生成并加密落库，UI 只拿指纹
  const genKey = async () => {
    setFormErr(null);
    setBusy(true);
    try {
      const meta = await invoke("create_identity", {
        req: { Generate: { label: keyLabel(), kind: "Ed25519" } },
      });
      setIdentity(meta);
      setPickedIdentity(""); // 新生成的密钥接管当前表单（覆盖已有密钥选择）
    } catch (e) {
      setFormErr(friendlyError(e));
    } finally {
      setBusy(false);
    }
  };

  // connect=false 走「仅保存」：批量录入场景不被逐台自动连接绑架（五人走查·林姐/小王）
  const submit = async (connect = true, nameFromAddr?: string) => {
    if (busy) return; // 回车提交绕过按钮 disabled——在途时丢弃重复提交
    setFormErr(null);
    // 地址框回车（找茬四轮 D4）：名称空则以地址补名（与 onBlur 同款联动，避免
    // 「名称不能为空」拦在最高频动线上）——「填完地址回车」是表单主动线，此前
    // 唯独地址框 Enter 不提交、其余输入框都能。补名只在**名称空**时生效（找茬
    // 五轮 B-1）：`??` 会把非空空串当 nullish、已填的名称被地址静默覆盖（编辑
    // 流回地址框改错字后回车=主机改名成地址）
    const nameVal = (name.trim() ? name : nameFromAddr ?? name).trim();
    if (!nameVal || !address.trim() || !username.trim()) {
      const field = !nameVal ? "name" : !address.trim() ? "address" : "username";
      setFormErr(t("名称、地址、用户名都不能为空"), field);
      (!nameVal ? nameRef : !address.trim() ? addressRef : usernameRef).current?.focus();
      return;
    }
    // 地址格式校验（P2-3）：IP（v4/v6）或域名，不带协议/端口/路径——之前的乱码地址能一路存到「连接成功」
    if (!hostAddressOk(address)) {
      setFormErr(t("地址格式不对——应为 IP 或域名（如 192.168.1.10、server.example.com 或 ::1），不带端口与协议"), "address");
      addressRef.current?.focus();
      return;
    }
    const p = parsePort(port);
    if (p === null) {
      setFormErr(t("端口必须是 1–65535 的数字"), "port");
      portRef.current?.focus();
      return;
    }
    // 同一地址可经不同跳板访问，也可用不同账号登录。
    const nameDup = nameVal !== editHost?.name && (hosts ?? []).find((h) => h.id !== editHost?.id && h.name === nameVal);
    if (nameDup) {
      setFormErr(t("已存在同名主机「{0}」——请换一个名称，或删除旧条目后再建", nameDup.name), "name");
      nameRef.current?.focus();
      return;
    }
    const addrDup = (!editHost || !sameEndpoint(editHost)) && (hosts ?? []).find(h =>
      h.id !== editHost?.id && sameEndpoint(h));
    if (addrDup) {
      setFormErr(t("主机「{0}」已使用相同的地址、端口、用户名和跳板机", addrDup.name), "address");
      addressRef.current?.focus();
      return;
    }
    if (authMode === "password" && !canKeepPassword && !password) {
      setFormErr(t("请输入密码"), "password");
      passwordRef.current?.focus();
      return;
    }
    setBusy(true);
    setSaving(true);
    try {
      let auth: AuthDraft;
      if ((authMode === "password" && !password && canKeepPassword) ||
          (authMode === "key" && pickedIdentity && editHost?.auth_type === "Key" && pickedIdentity === editHost.identity_id) ||
          (authMode === "agent" && editHost?.auth_type === "Agent")) {
        auth = "Keep";
      } else if (authMode === "password") {
        auth = { Password: { password } };
      } else if (authMode === "agent") {
        auth = "Agent";
      } else if (pickedIdentity) {
        // R21：绑定凭据库已有密钥（含取消表单后未绑定的凭据——§267 不默默删除的消费面）
        auth = { Key: { identity_id: pickedIdentity } };
      } else {
        if (!identity) { setFormErr(t("请先「导入并确认指纹」「生成新密钥」或选择已有密钥"), "pem"); setSaving(false); setBusy(false); return; }
        auth = { Key: { identity_id: identity.id } };
      }
      // 标签（R20）：逗号分隔（中英文逗号皆可）→ 去重去空
      const tags = [...new Set(tagsInput.split(/[,，]/).map((x) => x.trim()).filter(Boolean))];
      const hid = await invoke("upsert_host", {
        host: {
          id: editHost?.id ?? null, name: nameVal, address: normalizeHostAddress(address),
          port: p, username: username.trim(), auth, tags,
          charset,
          jump_host_id: jumpId || null,
          startup_command: startupCmd.trim() || null,
          shell_integration: integration,
        },
      });
      if (!editing) { setName(""); setAddress(""); setPort("22"); setPem(""); setPassphrase(""); setIdentity(null); setPickedIdentity(""); setTagsInput(""); setJumpId(""); }
      setPassword(""); // 编辑更换密码后同样清空输入，不明文残留
      onSaved(hid, editing, connect);
    } catch (e) {
      // upsert 失败是跨字段错误（可能是 vault/IO/网络）：保留到重新提交
      setFormErr(friendlyError(e));
    } finally {
      setSaving(false);
      setBusy(false);
    }
  };

  return (
    <div className="card add-host">
      <div className="connection-fields">
      {prefill && !editing && (
        <div className="dim" style={{ fontSize: "calc(11px * var(--ui-font-scale))", marginBottom: 6 }}>
          {t("预填自 ~/.ssh/config:")}{prefill.source_line}
          {prefill.unsupported.some((u) => u.level === "Blocking") && t("（含不兼容指令，请核对后保存）")}
          {!prefill.user_specified && t("（config 未指定用户，请补全）")}
        </div>
      )}
      <div className="row connection-target" style={{ alignItems: "flex-end" }}>
        <div className="ah-field" style={{ flex: 1 }}>
          <label htmlFor="ah-name">{t("名称")}</label>
          <input id="ah-name" ref={nameRef} value={name} onChange={(e) => { setName(e.target.value); clearErrFor("name"); }} autoFocus
            onKeyDown={enterKey(() => submit())} {...errA11y("name")}
            placeholder={t("例：我的服务器")} />
        </div>
        <div className="ah-field" style={{ flex: 2 }}>
          <label htmlFor="ah-address">{t("地址（IP 或域名）")}</label>
          <input id="ah-address" ref={addressRef} value={address}
            onChange={(e) => { setAddress(e.target.value); clearErrFor("address"); }}
            onBlur={() => { if (!name.trim() && address.trim()) { setName(address.trim()); clearErrFor("name"); } }}
            onKeyDown={enterKey(() => submit(true, address))} {...errA11y("address")}
            placeholder="server.example.com" style={{ minWidth: 0 }} />
        </div>
        <div className="ah-field" style={{ width: 76 }}>
          <label htmlFor="ah-port">{t("端口")}</label>
          <input id="ah-port" ref={portRef} value={port}
            onChange={(e) => { setPort(e.target.value); clearErrFor("port"); }}
            onKeyDown={enterKey(() => submit())} {...errA11y("port")} />
        </div>
      </div>
      <div className="row" style={{ marginTop: 6, alignItems: "flex-end" }}>
        <div className="ah-field" style={{ flex: 1 }}>
          <label htmlFor="ah-username">{t("用户名")}</label>
          <input id="ah-username" ref={usernameRef} value={username}
            onChange={(e) => { setUsername(e.target.value); clearErrFor("username"); }} placeholder={t("例：ops 或 root")}
            onKeyDown={enterKey(() => submit())} {...errA11y("username")} />
        </div>
        <div className="ah-field" style={{ flex: 1 }}>
          <label htmlFor="ah-auth-mode">{t("认证方式")}</label>
          <select id="ah-auth-mode" value={authMode} onChange={(e) => { setFormErr(null); setAuthMode(e.target.value as "password" | "key" | "agent"); }}>
            <option value="password">{t("密码登录")}</option>
            <option value="key">{t("私钥登录")}</option>
            <option value="agent">SSH Agent</option>
          </select>
        </div>
      </div>
      {/* 凭据紧跟认证方式（用户反馈三轮：密码原来排在编码/标签之后太靠下）——
          字段顺序 = 填写动线：连接信息 → 认证凭据 → 编码/标签等次要项 */}
      {editing ? (
        <>
          {authMode === "password" && editHost.auth_type === "Password" && (
            <>
              <div className="ah-field" style={{ marginTop: 6 }}>
                <label htmlFor="ah-password-new">{canKeepPassword ? t("更换密码（留空保持不变）") : t("待补密码")}</label>
                <SecretInput id="ah-password-new" ref={passwordRef} placeholder={t("输入新密码即更换（用当前主密钥重新加密）")} value={password}
                  onChange={(e) => { setPassword(e.target.value); clearErrFor("password"); }}
                  onKeyDown={enterKey(() => submit())} {...errA11y("password")} />
              </div>
              <div className="dim" style={{ marginTop: 4 }}>{canKeepPassword
                ? t("密码留空保持不变。") : editHost.identity_id ? t("连接目标已变更，请重新输入密码。")
                : t("原密码无法解密，请重新输入。新密码仅保存在 Beta 中。")}</div>
            </>
          )}
          {/* T34：信任可查证——编辑主机时出示 TOFU 信任状态与指纹原文 */}
          {editHost?.fingerprint ? (
            <div className="trust-row" style={{ marginTop: 6 }}>
              <span className="ok">✓ {t("主机指纹已信任（首次连接时确认）")}</span>
              <span className="mono fp">{editHost.fingerprint}</span>
            </div>
          ) : (
            <div className="dim" style={{ marginTop: 4 }}>{t("主机指纹尚未建立——首次连接时会出示并要求确认。")}</div>
          )}
        </>
      ) : null}
      {authMode === "password" ? editHost?.auth_type === "Password" ? null : (
        <div className="ah-field" style={{ marginTop: 6 }}>
          <label htmlFor="ah-password">{t("密码")}</label>
          <SecretInput id="ah-password" ref={passwordRef} placeholder={t("密码")} value={password}
            onChange={(e) => { setPassword(e.target.value); clearErrFor("password"); }}
            onKeyDown={enterKey(() => submit())} {...errA11y("password")} />
        </div>
      ) : authMode === "agent" ? (
        <div className="dim" style={{ marginTop: 6 }}>{t("连接时由本机 ssh-agent 签名（需已 ssh-add），私钥不出 agent。Windows 需 OpenSSH Authentication Agent 服务在运行。")}</div>
      ) : (
        <>
          {/* R21（§265 已有密钥）：绑定凭据库既有凭据——取消表单后未绑定的凭据在此回收 */}
          {(knownIdentities.length > 0 || !!pickedIdentity) && !identity && (
            <div className="ah-field" style={{ marginTop: 6 }}>
              <label htmlFor="ah-identity-pick">{t("已有密钥（凭据库）")}</label>
              <select id="ah-identity-pick" value={pickedIdentity}
                onChange={(e) => { setFormErr(null); setPickedIdentity(e.target.value); }}>
                <option value="">{t("新密钥（下方生成 / 导入）")}</option>
                {pickedIdentity && !knownIdentities.some(k => k.id === pickedIdentity) &&
                  <option value={pickedIdentity}>{t("当前密钥")} · {pickedIdentity}</option>}
                {knownIdentities.map((k) => (
                  <option key={k.id} value={k.id}>{k.label} · {k.fingerprint.slice(0, 19)}…</option>
                ))}
              </select>
            </div>
          )}
          {!pickedIdentity && (identity ? (
            <>
              <div className="trust-row" style={{ marginTop: 6 }}>
                <span className="ok">✓ {t("密钥已加密存入凭据库（{0}）", identity.label)}</span>
                <span className="mono fp">{t("指纹")}　{identity.fingerprint}</span>
              </div>
              <div className="dim" style={{ marginTop: 4 }}>{t("保存后以此密钥登录；指纹用于核对凭据库里存的是哪把钥匙。")}</div>
              <button className="ghost" style={{ marginTop: 6 }} disabled={busy} onClick={() => setIdentity(null)}>
                {t("更换密钥（重新粘贴 / 从文件导入 / 生成）")}
              </button>
            </>
          ) : (
            <>
              <div className="row" style={{ marginTop: 6, alignItems: "center" }}>
                <label className="file-btn">
                  {t("从文件导入…")}
                  <input type="file" style={{ display: "none" }} accept=".pem,.key,id_ed25519,id_rsa,id_ecdsa"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const r = new FileReader();
                      r.onload = () => { setPem(String(r.result ?? "")); clearErrFor("pem"); };
                      r.readAsText(f);
                      e.target.value = ""; // 允许同一文件二次选择仍触发 onChange
                    }} />
                </label>
                <button className="ghost" disabled={busy} onClick={genKey}>{t("生成新密钥（ed25519）")}</button>
              </div>
              <textarea id="ah-pem" aria-label={t("私钥内容")} placeholder={`-----BEGIN OPENSSH PRIVATE KEY-----\n${t("粘贴私钥内容，或点「从文件导入…」")}`} value={pem}
                onChange={(e) => { setPem(e.target.value); clearErrFor("pem"); }} rows={4} style={{ marginTop: 6, width: "100%" }} {...errA11y("pem")} />
              <div className="row" style={{ marginTop: 6, alignItems: "center" }}>
                <SecretInput id="ah-passphrase" aria-label={t("私钥口令（无可留空）")} placeholder={t("私钥口令（无可留空）")} value={passphrase} wrapStyle={{ flex: 1 }}
                  onChange={(e) => { setPassphrase(e.target.value); clearErrFor("passphrase"); }} onKeyDown={enterKey(importPem)} {...errA11y("passphrase")} />
                <button disabled={busy} onClick={importPem}>{busy ? t("处理中…") : t("导入并确认指纹")}</button>
              </div>
            </>
          ))}
        </>
      )}
      <div className="connection-options">
      <div className="ah-field" style={{ marginTop: 6 }}>
        <label htmlFor="ah-charset" title={t("远端编码（老设备中文乱码时选 GBK）")}>{t("远端编码")}</label>
        <select id="ah-charset" value={charset} onChange={(e) => setCharset(e.target.value as "utf-8" | "gbk")}>
          <option value="utf-8">{t("UTF-8（默认）")}</option>
          <option value="gbk">{t("GBK（中文 Windows / 老旧设备）")}</option>
        </select>
      </div>
      {/* ProxyJump：跳板机（可选）——经跳板转发连接目标；跳板自身的凭据/指纹
          确认沿用其主机条目（连接时会先出示跳板的指纹卡，再出示目标的） */}
      <div className="ah-field" style={{ marginTop: 6 }}>
        <label htmlFor="ah-jump">{t("跳板机（可选）")}</label>
        <select id="ah-jump" value={jumpId} data-testid="jump-select"
          onChange={(e) => { setFormErr(null); setJumpId(e.target.value); }}>
          <option value="">{t("直连（不经跳板）")}</option>
          {jumpOptions.map((h) => (
            <option key={h.id} value={h.id}>{t("{0}（{1}@{2}）", h.name, h.username, h.address)}</option>
          ))}
        </select>
      </div>
      {/* tmux 联动：启动命令——高级用户的一句话原语（tmux new -A 一条命令同时
          覆盖「有就 attach、没有就新建」）；不做 tmux 专属开关，不替用户做决定 */}
      {editHost?.id !== "local" && (
        <div className="ah-field" style={{ marginTop: 6 }}>
          <label htmlFor="ah-startup">{t("连接后执行的命令（可选）")}</label>
          <input id="ah-startup" value={startupCmd} data-testid="startup-cmd-input" spellCheck={false}
            onChange={(e) => setStartupCmd(e.target.value)}
            placeholder="cd ~/projects"
            onKeyDown={enterKey(() => submit())} />
        </div>
      )}
      {/* R20：标签（逗号分隔）——主机卡徽章显示，搜索与标签 chip 筛选可命中 */}
      <div className="ah-field" style={{ marginTop: 6 }}>
        <label htmlFor="ah-tags">{t("标签（逗号分隔）")}</label>
        <input id="ah-tags" value={tagsInput} onChange={(e) => setTagsInput(e.target.value)}
          placeholder={t("例：生产, 数据库")} onKeyDown={enterKey(() => submit())} />
      </div>
      </div>
      <label className="ah-integration">
        <input type="checkbox" data-testid="host-shell-integration" checked={integration}
          onChange={e => setIntegration(e.currentTarget.checked)} />
        <span>{t("启用 Shell 集成 · 流式视图与工具图标")}
          <small>{t("新建连接时向 Bash、Zsh 或 Fish 发送命令标记脚本，不修改配置文件。")}</small>
        </span>
      </label>
      </div>
      {err && <div className="err" id="ah-error" role="alert" style={{ marginTop: 6 }}>✕ {err}</div>}
      <div className="form-actions" data-testid="add-host-actions">
        <span className="form-note">{t("凭据加密存入本机凭据库，不会明文落盘。")}</span>
        {editing ? (
          <button disabled={busy} onClick={() => submit()}>{busy ? t("保存中…") : t("保存修改")}</button>
        ) : (
          <>
            <button disabled={busy} onClick={() => submit()}>{busy ? t("保存中…") : t("保存并连接")}</button>
            <button className="ghost" disabled={busy} onClick={() => submit(false)}
              title={t("只保存配置不连接——批量录入主机时用")}>{t("仅保存")}</button>
          </>
        )}
        {onCancel && (
          // 保存在途：取消禁用并改成「正在保存…」——此时 upsert 已发出，点取消
          // 关不掉已提交的写入，静默吞点击才是撒谎；保存失败 finally 复位后
          // 仍可正常取消，表单内容原样保留
          <button className="ghost" disabled={saving} onClick={onCancel}
            title={saving ? t("正在保存——完成后会自动关闭；保存失败可再取消") : undefined}>
            {saving ? t("正在保存…") : t("取消")}
          </button>
        )}
      </div>
    </div>
  );
}
