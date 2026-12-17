// T22. Each input path must have its corresponding exit status in PATH.status.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { report } from "./soak-report.mjs";

function stats(values) {
  values.sort((a,b) => a-b);
  const percentile = p => values[Math.ceil(values.length * p / 100) - 1];
  return { n: values.length, p50: percentile(50), p95: percentile(95), p99: percentile(99), max: values.at(-1) };
}

export function interrupts(runs) {
  let identity;
  const logs = new Set(), continuous = [], burst = [];
  for (const { log, status } of runs) {
    const { sha, target, dirty, logSha256 } = report(log, status);
    const hashes = [...log.matchAll(/^[ \t]*sha256: "([a-f0-9]{64})",\r?$/gm)];
    if (hashes.length !== 1) throw Error("Missing or ambiguous helper hash");
    const helper = hashes[0][1];
    const current = { sha, target, dirty, helper };
    identity ??= current;
    if (JSON.stringify(identity) !== JSON.stringify(current)) throw Error("Mixed builds or architectures");
    if (logs.has(logSha256)) throw Error("Duplicate run");
    logs.add(logSha256);
    let round = 0, bounded = false, shaped = false;
    for (const line of log.split(/\r?\n/)) {
      if (line === "[T22] 1 Mbps per direction, added RTT 100 ms") {
        if (shaped || round) throw Error("Duplicate or late traffic shaping");
        shaped = true;
        continue;
      }
      if (line === "[T22] bounded burst: 320 KiB before PTY newline conversion") {
        if (bounded || round !== 12) throw Error("Expected 12 continuous rounds before burst");
        bounded = true;
        continue;
      }
      if (line.startsWith("[T22]")) throw Error("Unexpected traffic profile");
      if (!line.startsWith("=== [Phase F] round=")) continue;
      if (!shaped) throw Error("Missing traffic shaping");
      const match = line.match(/^=== \[Phase F\] round=(\d+) ctrl_ack_ms=(\d+) next_ack_ms=(\d+) visible_ms=(\d+) ===$/);
      if (!match) throw Error("Malformed interrupt record");
      const [n, ack, submitted, visible] = match.slice(1).map(Number);
      if (n !== round++ || ack > submitted || submitted > visible || visible >= 2000)
        throw Error("Invalid sequence or interrupt deadline exceeded");
      (bounded ? burst : continuous).push(visible);
    }
    if (!bounded || round !== 13) throw Error("Incomplete interrupt matrix");
  }
  if (!logs.size) throw Error("Expected T22 logs");
  return { ...identity, continuousMs: stats(continuous), burstMs: stats(burst), logs: [...logs] };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const runs = process.argv.slice(2).map(file => ({
    log: readFileSync(file, "utf8"),
    status: readFileSync(file + ".status", "utf8").trim() === "0" ? 0 : 1,
  }));
  console.log(JSON.stringify(interrupts(runs), null, 2));
}
