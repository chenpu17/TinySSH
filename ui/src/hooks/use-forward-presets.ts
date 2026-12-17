import { useEffect, useRef, useState } from "react";
import type { ForwardSpec, SessionInfo, Host } from "../adapter/wire";
import { invoke } from "../adapter/bridge";
import { t } from "../i18n";
import { friendlyError } from "../app-data";
import type { PushToast } from "./use-forwards";
import type { Endpoint } from "../workspace/identity";
import { isLoopbackAddr } from "./use-forwards";

type Preset = { host:string; spec:ForwardSpec; auto:boolean };
const key = "ui.forwardPresets.v1";
const values = (s:ForwardSpec): {listen_addr:string; listen_port:number; target_host?:string; target_port?:number} => "Local" in s ? s.Local : "Dynamic" in s ? s.Dynamic : s.Remote;
const port = (p:number) => Number.isInteger(p) && p>0 && p<=65535;
function valid(s:ForwardSpec){
  if (!s || typeof s!=="object" || Object.keys(s).length!==1 ||
      !("Local" in s || "Remote" in s || "Dynamic" in s)) return false;
  const v=values(s);
  return !!v && typeof v.listen_addr==="string" && isLoopbackAddr(v.listen_addr)
    && v.listen_addr.split(".").every(octet => !/^\d+$/.test(octet) || +octet<=255 && String(+octet)===octet) && port(v.listen_port)
    && ("Dynamic" in s || ("target_host" in v && typeof v.target_host==="string" && v.target_host.trim() && port(v.target_port ?? 0)));
}
export function describe(s:ForwardSpec){
  const v=values(s);
  return ("Local" in s?"-L ":"Remote" in s?"-R ":"-D ")+v.listen_addr+":"+v.listen_port+
    ("target_host" in v?" → "+v.target_host+":"+v.target_port:"");
}
const signature=(p:Preset)=>JSON.stringify([p.host,describe(p.spec)]);
type Hop = NonNullable<Endpoint["jump_chain"]>[number];
const legacyFields = (h:Hop) => [h.id,h.username,h.address,h.port,h.fingerprint,h.identity_id,h.jump_host_id];
const identity = (h:Hop) => [...legacyFields(h),h.auth_type];

// 首连尚无可信指纹或任一跳的建连快照与主机库不符，都不沿用授权。
export function forwardScope(h:Host,e:Endpoint,hosts:Host[]) {
  if (!h.fingerprint || e.fingerprint!==h.fingerprint || h.auth_type!==e.auth_type ||
      h.identity_id!==e.identity_id || h.jump_host_id!==e.jump_host_id ||
      h.username!==e.username || h.address!==e.address || h.port!==e.port) return;
  let next=h.jump_host_id;
  const chain=e.jump_chain??[];
  if(chain.length>3)return;
  for(const hop of chain){
    const saved=hosts.find(row=>row.id===next);
    if(!next || !saved || !hop.fingerprint ||
       JSON.stringify(identity(hop))!==JSON.stringify(identity(saved))) return;
    next=hop.jump_host_id;
  }
  if(next)return;
  return JSON.stringify([...identity(h),...chain.map(identity)]);
}

export function useForwardPresets(sid:string|null, sessions:SessionInfo[],hosts:Host[], endpoints:Map<string,Endpoint>,
  toast:PushToast, refresh:()=>Promise<unknown>){
  const [list,setList]=useState<Preset[]>();
  const [busy,setBusy]=useState(false);
  // 同一标签重连会沿用 sid。区分连接，防止旧的异步检查替新连接启动监听。
  const seen=useRef(new Map<string,symbol>());
  const active=useRef(new Map<string,Promise<void>>());
  const saved=useRef(list);saved.current=list;
  const scope=(s:SessionInfo)=>{
    const h=hosts.find(h=>h.id===s.host_id), e=endpoints.get(s.id);
    if(!h || !e || s.state!=="Connected" || s.kind!=="ssh" || s.persistent_read_only)return;
    return forwardScope(h,e,hosts);
  };
  const current=sessions.find(s=>s.id===sid);
  const host=current && scope(current);
  const currentSessions=useRef(sessions);currentSessions.current=sessions;
  const scopeRef=useRef(scope);scopeRef.current=scope;
  useEffect(()=>{
    let done=false;
    void invoke("get_setting",{key}).then(raw=>{
      const data:Preset[]=JSON.parse(raw||"[]");
      if(!Array.isArray(data)||!data.every(p=>typeof p.host==="string" && typeof p.auto==="boolean" && valid(p.spec)))
        throw Error(t("转发预设格式错误"));
      if(!done)setList(data);
    }).catch(e=>{if(!done)toast("err",friendlyError(e));});
    return ()=>{done=true;};
  },[toast]);
  const write=async(next:Preset[])=>{
    if(busy || !list)return;
    setBusy(true);
    try {await invoke("set_setting",{key,value:JSON.stringify(next)});setList(next);}
    catch(e){toast("err",friendlyError(e));}
    finally{setBusy(false);}
  };
  const start=async(s:SessionInfo,p:Preset,auto=false)=>{
    const id=signature(p);
    const connection=seen.current.get(s.id);
    if(!connection)return;
    const stillCurrent=()=>seen.current.get(s.id)===connection;
    // 同一预设串行检查，前一个请求可能已经在后端创建了监听。
    while(active.current.has(id)){
      if(!auto)return;
      await active.current.get(id);
      if(!stillCurrent())return;
    }
    let finish!:()=>void;
    active.current.set(id,new Promise<void>(resolve=>{finish=resolve;}));
    try {
      const same=currentSessions.current.filter(other=>scopeRef.current(other)===p.host);
      for(const other of same){
        const rows=await invoke("list_forwards",{sid:other.id});
        if(!stillCurrent())return;
        if(rows.some(r=>r.state!=="Failed"&&describe(r.spec)===describe(p.spec))){
          if(!auto)toast("info",t("此预设已在同一主机运行"));return;
        }
      }
      const owner=currentSessions.current.find(x=>x.id===s.id);
      if(!owner||scopeRef.current(owner)!==p.host||!saved.current?.some(x=>signature(x)===id&&(!auto||x.auto)))return;
      const fid=await invoke("start_forward",{sid:s.id,spec:p.spec});
      const started=(await invoke("list_forwards",{sid:s.id})).find(r=>r.id===fid);
      if(!started||started.state==="Failed")throw Error(started?.error||t("监听失败"));
      if(stillCurrent())toast("ok",s.host_name+" · "+describe(p.spec));
    }catch(e){if(stillCurrent())toast("err",s.host_name+" · "+describe(p.spec)+" · "+friendlyError(e)+" · "+t("请检查端口占用或更换监听端口"));}
    finally{active.current.delete(id);finish();void refresh();}
  };
  useEffect(()=>{
    if(!list)return;
    // Degraded 可能只是链路抖动，不能借此重新打开用户手动停止的转发。
    const live=new Set(sessions.filter(s=>s.state==="Connected" || s.state==="Degraded").map(s=>s.id));
    for(const id of seen.current.keys())if(!live.has(id))seen.current.delete(id);
    for(const s of sessions){
      const k=scope(s);
      if(!k || seen.current.has(s.id))continue;
      seen.current.set(s.id,Symbol());
      for(const p of list)if(p.auto && p.host===k)void start(s,p,true);
    }
  },[sessions,hosts,endpoints,list]);
  const items=list?.filter(p=>p.host===host)??[];
  const connected=host && hosts.find(h=>h.id===current?.host_id);
  const legacyKey=connected && JSON.stringify(legacyFields(connected));
  const legacy=list?.filter(p=>p.host===legacyKey)??[];
  return {items,legacy,busy,
    confirmLegacy:(p:Preset)=>{
      if(!host || !list || !legacy.includes(p))return;
      const next=list.filter(x=>x!==p);
      if(!items.some(x=>describe(x.spec)===describe(p.spec)))next.push({...p,host,auto:false});
      void write(next);
    },
    canSave:(spec:ForwardSpec)=>!!host && !!list && !!valid(spec) && !items.some(p=>describe(p.spec)===describe(spec)),
    save:(spec:ForwardSpec)=>host&&list&&valid(spec)&&void write([...list,{spec,auto:false,host}]),
    remove:(p:Preset)=>list&&void write(list.filter(x=>x!==p)),
    toggle:(p:Preset)=>list&&void write(list.map(x=>x===p?{...x,auto:!x.auto}:x)),
    start:(p:Preset)=>current&&void start(current,p),
  };
}
