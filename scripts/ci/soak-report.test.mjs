import test from "node:test";
import assert from "node:assert/strict";
import { report } from "./soak-report.mjs";

const log = [
  "[T20] sha=" + "a".repeat(40) + " target=aarch64-unknown-linux-musl seconds=8",
  "[T20] dirty=true",
  "test g2_live_linux_server_persistent_session_full_matrix ... ok",
  "test result: ok. 1 passed; 0 failed;",
  ...[0,1,2,3,4].map(i => "[T20] elapsed_s=" + i*2 + " sample=" + i +
    " rss_kib=" + (2500+i) + " fds=31 resumes=" + Number(i>0) + " resume_ms=" + (i === 1 ? 11 : 0)),
  "[T20] complete elapsed_s=8 resumes=1",
  "test g2_live_maxsessions_multiplex_and_real_tui_vim_htop ... ok",
  "test result: ok. 1 passed; 0 failed;",
].join("\n");
test("machine readable summary", () => {
  const data = report(log.replaceAll("\n","\r\n"),0);
  assert.equal(data.samples,5);
  assert.equal(data.dirty,true);
  assert.deepEqual(data.resumeMs,{ p50:11,p95:11,max:11 });
  assert.deepEqual(data.rssKiB,{first:2500,last:2504,min:2500,max:2504,delta:4});
});
test("exit code, test order and completion are mandatory", () => {
  assert.throws(()=>report(log,1));
  assert.throws(()=>report(log,undefined));
  for (const bad of [log + "\nskip: no SSH",log + "\n" + log,
    log.split("\n").slice(0,-1).join("\n"),log.replace("complete","aborted"),
    log.replace("seconds=8","seconds=86400"),log.replace("seconds=8","seconds=600"),
    log.replace("complete elapsed_s=8","complete elapsed_s=7"),
    log.replace("test g2_live_linux","test other")]) {
    assert.throws(()=>report(bad,0));
  }
});
test("missing data, gaps, duplicate samples and unexpected restore counters fail", () => {
  for (const [from,to] of [["sample=1","sample=2"],["fds=31","fds=0"],["elapsed_s=2","elapsed_s=1"],
    ["elapsed_s=4","elapsed_s=50"],["resumes=0","resumes=1"],["resume_ms=0","resume_ms=1"]]) {
    assert.throws(()=>report(log.replace(from,to),0));
  }
});

import { interrupts } from "./interrupt-report.mjs";
test("T22 separates bounded bursts and rejects incomplete or mixed batches", () => {
  const batch = [log, '    sha256: "' + 'b'.repeat(64) + '",',
    "[T22] 1 Mbps per direction, added RTT 100 ms",
    ...Array.from({length:13}, (_,i) =>
      (i === 12 ? "[T22] bounded burst: 320 KiB before PTY newline conversion\n" : "") +
      "=== [Phase F] round=" + i + " ctrl_ack_ms=150 next_ack_ms=250 visible_ms=" + (300+i) + " ===")
  ].join("\n");
  const run = log => ({ log, status: 0 });
  const stats = interrupts([run(batch)]);
  assert.equal(stats.continuousMs.n, 12);
  assert.equal(stats.continuousMs.p99, 311);
  assert.equal(stats.burstMs.max, 312);
  assert.throws(() => interrupts([{ log: batch, status: 101 }]));
  for (const invalid of [batch, batch.replace("320 KiB", "32 KiB"),
    batch.replace("1 Mbps", "10 Mbps"), batch + '\n    sha256: "' + 'a'.repeat(64) + '",',
    batch.replace("round=6","round=7"), batch.replace("visible_ms=305", "visible_ms=2000"),
    batch.replace("aarch64","x86_64"), batch.replace('b'.repeat(64),'c'.repeat(64)), batch.slice(0,-1)]) {
    assert.throws(() => interrupts([run(batch),run(invalid)]));
  }
});
