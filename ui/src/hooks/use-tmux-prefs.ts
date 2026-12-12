// tmux 联动偏好持久化（恢复现场轮，从 App.tsx 拆出，零语义变更）

import { useCallback, useEffect, useState, type MutableRefObject } from "react";
import { invoke, inTauri } from "../adapter/bridge";
import { SETTING_TMUX_PREFS, type TmuxPrefs } from "../terminal/pane-helpers";

export function useTmuxPrefs(tmuxPrefsRef: MutableRefObject<TmuxPrefs>) {
  const [tmuxPrefs, setTmuxPrefs] = useState<TmuxPrefs>({ auto: new Set(), declined: {} });

  useEffect(() => {
    tmuxPrefsRef.current = tmuxPrefs;
  }, [tmuxPrefs, tmuxPrefsRef]);

  useEffect(() => {
    const load = inTauri
      ? invoke("get_setting", { key: SETTING_TMUX_PREFS })
      : Promise.resolve((() => { try { return localStorage.getItem(SETTING_TMUX_PREFS); } catch { return null; } })());
    load.then((v) => {
      if (!v) return;
      try {
        const j = JSON.parse(v) as { auto?: string[]; declined?: Record<string, number> };
        setTmuxPrefs({ auto: new Set(j.auto ?? []), declined: j.declined ?? {} });
      } catch { /* 坏值按空偏好 */ }
    }).catch(() => {});
  }, []);

  const updateTmuxPrefs = useCallback((fn: (p: TmuxPrefs) => TmuxPrefs) => {
    setTmuxPrefs((cur) => {
      const next = fn(cur);
      tmuxPrefsRef.current = next;
      const blob = JSON.stringify({ auto: [...next.auto], declined: next.declined });
      if (inTauri) void invoke("set_setting", { key: SETTING_TMUX_PREFS, value: blob }).catch(() => {});
      else try { localStorage.setItem(SETTING_TMUX_PREFS, blob); } catch { /* demo 尽力而为 */ }
      return next;
    });
  }, [tmuxPrefsRef]);

  return { tmuxPrefs, updateTmuxPrefs };
}
