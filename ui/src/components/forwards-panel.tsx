// 端口转发任务面板（R40 §6.6，从 App.tsx 拆出，零语义变更）

import { describe, type useForwardPresets } from "../hooks/use-forward-presets";
import type { ForwardInfo } from "../adapter/wire";
import { isLoopbackAddr } from "../hooks/use-forwards";
import { t } from "../i18n";

export interface ForwardsPanelProps {
  presets: ReturnType<typeof useForwardPresets>;
  openExternal: (url: string) => void;
  sid: string | null;
  forwards: ForwardInfo[];
  fwdKind: "Local" | "Remote" | "Dynamic";
  setFwdKind: (v: "Local" | "Remote" | "Dynamic") => void;
  fwdLAddr: string;
  setFwdLAddr: (v: string) => void;
  fwdPort: string;
  setFwdPort: (v: string) => void;
  fwdHost: string;
  setFwdHost: (v: string) => void;
  fwdTPort: string;
  setFwdTPort: (v: string) => void;
  fwdBusy: boolean;
  fwdExposeAck: boolean;
  setFwdExposeAck: (v: boolean) => void;
  fwdFieldErr: { listen?: string; target?: string } | null;
  setFwdFieldErr: (v: { listen?: string; target?: string } | null) => void;
  fwdStopping: Set<string>;
  fwdStopErr: Record<string, string>;
  fwdErrA11y: (group: "listen" | "target") => Record<string, unknown>;
  addForward: () => Promise<void>;
  stopForward: (id: string) => Promise<void>;
}

export function ForwardsPanel(p: ForwardsPanelProps) {
  const {
    sid, forwards, fwdKind, setFwdKind, fwdLAddr, setFwdLAddr, fwdPort, setFwdPort,
    fwdHost, setFwdHost, fwdTPort, setFwdTPort, fwdBusy, fwdExposeAck, setFwdExposeAck,
    fwdFieldErr, setFwdFieldErr, fwdStopping, fwdStopErr, fwdErrA11y, addForward, stopForward,
  } = p;

  return (
    <div className="section">
      <h4>{t("端口转发")}</h4>
      {p.presets.legacy.map(item => <div className="card fwd-preset" key={"legacy-"+describe(item.spec)} data-testid="preset-legacy">
        <div className="mono">{describe(item.spec)}</div>
        <span className="dim">{t("旧预设已暂停。确认后绑定当前连接，自启需重新勾选。")}</span>
        <div className="row">
          <button className="ghost" disabled={p.presets.busy} data-testid="preset-confirm"
            onClick={()=>p.presets.confirmLegacy(item)}>{t("绑定当前连接")}</button>
          <button className="ghost" disabled={p.presets.busy} onClick={()=>p.presets.remove(item)}>{t("移除")}</button>
        </div>
      </div>)}
      {p.presets.items.map(item => <div className="card fwd-preset" key={describe(item.spec)} data-testid="forward-preset">
        <div className="mono">{describe(item.spec)}</div>
        <div className="row">
          <label><input type="checkbox" data-testid="preset-auto" checked={item.auto} disabled={p.presets.busy}
            onChange={()=>p.presets.toggle(item)} />{t("下次连接时启动")}</label>
          <button className="ghost" data-testid="preset-start" onClick={()=>p.presets.start(item)}>{t("启动")}</button>
          <button className="ghost" disabled={p.presets.busy} data-testid="preset-remove" onClick={()=>p.presets.remove(item)}>{t("移除")}</button>
        </div>
      </div>)}
      {!sid ? (
        <div className="side-quiet">{t("连接 SSH 会话后可建本地 / 远程 / SOCKS5 转发，随会话断开自动失效、重连自动恢复。")}</div>
      ) : (
        <>
          <div className="row fwd-form">
            <select value={fwdKind} onChange={(e) => { setFwdKind(e.target.value as "Local" | "Remote" | "Dynamic"); setFwdFieldErr(null); setFwdExposeAck(false); }} title={t("转发类型")}>
              <option value="Local">{t("本地端口访问远端服务（-L）")}</option>
              <option value="Remote">{t("远端端口访问本机服务（-R）")}</option>
              <option value="Dynamic">{t("SOCKS5 代理（-D）")}</option>
            </select>
          </div>
          <div className="row fwd-form" style={{ marginTop: 4, alignItems: "flex-end" }}>
            <div className="ah-field" style={{ flex: 1 }}>
              <label>{t("监听地址")}{fwdKind === "Remote" ? t("（在远端服务器）") : t("（在本机）")}</label>
              <input className="mono" value={fwdLAddr} placeholder="127.0.0.1" {...fwdErrA11y("listen")}
                onChange={(e) => { setFwdLAddr(e.target.value); setFwdExposeAck(false); setFwdFieldErr(null); }} />
            </div>
            <div className="ah-field" style={{ width: 88 }}>
              <label>{fwdKind === "Remote" ? t("远端端口") : t("本地端口")}</label>
              <input className="mono" value={fwdPort} placeholder="8080" {...fwdErrA11y("listen")}
                onChange={(e) => { setFwdPort(e.target.value); setFwdFieldErr(null); }} />
            </div>
          </div>
          {fwdFieldErr?.listen && <div className="fwd-err" id="fwd-err-listen" data-testid="fwd-err-listen">⚠ {fwdFieldErr.listen}</div>}
          {fwdKind === "Dynamic" ? <div className="dim">{t("SOCKS5 无认证，仅允许监听本机回环地址")}</div> : !isLoopbackAddr(fwdLAddr) && (
            <label className="fwd-expose" data-testid="fwd-expose">
              <input type="checkbox" checked={fwdExposeAck} onChange={(e) => { setFwdExposeAck(e.target.checked); setFwdFieldErr(null); }} />
              <span>{t("我确认暴露范围：监听")} <b>{fwdLAddr}</b> {t("将对本机所在网络的所有设备可见，任何能访问该地址的设备都可经此转发")}。</span>
            </label>
          )}
          {fwdKind !== "Dynamic" && (
            <div className="row fwd-form" style={{ marginTop: 4, alignItems: "flex-end" }}>
              <div className="ah-field" style={{ flex: 1 }}>
                <label>{fwdKind === "Remote" ? t("目标（本机侧解析）") : t("目标（远端侧解析）")}</label>
                <input className="mono" value={fwdHost} placeholder={fwdKind === "Remote" ? t("回到本机·主机") : t("目标主机")} {...fwdErrA11y("target")}
                  onChange={(e) => { setFwdHost(e.target.value); setFwdFieldErr(null); }} />
              </div>
              <div className="ah-field" style={{ width: 76 }}>
                <label>{t("端口")}</label>
                <input className="mono" value={fwdTPort} placeholder="22" {...fwdErrA11y("target")}
                  onChange={(e) => { setFwdTPort(e.target.value); setFwdFieldErr(null); }} />
              </div>
            </div>
          )}
          {fwdFieldErr?.target && <div className="fwd-err" id="fwd-err-target" data-testid="fwd-err-target">⚠ {fwdFieldErr.target}</div>}
          <div className="row" style={{ marginTop: 6 }}>
            <button disabled={fwdBusy} onClick={() => void addForward()}>{t("启动转发")}</button>
            <span className="side-quiet" style={{ flex: 1 }}>
              {fwdKind === "Local" ? t("本地端口访问远端服务：本机监听，流量经 SSH 到远端目标。")
                : fwdKind === "Remote" ? t("远端端口访问本机服务：远端服务器监听，流量回程到本机目标。")
                : t("SOCKS5 代理：本机监听无认证代理，目标由每次连接决定。")}
            </span>
          </div>
          {forwards.length === 0 && <div className="side-quiet">{t("暂无转发。")}</div>}
          {forwards.map((f) => {
            const k = "Local" in f.spec ? "Local" : "Remote" in f.spec ? "Remote" : "Dynamic";
            const v = (f.spec as Record<string, { listen_addr?: string; listen_port: number; target_host?: string; target_port?: number }>)[k];
            const laddr = v.listen_addr || "127.0.0.1";
            // 只使用已监听的本机端口，远端目标和 SOCKS 代理不能作为浏览器 URL。
            const loopback = laddr === "::1" ? "[::1]" : laddr === "localhost" || laddr === "127.0.0.1" ? laddr : "";
            const url = k === "Local" && loopback && f.state === "Listening" &&
              Number.isInteger(v.listen_port) && v.listen_port > 0 && v.listen_port <= 65535
              ? (v.target_port === 443 ? "https://" : "http://") + loopback + ":" + v.listen_port + "/" : "";
            const fwdText = k === "Local" ? `${laddr}:${v.listen_port} → ${v.target_host}:${v.target_port}`
              : k === "Remote" ? `${t("远端")} ${laddr}:${v.listen_port} → ${t("本机")} ${v.target_host}:${v.target_port}`
              : `SOCKS5 ${laddr}:${v.listen_port}`;
            const listenText = f.state === "Failed" ? t("监听失败") : t("监听中");
            const healthText = f.state === "Listening" ? t("目标可达性未验证（首次连接时确认）")
              : f.state === "Degraded" ? t("目标不可达：{0}", f.error ?? t("隧道/目标暂不可用（恢复后自动重连）"))
              : `${f.error ?? t("未知错误")}`;
            const stopping = fwdStopping.has(f.id);
            const stopErr = fwdStopErr[f.id];
            return (
              <div className="card fwd-row" key={f.id} title={`${fwdText} · ${listenText} · ${healthText}`}>
                <div className="row" style={{ alignItems: "center" }}>
                  <span className={"fwd-kind " + k.toLowerCase()}>{k === "Local" ? "-L" : k === "Remote" ? "-R" : "-D"}</span>
                  <div style={{ flex: 1, minWidth: 0 }} className="mono">
                    <div className="xfer-name">{fwdText}</div>
                  </div>
                  <span className={"fwd-state " + (f.state === "Listening" ? "listen" : f.state === "Degraded" ? "warn" : "err")}>{listenText}</span>
                  <button className="ghost" disabled={stopping}
                    title={stopErr ? t("上次停止失败：{0}——点击重试", stopErr) : t("停止转发（等待核心确认）")}
                    onClick={() => void stopForward(f.id)}>{stopping ? t("停止中…") : stopErr ? t("重试停止") : t("停止")}</button>
                </div>
                {f.state==="Listening" && p.presets.canSave(f.spec) && <button className="ghost" data-testid="preset-save"
                  disabled={p.presets.busy} onClick={()=>p.presets.save(f.spec)}>{t("保存为主机预设")}</button>}
                {url && <button className="ghost" data-testid="forward-open" title={url} disabled={stopping}
                  onClick={() => p.openExternal(url)}>{t("在浏览器打开")}</button>}
                <div className={"mono xfer-sub" + (f.state === "Failed" ? " err" : f.state === "Degraded" ? " warn" : "")}>{healthText}</div>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}
