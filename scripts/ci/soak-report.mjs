// Verify one complete linux-ssh-smoke.sh log before summarizing it.
// Never treat sample count or a successful first test as a successful run.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const cadence = new Map([[8, 2], [600, 15], [2400, 15], [86400, 60], [604800, 60]]);
function check(condition, reason) {
  if (!condition) throw Error(reason);
}
function range(values) {
  const first = values[0], last = values.at(-1);
  return { first, last, min: Math.min(...values), max: Math.max(...values), delta: last - first };
}

export function report(log, status) {
  check(status === 0, "SSH smoke did not exit successfully");
  check(!/^(?:skip:|test result: FAILED|error: test failed)/m.test(log), "skipped or failed test");
  const rows = log.split(/\r?\n/).filter(line => line.startsWith("[T20]"));
  const header = rows.shift()?.match(/^\[T20\] sha=([0-9a-f]{40}) target=((?:aarch64|x86_64)-unknown-linux-musl) seconds=(\d+)$/);
  check(header, "missing run identity");
  const [, sha, target, seconds] = header;
  const requested = Number(seconds);
  const interval = cadence.get(requested);
  check(interval, "unknown duration");
  const dirty = rows[0] === "[T20] dirty=true";
  if (dirty) rows.shift();
  check(!dirty || requested < 86400, "dirty release run");
  const end = rows.pop()?.match(/^\[T20\] complete elapsed_s=(\d+) resumes=(\d+)$/);
  check(end && rows.length >= 2, "missing completion or samples");
  const rss = [], fds = [], resume = [];
  let previous = 0, maxGap = 0;
  for (const [index, row] of rows.entries()) {
    const match = row.match(/^\[T20\] elapsed_s=(\d+) sample=(\d+) rss_kib=(\d+) fds=(\d+) resumes=(\d+) resume_ms=(\d+)$/);
    check(match, "unexpected log record at sample " + index);
    const [elapsed, sample, memory, descriptors, count, ms] = match.slice(1).map(Number);
    check([elapsed, memory, descriptors, ms].every(Number.isSafeInteger), "invalid counter");
    const gap = elapsed - previous;
    check(sample === index && memory > 0 && descriptors > 0, "missing or invalid sample " + index);
    // The final interval may be shorter. The Rust probe has a 30 s timeout.
    check(gap >= 0 && gap <= (index ? interval : 0) + 31 &&
      (!index || gap >= interval || elapsed >= requested), "invalid cadence at sample " + index);
    if (index % 10 === 1) resume.push(ms);
    else check(ms === 0, "unexpected restore time at sample " + index);
    check(count === resume.length && ms <= 30000, "invalid restore at sample " + index);
    rss.push(memory);
    fds.push(descriptors);
    maxGap = Math.max(maxGap, gap);
    previous = elapsed;
  }
  const elapsed = Number(end[1]);
  check(elapsed >= requested && previous >= requested - 1 && elapsed - previous >= 0 &&
    elapsed - previous <= 1 && resume.length === Number(end[2]), "inconsistent completion");
  const results = [...log.matchAll(/^test result: ok\. 1 passed; 0 failed;/gm)];
  const first = log.indexOf("test g2_live_linux_server_persistent_session_full_matrix ... ok");
  const last = log.indexOf("test g2_live_maxsessions_multiplex_and_real_tui_vim_htop ... ok");
  check(results.length === 2 && first >= 0 && first < results[0].index &&
    results[0].index < log.indexOf(rows[0]) && log.indexOf(end[0]) < last &&
    last < results[1].index, "missing or unordered SSH matrix results");
  const sorted = resume.toSorted((a,b) => a-b);
  return { sha, dirty, target, status, requested, elapsed, samples: rows.length, maxGap,
    rssKiB: range(rss), fds: range(fds), resumes: resume.length,
    resumeMs: { p50: sorted[Math.ceil(sorted.length * .5)-1], p95: sorted[Math.ceil(sorted.length * .95)-1], max: sorted.at(-1) },
    logSha256: createHash("sha256").update(log).digest("hex") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , path, code] = process.argv;
    check(path && /^\d+$/.test(code), "usage: node scripts/ci/soak-report.mjs LOG EXIT_STATUS");
    console.log(JSON.stringify(report(readFileSync(path, "utf8"), Number(code)), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
