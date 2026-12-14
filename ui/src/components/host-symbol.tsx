import { IconServer, IconTerminal } from "../icons";

// 仅给图标配色，不参与连接状态或主机身份校验。按 ID 取色，重命名和排序不改变颜色。
function hostTone(id: string) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (Math.imul(hash, 31) + id.charCodeAt(i)) >>> 0;
  return ["mint", "blue", "iris", "sand", "rose"][hash % 5];
}

export function HostSymbol({ id, local }: { id: string; local: boolean }) {
  return (
    <span className="host-symbol" data-tone={local ? "local" : hostTone(id)} aria-hidden="true">
      {local ? <IconTerminal size={15} /> : <IconServer size={15} />}
    </span>
  );
}
