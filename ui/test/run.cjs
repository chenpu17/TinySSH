// R45：可重复运行的前端回归入口。
//
//   npm test --prefix ui                 # 跑全部 spec
//   npm test --prefix ui -- 03 05        # 只跑编号/名字里含 "03" 或 "05" 的 spec
//   TINYSSH_UI_BASE=http://localhost:5184 npm test --prefix ui   # 打别的基址（如旧 UI）
//   TINYSSH_UI_CHROME=/path/to/chrome npm test --prefix ui      # 指定浏览器
//
// 退出码：全部通过 0；有失败 1；环境问题（dev server 未起 / 找不到浏览器）2。
// 结果同时写到 test/result.json，便于归档进验收证据包。

const fs = require("fs");
const path = require("path");
const { preflight, BASE, runSpec } = require("./harness.cjs");
const { resolveBrowser } = require("./browser.cjs");
const { selectShard } = require("./shard.cjs");

const SPEC_DIR = path.join(__dirname, "specs");
const RESULT_PATH = process.env.TINYSSH_UI_RESULT || path.join(__dirname, "result.json");

// 本地可选并行模式，复用 CI 的分组规则。各进程独立写报告，父进程检查覆盖后再汇总。
async function parallel(files, count) {
  const { fork } = require("node:child_process");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "tinyssh-ui-"));
  const workers = Array.from({length: count}, (_, i) => {
    const out = path.join(dir, i + ".json");
    return new Promise(resolve => {
      const child = fork(__filename, process.argv.slice(2), {env:{
        ...process.env, TINYSSH_UI_SHARD: (i+1) + "/" + count, TINYSSH_UI_RESULT: out,
      }});
      child.on("error", e => { console.error(e); resolve({out, code:2}); });
      child.on("exit", code => resolve({out, code}));
    });
  });
  try {
    const results = await Promise.all(workers);
    const reports = results.map(({out}) => JSON.parse(fs.readFileSync(out, "utf8")));
    const specs = reports.flatMap(r => r.specs).sort((a,b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    if (specs.length !== files.length || specs.some((s,i) => s.file !== files[i])) throw Error("测试分组覆盖不完整");
    const total = specs.reduce((n,s) => n+s.results.length,0);
    const failed = specs.reduce((n,s) => n+s.results.filter(c=>!c.ok).length,0);
    fs.writeFileSync(RESULT_PATH, JSON.stringify({...reports[0], specs, total, failed, passed:total-failed}, null, 2));
    console.log("分组合计", specs.length, "组", total, "项断言，失败", failed);
    if (failed || results.some(r => r.code !== 0)) process.exitCode = 1;
  } finally {
    fs.rmSync(dir,{recursive:true, force:true});
  }
}

async function main() {
  const filters = process.argv.slice(2).filter((a) => !a.startsWith("-"));

  let browser;
  try {
    browser = resolveBrowser();
  } catch (e) {
    console.error(`\n[环境] ${e.message}\n`);
    process.exit(2);
  }
  console.log(`基址      ${BASE}`);
  console.log(`浏览器    ${browser.path}\n          （来源：${browser.source}）\n`);

  try {
    await preflight();
  } catch (e) {
    console.error(`\n[环境] ${e.message}\n`);
    process.exit(2);
  }

  let files = fs
    .readdirSync(SPEC_DIR)
    .filter((f) => f.endsWith(".spec.cjs"))
    .sort();
  if (filters.length) {
    files = files.filter((f) => filters.some((q) => f.includes(q)));
  }
  if (process.env.TINYSSH_UI_SHARD) {
    files = selectShard(files, process.env.TINYSSH_UI_SHARD);
    console.log(`测试分组 ${process.env.TINYSSH_UI_SHARD}，共 ${files.length} 个文件`);
  }
  if (!files.length) {
    console.error(`没有匹配的 spec（过滤词：${filters.join(", ") || "无"}）`);
    process.exit(2);
  }

  if (!process.env.TINYSSH_UI_SHARD && process.env.TINYSSH_UI_JOBS) {
    const count = Number(process.env.TINYSSH_UI_JOBS);
    if (!Number.isInteger(count) || count < 1 || count > 8) throw Error("TINYSSH_UI_JOBS 应为 1 到 8");
    if (count > 1) return parallel(files, Math.min(count, files.length));
  }

  const all = [];
  for (const f of files) {
    const spec = require(path.join(SPEC_DIR, f));
    console.log(`\n── ${f}  ${spec.title || ""}`);
    const r = await runSpec(f, spec.run, spec);
    all.push({ file: f, ...r });
  }

  const checks = all.flatMap((s) => s.results);
  const failed = checks.filter((c) => !c.ok);
  const byFile = all.map((s) => ({
    file: s.file,
    passed: s.results.length - s.failed.length,
    failed: s.failed.length,
  }));

  console.log("\n════════ 汇总 ════════");
  for (const s of byFile) {
    console.log(`${s.failed ? "FAIL" : " ok "}  ${s.file.padEnd(30)} ${s.passed} passed, ${s.failed} failed`);
  }
  console.log(`\n合计 ${checks.length} 项断言，${checks.length - failed.length} 通过，${failed.length} 失败`);
  if (failed.length) {
    console.log("\n失败项：");
    for (const s of all) {
      for (const f of s.failed) console.log(`  [${s.file}] ${f.name}${f.detail ? `  — ${f.detail}` : ""}`);
    }
  }

  fs.writeFileSync(
    RESULT_PATH,
    JSON.stringify(
      {
        base: BASE,
        browser: browser.path,
        browserSource: browser.source,
        ranAt: new Date().toISOString(),
        total: checks.length,
        passed: checks.length - failed.length,
        failed: failed.length,
        specs: all.map((s) => ({ file: s.file, results: s.results })),
      },
      null,
      2,
    ),
  );
  console.log(`\n结果已写入 ${path.relative(process.cwd(), RESULT_PATH)}`);

  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error("运行器异常：", e);
  process.exit(2);
});
