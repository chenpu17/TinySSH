import type { GitRequest, GitResponse, GitTree } from "../adapter/wire";
import { safeProjectPath } from "./projects";

const trees = new Map<string, GitTree[]>();
const base = "4db22b3fc000f83614ccfa89a3b35804bb46a2cf";

export function demoGit({path,action}: GitRequest, host:string): GitResponse {
  const key = JSON.stringify([host,path]);
  const rows = trees.get(key) ?? [{path,head:base,branch:"main",locked:false,prunable:false}];
  switch (action.kind) {
    case "status": return {kind:"status", limited:false, skipped:0, files:[
      {path:"src/main.ts",index:"M",working:"M",preview:true},
      {path:"README.md",index:" ",working:"M",preview:true},
      {path:"assets/cover.png",index:" ",working:"M",preview:true},
      {path:"notes.txt",index:"?",working:"?",preview:false},
    ]};
    case "diff": return action.file.endsWith(".png") ? {kind:"diff",summary:"binary",text:""} :
      {kind:"diff",summary:null,text:"diff --git a/"+action.file+" b/"+action.file+
        "\n--- a/"+action.file+"\n+++ b/"+action.file+"\n@@ -1,2 +1,2 @@\n"+
        (action.staged ? "-const timeout = 1000;\n+const timeout = 2000;\n" : "-const timeout = 2000;\n+const timeout = 3000;\n")+
        " export { timeout };\n"};
    case "trees": return {kind:"trees",head:base,trees:rows};
    case "create":
      if (base!==action.base || !safeProjectPath(action.target) ||
          action.target.split("/").slice(0,-1).join("/")!==path.split("/").slice(0,-1).join("/") ||
          rows.some(r=>r.path===action.target || r.branch===action.branch)) throw new Error("目标目录或分支不可用");
      trees.set(key,[...rows,{path:action.target,head:base,branch:action.branch,locked:false,prunable:false}]);
      return {kind:"created"};
  }
}
