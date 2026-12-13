// 测试独占回环端口，不依赖开发者已打开的预览。进程退出时监听端口一同释放。
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "vite";

const server = await createServer({
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false, watch: null },
});
try {
  await server.listen();
  const { port } = server.httpServer.address();
  const child = spawn(process.execPath, [process.env.npm_execpath, "test", "--", ...process.argv.slice(2)], {
    stdio: "inherit",
    env: { ...process.env, TINYSSH_UI_BASE: `http://127.0.0.1:${port}` },
  });
  const [code] = await once(child, "exit");
  process.exitCode = code ?? 1;
} finally {
  await server.close();
}
