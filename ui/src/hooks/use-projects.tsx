import { useEffect, useRef, useState } from "react";
import type { Host, ProjectAction, RemoteSessionRef, SessionInfo } from "../adapter/wire";
import { invoke } from "../adapter/bridge";
import { friendlyError } from "../app-data";
import { ProjectPanel } from "../components/project-panel";
import { t } from "../i18n";
import type { Endpoint } from "../workspace/identity";
import { matchesRoute, projectKey, projectReference, projectRoute, readProjects, type Project } from "../workspace/projects";
import { localForRemote, remoteKey } from "../workspace/persistent";
import { sessionSummary, type HistoryMap } from "../workspace/session-history";
import { sameLink, type ProjectLink } from "../workspace/projects";
import type { PushToast } from "./use-forwards";

interface Options {
  armProjectHooks: (sid: string, path: string, tool: "claude" | "codex") => () => void;
  host?: Host;
  refs: RemoteSessionRef[];
  resume: (ref: RemoteSessionRef) => void;
  attaching: ReadonlySet<string>;
  history: HistoryMap;
  hosts: Host[];
  sessions: SessionInfo[];
  current?: SessionInfo;
  endpoints: Map<string, Endpoint>;
  cwd: string | null;
  connect: (h: Host, done: (target: string | null) => void) => Promise<boolean | undefined>;
  pick: (sid: string) => void;
  active: () => string | null;
  blocked: () => boolean;
  navigation: () => number;
  toast: PushToast;
}

export function useProjects(props: Options) {
  const [projects, setProjects] = useState(readProjects);
  const [panel, setPanel] = useState<{ hostId: string; selected?: Project; folder?: string }>();
  const observed = useRef(new Map<string, string>());
  const { current, host, hosts, sessions, endpoints, cwd, toast } = props;
  const here = useRef(props);
  here.current = props;
  const inFlight = useRef(false);
  const close = () => setPanel(undefined);
  const show = (selected?: Project) => {
    if (host) setPanel({ hostId: host.id, selected });
  };
  const id = current?.id;
  useEffect(() => {
    if (panel && panel.hostId !== host?.id) close();
  }, [host?.id, panel]);
  // 只利用当前窗口已收到的目录提示；浏览收藏时不请求远端状态。
  useEffect(() => {
    if (!id) return;
    if (cwd) observed.current.set(id, cwd);
    else observed.current.delete(id);
  }, [id, cwd]);
  useEffect(() => {
    const connected = new Set(sessions.filter(s => s.state === "Connected").map(s => s.id));
    for (const key of observed.current.keys()) if (!connected.has(key)) observed.current.delete(key);
  }, [sessions]);
  const list = projects.filter(p => p.hostId === host?.id);
  const write = (next: Project[]) => {
    if (next.length > 100) { toast("info",t("最多收藏 100 个项目")); return false; }
    try {
      localStorage.setItem(projectKey, JSON.stringify(next));
      setProjects(next);
      return true;
    } catch {
      toast("err", t("无法保存项目，请检查本机存储权限"));
      return false;
    }
  };
  const open = !!host && panel?.hostId === host.id;
  const removeHost = (hostId: string) => {
    if (projects.some(p => p.hostId === hostId)) write(projects.filter(p => p.hostId !== hostId));
  };
  const currentScope = () => {
    const route = host && projectRoute(host, hosts);
    return route && current && matchesRoute(current, endpoints.get(current.id), route) ? JSON.stringify(route) : undefined;
  };
  const files = {
    reference(path: string) {
      const scope = currentScope();
      return scope ? projectReference(list, scope, path) : undefined;
    },
    fromFolder(folder: string) {
      const scope = currentScope();
      if (!scope || !host) { toast("info", t("请先连接并核对主机指纹，再收藏项目。")); return; }
      const selected = list.find(p => p.scope === scope && p.path === folder);
      setPanel({ hostId: host.id, selected, folder });
    },
  };
  const route = host && projectRoute(host, hosts);
  const matched = route && (!current || matchesRoute(current, endpoints.get(current.id), route));
  if (!open || !host) return { open:false, show, close, list, files, removeHost, gitRoute:matched ? route : undefined, view:null };
  const scope = matched ? JSON.stringify(route) : undefined;
  const openTabs = sessions.filter(s => s.host_id === host.id && s.state === "Connected" &&
    route && matchesRoute(s, endpoints.get(s.id), route))
    .map(s => ({ session: s, name: s.tab_name || s.host_name, path: s.id === id ? cwd ?? undefined : observed.current.get(s.id) }));

  // 只从本地会话索引还原关联。未找到时保留可解除的占位，不能按名称猜测。
  const linked = (link: ProjectLink) => {
    const ref = props.refs.find(r => r.host_id === host.id && sameLink(link, r));
    if (!ref) return;
    const local = localForRemote(sessions, ref);
    const summary = sessionSummary(ref, host.name, props.history, local?.tab_name ?? undefined);
    const available = !local || openTabs.some(x => x.session.id === local.id);
    return { ref, ...summary, local: local?.id, available, busy: props.attaching.has(remoteKey(ref)) };
  };
  const currentRef = current?.persistent && scope && current.state === "Connected" ?
    props.refs.find(r => localForRemote([current], r)) : undefined;
  const resume = async (project: Project, ref: RemoteSessionRef, visible: () => boolean) => {
    if (inFlight.current || !scope || scope !== project.scope ||
        !project.links?.some(x => sameLink(x, ref))) return;
    inFlight.current = true;
    const nav = props.navigation();
    try {
      const [saved, refs] = await Promise.all([invoke("list_hosts"), invoke("list_persistent_refs")]);
      const h = saved.find(row => row.id === host.id);
      const target = refs.find(r => r.host_id === host.id && sameLink(r, ref));
      if (!visible()) return;
      if (!h || !target || JSON.stringify(projectRoute(h, saved)) !== scope ||
          here.current.active() !== (id ?? null) || here.current.navigation() !== nav ||
          !document.hasFocus() || document.hidden) {
        toast("info", t("主机或会话已变更，请重新选择"));
        return;
      }
      close();
      here.current.resume(target);
    } catch (e) { toast("err", friendlyError(e)); }
    finally { inFlight.current = false; }
  };
  const launch = async (project: Project, action: ProjectAction) => {
    if (inFlight.current) { toast("info", t("正在启动项目，请稍候")); return; }
    if (!route || project.scope !== scope) return;
    inFlight.current = true;
    close();
    const nav = props.navigation();
    const before = new Set(sessions.map(s => s.id));
    try {
      const saved = await invoke("list_hosts");
      const h = saved.find(row => row.id === host.id);
      if (here.current.active() !== (id ?? null) || here.current.navigation() !== nav ||
          !h || h.startup_command?.trim() || (h.id !== "local" && h.shell_integration !== true) ||
          project.scope !== JSON.stringify(projectRoute(h, saved)) || !document.hasFocus() || document.hidden) {
        toast("info", t("主机或会话已变更，请重新选择"));
        return;
      }
      const ready = async (target: string | null) => {
        if (!target) return;
        const stopped = () => toast("info", t("当前终端已变化，项目未启动"));
        if (before.has(target) || here.current.active() !== target) return stopped();
        const epoch = here.current.navigation();
        const foreground = () => here.current.active() === target &&
          epoch === here.current.navigation() && !here.current.blocked() && document.hasFocus() && !document.hidden;
        // 只等本次连接已启用的集成，不向交互 Shell 写探针，不重复发启动命令。
        for (let attempt = 0; attempt < 20; ++attempt) {
          if (!foreground()) return stopped();
          const cap = await invoke("shell_capability", { sid: target }).catch(() => null);
          if (!foreground()) return stopped();
          if (cap?.integration_present && cap.prompt_ready) {
            const cancel = typeof action === "string" && action.endsWith("_status") && (project.tool === "claude" || project.tool === "codex")
              ? props.armProjectHooks(target, project.path, project.tool) : undefined;
            try {
              await invoke("launch_workspace_project", { sid: target, project: { path: project.path, action, route } });
            } catch (e) { cancel?.(); toast("err", friendlyError(e)); }
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        toast("info", t("新终端未就绪，请手动进入项目目录"));
      };
      // 连接成功后仍有等待 Shell 的阶段。防重入一直保留到本次启动完成。
      let starting: Promise<void> | undefined;
      await props.connect(h, target => {
        if (target && !starting) starting = ready(target);
      });
      await starting;
    } catch (e) { toast("err", friendlyError(e)); }
    finally { inFlight.current = false; }
  };
  return { open, show, close, list, files, removeHost, gitRoute: matched ? route : undefined, view: <ProjectPanel host={host} projects={list} scope={scope}
    git={current?.state === "Connected" && matched && route ?
      {sid:current.id, canCreate:!current.persistent_read_only, route} : undefined}
    currentRef={currentRef} linked={linked} resumeTask={resume}
    folder={panel?.folder} cwd={matched ? cwd : null} openTabs={openTabs} selected={panel?.selected}
    save={(next, previous) => write([next, ...projects.filter(p => p !== previous)])}
    remove={item => write(projects.filter(p => p !== item))}
    close={close} pick={sid => {
      close();
      if (here.current.sessions.some(s => s.id === sid && s.state === "Connected")) props.pick(sid);
    }} launch={(p, action) => void launch(p, action)} /> };
}
