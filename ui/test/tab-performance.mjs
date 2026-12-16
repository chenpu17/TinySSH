// G03：相同的 163 场景分别测试生产包和开发服务器。诊断轮单独采样，不混入计时轮。
import { build, createServer, preview } from "vite";
import { mkdtemp, writeFile, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.some(arg => !["--dev", "--profile", "--by-host"].includes(arg))) throw Error("可选参数 --dev、--profile、--by-host");
const byHost = args.includes("--by-host");
const layout = byHost ? "by-host" : "all-tabs";
const dev = args.includes("--dev");
const profile = args.includes("--profile");
const mode = dev ? "development" : "production";
const output = await mkdtemp(join(tmpdir(), "tinyssh-tabs-"));
const dist = join(output, "dist");
console.log("采样目录", output);

async function startProfile(page) {
  // 仅给诊断轮的独立页面打标，计时轮不拦截 API。
  await page.evaluate(() => {
    for (const method of ["getItem", "setItem", "removeItem"]) {
      const original = Storage.prototype[method];
      Storage.prototype[method] = function (...args) {
        const start = performance.now();
        try {
          return original.apply(this, args);
        } finally {
          performance.measure("storage." + method, { start });
        }
      };
    }
  });
  const session = await page.context().newCDPSession(page);
  await session.send("Profiler.enable");
  await session.send("Profiler.start");
  await session.send("Tracing.start", {
    categories: "devtools.timeline,blink.user_timing", transferMode: "ReturnAsStream",
  });
  return async () => {
    try {
      const { profile } = await session.send("Profiler.stop");
      await writeFile(join(output, "tabs.cpuprofile"), JSON.stringify(profile));
      const complete = new Promise(resolve => session.once("Tracing.tracingComplete", resolve));
      await session.send("Tracing.end");
      const { stream } = await complete;
      try {
        let chunk;
        do {
          chunk = await session.send("IO.read", { handle: stream });
          await appendFile(join(output, "timeline.json"), chunk.data, chunk.base64Encoded ? "base64" : "utf8");
        } while (!chunk.eof);
      } finally {
        await session.send("IO.close", { handle: stream });
      }
      // 用页面同一时钟的 duration，避免按追踪事件的跨时钟时间戳相减。
      const storage = await page.evaluate(() => {
        const start = performance.getEntriesByName("tabs.sample.start")[0]?.startTime;
        const end = performance.getEntriesByName("tabs.sample.end")[0]?.startTime;
        return performance.getEntriesByType("measure")
          .filter(e => e.name.startsWith("storage.") && e.startTime >= start && e.startTime < end)
          .map(({ name, duration }) => ({ name, duration }));
      });
      await writeFile(join(output, "storage.json"), JSON.stringify(storage));
    } finally {
      await session.detach();
    }
  };
}

let server;
try {
  const options = { host: "127.0.0.1", port: 0, strictPort: false };
  if (dev) {
    server = await createServer({ root, server: { ...options, hmr: false, watch: null } });
    await server.listen();
  } else {
    await build({ root, build: { outDir: dist }, logLevel: "error" });
    server = await preview({ root, build: { outDir: dist }, preview: options });
  }
  process.env.TINYSSH_UI_BASE = "http://127.0.0.1:" + server.httpServer.address().port;
  const { runSpec } = require("./harness.cjs");
  const spec = require("./specs/163-tab-capacity.spec.cjs");
  const report = { mode, layout, profile, platform: process.platform, arch: process.arch, node: process.version, runs: [] };
  for (let i = 0; i < (profile ? 1 : 3); i++) {
    const result = await runSpec("163", async ctx => {
      report.browser = ctx.browser.version();
      const stats = await spec.run(ctx, profile ? startProfile : undefined, byHost);
      report.runs.push(stats);
    }, { globalTabs: !byHost });
    await writeFile(join(output, "results.json"), JSON.stringify({ ...report, failed: result.failed }, null, 2));
    if (result.failed.length) throw Error(JSON.stringify(result.failed));
  }
  console.log(mode, layout, profile ? "诊断轮" : "计时轮", "P95 (ms)", report.runs.map(r => r.p95.toFixed(1)));
  if (!dev && !profile && report.runs.some(r => r.p95 > 50)) {
    console.error("至少一轮生产构建的标签切换 P95 超过 50 ms");
    process.exitCode = 1;
  }
} finally {
  await server?.close();
  if (!dev) await rm(dist, { recursive: true, force: true });
}
