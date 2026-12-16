import type { Host, ProjectAction, ProjectLaunch, SessionInfo } from "../adapter/wire";
import type { Endpoint } from "./identity";

export const projectTools = ["shell", "claude", "codex", "agy"] as const;
export type Tool = typeof projectTools[number];
type Route = ProjectLaunch["route"];
export type Project = { hostId: string; scope: string; name: string; path: string; tool: Tool };
export const projectKey = "ui.savedProjects.v1";

export function safeProjectName(name: string) {
  return !!name.trim() && name.length <= 72 && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name);
}

export function safeProjectPath(path: string) {
  return /^\/(?!\/)[\p{L}\p{N}._ +@,()/-]*$/u.test(path) && !path.split("/").includes("..") &&
    new TextEncoder().encode(path).length <= 2048;
}

export function projectCommand(action: ProjectAction) {
  return { shell: "", codex: "codex", claude: "claude", agy: "agy",
    codex_resume: "codex resume", claude_resume: "claude --resume" }[action];
}

function identity(h: Route[number]) {
  return { id: h.id, address: h.address, port: h.port, username: h.username,
    auth_type: h.auth_type, identity_id: h.identity_id ?? null,
    fingerprint: h.fingerprint ?? null, jump_host_id: h.jump_host_id ?? null };
}

// 只保留连接身份。既不保存密码或启动命令，也不从远端标题推断目录。
export function projectRoute(host: Host, hosts: Host[]): Route | undefined {
  if (host.id === "local") return [];
  const route: Route = [];
  let next: Host | undefined = host;
  while (next?.fingerprint && route.length < 4) {
    route.push(identity(next));
    if (!next.jump_host_id) return route;
    const id: string = next.jump_host_id;
    next = hosts.find(h => h.id === id);
  }
}

export function matchesRoute(s: SessionInfo, e: Endpoint | undefined, route: Route) {
  if (s.kind === "local") return s.host_id === "local" && !route.length;
  if (!e?.auth_type || !e.fingerprint) return false;
  const actual = identity({ ...e, id: s.host_id, auth_type: e.auth_type, fingerprint: e.fingerprint,
    identity_id: e.identity_id ?? null, jump_host_id: e.jump_host_id ?? null });
  return JSON.stringify([actual, ...(e.jump_chain ?? []).map(identity)]) === JSON.stringify(route);
}

export function readProjects(): Project[] {
  try {
    const data = JSON.parse(localStorage.getItem(projectKey) ?? "[]");
    if (!Array.isArray(data)) return [];
    return data.filter(p => p && typeof p.hostId === "string" && typeof p.scope === "string" &&
      typeof p.name === "string" && safeProjectName(p.name) &&
      typeof p.path === "string" && safeProjectPath(p.path) && projectTools.includes(p.tool)).slice(0, 100);
  } catch { return []; }
}

// 以同一连接身份下最深的收藏目录为基准。只处理已列出的路径，不解析链接或访问文件。
export function projectReference(projects: Project[], scope: string, path: string) {
  if (!path.startsWith("/") || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(path) ||
      path.split("/").some(part => part === "." || part === "..")) return;
  let match: { root: string; relative: string } | undefined;
  for (const project of projects) {
    if (project.scope !== scope) continue;
    const root = project.path.replace(/\/+$/, "") + "/";
    if (path.startsWith(root) && path.length > root.length && (!match || root.length > match.root.length)) {
      match = { root, relative: path.slice(root.length) };
    }
  }
  return match;
}
