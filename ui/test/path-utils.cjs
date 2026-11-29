// 路径拼接是 Windows 本机文件面板的关键边界：verbatim `\\?\` 路径混入 `/` 会
// 触发 os error 123。直接转译纯 TS 工具运行，不依赖开发服务器或平台字体。
const fs = require("fs");
const path = require("path");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "path-utils.ts"), "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
new Function("module", "exports", "require", js)(mod, mod.exports, require);
const { joinPath, parentPath, pathBreadcrumbs, pathIsRoot, pathSeparator } = mod.exports;

let failed = 0;
const eq = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`}`);
  if (!ok) failed++;
};

eq("远端路径使用 POSIX 分隔符", pathSeparator("/home/user"), "/");
eq("Windows 盘符使用反斜杠", pathSeparator("C:\\Users\\demo"), "\\");
eq("verbatim 路径拼接不混入正斜杠", joinPath("\\\\?\\C:\\Users\\demo", "results"), "\\\\?\\C:\\Users\\demo\\results");
eq("verbatim 根目录仍可定位", pathIsRoot("\\\\?\\C:\\"), true);
eq("verbatim 上一级", parentPath("\\\\?\\C:\\Users\\demo\\results"), "\\\\?\\C:\\Users\\demo");
eq("verbatim 盘符根上一级为空", parentPath("\\\\?\\C:\\"), null);
eq("普通盘符拼接与上一级", [
  joinPath("C:\\Users\\demo", "file.txt"),
  parentPath("C:\\Users\\demo"),
], ["C:\\Users\\demo\\file.txt", "C:\\Users"]);
eq("UNC 拼接与上一级", [
  joinPath("\\\\server\\share\\folder", "file.txt"),
  parentPath("\\\\server\\share\\folder"),
], ["\\\\server\\share\\folder\\file.txt", "\\\\server\\share\\"]);
eq("verbatim UNC 面包屑", pathBreadcrumbs("\\\\?\\UNC\\server\\share\\folder"), [
  { label: "\\\\server\\share", path: "\\\\?\\UNC\\server\\share\\" },
  { label: "folder", path: "\\\\?\\UNC\\server\\share\\folder" },
]);
eq("Windows 混合尾分隔符归一到反斜杠", joinPath("\\\\?\\C:\\Users\\demo/", "file.txt"), "\\\\?\\C:\\Users\\demo\\file.txt");
eq("POSIX 拼接保持不变", joinPath("/var/log/nginx", "access.log"), "/var/log/nginx/access.log");
eq("POSIX 上一级保持不变", parentPath("/var/log/nginx"), "/var/log");
eq("POSIX 首个子项上一级是根", parentPath("/var"), "/");
eq("Windows 面包屑保留盘符根", pathBreadcrumbs("\\\\?\\C:\\Users\\demo"), [
  { label: "C:", path: "\\\\?\\C:\\" },
  { label: "Users", path: "\\\\?\\C:\\Users" },
  { label: "demo", path: "\\\\?\\C:\\Users\\demo" },
]);
eq("POSIX 面包屑保持原结构", pathBreadcrumbs("/var/log"), [
  { label: "/", path: "/" },
  { label: "var", path: "/var" },
  { label: "log", path: "/var/log" },
]);

if (failed) process.exit(1);
