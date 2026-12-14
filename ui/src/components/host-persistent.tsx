import { useState } from "react";
import type { RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { t } from "../i18n";
import { IconChevronDown, IconChevronRight, IconPersistent, IconPlus, IconTerminal } from "../icons";
import { localForRemote, remoteKey } from "../workspace/persistent";

export function HostPersistent({ rows, sessions, current, names, pending, onOpen, onDirect, selected }: {
  rows: RemoteSessionRef[];
  sessions: SessionInfo[];
  current: string | null;
  names: Record<string, string>;
  pending: ReadonlySet<string>;
  onOpen: (row: RemoteSessionRef) => void;
  onDirect?: () => void;
  selected: boolean;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? selected;
  if (!rows.length && !onDirect) return null;
  return (
    <div className="host-persistent">
      {rows.length > 0 && <>
        <button type="button" className="ghost hp-group" data-testid="host-persistent-toggle"
          aria-expanded={open} onClick={() => setExpanded(!open)}>
          {open ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
          {t("持久会话")} <small>{rows.length}</small>
        </button>
        {open && rows.map(row => {
          const local = localForRemote(sessions, row);
          const active = local?.id === current;
          const name = local && names[local.id] || row.name;
          const busy = pending.has(remoteKey(row));
          const action = busy ? t("接回中…") : local ? t("切换到标签") : t("接回");
          return <button type="button" key={remoteKey(row)} className="ghost hp-session"
            aria-current={active || undefined} aria-label={action + " · " + name}
            title={[name, name !== row.name && row.name, row.session_id.slice(0, 8), action].filter(Boolean).join(" · ")}
            disabled={busy} data-testid="host-persistent-session" onClick={() => onOpen(row)}>
            {local ? <IconTerminal size={14} /> : <IconPersistent size={14} />}
            <bdi>{name}</bdi>
            {(!local || local.persistent_read_only) && <small>{local ? t("只读") : action}</small>}
          </button>;
        })}
      </>}
      {onDirect && <button type="button" className="ghost hp-direct" data-testid="host-direct" onClick={onDirect}>
        <IconPlus size={13} />{t("新建普通 SSH")}
      </button>}
    </div>
  );
}
