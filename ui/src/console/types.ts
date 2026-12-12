import type { BlockInfo } from "../adapter/wire";

export type ConsoleViewMode = "classic" | "stream";

export interface FoldedOutput {
  folded: boolean;
  totalLines: number;
  omitted: number;
  headLines: string[];
  tailLines: string[];
}

export const DEFAULT_FOLD_THRESHOLD = 40;
export const DEFAULT_FOLD_HEAD = 6;
export const DEFAULT_FOLD_TAIL = 24;

/** Fold long command output while keeping the opening context and trailing error stack visible. */
export function foldOutputLines(
  output: string,
  maxLines = DEFAULT_FOLD_THRESHOLD,
  head = DEFAULT_FOLD_HEAD,
  tail = DEFAULT_FOLD_TAIL,
): FoldedOutput {
  if (!output) {
    return { folded: false, totalLines: 0, omitted: 0, headLines: [], tailLines: [] };
  }
  const normalized = output.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const lines = normalized.split("\n");
  if (lines.length <= maxLines) {
    return {
      folded: false,
      totalLines: lines.length,
      omitted: 0,
      headLines: lines,
      tailLines: [],
    };
  }
  const safeHead = Math.min(head, lines.length);
  const safeTail = Math.min(tail, Math.max(0, lines.length - safeHead));
  const omitted = Math.max(0, lines.length - safeHead - safeTail);
  return {
    folded: omitted > 0,
    totalLines: lines.length,
    omitted,
    headLines: lines.slice(0, safeHead),
    tailLines: lines.slice(lines.length - safeTail),
  };
}

/** Format human-readable command duration from ISO timestamps. */
export function formatTurnDuration(startIso: string | null, endIso: string | null): string | null {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  const ms = e - s;
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m${rem < 10 ? "0" : ""}${rem}s`;
}

/** True when a command turn has started (OSC 133 C) and has not finished (no end timestamp / exit code). */
export function isTurnRunning(block: BlockInfo): boolean {
  return block.end === null && block.exit_code === null;
}
