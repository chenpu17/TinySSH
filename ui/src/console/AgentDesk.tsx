import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { invoke } from "../adapter/bridge";
import { errMsg } from "../adapter/errors";
import type { BlockInfo, GitRequest, GitFile } from "../adapter/wire";
import { parsePath } from "../term-links";
import { t } from "../i18n";
import { IconX } from "../icons";
import { recentResults, screenLines, safeText, type ResultItem } from "./agent-results";
import { resolveFile } from "./preview-links";
import "./agent-desk.css";

export type Task = {
  id: string;
  label: string;
  agent: string;
  status: string;
  attention: boolean;
  detached?: boolean;
  disabled?: boolean;
  pick: () => void;
};
export type DeskTab = "results" | "tasks" | "handoff";
export type DeskState = {
  sid: string;
  identity: string;
  tab: DeskTab;
  selection: string;
  cwd: string;
  term?: Terminal;
};
type Props = {
  source: DeskState;
  host: string;
  local: boolean;
  tasks: Task[];
  targets: { id: string; identity: string; label: string; different: boolean }[];
  git?: Pick<GitRequest, "path" | "route">;
  valid: () => boolean;
  close: () => void;
  open: (raw: string, url: boolean, base?: string) => void;
  transfer: (id: string, identity: string, value: string) => void;
  pins: Map<string, ResultItem>;
  download: (paths: string[], active: () => boolean) => Promise<boolean>;
};
export function AgentDesk(p: Props) {
  const { sid, term, selection, cwd } = p.source;
  const dlg = useRef<HTMLDialogElement>(null);
  const [tab, setTab] = useState(p.source.tab);
  const [query, search] = useState("");
  const [filter, setFilter] = useState("");
  const [blocks, setBlocks] = useState<BlockInfo[]>([]);
  const [refresh, update] = useState(0);
  const [screen, setScreen] = useState<ReturnType<typeof screenLines>>([]);
  const [error, fail] = useState("");
  const [pinCount, tick] = useState(0);
  const [selected, select] = useState<string[]>([]);
  const [git, setGit] = useState<GitFile[]>();
  const [working, busy] = useState(false);
  const [context, setContext] = useState(safeText(selection).slice(0, 16000));
  const [target, setTarget] = useState("");
  const [confirmed, confirm] = useState(false);
  const live = () => !!dlg.current?.open && p.valid();
  useLayoutEffect(() => {
    const el = dlg.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (tab === "tasks") return;
    let ignore = false;
    setScreen(screenLines(term));
    void invoke("read_blocks", { sid, limit: 80 })
      .then((rows) => {
        if (!ignore && live()) setBlocks(rows);
      })
      .catch((e) => {
        if (!ignore && live()) fail(errMsg(e));
      });
    return () => {
      ignore = true;
    };
  }, [refresh, tab]);
  const found = useMemo(() => recentResults(blocks, screen, cwd), [blocks, screen, cwd]);
  const results = useMemo(
    () => [...p.pins.values(), ...found.filter((f) => !p.pins.has(f.key))],
    [found, pinCount],
  );
  const types = { image: t("图片"), document: t("文档"), file: t("文件与代码"), service: t("本地服务") };
  const labels = { results: t("本次成果"), tasks: t("任务总览"), handoff: t("跨终端引用") };
  const matches = (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());
  const visible = results.filter(
    (f) => matches(f.title) && (!filter || filter === f.kind || (filter === "pin" && p.pins.has(f.key))),
  );
  const to = p.targets.find((x) => x.identity === target);
  const failed = [...blocks].reverse().find((b) => b.exit_code != null && b.exit_code !== 0);
  function add(text: string) {
    confirm(false);
    setContext((old) => [old, safeText(text)].filter(Boolean).join("\n\n").slice(0, 16000));
  }
  async function run(fn: () => Promise<void>) {
    if (working || !live()) return;
    busy(true);
    fail("");
    try {
      await fn();
    } catch (e) {
      if (live()) fail(errMsg(e));
    } finally {
      if (live()) busy(false);
    }
  }
  function absoluteFile(f: ResultItem) {
    return resolveFile(parsePath(f.raw).path, f.base, p.local);
  }
  function reference(b?: BlockInfo) {
    if (b) add("$ " + b.command + "\n" + b.output);
  }
  const list = p.tasks.filter(
    (task) => matches(task.label + " " + task.agent + " " + task.status) && (!filter || task.attention),
  );
  return (
    <dialog
      className="ad-dialog"
      aria-label={t("Agent 工作台")}
      ref={dlg}
      data-testid="agent-desk"
      onCancel={(e) => {
        e.preventDefault();
        p.close();
      }}
    >
      <header>
        <strong>{t("Agent 工作台")}</strong>
        <bdi>{p.host}</bdi>
        <button className="ghost" aria-label={t("关闭")} data-testid="desk-close" onClick={p.close}>
          <IconX size={16} />
        </button>
      </header>
      <nav>
        {(["results", "tasks", "handoff"] as const).map((k) => (
          <button
            key={k}
            className="ghost"
            aria-pressed={tab === k}
            data-testid={"desk-" + k}
            onClick={() => {
              setTab(k);
              setFilter("");
              search("");
              fail("");
            }}
          >
            {labels[k]} {k === "tasks" ? p.tasks.length : ""}
          </button>
        ))}
      </nav>
      {error && <div role="alert">{error}</div>}
      {tab !== "handoff" && (
        <div className="ad-controls">
          <input
            aria-label={t("筛选")}
            placeholder={t("筛选")}
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <select value={filter} aria-label={t("显示范围")} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{t("全部")}</option>
            {tab === "results" ? (
              <>
                <option value="pin">{t("已收藏")}</option>
                {Object.entries(types).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </>
            ) : (
              <option value="attention">{t("等待关注")}</option>
            )}
          </select>
          {tab === "results" && (
            <button
              className="ghost"
              onClick={() => {
                fail("");
                select([]);
                update((x) => x + 1);
              }}
            >
              {t("刷新")}
            </button>
          )}
        </div>
      )}
      <main>
        {tab === "results" && (
          <>
            <p className="dim">{t("最近输出提及的路径和服务，文件可能已变化。收藏仅保留在当前会话。")}</p>
            {!visible.length && <p>{t("没有匹配的成果")}</p>}
            {visible.map((f) => (
              <div key={f.key} className="ad-result" data-testid="result-row">
                <div className="ad-row">
                  {!p.local && f.kind !== "service" && !f.raw.startsWith("~/") && (
                    <input
                      type="checkbox"
                      aria-label={t("选择下载")}
                      checked={selected.includes(f.key)}
                      onChange={(e) =>
                        select(e.target.checked ? [...selected, f.key] : selected.filter((x) => x !== f.key))
                      }
                    />
                  )}
                  <span className="dim">{types[f.kind]}</span>
                  <button
                    className="ad-path"
                    data-testid="result-open"
                    onClick={() => p.open(f.raw, f.kind === "service", f.base)}
                  >
                    <bdi>
                      {f.base && f.base !== cwd ? f.base + "/" : ""}
                      {f.title}
                    </bdi>
                  </button>
                  {f.kind !== "service" && (
                    <button
                      className="ghost"
                      data-testid="result-pin"
                      aria-label={t("收藏")}
                      aria-pressed={p.pins.has(f.key)}
                      onClick={() => {
                        select(selected.filter((x) => x !== f.key));
                        if (!p.pins.delete(f.key)) p.pins.set(f.key, f);
                        tick((x) => x + 1);
                      }}
                    >
                      {p.pins.has(f.key) ? "★" : "☆"}
                    </button>
                  )}
                </div>
                <details>
                  <summary>
                    {t("来源")} {f.block && new Date(f.block).toLocaleTimeString()}
                  </summary>
                  <pre>{f.source}</pre>
                  {f.row !== undefined && term && (
                    <button
                      className="ghost"
                      onClick={() => {
                        if (!screenLines(term).some((l) => l.row === f.row && l.text.includes(f.raw))) {
                          fail(t("原输出已滚出，请刷新"));
                          return;
                        }
                        term.scrollToLine(f.row!);
                        p.close();
                      }}
                    >
                      {t("定位到终端")}
                    </button>
                  )}
                </details>
              </div>
            ))}
            {p.git && (
              <div className="ad-git">
                <button
                  className="ghost"
                  data-testid="desk-git"
                  disabled={working}
                  onClick={() =>
                    run(async () => {
                      const res = await invoke("project_git", {
                        sid,
                        request: { ...p.git!, action: { kind: "status" } },
                      });
                      if (live() && res.kind === "status") setGit(res.files);
                    })
                  }
                >
                  {t("读取 Git 变更")}
                </button>{" "}
                <bdi>{p.git.path}</bdi>
                {git && <p className="dim">{t("工作区变更共 {0} 项，可能来自其他进程", git.length)}</p>}
                {git?.map((f) => (
                  <div className="ad-row" key={f.path}>
                    <code>
                      {f.index}
                      {f.working}
                    </code>
                    <button
                      className="ad-path"
                      onClick={() => p.open(p.git!.path.replace(/\/$/, "") + "/" + f.path, false)}
                    >
                      {f.path}
                    </button>
                    {f.preview &&
                      f.index !== "?" &&
                      [false, true].map(
                        (staged) =>
                          (staged ? f.index : f.working) !== " " && (
                            <button
                              className="ghost"
                              key={String(staged)}
                              disabled={working}
                              onClick={() =>
                                run(async () => {
                                  const res = await invoke("project_git", {
                                    sid,
                                    request: { ...p.git!, action: { kind: "diff", file: f.path, staged } },
                                  });
                                  if (live() && res.kind === "diff") {
                                    if (!res.text) throw Error(t("无法引用此差异"));
                                    add(res.text);
                                    setTab("handoff");
                                  }
                                })
                              }
                            >
                              {staged ? t("引用暂存差异") : t("引用工作区差异")}
                            </button>
                          ),
                      )}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {tab === "tasks" && (
          <>
            <p className="dim">{t("按等待状态排序。切换到下一项请按 Ctrl / ⌘ + Shift + .。")}</p>
            {list.map((task) => (
              <button
                className="ad-task"
                data-testid="desk-task"
                key={task.id}
                disabled={task.disabled}
                data-attention={task.attention}
                onClick={() => {
                  p.close();
                  task.pick();
                }}
              >
                <bdi>{task.label}</bdi>
                <span>{task.agent}</span>
                <strong>{task.status}</strong>
                <span>{task.detached ? t("接回") : t("切回")}</span>
              </button>
            ))}
            {!list.length && <p>{t("当前没有匹配的 Agent 任务")}</p>}
          </>
        )}
        {tab === "handoff" && (
          <>
            <div className="ad-controls">
              <button className="ghost" disabled={!selection} onClick={() => add(selection)}>
                {t("添加选区")}
              </button>
              <button
                className="ghost"
                data-testid="desk-last"
                disabled={!blocks.length}
                onClick={() => reference(blocks.at(-1))}
              >
                {t("最近命令及输出")}
              </button>
              <button
                className="ghost"
                data-testid="desk-failed"
                disabled={!failed}
                onClick={() => reference(failed)}
              >
                {t("最近失败")}
              </button>
            </div>
            <p className="dim">{t("仅传递文字，不传文件。常见凭据已尝试遮盖，请核对内容和目标。")}</p>
            {context.length >= 16000 && (
              <p role="status">{t("引用已达到 16000 字符上限，请核对末尾是否完整。")}</p>
            )}
            <textarea
              data-testid="desk-context"
              maxLength={16000}
              aria-label={t("引用内容")}
              value={context}
              onChange={(e) => {
                confirm(false);
                setContext(e.target.value);
              }}
            />
            <div className="ad-controls">
              <select
                data-testid="desk-destination"
                value={target}
                onChange={(e) => {
                  setTarget(e.target.value);
                  confirm(false);
                }}
              >
                <option value="">{t("选择目标终端")}</option>
                {p.targets.map((x) => (
                  <option key={x.id} value={x.identity}>
                    {x.label}
                  </option>
                ))}
              </select>
            </div>
            {to?.different && (
              <label>
                <input
                  type="checkbox"
                  data-testid="desk-confirm"
                  checked={confirmed}
                  onChange={(e) => confirm(e.target.checked)}
                />
                {t("目标连接不同，已检查敏感信息和路径")}
              </label>
            )}
          </>
        )}
      </main>
      <footer>
        {tab === "results" && selected.length > 0 && (
          <button
            className="sc-send-btn"
            disabled={working}
            data-testid="desk-download"
            onClick={() =>
              run(async () => {
                const paths = [...new Set(results.filter((f) => selected.includes(f.key)).map(absoluteFile))];
                if (await p.download(paths, live)) select([]);
              })
            }
          >
            {t("下载所选")} · {selected.length}
          </button>
        )}
        {tab === "handoff" && (
          <button
            className="sc-send-btn"
            data-testid="desk-transfer"
            disabled={!to || !context.trim() || !!(to.different && !confirmed)}
            onClick={() => {
              if (to && live()) p.transfer(to.id, to.identity, context);
            }}
          >
            {t("切换并加入草稿")}
          </button>
        )}
      </footer>
    </dialog>
  );
}
