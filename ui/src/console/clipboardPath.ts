// Only insert the exact ASCII path issued by SessionManager. Never normalize
// a remote response or pass through shell quotes, extra components or controls.
export function isClipboardPath(path: unknown): path is string {
  return typeof path === "string" && /^\/tmp\/tinyssh-[0-9a-f]{32}\/[0-9a-f]{32}\.png$/.test(path);
}
