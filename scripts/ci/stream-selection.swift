import Cocoa
import WebKit
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let frame = NSRect(x:50,y:100,width:960,height:600)
let win = NSWindow(contentRect:frame,styleMask:[.titled],backing:.buffered,defer:false)
let layout = CommandLine.arguments.dropFirst(2).first
let config = WKWebViewConfiguration()
if layout == "all-tabs" {
  config.userContentController.addUserScript(WKUserScript(
    source:"localStorage.setItem('ui.hostTabs','0')", injectionTime:.atDocumentStart, forMainFrameOnly:true))
}
config.websiteDataStore = .nonPersistent()
let web = WKWebView(frame:frame,configuration:config)
win.title = "TinySSH · WebKit visual test"
win.contentView = web
win.makeKeyAndOrderFront(nil)
web.load(URLRequest(url:URL(string:CommandLine.arguments[1])!))
func wait(_ secs: Double) async throws {try await Task.sleep(nanoseconds: UInt64(secs * 1e9))}
@MainActor func js(_ s:String) async throws -> String {
  return try await web.evaluateJavaScript("String("+s+")") as! String
}
@MainActor func ready(_ expression: String) async throws {
  for _ in 0..<60 {
    if try await js(expression) == "true" { return }
    try await wait(0.05)
  }
  print("Not ready", expression)
  exit(1)
}
@MainActor func mouse(_ t:NSEvent.EventType,_ x:Double,_ y:Double) {
  let evt = NSEvent.mouseEvent(with:t,location:NSPoint(x:x,y:frame.height-y),modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:win.windowNumber,context:nil,eventNumber:1,clickCount:1,pressure:1)!
  switch t {case .leftMouseDown: web.mouseDown(with:evt);case .leftMouseDragged: web.mouseDragged(with:evt);case .leftMouseUp:web.mouseUp(with:evt);default:web.mouseMoved(with:evt)}
}
@MainActor func run() async throws {
  try await ready("document.querySelector('.host-card-main') !== null")
  print(try await js("document.title"))
  if let layout { return try await tabs(layout) }
  _ = try await js(#"""
  (()=>{const ts=new Date().toISOString();
  const output="  0% /run/lock\n 71% /mnt/sfs\n 86% /mnt/sfs/terminal\n  0% /tmp/evalcache\nhttps://example.org/docs";
  localStorage.setItem("ui.v2.blocksExtra:s-demo-0001",JSON.stringify([{command:"df -h",start:ts,end:ts,source:"human",exit_code:0,output_truncated:false,output}]));
  document.documentElement.style.setProperty("--ui-font-scale","1.25");
  Array.from(document.querySelectorAll(".host-card-main")).find(el=>el.textContent.includes("prod-1")).click()})()
  """#)
  try await ready("!!document.querySelector('[data-testid=console-mode-toggle]')")
  _ = try await js("document.querySelector('[data-testid=console-mode-toggle]').click()")
  try await ready("!!document.querySelector('.sc-link')")
  _ = try await js(#"""
  (()=>{window.opened=[];window.open=url=>window.opened.push(url);window.events=[];for(const n of ["mousedown","mouseup","click","selectionchange"])document.addEventListener(n,e=>events.push([n,e.isTrusted,e.target.className,String(getSelection())]),true);
  Object.assign(document.documentElement.dataset,{theme:"quiet-forest",chrome:"dark"})})()
  """#)
  try await wait(0.4)
  for target in ["[data-path=\"/mnt/sfs/terminal\"]",".sc-link"] {
    let raw=try await js("(()=>{let r=document.querySelector('\(target)').getBoundingClientRect();return [r.left,r.width,r.top+r.height/2].join(',')})()")
    let b=raw.split(separator:",").map{Double($0)!}
    guard b.count == 3 && b[1]>10 else { exit(1) }
    let x=b[0]+2,y=b[2],w=b[1]-4
    mouse(.mouseMoved,x,y)
    mouse(.leftMouseDown,x,y)
    for i in 1...12 {try await wait(0.02);mouse(.leftMouseDragged,x+w*Double(i)/12,y)}
    mouse(.leftMouseUp,x+w,y)
    try await wait(0.3)
    let expected = target == ".sc-link" ? "https://example.org/docs" : "/mnt/sfs/terminal"
    let text = try await js("getSelection()")
    let safe = try await js("events.some(e=>e[0]==='mouseup' && e[1]) && opened.length===0 && !document.querySelector('[data-testid=sftp-crumbs]')")
    print("selection", text, "no navigation", safe)
    guard text == expected && safe == "true" else { exit(1) }
    _ = try await js("(getSelection().removeAllRanges(),events=[])")
    if target == ".sc-link" {
      mouse(.leftMouseDown,x,y)
      mouse(.leftMouseUp,x,y)
      try await wait(0.25)
      let opened = try await js("window.opened.join()")
      print("single click",opened)
      guard opened == expected else { exit(1) }
    }
  }
}
Task { @MainActor in
 do {try await run(); exit(0)} catch {print(error); exit(1)}
}
DispatchQueue.main.asyncAfter(deadline:.now()+(layout == nil ? 14 : 60)){exit(2)}
app.run()
// G03: real WebKit hit testing and mouse events. Measure from the trusted click
// to the first animation frame with matching tab, visible pane and text focus.
@MainActor func tabs(_ layout:String) async throws {
  let byHost = layout == "by-host"
  let tabs = "document.querySelectorAll('.tabbar .tab')"
  if byHost {
    _ = try await js("Array.from(document.querySelectorAll('.host-card-main')).find(el=>el.textContent.includes('prod-1')).click()")
  }
  let count = byHost ? 1 : 2
  try await ready("\(tabs).length===\(count)")
  let add = byHost ? "document.querySelector('[data-testid=host-new-session]')" :
    "Array.from(document.querySelectorAll('.host-card')).find(el=>el.textContent.includes('本机')).querySelector('.host-connect-btn')"
  for i in (count+1)...30 {
    _ = try await js("\(add).click()")
    try await ready("\(tabs).length===\(i)")
  }
  try await wait(0.3)
  _ = try await js(#"""
    (() => {
      window.tabIds=()=>Array.from(document.querySelectorAll('.tabbar .tab'),el=>el.dataset.sid)
      window.initial=tabIds().sort().join()
      window.samples=[]
      window.timeline=[]
      // Test page only. Measure synchronous layout reads, focus and context
      // creation within each click, without scheduling extra animation frames.
      let trace
      for(const key of ["clientWidth","clientHeight","getBoundingClientRect"]) {
        const d=Object.getOwnPropertyDescriptor(Element.prototype,key)
        const prop=d.get?"get":"value", read=d[prop]
        d[prop]=function(...args){
          if(!trace) return read.apply(this,args)
          const start=performance.now()
          const result=read.apply(this,args)
          const elapsed=performance.now()-start
          trace.layout+=elapsed
          if(this.classList.contains("term-session")) trace.paneLayout+=elapsed
          if(elapsed>(trace.peak??0)){
            trace.peak=elapsed
            trace.read=key+"."+this.className+"#"+this.id
          }
          return result
        }
        Object.defineProperty(Element.prototype,key,d)
      }
      const get=HTMLCanvasElement.prototype.getContext
      HTMLCanvasElement.prototype.getContext=function(type,...args) {
        if(!trace || !type.includes("webgl")) return get.call(this,type,...args)
        const start=performance.now()
        const result=get.call(this,type,...args)
        trace.gl+=performance.now()-start
        trace.contexts++
        return result
      }
      document.addEventListener("focusin",e=>{
        if(trace && e.target.matches(".xterm-helper-textarea"))
          trace.focus=performance.now()-trace.start
      },true)
      window.addEventListener("click",()=>{if(trace) trace.dispatch=performance.now()-trace.start})
      document.addEventListener("click",event=>{
        if (!event.isTrusted || event.target.closest('.tab')?.dataset.sid !== window.targetSid) return
        const start=performance.now()
        trace={start,layout:0,paneLayout:0,gl:0,contexts:0}
        const target=document.querySelector('.term-session[data-sid="'+targetSid+'"]')
        trace.nodes=target?.getElementsByTagName("*").length
        trace.canvases=target?.getElementsByTagName("canvas").length
        function check() {
          trace.firstFrame??=performance.now()-start
          const pane=document.querySelector('.term-session.active')
          if (document.querySelector('.tab-active')?.dataset.sid===window.targetSid &&
              pane?.dataset.sid===window.targetSid && pane.getBoundingClientRect().width>0 &&
              document.activeElement===pane.querySelector('.xterm-helper-textarea')) {
            samples.push(performance.now()-start)
            timeline.push({...trace,total:samples.at(-1)})
            trace=null
          } else requestAnimationFrame(check)
        }
        requestAnimationFrame(check)
      },true)
    })()
  """#)
  for i in 0..<60 {
    _ = try await js("(()=>{const el=\(tabs)[\(i*7%30)];window.targetSid=el.dataset.sid;el.scrollIntoView({block:'nearest',inline:'center',behavior:'instant'})})()")
    try await wait(0.04)
    let raw = try await js("(()=>{let r=\(tabs)[\(i*7%30)].getBoundingClientRect();return [r.left+r.width*0.42,r.top+r.height/2].join(',')})()")
    let coords=raw.split(separator:",").compactMap{Double($0)}
    guard coords.count==2 else {exit(1)}
    mouse(.leftMouseDown,coords[0],coords[1])
    mouse(.leftMouseUp,coords[0],coords[1])
    try await ready("samples.length===\(i+1)")
  }
  try await ready("new Set(tabIds()).size===30 && initial===tabIds().sort().join()")
  try await wait(0.5)
  try await ready("document.activeElement===document.querySelector('.term-session.active .xterm-helper-textarea') && document.querySelector('.term-session.active')?.dataset.sid===targetSid")
  let metrics = try await js("JSON.stringify({samples,timeline,coldP95:samples.slice(0,30).sort((a,b)=>a-b)[28],p95:samples.slice(30).sort((a,b)=>a-b)[28],max:Math.max(...samples.slice(30)),canvases:document.querySelectorAll('.term-session.active canvas').length})")
  print(layout, metrics)
  if try await js("samples.slice(30).sort((a,b)=>a-b)[28]<=50") != "true" {exit(1)}
}
