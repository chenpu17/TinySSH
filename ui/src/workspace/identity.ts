import type { Host, SessionInfo, SessionDetail } from "../adapter/wire";

export type Endpoint = Pick<Host, "address" | "port" | "username"> & Partial<Pick<Host, "fingerprint" | "auth_type" | "identity_id" | "jump_host_id">> & Pick<SessionDetail, "jump_chain">;

export function endpointText({ address, username, port }: Endpoint) {
  const addr = address.includes(":") && !address.startsWith("[") ? "[" + address + "]" : address;
  return username + "@" + addr + ":" + port;
}

// 按完整主机库判断，搜索、标签筛选和收起侧栏不应改变身份提示。
export function hostHints(hosts: Host[]) {
  const names = new Map<string, Host[]>();
  const addresses = new Map<string, Set<string>>();
  const hints = new Map<string, string>();
  for (const h of hosts) {
    if (h.id === "local") continue;
    const name = h.name.trim().toLowerCase();
    if (!names.has(name)) names.set(name, []);
    names.get(name)!.push(h);
    const addr = h.address.toLowerCase();
    if (!addresses.has(addr)) addresses.set(addr, new Set());
    addresses.get(addr)!.add(h.username);
  }
  for (const group of names.values()) {
    const uniqueUsers = new Set(group.map(h => h.username)).size === group.length;
    const uniquePorts = new Set(group.map(h => h.port)).size === group.length;
    const uniqueAddresses = new Set(group.map(h => h.address)).size === group.length;
    for (const h of group) {
      if (group.length === 1 && addresses.get(h.address.toLowerCase())!.size === 1) continue;
      hints.set(h.id, uniqueUsers ? h.username : uniquePorts ? ":" + h.port :
        uniqueAddresses ? h.address : endpointText(h));
    }
  }
  return hints;
}

// 仅显示时区分重名，不修改用户命名、远端任务名或工作区存档。
export function distinctLabels(sessions: SessionInfo[], labels: Map<string, string>, numbers: Map<string, number>) {
  const groups = new Map<string, string[]>();
  for (const s of sessions) {
    const key = JSON.stringify([s.host_id, labels.get(s.id)]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s.id);
  }
  const result = new Map(labels);
  for (const ids of groups.values()) {
    if (ids.length > 1) for (const id of ids) result.set(id, labels.get(id) + " · " + numbers.get(id));
  }
  return result;
}
