import { IconBlocks, IconAgy, IconClaude, IconCodex, IconDatabase, IconGauge, IconGemini, IconOpenCode, IconPencil, IconServer, IconTerminal } from "../icons";

// 用途提示只影响图标，不推断远端进程是否仍在运行。
const kinds = [
  [/\bcodex\b/i, "codex", IconCodex],
  [/\bclaude\b/i, "claude", IconClaude],
  [/\bgemini\b/i, "gemini", IconGemini],
  [/\bopencode\b/i, "opencode", IconOpenCode],
  [/\bagy\b/i, "agy", IconAgy],
  [/日志|\b(logs?|journalctl|tail)\b/i, "logs", IconBlocks],
  [/监控|\b(monitor|top|htop|nvtop|btop|nvidia-smi)\b/i, "monitor", IconGauge],
  [/数据库|\b(db|sql|mysql|postgresql|psql|sqlite|redis)\b/i, "database", IconDatabase],
  [/部署|\b(deploy|docker|k8s|kubectl)\b/i, "deploy", IconServer],
  [/编辑|\b(vim|neovim|nano)\b/i, "editor", IconPencil],
] as const;

export function SessionSymbol({ name, tool }: { name: string; tool?: string }) {
  const [, kind, Icon] = kinds.find(([re]) => re.test(name)) ??
    kinds.find(([re]) => tool && re.test(tool)) ?? [null, "shell", IconTerminal];
  return <span className="session-symbol" aria-hidden="true" data-kind={kind}><Icon size={15} /></span>;
}
