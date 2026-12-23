import { useLayoutEffect, useRef, useState } from "react";
import type { Host, RestoreEntry, SessionInfo } from "../adapter/wire";
import { t } from "../i18n";

// Consume matches one-for-one. A live SSH shell cannot stand in for a
// persistent task, or for a different view on the same machine.
export function pendingScenes(entries: RestoreEntry[], hosts: Host[], sessions: SessionInfo[]) {
  const known = new Set(hosts.map(h => h.id));
  const live = sessions.filter(s => s.state !== "Closed");
  return entries.filter(e => {
    if (!known.has(e.host_id)) return false;
    const index = live.findIndex(s => {
      if (s.host_id !== e.host_id) return false;
      if (e.persistent || s.persistent) return !!e.persistent &&
        e.persistent[0] === s.persistent?.[0] && e.persistent[1] === s.persistent?.[1];
      if (e.view_id) return s.view_id === e.view_id;
      return (e.local_shell || null) === (s.local_shell || null)
        && (e.tmux_session || null) === (s.tmux_attached || s.tmux_bound || null);
    });
    if (index < 0) return true;
    live.splice(index, 1);
    return false;
  });
}

export type RestoreChoice = "skip" | "once" | "always";

export function RestorePrompt({ entries, choose, allowAlways }: {
  entries: RestoreEntry[];
  choose: (choice: RestoreChoice) => void;
  allowAlways: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [remember, setRemember] = useState(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="clip-image restore-prompt" aria-labelledby="restore-title"
    data-testid="restore-prompt" onKeyDown={e => e.stopPropagation()}
    onCancel={e => { e.preventDefault(); choose("skip"); }}>
    <h3 id="restore-title">{t("继续上次工作？")}</h3>
    <p>{t("上次有 {0} 个终端，其中 {1} 个为持久会话。", entries.length, entries.filter(e => e.persistent).length)}</p>
    <p>{t("普通终端会重新连接，已结束的进程不会重启。")}</p>
    {allowAlways && <label><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} />
      {t("以后自动恢复工作区")}</label>}
    <footer>
      <button className="ghost" data-testid="restore-later" onClick={() => choose("skip")}>{t("暂不恢复")}</button>
      <button data-testid="restore-continue" onClick={() => choose(remember ? "always" : "once")}>{t("恢复工作区")}</button>
    </footer>
  </dialog>;
}
