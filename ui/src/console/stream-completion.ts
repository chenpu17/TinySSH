import { homeDir } from "@tauri-apps/api/path";
import { inTauri, invoke } from "../adapter/bridge";
import { isWindowsPlatform } from "../actions";
import { t } from "../i18n";

// 只解析光标前的简单单词。绝不把未提交的草稿发到 shell 做展开。
const commands = (
  "cd pwd ls cat less more head tail grep rg find cut sort uniq wc sed awk echo printf mkdir touch cp mv rm chmod chown ln " +
  "tar zip unzip du df ps top htop kill clear history which export env sudo ssh scp rsync curl wget ping git docker kubectl " +
  "systemctl journalctl tmux vim vi nano bash zsh sh python python3 pip node npm pnpm yarn cargo make go codex claude agy"
).split(" ");
export type Choice = { label: string; insert: string };
export function wordAt(value: string, cursor: number) {
  if (value[cursor] && !/\s/.test(value[cursor])) return;
  const line = value.slice(0, cursor).split("\n").at(-1)!;
  if (!line.trim()) return;
  let quote = "",
    start = 0,
    word = "",
    first = "",
    command = true;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && quote !== "'") {
      if (++i >= line.length) return;
      word += line[i];
    } else if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (/\s/.test(c)) {
      if (command && word) {
        first = word;
        command = false;
      }
      word = "";
      start = i + 1;
    } else if ("|&;()<>".includes(c)) return;
    else word += c;
  }
  if (/[\x00-\x1f$*?[\]{}\x60]/.test(word)) return;
  return { start: cursor - line.length + start, word, first, command, quote };
}
type Word = NonNullable<ReturnType<typeof wordAt>>;
function escapeWord(value: string) {
  return value.replace(/[^\p{L}\p{M}\p{N}._/@%+=,:~-]/gu, (c) => "\\" + c);
}
export async function completeWord(
  sid: string,
  local: boolean,
  history: string[],
  token: Word,
): Promise<Choice[]> {
  const { word, first, command, quote } = token;
  if (command && !word.includes("/")) {
    const names = history.map((s) => s.split(/\s+/, 1)[0]).filter((s) => /^[\w.+-]+$/.test(s));
    return [...new Set([...names, ...commands])]
      .filter((s) => s.startsWith(word))
      .map((label) => ({ label, insert: label + " " }));
  }
  if (local && isWindowsPlatform()) throw Error(t("请在经典终端使用 Shell 补全"));
  const split = word.lastIndexOf("/") + 1;
  const prefix = word.slice(0, split),
    part = word.slice(split);
  const dirsOnly = ["cd", "pushd", "rmdir"].includes(first);
  let folder = prefix;
  if (word.startsWith("~/")) {
    const home =
      local && inTauri ? await homeDir() : (await invoke("sftp_resolve_path", { sid, path: null })).canonical;
    folder = home.replace(/\/$/, "") + "/" + prefix.slice(2);
  } else if (!word.startsWith("/")) {
    const cwd = await invoke("session_cwd", { sid });
    if (!cwd?.startsWith("/")) throw Error(t("目录未知，请输入绝对路径"));
    folder = cwd.replace(/\/$/, "") + (prefix ? "/" + prefix : "") || "/";
  }
  if (!folder.startsWith("/") || folder.startsWith("//") || /[\x00-\x1f]/.test(folder))
    throw Error(t("目录未知，请输入绝对路径"));
  const rows = await invoke("sftp_list", { sid, path: folder.replace(/\/$/, "") || "/" });
  const out: Choice[] = [];
  for (const { name, is_dir, kind, hidden } of rows) {
    if (
      !name.startsWith(part) ||
      !name ||
      name === "." ||
      name === ".." ||
      /[/\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(name)
    )
      continue;
    if ((name.startsWith(".") || hidden) && !part.startsWith(".")) continue;
    if (dirsOnly && !is_dir && kind !== "symlink") continue;
    const label = name + (is_dir ? "/" : "");
    const path = prefix + (!prefix && /^[-~=]/.test(name) ? "./" : "") + label;
    // 引号必须配对。包含特殊字符时重新转义，避免命令或变量展开。
    const rendered =
      quote && !path.startsWith("~/") && !path.includes(quote) && !/[!$\\\x60]/.test(path)
        ? quote + path + quote
        : escapeWord(path);
    out.push({ label, insert: rendered + (is_dir ? "" : " ") });
  }
  return out;
}
